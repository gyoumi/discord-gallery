import exifr from 'exifr';
import sharp from 'sharp';
import { heifItemBytes, readHeifItems } from './heif.js';
import { detectFormat } from './strip.js';
import { KEEP_NS } from './xmp.js';

// Namespaces every XMP packet declares, even an empty one.
const XMP_FRAME_NS = new Set(['adobe:ns:meta/', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#']);
const NS_DECLARATION = /xmlns(?::[\w.-]+)?\s*=\s*(["'])(.*?)\1/g;

const EXIFR_OPTIONS = {
  tiff: true, exif: true, gps: true, interop: true, ifd1: true, makerNote: true, userComment: true,
  xmp: false, iptc: false, icc: false, jfif: false, ihdr: false, translateKeys: true, mergeOutput: true,
};

const tiffOf = (exif: Buffer) => (exif.toString('latin1', 0, 6) === 'Exif\0\0' ? exif.subarray(6) : exif);

async function exifProblems(tiff: Buffer, allowed: ReadonlySet<string>): Promise<string[]> {
  const tags = await exifr.parse(tiff, EXIFR_OPTIONS).catch(() => null);
  if (tags === null) return ['EXIF that could not be read'];
  return Object.keys(tags ?? {})
    .filter((tag) => !allowed.has(tag))
    .map((tag) => `EXIF ${tag}`);
}

// libvips reports only the primary image's EXIF, and HEIF files can hold several Exif items.
function heifExifBlocks(buf: Buffer): Buffer[] {
  return readHeifItems(buf)
    .filter((item) => item.type === 'Exif')
    .map((item) => {
      const data = heifItemBytes(buf, item);
      return data.subarray(4 + data.readUInt32BE(0));
    });
}

function jpegHasComment(buf: Buffer): boolean {
  for (let i = 2; i + 4 <= buf.length && buf[i] === 0xff; ) {
    const marker = buf[i + 1]!;
    if (marker === 0xda || marker === 0xd9) return false;
    if (marker === 0xfe) return true;
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return false;
}

/**
 * Re-reads a stripped file with libvips and exifr, independently of the stripper, and lists any identifying metadata
 * left in it. An empty list means the file is safe to post.
 */
export async function leftoverMetadata(buf: Buffer): Promise<string[]> {
  const format = detectFormat(buf);
  const problems: string[] = [];
  // HEIF keeps Apple's HDR maker note, which the stripper has already reduced to HDR tags.
  const allowedTags = new Set(format === 'heif' ? ['Orientation', 'MakerNote'] : ['Orientation']);

  const meta = await sharp(buf).metadata().catch(() => null);
  if (!meta && format !== 'heif') return ['a file the image library could not read'];
  if (meta?.iptc) problems.push('IPTC');
  if (meta?.comments?.length) problems.push('text comments');

  let exifBlocks: Buffer[];
  try {
    exifBlocks = format === 'heif' ? heifExifBlocks(buf) : meta?.exif ? [tiffOf(meta.exif)] : [];
  } catch {
    return ['a HEIF structure that could not be read'];
  }
  for (const tiff of exifBlocks) problems.push(...(await exifProblems(tiff, allowedTags)));

  // Any XMP packet anywhere in the file declares its namespaces, so scanning the raw bytes catches packets in places
  // a parser might skip, such as gain map images or trailing data.
  for (const [, , uri] of buf.toString('latin1').matchAll(NS_DECLARATION)) {
    if (!XMP_FRAME_NS.has(uri!) && !KEEP_NS.has(uri!)) problems.push(`XMP namespace ${uri}`);
  }
  if (format === 'jpeg') {
    if (buf.includes('Photoshop 3.0')) problems.push('IPTC');
    if (jpegHasComment(buf)) problems.push('a JPEG comment');
  }
  return [...new Set(problems)];
}
