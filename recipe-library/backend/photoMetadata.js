// Removes hidden metadata from photos: EXIF (GPS location, camera, date, owner name), XMP, IPTC,
// comments and text chunks. Phone photos often carry the exact place they were taken, so a shared
// recipe photo could reveal where someone lives. Only metadata blocks are dropped; the picture data
// is copied unchanged. The one useful EXIF value, the rotation of a JPEG, is kept in a tiny new block.
//
// stripPhotoMetadata(bytes, type) -> { bytes, removed: [...], hadLocation, changed }
// Throws if the file is not a well-formed JPEG / PNG / WebP (the caller then refuses it).

class PhotoFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PhotoFormatError';
  }
}
const fail = (why) => {
  throw new PhotoFormatError(why);
};

// ---------- EXIF (TIFF) reading: rotation and "is there a GPS block?" ----------

function readTiff(tiff) {
  const out = { orientation: 1, hadLocation: false };
  if (tiff.length < 8) return out;
  const order = tiff.toString('latin1', 0, 2);
  const little = order === 'II';
  if (!little && order !== 'MM') return out;
  const u16 = (at) => (at + 2 <= tiff.length ? (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)) : null);
  const u32 = (at) => (at + 4 <= tiff.length ? (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)) : null);
  const ifd = u32(4);
  const count = ifd === null ? null : u16(ifd);
  if (count === null || count > 500) return out;
  for (let i = 0; i < count; i += 1) {
    const entry = ifd + 2 + i * 12;
    const tag = u16(entry);
    if (tag === null) break;
    if (tag === 0x0112) out.orientation = u16(entry + 8) || 1; // Orientation (SHORT)
    if (tag === 0x8825) out.hadLocation = true; //                GPSInfo pointer
  }
  if (out.orientation < 1 || out.orientation > 8) out.orientation = 1;
  return out;
}

// A minimal EXIF block that only says how to rotate the picture (no location, camera or date).
function orientationOnlyApp1(orientation) {
  const body = Buffer.alloc(34);
  body.write('Exif\0\0', 0, 'latin1');
  body.write('MM', 6, 'latin1');
  body.writeUInt16BE(0x002a, 8);
  body.writeUInt32BE(8, 10); //       first directory right after the header
  body.writeUInt16BE(1, 14); //       one entry
  body.writeUInt16BE(0x0112, 16); //  Orientation
  body.writeUInt16BE(3, 18); //       SHORT
  body.writeUInt32BE(1, 20); //       one value
  body.writeUInt16BE(orientation, 24);
  body.writeUInt32BE(0, 28); //       no next directory
  return Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([0, 36]), body]);
}

// ---------- JPEG: a list of segments FF xx [length] [data], then the picture (SOS ... EOI) ----------

function stripJpeg(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) fail('not a JPEG');
  const keep = [bytes.subarray(0, 2)];
  const removed = [];
  let orientation = 1;
  let hadLocation = false;
  let afterApp0 = 1; // where to put the rotation block (after JFIF if there is one)
  let i = 2;
  for (;;) {
    if (i + 4 > bytes.length) fail('JPEG ends too early');
    if (bytes[i] !== 0xff) fail('broken JPEG segment');
    const marker = bytes[i + 1];
    if (marker === 0xff) { i += 1; continue; } //            fill byte
    if (marker === 0xd8 || marker === 0xd9) fail('unexpected JPEG marker');
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > bytes.length) fail('broken JPEG segment length');
    const segment = bytes.subarray(i, i + 2 + length);
    const data = bytes.subarray(i + 4, i + 2 + length);

    if (marker === 0xda) { //                                start of the picture data: keep the rest as is
      keep.push(bytes.subarray(i));
      break;
    }
    if (marker === 0xe1 && data.toString('latin1', 0, 6) === 'Exif\0\0') {
      const info = readTiff(data.subarray(6));
      if (segment.equals(orientationOnlyApp1(info.orientation))) { // our own rotation-only block: already clean
        keep.push(segment);
        i += 2 + length;
        continue;
      }
      orientation = info.orientation;
      hadLocation = hadLocation || info.hadLocation;
      removed.push('exif');
    } else if (marker === 0xe1) {
      removed.push('xmp');
    } else if (marker === 0xed) {
      removed.push('iptc');
    } else if (marker === 0xfe) {
      removed.push('comment');
    } else {
      keep.push(segment);
      if (marker === 0xe0) afterApp0 = keep.length;
    }
    i += 2 + length;
  }
  if (orientation !== 1) keep.splice(afterApp0, 0, orientationOnlyApp1(orientation));
  return { bytes: Buffer.concat(keep), removed, hadLocation };
}

