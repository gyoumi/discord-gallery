// Builds phone-like test photos with known private metadata, so tests can prove it's removed and the image survives.
import piexif from 'piexifjs';
import sharp, { type OutputInfo } from 'sharp';
import { crc32 } from 'node:zlib';

export const TAKEN_AT = '2026:11:14 17:42:03';
export const LAT = 35.0394;
export const LON = 135.7292;
export const LEAKS = ['iPhone 17 Pro', 'Kinkaku', 'ns.adobe.com/xap', 'Photoshop 3.0', TAKEN_AT, 'SN-PRIVATE', "isaac's phone"];
/** A stand-in C2PA content credentials manifest, which can embed EXIF (GPS included) as an assertion. */
export const C2PA = Buffer.from("c2pa manifest: stds.exif GPS 35.0394 by isaac's phone", 'latin1');

const UPRIGHT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160">
  <rect width="240" height="160" fill="#fff"/>
  <rect width="70" height="45" fill="#e03131"/>
  <text x="90" y="125" font-size="120" font-family="sans-serif" font-weight="bold" fill="#111">F</text>
  <circle cx="205" cy="128" r="24" fill="#1c7ed6"/>
</svg>`;

export const uprightPng = () => sharp(Buffer.from(UPRIGHT_SVG)).png().toBuffer();

export type Raw = { data: Buffer; info: OutputInfo };

export async function rawOf(input: Buffer, autoOrient: boolean): Promise<Raw> {
  const img = sharp(input);
  return (autoOrient ? img.rotate() : img).removeAlpha().raw().toBuffer({ resolveWithObject: true });
}

export function meanDiff(a: Raw, b: Raw): number {
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.data.length; i++) sum += Math.abs(a.data[i]! - b.data[i]!);
  return sum / a.data.length;
}

/** Stored pixels that display upright when tagged with `orientation`, using libvips as the reference. */
export async function storedFor(orientation: number, upright: Buffer, uprightRaw: Raw): Promise<Buffer> {
  let best: { candidate: Buffer; diff: number } | null = null;
  for (const angle of [0, 90, 180, 270]) {
    const rotated = await sharp(upright).rotate(angle).png().toBuffer();
    for (const candidate of [rotated, await sharp(rotated).flop().png().toBuffer()]) {
      const tagged = await sharp(candidate).jpeg({ quality: 95 }).withMetadata({ orientation }).toBuffer();
      const diff = meanDiff(await rawOf(tagged, true), uprightRaw);
      if (!best || diff < best.diff) best = { candidate, diff };
    }
  }
  return best!.candidate;
}

export function jpegSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

export const insertAfterSoi = (jpeg: Buffer, segments: Buffer[]) => Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);

export const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    exif:GPSLatitude="35,2.364N" exif:GPSLongitude="135,43.752E" photoshop:City="Kyoto" photoshop:Headline="Kinkaku-ji"/>
</rdf:RDF></x:xmpmeta>`;

