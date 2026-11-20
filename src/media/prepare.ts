import { createHash } from 'node:crypto';
import { detectFormat, extractMetadata, stripMetadata, type PhotoMetadata } from './strip.js';
import { leftoverMetadata } from './verify.js';

export type PreparedImage = {
  data: Buffer;
  ext: string;
  mime: string;
  /** Of the stripped bytes, which is what Discord stores. */
  sha256: string;
  meta: PhotoMetadata;
};

/**
 * Splits off items whose hash repeats an earlier one, keeping the first of each. Some phone pickers (Google Photos
 * collections on Android) send one photo several times when several were picked.
 */
export function splitRepeats<T>(items: T[], hash: (item: T) => string) {
  const first = new Map<string, T>();
  const unique: T[] = [];
  const repeats: { item: T; first: T }[] = [];
  for (const item of items) {
    const key = hash(item);
    if (first.has(key)) repeats.push({ item, first: first.get(key)! });
    else {
      first.set(key, item);
      unique.push(item);
    }
  }
  return { unique, repeats };
}

/** A file we won't post. The message is shown to the uploader. */
export class Rejected extends Error {}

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
  if (format === 'unknown') throw new Rejected('not a supported image type (JPEG, PNG, WebP, GIF, HEIC or AVIF)');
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
