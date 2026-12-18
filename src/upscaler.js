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

const TILE = 256; // source pixels per tile edge
const PAD = 8;    // extra overlap on each side to avoid seams

export async function upscaleCanvas(canvas, scale, onStatus, onProgress, isCancelled = () => false) {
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
  const W = canvas.width;
  const H = canvas.height;
  const res = document.createElement('canvas');
  res.width = W * scale;
  res.height = H * scale;
  const rctx = res.getContext('2d');
  if (!rctx) throw new Error('Not enough memory for the output image.');

  const cols = Math.ceil(W / TILE);
  const rows = Math.ceil(H / TILE);
  const total = cols * rows;
  const tileIn = document.createElement('canvas');
  const tin = tileIn.getContext('2d');
  const tileOut = document.createElement('canvas');
  let done = 0;

  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < cols; tx++) {
      if (isCancelled()) {
        const err = new Error('Cancelled');
        err.name = 'Cancelled';
        throw err;
      }
      const x = tx * TILE, y = ty * TILE;
      const w = Math.min(TILE, W - x), h = Math.min(TILE, H - y);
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

      // Copy only the core of the tile (drop the overlap) into the final image.
      rctx.drawImage(
        tileOut,
        (x - sx) * scale, (y - sy) * scale, w * scale, h * scale,
        x * scale, y * scale, w * scale, h * scale
      );
      done++;
      onProgress(done / total, done, total);
      await tf.nextFrame(); // let the UI breathe
    }
  }
  tileIn.width = tileIn.height = tileOut.width = tileOut.height = 0;
  return { canvas: res, backend };
}
