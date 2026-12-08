import { beforeAll, describe, expect, it, vi } from 'vitest';
import { prepareImage, prepareMedia, Rejected, type PrepareStep } from '../../src/media/prepare.js';
import { phoneJpeg, phonePng, uprightPng } from './fixtures.js';
import { phoneVideo } from './video-fixtures.js';

const box = (type: string, ...body: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + Buffer.concat(body).length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...body]);
};

/** A HEIC container with no image in it: stripping succeeds, but verification flags it, so it's rejected after `verify`. */
const EMPTY_HEIC = Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1')), box('meta', Buffer.alloc(4))]);
/** A JPEG whose first segment holds a bad length: stripping succeeds, but the image library can't read the result. */
const UNREADABLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0]);
/** SOI followed by bytes that aren't a marker: stripping itself throws. */
const UNSTRIPPABLE_JPEG = Buffer.from([0xff, 0xd8, 0x12, 0x34]);
const NOT_MEDIA = Buffer.from('%PDF-1.7 not an image');

/** Runs `prepare` with an onStep that records each step, and returns the steps plus how it settled. */
async function stepsOf(prepare: (onStep: (step: PrepareStep) => void) => Promise<unknown>) {
  const steps: PrepareStep[] = [];
  let error: unknown = null;
  try {
    await prepare((step) => steps.push(step));
  } catch (err) {
    error = err;
  }
  return { steps, error };
}

let jpeg: Buffer;
let png: Buffer;
let mp4: Buffer;

beforeAll(async () => {
  const upright = await uprightPng();
  [jpeg, png, mp4] = await Promise.all([phoneJpeg(upright, 6), phonePng(upright), phoneVideo({ container: 'mp4' })]);
});

