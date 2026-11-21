// Builds phone-like test videos with ffmpeg, carrying the location and device details phones write, so tests can prove
// they're removed while the video still plays the right way up. Works with ffmpeg 5.1 (Debian bookworm) and later.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** In-stream markers: x265 writes its encoder settings as SEI in `hvcC`; the MP4 gets SEI user data in its frames. */
export const SEI_LEAKS = { hevc: 'x265 (build', h264: 'SN-PRIVATE-SEI', x264: 'x264 - core' };

/** Strings from the test videos' metadata that must never survive cleaning. */
export const VIDEO_LEAKS = ['35.0394', '135.7292', 'iPhone 17 Pro', 'ISO6709', 'Core Media Video', 'SN-PRIVATE', ...Object.values(SEI_LEAKS)];

type Options = {
  container: 'mov' | 'mp4' | 'webm';
  /** Degrees, written as the display matrix phones use instead of rotating pixels. */
  rotation?: number;
  /** Adds an embedded cover picture stream holding this JPEG. */
  cover?: Buffer;
  audioOnly?: boolean;
  /** WebM audio codec; Vorbis keeps comments in its setup data. */
  webmAudio?: 'libopus' | 'vorbis';
  /** MP4 major brand, such as `avc1`, which also appears in the cleaned file's compatible brands. */
  brand?: string;
  /** Adds a second audio track this many seconds long, which cleaning drops. */
  extraAudioSeconds?: number;
  /** Length of the video, 2 seconds unless set. */
  seconds?: number;
  /** Length of the main audio track; the same as the video unless set. */
  audioSeconds?: number;
  /** Frames between keyframes (30 frames a second), where a split can cut. */
  keyframeEvery?: number;
  /** Seconds at which the only keyframes are, instead of `keyframeEvery` (H.264 only). */
  keyframesAt?: number[];
  /** Seconds the first frame's timestamp starts at, as in a clip cut from a longer recording without re-timing. */
  startsAt?: number;
};

async function inTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'video-fixture-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ffmpeg = (args: string[]) => run('ffmpeg', ['-v', 'error', '-y', ...args]);

/**
 * A two-second clip. MOV is HEVC with an iPhone's QuickTime keys (local creation date, ISO 6709 location, make and
 * model). MP4 is H.264 with an Android camera's `location` and UTC `creation_time`, plus SEI user data in its frames.
 * WebM has title and comment tags.
 */
