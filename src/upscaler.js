import * as tf from '@tensorflow/tfjs';
import Upscaler from 'upscaler';
import x2 from '@upscalerjs/esrgan-slim/2x';
import x4 from '@upscalerjs/esrgan-slim/4x';

const MODELS = { 2: x2, 4: x4 };
let current = null;
let currentScale = null;
let backendPromise = null;

export function initBackend() {
  backendPromise ??= (async () => {
    try {
      if (await tf.setBackend('webgl')) {
        await tf.ready();
        return 'WebGL';
      }
    } catch (e) {
      console.warn('WebGL unavailable, falling back to CPU', e);
    }
    await tf.setBackend('cpu');
    await tf.ready();
    return 'CPU (slow)';
  })();
  return backendPromise;
}

export async function upscaleCanvas(canvas, scale, onStatus, onProgress) {
  const backend = await initBackend();

  if (currentScale !== scale) {
    if (current && current.dispose) current.dispose();
    current = new Upscaler({ model: MODELS[scale] });
    currentScale = scale;
  }

  onStatus('Loading AI model…');
  try {
    await current.warmup([{ patchSize: 64, padding: 2 }]);
  } catch (e) {
    console.warn('Warmup failed, continuing', e);
  }

  onStatus('Enhancing image…');
  const input = tf.browser.fromPixels(canvas);
  let out = null;
  let pix = null;
  try {
    out = await current.upscale(input, {
      output: 'tensor',
      patchSize: 64,
      padding: 2,
      progress: (p) => onProgress(p)
    });
    pix = tf.tidy(() => out.clipByValue(0, 255).round().cast('int32'));
    const res = document.createElement('canvas');
    res.width = pix.shape[1];
    res.height = pix.shape[0];
    await tf.browser.toPixels(pix, res);
    return { canvas: res, backend };
  } finally {
    input.dispose();
    if (out) out.dispose();
    if (pix) pix.dispose();
  }
}