const xmpSegment = (xml: string) => jpegSegment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xml}`, 'utf8'));
const binary = (b: Buffer) => b.toString('binary');
const fromBinary = (s: string) => Buffer.from(s, 'binary');

export function phoneExif(orientation: number, thumbnail?: string, makerNote?: Buffer): string {
  const exif: Record<string, unknown> = {
    [piexif.ExifIFD.DateTimeOriginal]: TAKEN_AT,
    [piexif.ExifIFD.LensModel]: 'iPhone 17 Pro back triple camera',
    [piexif.ExifIFD.BodySerialNumber]: 'SN-PRIVATE-12345',
  };
  if (makerNote) exif[piexif.ExifIFD.MakerNote] = binary(makerNote);
  return piexif.dump({
    '0th': {
      [piexif.ImageIFD.Make]: 'Apple',
      [piexif.ImageIFD.Model]: 'iPhone 17 Pro',
      [piexif.ImageIFD.Software]: '26.1',
      [piexif.ImageIFD.Orientation]: orientation,
      [piexif.ImageIFD.DateTime]: TAKEN_AT,
    },
    Exif: exif,
    GPS: {
      [piexif.GPSIFD.GPSLatitudeRef]: 'N',
      [piexif.GPSIFD.GPSLatitude]: piexif.GPSHelper.degToDmsRational(LAT),
      [piexif.GPSIFD.GPSLongitudeRef]: 'E',
      [piexif.GPSIFD.GPSLongitude]: piexif.GPSHelper.degToDmsRational(LON),
    },
    '1st': {},
    thumbnail,
  });
}

/** TIFF block (no `Exif\0\0` prefix) for PNG eXIf / WebP EXIF chunks. */
/** An Exif item's payload as iPhones write it: the offset to the TIFF header, then `Exif\0\0` and the TIFF. */
export const heifExifPayload = (makerNote?: Buffer) => {
  const exif = fromBinary(phoneExif(1, undefined, makerNote));
  const offset = Buffer.alloc(4);
  offset.writeUInt32BE(6);
  return Buffer.concat([offset, exif]);
};
export const phoneTiff = (orientation: number) => fromBinary(phoneExif(orientation)).subarray(6);

export async function phoneJpeg(stored: Buffer, orientation: number, { progressive = false } = {}): Promise<Buffer> {
  const base = await sharp(stored).jpeg({ quality: 92, progressive }).withIccProfile('p3').toBuffer();
  const thumb = await sharp(stored).resize(80).jpeg({ quality: 60 }).toBuffer();
  const withExif = fromBinary(piexif.insert(phoneExif(orientation, binary(thumb)), binary(base)));
  const withExtras = insertAfterSoi(withExif, [
    xmpSegment(XMP),
    jpegSegment(0xed, Buffer.from('Photoshop 3.0\x008BIM\x04\x04\x00\x00\x00\x00\x00\x10\x1c\x02\x5a\x00\x0aKinkaku-ji', 'latin1')),
    jpegSegment(0xe2, Buffer.from('MPF\0II*\0\x08\0\0\0', 'latin1')), // malformed MPF: must not be trusted
    jpegSegment(0xfe, Buffer.from("taken on isaac's phone", 'latin1')),
  ]);
  // Unreferenced image after EOI with its own metadata.
  const trailer = fromBinary(piexif.insert(phoneExif(1), binary(await sharp(stored).resize(60).jpeg().toBuffer())));
  return Buffer.concat([withExtras, trailer]);
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

export async function phonePng(upright: Buffer): Promise<Buffer> {
  const stored = await sharp(upright).rotate(270).png().withIccProfile('p3').toBuffer();
  const extras = Buffer.concat([
    pngChunk('eXIf', phoneTiff(6)),
    pngChunk('tEXt', Buffer.from("Comment\0taken on isaac's phone at Kinkaku-ji", 'latin1')),
    pngChunk('iTXt', Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${XMP}`, 'latin1')),
    pngChunk('tIME', Buffer.from([0x07, 0xea, 11, 14, 17, 42, 3])),
    pngChunk('caBX', C2PA),
  ]);
  const idat = stored.indexOf(Buffer.from('IDAT', 'latin1')) - 4;
  return Buffer.concat([stored.subarray(0, idat), extras, stored.subarray(idat)]);
}

function addWebpChunks(webp: Buffer, extra: [string, Buffer][]): Buffer {
  const chunks: Buffer[] = [];
  for (let i = 12; i < webp.length; ) {
    const size = webp.readUInt32LE(i + 4);
    chunks.push(webp.subarray(i, i + 8 + size + (size % 2)));
    i += 8 + size + (size % 2);
  }
  const vp8x = chunks.find((c) => c.toString('latin1', 0, 4) === 'VP8X')!;
  vp8x[8] = vp8x[8]! | 0x08 | 0x04;
  for (const [fourcc, data] of extra) {
    const head = Buffer.alloc(8);
    head.write(fourcc, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    chunks.push(Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]));
  }
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

export async function phoneWebp(upright: Buffer): Promise<Buffer> {
  const stored = await sharp(upright).rotate(270).png().toBuffer();
  const plain = await sharp(stored).webp({ quality: 90 }).withIccProfile('p3').toBuffer();
  return addWebpChunks(plain, [['EXIF', phoneTiff(6)], ['XMP ', Buffer.from(XMP, 'latin1')], ['C2PA', C2PA]]);
}

