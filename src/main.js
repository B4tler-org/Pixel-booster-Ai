import '@fontsource-variable/inter';
import '@fontsource-variable/outfit';
import './style.css';
import {
  validateFile, loadOriented, hasAlpha, applyAlpha, encode, thumbnail,
  fmtBytes, OUT_WARN_PX, OUT_MAX_PX
} from './image-utils.js';
import { getSettings, saveSettings, resetSettings, applyTheme } from './settings.js';

const $ = (s) => document.querySelector(s);
const show = (el, on = true) => { el.hidden = !on; };

const MODEL_NAMES = { slim: 'ESRGAN Slim', medium: 'ESRGAN Medium', thick: 'ESRGAN Thick' };
const MODEL_NOTES = {
  slim: 'ESRGAN Slim: smallest download and fastest. Best for phones and large photos.',
  medium: 'ESRGAN Medium: finer detail than Fast, but slower and a larger download.',
  thick: 'ESRGAN Thick: highest quality, slowest, and needs the most memory.'
};

const state = {
  file: null, canvas: null, alpha: false, busy: false, cancel: false,
  origUrl: null, resultUrl: null, result: null, zoom: 1, history: [], backend: null
};

const el = {
  dz: $('#dropzone'), file: $('#file'), err: $('#error'), preview: $('#preview'),
  pImg: $('#previewImg'), name: $('#infoName'), dims: $('#infoDims'), size: $('#infoSize'),
  warn: $('#warn'), btn: $('#enhanceBtn'), prog: $('#progress'), fill: $('#barFill'), status: $('#status'),
  result: $('#result'), stage: $('#stage'), handle: $('#handle'), before: $('#beforeImg'), after: $('#afterImg'),
  compare: $('#compare'), zoomLabel: $('#zoomLabel'), modelNote: $('#modelNote'),
  outDims: $('#outDims'), outSize: $('#outSize'), outBackend: $('#outBackend'),
  hCard: $('#historyCard'), hList: $('#historyList')
};

const getScale = () => Number(document.querySelector('input[name=scale]:checked').value);
const getModel = () => document.querySelector('input[name=model]:checked').value;
const getCat = () => document.querySelector('input[name=cat]:checked').value;

function setError(msg) { el.err.textContent = msg || ''; show(el.err, !!msg); }

/* ---------- Settings and theme ---------- */
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

function syncControls() {
  const st = getSettings();
  const sc = document.querySelector(`input[name=scale][value="${st.scale}"]`);
  if (sc) sc.checked = true;
  const md = document.querySelector(`input[name=model][value="${st.model}"]`);
  if (md) md.checked = true;
  el.modelNote.textContent = MODEL_NOTES[getModel()];
  document.querySelectorAll('[data-setting]').forEach((c) => {
    const v = st[c.dataset.setting];
    if (c.type === 'checkbox') c.checked = !!v;
    else c.value = String(v);
  });
  $('#qualityOut').textContent = st.quality;
}

document.querySelectorAll('[data-setting]').forEach((c) => {
  c.addEventListener('change', () => {
    const k = c.dataset.setting;
    let v;
    if (c.type === 'checkbox') v = c.checked;
    else if (c.type === 'range' || c.dataset.num) v = Number(c.value);
    else v = c.value;
    saveSettings({ [k]: v });
    if (k === 'theme') applyTheme();
    if (k === 'quality') $('#qualityOut').textContent = v;
  });
});
$('#setQuality').addEventListener('input', (e) => { $('#qualityOut').textContent = e.target.value; });

document.querySelectorAll('input[name=scale]').forEach((r) => r.addEventListener('change', () => {
  saveSettings({ scale: getScale() });
  updateWarn();
}));
document.querySelectorAll('input[name=model]').forEach((r) => r.addEventListener('change', () => {
  saveSettings({ model: getModel() });
  el.modelNote.textContent = MODEL_NOTES[getModel()];
  updateWarn();
}));

