import { beforeAll, describe, expect, it } from 'vitest';
import { prepareImage, Rejected, splitRepeats } from '../../src/media/prepare.js';
import { extractMetadata } from '../../src/media/strip.js';
import { leftoverMetadata } from '../../src/media/verify.js';
import { readHeifItems } from '../../src/media/heif.js';
import { EMPTY_XMP, sanitizeXmp } from '../../src/media/xmp.js';
import {
  appleMakerNote, HDR_LEAKS, heifExifPayload, insertAfterSoi, phoneTiff, jpegSegment, LAT, LEAKS, phoneAvif, phoneGif, phoneJpeg, phonePng, phoneWebp, TAKEN_AT, ultraHdrJpeg,
  uprightPng, XMP,
} from './fixtures.js';

const box = (type: string, ...body: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + Buffer.concat(body).length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...body]);
};
const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const HEIC_FTYP = box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1'));

/** A minimal HEIC whose first item is primary, with each item's data in `mdat`. Not decodable, like real HEIC here. */
function craftedHeic(
  items: { type: string; name: string; contentType?: string; uriType?: string; data: Buffer }[],
  { handler = '' } = {},
) {
  const cstr = (s: string) => Buffer.from(`${s}\0`, 'utf8');
  const infes = items.map((item, i) =>
    box('infe', Buffer.from([2, 0, 0, 0]), u16(i + 1), u16(0), Buffer.from(item.type, 'latin1'), cstr(item.name),
      item.contentType ? cstr(item.contentType) : Buffer.alloc(0), item.uriType ? cstr(item.uriType) : Buffer.alloc(0)),
  );
  const meta = (offsets: number[]) =>
    box('meta', Buffer.alloc(4),
      box('hdlr', Buffer.alloc(8), Buffer.from('pict', 'latin1'), Buffer.alloc(12), cstr(handler)),
      box('pitm', Buffer.alloc(4), u16(1)),
      box('iinf', Buffer.alloc(4), u16(items.length), ...infes),
      box('iloc', Buffer.alloc(4), Buffer.from([0x44, 0]), u16(items.length),
        ...items.map((item, i) => Buffer.concat([u16(i + 1), u16(0), u16(1), u32(offsets[i]!), u32(item.data.length)]))));
  const mdatStart = HEIC_FTYP.length + meta(items.map(() => 0)).length + 8;
  const offsets = items.map((_, i) => mdatStart + items.slice(0, i).reduce((n, it) => n + it.data.length, 0));
  return Buffer.concat([HEIC_FTYP, meta(offsets), box('mdat', ...items.map((i) => i.data))]);
}

let upright: Buffer;
beforeAll(async () => {
  upright = await uprightPng();
});

const cases = [
  ['JPEG', () => phoneJpeg(upright, 6), 'jpg', 'image/jpeg'],
  ['Ultra HDR JPEG', () => ultraHdrJpeg(upright), 'jpg', 'image/jpeg'],
  ['PNG', () => phonePng(upright), 'png', 'image/png'],
  ['WebP', () => phoneWebp(upright), 'webp', 'image/webp'],
  ['GIF', () => phoneGif(upright), 'gif', 'image/gif'],
  ['AVIF', () => phoneAvif(upright), 'avif', 'image/avif'],
] as const;

