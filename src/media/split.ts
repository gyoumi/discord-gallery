import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { prepareMedia, Rejected } from './prepare.js';
import { detectFormat, type PhotoMetadata } from './strip.js';
import { cutOff, detectVideo, isPicture, leftovers, probe, VIDEO_TYPES, videoMetadata, type Probe, type VideoFormat } from './video.js';

const run = promisify(execFile);

/** The largest video the bot splits: it's downloaded to disk, and cut and cleaned there. */
export const MAX_SPLIT_BYTES = 500 * 1024 * 1024;
/** Parts aim below the limit, since cuts land on keyframes rather than at exact sizes. */
const MARGIN = 0.9;
/** Cutting copies frames, so even 500 MB takes seconds; this only stops a stuck ffmpeg. */
const SEGMENT_TIMEOUT_MS = 5 * 60_000;
const UNREADABLE = "couldn't be read safely, so it wasn't uploaded";
const CUT_OFF = "seems to be cut off partway, so it wasn't uploaded";
const TOO_FAR_APART = "can't be cut into small enough parts: its keyframes are too far apart";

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

type Packet = { stream: number; start: number; end: number; size: number; key: boolean };

/**
 * Every packet of the given streams, in seconds on the file's own timeline. Read line by line, since a long video at a
 * low bitrate has millions of packets.
 */
async function packets(input: string, streams: number[]): Promise<Packet[]> {
  const ffprobe = spawn(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,size,flags', '-of', 'compact=p=0', input],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: SEGMENT_TIMEOUT_MS },
  );
  const exited = once(ffprobe, 'close');
  const list: Packet[] = [];
  for await (const line of createInterface({ input: ffprobe.stdout })) {
    const f = Object.fromEntries(line.split('|').map((kv) => kv.split('=')));
    const stream = Number(f.stream_index);
    const pts = Number(f.pts_time);
    const start = Number.isFinite(pts) ? pts : Number(f.dts_time);
    if (!streams.includes(stream) || !Number.isFinite(start)) continue;
    const duration = Number(f.duration_time);
    list.push({ stream, start, end: start + (Number.isFinite(duration) ? duration : 0), size: Number(f.size), key: f.flags?.startsWith('K') ?? false });
  }
  const [code] = await exited;
  if (code !== 0) throw new Error(`ffprobe exited with ${code}`);
  return list;
}

/** How long the given streams' packets run together, from the first start to the last end; 0 if they have none. */
function span(list: Packet[], streams: (number | undefined)[]): number {
  let first = Infinity;
  let last = -Infinity;
  for (const p of list) {
    if (!streams.includes(p.stream)) continue;
    first = Math.min(first, p.start);
    last = Math.max(last, p.end);
  }
  return last > first ? last - first : 0;
}

/**
 * Times to cut at so each part holds at most `target` bytes of packets, and there are at least two parts: dropping
 * other tracks can leave less than `target`. Parts can only start at keyframes, so each cut is between two of them,
 * where it can only land on the later one. `offset` is the file's start, which ffmpeg takes off every timestamp.
 */
function plan(list: Packet[], video: number, offset: number, margin: number, maxPartBytes: number): number[] {
  const target = Math.min(maxPartBytes * margin, list.reduce((sum, p) => sum + p.size, 0) / 2);
  const keys = list.filter((p) => p.stream === video && p.key).map((p) => p.start).sort((a, b) => a - b);
  const bytes = keys.map(() => 0);
  for (const p of list) {
    let i = 0;
    for (let lo = 0, hi = keys.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (keys[mid]! <= p.start) (i = mid), (lo = mid + 1);
      else hi = mid - 1;
    }
    bytes[i]! += p.size;
  }
  const cuts: number[] = [];
  let sum = 0;
  for (const [i, b] of bytes.entries()) {
    if (b > maxPartBytes) throw new Rejected(TOO_FAR_APART);
    if (sum && sum + b > target) {
      cuts.push((keys[i - 1]! + keys[i]!) / 2 - offset);
      sum = 0;
    }
    sum += b;
  }
  if (!cuts.length) throw new Rejected(TOO_FAR_APART);
  return cuts;
}

/** Cuts at the given times, keeping only the streams cleaning keeps. */
async function segment(input: string, dir: string, format: VideoFormat, cuts: number[]): Promise<string[]> {
  await run(
    'ffmpeg',
    [
      '-v', 'error', '-y', '-xerror', '-i', input,
      '-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1',
      '-f', 'segment', '-segment_times', cuts.map((t) => t.toFixed(6)).join(','), '-reset_timestamps', '1', '-segment_format', format,
      join(dir, `raw-%03d.${format}`),
    ],
    { timeout: SEGMENT_TIMEOUT_MS },
  ).catch(() => {
    throw new Rejected(UNREADABLE);
  });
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
      // A count only: findings can quote text from the file (XMP namespaces).
      console.warn('Split part still has metadata:', found.length, 'findings');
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
  const audio = original.streams.find((s) => s.codec_type === 'audio');
  const kept = [video, ...(audio ? [audio] : [])];
  const list = await packets(input, kept.map((s) => s.index!)).catch(() => {
    throw new Rejected(UNREADABLE);
  });
  if (!list.some((p) => p.key)) throw new Rejected(UNREADABLE);

  // Each part's own header states only its own length, so a file that ends early has to be caught here, the way
  // cleaning catches it, by comparing what the kept tracks hold with what the original claims.
  const held: Probe = {
    format: { duration: String(span(list, kept.map((s) => s.index))) },
    streams: kept.map((s) => ({ codec_type: s.codec_type, duration: String(span(list, [s.index])) })),
  };
  if (cutOff(original, held)) throw new Rejected(CUT_OFF);

  const offset = Number(original.format.start_time ?? 0);
  // Packets are sorted into parts by timestamp, not by where ffmpeg interleaves them, so leave more room on a retry.
  for (const margin of [MARGIN, 0.8, 0.7]) {
    const raw = await segment(input, dir, format, plan(list, video.index!, offset, margin, maxPartBytes));
    const largest = Math.max(...(await Promise.all(raw.map(async (f) => (await stat(f)).size))));
    // Cleaning can shrink a part below the limit, but one far over it means a bad cut, and cleaning loads it into memory.
    const parts = largest <= 2 * maxPartBytes ? await cleanParts(raw, dir, original, maxPartBytes) : null;
    if (parts) return { parts, ...VIDEO_TYPES[format], meta: videoMetadata(original.format.tags, video.tags) };
    await Promise.all(raw.map((f) => rm(f, { force: true })));
  }
  throw new Rejected("can't be cut into small enough parts");
}