$('#resetSettings').addEventListener('click', () => {
  resetSettings();
  applyTheme();
  syncControls();
  updateWarn();
});
$('#clearHistory2').addEventListener('click', () => { state.history = []; renderHistory(); });

function deviceInfo() {
  let gl = 'Unavailable';
  try {
    const c = document.createElement('canvas');
    if (c.getContext('webgl2') || c.getContext('webgl')) gl = 'Available';
  } catch { /* ignore */ }
  const items = [
    `WebGPU: ${navigator.gpu ? 'Available' : 'Unavailable'}`,
    `WebGL: ${gl}`,
    `Device memory: ${navigator.deviceMemory ? '~' + navigator.deviceMemory + ' GB' : 'unknown'}`,
    `CPU threads: ${navigator.hardwareConcurrency || 'unknown'}`,
    `AI processor in use: ${state.backend || 'not started yet'}`,
    `Terms accepted: ${accepted ? 'yes' : 'no'}`
  ];
  $('#devInfo').innerHTML = '';
  items.forEach((t) => { const li = document.createElement('li'); li.textContent = t; $('#devInfo').appendChild(li); });
}

/* ---------- Simple page router (#about, #terms, #privacy, #settings) ---------- */
const PAGES = ['about', 'terms', 'privacy', 'settings'];
const TITLES = { about: 'About', terms: 'Terms & Conditions', privacy: 'Privacy Policy', settings: 'Settings' };
function routeNow() {
  const h = location.hash.replace('#', '');
  const isPage = PAGES.includes(h);
  show($('#top'), !isPage);
  show($('#pages'), isPage);
  PAGES.forEach((p) => show($('#page-' + p), p === h));
  document.title = isPage ? `${TITLES[h]} – PixelBoost AI` : 'PixelBoost AI – Make Every Pixel Count';
  if (h === 'settings') deviceInfo();
  document.querySelectorAll('#dock a').forEach((a) => a.classList.toggle('active', a.dataset.t === h));
  updateConsent();
  if (isPage) window.scrollTo(0, 0);
  else if (h) requestAnimationFrame(() => { const t = document.getElementById(h); if (t) t.scrollIntoView(); });
}
let lastIsPage = false;
function route() {
  const isPage = PAGES.includes(location.hash.replace('#', ''));
  const animate = isPage !== lastIsPage && document.startViewTransition && !state.busy
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  lastIsPage = isPage;
  if (animate) document.startViewTransition(routeNow); else routeNow();
}
window.addEventListener('hashchange', route);

/* ---------- Upload ---------- */
el.dz.addEventListener('click', () => el.file.click());
el.dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.file.click(); } });
el.file.addEventListener('change', () => { if (el.file.files[0]) handleFile(el.file.files[0]); el.file.value = ''; });
['dragenter', 'dragover'].forEach((t) => el.dz.addEventListener(t, (e) => { e.preventDefault(); el.dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => el.dz.addEventListener(t, (e) => { e.preventDefault(); el.dz.classList.remove('over'); }));
el.dz.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) handleFile(f); });
$('#replaceBtn').addEventListener('click', () => el.file.click());
$('#removeBtn').addEventListener('click', clearImage);
$('#anotherBtn').addEventListener('click', () => { clearImage(); el.file.click(); });

async function handleFile(file) {
  if (!accepted) return updateConsent();
  if (state.busy) return setError('Please wait until processing finishes.');
  const problem = validateFile(file);
  if (problem) return setError(problem);
  setError('');
  try {
    const canvas = await loadOriented(file);
    clearImage();
    state.file = file;
    state.canvas = canvas;
    state.alpha = file.type !== 'image/jpeg' && hasAlpha(canvas);
    state.origUrl = URL.createObjectURL(file);
    el.pImg.src = state.origUrl;
    el.name.textContent = file.name;
    el.dims.textContent = `${canvas.width} × ${canvas.height} px`;
    el.size.textContent = fmtBytes(file.size);
    show(el.preview);
    show(el.dz, false);
    updateWarn();
    warmEngine();
  } catch (e) {
    console.error(e);
    setError('Could not read this image. It may be corrupted or too large for your browser.');
  }
}

