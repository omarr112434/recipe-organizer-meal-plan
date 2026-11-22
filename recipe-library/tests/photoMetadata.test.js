// Hidden photo metadata (GPS location, camera, owner name) is removed; the picture itself is kept.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stripPhotoMetadata, readTiff } = require('../backend/photoMetadata');
const photos = require('./photos');

const has = (buffer, text) => buffer.includes(Buffer.from(text, 'latin1'));

test('M01 JPEG from a phone: EXIF with GPS, XMP and comment removed; rotation kept; picture data unchanged', () => {
  const original = photos.jpeg({ orientation: 6, gps: true });
  assert.equal(readTiff(photos.exifTiff()).hadLocation, true, 'the test photo really has a GPS block');
  const clean = stripPhotoMetadata(original, 'jpg');
  assert.equal(clean.hadLocation, true);
  assert.deepEqual(clean.removed.sort(), ['comment', 'exif', 'xmp']);
  assert.equal(has(clean.bytes, 'Owner: Ahmed'), false, 'XMP owner name gone');
  assert.equal(has(clean.bytes, 'Taken at home'), false, 'comment gone');
  // the only EXIF left is the tiny rotation block: no GPS pointer (0x8825) inside it
  const exifAt = clean.bytes.indexOf(Buffer.from('Exif\0\0', 'latin1'));
  const info = readTiff(clean.bytes.subarray(exifAt + 6));
  assert.equal(info.orientation, 6, 'rotation kept, so the photo is not shown sideways');
  assert.equal(info.hadLocation, false);
  // the picture part (from SOS to the end) is byte-for-byte the same
  const sos = (b) => b.subarray(b.indexOf(Buffer.from([0xff, 0xda])));
  assert.equal(sos(clean.bytes).equals(sos(original)), true);
  assert.equal(clean.bytes.subarray(0, 2).toString('hex'), 'ffd8');
  // cleaning twice changes nothing more
  assert.equal(stripPhotoMetadata(clean.bytes, 'jpg').changed, false);
});

test('M02 JPEG that needs no rotation: no EXIF block at all is left', () => {
  const clean = stripPhotoMetadata(photos.jpeg({ orientation: 1 }), 'jpg');
  assert.equal(clean.bytes.includes(Buffer.from('Exif\0\0', 'latin1')), false);
});

test('M03 PNG: eXIf and text chunks with a position removed, image chunks kept', () => {
  const clean = stripPhotoMetadata(photos.png(), 'png');
  assert.equal(clean.hadLocation, true);
  assert.deepEqual(clean.removed.sort(), ['exif', 'text']);
  assert.equal(has(clean.bytes, 'GPS 30.0459'), false);
  for (const kept of ['IHDR', 'IDAT', 'IEND']) assert.equal(has(clean.bytes, kept), true, kept);
});

test('M04 WebP: EXIF and XMP chunks removed, header flags and RIFF size updated', () => {
  const clean = stripPhotoMetadata(photos.webp(), 'webp');
  assert.equal(clean.hadLocation, true);
  assert.deepEqual(clean.removed.sort(), ['exif', 'xmp']);
  assert.equal(has(clean.bytes, 'EXIF') || has(clean.bytes, 'XMP '), false);
  assert.equal(clean.bytes.readUInt32LE(4), clean.bytes.length - 8, 'RIFF size matches');
  const vp8x = clean.bytes.indexOf(Buffer.from('VP8X', 'latin1'));
  assert.equal(clean.bytes[vp8x + 8] & 0x0c, 0, 'header no longer announces EXIF/XMP');
});

test('M05 photos without metadata are left exactly as they are', () => {
  for (const [type, make] of [['jpg', photos.jpeg], ['png', photos.png], ['webp', photos.webp]]) {
    const plain = make({ metadata: false });
    const clean = stripPhotoMetadata(plain, type);
    assert.equal(clean.changed, false, type);
    assert.equal(clean.bytes.equals(plain), true, type);
  }
});

test('M06 broken files are refused (they will not be stored)', () => {
  const good = photos.jpeg();
  const broken = [
    ['jpg', Buffer.concat([good.subarray(0, 30)])], //                     cut in the middle
    ['jpg', Buffer.from('ffd8ffe0ffff', 'hex')], //                         impossible length
    ['png', Buffer.concat([photos.png().subarray(0, 20)])],
    ['png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40)])], // zero chunk type
    ['webp', Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'latin1')] //         no picture inside
  ];
  for (const [type, bytes] of broken) {
    assert.throws(() => stripPhotoMetadata(bytes, type), { name: 'PhotoFormatError' }, type);
  }
});
