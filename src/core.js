// Shared AI core. Runs inside a Web Worker (preferred) or on the main thread (fallback).
import * as tf from '@tensorflow/tfjs';
import Upscaler from 'upscaler';

const LOADERS = {
  slim:   { 2: () => import('@upscalerjs/esrgan-slim/2x'),   4: () => import('@upscalerjs/esrgan-slim/4x') },
  medium: { 2: () => import('@upscalerjs/esrgan-medium/2x'), 4: () => import('@upscalerjs/esrgan-medium/4x') },
  thick:  { 2: () => import('@upscalerjs/esrgan-thick/2x'),  4: () => import('@upscalerjs/esrgan-thick/4x') }
};

// Safer GPU modes, tried in order if the output looks corrupted (some phone GPUs miscompute).
const LEVELS = [
  {},
  { WEBGL_PACK: false, WEBGL_CONV_IM2COL: false },
  { WEBGL_PACK: false, WEBGL_CONV_IM2COL: false, WEBGL_FORCE_F16_TEXTURES: false, WEBGL_DELETE_TEXTURE_THRESHOLD: 0 }
];

// Independent CPU sanity check: a correct upscale must look like the source when averaged back down.
function verify(src, sw, sh, vals, ow, oh) {
  const scale = Math.round(ow / sw);
  if (scale < 1 || oh !== sh * scale || vals.length !== ow * oh * 3) return false;
  const step = Math.max(2, Math.floor(Math.min(sw, sh) / 32));
  const k = scale * scale;
  let bad = 0;
  let n = 0;
  for (let y = 1; y < sh - 1; y += step) {
    for (let x = 1; x < sw - 1; x += step) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const o = ((y * scale + dy) * ow + (x * scale + dx)) * 3;
          r += vals[o]; g += vals[o + 1]; b += vals[o + 2];
        }
      }
      r /= k; g /= k; b /= k;
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return false;
      const s = (y * sw + x) * 4;
      const d = Math.max(Math.abs(r - src[s]), Math.abs(g - src[s + 1]), Math.abs(b - src[s + 2]));
      if (d > 110) bad++;
      n++;
    }
  }
  return n === 0 || bad / n < 0.06;
}

export function createCore() {
  let upscaler = null;
  let key = null;
  let backend = null;
  let backendPref = null;
  let level = 0;

  function dropModel() {
    if (upscaler && upscaler.dispose) upscaler.dispose();
    upscaler = null;
    key = null;
  }

  async function start(pref) {
    backendPref = pref;
    backend = null;
    dropModel();
    if (pref !== 'cpu') {
      try {
        const flags = LEVELS[level];
        Object.keys(flags).forEach((f) => tf.env().set(f, flags[f]));
        if (await tf.setBackend('webgl')) {
          await tf.ready();
          backend = 'WebGL';
          return backend;
        }
      } catch (e) {
        console.warn('WebGL unavailable', e);
      }
    }
    await tf.setBackend('cpu');
    await tf.ready();
    backend = pref === 'cpu' ? 'CPU (forced)' : 'CPU (slow)';
    return backend;
  }

  async function init(pref) {
    if (backend && backendPref === pref) return backend;
    return start(pref);
  }

  async function setLevel(l) {
    level = Math.min(l, LEVELS.length - 1);
    dropModel();
    try { tf.removeBackend('webgl'); } catch { /* not registered */ }
    return start(backendPref || 'auto');
  }

  async function load(model, scale) {
    const k = `${model}-${scale}-${backend}-${level}`;
    if (key === k && upscaler) return;
    dropModel();
    const mod = await LOADERS[model][scale]();
    upscaler = new Upscaler({ model: mod.default });
    key = k;
  }

  // img: { data: RGBA bytes, width, height }. Tiling is done by the caller, so no internal patching.
  async function run(img) {
    const bytes = img.data instanceof Uint8Array
      ? img.data
      : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    const input = tf.browser.fromPixels({ data: bytes, width: img.width, height: img.height });
    let out = null;
    let pix = null;
    try {
      out = await upscaler.upscale(input, { output: 'tensor' });
      pix = tf.tidy(() => out.clipByValue(0, 255).round());
      const h = pix.shape[0];
      const w = pix.shape[1];
      const vals = await pix.data();
      const ok = verify(bytes, img.width, img.height, vals, w, h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let i = 0, j = 0; i < vals.length; i += 3, j += 4) {
        rgba[j] = vals[i];
        rgba[j + 1] = vals[i + 1];
        rgba[j + 2] = vals[i + 2];
        rgba[j + 3] = 255;
      }
      return { data: rgba, width: w, height: h, ok };
    } finally {
      input.dispose();
      if (out) out.dispose();
      if (pix) pix.dispose();
    }
  }

  function dispose() { dropModel(); }

  return { init, load, run, setLevel, dispose };
}
