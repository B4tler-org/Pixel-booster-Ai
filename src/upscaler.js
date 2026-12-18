// Tiling orchestrator. The heavy AI work runs in a Web Worker so the page stays smooth.
// If a worker or OffscreenCanvas is unavailable (or fails), it falls back to the main thread.

export const MODEL_LABELS = { slim: 'ESRGAN Slim', medium: 'ESRGAN Medium', thick: 'ESRGAN Thick' };

let engine = null;
let engineCfg = null;
let pendingP = null;
let pendingCfg = null;
let workerBroken = false;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

function serial() {
  let chain = Promise.resolve();
  return (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
}

function disposeEngine() {
  if (engine) { try { engine.dispose(); } catch { /* ignore */ } }
  engine = null;
  engineCfg = null;
}

class WorkerClient {
  constructor() {
    this.w = new Worker(new URL('./engine.worker.js', import.meta.url), { type: 'module' });
    this.nextId = 1;
    this.pending = new Map();
    this.dead = null;
    this.w.onmessage = (e) => {
      const m = e.data;
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error)); else p.res(m);
    };
    this.w.onerror = (e) => {
      this.dead = new Error(e.message || 'Background worker crashed');
      this.pending.forEach((p) => p.rej(this.dead));
      this.pending.clear();
    };
  }
  call(msg, transfer = []) {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((res, rej) => {
      const id = this.nextId++;
      this.pending.set(id, { res, rej });
      this.w.postMessage({ ...msg, id }, transfer);
    });
  }
  terminate() { this.w.terminate(); }
}

async function makeWorkerEngine(pref) {
  let client = new WorkerClient();
  const start = async (level) => {
    try {
      return await withTimeout(client.call({ type: 'init', backend: pref, level }), 25000, 'Background worker timed out');
    } catch (e) {
      client.terminate();
      throw e;
    }
  };
  const m = await start(0);
  const eng = {
    kind: 'worker',
    backend: m.backend,
    level: m.level,
    maxLevel: m.maxLevel,
    load: (model, scale) => client.call({ type: 'load', model, scale }),
    run: (img) => client.call(
      { type: 'run', width: img.width, height: img.height, buffer: img.data.buffer },
      [img.data.buffer]
    ).then((r) => ({ image: new ImageData(new Uint8ClampedArray(r.buffer), r.width, r.height), ok: r.ok })),
    // A fresh worker is the only reliable way to change GPU backend flags.
    setLevel: async (l) => {
      client.terminate();
      client = new WorkerClient();
      const r = await start(l);
      eng.backend = r.backend;
      eng.level = r.level;
      eng.maxLevel = r.maxLevel;
    },
    dispose: () => client.terminate()
  };
  return eng;
}

async function makeMainEngine(pref) {
  const { createCore } = await import('./core.js');
  const core = createCore();
  const m = await core.init(pref, 0, false); // WebGL only on the main thread
  const q = serial();
  return {
    kind: 'main',
    backend: m.backend,
    level: 0,
    maxLevel: 0,
    load: (model, scale) => q(() => core.load(model, scale)),
    run: (img) => q(async () => {
      const o = await core.run(img);
      return { image: new ImageData(o.data, o.width, o.height), ok: o.ok };
    }),
    setLevel: async () => {},
    dispose: () => core.dispose()
  };
}

function getEngine(pref, thread) {
  const cfg = `${pref}|${thread}`;
  if (engine && engineCfg === cfg) return Promise.resolve(engine);
  if (pendingP && pendingCfg === cfg) return pendingP;
  pendingCfg = cfg;
  pendingP = (async () => {
    disposeEngine();
    if (thread === 'worker' && !workerBroken && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
      try {
        const w = await makeWorkerEngine(pref);
        if (pref === 'cpu' || !w.backend.startsWith('CPU')) {
          engine = w;
          engineCfg = cfg;
          return w;
        }
        w.dispose(); // no GPU in the worker: use the main thread, which may still have WebGL
      } catch (e) {
        console.warn('Background engine unavailable, using main thread', e);
        workerBroken = true;
      }
    }
    const m = await makeMainEngine(pref);
    engine = m;
    engineCfg = cfg;
    return m;
  })().finally(() => { if (pendingCfg === cfg) { pendingP = null; pendingCfg = null; } });
  return pendingP;
}