// ---------- PNG: signature, then chunks [length][type][data][crc] until IEND ----------

const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

function stripPng(bytes) {
  if (bytes.length < 8 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('not a PNG');
  const keep = [bytes.subarray(0, 8)];
  const removed = [];
  let hadLocation = false;
  let i = 8;
  for (;;) {
    if (i + 12 > bytes.length) fail('PNG ends too early');
    const length = bytes.readUInt32BE(i);
    const type = bytes.toString('latin1', i + 4, i + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || i + 12 + length > bytes.length) fail('broken PNG chunk');
    const chunk = bytes.subarray(i, i + 12 + length);
    if (PNG_DROP.has(type)) {
      const data = bytes.subarray(i + 8, i + 8 + length);
      if (type === 'eXIf') hadLocation = hadLocation || readTiff(data).hadLocation;
      if (type !== 'eXIf' && /gps|latitude|longitude/i.test(data.toString('latin1'))) hadLocation = true;
      removed.push(type === 'eXIf' ? 'exif' : 'text');
    } else {
      keep.push(chunk);
    }
    i += 12 + length;
    if (type === 'IEND') break;
  }
  return { bytes: Buffer.concat(keep), removed, hadLocation };
}

// ---------- WebP: RIFF container, chunks [fourcc][size LE][data][pad to even] ----------

function stripWebp(bytes) {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') fail('not a WebP');
  const end = Math.min(bytes.length, 8 + bytes.readUInt32LE(4));
  const keep = [];
  const removed = [];
  let hadLocation = false;
  let i = 12;
  while (i + 8 <= end) {
    const fourcc = bytes.toString('latin1', i, i + 4);
    const size = bytes.readUInt32LE(i + 4);
    const padded = size + (size % 2);
    if (i + 8 + size > end) fail('broken WebP chunk');
    const chunk = Buffer.from(bytes.subarray(i, Math.min(i + 8 + padded, end)));
    if (fourcc === 'EXIF') {
      let tiff = bytes.subarray(i + 8, i + 8 + size);
      if (tiff.toString('latin1', 0, 6) === 'Exif\0\0') tiff = tiff.subarray(6);
      hadLocation = hadLocation || readTiff(tiff).hadLocation;
      removed.push('exif');
    } else if (fourcc === 'XMP ') {
      removed.push('xmp');
    } else {
      if (fourcc === 'VP8X' && size >= 1) chunk[8] &= ~(0x08 | 0x04); // the header no longer announces EXIF/XMP
      keep.push(chunk);
    }
    i += 8 + padded;
  }
  if (keep.length === 0) fail('WebP has no picture');
  const body = Buffer.concat(keep);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'latin1');
  return { bytes: Buffer.concat([header, body]), removed, hadLocation };
}

function stripPhotoMetadata(bytes, type) {
  const strip = { jpg: stripJpeg, png: stripPng, webp: stripWebp }[type];
  if (!strip) fail('unsupported type');
  const result = strip(bytes);
  return { ...result, removed: [...new Set(result.removed)], changed: result.removed.length > 0 };
}

module.exports = { stripPhotoMetadata, PhotoFormatError, readTiff };
