import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

/** MP4 and MOV start with an `ftyp` box, as HEIF images do, so check for images first. WebM starts with an EBML header. */
export function detectVideo(buf: Buffer): VideoFormat | null {
  if (buf.length < 12) return null;
  if (buf.toString('latin1', 4, 8) === 'ftyp') return buf.toString('latin1', 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  if (buf.readUInt32BE(0) === 0x1a45dfa3 && buf.subarray(0, 64).includes('webm')) return 'webm';
  return null;
}

type Probe = {
  format: { tags?: Record<string, string> };
  streams: { codec_type: string; disposition?: { attached_pic?: number }; tags?: Record<string, string> }[];
  chapters?: unknown[];
};

const probe = async (file: string): Promise<Probe> =>
  JSON.parse(
    (await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', file], { timeout: TIMEOUT_MS, maxBuffer: 16 << 20 }))
      .stdout,
  );

const isPicture = (s: Probe['streams'][number]) => s.codec_type === 'video' && s.disposition?.attached_pic === 1;
const lowerKeys = (tags: Record<string, string> = {}) => Object.fromEntries(Object.entries(tags).map(([k, v]) => [k.toLowerCase(), v]));

/** Tags the muxer writes on its own. Anything else in a cleaned file means something got through. */
const ALLOWED_FORMAT_TAGS: Record<string, (v: string) => boolean> = {
  major_brand: (v) => /^[\w ]{4}$/.test(v),
  minor_version: (v) => /^\d+$/.test(v),
  compatible_brands: (v) => /^([\w ]{4})*$/.test(v),
  encoder: (v) => v === 'Lavf',
};
const ALLOWED_STREAM_TAGS: Record<string, (v: string) => boolean> = {
  handler_name: (v) => v === 'VideoHandler' || v === 'SoundHandler',
  vendor_id: (v) => v === '[0][0][0][0]' || v === 'FFMP',
  language: (v) => /^[a-z]{3}$/.test(v),
  duration: (v) => /^[\d:.]+$/.test(v),
};

/** Everything in the cleaned file's metadata that shouldn't be there, plus any original tag value still in its bytes. */
function leftovers(original: Probe, cleaned: Probe, data: Buffer): string[] {
  const found: string[] = [];
  for (const [key, value] of Object.entries(lowerKeys(cleaned.format.tags))) if (!ALLOWED_FORMAT_TAGS[key]?.(value)) found.push(`format tag ${key}`);
  for (const s of cleaned.streams) {
    if (s.codec_type !== 'video' && s.codec_type !== 'audio') found.push(`${s.codec_type} stream`);
    if (isPicture(s)) found.push('cover picture');
    for (const [key, value] of Object.entries(lowerKeys(s.tags))) if (!ALLOWED_STREAM_TAGS[key]?.(value)) found.push(`stream tag ${key}`);
  }
  if (cleaned.chapters?.length) found.push('chapters');
  const kept = new Set([cleaned.format.tags, ...cleaned.streams.map((s) => s.tags)].flatMap((t) => Object.values(t ?? {})));
  const values = [original.format.tags, ...original.streams.map((s) => s.tags)].flatMap((t) => Object.values(t ?? {}));
  for (const value of new Set(values)) if (value.length >= 4 && !kept.has(value) && data.includes(value)) found.push(`original value "${value.slice(0, 12)}"`);
  return found;
}

const round2 = (n: number) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

/** The date taken and location, read the way `extractMetadata` reads them from photos. */
export function videoMetadata(tags: Record<string, string> = {}): PhotoMetadata {
  const t = lowerKeys(tags);
  const meta: PhotoMetadata = { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 };
  const date = (value: string | undefined) =>
    value?.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:?\d\d)$/);
  const local = date(t['com.apple.quicktime.creationdate']);
  const utc = date(t.creation_time);
  const m = local ?? utc;
  if (m && Number(m[1]) > 1970) {
    meta.takenAt = `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
    const zone = m[7]!;
    meta.takenAtOffset = zone === 'Z' ? '+00:00' : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  }
  const loc = (t['com.apple.quicktime.location.iso6709'] ?? t.location ?? t['location-eng'])?.match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
  if (loc) [meta.lat, meta.lon] = [round2(Number(loc[1])), round2(Number(loc[2]))];
  return meta;
}

export class NoVideoStream extends Error {}

/**
 * Copies the first video and audio streams into a fresh file with no metadata, chapters, cover pictures or other
 * streams. Players use only those, and extra tracks (iPhone spatial audio) may not be copyable.
 * Nothing is re-encoded, so quality and size stay the same, and the rotation (in the stream's display matrix) is kept.
 * `bitexact` keeps the result identical for identical input, so repeats can be matched by hash.
 * `leftovers` lists anything identifying still in the result; the caller must not store it if there is any.
 */
export async function stripVideo(original: Buffer, format: VideoFormat): Promise<{ data: Buffer; meta: PhotoMetadata; leftovers: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'video-'));
  try {
    const input = join(dir, 'in');
    const output = join(dir, `out.${format}`);
    await writeFile(input, original);
    const before = await probe(input);
    if (!before.streams.some((s) => s.codec_type === 'video' && !isPicture(s))) throw new NoVideoStream();
    await run(
      'ffmpeg',
      [
        '-v', 'error', '-y', '-i', input,
        '-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy',
        '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
        '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
        ...(format === 'webm' ? [] : ['-movflags', '+faststart']),
        '-f', format, output,
      ],
      { timeout: TIMEOUT_MS },
    );
    const data = await readFile(output);
    return { data, meta: videoMetadata(before.format.tags), leftovers: leftovers(before, await probe(output), data) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