describe('prepareImage / prepareMedia onStep', () => {
  it("reports 'strip', 'verify', 'extract' in that order, once each, for a phone JPEG", async () => {
    const viaImage = await stepsOf((onStep) => prepareImage(jpeg, { onStep }));
    expect(viaImage.error, 'prepareImage on the phone JPEG succeeds').toBeNull();
    expect(viaImage.steps, "prepareImage(phone JPEG, { onStep }) calls onStep with 'strip', 'verify', 'extract' in order, once each").toEqual([
      'strip',
      'verify',
      'extract',
    ]);
    const viaMedia = await stepsOf((onStep) => prepareMedia(jpeg, { onStep }));
    expect(viaMedia.error, 'prepareMedia on the phone JPEG succeeds').toBeNull();
    expect(viaMedia.steps, "prepareMedia(phone JPEG, { onStep }) passes onStep through: 'strip', 'verify', 'extract' in order").toEqual([
      'strip',
      'verify',
      'extract',
    ]);
  });

  it("reports the same three steps for a PNG, and works alongside maxBytes", async () => {
    const { steps, error } = await stepsOf((onStep) => prepareMedia(png, { maxBytes: 50 * 1024 * 1024, onStep }));
    expect(error, 'prepareMedia on the phone PNG with maxBytes 50 MiB succeeds').toBeNull();
    expect(steps, "prepareMedia(phone PNG, { maxBytes, onStep }) reports 'strip', 'verify', 'extract'").toEqual(['strip', 'verify', 'extract']);
  });

  it("reports only 'strip' for a video, since stripping a video also verifies it", async () => {
    const { steps, error } = await stepsOf((onStep) => prepareMedia(mp4, { onStep }));
    expect(error, 'prepareMedia on the test MP4 succeeds').toBeNull();
    expect(steps, "prepareMedia(MP4, { onStep }) calls onStep exactly once, with 'strip'").toEqual(['strip']);
  });

  it('reports no steps for input that is neither a supported image nor a video', async () => {
    const media = await stepsOf((onStep) => prepareMedia(NOT_MEDIA, { onStep }));
    expect(media.error, 'prepareMedia on PDF bytes rejects with Rejected').toBeInstanceOf(Rejected);
    expect(media.steps, 'prepareMedia on unsupported (PDF) bytes never calls onStep').toEqual([]);
    const image = await stepsOf((onStep) => prepareImage(NOT_MEDIA, { onStep }));
    expect(image.error, 'prepareImage on PDF bytes rejects with Rejected').toBeInstanceOf(Rejected);
    expect(image.steps, 'prepareImage on unsupported (PDF) bytes never calls onStep').toEqual([]);
  });

  it("reports 'strip' and 'verify' (no 'extract') for a file rejected for what verification found", async () => {
    const heic = await stepsOf((onStep) => prepareImage(EMPTY_HEIC, { onStep }));
    expect(heic.error, 'an empty HEIC container is rejected with Rejected').toBeInstanceOf(Rejected);
    expect((heic.error as Error).message, 'the empty HEIC is rejected by the leftover-metadata check').toBe(
      "still had private metadata after cleaning, so it wasn't uploaded",
    );
    expect(heic.steps, "prepareImage(empty HEIC) reports 'strip', then 'verify' before the leftovers check throws, and never 'extract'").toEqual([
      'strip',
      'verify',
    ]);

    const jpegBad = await stepsOf((onStep) => prepareMedia(UNREADABLE_JPEG, { onStep }));
    expect(jpegBad.error, 'a JPEG the image library cannot read after stripping is rejected with Rejected').toBeInstanceOf(Rejected);
    expect(jpegBad.steps, "prepareMedia(unreadable JPEG) reports 'strip', 'verify' and not 'extract'").toEqual(['strip', 'verify']);
  });

  it('reports nothing when stripping itself fails (the failing step is not reported)', async () => {
    const image = await stepsOf((onStep) => prepareImage(UNSTRIPPABLE_JPEG, { onStep }));
    expect(image.error, 'a JPEG whose SOI is followed by non-marker bytes is rejected with Rejected').toBeInstanceOf(Rejected);
    expect(image.steps, "prepareImage(SOI + garbage), where stripMetadata throws, never calls onStep (not even 'strip')").toEqual([]);

    const brokenVideo = Buffer.concat([mp4.subarray(0, 64), Buffer.alloc(4096)]);
    const video = await stepsOf((onStep) => prepareMedia(brokenVideo, { onStep }));
    expect(video.error, 'an MP4 cut off after 64 bytes is rejected with Rejected').toBeInstanceOf(Rejected);
    expect(video.steps, "prepareMedia(MP4 cut off after 64 bytes), where stripVideo throws, never calls onStep (not even 'strip')").toEqual([]);
  });

  it('returns exactly the same result with and without onStep', async () => {
    const without = await prepareMedia(jpeg);
    const withSteps = await prepareMedia(jpeg, { onStep: () => {} });
    expect(withSteps, 'prepareMedia(phone JPEG) with a no-op onStep returns the same data, ext, mime, sha256 and meta as without').toEqual(without);
    const videoWithout = await prepareMedia(mp4);
    const videoWith = await prepareMedia(mp4, { onStep: () => {} });
    expect(videoWith.sha256, 'prepareMedia(MP4) with a no-op onStep gives the same sha256 as without').toBe(videoWithout.sha256);
    expect(videoWith.meta, 'prepareMedia(MP4) with a no-op onStep gives the same meta as without').toEqual(videoWithout.meta);
  });

  it('ignores an onStep that throws: every step is still reported and the result is unchanged', async () => {
    const without = await prepareMedia(jpeg);
    const throwing = vi.fn((_step: PrepareStep) => {
      throw new Error('logging broke');
    });
    const withThrowing = await prepareMedia(jpeg, { onStep: throwing });
    expect(withThrowing, 'prepareMedia(phone JPEG) with an onStep that always throws still resolves to the same result as without onStep').toEqual(without);
    expect(
      throwing.mock.calls.map(([step]) => step),
      "an always-throwing onStep is still called for 'strip', 'verify' and 'extract' (each call is wrapped, not just the first)",
    ).toEqual(['strip', 'verify', 'extract']);

    const videoThrowing = vi.fn(() => {
      throw new Error('logging broke');
    });
    const video = await prepareMedia(mp4, { onStep: videoThrowing });
    expect(video.mime, 'prepareMedia(MP4) with a throwing onStep still resolves to the cleaned video').toBe('video/mp4');
    expect(videoThrowing, 'the throwing onStep was called once for the video').toHaveBeenCalledTimes(1);

    const rejected = await stepsOf(() =>
      prepareImage(EMPTY_HEIC, {
        onStep: () => {
          throw new Error('logging broke');
        },
      }),
    );
    expect(rejected.error, 'with a throwing onStep, the empty HEIC still rejects with Rejected, not the callback error').toBeInstanceOf(Rejected);
    expect((rejected.error as Error).message, 'with a throwing onStep, the rejection message is the leftovers one').toBe(
      "still had private metadata after cleaning, so it wasn't uploaded",
    );
  });
});

describe('prepare warnings stay private', () => {
  it('reports only how many leftover findings there were, never their text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await prepareImage(EMPTY_HEIC).catch(() => {});
      const printed = warn.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
      expect(printed, `the leftovers warning names a count, not the findings; got: ${printed}`).toContain('1 findings');
      expect(printed, `the leftovers warning must not quote a finding; got: ${printed}`).not.toContain('HEIF file with no image');
    } finally {
      warn.mockRestore();
    }
  });
});
