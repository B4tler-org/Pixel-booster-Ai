// Tiling orchestrator. The heavy AI work runs in a Web Worker so the page stays smooth.
// If a worker or OffscreenCanvas is unavailable (or fails), it falls back to the main thread.

export const MODEL_LABELS = { slim: 'ESRGAN Slim', medium: 'ESRGAN Medium', thick: 'ESRGAN Thick' };

let engine = null;
let engineCfg = null;
let workerBroken = false;
const MAX_GPU_LEVEL = 2; // must match the number of safer GPU modes in core.js

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function disposeEngine() {
  if (engine) { try { engine.dispose(); } catch { /* ignore */ } }
  engine = null;
  engineCfg = null;
}

function makeWorkerEngine(pref) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./engine.worker.js', import.meta.url), { type: 'module' });
    let nextId = 1;
    const pending = new Map();
    const call = (msg, transfer = []) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      w.postMessage({ ...msg, id }, transfer);
    });
    const failAll = (err) => { pending.forEach((p) => p.rej(err)); pending.clear(); };
    w.onmessage = (e) => {
      const m = e.data;
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error)); else p.res(m);
    };
    w.onerror = (e) => {
      const err = new Error(e.message || 'Background worker crashed');
      failAll(err);
      reject(err);
    };
    const timer = setTimeout(() => { w.terminate(); reject(new Error('Background worker timed out')); }, 25000);
    call({ type: 'init', backend: pref }).then((m) => {
      clearTimeout(timer);
      const eng = {
        kind: 'worker',
        backend: m.backend,
        level: 0,
        load: (model, scale) => call({ type: 'load', model, scale }),
        run: (img) => call(
          { type: 'run', width: img.width, height: img.height, buffer: img.data.buffer },
          [img.data.buffer]
        ).then((r) => ({ image: new ImageData(new Uint8ClampedArray(r.buffer), r.width, r.height), ok: r.ok })),
        setLevel: async (l) => { const r = await call({ type: 'level', level: l }); eng.level = l; eng.backend = r.backend; },
        dispose: () => w.terminate()
      };
      resolve(eng);
    }).catch((err) => { clearTimeout(timer); w.terminate(); reject(err); });
  });
}

async function makeMainEngine(pref) {
  const { createCore } = await import('./core.js');
  const core = createCore();
  const backend = await core.init(pref);
  const eng = {
    kind: 'main',
    backend,
    level: 0,
    load: (model, scale) => core.load(model, scale),
    run: async (img) => {
      const o = await core.run(img);
      return { image: new ImageData(o.data, o.width, o.height), ok: o.ok };
    },
    setLevel: async (l) => { eng.backend = await core.setLevel(l); eng.level = l; },
    dispose: () => core.dispose()
  };
  return eng;
}

async function getEngine(pref, thread) {
  const cfg = `${pref}|${thread}`;
  if (engine && engineCfg === cfg) return engine;
  disposeEngine();
  if (thread === 'worker' && !workerBroken && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
    try {
      const w = await makeWorkerEngine(pref);
      if (pref === 'cpu' || w.backend === 'WebGL') {
        engine = w;
        engineCfg = cfg;
        return engine;
      }
      w.dispose(); // no GPU in the worker: use the main thread, which may still have WebGL
    } catch (e) {
      console.warn('Background engine unavailable, using main thread', e);
      workerBroken = true;
    }
  }
  engine = await makeMainEngine(pref);
  engineCfg = cfg;
  return engine;
}

function autoTile(backend, model, kind) {
  let t = 256;
  if (backend.startsWith('CPU')) t = 128;
  else {
    const mem = navigator.deviceMemory || 4;
    if (mem <= 2) t = 128;
    else if (mem <= 4) t = 192;
  }
  if (model === 'thick') t = Math.min(t, 192);
  if (kind === 'main') t = Math.min(t, 160); // shorter freezes if we must use the main thread
  return t;
}

const cancelError = () => {
  const e = new Error('Cancelled');
  e.name = 'Cancelled';
  return e;
};

/**
 * Upscale a canvas tile by tile. Memory use stays flat for any image size.
 * opts: { model, backend, thread, tile, overlap, recover }
 */
export async function upscaleCanvas(canvas, scale, opts, onStatus, onProgress, isCancelled = () => false) {
  onStatus('Starting AI engine…');
  let eng = await getEngine(opts.backend, opts.thread);
  onStatus('Loading AI model…');
  try {
    await eng.load(opts.model, scale);
  } catch (e) {
    if (eng.kind !== 'worker') throw e;
    console.warn('Background model load failed, retrying on main thread', e);
    workerBroken = true;
    disposeEngine();
    eng = await getEngine(opts.backend, 'main');
    await eng.load(opts.model, scale);
  }

  const backend = eng.backend;
  const W = canvas.width;
  const H = canvas.height;
  const T = opts.tile === 'auto' ? autoTile(backend, opts.model, eng.kind) : Number(opts.tile);
  const PAD = Number(opts.overlap) || 16;

  const res = document.createElement('canvas');
  res.width = W * scale;
  res.height = H * scale;
  const rctx = res.getContext('2d');
  if (!rctx) throw new Error('Not enough memory for the output image.');
  const src = canvas.getContext('2d', { willReadFrequently: true });

  const totalPx = W * H;
  let donePx = 0;
  const t0 = performance.now();
  onStatus('Enhancing image…');

  let suspect = 0;
  async function doTile(x, y, w, h) {
    const sx = Math.max(0, x - PAD), sy = Math.max(0, y - PAD);
    const ex = Math.min(W, x + w + PAD), ey = Math.min(H, y + h + PAD);
    for (;;) {
      const img = src.getImageData(sx, sy, ex - sx, ey - sy);
      const r = await eng.run(img);
      if (!r.ok && !eng.backend.startsWith('CPU') && eng.level < MAX_GPU_LEVEL) {
        // The GPU produced a result that does not match the source: switch to a safer GPU mode and redo this tile.
        onStatus('Your GPU gave a bad result. Switching to a safer GPU mode…');
        await eng.setLevel(eng.level + 1);
        await eng.load(opts.model, scale);
        onStatus('Enhancing image…');
        continue;
      }
      if (!r.ok) suspect++;
      // Place the tile, keeping only its core (the overlap is dropped).
      rctx.putImageData(r.image, sx * scale, sy * scale, (x - sx) * scale, (y - sy) * scale, w * scale, h * scale);
      return;
    }
  }

  async function processRegion(x, y, w, h) {
    if (isCancelled()) throw cancelError();
    const tt = performance.now();
    try {
      await doTile(x, y, w, h);
    } catch (e) {
      if (e && e.name === 'Cancelled') throw e;
      if (!opts.recover || Math.min(w, h) <= 64) throw e;
      console.warn('Tile failed, retrying in smaller pieces', e);
      onStatus('Low memory: retrying with smaller tiles…');
      await pause(30);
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
    // On the main thread, rest between tiles so the page can respond to touches.
    const dt = performance.now() - tt;
    await pause(eng.kind === 'main' ? Math.min(90, dt * 0.45) : 0);
  }

  for (let y = 0; y < H; y += T) {
    for (let x = 0; x < W; x += T) {
      await processRegion(x, y, Math.min(T, W - x), Math.min(T, H - y));
    }
  }

  return { canvas: res, backend: eng.backend, model: opts.model, tile: T, thread: eng.kind, level: eng.level, suspect };
}
