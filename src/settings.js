const KEY = 'pbai.settings.v1';

export const DEFAULTS = {
  theme: 'auto',      // auto | light | dark
  scale: 2,           // 2 | 4
  model: 'slim',      // slim | medium | thick
  backend: 'auto',    // auto | cpu
  performance: 'smooth', // smooth | balanced | fast
  thread: 'worker',   // worker (background thread) | main
  tile: 'auto',       // auto | 128 | 192 | 256 | 384
  overlap: 16,        // pixels of tile overlap
  recover: true,      // split tiles automatically on low memory
  quality: 92         // JPEG / WEBP export quality
};

let cache = null;

export function getSettings() {
  if (cache) return cache;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { /* storage unavailable */ }
  cache = { ...DEFAULTS, ...saved };
  return cache;
}

export function saveSettings(patch) {
  cache = { ...getSettings(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch { /* ignore */ }
  return cache;
}

export function resetSettings() {
  cache = { ...DEFAULTS };
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  return cache;
}

export function applyTheme() {
  const t = getSettings().theme;
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const m = document.querySelector('meta[name=theme-color]');
  if (m) m.setAttribute('content', dark ? '#0b1424' : '#EFE8DE');
}
