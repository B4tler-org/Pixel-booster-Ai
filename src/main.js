import './style.css';
import {
  validateFile, loadOriented, hasAlpha, applyAlpha, encode, thumbnail,
  fmtBytes, OUT_WARN_PX, OUT_MAX_PX
} from './image-utils.js';

const $ = (s) => document.querySelector(s);
const show = (el, on = true) => { el.hidden = !on; };

const state = {
  file: null, canvas: null, alpha: false, busy: false,
  origUrl: null, resultUrl: null, result: null, scale: 2, zoom: 1, history: [], cancel: false
};

const el = {
  dz: $('#dropzone'), file: $('#file'), err: $('#error'), preview: $('#preview'),
  pImg: $('#previewImg'), name: $('#infoName'), dims: $('#infoDims'), size: $('#infoSize'),
  warn: $('#warn'), btn: $('#enhanceBtn'), prog: $('#progress'), fill: $('#barFill'), status: $('#status'),
  result: $('#result'), stage: $('#stage'), handle: $('#handle'), before: $('#beforeImg'), after: $('#afterImg'),
  scroller: $('#scroller'), compare: $('#compare'), zoomLabel: $('#zoomLabel'),
  outDims: $('#outDims'), outSize: $('#outSize'), outBackend: $('#outBackend'),
  hCard: $('#historyCard'), hList: $('#historyList')
};

const getScale = () => Number(document.querySelector('input[name=scale]:checked').value);
const getCat = () => document.querySelector('input[name=cat]:checked').value;

function setError(msg) { el.err.textContent = msg || ''; show(el.err, !!msg); }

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

/* ---------- Options and warnings ---------- */
document.querySelectorAll('input[name=scale]').forEach((r) => r.addEventListener('change', updateWarn));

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
  } else if (navigator.deviceMemory && navigator.deviceMemory <= 2) {
    msg = 'This device reports low memory. Close other tabs before enhancing.';
  }
  el.warn.className = cls;
  el.warn.textContent = msg;
  show(el.warn, !!msg);
}

/* ---------- Enhance ---------- */
el.btn.addEventListener('click', enhance);
$('#cancelBtn').addEventListener('click', () => { state.cancel = true; el.status.textContent = 'Cancelling after the current tile…'; });

