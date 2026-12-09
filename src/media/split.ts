import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { prepareMedia, Rejected } from './prepare.js';
// Its own exports, so MAX_SPLIT_PACKETS is read as exported at call time (a test can lower it through a module mock).
import { detectFormat, type PhotoMetadata } from './strip.js';
import { cutOff, detectVideo, isPicture, leftovers, probe, VIDEO_TYPES, videoMetadata, type Probe, type VideoFormat } from './video.js';

const run = promisify(execFile);

/** The largest video the bot splits: it's downloaded to disk, and cut and cleaned there. */
export const MAX_SPLIT_BYTES = 500 * 1024 * 1024;
/**
 * The most packets a video may have for the bot to split it: each is held in memory while planning the cuts (29 bytes,
 * so about 90 MB at this limit). A long video at a low bitrate can have millions.
 */
export const MAX_SPLIT_PACKETS = 3_000_000;
const TOO_MANY_PACKETS = 'has too many frames to split safely';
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

/**
 * The packets of the kept streams, one slot per packet in parallel typed arrays (29 bytes each) that double as they
 * fill: a long low-bitrate video has hundreds of thousands of packets, and an object per packet cost hundreds of MB.
 */
class Packets {
  length = 0;
  stream = new Uint32Array(1024);
  /** Seconds on the file's own timeline. */
  start = new Float64Array(1024);
  end = new Float64Array(1024);
  size = new Float64Array(1024);
  /** 1 for a keyframe. */
  key = new Uint8Array(1024);

  /** At most `maxLength` packets are ever pushed, so the arrays never grow past it. */
  constructor(private readonly maxLength: number) {}

  push(stream: number, start: number, end: number, size: number, key: boolean): void {
    if (this.length === this.start.length) this.grow();
    const i = this.length++;
    this.stream[i] = stream;
    this.start[i] = start;
    this.end[i] = end;
    this.size[i] = size;
    this.key[i] = key ? 1 : 0;
  }

  private grow(): void {
    const capacity = Math.max(this.length + 1, Math.min(this.start.length * 2, this.maxLength));
    const grown = <T extends Uint32Array | Float64Array | Uint8Array>(old: T, make: (n: number) => T): T => {
      const next = make(capacity);
      next.set(old);
      return next;
    };
    this.stream = grown(this.stream, (n) => new Uint32Array(n));
    this.start = grown(this.start, (n) => new Float64Array(n));
    this.end = grown(this.end, (n) => new Float64Array(n));
    this.size = grown(this.size, (n) => new Float64Array(n));
    this.key = grown(this.key, (n) => new Uint8Array(n));
  }

  hasKey(): boolean {
    for (let i = 0; i < this.length; i++) if (this.key[i]) return true;
    return false;
  }
}

/** The values `packets` reads from one line of ffprobe's compact output; undefined when absent. */
type PacketFields = {
  stream_index: string | undefined;
  pts_time: string | undefined;
  dts_time: string | undefined;
  duration_time: string | undefined;
  size: string | undefined;
  flags: string | undefined;
};
const PACKET_KEYS = ['stream_index', 'pts_time', 'dts_time', 'duration_time', 'size', 'flags'] as const;

/** Which of PACKET_KEYS the `length` characters of `line` at `at` are, if any. */
function packetKey(line: string, at: number, length: number): (typeof PACKET_KEYS)[number] | null {
  for (const key of PACKET_KEYS) if (key.length === length && line.startsWith(key, at)) return key;
  return null;
}

/**
 * Reads a compact `key=value|key=value` line into `f` without splitting it into arrays. A value runs to the next `=`
 * or `|`, a field without `=` has no value, and a repeated key keeps its last value.
 */
function scanFields(line: string, f: PacketFields): void {
  for (const key of PACKET_KEYS) f[key] = undefined;
  for (let at = 0; at <= line.length; ) {
    let bar = line.indexOf('|', at);
    if (bar === -1) bar = line.length;
    let eq = line.indexOf('=', at);
    if (eq > bar) eq = -1;
    const key = packetKey(line, at, (eq === -1 ? bar : eq) - at);
    if (key) {
      if (eq === -1) {
        f[key] = undefined;
      } else {
        const next = line.indexOf('=', eq + 1);
        f[key] = line.slice(eq + 1, next !== -1 && next < bar ? next : bar);
      }
    }
    at = bar + 1;
  }
}

/**
 * Every packet of the given streams, in seconds on the file's own timeline. Read line by line, since a long video at a
 * low bitrate has millions of packets.
 */
async function packets(input: string, streams: number[]): Promise<Packets> {
  const ffprobe = spawn(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,size,flags', '-of', 'compact=p=0', input],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: SEGMENT_TIMEOUT_MS },
  );
  const exited = once(ffprobe, 'close');
  const maxPackets = MAX_SPLIT_PACKETS;
  const list = new Packets(maxPackets);
  const f: PacketFields = {
    stream_index: undefined,
    pts_time: undefined,
    dts_time: undefined,
    duration_time: undefined,
    size: undefined,
    flags: undefined,
  };
  for await (const line of createInterface({ input: ffprobe.stdout })) {
    scanFields(line, f);
    const stream = Number(f.stream_index);
    const pts = Number(f.pts_time);
    const start = Number.isFinite(pts) ? pts : Number(f.dts_time);
    if (!streams.includes(stream) || !Number.isFinite(start)) continue;
    if (list.length >= maxPackets) {
      // Stop reading rather than hold more. Its output is dropped too, or ffprobe's 'close' would wait for it.
      ffprobe.stdout.destroy();
      ffprobe.kill();
      await exited;
      throw new Rejected(TOO_MANY_PACKETS);
    }
    const duration = Number(f.duration_time);
    list.push(stream, start, start + (Number.isFinite(duration) ? duration : 0), Number(f.size), f.flags?.startsWith('K') ?? false);
  }
  const [code] = await exited;
  if (code !== 0) throw new Error(`ffprobe exited with ${code}`);
  return list;
}