export async function phoneGif(upright: Buffer): Promise<Buffer> {
  const gif = await sharp(upright).gif({ loop: 0 }).toBuffer();
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 22]), Buffer.from("taken on isaac's phone", 'latin1'), Buffer.from([0])]);
  const xmpData = Buffer.from(XMP, 'latin1');
  const xmpBlocks: Buffer[] = [];
  for (let i = 0; i < xmpData.length; i += 255) {
    const part = xmpData.subarray(i, i + 255);
    xmpBlocks.push(Buffer.from([part.length]), part);
  }
  const xmpApp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP', 'latin1'), ...xmpBlocks, Buffer.from([0])]);
  return Buffer.concat([gif.subarray(0, -1), comment, xmpApp, gif.subarray(-1)]);
}

// ---------- Ultra HDR JPEG with an Apple HDR maker note and a motion photo trailer ----------

const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  hdrgm: 'http://ns.adobe.com/hdr-gain-map/1.0/',
  Container: 'http://ns.google.com/photos/1.0/container/',
  Item: 'http://ns.google.com/photos/1.0/container/item/',
};
export const HDR_LEAKS = [
  'iPhone 17 Pro', 'Kinkaku', 'Kyoto', 'Photoshop 3.0', TAKEN_AT, '2026-11-14', 'SN-PRIVATE',
  "isaac's phone", 'GPSLatitude', 'MotionPhoto', 'PRIVATE-UUID', 'ftypmp42',
];

export function appleMakerNote(): Buffer {
  const uuid = Buffer.from('PRIVATE-UUID-1234\0', 'latin1');
  const entries: [number, number, number, number | null][] = [
    [0x0001, 9, 1, 14],
    [0x0011, 2, uuid.length, null],
    [0x0021, 10, 1, null],
    [0x0030, 10, 1, null],
  ];
  const headroom = Buffer.alloc(8);
  headroom.writeInt32BE(12, 0);
  headroom.writeInt32BE(10, 4);
  const gain = Buffer.alloc(8);
  gain.writeInt32BE(-3, 0);
  gain.writeInt32BE(100, 4);
  const values = [uuid, headroom, gain];
  const ifd = Buffer.alloc(2 + entries.length * 12 + 4);
  ifd.writeUInt16BE(entries.length, 0);
  let offset = 14 + ifd.length;
  let v = 0;
  entries.forEach(([tag, type, count, inline], n) => {
    const at = 2 + n * 12;
    ifd.writeUInt16BE(tag, at);
    ifd.writeUInt16BE(type, at + 2);
    ifd.writeUInt32BE(count, at + 4);
    if (inline !== null) ifd.writeInt32BE(inline, at + 8);
    else {
      ifd.writeUInt32BE(offset, at + 8);
      offset += values[v++]!.length;
    }
  });
  return Buffer.concat([Buffer.from('Apple iOS\0\0\x01MM', 'latin1'), ifd, ...values]);
}

export function mpfSegmentLE(entries: { attr: number; size: number; offset: number }[]): Buffer {
  const t = Buffer.alloc(50 + entries.length * 16);
  t.write('II*\0', 0, 'latin1');
  t.writeUInt32LE(8, 4);
  t.writeUInt16LE(3, 8);
  const tags: [number, number, number, number][] = [
    [0xb000, 7, 4, Buffer.from('0100', 'latin1').readUInt32LE(0)],
    [0xb001, 4, 1, entries.length],
    [0xb002, 7, entries.length * 16, 50],
  ];
  tags.forEach(([tag, type, count, value], n) => {
    t.writeUInt16LE(tag, 10 + n * 12);
    t.writeUInt16LE(type, 12 + n * 12);
    t.writeUInt32LE(count, 14 + n * 12);
    t.writeUInt32LE(value, 18 + n * 12);
  });
  entries.forEach((e, n) => {
    t.writeUInt32LE(e.attr, 50 + n * 16);
    t.writeUInt32LE(e.size, 54 + n * 16);
    t.writeUInt32LE(e.offset, 58 + n * 16);
  });
  return jpegSegment(0xe2, Buffer.concat([Buffer.from('MPF\0', 'latin1'), t]));
}

