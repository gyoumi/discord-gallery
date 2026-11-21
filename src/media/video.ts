import { execFile } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PhotoMetadata } from './strip.js';

const run = promisify(execFile);
const TIMEOUT_MS = 120_000;

export type VideoFormat = 'mp4' | 'mov' | 'webm';

export const VIDEO_TYPES = {
  mp4: { ext: 'mp4', mime: 'video/mp4' },
  mov: { ext: 'mov', mime: 'video/quicktime' },
  webm: { ext: 'webm', mime: 'video/webm' },
} as const;

/** Boxes an older QuickTime file can start with when it has no `ftyp`. */
const QUICKTIME_FIRST_BOXES = new Set(['moov', 'mdat', 'wide', 'free', 'skip']);

/**
 * MP4 and MOV start with an `ftyp` box, as HEIF images do, so check for images first; older QuickTime files may start
 * with another box. ffprobe confirms the container later. WebM starts with an EBML header.
 */
export function detectVideo(buf: Buffer): VideoFormat | null {
  if (buf.length < 12) return null;
  const firstBox = buf.toString('latin1', 4, 8);
  if (firstBox === 'ftyp') return buf.toString('latin1', 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  if (QUICKTIME_FIRST_BOXES.has(firstBox) && buf.readUInt32BE(0) >= 8) return 'mov';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return ebmlDocType(buf) === 'webm' ? 'webm' : null;
  return null;
}

/** An EBML variable-length integer at `at`: element IDs keep their length marker bit, sizes don't. */
function readVint(buf: Buffer, at: number, keepMarker: boolean) {
  const first = buf[at];
  if (first === undefined) return null;
  const length = Math.clz32(first) - 23;
  if (length < 1 || length > 8 || at + length > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  for (let i = 1; i < length; i++) value = value * 256 + buf[at + i]!;
  return { value, length };
}

/** The DocType (ID 0x4282) in the EBML header at the start of a Matroska file, or null if it can't be read. */
function ebmlDocType(buf: Buffer): string | null {
  const headerSize = readVint(buf, 4, false);
  if (!headerSize) return null;
  const end = 4 + headerSize.length + headerSize.value;
  if (end > buf.length) return null;
  for (let at = 4 + headerSize.length; at < end; ) {
    const id = readVint(buf, at, true);
    const size = id && readVint(buf, at + id.length, false);
    if (!id || !size) return null;
    const start = at + id.length + size.length;
    if (start + size.value > end) return null;
    if (id.value === 0x4282) return buf.toString('latin1', start, start + size.value).replace(/\0+$/, '');
    at = start + size.value;
  }
  return null;
}

/**
 * Codecs whose in-stream metadata we know how to remove, with the filter that removes it. H.264 and HEVC carry
 * arbitrary data (encoder strings, camera notes) in SEI units; VP8 and VP9 have nowhere to put it. The audio codecs
 * have no metadata in their streams or setup data. Anything else is refused rather than copied blind.
 */
const VIDEO_CODECS: Record<string, string | null> = {
  h264: 'filter_units=remove_types=6',
  hevc: 'filter_units=remove_types=39|40',
  vp8: null,
  vp9: null,
};
const audioAllowed = (codec: string) => codec === 'aac' || codec === 'opus' || codec === 'alac' || codec.startsWith('pcm_');

type Stream = {
  index?: number;
  codec_type: string;
  codec_name?: string;
  duration?: string;
  start_time?: string;
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
};
export type Probe = { format: { tags?: Record<string, string>; duration?: string; start_time?: string }; streams: Stream[]; chapters?: unknown[] };

export const probe = async (file: string): Promise<Probe> =>
  JSON.parse(
    (await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', file], { timeout: TIMEOUT_MS, maxBuffer: 16 << 20 }))
      .stdout,
  );

export const isPicture = (s: Stream) => s.codec_type === 'video' && s.disposition?.attached_pic === 1;
const lowerKeys = (tags: Record<string, string> = {}) => Object.fromEntries(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v]));

/** File type brands ffmpeg writes for MP4 and MOV. */
const BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'hvc1', 'qt  ', 'M4V ', 'dash']);
const brandList = (v: string) => v.length % 4 === 0 && (v.match(/.{4}/gs) ?? []).every((b) => BRANDS.has(b));