describe('leftoverMetadata', () => {
  // libvips and exifr read no metadata from GIF; the stripper's own tests cover it.
  it.each(cases.filter(([name]) => name !== 'GIF'))('finds the private metadata in an unstripped %s', async (_, make) => {
    expect(await leftoverMetadata(await make())).not.toEqual([]);
  });

  it('names what it found in a phone JPEG', async () => {
    const found = await leftoverMetadata(await phoneJpeg(upright, 6));
    expect(found).toEqual(
      expect.arrayContaining(['IPTC', 'a JPEG comment', 'EXIF Make', 'EXIF GPSLatitude', 'XMP namespace http://ns.adobe.com/photoshop/1.0/']),
    );
  });

  it('catches XMP and comments added back after stripping', async () => {
    const { data } = await prepareImage(await phoneJpeg(upright, 1));
    const xmp = jpegSegment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${XMP}`, 'utf8'));
    expect(await leftoverMetadata(insertAfterSoi(data, [xmp]))).toContain('XMP namespace http://ns.adobe.com/exif/1.0/');
    expect(await leftoverMetadata(insertAfterSoi(data, [jpegSegment(0xfe, Buffer.from('hi'))]))).toEqual(['a JPEG comment']);
  });

  it('flags XMP properties outside the HDR allowlist, even in allowed namespaces', async () => {
    const { data } = await prepareImage(await phoneJpeg(upright, 1));
    const hdrXmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 6.0"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="uuid:private" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" tool="phone"/>
</rdf:RDF></x:xmpmeta>`;
    const xmp = jpegSegment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${hdrXmp}`, 'utf8'));
    expect(await leftoverMetadata(insertAfterSoi(data, [xmp]))).toEqual(['XMP x:xmptk', 'XMP rdf:about', 'XMP tool']);
  });

  it('checks RDF packets without a wrapper, and rejects XMP it cannot inspect', async () => {
    const { data } = await prepareImage(await phoneJpeg(upright, 1));
    const app1 = (xml: string) => jpegSegment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xml}`, 'utf8'));
    const bare = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""
 xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" tool="PRIVATE-PHONE"/></rdf:RDF>`;
    expect(await leftoverMetadata(insertAfterSoi(data, [app1(bare)]))).toEqual(['XMP tool']);
    const unclosed = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description tool="x"/>';
    expect(await leftoverMetadata(insertAfterSoi(data, [app1(unclosed)]))).toEqual(['XMP that could not be read']);
  });

  it.each([
    ['PNG', () => phonePng(upright), 'PNG caBX chunk'],
    ['WebP', () => phoneWebp(upright), 'WebP C2PA chunk'],
    ['AVIF', () => phoneAvif(upright), 'HEIF uuid box'],
  ] as const)('flags a C2PA manifest left in a %s', async (_, make, label) => {
    expect(await leftoverMetadata(await make())).toContain(label);
  });

  it('blanks a second HEIF meta box, and catches EXIF the item parser never saw', async () => {
    const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), phoneTiff(6)]);
    const second = box('meta', Buffer.alloc(4), box('xml ', Buffer.alloc(4), exif));
    const original = Buffer.concat([await phoneAvif(upright), second]);
    const { data } = await prepareImage(original);
    expect(data.length).toBe(original.length);
    expect(data.includes('iPhone')).toBe(false);
    expect(await leftoverMetadata(data)).toEqual([]);
    expect(await leftoverMetadata(Buffer.concat([data, box('mdat', exif)]))).toEqual(['unstripped EXIF']);
    // Without the `Exif\0\0` prefix, nested where items aren't read: still caught by the TIFF header.
    expect(await leftoverMetadata(Buffer.concat([data, box('mdat', phoneTiff(6))]))).toEqual(['unstripped EXIF']);
    expect(await leftoverMetadata(Buffer.concat([data, second]))).toEqual(['HEIF meta box', 'unstripped EXIF']);
  });

  it('rejects unterminated XMP in linear time', async () => {
    const { data } = await prepareImage(await phoneJpeg(upright, 1));
    const openings = Buffer.from('<a:RDF '.repeat(300_000), 'latin1');
    const started = performance.now();
    expect(await leftoverMetadata(Buffer.concat([data, openings]))).toContain('XMP that could not be read');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('rejects files the image library cannot read', async () => {
    expect(await leftoverMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2]))).not.toEqual([]);
  });
});