/** How long the given streams' packets run together, from the first start to the last end; 0 if they have none. */
function span(list: Packets, streams: (number | undefined)[]): number {
  let first = Infinity;
  let last = -Infinity;
  for (let i = 0; i < list.length; i++) {
    if (!streams.includes(list.stream[i])) continue;
    first = Math.min(first, list.start[i]!);
    last = Math.max(last, list.end[i]!);
  }
  return last > first ? last - first : 0;
}

/**
 * The video stream's keyframe times in order, the packet bytes from each keyframe up to the next (a packet before the
 * first keyframe counts towards the first), and the bytes of all packets.
 */
function keyframeBytes(list: Packets, video: number): { keys: Float64Array; bytes: Float64Array; total: number } {
  let count = 0;
  for (let i = 0; i < list.length; i++) if (list.stream[i] === video && list.key[i]) count++;
  const keys = new Float64Array(count);
  count = 0;
  for (let i = 0; i < list.length; i++) if (list.stream[i] === video && list.key[i]) keys[count++] = list.start[i]!;
  keys.sort();
  const bytes = new Float64Array(keys.length);
  let total = 0;
  for (let p = 0; p < list.length; p++) {
    const start = list.start[p]!;
    let i = 0;
    for (let lo = 0, hi = keys.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (keys[mid]! <= start) (i = mid), (lo = mid + 1);
      else hi = mid - 1;
    }
    bytes[i] = bytes[i]! + list.size[p]!;
    total += list.size[p]!;
  }
  return { keys, bytes, total };
}

/**
 * Times to cut at so each part holds about `targetBytes × margin` bytes of packets, and there are at least two parts:
 * dropping other tracks can leave less than that. Parts can only start at keyframes, so each cut is between two of
 * them, where it can only land on the later one; a run between keyframes may pass the target, but never
 * `maxPartBytes`. `offset` is the file's start, which ffmpeg takes off every timestamp.
 */
function plan(
  frames: ReturnType<typeof keyframeBytes>,
  offset: number,
  margin: number,
  maxPartBytes: number,
  targetBytes: number,
): number[] {
  const { keys, bytes, total } = frames;
  const target = Math.min(targetBytes * margin, total / 2);
  const cuts: number[] = [];
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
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
 * Reads the kept tracks' packets, checks the video isn't cut off, and returns only the per-keyframe byte counts. The
 * packet arrays (tens of MB for a long video) are local here, so they're freed before segmenting and cleaning start.
 */
async function readKeyframes(
  input: string,
  original: Probe,
  video: Probe['streams'][number],
  audio: Probe['streams'][number] | undefined,
): Promise<ReturnType<typeof keyframeBytes>> {
  const kept = [video, ...(audio ? [audio] : [])];
  const list = await packets(input, kept.map((s) => s.index!)).catch((error) => {
    throw error instanceof Rejected ? error : new Rejected(UNREADABLE);
  });
  if (!list.hasKey()) throw new Rejected(UNREADABLE);

  // Each part's own header states only its own length, so a file that ends early has to be caught here, the way
  // cleaning catches it, by comparing what the kept tracks hold with what the original claims.
  const held: Probe = {
    format: { duration: String(span(list, kept.map((s) => s.index))) },
    streams: kept.map((s) => ({ codec_type: s.codec_type, duration: String(span(list, [s.index])) })),
  };
  if (cutOff(original, held)) throw new Rejected(CUT_OFF);

  return keyframeBytes(list, video.index!);
}

/**
 * Cuts the video in `input` into cleaned parts of at most `maxPartBytes`, written to `dir`, aiming each at
 * `targetBytes` (smaller parts, when the caller wants to bound memory per part; a part can still reach
 * `maxPartBytes` where keyframes are far apart). Frames are copied, never re-encoded, so parts can only start at
 * keyframes. The date taken and location come from the original.
 */
export async function splitVideo(input: string, dir: string, maxPartBytes: number, targetBytes = maxPartBytes): Promise<Split> {
  const head = await readHead(input);
  const format = detectFormat(head) === 'unknown' ? detectVideo(head) : null;
  if (!format) throw new Rejected("isn't a video the bot can split (MP4, MOV or WebM)");
  const original = await probe(input).catch(() => {
    throw new Rejected(UNREADABLE);
  });
  const video = original.streams.find((s) => s.codec_type === 'video' && !isPicture(s));
  if (!video) throw new Rejected('has no video in it');
  const audio = original.streams.find((s) => s.codec_type === 'audio');
  const frames = await readKeyframes(input, original, video, audio);

  const offset = Number(original.format.start_time ?? 0);
  // Packets are sorted into parts by timestamp, not by where ffmpeg interleaves them, so leave more room on a retry.
  for (const margin of [MARGIN, 0.8, 0.7]) {
    const raw = await segment(input, dir, format, plan(frames, offset, margin, maxPartBytes, targetBytes));
    const largest = Math.max(...(await Promise.all(raw.map(async (f) => (await stat(f)).size))));
    // Cleaning can shrink a part below the limit, but one far over it means a bad cut, and cleaning loads it into memory.
    const parts = largest <= 2 * maxPartBytes ? await cleanParts(raw, dir, original, maxPartBytes) : null;
    if (parts) return { parts, ...VIDEO_TYPES[format], meta: videoMetadata(original.format.tags, video.tags) };
    await Promise.all(raw.map((f) => rm(f, { force: true })));
  }
  throw new Rejected("can't be cut into small enough parts");
}
