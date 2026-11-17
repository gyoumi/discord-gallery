import { beforeAll, describe, expect, it } from 'vitest';
import { prepareImage, Rejected } from '../../src/media/prepare.js';
import { extractMetadata } from '../../src/media/strip.js';
import { leftoverMetadata } from '../../src/media/verify.js';
import { sanitizeXmp } from '../../src/media/xmp.js';
import {
  HDR_LEAKS, insertAfterSoi, jpegSegment, LAT, LEAKS, phoneAvif, phoneGif, phoneJpeg, phonePng, phoneWebp, TAKEN_AT, ultraHdrJpeg,
  uprightPng, XMP,
} from './fixtures.js';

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
    const box = (type: string, body: Buffer) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(8 + body.length);
      head.write(type, 4, 'latin1');
      return Buffer.concat([head, body]);
    };
    const ftyp = box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1'));
    const emptyHeic = Buffer.concat([ftyp, box('meta', Buffer.alloc(4))]);
    await expect(prepareImage(emptyHeic)).rejects.toThrow(Rejected);
    expect(await leftoverMetadata(emptyHeic)).toEqual(['a HEIF file with no image in it']);
  });

  it('rejects images it cannot parse instead of posting them unstripped', async () => {
    await expect(prepareImage(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]))).rejects.toThrow(Rejected);
  });
});
