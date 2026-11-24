// Checks the recipe photo BEFORE its link is saved with the recipe.
// Only the LINK is kept (Spoonacular's terms allow storing the image URL, not a copy), so the photo
// is downloaded once here, checked, and thrown away. It must be:
//   - on Spoonacular's picture server, in its normal "/recipes/<id>-<size>.jpg|png" form
//     (no other host, port, password, query or #part: nothing that could point somewhere else)
//   - a REAL picture: the first bytes (magic number) say JPEG, PNG or WebP, not HTML or a script
//   - small (at most 2 MB, same as the Recipe Library's own uploads)
//   - CLEAN: no hidden data inside. Photos can carry the GPS position where they were taken, the
//     camera owner's name, comments or links (EXIF, XMP, IPTC, text chunks), or extra data glued
//     after the picture. Any of that -> refused. (Spoonacular's own photos have none.)
// If the check fails the recipe is still saved, just without the photo.
const { AppError } = require('../../../auth/backend/errors');

const PHOTO_LINK = /^https:\/\/img\.spoonacular\.com\/recipes\/[0-9]{1,10}-[0-9]{2,4}x[0-9]{2,4}\.(jpg|jpeg|png)$/;
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 5000;

const refused = (reason) => Object.assign(new AppError(422, 'PHOTO_REFUSED', 'The recipe photo could not be used.'), { reason });

function typeOf(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// JPEG: a list of segments FF xx [length]. Only the plain JFIF header (APP0), the picture tables and
// the picture itself are allowed. APP1 = EXIF/XMP (GPS, camera, links), APP2-APP15 = other
// metadata, FFFE = free-text comment. Nothing may follow the end marker FF D9.
function cleanJpeg(bytes) {
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return 'broken';
    const marker = bytes[i + 1];
    if (marker === 0xda) break; // start of the picture data
    if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) return 'hidden data';
    i += 2 + bytes.readUInt16BE(i + 2);
  }
  const end = bytes.lastIndexOf(Buffer.from([0xff, 0xd9]));
  if (end === -1) return 'broken';
  if (end + 2 !== bytes.length) return 'data after the picture';
  return null;
}

// PNG: a list of chunks [length][type][data][crc]. Text and EXIF chunks are refused, and the file
// must end exactly after the IEND chunk.
function cleanPng(bytes) {
  let i = 8;
  while (i + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(i);
    const type = bytes.toString('latin1', i + 4, i + 8);
    if (['tEXt', 'iTXt', 'zTXt', 'eXIf'].includes(type)) return 'hidden data';
    i += 12 + length;
    if (type === 'IEND') return i === bytes.length ? null : 'data after the picture';
  }
  return 'broken';
}

// WebP: RIFF chunks. EXIF and XMP chunks are refused; the RIFF size must match the file.
function cleanWebp(bytes) {
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return 'data after the picture';
  let i = 12;
  while (i + 8 <= bytes.length) {
    const type = bytes.toString('latin1', i, i + 4);
    if (type === 'EXIF' || type === 'XMP ') return 'hidden data';
    const size = bytes.readUInt32LE(i + 4);
    i += 8 + size + (size % 2);
  }
  return null;
}

// Reads at most MAX_PHOTO_BYTES: a huge or endless answer can't fill the memory.
async function readLimited(res) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > MAX_PHOTO_BYTES) throw refused('too large');
  const parts = [];
  let total = 0;
  for await (const part of res.body) {
    total += part.length;
    if (total > MAX_PHOTO_BYTES) throw refused('too large');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

// Returns the link if the photo passes every check; throws a "refused" error (with a reason) if not.
async function checkRecipePhoto(link, fetchImpl = fetch) {
  if (typeof link !== 'string' || !PHOTO_LINK.test(link)) throw refused('not a Spoonacular photo link');

  let res;
  try {
    // no redirects: the answer must come from img.spoonacular.com itself, not from a place it points to
    res = await fetchImpl(link, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw refused('could not download');
  }
  if (res.status !== 200) throw refused(`answer ${res.status}`);
  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) throw refused('not an image type');

  const bytes = await readLimited(res);
  const type = typeOf(bytes);
  if (!type || `image/${type}` !== contentType) throw refused('not a real picture'); // the bytes must match the label

  const problem = { jpeg: cleanJpeg, png: cleanPng, webp: cleanWebp }[type](bytes);
  if (problem) throw refused(problem);
  return link;
}

module.exports = { checkRecipePhoto, PHOTO_LINK, MAX_PHOTO_BYTES };
