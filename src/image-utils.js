export const ACCEPT = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const OUT_WARN_PX = 12e6;
export const OUT_MAX_PX = 50e6;

export function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(2) + ' MB';
}

export function validateFile(file) {
  if (!file) return 'No file selected.';
  if (!ACCEPT.includes(file.type)) return 'Unsupported format. Please choose a JPG, PNG or WEBP image.';
  if (file.size > MAX_FILE_BYTES) return `This file is ${fmtBytes(file.size)}. The maximum is 50 MB.`;
  if (file.size === 0) return 'This file is empty.';
  return null;
}

// Decode with EXIF orientation applied, then draw to a canvas.
export async function loadOriented(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bmp = await createImageBitmap(file);
  }
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, 0);
  if (bmp.close) bmp.close();
  return c;
}

export function hasAlpha(canvas) {
  const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

// The model outputs opaque RGB. Resize the original alpha channel smoothly and re-apply it.
export function applyAlpha(result, source) {
  const a = document.createElement('canvas');
  a.width = result.width;
  a.height = result.height;
  const ax = a.getContext('2d');
  ax.imageSmoothingEnabled = true;
  ax.imageSmoothingQuality = 'high';
  ax.drawImage(source, 0, 0, a.width, a.height);
  const rx = result.getContext('2d');
  rx.globalCompositeOperation = 'destination-in';
  rx.drawImage(a, 0, 0);
  rx.globalCompositeOperation = 'source-over';
}

export function encode(canvas, type, quality) {
  let src = canvas;
  if (type === 'image/jpeg') {
    src = document.createElement('canvas');
    src.width = canvas.width;
    src.height = canvas.height;
    const x = src.getContext('2d');
    x.fillStyle = '#fff';
    x.fillRect(0, 0, src.width, src.height);
    x.drawImage(canvas, 0, 0);
  }
  return new Promise((resolve, reject) => {
    src.toBlob(
      (b) => {
        if (!b) return reject(new Error('Could not encode the image. It may be too large for this browser.'));
        if (b.type !== type) return reject(new Error('This browser does not support that format.'));
        resolve(b);
      },
      type,
      quality
    );
  });
}

export function thumbnail(canvas, size = 96) {
  const r = Math.min(size / canvas.width, size / canvas.height, 1);
  const t = document.createElement('canvas');
  t.width = Math.max(1, Math.round(canvas.width * r));
  t.height = Math.max(1, Math.round(canvas.height * r));
  t.getContext('2d').drawImage(canvas, 0, 0, t.width, t.height);
  return t.toDataURL('image/jpeg', 0.7);
}