export function phoneVideo({ container, rotation, cover, audioOnly = false, webmAudio = 'libopus', brand, extraAudioSeconds, seconds = 2, audioSeconds = seconds, keyframeEvery, keyframesAt, startsAt }: Options): Promise<Buffer> {
  return inTemp(async (dir) => {
    const base = join(dir, `base.${container}`);
    const sources = audioOnly
      ? ['-f', 'lavfi', '-i', `sine=duration=${audioSeconds}`]
      : ['-f', 'lavfi', '-i', `testsrc=size=320x240:rate=30:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=duration=${audioSeconds}`];
    if (extraAudioSeconds) sources.push('-f', 'lavfi', '-i', `sine=frequency=880:duration=${extraAudioSeconds}`, '-map', '0', '-map', '1', '-map', '2');
    const video = {
      mov: ['-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p'],
      mp4: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bsf:v', `h264_metadata=sei_user_data=086f3693-b7b3-4f2c-9653-21492feee5b8+${SEI_LEAKS.h264}`],
      webm: ['-c:v', 'libvpx-vp9', '-b:v', '200k'],
    }[container];
    const audio = container !== 'webm' ? ['aac'] : webmAudio === 'vorbis' ? ['vorbis', '-strict', 'experimental', '-ac', '2'] : [webmAudio];
    const keyframes = keyframesAt
      ? ['-force_key_frames', keyframesAt.join(','), '-g', '100000', '-sc_threshold', '0']
      : keyframeEvery
        ? ['-g', String(keyframeEvery), '-keyint_min', String(keyframeEvery), '-sc_threshold', '0']
        : [];
    const codecs = [...(audioOnly ? [] : [...video, ...keyframes]), '-c:a', ...audio];
    const tags =
      container === 'mov'
        ? [
            '-metadata', 'com.apple.quicktime.make=Apple',
            '-metadata', 'com.apple.quicktime.model=iPhone 17 Pro',
            '-metadata', 'com.apple.quicktime.location.ISO6709=+35.0394+135.7292+012.345/',
            '-metadata', 'com.apple.quicktime.creationdate=2026-11-14T17:42:03+0900',
            '-metadata', 'com.apple.quicktime.software=SN-PRIVATE',
            '-metadata:s:v', 'handler_name=Core Media Video',
            '-movflags', 'use_metadata_tags',
          ]
        : container === 'mp4'
          ? [
              '-metadata', 'location=+35.0394+135.7292/',
              '-metadata', 'creation_time=2026-11-14T08:42:03Z',
              '-metadata', 'comment=iPhone 17 Pro SN-PRIVATE',
              '-metadata:s:v', 'handler_name=VideoHandle',
              '-metadata:s:a', 'handler_name=SoundHandle',
            ]
          : ['-metadata', 'title=Kyoto 35.0394,135.7292', '-metadata', 'comment=iPhone 17 Pro SN-PRIVATE'];
    const offset = startsAt ? ['-output_ts_offset', String(startsAt)] : [];
    await ffmpeg([...sources, ...codecs, ...tags, ...(brand ? ['-brand', brand] : []), ...offset, '-f', container, base]);
    let out = base;
    if (rotation !== undefined) {
      out = join(dir, `rotated.${container}`);
      const copy = ['-c', 'copy', '-map_metadata', '0', '-movflags', 'use_metadata_tags', '-f', container, out];
      // `-display_rotation` arrived in ffmpeg 7; earlier versions turn a `rotate` tag (clockwise) into the matrix.
      await ffmpeg(['-display_rotation', String(rotation), '-i', base, ...copy]).catch(() =>
        ffmpeg(['-i', base, '-metadata:s:v:0', `rotate=${(360 - rotation) % 360}`, ...copy]),
      );
    }
    if (cover) {
      const art = join(dir, 'cover.jpg');
      await writeFile(art, cover);
      const withCover = join(dir, `cover.${container}`);
      await ffmpeg(['-i', out, '-i', art, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:1', 'attached_pic', '-map_metadata', '0', '-f', container, withCover]);
      out = withCover;
    }
    return readFile(out);
  });
}

const box = (type: string, ...body: Buffer[]) => {
  const out = Buffer.concat([Buffer.alloc(8), ...body]);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 'latin1');
  return out;
};

/**
 * Adds a `colr` box of type `prof` (an embedded ICC profile) to each `avc1` sample entry of an MP4 whose `moov` comes
 * last, as ffmpeg writes it by default, so sizes can grow without moving sample data.
 */
export function withIccProfile(file: Buffer, profile: Buffer): Buffer {
  const childrenAt: Record<string, number> = { moov: 8, trak: 8, mdia: 8, minf: 8, stbl: 8, stsd: 16 };
  const rebuild = (b: Buffer): Buffer => {
    const type = b.toString('latin1', 4, 8);
    if (type === 'avc1') return box('avc1', b.subarray(8), box('colr', Buffer.from('prof', 'latin1'), profile));
    const at = childrenAt[type];
    if (at === undefined) return b;
    const children: Buffer[] = [];
    for (let i = at; i < b.length; i += b.readUInt32BE(i)) children.push(rebuild(b.subarray(i, i + b.readUInt32BE(i))));
    return box(type, b.subarray(8, at), ...children);
  };
  let at = 0;
  while (file.toString('latin1', at + 4, at + 8) !== 'moov') at += file.readUInt32BE(at);
  if (at + file.readUInt32BE(at) !== file.length) throw new Error('moov is not last');
  return Buffer.concat([file.subarray(0, at), rebuild(file.subarray(at))]);
}

/** Puts an EBML Void element of `size` bytes at the start of a WebM's EBML header, before its DocType. */
export function webmWithPaddedHeader(file: Buffer, size: number): Buffer {
  const headerSize = file[4]! & 0x7f;
  if (file[4]! < 0x80) throw new Error('expected a 1-byte EBML header size');
  const pad = Buffer.concat([Buffer.from([0xec, 0x80 | (size - 2)]), Buffer.alloc(size - 2)]);
  const newSize = headerSize + size;
  if (newSize > 0x7e) throw new Error('padded header too big for a 1-byte size');
  return Buffer.concat([file.subarray(0, 4), Buffer.from([0x80 | newSize]), pad, file.subarray(5)]);
}

/** Rewrites a WebM's DocType size from the 1-byte `84` to the equally valid 2-byte `40 04`. */
export function webmWithLongDocTypeSize(file: Buffer): Buffer {
  const at = file.indexOf(Buffer.from([0x42, 0x82, 0x84]));
  if (at < 0 || at > 64 || file[4]! < 0x80 || (file[4]! & 0x7f) >= 0x7e) throw new Error('unexpected EBML header');
  return Buffer.concat([file.subarray(0, 4), Buffer.from([file[4]! + 1]), file.subarray(5, at + 2), Buffer.from([0x40, 0x04]), file.subarray(at + 3)]);
}

/** Runs `work` on a temporary file holding `buf`. */
export const withFile = <T>(buf: Buffer, work: (file: string) => Promise<T>) =>
  inTemp(async (dir) => {
    const file = join(dir, 'file');
    await writeFile(file, buf);
    return work(file);
  });

/** Decodes every frame; rejects if ffmpeg reports any error. */
export const decodes = (buf: Buffer) =>
  inTemp(async (dir) => {
    const file = join(dir, 'decode');
    await writeFile(file, buf);
    const { stderr } = await run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']);
    return stderr.trim() === '';
  });

/** What ffprobe reports about a video: streams, rotation, length in seconds and every tag left. */
export function probeVideo(buf: Buffer) {
  return inTemp(async (dir) => {
    const file = join(dir, 'probe');
    await writeFile(file, buf);
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
    const probe = JSON.parse(stdout) as {
      format: { tags?: Record<string, string>; duration?: string };
      streams: { codec_type: string; disposition?: { attached_pic?: number }; tags?: Record<string, string>; side_data_list?: { rotation?: number }[] }[];
    };
    const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    return {
      streams: probe.streams.map((s) => (s.disposition?.attached_pic ? 'cover' : s.codec_type)),
      rotation: video?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0,
      seconds: Number(probe.format.duration),
      tags: { ...probe.format.tags, ...Object.assign({}, ...probe.streams.map((s) => s.tags ?? {})) } as Record<string, string>,
    };
  });
}