describe('prepareImage', () => {
  it.each(cases)('strips a %s, keeps date and rounded location, and names the type', async (_, make, ext, mime) => {
    const original = await make();
    const prepared = await prepareImage(original);
    expect(prepared.ext).toBe(ext);
    expect(prepared.mime).toBe(mime);
    expect(prepared.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await leftoverMetadata(prepared.data)).toEqual([]);
    for (const leak of _ === 'Ultra HDR JPEG' ? HDR_LEAKS : LEAKS) expect(prepared.data.includes(leak), leak).toBe(false);
    if (ext !== 'gif') expect(prepared.meta.takenAt).toBe(TAKEN_AT);
    if (['JPEG', 'PNG', 'WebP'].includes(_)) expect(prepared.meta.lat).toBe(Math.round(LAT * 100) / 100);
  });

  it('drops the XMP toolkit attribute that names the writing software', () => {
    const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="XMP Core 6.0.0"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"/></rdf:RDF></x:xmpmeta>`;
    const cleaned = sanitizeXmp(xml)!;
    expect(cleaned).toContain('hdrgm:Version="1.0"');
    expect(cleaned).not.toContain('xmptk');
  });

  it('drops non-HDR namespace declarations from the wrappers, so the cleaned packet passes verification', async () => {
    const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/" xmlns:dc="http://purl.org/dc/elements/1.1/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:exif="http://ns.adobe.com/exif/1.0/">
<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0" exif:Make="PRIVATE"/></rdf:RDF></x:xmpmeta>`;
    const cleaned = sanitizeXmp(xml)!;
    expect(cleaned).toContain('hdrgm:Version="1.0"');
    expect(cleaned).not.toContain('purl.org');
    expect(cleaned).not.toContain('ns.adobe.com/exif');
    const { data } = await prepareImage(await phoneJpeg(upright, 1));
    const app1 = jpegSegment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${cleaned}`, 'utf8'));
    expect(await leftoverMetadata(insertAfterSoi(data, [app1]))).toEqual([]);
  });

  it('drops non-HDR attributes nested inside kept properties', () => {
    const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/">
<Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource" note="PRIVATE-NOTE"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg" tool="PRIVATE-PHONE"/></rdf:li></rdf:Seq></Container:Directory>
</rdf:Description></rdf:RDF></x:xmpmeta>`;
    const cleaned = sanitizeXmp(xml)!;
    expect(cleaned).toContain('Item:Semantic="Primary"');
    expect(cleaned).toContain('rdf:parseType="Resource"');
    expect(cleaned).not.toContain('PRIVATE');
  });

  it('resolves each property by its own namespace, so a rebound HDR prefix cannot smuggle data', () => {
    const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0">
<hdrgm:GPSLatitude xmlns:hdrgm="http://ns.adobe.com/exif/1.0/">35,2.364N PRIVATE-GPS</hdrgm:GPSLatitude>
<x:secret>PRIVATE-WRAPPER</x:secret>
</rdf:Description><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">PRIVATE-OUTSIDE</dc:title></rdf:RDF></x:xmpmeta>`;
    const cleaned = sanitizeXmp(xml)!;
    expect(cleaned).toContain('hdrgm:Version="1.0"');
    expect(cleaned).not.toContain('PRIVATE');
  });

  it('keeps the orientation tag when rotated pixels would exceed the size limit', async () => {
    const original = await phoneWebp(upright);
    const rotated = await prepareImage(original);
    const tagged = await prepareImage(original, { maxBytes: rotated.data.length - 1 });
    expect(tagged.data.length).toBeLessThan(rotated.data.length);
    expect((await extractMetadata(tagged.data)).orientation).toBe(6);
    expect(await leftoverMetadata(tagged.data)).toEqual([]);
  });

  it('rejects files that are not supported images', async () => {
    await expect(prepareImage(Buffer.from('%PDF-1.7 not an image'))).rejects.toThrow(Rejected);
  });

  it('rejects a HEIC container with no image in it', async () => {
    const emptyHeic = Buffer.concat([HEIC_FTYP, box('meta', Buffer.alloc(4))]);
    await expect(prepareImage(emptyHeic)).rejects.toThrow(Rejected);
    expect(await leftoverMetadata(emptyHeic)).toEqual(['a HEIF file with no image in it']);
    const junkPrimary = craftedHeic([{ type: 'junk', name: '', data: Buffer.from('x') }]);
    expect(await leftoverMetadata(junkPrimary)).toEqual(['a HEIF file with no image in it']);
  });

  it('blanks HEIF item names and metadata items it cannot inspect', async () => {
    const heic = craftedHeic([
      { type: 'hvc1', name: 'IMG_1234.HEIC', data: Buffer.from('PIXELS') },
      { type: 'mime', name: '', contentType: 'application/x-iptc', data: Buffer.from('PRIVATE-BYLINE Olive, Kyoto') },
      { type: 'mime', name: 'xmp', contentType: 'application/rdf+xml', data: Buffer.from(EMPTY_XMP) },
      { type: 'uri ', name: '', uriType: 'https://example.com/PRIVATE-ALBUM', data: Buffer.from('x') },
    ]);
    expect(await leftoverMetadata(heic)).toEqual([
      'HEIF item names', 'HEIF item URIs', 'HEIF application/x-iptc item', 'HEIF uri item',
    ]);
    const { data, ext } = await prepareImage(heic);
    expect(ext).toBe('heic');
    expect(await leftoverMetadata(data)).toEqual([]);
    expect(data.includes('IMG_1234')).toBe(false);
    expect(data.includes('PRIVATE')).toBe(false);
    expect(data.includes('PIXELS')).toBe(true);
    expect(readHeifItems(data).map((i) => i.contentType ?? i.type)).toEqual(['hvc1', 'application/x-iptc', 'application/rdf+xml', 'uri ']);
  });

  it('blanks the HEIF handler name, and reduces the Apple maker note to the HDR tags verification allows', async () => {
    const heic = craftedHeic(
      [
        { type: 'hvc1', name: '', data: Buffer.from('PIXELS') },
        { type: 'Exif', name: '', data: heifExifPayload(appleMakerNote()) },
      ],
      { handler: "isaac's phone camera" },
    );
    expect(await leftoverMetadata(heic)).toEqual(expect.arrayContaining(['HEIF hdlr box', 'EXIF MakerNote']));
    const { data } = await prepareImage(heic);
    expect(await leftoverMetadata(data)).toEqual([]);
    expect(data.includes("isaac's phone")).toBe(false);
    expect(data.includes('PRIVATE-UUID')).toBe(false);
    expect(data.includes(Buffer.from('pict', 'latin1'))).toBe(true);
  });

  it('blanks image sequence timestamps, user data, nested meta and data reference URLs', async () => {
    const taken = u32(0xe5a1b2c3); // seconds since 1904, as movie headers count
    const header = (type: string, version: number) =>
      box(type, Buffer.from([version, 0, 0, 0]), ...(version === 1 ? [u32(0), taken, u32(0), taken] : [taken, taken]), Buffer.alloc(20, 1));
    const url = box('url ', Buffer.from([0, 0, 0, 0]), Buffer.from('file:///Users/isaac/PRIVATE-FOLDER/\0', 'latin1'));
    const handler = box('hdlr', Buffer.alloc(8), Buffer.from('vide', 'latin1'), Buffer.alloc(12), Buffer.from('PRIVATE-HANDLER\0', 'latin1'));
    const moov = box('moov',
      header('mvhd', 0),
      box('udta', box('\xa9xyz', Buffer.from('+35.0394+135.7292/', 'latin1'))),
      box('trak',
        header('tkhd', 0),
        box('meta', Buffer.alloc(4), box('xml ', Buffer.alloc(4), Buffer.from('<PRIVATE-NESTED/>'))),
        box('mdia', header('mdhd', 1), handler, box('minf', box('dinf', box('dref', Buffer.alloc(4), u32(1), url))))));
    const heic = Buffer.concat([craftedHeic([{ type: 'hvc1', name: '', data: Buffer.from('PIXELS') }]), moov]);
    expect(await leftoverMetadata(heic)).toEqual(expect.arrayContaining([
      'HEIF mvhd times', 'HEIF udta box', 'HEIF tkhd times', 'HEIF meta box', 'HEIF mdhd times', 'HEIF hdlr box', 'HEIF url box',
    ]));
    const { data } = await prepareImage(heic);
    expect(await leftoverMetadata(data)).toEqual([]);
    expect(data.length).toBe(heic.length);
    for (const leak of ['PRIVATE', '135.7292', taken]) expect(data.includes(leak)).toBe(false);
  });

  it('bounds the HEIF brand scan by the bytes present, whatever size the ftyp box claims', async () => {
    const lying = Buffer.concat([u32(0xffffffff), Buffer.from('ftypisomxxxx', 'latin1'), Buffer.alloc(8)]);
    const started = performance.now();
    await expect(prepareImage(lying)).rejects.toThrow(Rejected);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('removes JFIF and JFXX thumbnails, and flags any left behind', async () => {
    const original = await phoneJpeg(upright, 1);
    const thumb = Buffer.from('THUMB-PIXELS');
    const jfif = jpegSegment(0xe0, Buffer.concat([Buffer.from('JFIF\0\x01\x02\0\0\x01\0\x01', 'latin1'), Buffer.from([2, 2]), thumb]));
    const jfxx = jpegSegment(0xe0, Buffer.concat([Buffer.from('JFXX\0\x10', 'latin1'), thumb]));
    const withThumbs = insertAfterSoi(original, [jfif, jfxx]);
    const { data } = await prepareImage(withThumbs);
    expect(data.includes('THUMB')).toBe(false);
    expect(await leftoverMetadata(data)).toEqual([]);
    expect(await leftoverMetadata(insertAfterSoi(data, [jfxx]))).toContain('a JPEG thumbnail');
  });

  it('rejects images it cannot parse instead of posting them unstripped', async () => {
    await expect(prepareImage(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]))).rejects.toThrow(Rejected);
  });
});

describe('splitRepeats', () => {
  it('keeps the first of each repeated photo, so a picker sending one photo four times stores it once', async () => {
    const photo = await prepareImage(await phoneJpeg(upright, 6));
    const other = await prepareImage(await phonePng(upright));
    const files = [
      { name: 'a.jpg', p: photo },
      { name: 'b.jpg', p: await prepareImage(await phoneJpeg(upright, 6)) },
      { name: 'c.png', p: other },
      { name: 'd.jpg', p: photo },
    ];
    const { unique, repeats } = splitRepeats(files, (f) => f.p.sha256);
    expect(unique.map((f) => f.name)).toEqual(['a.jpg', 'c.png']);
    expect(repeats.map((r) => [r.item.name, r.first.name])).toEqual([['b.jpg', 'a.jpg'], ['d.jpg', 'a.jpg']]);
  });
});
