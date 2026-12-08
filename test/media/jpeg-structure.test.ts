import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { describeJpegStructure } from '../../src/media/strip.js';
import { insertAfterSoi, jpegSegment, mpfSegmentLE, phoneJpeg, phonePng, ultraHdrJpeg, uprightPng } from './fixtures.js';

/** KiB to one decimal, as the spec rounds: Math.round(bytes / 1024 * 10) / 10. Independent of the code under test. */
const kib = (bytes: number) => Math.round((bytes / 1024) * 10) / 10;

const STRUCTURE_KEYS = ['exifKb', 'xmpKb', 'app2Kb', 'mpfImages', 'trailerKb'];

/** The markers of the header segments before the first SOS, as numbers (test-side walk, for preconditions only). */
function headerMarkers(jpeg: Buffer): number[] {
  const markers: number[] = [];
  for (let i = 2; i + 4 <= jpeg.length; ) {
    const marker = jpeg[i + 1]!;
    markers.push(marker);
    if (marker === 0xda) break;
    i += 2 + jpeg.readUInt16BE(i + 2);
  }
  return markers;
}

const payload = (prefix: string, size: number, fill = 0x41) => Buffer.concat([Buffer.from(prefix, 'latin1'), Buffer.alloc(size, fill)]);

let base: Buffer;
let upright: Buffer;

beforeAll(async () => {
  upright = await uprightPng();
  // A plain JPEG with no APP segments and nothing after EOI.
  base = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#c33' } }).jpeg().toBuffer();
});

