import exifr from 'exifr';
import sharp, { type Sharp } from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { heifExifTiff, heifHasImageData, heifItemBytes, readHeifItems } from '../../src/media/heif.js';
import { describeHdr, extractMetadata, jpegPrimaryLength, readAppleHdr, stripMetadata } from '../../src/media/strip.js';
import {
  HDR_LEAKS, LAT, LEAKS, LON, TAKEN_AT, meanDiff, phoneAvif, phoneGif, phoneJpeg, phonePng, phoneWebp, rawOf,
  storedFor, ultraHdrJpeg, uprightPng, type Raw,
} from './fixtures.js';

const leaksIn = (buf: Buffer, leaks = LEAKS) => leaks.filter((s) => buf.includes(Buffer.from(s, 'latin1')));
const iccOf = async (buf: Buffer) => (await sharp(buf).metadata()).icc;

async function remainingTags(buf: Buffer): Promise<string[]> {
  const tags = await exifr
    .parse(buf, { tiff: true, exif: true, gps: true, xmp: true, iptc: true, icc: false, ifd1: true, jfif: false })
    .catch(() => null);
  return Object.keys(tags ?? {}).filter((k) => k !== 'Orientation');
}

let upright: Buffer;
let uprightRaw: Raw;

beforeAll(async () => {
  upright = await uprightPng();
  uprightRaw = await rawOf(upright, false);
});

describe.each([
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((orientation) => ({ orientation, progressive: false })),
  { orientation: 6, progressive: true },
])('JPEG orientation $orientation (progressive: $progressive)', ({ orientation, progressive }) => {
  let original: Buffer;
  let stripped: Buffer;

  beforeAll(async () => {
    original = await phoneJpeg(await storedFor(orientation, upright, uprightRaw), orientation, { progressive });
    stripped = await stripMetadata(original);
  });

  it('reads date taken and rounded GPS', async () => {
    const meta = await extractMetadata(original);
    expect(meta.takenAt).toBe(TAKEN_AT);
    expect(meta.lat).toBe(Math.round(LAT * 100) / 100);
    expect(meta.lon).toBe(Math.round(LON * 100) / 100);
  });

  it('keeps orientation and nothing else', async () => {
    const after = await extractMetadata(stripped);
    expect(after.orientation).toBe(orientation);
    expect(after.takenAt).toBeNull();
    expect(after.lat).toBeNull();
    expect(await remainingTags(stripped)).toEqual([]);
  });

  it('leaks nothing (thumbnail, XMP, IPTC, comment, trailer)', () => {
    expect(leaksIn(stripped)).toEqual([]);
    expect(stripped.includes(Buffer.from('MPF\0', 'latin1'))).toBe(false);
    expect([stripped.at(-2), stripped.at(-1)]).toEqual([0xff, 0xd9]);
  });

  it('keeps the colour profile and pixels, and displays upright', async () => {
    expect((await iccOf(stripped))?.equals((await iccOf(original))!)).toBe(true);
    expect((await rawOf(stripped, false)).data.equals((await rawOf(original, false)).data)).toBe(true);
    expect(meanDiff(await rawOf(stripped, true), uprightRaw)).toBeLessThan(3);
  });
});

describe('PNG tagged rotate-90 with eXIf, tEXt, iTXt and tIME', () => {
  let original: Buffer;
  let stripped: Buffer;

  beforeAll(async () => {
    original = await phonePng(upright);
    stripped = await stripMetadata(original);
  });

  it('reads date taken and GPS', async () => {
    const meta = await extractMetadata(original);
    expect(meta.takenAt).toBe(TAKEN_AT);
    expect(meta.orientation).toBe(6);
  });

  it('bakes the rotation into the pixels losslessly and drops the tag', async () => {
    expect((await extractMetadata(stripped)).orientation).toBe(1);
    expect((await rawOf(stripped, false)).data.equals((await rawOf(original, true)).data)).toBe(true);
  });

  it('leaks nothing and keeps the colour profile', async () => {
    expect(leaksIn(stripped)).toEqual([]);
    expect(await iccOf(stripped)).toBeTruthy();
  });
});

describe('WebP tagged rotate-90 with EXIF and XMP', () => {
  let original: Buffer;
  let stripped: Buffer;

  beforeAll(async () => {
    original = await phoneWebp(upright);
    stripped = await stripMetadata(original);
  });

  it('reads date taken', async () => {
    expect((await extractMetadata(original)).takenAt).toBe(TAKEN_AT);
  });

  it('bakes the rotation into lossless pixels and drops the tag', async () => {
    expect((await extractMetadata(stripped)).orientation).toBe(1);
    expect((await rawOf(stripped, false)).data.equals((await rawOf(original, true)).data)).toBe(true);
  });

  it('leaks nothing and keeps the colour profile', async () => {
    expect(leaksIn(stripped)).toEqual([]);
    expect(await iccOf(stripped)).toBeTruthy();
  });
});

