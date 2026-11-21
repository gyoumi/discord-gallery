import { createHash } from 'node:crypto';
import { detectFormat, extractMetadata, stripMetadata, type PhotoMetadata } from './strip.js';
import { leftoverMetadata } from './verify.js';
import { CutOff, detectVideo, NoVideoStream, stripVideo, UnsupportedCodec, VIDEO_TYPES } from './video.js';

export type PreparedImage = {
  data: Buffer;
  ext: string;
  mime: string;
  /** Of the stripped bytes, which is what Discord stores. */
  sha256: string;
  meta: PhotoMetadata;
};

/** A file we won't post. The message is shown to the uploader. */
export class Rejected extends Error {}

const UNSUPPORTED_IMAGE = 'not a supported image type (JPEG, PNG, WebP, GIF, HEIC or AVIF)';

const SIMPLE_TYPES = {
  jpeg: { ext: 'jpg', mime: 'image/jpeg' },
  png: { ext: 'png', mime: 'image/png' },
  webp: { ext: 'webp', mime: 'image/webp' },
  gif: { ext: 'gif', mime: 'image/gif' },
} as const;

/** HEIF covers HEIC and AVIF; the `ftyp` brands tell them apart, so the stored file gets the right extension. */
function heifType(buf: Buffer) {
  const size = buf.readUInt32BE(0);
  const brands = new Set<string>([buf.toString('latin1', 8, 12)]);
  for (let i = 16; i + 4 <= Math.min(size, buf.length); i += 4) brands.add(buf.toString('latin1', i, i + 4));
  if (brands.has('avif') || brands.has('avis')) return { ext: 'avif', mime: 'image/avif' };
  if (['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx'].some((b) => brands.has(b))) return { ext: 'heic', mime: 'image/heic' };
  return { ext: 'heif', mime: 'image/heif' };
}

/**
 * Reads the metadata we keep, strips everything identifying, and re-checks the result.
 * Throws `Rejected` rather than ever returning a file that still holds identifying metadata.
 * `maxBytes` is the storage limit; see `stripMetadata`.
 */
export async function prepareImage(original: Buffer, { maxBytes = Infinity } = {}): Promise<PreparedImage> {
  const format = detectFormat(original);
  if (format === 'unknown') throw new Rejected(UNSUPPORTED_IMAGE);
  let data: Buffer;
  try {
    data = await stripMetadata(original, { maxBytes });
  } catch {
    throw new Rejected("couldn't be read safely, so it wasn't uploaded");
  }
  const leftovers = await leftoverMetadata(data);
  if (leftovers.length) {
    console.warn('Stripped file still has metadata:', leftovers.join(', '));
    throw new Rejected("still had private metadata after cleaning, so it wasn't uploaded");
  }
  return {
    data,
    ...(format === 'heif' ? heifType(original) : SIMPLE_TYPES[format]),
    sha256: createHash('sha256').update(data).digest('hex'),
    meta: await extractMetadata(original),
  };
}

/** Like `prepareImage`, for videos too. Videos are rewritten without metadata but never re-encoded. */
export async function prepareMedia(original: Buffer, { maxBytes = Infinity } = {}): Promise<PreparedImage> {
  const video = detectFormat(original) === 'unknown' ? detectVideo(original) : null;
  if (!video) {
    return prepareImage(original, { maxBytes }).catch((err) => {
      throw err instanceof Rejected && err.message === UNSUPPORTED_IMAGE
        ? new Rejected('not a supported photo or video type (JPEG, PNG, WebP, GIF, HEIC, AVIF, MP4, MOV or WebM)')
        : err;
    });
  }
  let stripped: Awaited<ReturnType<typeof stripVideo>>;
  try {
    stripped = await stripVideo(original, video);
  } catch (err) {
    if (err instanceof NoVideoStream) throw new Rejected('has no video in it');
    if (err instanceof CutOff) throw new Rejected("seems to be cut off partway, so it wasn't uploaded");
    if (err instanceof UnsupportedCodec) throw new Rejected(`uses ${err.message}, which the bot can't clean safely`);
    console.warn('Video cleaning failed:', err instanceof Error ? err.message.split('\n')[0] : err);
    throw new Rejected("couldn't be read safely, so it wasn't uploaded");
  }
  if (stripped.leftovers.length) {
    console.warn('Stripped video still has metadata:', stripped.leftovers.join(', '));
    throw new Rejected("still had private metadata after cleaning, so it wasn't uploaded");
  }
  return {
    data: stripped.data,
    ...VIDEO_TYPES[video],
    sha256: createHash('sha256').update(stripped.data).digest('hex'),
    meta: stripped.meta,
  };
}