describe('describeJpegStructure', () => {
  it('returns null for input that is not a JPEG', async () => {
    expect(describeJpegStructure(await phonePng(upright)), 'describeJpegStructure on a PNG returns null').toBeNull();
    expect(describeJpegStructure(Buffer.from('%PDF-1.7 not an image')), 'describeJpegStructure on PDF bytes returns null').toBeNull();
    expect(describeJpegStructure(Buffer.alloc(0)), 'describeJpegStructure on an empty buffer returns null').toBeNull();
  });

  it('returns null, without throwing, for a JPEG whose primary image cannot be walked', () => {
    const cases: Array<[string, Buffer]> = [
      ['SOI then non-marker bytes', Buffer.from([0xff, 0xd8, 0x12, 0x34])],
      ['SOI then a lone 0xFF', Buffer.from([0xff, 0xd8, 0xff])],
      ['SOI then an APP1 marker cut off inside its length field', Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00])],
      ['a real JPEG whose second segment is overwritten with garbage', Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xe0, Buffer.alloc(14)), Buffer.from('garbage!')])],
    ];
    for (const [label, buf] of cases) {
      let result: unknown;
      expect(() => {
        result = describeJpegStructure(buf);
      }, `describeJpegStructure(${label}) does not throw`).not.toThrow();
      expect(result, `describeJpegStructure(${label}) returns null`).toBeNull();
    }
  });

  it('never throws for a real phone JPEG cut off at any point', async () => {
    const jpeg = await phoneJpeg(upright, 6);
    for (const cut of [3, 5, 20, 100, 1000, Math.floor(jpeg.length / 2), jpeg.length - 1]) {
      const truncated = jpeg.subarray(0, cut);
      let result: ReturnType<typeof describeJpegStructure> | undefined;
      expect(() => {
        result = describeJpegStructure(truncated);
      }, `describeJpegStructure(phone JPEG cut to ${cut} of ${jpeg.length} bytes) does not throw`).not.toThrow();
      if (result !== null) {
        expect(Object.keys(result!), `a structure returned for the JPEG cut to ${cut} bytes has exactly the five fields`).toEqual(STRUCTURE_KEYS);
      }
    }
  });

  it('sums EXIF, XMP (standard and extended) and APP2 segment sizes and the bytes after EOI, in KiB to one decimal', () => {
    expect(headerMarkers(base).filter((m) => m === 0xe1 || m === 0xe2), 'precondition: the sharp-made base JPEG has no APP1 or APP2 segments').toEqual([]);
    expect([base.at(-2), base.at(-1)], 'precondition: the base JPEG ends with EOI').toEqual([0xff, 0xd9]);

    const exifA = jpegSegment(0xe1, payload('Exif\0\0', 3000)); // 4 + 6 + 3000 = 3010 bytes
    const exifB = jpegSegment(0xe1, payload('Exif\0\0', 1990)); // 2000 bytes
    const xmp = jpegSegment(0xe1, payload('http://ns.adobe.com/xap/1.0/\0', 1500)); // 4 + 29 + 1500 = 1533 bytes
    const extendedXmp = jpegSegment(0xe1, payload('http://ns.adobe.com/xmp/extension/\0', 4000)); // 4 + 35 + 4000 = 4039 bytes
    const otherApp1 = jpegSegment(0xe1, payload('FLIR\0\x01', 800)); // neither EXIF nor XMP: not counted anywhere
    const icc = jpegSegment(0xe2, payload('ICC_PROFILE\0\x01\x01', 2000)); // 4 + 14 + 2000 = 2018 bytes
    const fpxr = jpegSegment(0xe2, payload('FPXR\0', 500)); // 4 + 5 + 500 = 509 bytes
    const comment = jpegSegment(0xfe, payload('a comment', 300)); // not counted
    const trailer = Buffer.alloc(7000, 0x55);
    const jpeg = Buffer.concat([insertAfterSoi(base, [exifA, xmp, otherApp1, icc, exifB, extendedXmp, comment, fpxr]), trailer]);

    expect(
      [exifA.length + exifB.length, xmp.length + extendedXmp.length, icc.length + fpxr.length],
      'precondition: the built segments are 5010 bytes of EXIF, 5572 of XMP and 2527 of APP2',
    ).toEqual([5010, 5572, 2527]);

    const result = describeJpegStructure(jpeg);
    expect(
      result,
      'a JPEG with EXIF APP1s of 3010 + 2000 bytes, XMP APP1s of 1533 + 4039 (standard + extended), a non-EXIF/XMP APP1, APP2s of 2018 + 509, a comment, no MPF and 7000 bytes after EOI gives exifKb 4.9, xmpKb 5.4, app2Kb 2.5, mpfImages 0, trailerKb 6.8',
    ).toEqual({ exifKb: 4.9, xmpKb: 5.4, app2Kb: 2.5, mpfImages: 0, trailerKb: 6.8 });
    expect(result, 'the same values computed with the spec rounding from the raw segment sizes').toEqual({
      exifKb: kib(5010),
      xmpKb: kib(5572),
      app2Kb: kib(2527),
      mpfImages: 0,
      trailerKb: kib(7000),
    });
    expect(Object.keys(result!), 'the structure lists exifKb, xmpKb, app2Kb, mpfImages, trailerKb in that order').toEqual(STRUCTURE_KEYS);
  });

  it('reports all zeros for a plain JPEG with no metadata segments and nothing after EOI', () => {
    expect(describeJpegStructure(base), 'a sharp-made 16x16 JPEG has no EXIF, XMP, APP2, MPF images or trailer').toEqual({
      exifKb: 0,
      xmpKb: 0,
      app2Kb: 0,
      mpfImages: 0,
      trailerKb: 0,
    });
  });

  it('returns null for a JPEG that ends without its EOI marker, instead of reporting a 0 KiB trailer', () => {
    const noEoi = base.subarray(0, base.length - 2);
    expect(describeJpegStructure(noEoi), 'the sharp-made JPEG with its final FF D9 removed has no primary EOI, so no summary').toBeNull();
  });

  it('returns null for a cut-off JPEG whose last segment payload happens to end in FF D9', () => {
    const appEndingInEoiBytes = jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(16), Buffer.from([0xff, 0xd9])]));
    const cutOff = Buffer.concat([Buffer.from([0xff, 0xd8]), appEndingInEoiBytes]);
    expect(describeJpegStructure(cutOff), 'SOI + one APP1 whose payload ends FF D9, and nothing else, has no primary EOI').toBeNull();
  });

  it('returns null for a cut-off JPEG whose final scan data is exactly 12 D9 (no FF D9 marker)', () => {
    const sos = jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
    const cutOff = Buffer.concat([Buffer.from([0xff, 0xd8]), sos, Buffer.from([0x12, 0xd9])]);
    expect(describeJpegStructure(cutOff), 'SOI + SOS + scan bytes 12 D9, then end of file, has no primary EOI').toBeNull();
  });

  it('counts the secondary images listed in an MPF index (entries after the first), and counts the MPF segment as APP2', () => {
    const entries = [
      { attr: 0x20030000, size: 1000, offset: 0 },
      { attr: 0, size: 500, offset: 2000 },
      { attr: 0, size: 400, offset: 2500 },
    ];
    const mpf = mpfSegmentLE(entries);
    const result = describeJpegStructure(insertAfterSoi(base, [mpf]));
    expect(result?.mpfImages, 'an MPF index with 3 entries (primary + 2 secondaries) gives mpfImages 2').toBe(2);
    expect(result?.app2Kb, `the ${mpf.length}-byte MPF APP2 segment counts toward app2Kb (${kib(mpf.length)})`).toBe(kib(mpf.length));

    const onlyPrimary = describeJpegStructure(insertAfterSoi(base, [mpfSegmentLE([entries[0]!])]));
    expect(onlyPrimary?.mpfImages, 'an MPF index listing only the primary image gives mpfImages 0').toBe(0);
  });

  it('reads the gain map count from an Ultra HDR JPEG, and 0 from a phone JPEG whose MPF segment is malformed', async () => {
    const hdr = describeJpegStructure(await ultraHdrJpeg(upright));
    expect(hdr?.mpfImages, 'an Ultra HDR JPEG whose MPF lists the primary and one gain map gives mpfImages 1').toBe(1);
    expect(hdr!.trailerKb, 'the Ultra HDR gain map and motion-photo video after the primary EOI count as trailing bytes').toBeGreaterThan(0);
    expect(hdr!.exifKb, 'the Ultra HDR JPEG has an EXIF segment').toBeGreaterThan(0);
    expect(hdr!.xmpKb, 'the Ultra HDR JPEG has an XMP segment').toBeGreaterThan(0);

    const phone = describeJpegStructure(await phoneJpeg(upright, 6));
    expect(phone, 'a phone JPEG with EXIF, XMP, ICC, a malformed MPF and an image after EOI is described').not.toBeNull();
    expect(phone!.mpfImages, "a phone JPEG whose MPF segment can't be read gives mpfImages 0").toBe(0);
    expect(phone!.exifKb, 'the phone JPEG (EXIF with a thumbnail) has exifKb > 0').toBeGreaterThan(0);
    expect(phone!.xmpKb, 'the phone JPEG has xmpKb > 0').toBeGreaterThan(0);
    expect(phone!.app2Kb, 'the phone JPEG (P3 ICC profile + MPF) has app2Kb > 0').toBeGreaterThan(0);
    expect(phone!.trailerKb, 'the phone JPEG (a second JPEG after EOI) has trailerKb > 0').toBeGreaterThan(0);
  });
});