function clearImage() {
  if (state.busy) return;
  if (state.origUrl) URL.revokeObjectURL(state.origUrl);
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  Object.assign(state, { file: null, canvas: null, alpha: false, origUrl: null, resultUrl: null, result: null });
  el.pImg.removeAttribute('src');
  el.before.removeAttribute('src');
  el.after.removeAttribute('src');
  show(el.preview, false);
  show(el.dz);
  show(el.result, false);
  show(el.prog, false);
  show(el.warn, false);
  el.btn.disabled = true;
}

/* ---------- Warnings ---------- */
function updateWarn() {
  if (!state.canvas) { el.btn.disabled = true; return; }
  const s = getScale();
  const outPx = state.canvas.width * s * state.canvas.height * s;
  const mp = (outPx / 1e6).toFixed(1);
  let msg = '';
  let cls = 'msg warn';
  el.btn.disabled = false;
  if (outPx > OUT_MAX_PX) {
    msg = `The result would be ${mp} MP, above the 50 MP safety limit. Choose a smaller image${s === 4 ? ' or 2x' : ''}.`;
    cls = 'msg error';
    el.btn.disabled = true;
  } else if (outPx > OUT_WARN_PX) {
    msg = `Large job: the result will be ${mp} MP. It is processed tile by tile and may take several minutes. Keep this tab open and the screen on.`;
  } else if (getModel() !== 'slim' && outPx > 4e6) {
    msg = 'The Balanced and Best models are much slower on big images. Choose Fast for a quicker result.';
  } else if (navigator.deviceMemory && navigator.deviceMemory <= 2) {
    msg = 'This device reports low memory. Close other tabs before enhancing.';
  }
  el.warn.className = cls;
  el.warn.textContent = msg;
  show(el.warn, !!msg);
}

/* ---------- Enhance ---------- */
function warmEngine() {
  const st = getSettings();
  if (getModel() !== 'slim' || state.busy || (navigator.connection && navigator.connection.saveData)) return;
  const go = () => import('./upscaler.js')
    .then((m) => m.prepareEngine({ model: 'slim', backend: st.backend, thread: st.thread }, getScale()))
    .catch(() => {});
  if ('requestIdleCallback' in window) requestIdleCallback(go, { timeout: 2500 });
  else setTimeout(go, 800);
}

el.btn.addEventListener('click', enhance);
$('#cancelBtn').addEventListener('click', () => { state.cancel = true; el.status.textContent = 'Cancelling after the current tile…'; });

let pending = null;
function paint(p, extra) {
  const scheduled = !!pending;
  pending = { p, extra };
  if (scheduled) return;
  requestAnimationFrame(() => {
    const { p: pp, extra: ee } = pending;
    pending = null;
    el.fill.style.transform = `scaleX(${pp})`;
    el.status.textContent = `Enhancing… ${Math.round(pp * 100)}%${ee}`;
  });
}

function fmtEta(s) { return s > 90 ? `~${Math.round(s / 60)} min left` : `~${Math.max(1, Math.round(s))} s left`; }

