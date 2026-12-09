/*
 * When a cleaned split part still has metadata, splitVideo (src/media/split.ts) refuses the video and warns. The
 * warning gives only how many findings there were, as prepareMedia does for photos and whole videos
 * (`console.warn('Stripped file still has metadata:', n, 'findings')`), never the findings themselves: a finding could
 * describe or quote the metadata that leaked.
 *
 * `leftovers` from src/media/video.ts is replaced so every cut part "still has" two findings; the rest of splitVideo
 * (ffprobe, ffmpeg cutting, prepareMedia cleaning) runs for real on a generated phone video.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { phoneVideo } from './video-fixtures.js';

const FINDINGS = ['format tag', 'original tag value "Lakeside Secret 2026"'];

vi.mock('../../src/media/video.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/video.js')>();
  return { ...actual, leftovers: vi.fn(() => [...FINDINGS]) };
});

const { splitVideo } = await import('../../src/media/split.js');

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('splitVideo leftover-metadata warning', () => {
  it("warns with the number of findings ('Split part still has metadata:', 2, 'findings'), not the findings", async () => {
    const original = await phoneVideo({ container: 'mp4', seconds: 8, keyframeEvery: 30 });
    const dir = await mkdtemp(join(tmpdir(), 'split-leftovers-test-'));
    dirs.push(dir);
    const input = join(dir, 'original');
    await writeFile(input, original);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      splitVideo(input, dir, Math.ceil(original.length / 3)),
      'existing behaviour: a part that still has metadata after cleaning refuses the whole video',
    ).rejects.toThrow('still had private metadata after cleaning');

    const calls = warn.mock.calls.filter((args) => args[0] === 'Split part still has metadata:');
    const seen = JSON.stringify(warn.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a)))));
    expect(
      calls,
      `with leftovers() reporting ${JSON.stringify(FINDINGS)} for the first cleaned part, splitVideo should warn exactly once, ` +
        `as console.warn('Split part still has metadata:', 2, 'findings') (the count, like src/media/prepare.ts), ` +
        `never the findings text; console.warn calls seen: ${seen}`,
    ).toEqual([['Split part still has metadata:', 2, 'findings']]);
  });
});