// Start the engine and model in the background so Enhance begins instantly.
export async function prepareEngine(opts, scale) {
  const eng = await getEngine(opts.backend, opts.thread);
  await eng.load(opts.model, scale);
}

function autoTile(backend, model, kind, perf) {
  let t = 256;
  if (backend.startsWith('CPU')) t = 128;
  else {
    const mem = navigator.deviceMemory || 4;
    if (mem <= 2) t = 128;
    else if (mem <= 4) t = 192;
  }
  if (model === 'thick') t = Math.min(t, 192);
  if (kind === 'main') t = Math.min(t, 160); // shorter freezes if we must use the main thread
  // Smaller tiles mean shorter GPU bursts, so the phone can draw the page in between.
  if (perf === 'smooth') t = Math.min(t, 96);
  else if (perf === 'balanced') t = Math.min(t, 128);
  return t;
}

// Watches how smoothly the page is drawing and sets how long to rest between tiles.
function makeThrottle(perf) {
  const target = perf === 'smooth' ? 38 : perf === 'balanced' ? 60 : Infinity; // ms per frame
  let avg = 16.7;
  let last = performance.now();
  let rest = perf === 'fast' ? 0 : 20;
  let running = perf !== 'fast';
  const tick = (t) => {
    const d = t - last;
    last = t;
    if (d < 500) avg = avg * 0.85 + d * 0.15;
    if (running) requestAnimationFrame(tick);
  };
  if (running) requestAnimationFrame(tick);
  return {
    async wait() {
      if (!running) return;
      if (avg > target) rest = Math.min(1200, rest * 1.6 + 15);
      else if (avg < target * 0.75) rest = Math.max(0, rest * 0.7 - 3);
      if (rest > 1) await pause(rest);
    },
    stop() { running = false; }
  };
}

const cancelError = () => {
  const e = new Error('Cancelled');
  e.name = 'Cancelled';
  return e;
};

/**
 * Upscale a canvas tile by tile. Memory use stays flat for any image size.
 * opts: { model, backend, thread, tile, overlap, recover, perf }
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

  const W = canvas.width;
  const H = canvas.height;
  const perf = opts.perf || 'smooth';
  const T = opts.tile === 'auto' ? autoTile(eng.backend, opts.model, eng.kind, perf) : Number(opts.tile);
  let PAD = Number(opts.overlap) || 16;
  if (perf === 'smooth') PAD = Math.min(PAD, 8); // less overlap = less wasted GPU work
  const throttle = makeThrottle(perf);

  const res = document.createElement('canvas');
  res.width = W * scale;
  res.height = H * scale;
  const rctx = res.getContext('2d', { willReadFrequently: true }); // CPU canvas: avoids GPU texture churn
  if (!rctx) throw new Error('Not enough memory for the output image.');
  const src = canvas.getContext('2d', { willReadFrequently: true });

  const totalPx = W * H;
  let donePx = 0;
  let suspect = 0;
  const t0 = performance.now();
  onStatus('Enhancing image…');

  async function doTile(x, y, w, h) {
    const sx = Math.max(0, x - PAD), sy = Math.max(0, y - PAD);
    const ex = Math.min(W, x + w + PAD), ey = Math.min(H, y + h + PAD);
    for (;;) {
      const img = src.getImageData(sx, sy, ex - sx, ey - sy);
      let r;
      try {
        r = await eng.run(img);
      } catch (e) {
        // WebGPU is newer and may lack features on some phones: treat an error like a bad result.
        if (eng.backend === 'WebGPU' && eng.level < eng.maxLevel) { console.warn('WebGPU error', e); r = { ok: false }; }
        else throw e;
      }
      if (!r.ok && !eng.backend.startsWith('CPU') && eng.level < eng.maxLevel) {
        onStatus(eng.backend === 'WebGPU'
          ? 'WebGPU did not work well on this device. Switching to WebGL…'
          : 'Your GPU gave a bad result. Switching to a safer mode…');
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
    const dt = performance.now() - tt;
    if (eng.kind === 'main' && perf !== 'fast') await pause(Math.min(90, dt * 0.45));
    await throttle.wait();
  }

  try {
    for (let y = 0; y < H; y += T) {
      for (let x = 0; x < W; x += T) {
        await processRegion(x, y, Math.min(T, W - x), Math.min(T, H - y));
      }
    }
  } finally {
    throttle.stop();
  }

  return { canvas: res, backend: eng.backend, model: opts.model, tile: T, thread: eng.kind, level: eng.level, suspect };
}