async function enhance() {
  if (!accepted) return updateConsent();
  if (state.busy || !state.canvas) return;
  const s = getScale();
  const cat = getCat();
  const st = getSettings();
  const model = getModel();
  const outPx = state.canvas.width * s * state.canvas.height * s;
  if (outPx > OUT_MAX_PX) return updateWarn();
  if (outPx > OUT_WARN_PX && !confirm('This is a large image. It may take several minutes and use a lot of memory. Continue?')) return;

  state.busy = true;
  state.cancel = false;
  document.body.classList.add('processing');
  el.btn.disabled = true;
  el.btn.textContent = 'Processing…';
  setError('');
  show(el.prog);
  el.fill.style.transform = 'scaleX(0)';
  el.status.textContent = 'Downloading AI engine…';
  let wake = null;
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }

  try {
    const { upscaleCanvas } = await import('./upscaler.js');
    const info = await upscaleCanvas(
      state.canvas, s,
      { model, tile: st.tile, overlap: st.overlap, recover: st.recover, backend: st.backend, thread: st.thread, perf: st.performance },
      (t) => { el.status.textContent = t; },
      (p, eta) => paint(p, eta ? ` · ${fmtEta(eta)}` : ''),
      () => state.cancel
    );
    state.backend = info.backend;
    if (state.alpha) applyAlpha(info.canvas, state.canvas);
    const png = await encode(info.canvas, 'image/png');
    await showResult(info, png, s, cat);
    el.fill.style.transform = 'scaleX(1)';
    el.status.textContent = 'Done.';
  } catch (e) {
    console.error(e);
    if (e && e.name === 'Cancelled') { el.status.textContent = 'Cancelled.'; return; }
    const m = String((e && e.message) || e).toLowerCase();
    let msg = 'Processing failed. Try the Fast model, 2x, or a smaller image.';
    if (m.includes('memory') || m.includes('webgl') || m.includes('texture') || m.includes('context')) {
      msg = 'Your device ran out of graphics memory. Close other tabs, try the Fast model, or lower the tile size in Settings.';
    } else if (m.includes('fetch') || m.includes('network') || m.includes('load')) {
      msg = 'Could not download the AI model. Check your connection and try again.';
    }
    setError(msg + ' [Details: ' + String((e && e.message) || e).slice(0, 220) + ']');
    show(el.prog, false);
  } finally {
    if (wake) wake.release().catch(() => {});
    state.busy = false;
    document.body.classList.remove('processing');
    el.btn.textContent = 'Enhance Image';
    updateWarn();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.busy) {
    el.status.textContent = 'Keep this tab open: mobile browsers may pause processing in the background.';
  }
});

/* ---------- Result and compare ---------- */
async function showResult(info, pngBlob, scale, cat) {
  const canvas = info.canvas;
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = URL.createObjectURL(pngBlob);
  state.result = { canvas, scale };
  el.before.src = state.origUrl;
  el.after.src = state.resultUrl;
  el.outDims.textContent = `${canvas.width} × ${canvas.height} px`;
  el.outSize.textContent = `PNG ${fmtBytes(pngBlob.size)}`;
  el.outBackend.textContent = `${MODEL_NAMES[info.model]} · ${info.backend} · ${info.tile}px tiles · ${info.thread === 'worker' ? 'background thread' : 'main thread'}${info.level ? ' · fallback mode ' + info.level : ''}${state.alpha ? ' · transparency resized with standard interpolation' : ''}${info.suspect ? ` · ⚠ ${info.suspect} tile(s) looked unusual. If you see blocky areas, set Processor to CPU only in Settings, or use the Fast model.` : ''}`;
  setZoom(1);
  setPos(50);
  show(el.result);
  el.result.scrollIntoView({ behavior: 'smooth', block: 'start' });

  state.history.unshift({
    name: state.file.name, scale, cat, model: MODEL_NAMES[info.model], thumb: thumbnail(canvas),
    dims: `${canvas.width}×${canvas.height}`, blob: pngBlob
  });
  state.history = state.history.slice(0, 8);
  renderHistory();
}

let dragging = false;
let posPct = 50;
let dragX = 0;
let dragRaf = 0;
function applyPos() {
  // Compositor-only: just a pixel offset in a CSS variable, no layout or repaint of the photo.
  el.stage.style.setProperty('--px', (posPct / 100) * el.stage.clientWidth + 'px');
  el.handle.setAttribute('aria-valuenow', Math.round(posPct));
}
function setPos(p) { posPct = Math.min(100, Math.max(0, p)); applyPos(); }
if ('ResizeObserver' in window) new ResizeObserver(applyPos).observe(el.stage);
el.handle.addEventListener('pointerdown', (e) => { dragging = true; el.handle.setPointerCapture(e.pointerId); });
el.handle.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  dragX = e.clientX;
  if (dragRaf) return;
  dragRaf = requestAnimationFrame(() => {
    dragRaf = 0;
    const r = el.stage.getBoundingClientRect();
    setPos(((dragX - r.left) / r.width) * 100);
  });
});
['pointerup', 'pointercancel'].forEach((t) => el.handle.addEventListener(t, () => { dragging = false; }));
el.handle.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') setPos(posPct - 5);
  if (e.key === 'ArrowRight') setPos(posPct + 5);
});