/**
 * Tags the muxer writes on its own. Anything else in a cleaned file means something got through. Maps, not object
 * literals, so a tag named `constructor` or `toString` can't match an inherited property.
 */
const ALLOWED_FORMAT_TAGS = new Map<string, (v: string) => boolean>([
  ['major_brand', (v) => BRANDS.has(v)],
  ['minor_version', (v) => /^\d{1,10}$/.test(v)],
  ['compatible_brands', brandList],
  ['encoder', (v) => v === 'Lavf'],
]);
const ALLOWED_STREAM_TAGS = new Map<string, (v: string) => boolean>([
  ['handler_name', (v) => v === 'VideoHandler' || v === 'SoundHandler'],
  ['vendor_id', (v) => v === '[0][0][0][0]' || v === 'FFMP'],
  ['language', (v) => /^[a-z]{3}$/.test(v)],
  ['duration', (v) => /^\d{1,3}:\d\d:\d\d(\.\d{1,9})?$/.test(v)],
]);
/** Checks every tag on its own: lowercasing keys into one object would let `encoder` hide behind `ENCODER`. */
const allAllowed = (tags: Record<string, string> = {}, allowed: Map<string, (v: string) => boolean>) =>
  Object.entries(tags).every(([k, v]) => allowed.get(k.toLowerCase())?.(v) === true);

/** File type brands, which legitimately reappear in the cleaned file's own `ftyp`. */
const STRUCTURAL_TAGS = new Set(['major_brand', 'minor_version', 'compatible_brands']);
/** Shorter values (an `encoder` tag of "HEVC") turn up by chance in large files: 4 bytes match about once per 4 GB. */
const MIN_SCANNED = 6;
/** Each value is a full pass over the file on the main thread. Phones write 10 to 20 tags. */
const MAX_SCANNED = 64;

/**
 * What's wrong with a cleaned file's tags and streams, as fixed reasons that are safe to log: never a tag name or value
 * from the file. Any original tag value still in the bytes counts.
 */
export function leftovers(original: Probe, cleaned: Probe, data: Buffer): string[] {
  const found = new Set<string>();
  if (!allAllowed(cleaned.format.tags, ALLOWED_FORMAT_TAGS)) found.add('format tag');
  for (const s of cleaned.streams) {
    if (s.codec_type !== 'video' && s.codec_type !== 'audio') found.add('extra stream');
    if (isPicture(s)) found.add('cover picture');
    if (!allAllowed(s.tags, ALLOWED_STREAM_TAGS)) found.add('stream tag');
  }
  if (cleaned.chapters?.length) found.add('chapters');
  const kept = [cleaned.format.tags, ...cleaned.streams.map((s) => s.tags)].flatMap((t) => Object.values(t ?? {}));
  const values = [original.format.tags, ...original.streams.map((s) => s.tags)].flatMap((t) =>
    Object.entries(t ?? {}).filter(([k]) => !STRUCTURAL_TAGS.has(k.toLowerCase())).map(([, v]) => v),
  );
  // Android names its tracks VideoHandle and SoundHandle, which are inside the muxer's own VideoHandler and SoundHandler.
  const scanned = [...new Set(values)].filter((v) => v.length >= MIN_SCANNED && !kept.some((k) => k.includes(v)));
  if (scanned.length > MAX_SCANNED) found.add('too many tags to check');
  else if (scanned.some((v) => data.includes(v))) found.add('original tag value');
  return [...found];
}

const coordinate = (value: string | undefined, max: number) => {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= max ? Math.round(n * 100) / 100 : null;
};

