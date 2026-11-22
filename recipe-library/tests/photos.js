// Small but well-formed photo files for the tests, with or without hidden metadata
// (like a phone photo: EXIF with a rotation, a GPS position, a camera name).

// EXIF (TIFF, big-endian): IFD0 = Orientation + Make + GPSInfo pointer -> GPS IFD with a latitude
function exifTiff({ orientation = 6, gps = true } = {}) {
  const entries = [[0x0112, 3, 1, orientation << 16]]; // Orientation (SHORT, left-justified)
  if (gps) entries.push([0x8825, 4, 1, 0]); //           GPSInfo pointer (filled below)
  const ifd0Size = 2 + entries.length * 12 + 4;
  const gpsOffset = 8 + ifd0Size;
  const tiff = Buffer.alloc(gps ? gpsOffset + 2 + 12 + 4 + 24 : 8 + ifd0Size);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(entries.length, 8);
  entries.forEach(([tag, type, count, value], i) => {
    const at = 10 + i * 12;
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(tag === 0x8825 ? gpsOffset : value, at + 8);
  });
  if (gps) {
    tiff.writeUInt16BE(1, gpsOffset); //             one GPS entry: GPSLatitude (3 rationals)
    tiff.writeUInt16BE(0x0002, gpsOffset + 2);
    tiff.writeUInt16BE(5, gpsOffset + 4);
    tiff.writeUInt32BE(3, gpsOffset + 6);
    tiff.writeUInt32BE(gpsOffset + 18, gpsOffset + 10);
    [30, 1, 2, 1, 4512, 100].forEach((n, i) => tiff.writeUInt32BE(n, gpsOffset + 18 + i * 4)); // 30°02'45.12"
  }
  return tiff;
}

const segment = (marker, data) => {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
};

function jpeg({ metadata = true, orientation = 6, gps = true } = {}) {
  const parts = [Buffer.from([0xff, 0xd8])];
  parts.push(segment(0xe0, Buffer.concat([Buffer.from('JFIF\0', 'latin1'), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0])])));
  if (metadata) {
    parts.push(segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff({ orientation, gps })])));
    parts.push(segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>Owner: Ahmed</x:xmpmeta>', 'latin1')));
    parts.push(segment(0xfe, Buffer.from('Taken at home', 'latin1')));
  }
  parts.push(segment(0xdb, Buffer.alloc(65, 1))); //  quantisation table (picture data, kept)
  parts.push(segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0x34, 0x56, 0x78]), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]); // CRC not checked by the stripper
};

function png({ metadata = true } = {}) {
  const parts = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.alloc(13, 1))];
  if (metadata) {
    parts.push(chunk('eXIf', exifTiff({ orientation: 1, gps: true })));
    parts.push(chunk('tEXt', Buffer.from('Comment\0GPS 30.0459 31.2357', 'latin1')));
  }
  parts.push(chunk('IDAT', Buffer.from([1, 2, 3, 4])), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const riffChunk = (fourcc, data) => {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
};

function webp({ metadata = true } = {}) {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = metadata ? 0x08 | 0x04 : 0; // flags: has EXIF, has XMP
  const chunks = [riffChunk('VP8X', vp8x)];
  if (metadata) chunks.push(riffChunk('EXIF', exifTiff({ orientation: 1, gps: true })), riffChunk('XMP ', Buffer.from('<x:xmpmeta/>')));
  chunks.push(riffChunk('VP8 ', Buffer.alloc(21, 7)));
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
}

module.exports = { jpeg, png, webp, exifTiff };