const ZOOMS = [1, 1.5, 2, 3, 4];
function setZoom(z) {
  state.zoom = z;
  el.stage.style.setProperty('--zoom', z);
  el.zoomLabel.textContent = Math.round(z * 100) + '%';
}
$('#zoomIn').addEventListener('click', () => { const i = ZOOMS.indexOf(state.zoom); setZoom(ZOOMS[Math.min(ZOOMS.length - 1, i + 1)]); });
$('#zoomOut').addEventListener('click', () => { const i = ZOOMS.indexOf(state.zoom); setZoom(ZOOMS[Math.max(0, i - 1)]); });

$('#fsBtn').addEventListener('click', async () => {
  if (document.fullscreenElement) return document.exitFullscreen();
  if (el.compare.classList.contains('fs')) return el.compare.classList.remove('fs');
  try {
    if (el.compare.requestFullscreen) await el.compare.requestFullscreen();
    else el.compare.classList.add('fs');
  } catch {
    el.compare.classList.add('fs');
  }
});

/* ---------- Downloads ---------- */
const FORMATS = { png: ['image/png', 'png'], jpeg: ['image/jpeg', 'jpg'], webp: ['image/webp', 'webp'] };

document.querySelectorAll('[data-fmt]').forEach((b) => b.addEventListener('click', async () => {
  if (!state.result) return;
  const [type, ext] = FORMATS[b.dataset.fmt];
  const q = b.dataset.fmt === 'png' ? undefined : getSettings().quality / 100;
  try {
    const blob = await encode(state.result.canvas, type, q);
    saveBlob(blob, `PixelBoost_${state.result.scale}x.${ext}`);
    el.outSize.textContent = `${ext.toUpperCase()} ${fmtBytes(blob.size)}`;
  } catch (e) {
    setError(e.message);
  }
}));

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ---------- Reset and history ---------- */
$('#resetBtn').addEventListener('click', () => {
  if (state.busy) return;
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = null;
  state.result = null;
  show(el.result, false);
  show(el.prog, false);
  setError('');
  updateWarn();
  document.getElementById('workspace').scrollIntoView({ behavior: 'smooth' });
});

function renderHistory() {
  el.hList.innerHTML = '';
  state.history.forEach((h) => {
    const li = document.createElement('li');
    li.innerHTML = '<img alt=""><div><b></b><div class="muted small"></div></div><button class="btn small ghost" type="button">Download</button>';
    li.querySelector('img').src = h.thumb;
    li.querySelector('b').textContent = h.name;
    li.querySelector('.muted').textContent = `${h.scale}x · ${h.model} · ${h.cat} · ${h.dims} px`;
    li.querySelector('button').addEventListener('click', () => saveBlob(h.blob, `PixelBoost_${h.scale}x.png`));
    el.hList.appendChild(li);
  });
  show(el.hCard, state.history.length > 0);
}
$('#clearHistory').addEventListener('click', () => { state.history = []; renderHistory(); });

