import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { batches, estimateParts, MAX_SPLIT_PACKETS, splitVideo } from '../../src/media/split.js';
import { decodes, phoneVideo, probeVideo, VIDEO_LEAKS } from './video-fixtures.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function split(original: Buffer, maxPartBytes: number, targetBytes?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'split-test-'));
  dirs.push(dir);
  const input = join(dir, 'original');
  await writeFile(input, original);
  return targetBytes === undefined ? splitVideo(input, dir, maxPartBytes) : splitVideo(input, dir, maxPartBytes, targetBytes);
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

  it('aims cuts at targetBytes but only refuses keyframe runs over maxPartBytes, so parts may land between target and max', { timeout: 60_000 }, async () => {
    // Keyframes every 2 s: four runs of about a quarter of the file each.
    const original = await phoneVideo({ container: 'mp4', seconds: 8, keyframeEvery: 60 });
    const target = Math.floor(original.length * 0.12);
    const max = Math.ceil(original.length * 0.8);
    const what = `8 s MP4 of ${original.length} bytes with a keyframe every 2 s (runs of about ${Math.round(original.length / 4)} bytes), split with maxPartBytes ${max} and targetBytes ${target}`;
    const result = await split(original, max, target);
    expect(
      result.parts.length,
      `${what}: every keyframe run is over the target, so cuts aimed at the target put each of the 4 runs in its own part (aiming at max instead would give 2 parts)`,
    ).toBe(4);
    let seconds = 0;
    for (const [i, part] of result.parts.entries()) {
      const data = await readFile(part.file);
      expect(data.length, `${what}: part ${i + 1} is at most maxPartBytes`).toBeLessThanOrEqual(max);
      expect(await decodes(data), `${what}: part ${i + 1} decodes without errors`).toBe(true);
      seconds += (await probeVideo(data)).seconds;
    }
    expect(
      result.parts.some((p) => p.size > target),
      `${what}: target is not a ceiling, so parts over ${target} bytes are kept (sizes ${JSON.stringify(result.parts.map((p) => p.size))})`,
    ).toBe(true);
    expect(seconds, `${what}: the parts add up to the whole 8 s`).toBeCloseTo(8, 0);

    await expect(
      split(original, target, target),
      `the same video with maxPartBytes = targetBytes = ${target} (below one keyframe run) is refused as before`,
    ).rejects.toThrow(/keyframes are too far apart/);
    await expect(split(original, target), `with targetBytes left out it defaults to maxPartBytes = ${target}, refused the same way`).rejects.toThrow(
      /keyframes are too far apart/,
    );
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

describe('MAX_SPLIT_PACKETS', () => {
  it('is exported and is 3,000,000', () => {
    expect(MAX_SPLIT_PACKETS, 'src/media/split.ts exports MAX_SPLIT_PACKETS = 3_000_000').toBe(3_000_000);
  });

  /*
   * Seam: a stand-in `ffprobe` first on PATH. Asked for packets (`-show_entries packet=...`), it prints 3,000,001
   * packet lines in ffprobe's compact format, alternating the real file's video (0) and audio (1) streams across its
   * 2 seconds; any other call runs the real ffprobe. So no real video needs millions of frames, and src is untouched
   * beyond the export.
   */
  it('refuses a video with more than MAX_SPLIT_PACKETS packets as "has too many frames to split safely"', { timeout: 120_000 }, async () => {
    const realFfprobe = execFileSync('sh', ['-c', 'command -v ffprobe'], { encoding: 'utf8' }).trim();
    const bin = await mkdtemp(join(tmpdir(), 'fake-ffprobe-'));
    dirs.push(bin);
    const count = 3_000_001;
    const script = [
      '#!/bin/sh',
      'case "$*" in',
      `  *packet=*) exec awk 'BEGIN { n = ${count}; for (i = 0; i < n; i++) printf "stream_index=%d|pts_time=%.6f|size=1|flags=%s\\n", i % 2, i * 2 / n, (i % 1000000 == 0 ? "K__" : "___") }' ;;`,
      `  *) exec '${realFfprobe}' "$@" ;;`,
      'esac',
      '',
    ].join('\n');
    await writeFile(join(bin, 'ffprobe'), script);
    await chmod(join(bin, 'ffprobe'), 0o755);
    const original = await phoneVideo({ container: 'mp4', seconds: 2 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      await expect(
        split(original, 10 * 2 ** 20),
        `a 2 s MP4 whose ffprobe packet listing has ${count} packets (one more than 3,000,000) is refused with Rejected "has too many frames to split safely"`,
      ).rejects.toThrow('has too many frames to split safely');
    } finally {
      process.env.PATH = path;
    }
  });
});
