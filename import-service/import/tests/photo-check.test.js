// The recipe photo check (photo-check.js). The download is FAKED: each test builds the bytes of a
// small picture and answers with them, so no internet is needed.
const test = require('node:test');
const assert = require('node:assert');
const { checkRecipePhoto } = require('../backend/services/photo-check');

const LINK = 'https://img.spoonacular.com/recipes/716429-556x370.jpg';

// a tiny JPEG: start, JFIF header (APP0), one table, picture start, 2 bytes of picture, end
const segment = (marker, body) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};
const jpeg = (...extra) => Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
  ...extra,
  segment(0xdb, Buffer.alloc(65)),
  segment(0xda, Buffer.alloc(10)),
  Buffer.from([0x12, 0x34, 0xff, 0xd9])
]);

const answer = (bytes, type = 'image/jpeg', status = 200) => async () => new Response(bytes, { status, headers: { 'content-type': type } });
const reasonOf = (promise) => promise.then(() => 'ok', (error) => error.reason);

test('P1 a clean Spoonacular photo is accepted (only its link is kept)', async () => {
  assert.strictEqual(await checkRecipePhoto(LINK, answer(jpeg())), LINK);
});

test('P2 only the exact Spoonacular photo address is accepted (nothing else is downloaded)', async () => {
  let downloads = 0;
  const counting = async () => { downloads += 1; return new Response(jpeg(), { headers: { 'content-type': 'image/jpeg' } }); };
  for (const link of [
    'http://img.spoonacular.com/recipes/1-556x370.jpg', 'https://img.spoonacular.com.evil.com/recipes/1-556x370.jpg',
    'https://evil.com/recipes/1-556x370.jpg', 'https://img.spoonacular.com:8443/recipes/1-556x370.jpg',
    'https://user@img.spoonacular.com/recipes/1-556x370.jpg', 'https://img.spoonacular.com/recipes/1-556x370.jpg?track=1',
    'https://img.spoonacular.com/../admin', 'https://img.spoonacular.com/recipes/1-556x370.svg', null, 42]) {
    assert.strictEqual(await reasonOf(checkRecipePhoto(link, counting)), 'not a Spoonacular photo link', String(link));
  }
  assert.strictEqual(downloads, 0);
});

test('P3 hidden data is refused: GPS/EXIF, XMP links, IPTC, comments, data glued after the picture', async () => {
  const exifWithGps = segment(0xe1, Buffer.from('Exif\0\0MM\0*\0\0\0\x08 GPSLatitude 30.0444', 'latin1'));
  const xmpLink = segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>https://evil.com</x:xmpmeta>', 'latin1'));
  const iptc = segment(0xed, Buffer.from('Photoshop 3.0\0 owner name', 'latin1'));
  const comment = segment(0xfe, Buffer.from('see https://evil.com/phish', 'latin1'));
  for (const bad of [jpeg(exifWithGps), jpeg(xmpLink), jpeg(iptc), jpeg(comment)]) {
    assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(bad))), 'hidden data');
  }
  const glued = Buffer.concat([jpeg(), Buffer.from('PK\x03\x04 a hidden zip or script', 'latin1')]);
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(glued))), 'data after the picture');
});

test('P4 not a real picture: HTML or a script labelled as an image, or a label that lies', async () => {
  const html = Buffer.from('<html><script>alert(1)</script></html>');
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(html))), 'not a real picture');
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(jpeg(), 'image/png'))), 'not a real picture');
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(jpeg(), 'image/svg+xml'))), 'not an image type');
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(jpeg(), 'text/html'))), 'not an image type');
});

test('P5 PNG: text chunks refused, clean PNG accepted', async () => {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const png = (...extra) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)), ...extra, chunk('IDAT', Buffer.alloc(8)), chunk('IEND', Buffer.alloc(0))]);
  const pngLink = 'https://img.spoonacular.com/recipes/1-556x370.png';
  assert.strictEqual(await checkRecipePhoto(pngLink, answer(png(), 'image/png')), pngLink);
  assert.strictEqual(await reasonOf(checkRecipePhoto(pngLink, answer(png(chunk('tEXt', Buffer.from('Comment\0https://evil.com'))), 'image/png'))), 'hidden data');
  assert.strictEqual(await reasonOf(checkRecipePhoto(pngLink, answer(png(chunk('eXIf', Buffer.alloc(20))), 'image/png'))), 'hidden data');
});

test('P6 too large, wrong answer, redirects and timeouts are refused', async () => {
  const huge = Buffer.concat([jpeg(), Buffer.alloc(2 * 1024 * 1024)]);
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(huge))), 'too large');
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, answer(jpeg(), 'image/jpeg', 404))), 'answer 404');
  let options;
  await checkRecipePhoto(LINK, async (url, opts) => { options = opts; return new Response(jpeg(), { headers: { 'content-type': 'image/jpeg' } }); });
  assert.strictEqual(options.redirect, 'error'); // never follows a redirect to another place
  assert.ok(options.signal instanceof AbortSignal); // time limit
  assert.strictEqual(await reasonOf(checkRecipePhoto(LINK, async () => { throw new TypeError('fetch failed'); })), 'could not download');
});