/**
 * `YYYY:MM:DD HH:MM:SS` and `±HH:MM` from an ISO 8601 date, or null if it isn't a real date and offset. Midnight on
 * the Unix or QuickTime epoch is what an unset date reads as, so it counts as none.
 */
function parseDate(value: string | undefined): [string, string] | null {
  const m = value?.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|([+-])(\d\d):?(\d\d))$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, zone, sign, oh, om] = m as unknown as string[];
  const date = new Date(Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!));
  const real = date.getUTCMonth() === +mo! - 1 && date.getUTCDate() === +d! && +h! < 24 && +mi! < 60 && +s! < 60;
  const placeholder = /^(1970-01-01|1904-01-01)[T ]00:00:00/.test(value!);
  if (!real || placeholder || (zone !== 'Z' && (+om! >= 60 || +oh! * 60 + +om! > 14 * 60))) return null;
  return [`${y}:${mo}:${d} ${h}:${mi}:${s}`, zone === 'Z' ? '+00:00' : `${sign}${oh}:${om}`];
}

/**
 * The date taken and location, read the way `extractMetadata` reads them from photos. The video stream's own
 * `creation_time` is the fallback when the file has none.
 */
export function videoMetadata(tags: Record<string, string> = {}, streamTags: Record<string, string> = {}): PhotoMetadata {
  const t = lowerKeys(tags);
  const meta: PhotoMetadata = { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 };
  const taken =
    parseDate(t['com.apple.quicktime.creationdate']) ?? parseDate(t.creation_time) ?? parseDate(lowerKeys(streamTags).creation_time);
  if (taken) [meta.takenAt, meta.takenAtOffset] = taken;
  for (const key of ['com.apple.quicktime.location.iso6709', 'location', 'location-eng']) {
    const m = t[key]?.match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:[+-]\d+(?:\.\d+)?)?\/?$/);
    const [lat, lon] = [coordinate(m?.[1], 90), coordinate(m?.[2], 180)];
    if (lat !== null && lon !== null) return { ...meta, lat, lon };
  }
  return meta;
}

/** Where child boxes start inside each box on the way from `moov` down to an HEVC sample entry's `hvcC`. */
const CHILDREN_AT: Record<string, number> = {
  moov: 8, trak: 8, mdia: 8, minf: 8, stbl: 8, stsd: 16, hvc1: 86, hev1: 86, dvh1: 86, dvhe: 86,
};
const SEI_TYPES = new Set([39, 40]);

/** Child boxes filling `from`..`to` exactly. Only plain 32-bit sizes, which is what ffmpeg writes inside `moov`. */
function* boxes(buf: Buffer, from: number, to: number) {
  let at = from;
  while (at < to) {
    if (at + 8 > to) throw new Error('bad box size');
    const size = buf.readUInt32BE(at);
    if (size < 8 || at + size > to) throw new Error('bad box size');
    yield { type: buf.toString('latin1', at + 4, at + 8), start: at, end: at + size };
    at += size;
  }
}

type MoovCount = { sei: number; hvcc: number };

/** Rebuilds a box with SEI arrays dropped from any `hvcC` inside it, counting `hvcC` boxes and what was dropped. */
function dropSei(buf: Buffer, type: string, count: MoovCount): Buffer {
  if (type === 'hvcC') {
    if (buf.length < 31) throw new Error('bad hvcC');
    count.hvcc++;
    const kept: Buffer[] = [];
    let at = 31;
    for (let n = buf[30]!; n > 0; n--) {
      const start = at;
      if (at + 3 > buf.length) throw new Error('bad hvcC');
      const nalType = buf[at]! & 0x3f;
      at += 3;
      for (let units = buf.readUInt16BE(start + 1); units > 0; units--) {
        if (at + 2 > buf.length) throw new Error('bad hvcC');
        at += 2 + buf.readUInt16BE(at);
      }
      if (at > buf.length) throw new Error('bad hvcC');
      if (SEI_TYPES.has(nalType)) count.sei++;
      else kept.push(buf.subarray(start, at));
    }
    if (at !== buf.length) throw new Error('bad hvcC');
    const out = Buffer.concat([buf.subarray(0, 31), ...kept]);
    out.writeUInt32BE(out.length, 0);
    out[30] = kept.length;
    return out;
  }
  const at = CHILDREN_AT[type];
  if (at === undefined) return buf;
  const out = Buffer.concat([buf.subarray(0, at), ...[...boxes(buf, at, buf.length)].map((b) => dropSei(buf.subarray(b.start, b.end), b.type, count))]);
  out.writeUInt32BE(out.length, 0);
  return out;
}

