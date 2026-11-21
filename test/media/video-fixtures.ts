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
export function phoneVideo({ container, rotation, cover, audioOnly = false, webmAudio = 'libopus', brand }: Options): Promise<Buffer> {
  return inTemp(async (dir) => {
    const base = join(dir, `base.${container}`);
    const sources = audioOnly
      ? ['-f', 'lavfi', '-i', 'sine=duration=2']
      : ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=duration=2'];
    const video = {
      mov: ['-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p'],
      mp4: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bsf:v', `h264_metadata=sei_user_data=086f3693-b7b3-4f2c-9653-21492feee5b8+${SEI_LEAKS.h264}`],
      webm: ['-c:v', 'libvpx-vp9', '-b:v', '200k'],
    }[container];
    const audio = container !== 'webm' ? ['aac'] : webmAudio === 'vorbis' ? ['vorbis', '-strict', 'experimental', '-ac', '2'] : [webmAudio];
    const codecs = [...(audioOnly ? [] : video), '-c:a', ...audio];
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
          ? ['-metadata', 'location=+35.0394+135.7292/', '-metadata', 'creation_time=2026-11-14T08:42:03Z', '-metadata', 'comment=iPhone 17 Pro SN-PRIVATE']
          : ['-metadata', 'title=Kyoto 35.0394,135.7292', '-metadata', 'comment=iPhone 17 Pro SN-PRIVATE'];
    await ffmpeg([...sources, ...codecs, ...tags, ...(brand ? ['-brand', brand] : []), '-f', container, base]);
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

/** What ffprobe reports about a video: streams, rotation and every tag left. */
export function probeVideo(buf: Buffer) {
  return inTemp(async (dir) => {
    const file = join(dir, 'probe');
    await writeFile(file, buf);
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
    const probe = JSON.parse(stdout) as {
      format: { tags?: Record<string, string> };
      streams: { codec_type: string; disposition?: { attached_pic?: number }; tags?: Record<string, string>; side_data_list?: { rotation?: number }[] }[];
    };
    const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    return {
      streams: probe.streams.map((s) => (s.disposition?.attached_pic ? 'cover' : s.codec_type)),
      rotation: video?.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0,
      tags: { ...probe.format.tags, ...Object.assign({}, ...probe.streams.map((s) => s.tags ?? {})) } as Record<string, string>,
    };
  });
}
