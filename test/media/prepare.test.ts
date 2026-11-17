import { beforeAll, describe, expect, it } from 'vitest';
import { prepareImage, Rejected } from '../../src/media/prepare.js';
import { leftoverMetadata } from '../../src/media/verify.js';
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

  it('rejects files that are not supported images', async () => {
    await expect(prepareImage(Buffer.from('%PDF-1.7 not an image'))).rejects.toThrow(Rejected);
  });

  it('rejects images it cannot parse instead of posting them unstripped', async () => {
    await expect(prepareImage(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]))).rejects.toThrow(Rejected);
  });
});