async function enhance() {
  if (state.busy || !state.canvas) return;
  const s = getScale();
  const cat = getCat();
  const outPx = state.canvas.width * s * state.canvas.height * s;
  if (outPx > OUT_MAX_PX) return updateWarn();
  if (outPx > OUT_WARN_PX && !confirm('This is a large image. It may take several minutes and use a lot of memory. Continue?')) return;

  state.busy = true;
  state.cancel = false;
  el.btn.disabled = true;
  el.btn.textContent = 'Processing…';
  show(el.prog);
  el.fill.style.width = '0%';
  el.status.textContent = 'Downloading AI engine…';
  let wake = null;
  try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }

  try {
    const { upscaleCanvas } = await import('./upscaler.js');
    const { canvas, backend } = await upscaleCanvas(
      state.canvas, s,
      (t) => { el.status.textContent = t; },
      (p, d, t) => { el.fill.style.width = Math.round(p * 100) + '%'; el.status.textContent = `Enhancing… ${Math.round(p * 100)}% (tile ${d}/${t})`; },
      () => state.cancel
    );
    if (state.alpha) applyAlpha(canvas, state.canvas);
    const png = await encode(canvas, 'image/png');
    await showResult(canvas, png, s, cat, backend);
    el.fill.style.width = '100%';
    el.status.textContent = 'Done.';
  } catch (e) {
    console.error(e);
    if (e && e.name === 'Cancelled') { el.status.textContent = 'Cancelled.'; return; }
    const m = String(e && e.message || e).toLowerCase();
    let msg = 'Processing failed. Try a smaller image or 2x.';
    if (m.includes('memory') || m.includes('webgl') || m.includes('texture') || m.includes('context')) {
      msg = 'Your device ran out of graphics memory. Close other tabs and try a smaller image or 2x.';
    } else if (m.includes('fetch') || m.includes('network') || m.includes('load')) {
      msg = 'Could not download the AI model. Check your connection and try again.';
    }
    setError(msg + ' [Details: ' + String((e && e.message) || e).slice(0, 220) + ']');
    show(el.prog, false);
  } finally {
    if (wake) wake.release().catch(() => {});
    state.busy = false;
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
async function showResult(canvas, pngBlob, scale, cat, backend) {
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = URL.createObjectURL(pngBlob);
  state.result = { canvas, scale, name: state.file.name.replace(/\.[^.]+$/, '') };
  el.before.src = state.origUrl;
  el.after.src = state.resultUrl;
  el.outDims.textContent = `${canvas.width} × ${canvas.height} px`;
  el.outSize.textContent = `PNG ${fmtBytes(pngBlob.size)}`;
  el.outBackend.textContent = `Processed with ${backend}${state.alpha ? ' · transparency resized with standard interpolation' : ''}`;
  setZoom(1);
  setPos(50);
  show(el.result);
  el.result.scrollIntoView({ behavior: 'smooth', block: 'start' });

  state.history.unshift({
    id: Date.now(), name: state.file.name, scale, cat, thumb: thumbnail(canvas),
    dims: `${canvas.width}×${canvas.height}`, blob: pngBlob
  });
  state.history = state.history.slice(0, 8);
  renderHistory();
}

let dragging = false;
function setPos(p) {
  p = Math.min(100, Math.max(0, p));
  el.stage.style.setProperty('--pos', p + '%');
  el.handle.setAttribute('aria-valuenow', Math.round(p));
}
el.handle.addEventListener('pointerdown', (e) => { dragging = true; el.handle.setPointerCapture(e.pointerId); });
el.handle.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const r = el.stage.getBoundingClientRect();
  setPos(((e.clientX - r.left) / r.width) * 100);
});
['pointerup', 'pointercancel'].forEach((t) => el.handle.addEventListener(t, () => { dragging = false; }));
el.handle.addEventListener('keydown', (e) => {
  const v = Number(el.handle.getAttribute('aria-valuenow'));
  if (e.key === 'ArrowLeft') setPos(v - 5);
  if (e.key === 'ArrowRight') setPos(v + 5);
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
const FORMATS = { png: ['image/png', undefined, 'png'], jpeg: ['image/jpeg', 0.95, 'jpg'], webp: ['image/webp', 0.95, 'webp'] };

document.querySelectorAll('[data-fmt]').forEach((b) => b.addEventListener('click', async () => {
  if (!state.result) return;
  const [type, q, ext] = FORMATS[b.dataset.fmt];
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
  document.querySelector('input[name=scale][value="2"]').checked = true;
  document.querySelector('input[name=cat]').checked = true;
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
    li.querySelector('.muted').textContent = `${h.scale}x · ${h.cat} · ${h.dims} px`;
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
  g.addColorStop(0, `hsl(${hue},70%,25%)`);
  g.addColorStop(1, `hsl(${hue + 50},80%,60%)`);
  x.fillStyle = g; x.fillRect(0, 0, w, h);
  x.fillStyle = '#ffe9a8'; x.beginPath(); x.arc(w * 0.7, h * 0.3, h * 0.12, 0, 7); x.fill();
  [[0.75, 0.25], [0.85, 0.15]].forEach(([y, a], i) => {
    x.fillStyle = `hsla(${hue + 200},40%,${12 + i * 6}%,1)`;
    x.beginPath(); x.moveTo(0, h);
    for (let t = 0; t <= 1.001; t += 0.05) x.lineTo(t * w, h * (y - a * Math.sin(t * 5 + i * 2) * 0.4));
    x.lineTo(w, h); x.fill();
  });
}
const gal = $('#galGrid');
[210, 280, 160].forEach((hue) => {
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