export async function ultraHdrJpeg(stored: Buffer): Promise<Buffer> {
  const video = Buffer.from('\0\0\0\x18ftypmp42 motion photo video of Kinkaku-ji', 'latin1');
  const gainXmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${NS.rdf}">
<rdf:Description rdf:about="" xmlns:hdrgm="${NS.hdrgm}" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
 hdrgm:Version="1.0" hdrgm:GainMapMin="0" hdrgm:GainMapMax="2" hdrgm:Gamma="1" hdrgm:OffsetSDR="0.015625"
 hdrgm:OffsetHDR="0.015625" hdrgm:HDRCapacityMin="0" hdrgm:HDRCapacityMax="2" hdrgm:BaseRenditionIsHDR="False" photoshop:City="Kyoto"/>
</rdf:RDF></x:xmpmeta>`;
  const gainBase = await sharp(stored).resize(60).greyscale().jpeg({ quality: 90 }).toBuffer();
  const gain = insertAfterSoi(fromBinary(piexif.insert(phoneExif(1), binary(gainBase))), [xmpSegment(gainXmp)]);

  const primaryXmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${NS.rdf}">
<rdf:Description rdf:about="" xmlns:hdrgm="${NS.hdrgm}" xmlns:Container="${NS.Container}" xmlns:Item="${NS.Item}"
 xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
 hdrgm:Version="1.0" GCamera:MotionPhoto="1" exif:GPSLatitude="35,2.364N" xmp:CreateDate="2026-11-14T17:42:03">
<Container:Directory><rdf:Seq>
<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>
<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${gain.length}"/></rdf:li>
<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="MotionPhoto" Item:Mime="video/mp4" Item:Length="${video.length}" Item:Padding="0"/></rdf:li>
</rdf:Seq></Container:Directory>
</rdf:Description>
<rdf:Description rdf:about="" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:Headline="Kinkaku-ji"/>
</rdf:RDF></x:xmpmeta>`;

  const base = await sharp(stored).jpeg({ quality: 92 }).withIccProfile('p3').toBuffer();
  const withExif = fromBinary(piexif.insert(phoneExif(1, undefined, appleMakerNote()), binary(base)));
  const xmp = xmpSegment(primaryXmp);
  const placeholder = mpfSegmentLE([{ attr: 0, size: 0, offset: 0 }, { attr: 0, size: 0, offset: 0 }]);
  const primaryLength = withExif.length + xmp.length + placeholder.length;
  const mpfBase = 2 + xmp.length + 8;
  const mpf = mpfSegmentLE([
    { attr: 0x20030000, size: primaryLength, offset: 0 },
    { attr: 0, size: gain.length, offset: primaryLength - mpfBase },
  ]);
  return Buffer.concat([withExif.subarray(0, 2), xmp, mpf, withExif.subarray(2), gain, video]);
}

export async function phoneAvif(upright: Buffer): Promise<Buffer> {
  const avif = await sharp(upright)
    .avif({ quality: 70 })
    .withIccProfile('p3')
    .withExif({
      IFD0: { Make: 'Apple', Model: 'iPhone 17 Pro', DateTime: TAKEN_AT },
      IFD2: { DateTimeOriginal: TAKEN_AT, BodySerialNumber: 'SN-PRIVATE-12345' },
    })
    .withXmp(XMP)
    .toBuffer();
  // C2PA in ISO BMFF files is a top-level `uuid` box; appended, it shifts no item offsets.
  const usertype = Buffer.from('d8fec3d61b0e483c92975828877ec481', 'hex');
  const uuid = Buffer.alloc(8);
  uuid.writeUInt32BE(8 + usertype.length + C2PA.length);
  uuid.write('uuid', 4, 'latin1');
  return Buffer.concat([avif, uuid, usertype, C2PA]);
}
