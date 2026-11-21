import { execFile } from 'node:child_process';
import { open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { prepareMedia, Rejected } from './prepare.js';
import { detectFormat, type PhotoMetadata } from './strip.js';
import { detectVideo, isPicture, leftovers, probe, VIDEO_TYPES, videoMetadata, type Probe, type VideoFormat } from './video.js';

const run = promisify(execFile);

/** The largest video the bot splits: it's downloaded to disk, and cut and cleaned there. */
export const MAX_SPLIT_BYTES = 500 * 1024 * 1024;
/** Parts aim below the limit, since cuts land on keyframes rather than at exact sizes. */
const MARGIN = 0.9;
const MAX_PARTS = 100;
/** Cutting copies frames, so even 500 MB takes seconds; this only stops a stuck ffmpeg. */
const SEGMENT_TIMEOUT_MS = 5 * 60_000;
const UNREADABLE = "couldn't be read safely, so it wasn't uploaded";

/** How many parts a video of `size` bytes is likely to need. */
export const estimateParts = (size: number, maxPartBytes: number) => Math.max(2, Math.ceil(size / (maxPartBytes * MARGIN)));

/** Indexes of `sizes` grouped in order, each group at most `maxFiles` long and `maxBytes` in total. */
export function batches(sizes: number[], maxFiles: number, maxBytes: number): number[][] {
  const groups: number[][] = [];
  let bytes = 0;
  sizes.forEach((size, i) => {
    const last = groups.at(-1);
    if (!last || last.length >= maxFiles || bytes + size > maxBytes) {
      groups.push([i]);
      bytes = size;
    } else {
      last.push(i);
      bytes += size;
    }
  });
  return groups;
}

export type SplitPart = { file: string; size: number; sha256: string };
export type Split = { parts: SplitPart[]; ext: string; mime: string; meta: PhotoMetadata };

async function readHead(file: string): Promise<Buffer> {
  const handle = await open(file);
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Cuts at the first keyframe after every `seconds`, keeping only the streams cleaning keeps. */
async function segment(input: string, dir: string, format: VideoFormat, seconds: number): Promise<string[]> {
  await run(
    'ffmpeg',
    [
      '-v', 'error', '-y', '-xerror', '-i', input,
      '-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1',
      '-f', 'segment', '-segment_time', seconds.toFixed(3), '-reset_timestamps', '1', '-segment_format', format,
      join(dir, `raw-%03d.${format}`),
    ],
    { timeout: SEGMENT_TIMEOUT_MS },
  );
  return (await readdir(dir)).filter((f) => f.startsWith('raw-')).sort().map((f) => join(dir, f));
}

/**
 * Cleans each cut part like an upload, or returns null if one comes out over the limit. The cut parts have no tags of
 * their own, so each is also checked for the original's.
 */
async function cleanParts(raw: string[], dir: string, original: Probe, maxPartBytes: number): Promise<SplitPart[] | null> {
  const parts: SplitPart[] = [];
  for (const [i, file] of raw.entries()) {
    const prepared = await prepareMedia(await readFile(file));
    await rm(file);
    if (prepared.data.length > maxPartBytes) {
      await Promise.all(parts.map((p) => rm(p.file, { force: true })));
      return null;
    }
    const cleaned = join(dir, `part-${String(i).padStart(3, '0')}.${prepared.ext}`);
    await writeFile(cleaned, prepared.data);
    const found = leftovers(original, await probe(cleaned), prepared.data);
    if (found.length) {
      console.warn('Split part still has metadata:', found.join(', '));
      throw new Rejected("still had private metadata after cleaning, so it wasn't uploaded");
    }
    parts.push({ file: cleaned, size: prepared.data.length, sha256: prepared.sha256 });
  }
  return parts;
}

/**
 * Cuts the video in `input` into cleaned parts of at most `maxPartBytes`, written to `dir`. Frames are copied, never
 * re-encoded, so parts can only start at keyframes. The date taken and location come from the original.
 */
export async function splitVideo(input: string, dir: string, maxPartBytes: number): Promise<Split> {
  const head = await readHead(input);
  const format = detectFormat(head) === 'unknown' ? detectVideo(head) : null;
  if (!format) throw new Rejected("isn't a video the bot can split (MP4, MOV or WebM)");
  const original = await probe(input).catch(() => {
    throw new Rejected(UNREADABLE);
  });
  const video = original.streams.find((s) => s.codec_type === 'video' && !isPicture(s));
  if (!video) throw new Rejected('has no video in it');
  const seconds = Number(original.format.duration);
  if (!(seconds > 0)) throw new Rejected(UNREADABLE);

  let count = estimateParts((await stat(input)).size, maxPartBytes);
  let previous = 0;
  while (count <= MAX_PARTS) {
    const raw = await segment(input, dir, format, seconds / count);
    const largest = Math.max(...(await Promise.all(raw.map(async (f) => (await stat(f)).size))));
    const parts = largest <= maxPartBytes ? await cleanParts(raw, dir, original, maxPartBytes) : null;
    if (parts) return { parts, ...VIDEO_TYPES[format], meta: videoMetadata(original.format.tags, video.tags) };
    await Promise.all(raw.map((f) => rm(f, { force: true })));
    // Asking for more parts than there are keyframes to cut at gives no more parts.
    if (raw.length <= previous) break;
    previous = raw.length;
    count = Math.max(count + 1, Math.ceil((count * largest) / (maxPartBytes * MARGIN)));
  }
  throw new Rejected("can't be cut into small enough parts: its keyframes are too far apart");
}