/** Reads the `moov` box of an MP4 or MOV file without loading the rest. */
async function readMoov(file: string) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(16);
    for (let at = 0; at + 8 <= size; ) {
      await handle.read(head, 0, 16, at);
      const boxSize = head.readUInt32BE(0) === 1 ? Number(head.readBigUInt64BE(8)) : head.readUInt32BE(0) || size - at;
      if (boxSize < 8) throw new Error('bad box size');
      if (head.toString('latin1', 4, 8) === 'moov') {
        const moov = Buffer.alloc(boxSize);
        if ((await handle.read(moov, 0, boxSize, at)).bytesRead !== boxSize) throw new Error('short moov');
        return { moov, start: at, last: at + boxSize === size };
      }
      at += boxSize;
    }
    throw new Error('no moov box');
  } finally {
    await handle.close();
  }
}

/**
 * ffmpeg's SEI filter skips the `hvcC` setup box, where encoders also put SEI, so drop those arrays here. Only works
 * when `moov` is the last box, as ffmpeg writes it without `faststart`: its size can then change without moving the
 * sample data that the chunk offsets point to.
 */
async function dropHvccSei(file: string) {
  const { moov, start, last } = await readMoov(file);
  if (!last) throw new Error('moov is not the last box');
  const count = { sei: 0, hvcc: 0 };
  const cleaned = dropSei(moov, 'moov', count);
  if (!count.sei) return;
  const handle = await open(file, 'r+');
  try {
    await handle.truncate(start);
    if ((await handle.write(cleaned, 0, cleaned.length, start)).bytesWritten !== cleaned.length) throw new Error('short write');
  } finally {
    await handle.close();
  }
}

/**
 * What's in a finished file's `moov`: `hvcC` boxes and SEI arrays left in them, and whether a track embeds an ICC
 * profile (`colr` of type `prof`), which can name the device.
 */
export async function inspectMoov(file: string) {
  const { moov } = await readMoov(file);
  const count = { sei: 0, hvcc: 0 };
  dropSei(moov, 'moov', count);
  return { ...count, icc: moov.includes('colrprof') };
}

export class NoVideoStream extends Error {}

/** The cleaned copy came out shorter than the file says it is. */
export class CutOff extends Error {}

/**
 * Seconds in the first video or audio track, the ones cleaning keeps: the track's own duration (MP4, MOV) or
 * `DURATION` tag (WebM), else NaN. The whole file's duration would include longer tracks that cleaning drops.
 */
function trackDuration(p: Probe, type: 'video' | 'audio'): number {
  const track = p.streams.find((s) => s.codec_type === type && !isPicture(s));
  if (track?.duration !== undefined) return Number(track.duration);
  const tag = Object.entries(track?.tags ?? {}).find(([k]) => k.toLowerCase() === 'duration')?.[1];
  const hms = tag?.match(/^(\d+):(\d\d):(\d\d(?:\.\d+)?)$/);
  // The tag is where the track ends, and cleaning restarts timestamps at zero.
  return hms ? +hms[1]! * 3600 + +hms[2]! * 60 + +hms[3]! - Number(track?.start_time ?? 0) : NaN;
}

/** WebM states where the file ends rather than how long it is, so a clip that starts late needs its start taken off. */
const fileDuration = (p: Probe) => Number(p.format.duration) - Number(p.format.start_time ?? 0);

const shorter = (claimed: number, kept: number) =>
  Number.isFinite(claimed) && Number.isFinite(kept) && kept < claimed - Math.max(0.1, claimed * 0.01);

