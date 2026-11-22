import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { batches, estimateParts, splitVideo } from '../../src/media/split.js';
import { decodes, phoneVideo, probeVideo, VIDEO_LEAKS } from './video-fixtures.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function split(original: Buffer, maxPartBytes: number) {
  const dir = await mkdtemp(join(tmpdir(), 'split-test-'));
  dirs.push(dir);
  const input = join(dir, 'original');
  await writeFile(input, original);
  return splitVideo(input, dir, maxPartBytes);
}

describe('splitVideo', () => {
  it.each(['mp4', 'mov', 'webm'] as const)('cuts an 8-second %s into cleaned parts under the limit that add up to the whole', async (container) => {
    const rotation = container === 'mov' ? 90 : undefined;
    const original = await phoneVideo({ container, seconds: 8, keyframeEvery: 30, rotation });
    const limit = Math.ceil(original.length / 3);
    const result = await split(original, limit);
    const what = `8 s ${container} of ${original.length} bytes, keyframe every second, ${limit}-byte limit`;
    expect(result.parts.length, `parts for ${what}`).toBeGreaterThanOrEqual(3);
    expect(result.ext, `extension of the parts of ${what}`).toBe(container);
    let seconds = 0;
    for (const [i, part] of result.parts.entries()) {
      const data = await readFile(part.file);
      expect(data.length, `part ${i + 1} of ${what}: bytes`).toBeLessThanOrEqual(limit);
      expect(part.size, `part ${i + 1} of ${what}: reported size`).toBe(data.length);
      expect(VIDEO_LEAKS.filter((s) => data.includes(s)), `part ${i + 1} of ${what}: private strings left`).toEqual([]);
      expect(await decodes(data), `part ${i + 1} of ${what}: decodes without errors`).toBe(true);
      const probe = await probeVideo(data);
      expect(probe.streams, `part ${i + 1} of ${what}: streams`).toEqual(['video', 'audio']);
      if (rotation) expect(probe.rotation, `part ${i + 1} of ${what}: display rotation`).not.toBe(0);
      seconds += probe.seconds;
    }
    expect(seconds, `total seconds in the parts of ${what}`).toBeCloseTo(8, 0);
  });

  it("keeps the original's date taken and rounded location for every part", async () => {
    const original = await phoneVideo({ container: 'mov', seconds: 8, keyframeEvery: 30 });
    const { meta } = await split(original, Math.ceil(original.length / 3));
    expect(meta, 'metadata of a split iPhone-style MOV (creationdate 2026-11-14T17:42:03+0900, location +35.0394+135.7292)').toMatchObject({
      takenAt: '2026:11:14 17:42:03',
      takenAtOffset: '+09:00',
      lat: 35.04,
      lon: 135.73,
    });
  });

  it('cuts at unevenly spaced keyframes when evenly spaced cuts would land on the same one', async () => {
    const original = await phoneVideo({ container: 'mp4', seconds: 8, keyframesAt: [0, 1, 6] });
    const limit = Math.ceil(original.length * 0.7);
    const result = await split(original, limit);
    const what = `8 s MP4 of ${original.length} bytes with keyframes at 0, 1 and 6 s, ${limit}-byte limit`;
    expect(result.parts.length, `parts for ${what}`).toBe(3);
    for (const [i, part] of result.parts.entries()) expect(part.size, `part ${i + 1} of ${what}: bytes`).toBeLessThanOrEqual(limit);
  });

  it('still makes two parts when the tracks it keeps would fit in one', async () => {
    const noise = { type: 'gaussian', mean: 128, sigma: 60 } as const;
    const cover = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: '#808080', noise } }).jpeg({ quality: 100 }).toBuffer();
    const plain = await phoneVideo({ container: 'mp4', seconds: 8, keyframeEvery: 30 });
    const original = await phoneVideo({ container: 'mp4', seconds: 8, keyframeEvery: 30, cover });
    const limit = Math.ceil(plain.length * 1.6);
    expect(original.length, `MP4 with a ${cover.length}-byte cover against a ${limit}-byte limit`).toBeGreaterThan(limit);
    const result = await split(original, limit);
    expect(result.parts.length, `parts of an 8 s MP4 whose video and audio alone fit in ${limit} bytes`).toBeGreaterThanOrEqual(2);
  });

  it('refuses a WebM cut off partway, though its cut parts would each look whole', async () => {
    const original = await phoneVideo({ container: 'webm', seconds: 8, keyframeEvery: 30 });
    const cut = original.subarray(0, Math.floor(original.length * 0.7));
    await expect(split(cut, Math.ceil(cut.length / 3)), '8 s WebM cut off at 70%').rejects.toThrow(/cut off partway|couldn't be read/);
  });

  it('refuses a video whose keyframes are too far apart to cut parts small enough', async () => {
    const original = await phoneVideo({ container: 'mp4', seconds: 8, keyframeEvery: 240 });
    await expect(split(original, Math.ceil(original.length / 3)), '8 s MP4 with a single keyframe, split three ways').rejects.toThrow(/keyframes/);
  });

  it('refuses a file that is not a video', async () => {
    const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600', 'hex'), Buffer.alloc(1000)]);
    await expect(split(jpeg, 100), 'a file starting like a JPEG').rejects.toThrow(/isn't a video the bot can split/);
  });
});

describe('estimateParts', () => {
  it('aims below the limit, since cuts land on keyframes, and always makes at least two parts', () => {
    expect(estimateParts(100 * 2 ** 20, 25 * 2 ** 20), '100 MB video at a 25 MB limit').toBe(5);
    expect(estimateParts(26 * 2 ** 20, 25 * 2 ** 20), '26 MB video at a 25 MB limit').toBe(2);
  });
});

describe('batches', () => {
  it('groups parts in order, up to a file count and a byte total per group', () => {
    expect(batches(Array(12).fill(10), 10, 1000), '12 small parts, 10 per message').toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [10, 11]]);
    expect(batches([100, 100, 100, 40], 10, 250), '100-byte parts with 250 bytes per message').toEqual([[0, 1], [2, 3]]);
  });
});