describe('GIF with a comment and an XMP application block', () => {
  let original: Buffer;
  let stripped: Buffer;

  beforeAll(async () => {
    original = await phoneGif(upright);
    stripped = await stripMetadata(original);
  });

  it('drops comments and XMP, keeps the loop setting and pixels', async () => {
    expect(leaksIn(original).length).toBeGreaterThan(0);
    expect(leaksIn(stripped)).toEqual([]);
    expect(stripped.includes(Buffer.from('NETSCAPE2.0', 'latin1'))).toBe(true);
    expect((await rawOf(stripped, false)).data.equals((await rawOf(original, false)).data)).toBe(true);
  });
});

describe('Ultra HDR JPEG with an Apple maker note and a motion photo trailer', () => {
  let original: Buffer;
  let stripped: Buffer;

  beforeAll(async () => {
    original = await ultraHdrJpeg(upright);
    stripped = await stripMetadata(original);
  });

  it('keeps a gain map libultrahdr recognises, with identical HDR render', async () => {
    const [before, after] = [await sharp(original).metadata(), await sharp(stripped).metadata()];
    expect(before.gainMap, 'fixture should be a valid Ultra HDR file').toBeTruthy();
    expect(after.gainMap).toBeTruthy();
    expect(describeHdr(stripped)).toBe(describeHdr(original));
    const [gBefore, gAfter] = [await rawOf(before.gainMap!.image, false), await rawOf(after.gainMap!.image, false)];
    expect(gAfter.data.equals(gBefore.data)).toBe(true);
    // withGainMap exists in sharp 0.35 but is missing from its type definitions.
    const hdr = (b: Buffer) => (sharp(b) as unknown as { withGainMap(): Sharp }).withGainMap().raw().toBuffer();
    expect((await hdr(stripped)).equals(await hdr(original))).toBe(true);
  });

  it('keeps primary pixels and colour profile', async () => {
    expect((await rawOf(stripped, false)).data.equals((await rawOf(original, false)).data)).toBe(true);
    expect((await iccOf(stripped))?.equals((await iccOf(original))!)).toBe(true);
  });

  it('reads metadata from the source, removes it from the file', async () => {
    expect((await extractMetadata(original)).takenAt).toBe(TAKEN_AT);
    expect((await extractMetadata(stripped)).takenAt).toBeNull();
  });

  it('writes no EXIF, because Discord would delete it', () => {
    expect(readAppleHdr(original)).toEqual({ 33: '0000000c0000000a', 48: 'fffffffd00000064' });
    expect(readAppleHdr(stripped)).toBeNull();
    expect(stripped.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(false);
  });

  it('leaks nothing (XMP, gain map EXIF, maker note, motion photo)', () => {
    expect(leaksIn(stripped, HDR_LEAKS)).toEqual([]);
  });

  it('points the Container directory at the rewritten gain map', () => {
    const primaryEnd = jpegPrimaryLength(stripped);
    const length = /Item:Length="(\d+)"/.exec(stripped.subarray(0, primaryEnd).toString('latin1'))?.[1];
    expect(Number(length)).toBe(stripped.length - primaryEnd);
  });
});

describe('AVIF (HEIF container, same code path as iPhone HEIC)', () => {
  let original: Buffer;
  let stripped: Buffer;

  beforeAll(async () => {
    original = await phoneAvif(upright);
    stripped = await stripMetadata(original);
  });

  it('passes the structural image check used when HEIC cannot be decoded', () => {
    expect(heifHasImageData(original)).toBe(true);
    expect(heifHasImageData(stripped)).toBe(true);
  });

  it('has Exif and XMP items to strip', () => {
    const items = readHeifItems(original).map((i) => i.contentType ?? i.type);
    expect(items).toContain('Exif');
    expect(items).toContain('application/rdf+xml');
  });

  it('reads date taken, removes it from the file', async () => {
    expect((await extractMetadata(original)).takenAt).toBe(TAKEN_AT);
    expect((await extractMetadata(stripped)).takenAt).toBeNull();
  });

  it('rewrites in place: same length, same pixels, same colour profile', async () => {
    expect(stripped.length).toBe(original.length);
    expect((await rawOf(stripped, false)).data.equals((await rawOf(original, false)).data)).toBe(true);
    expect((await iccOf(stripped))?.equals((await iccOf(original))!)).toBe(true);
  });

  it('leaves valid empty EXIF and XMP and leaks nothing', async () => {
    expect(leaksIn(stripped)).toEqual([]);
    const tags = await exifr.parse(heifExifTiff(stripped)!, { tiff: true, exif: true, gps: true });
    expect(Object.keys(tags ?? {}).filter((k) => k !== 'Orientation')).toEqual([]);
    const xmpItem = readHeifItems(stripped).find((i) => i.contentType === 'application/rdf+xml')!;
    const xmp = heifItemBytes(stripped, xmpItem).toString('utf8');
    expect(xmp).toContain('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>');
    expect(xmp.trimEnd().endsWith('<?xpacket end="w"?>')).toBe(true);
  });
});
