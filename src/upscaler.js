import * as tf from '@tensorflow/tfjs';
import Upscaler from 'upscaler';

// Each model is a separate lazy chunk: it is only downloaded when you choose it.
const LOADERS = {
  slim:   { 2: () => import('@upscalerjs/esrgan-slim/2x'),   4: () => import('@upscalerjs/esrgan-slim/4x') },
  medium: { 2: () => import('@upscalerjs/esrgan-medium/2x'), 4: () => import('@upscalerjs/esrgan-medium/4x') },
  thick:  { 2: () => import('@upscalerjs/esrgan-thick/2x'),  4: () => import('@upscalerjs/esrgan-thick/4x') }
};

export const MODEL_LABELS = { slim: 'ESRGAN Slim', medium: 'ESRGAN Medium', thick: 'ESRGAN Thick' };

let current = null;
let currentKey = null;
let backendKey = null;
let backendPromise = null;

export function initBackend(pref = 'auto') {
  if (backendPromise && backendKey === pref) return backendPromise;
  backendKey = pref;
  backendPromise = (async () => {
    if (pref !== 'cpu') {
      try {
        if (await tf.setBackend('webgl')) {
          await tf.ready();
          return 'WebGL';
        }
      } catch (e) {
        console.warn('WebGL unavailable, falling back to CPU', e);
      }
    }
    await tf.setBackend('cpu');
    await tf.ready();
    return pref === 'cpu' ? 'CPU (forced)' : 'CPU (slow)';
  })();
  return backendPromise;
}

function autoTile(backend, model) {
  let t = 256;
  if (backend.startsWith('CPU')) t = 128;
  else {
    const mem = navigator.deviceMemory || 4;
    if (mem <= 2) t = 128;
    else if (mem <= 4) t = 192;
  }
  if (model === 'thick') t = Math.min(t, 192);
  return t;
}

const cancelError = () => {
  const e = new Error('Cancelled');
  e.name = 'Cancelled';
  return e;
};

/**
 * Upscale a canvas tile by tile so memory use stays flat for any image size.
 * opts: { model, backend, tile, overlap, recover }
 * If a tile fails (usually out of GPU memory) and recover is on, that tile is split
 * into four smaller tiles and retried, down to 64 px.
 */
export async function upscaleCanvas(canvas, scale, opts, onStatus, onProgress, isCancelled = () => false) {
  const backend = await initBackend(opts.backend);
  const key = `${opts.model}-${scale}-${backend}`;

  if (currentKey !== key) {
    if (current && current.dispose) current.dispose();
    current = null;
    currentKey = null;
    onStatus('Downloading AI model…');
    const mod = await LOADERS[opts.model][scale]();
    current = new Upscaler({ model: mod.default });
    currentKey = key;
  }

  onStatus('Loading AI model…');
  try {
    await current.warmup([{ patchSize: 64, padding: 2 }]);
  } catch (e) {
    console.warn('Warmup failed, continuing', e);
  }

  const W = canvas.width;
  const H = canvas.height;
  const T = opts.tile === 'auto' ? autoTile(backend, opts.model) : Number(opts.tile);
  const PAD = Number(opts.overlap) || 16;

  const res = document.createElement('canvas');
  res.width = W * scale;
  res.height = H * scale;
  const rctx = res.getContext('2d');
  if (!rctx) throw new Error('Not enough memory for the output image.');

  const tileIn = document.createElement('canvas');
  const tin = tileIn.getContext('2d');
  const tileOut = document.createElement('canvas');

  const totalPx = W * H;
  let donePx = 0;
  const t0 = performance.now();
  onStatus('Enhancing image…');

  async function doTile(x, y, w, h) {
    const sx = Math.max(0, x - PAD), sy = Math.max(0, y - PAD);
    const ex = Math.min(W, x + w + PAD), ey = Math.min(H, y + h + PAD);
    tileIn.width = ex - sx;
    tileIn.height = ey - sy;
    tin.drawImage(canvas, sx, sy, ex - sx, ey - sy, 0, 0, ex - sx, ey - sy);

    const input = tf.browser.fromPixels(tileIn);
    let out = null;
    let pix = null;
    try {
      out = await current.upscale(input, { output: 'tensor', patchSize: 64, padding: 2 });
      pix = tf.tidy(() => out.clipByValue(0, 255).round().cast('int32'));
      tileOut.width = pix.shape[1];
      tileOut.height = pix.shape[0];
      await tf.browser.toPixels(pix, tileOut);
    } finally {
      input.dispose();
      if (out) out.dispose();
      if (pix) pix.dispose();
    }
    // Keep only the core of the tile, dropping the overlap.
    rctx.drawImage(
      tileOut,
      (x - sx) * scale, (y - sy) * scale, w * scale, h * scale,
      x * scale, y * scale, w * scale, h * scale
    );
  }

  async function processRegion(x, y, w, h) {
    if (isCancelled()) throw cancelError();
    try {
      await doTile(x, y, w, h);
    } catch (e) {
      if (e && e.name === 'Cancelled') throw e;
      if (!opts.recover || Math.min(w, h) <= 64) throw e;
      console.warn('Tile failed, retrying in smaller pieces', e);
      onStatus('Low memory: retrying with smaller tiles…');
      await tf.nextFrame();
      const hw = Math.ceil(w / 2);
      const hh = Math.ceil(h / 2);
      const parts = [[0, 0, hw, hh], [hw, 0, w - hw, hh], [0, hh, hw, h - hh], [hw, hh, w - hw, h - hh]];
      for (const [dx, dy, pw, ph] of parts) {
        if (pw > 0 && ph > 0) await processRegion(x + dx, y + dy, pw, ph);
      }
      return;
    }
    donePx += w * h;
    const frac = Math.min(1, donePx / totalPx);
    const elapsed = (performance.now() - t0) / 1000;
    onProgress(frac, frac > 0.03 && frac < 1 ? (elapsed / frac) * (1 - frac) : null);
    await tf.nextFrame();
  }

  for (let y = 0; y < H; y += T) {
    for (let x = 0; x < W; x += T) {
      await processRegion(x, y, Math.min(T, W - x), Math.min(T, H - y));
    }
  }

  tileIn.width = tileIn.height = tileOut.width = tileOut.height = 0;
  return { canvas: res, backend, model: opts.model, tile: T };
}
