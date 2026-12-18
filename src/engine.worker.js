import { createCore } from './core.js';

const core = createCore();

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      self.postMessage({ id: m.id, backend: await core.init(m.backend) });
    } else if (m.type === 'level') {
      self.postMessage({ id: m.id, backend: await core.setLevel(m.level) });
    } else if (m.type === 'load') {
      await core.load(m.model, m.scale);
      self.postMessage({ id: m.id });
    } else if (m.type === 'run') {
      const out = await core.run({ data: new Uint8Array(m.buffer), width: m.width, height: m.height });
      self.postMessage(
        { id: m.id, buffer: out.data.buffer, width: out.width, height: out.height, ok: out.ok },
        [out.data.buffer]
      );
    }
  } catch (err) {
    self.postMessage({ id: m.id, error: String((err && err.message) || err) });
  }
};
