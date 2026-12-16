// Makes sense of files that arrive without the usual details. Dragging a picture
// between apps on Android hands the page a bare reference: the name is a number,
// there is no type, and right after a screenshot even the size can still be zero
// because the picture is being written.

const MAGIC = [
  ['image/png', 'png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', 'jpg', [0xff, 0xd8, 0xff]],
  ['image/gif', 'gif', [0x47, 0x49, 0x46, 0x38]],
  ['application/pdf', 'pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['video/webm', 'webm', [0x1a, 0x45, 0xdf, 0xa3]],
  ['audio/mpeg', 'mp3', [0x49, 0x44, 0x33]],
  ['audio/flac', 'flac', [0x66, 0x4c, 0x61, 0x43]],
];
// The brand inside an ISO media file tells pictures from video.
const BRANDS = {
  avif: ['image/avif', 'avif'], avis: ['image/avif', 'avif'],
  heic: ['image/heic', 'heic'], heix: ['image/heic', 'heic'], mif1: ['image/heic', 'heic'],
  'qt  ': ['video/quicktime', 'mov'], 'M4A ': ['audio/mp4', 'm4a'],
};

const hasExtension = (name) => /\.[a-z0-9]{1,8}$/i.test(name);
const untyped = (type) => !type || type === 'application/octet-stream' || type.endsWith('/*');

/** Recognises a common format from its first bytes: [type, extension] or null. */
export async function sniff(blob) {
  const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const text = (from, to) => String.fromCharCode(...head.subarray(from, to));
  for (const [type, ext, bytes] of MAGIC) {
    if (head.length >= bytes.length && bytes.every((byte, i) => head[i] === byte)) return [type, ext];
  }
  if (text(0, 4) === 'RIFF') {
    if (text(8, 12) === 'WEBP') return ['image/webp', 'webp'];
    if (text(8, 12) === 'WAVE') return ['audio/wav', 'wav'];
  }
  if (text(4, 8) === 'ftyp') return BRANDS[text(8, 12)] ?? ['video/mp4', 'mp4'];
  return null;
}

/** Fills in a missing type, and turns a name like "17028" into "image-17028.png". */
export async function describe(name, type, blob) {
  if (!untyped(type) && hasExtension(name)) return { name, type };
  const found = await sniff(blob).catch(() => null);
  if (!found) return { name, type };
  const [realType, ext] = found;
  const kind = realType.split('/')[0];
  const label = /^\d+$/.test(name) && kind !== 'application' ? `${kind}-${name}` : name;
  return { name: hasExtension(name) ? name : `${label}.${ext}`, type: untyped(type) ? realType : type };
}

const READERS = [
  (file) => file.arrayBuffer(),
  (file) => new Response(file).arrayBuffer(),
  (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  }),
];
const RETRY_MS = [0, 250, 500, 1000, 1500];

/** Whether a file needs rescuing before it can be sent. */
export const incomplete = (file) => !file.size || (untyped(file.type) && !hasExtension(file.name));

/**
 * Turns an incomplete file into a normal one held in memory, waiting a few seconds
 * for it to fill up. Returns null if there was never anything in it.
 */
export async function rescue(file, hint = '') {
  for (const wait of RETRY_MS) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    for (const read of READERS) {
      const bytes = await read(file).catch(() => null);
      if (!bytes?.byteLength) continue;
      const { name, type } = await describe(file.name || 'file', file.type || hint, new Blob([bytes]));
      return new File([bytes], name, { type, lastModified: file.lastModified });
    }
    // An empty document with a proper name really is empty: nothing to wait for.
    if (hasExtension(file.name)) return file;
  }
  return null;
}