/* ---------- Illustrative gallery (drawn in code, NOT model output) ---------- */
function drawScene(c, w, h, hue) {
  c.width = w; c.height = h;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, `hsl(${hue},70%,28%)`);
  g.addColorStop(1, `hsl(${hue + 40},75%,62%)`);
  x.fillStyle = g; x.fillRect(0, 0, w, h);
  x.fillStyle = '#efe8de'; x.beginPath(); x.arc(w * 0.7, h * 0.3, h * 0.12, 0, 7); x.fill();
  [[0.75, 0.25], [0.85, 0.15]].forEach(([y, a], i) => {
    x.fillStyle = `hsl(${hue + 200},40%,${14 + i * 7}%)`;
    x.beginPath(); x.moveTo(0, h);
    for (let t = 0; t <= 1.001; t += 0.05) x.lineTo(t * w, h * (y - a * Math.sin(t * 5 + i * 2) * 0.4));
    x.lineTo(w, h); x.fill();
  });
}
const gal = $('#galGrid');
[210, 352, 28].forEach((hue) => {
  const d = document.createElement('div');
  d.className = 'gcard';
  d.innerHTML = '<canvas class="lo"></canvas><canvas class="hi"></canvas><span class="tag tl">Low-res</span><span class="tag tr">High-res</span>';
  gal.appendChild(d);
  new IntersectionObserver((entries, obs) => {
    if (!entries[0].isIntersecting) return;
    drawScene(d.querySelector('.lo'), 40, 28, hue);
    drawScene(d.querySelector('.hi'), 320, 224, hue);
    obs.disconnect();
  }).observe(d);
});

/* ---------- Terms acceptance gate ---------- */
const CONSENT_KEY = 'pbai.consent.v1';
const CONSENT_VER = '2026-12-18';
let accepted = false;
try { accepted = localStorage.getItem(CONSENT_KEY) === CONSENT_VER; } catch { /* storage unavailable */ }

function updateConsent() {
  const h = location.hash.replace('#', '');
  const open = !accepted && !PAGES.includes(h);
  show($('#consent'), open);
  document.body.classList.toggle('locked', open);
  ['topbar', 'dock', 'shell'].forEach((id) => { const n = document.getElementById(id); if (n) n.inert = open; });
  if (open) $('#acceptBtn').focus({ preventScroll: true });
}
$('#acceptBtn').addEventListener('click', () => {
  accepted = true;
  try { localStorage.setItem(CONSENT_KEY, CONSENT_VER); } catch { /* ignore */ }
  show($('#declineMsg'), false);
  updateConsent();
});
$('#declineBtn').addEventListener('click', () => show($('#declineMsg')));
$('#withdraw').addEventListener('click', () => {
  accepted = false;
  try { localStorage.removeItem(CONSENT_KEY); } catch { /* ignore */ }
  location.hash = '#workspace';
  updateConsent();
});

/* ---------- Decorations ---------- */
document.querySelectorAll('.track').forEach((t) => { t.innerHTML += t.innerHTML; });
if ('IntersectionObserver' in window) {
  const links = [...document.querySelectorAll('#dock a')];
  const io = new IntersectionObserver((entries) => {
    if (PAGES.includes(location.hash.replace('#', ''))) return;
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      links.forEach((a) => a.classList.toggle('active', a.dataset.t === en.target.id));
    });
  }, { rootMargin: '-40% 0px -55% 0px' });
  ['workspace', 'gallery', 'features', 'faq'].forEach((id) => { const n = document.getElementById(id); if (n) io.observe(n); });
}

/* ---------- Model cache, reveal-on-scroll, idle work ---------- */
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
$('#clearModels').addEventListener('click', async () => {
  const b = $('#clearModels');
  try { await caches.delete('pbai-models-v1'); b.textContent = 'Cleared ✓'; } catch { b.textContent = 'Nothing to clear'; }
  setTimeout(() => { b.textContent = 'Clear downloaded AI models'; }, 2000);
});
if ('IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const items = [...document.querySelectorAll('.panel,.tile,.stats>div,.powered')];
  items.forEach((n, i) => { n.classList.add('reveal'); n.style.setProperty('--i', i % 4); });
  const rio = new IntersectionObserver((es) => es.forEach((en) => {
    if (en.isIntersecting) { en.target.classList.add('in'); rio.unobserve(en.target); }
  }), { rootMargin: '0px 0px -6% 0px' });
  items.forEach((n) => rio.observe(n));
}

/* ---------- Start ---------- */
syncControls();
route();