/**
 * Whether either kept track came out shorter than it claims, beyond timestamp rounding. When a track doesn't state its
 * own duration (WebM's `DURATION` tags are optional), the whole file's is compared too, but only if the file has no
 * other tracks that cleaning drops and that could run longer.
 */
export function cutOff(before: Probe, after: Probe): boolean {
  const types = ['video', 'audio'] as const;
  if (types.some((type) => shorter(trackDuration(before, type), trackDuration(after, type)))) return true;
  const kept = types.filter((type) => after.streams.some((s) => s.codec_type === type));
  const allStated = kept.every((type) => Number.isFinite(trackDuration(before, type)));
  const nothingDropped = before.streams.length === after.streams.length;
  return !allStated && nothingDropped && shorter(fileDuration(before), fileDuration(after));
}

/** A codec we can't clean in-stream metadata from. The codec name comes from ffprobe, so it's safe to show. */
export class UnsupportedCodec extends Error {}

const ffmpeg = (input: string, args: string[], output: string) =>
  run(
    'ffmpeg',
    [
      '-v', 'error', '-y', '-xerror', '-i', input, ...args,
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
      output,
    ],
    { timeout: TIMEOUT_MS },
  );

/**
 * Copies the first video and audio streams into a fresh file with no metadata, chapters, cover pictures or other
 * streams. Players use only those, and extra tracks (iPhone spatial audio) may not be copyable. SEI units go too.
 * Nothing is re-encoded, so quality and size stay the same, and the rotation (in the stream's display matrix) is kept.
 * `bitexact` keeps the result identical for identical input, so repeats can be matched by hash.
 * MP4 and MOV take two passes: the first writes `moov` last so `hvcC` can be cleaned, the second moves it to the front
 * so playback can start before the whole file downloads.
 * `leftovers` lists anything identifying still in the result; the caller must not store it if there is any.
 */
export async function stripVideo(original: Buffer, format: VideoFormat): Promise<{ data: Buffer; meta: PhotoMetadata; leftovers: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'video-'));
  try {
    const input = join(dir, 'in');
    const output = join(dir, `out.${format}`);
    await writeFile(input, original);
    const before = await probe(input);
    const video = before.streams.find((s) => s.codec_type === 'video' && !isPicture(s));
    const audio = before.streams.find((s) => s.codec_type === 'audio');
    if (!video) throw new NoVideoStream();
    const filter = VIDEO_CODECS[video.codec_name ?? ''];
    if (filter === undefined) throw new UnsupportedCodec(video.codec_name ?? 'unknown');
    if (audio && !audioAllowed(audio.codec_name ?? '')) throw new UnsupportedCodec(audio.codec_name ?? 'unknown');
    const streams = ['-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy', ...(filter ? ['-bsf:v', filter] : [])];
    if (format === 'webm') {
      await ffmpeg(input, [...streams, '-f', format], output);
    } else {
      const firstPass = join(dir, `pass1.${format}`);
      await ffmpeg(input, [...streams, '-f', format], firstPass);
      await dropHvccSei(firstPass);
      await ffmpeg(firstPass, ['-map', '0', '-c', 'copy', '-movflags', '+faststart', '-f', format], output);
    }
    const problems: string[] = [];
    if (format !== 'webm') {
      const moov = await inspectMoov(output);
      if (moov.sei) problems.push('HEVC setup SEI');
      if (video.codec_name === 'hevc' && !moov.hvcc) problems.push('HEVC setup not inspected');
      if (moov.icc) problems.push('ICC profile');
    }
    const data = await readFile(output);
    const after = await probe(output);
    // A cut-off WebM just ends early without an error, but its header still has the full durations. Frames are
    // copied, so the kept tracks should come out as long as they claim.
    if (cutOff(before, after)) throw new CutOff();
    return { data, meta: videoMetadata(before.format.tags, video.tags), leftovers: [...problems, ...leftovers(before, after, data)] };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
