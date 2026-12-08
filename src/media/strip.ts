import exifr from 'exifr';
import sharp from './sharp.js';
import { crc32 } from 'node:zlib';
import { heifExifTiff, heifHasGainMap, isHeifImage, stripHeif } from './heif.js';
import { sanitizeXmp } from './xmp.js';

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'gif' | 'heif' | 'unknown';

export type PhotoMetadata = {
  /** Camera-local time as written in EXIF, `YYYY:MM:DD HH:MM:SS`. */
  takenAt: string | null;
  takenAtOffset: string | null;
  /** Rounded to 2 decimal places (about 1 km). */
  lat: number | null;
  lon: number | null;
  orientation: number;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function detectFormat(buf: Buffer): ImageFormat {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('latin1', 0, 3) === 'GIF') return 'gif';
  if (isHeifImage(buf)) return 'heif';
  return 'unknown';
}

/** The EXIF TIFF block for any supported format, or null. */
function exifTiff(buf: Buffer, format = detectFormat(buf)): Buffer | null {
  switch (format) {
    case 'jpeg': {
      const exif = walkJpeg(buf, 0).parts.find((p) => p.marker === 0xe1 && p.payload!.toString('latin1', 0, 6) === 'Exif\0\0');
      return exif ? exif.payload!.subarray(6) : null;
    }
    case 'png': {
      for (let i = 8; i < buf.length; ) {
        const length = buf.readUInt32BE(i);
        if (buf.toString('latin1', i + 4, i + 8) === 'eXIf') return buf.subarray(i + 8, i + 8 + length);
        i += 12 + length;
      }
      return null;
    }
    case 'webp': {
      for (let i = 12; i < buf.length; ) {
        const size = buf.readUInt32LE(i + 4);
        if (buf.toString('latin1', i, i + 4) === 'EXIF') {
          const data = buf.subarray(i + 8, i + 8 + size);
          return data.toString('latin1', 0, 6) === 'Exif\0\0' ? data.subarray(6) : data;
        }
        i += 8 + size + (size % 2);
      }
      return null;
    }
    case 'heif':
      return heifExifTiff(buf);
    default:
      return null;
  }
}

const round2 = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

/** Reads the fields we keep in the database. */
export async function extractMetadata(input: Buffer): Promise<PhotoMetadata> {
  const tiff = exifTiff(input);
  if (!tiff) return { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 };
  const data = await exifr
    .parse(tiff, { tiff: true, exif: true, gps: true, xmp: false, iptc: false, reviveValues: false })
    .catch(() => null);
  return {
    takenAt: data?.DateTimeOriginal ?? data?.CreateDate ?? null,
    takenAtOffset: data?.OffsetTimeOriginal ?? null,
    lat: round2(data?.latitude),
    lon: round2(data?.longitude),
    orientation: readTiffInfo(tiff).orientation,
  };
}

/**
 * Removes all metadata except orientation and HDR rendering data, without re-encoding image data where possible.
 * A PNG or WebP whose rotated pixels would exceed `maxBytes` keeps its orientation tag instead.
 */
export async function stripMetadata(buf: Buffer, { maxBytes = Infinity } = {}): Promise<Buffer> {
  const format = detectFormat(buf);
  const tiff = exifTiff(buf, format);
  const { orientation, makerNote } = tiff ? readTiffInfo(tiff) : { orientation: 1, makerNote: null };
  const rotatedOrTagged = (rotated: Buffer, tagged: () => Buffer) => (rotated.length <= maxBytes ? rotated : tagged());
  switch (format) {
    case 'jpeg':
      // Discord deletes JPEG EXIF that holds anything but Orientation, so the Apple maker note can't survive there.
      return stripJpeg(buf, orientation);
    case 'png':
      // Discord's Android app ignores PNG orientation; rotating PNG pixels is lossless.
      if (orientation !== 1) {
        const rotated = stripPng(await sharp(buf).rotate().keepIccProfile().png({ compressionLevel: 9 }).toBuffer());
        return rotatedOrTagged(rotated, () => stripPng(buf, orientation));
      }
      return stripPng(buf);
    case 'webp':
      // Discord's Android app ignores WebP orientation too. Saving the rotated pixels as lossless WebP adds no quality loss,
      // at the cost of a larger file. Animated WebPs keep the tag.
      if (orientation !== 1 && !isAnimatedWebp(buf)) {
        const rotated = stripWebp(await sharp(buf).rotate().keepIccProfile().webp({ lossless: true, effort: 6 }).toBuffer());
        return rotatedOrTagged(rotated, () => stripWebp(buf, orientation));
      }
      return stripWebp(buf, orientation);
    case 'gif':
      return stripGif(buf);
    case 'heif':
      return stripHeif(buf, buildTiff({ orientation, makerNote, empty: true })!);
    default:
      throw new Error('unsupported format');
  }
}

/** Short description of any HDR data in the file, or null. */
export function describeHdr(buf: Buffer): string | null {
  switch (detectFormat(buf)) {
    case 'jpeg': {
      const { parts, end } = walkJpeg(buf, 0);
      const mpf = readMpf(parts);
      const iso = parts.some((p) => p.marker === 0xe2 && p.payload!.toString('latin1', 0, ISO_GAIN_MAP.length) === ISO_GAIN_MAP);
      if (!mpf || mpf.entries.length < 2) return iso ? 'ISO gain map header but no gain map image' : null;
      const rest = buf.subarray(end);
      const kinds = [
        iso && 'ISO 21496-1',
        rest.includes(Buffer.from('hdr-gain-map')) && 'Ultra HDR',
        rest.includes(Buffer.from('HDRGainMap')) && 'Apple',
      ].filter(Boolean);
      return `JPEG gain map (${kinds.join(', ') || 'unknown type'}), ${mpf.entries.length} images`;
    }
    case 'png':
      return buf.includes(Buffer.from('cICP', 'latin1')) ? 'HDR PNG (cICP)' : null;
    case 'heif':
      return heifHasGainMap(buf);
    default:
      return null;
  }
}

/** Apple HDR maker note values as hex, keyed by tag. For tests and diagnostics. */
export function readAppleHdr(buf: Buffer): Record<number, string> | null {
  const tiff = exifTiff(buf);
  const note = tiff && readTiffInfo(tiff).makerNote;
  if (!note) return null;
  return Object.fromEntries(
    [...readIfd(note, 14, false)].map(([tag, e]) => [tag, note.subarray(e.valueAt, e.valueAt + e.length).toString('hex')]),
  );
}

export const jpegPrimaryLength = (buf: Buffer) => walkJpeg(buf, 0).end;

/** Sizes (KiB) of a JPEG's metadata blocks, and how many secondary images it carries. Sizes only, for logs. */
export type JpegStructure = { exifKb: number; xmpKb: number; app2Kb: number; mpfImages: number; trailerKb: number };

const XMP_EXTENSION_HEADER = 'http://ns.adobe.com/xmp/extension/\0';
const kib = (bytes: number) => Math.round((bytes / 1024) * 10) / 10;

/** What a JPEG's primary image header holds, or null for other formats or a JPEG that can't be walked. Never throws. */
export function describeJpegStructure(buf: Buffer): JpegStructure | null {
  try {
    if (detectFormat(buf) !== 'jpeg') return null;
    const { parts, end } = walkJpeg(buf, 0);
    // A file cut off before its EOI has no real end, so its trailer size would be meaningless. The walker records a
    // reached EOI as a bare `FF D9` part; segments carry a marker, and scan data never starts with FF D9.
    const last = parts.at(-1);
    if (!last || last.marker !== undefined || last.raw.length !== 2 || last.raw[0] !== 0xff || last.raw[1] !== EOI) return null;
    const sos = parts.findIndex((p) => p.marker === SOS);
    const header = sos === -1 ? parts : parts.slice(0, sos);
    const startsWith = (p: JpegPart, prefix: string) => p.payload!.toString('latin1', 0, prefix.length) === prefix;
    const total = (match: (p: JpegPart) => boolean) => kib(header.reduce((sum, p) => sum + (match(p) ? p.raw.length : 0), 0));
    return {
      exifKb: total((p) => p.marker === 0xe1 && startsWith(p, 'Exif\0\0')),
      xmpKb: total((p) => p.marker === 0xe1 && (startsWith(p, XMP_HEADER) || startsWith(p, XMP_EXTENSION_HEADER))),
      app2Kb: total((p) => p.marker === 0xe2),
      mpfImages: Math.max(0, (readMpf(header)?.entries.length ?? 0) - 1),
      trailerKb: kib(buf.length - end),
    };
  } catch {
    return null;
  }
}

// ---------- TIFF (EXIF) ----------

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

type IfdEntry = { type: number; valueAt: number; length: number; u16: () => number; u32: () => number };

function readIfd(tiff: Buffer, offset: number, le: boolean): Map<number, IfdEntry> {
  const u16 = (at: number) => (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (le ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const entries = new Map<number, IfdEntry>();
  const count = u16(offset);
  for (let n = 0; n < count; n++) {
    const at = offset + 2 + n * 12;
    const type = u16(at + 2);
    const length = (TYPE_SIZE[type] ?? 1) * u32(at + 4);
    const valueAt = length <= 4 ? at + 8 : u32(at + 8);
    entries.set(u16(at), { type, valueAt, length, u16: () => u16(at + 8), u32: () => u32(at + 8) });
  }
  return entries;
}

function readTiffInfo(tiff: Buffer): { orientation: number; makerNote: Buffer | null } {
  try {
    const le = tiff.toString('latin1', 0, 2) === 'II';
    const ifd0 = readIfd(tiff, le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4), le);
    const orientation = ifd0.get(0x0112)?.u16() ?? 1;
    const exifPointer = ifd0.get(0x8769);
    const makerNote = exifPointer ? readIfd(tiff, exifPointer.u32(), le).get(0x927c) : undefined;
    const note = makerNote ? tiff.subarray(makerNote.valueAt, makerNote.valueAt + makerNote.length) : null;
    return { orientation: orientation >= 1 && orientation <= 8 ? orientation : 1, makerNote: appleHdrMakerNote(note) };
  } catch {
    return { orientation: 1, makerNote: null };
  }
}

// Apple stores HDR headroom (tag 0x21) and gain (tag 0x30) in its maker note; iPhone HDR photos need them to render.
const APPLE_HEADER = 'Apple iOS\0';
const APPLE_HDR_TAGS = new Set([0x0021, 0x0030]);

function appleHdrMakerNote(note: Buffer | null): Buffer | null {
  if (!note || note.toString('latin1', 0, 10) !== APPLE_HEADER || note.toString('latin1', 12, 14) !== 'MM') return null;
  const entries = [...readIfd(note, 14, false)].filter(([tag]) => APPLE_HDR_TAGS.has(tag));
  if (!entries.length) return null;

  const ifdSize = 2 + entries.length * 12 + 4;
  const values: Buffer[] = [];
  let valueOffset = 14 + ifdSize;
  const ifd = Buffer.alloc(ifdSize);
  ifd.writeUInt16BE(entries.length, 0);
  entries.forEach(([tag, e], n) => {
    const at = 2 + n * 12;
    ifd.writeUInt16BE(tag, at);
    ifd.writeUInt16BE(e.type, at + 2);
    ifd.writeUInt32BE(e.length / (TYPE_SIZE[e.type] ?? 1), at + 4);
    const value = note.subarray(e.valueAt, e.valueAt + e.length);
    if (e.length <= 4) value.copy(ifd, at + 8);
    else {
      ifd.writeUInt32BE(valueOffset, at + 8);
      values.push(value);
      valueOffset += e.length;
    }
  });
  return Buffer.concat([note.subarray(0, 14), ifd, ...values]);
}

/** Minimal little-endian TIFF with Orientation and, if given, an Apple HDR maker note. Null when there's nothing to keep. */
function buildTiff({ orientation = 1, makerNote = null as Buffer | null, empty = false }): Buffer | null {
  const ifd0: [tag: number, type: number, count: number][] = [];
  if (orientation !== 1 || (empty && !makerNote)) ifd0.push([0x0112, 3, 1]); // readers reject a TIFF with no tags
  if (makerNote) ifd0.push([0x8769, 4, 1]);
  if (!ifd0.length) return null;

  const ifd0Size = 2 + ifd0.length * 12 + 4;
  const exifAt = 8 + ifd0Size;
  const noteAt = exifAt + 2 + 12 + 4;
  const tiff = Buffer.alloc(makerNote ? noteAt + makerNote.length : exifAt);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(ifd0.length, 8);
  ifd0.forEach(([tag, type, count], n) => {
    const at = 10 + n * 12;
    tiff.writeUInt16LE(tag, at);
    tiff.writeUInt16LE(type, at + 2);
    tiff.writeUInt32LE(count, at + 4);
    if (tag === 0x0112) tiff.writeUInt16LE(orientation, at + 8);
    else tiff.writeUInt32LE(exifAt, at + 8);
  });
  if (makerNote) {
    tiff.writeUInt16LE(1, exifAt);
    tiff.writeUInt16LE(0x927c, exifAt + 2);
    tiff.writeUInt16LE(7, exifAt + 4);
    tiff.writeUInt32LE(makerNote.length, exifAt + 6);
    tiff.writeUInt32LE(noteAt, exifAt + 10);
    makerNote.copy(tiff, noteAt);
  }
  return tiff;
}

// ---------- JPEG ----------

const SOS = 0xda;
const EOI = 0xd9;
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const ISO_GAIN_MAP = 'urn:iso:std:iso:ts:21496:-1\0';

type JpegPart = { raw: Buffer; marker?: number; start?: number; payload?: Buffer };
type MpfEntry = { attr: number; size: number; offset: number; dep1: number; dep2: number };

function walkJpeg(buf: Buffer, start: number): { parts: JpegPart[]; end: number } {
  const parts: JpegPart[] = [{ raw: buf.subarray(start, start + 2) }];
  let i = start + 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error(`expected JPEG marker at byte ${i}`);
    const marker = buf[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === EOI) {
      parts.push({ raw: buf.subarray(i, i + 2) });
      return { parts, end: i + 2 };
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push({ raw: buf.subarray(i, i + 2) });
      i += 2;
      continue;
    }
    const length = buf.readUInt16BE(i + 2);
    parts.push({ marker, start: i, raw: buf.subarray(i, i + 2 + length), payload: buf.subarray(i + 4, i + 2 + length) });
    i += 2 + length;
    if (marker === SOS) {
      const scan = i;
      while (i < buf.length) {
        if (buf[i] === 0xff) {
          const next = buf[i + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            i += 2;
            continue;
          }
          if (next !== 0xff) break;
        }
        i++;
      }
      parts.push({ raw: buf.subarray(scan, i) });
    }
  }
  return { parts, end: buf.length };
}

function appSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

const isMpf = (p: JpegPart) => p.marker === 0xe2 && p.payload!.toString('latin1', 0, 4) === 'MPF\0';

/** Multi-Picture Format index: where the secondary images (gain maps) are, relative to the MPF header. */
function readMpf(parts: JpegPart[]): { base: number; entries: MpfEntry[] } | null {
  const segment = parts.find(isMpf);
  if (!segment) return null;
  try {
    const tiff = segment.payload!.subarray(4);
    const le = tiff.toString('latin1', 0, 2) === 'II';
    const ifd = readIfd(tiff, le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4), le);
    const index = ifd.get(0xb002);
    if (!index || index.length % 16) return null;
    const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
    const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
    const entries: MpfEntry[] = [];
    for (let at = index.valueAt; at < index.valueAt + index.length; at += 16) {
      entries.push({ attr: u32(at), size: u32(at + 4), offset: u32(at + 8), dep1: u16(at + 12), dep2: u16(at + 14) });
    }
    return { base: segment.start! + 8, entries };
  } catch {
    return null;
  }
}

function buildMpf(entries: MpfEntry[]): Buffer {
  const payload = Buffer.alloc(4 + 50 + entries.length * 16);
  payload.write('MPF\0', 0, 'latin1');
  const t = payload.subarray(4);
  t.write('MM\0\x2a', 0, 'latin1');
  t.writeUInt32BE(8, 4);
  t.writeUInt16BE(3, 8);
  const tags: [number, number, number, number][] = [
    [0xb000, 7, 4, Buffer.from('0100', 'latin1').readUInt32BE(0)],
    [0xb001, 4, 1, entries.length],
    [0xb002, 7, entries.length * 16, 50],
  ];
  tags.forEach(([tag, type, count, value], n) => {
    const at = 10 + n * 12;
    t.writeUInt16BE(tag, at);
    t.writeUInt16BE(type, at + 2);
    t.writeUInt32BE(count, at + 4);
    t.writeUInt32BE(value, at + 8);
  });
  t.writeUInt32BE(0, 46);
  entries.forEach((e, n) => {
    const at = 50 + n * 16;
    t.writeUInt32BE(e.attr, at);
    t.writeUInt32BE(e.size, at + 4);
    t.writeUInt32BE(e.offset, at + 8);
    t.writeUInt16BE(e.dep1, at + 12);
    t.writeUInt16BE(e.dep2, at + 14);
  });
  return appSegment(0xe2, payload);
}

const MPF_PLACEHOLDER = Symbol('mpf');
type Chunk = Buffer | typeof MPF_PLACEHOLDER;

/** The JFIF header without its thumbnail. Other APP0 segments (JFXX thumbnail extensions) are dropped. */
function jfifWithoutThumbnail(p: JpegPart): Buffer | null {
  const payload = p.payload!;
  if (payload.length < 12 || payload.toString('latin1', 0, 5) !== 'JFIF\0') return null;
  return appSegment(0xe0, Buffer.concat([payload.subarray(0, 12), Buffer.from([0, 0])]));
}

function keepSegment(p: JpegPart): boolean {
  if (p.marker === 0xee) return true; // Adobe colour transform
  if (p.marker === 0xe2) {
    const id = p.payload!.toString('latin1', 0, 28);
    return id.startsWith('ICC_PROFILE\0') || id === ISO_GAIN_MAP; // colour profile, ISO 21496-1 gain map metadata
  }
  return false; // EXIF, MPF (rebuilt), extended XMP, IPTC/Photoshop, comments, vendor blocks
}

/** Rebuilds one JPEG image's header, keeping image data byte-for-byte. */
function rebuildJpeg(
  parts: JpegPart[],
  { exif = null as Buffer | null, xmp = null as ((xml: string) => string | null) | null, mpf = false } = {},
): Chunk[] {
  const out: Chunk[] = [];
  let exifWritten = !exif;
  for (const p of parts) {
    if (p.marker === undefined) {
      out.push(p.raw);
      continue;
    }
    if (!exifWritten && p.marker !== 0xe0) {
      out.push(exif!);
      exifWritten = true;
    }
    if (p.marker === 0xe1 && p.payload!.toString('latin1', 0, XMP_HEADER.length) === XMP_HEADER) {
      const cleaned = xmp?.(p.payload!.subarray(XMP_HEADER.length).toString('utf8'));
      if (cleaned) out.push(appSegment(0xe1, Buffer.from(XMP_HEADER + cleaned, 'utf8')));
    } else if (isMpf(p)) {
      if (mpf) out.push(MPF_PLACEHOLDER);
    } else if (p.marker === 0xe0) {
      const jfif = jfifWithoutThumbnail(p);
      if (jfif) out.push(jfif);
    } else if (p.marker >= 0xe0 && p.marker <= 0xef) {
      if (keepSegment(p)) out.push(p.raw);
    } else if (p.marker !== 0xfe) out.push(p.raw);
  }
  return out;
}

const chunkLength = (c: Chunk, mpfLength: number) => (c === MPF_PLACEHOLDER ? mpfLength : c.length);

export function stripJpeg(buf: Buffer, orientation = 1): Buffer {
  const primary = walkJpeg(buf, 0);
  const mpf = readMpf(primary.parts);

  const secondaries: { entry: MpfEntry; data: Buffer }[] = [];
  for (const entry of mpf?.entries.slice(1) ?? []) {
    const start = mpf!.base + entry.offset;
    if (!entry.size || start + entry.size > buf.length || buf[start] !== 0xff || buf[start + 1] !== 0xd8) continue;
    const { parts } = walkJpeg(buf.subarray(start, start + entry.size), 0);
    const chunks = rebuildJpeg(parts, { xmp: (xml) => sanitizeXmp(xml) }) as Buffer[];
    secondaries.push({ entry, data: Buffer.concat(chunks) });
  }

  // EXIF goes before MPF, so if Discord deletes it the gain map offsets (relative to the MPF header) stay valid.
  const tiff = buildTiff({ orientation });
  const chunks = rebuildJpeg(primary.parts, {
    exif: tiff ? appSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])) : null,
    xmp: secondaries.length ? (xml) => sanitizeXmp(xml, { itemLengths: secondaries.map((s) => s.data.length) }) : null,
    mpf: secondaries.length > 0,
  });
  if (!secondaries.length) return Buffer.concat(chunks as Buffer[]);

  const first = mpf!.entries[0]!;
  const mpfLength = buildMpf(Array<MpfEntry>(secondaries.length + 1).fill(first)).length;
  const mpfAt = chunks.slice(0, chunks.indexOf(MPF_PLACEHOLDER)).reduce((sum, c) => sum + chunkLength(c, mpfLength), 0);
  const primaryLength = chunks.reduce((sum, c) => sum + chunkLength(c, mpfLength), 0);
  const base = mpfAt + 8;

  let next = primaryLength;
  const entries: MpfEntry[] = [{ ...first, size: primaryLength, offset: 0 }];
  for (const s of secondaries) {
    entries.push({ ...s.entry, size: s.data.length, offset: next - base });
    next += s.data.length;
  }
  const mpfSegment = buildMpf(entries);
  return Buffer.concat([...chunks.map((c) => (c === MPF_PLACEHOLDER ? mpfSegment : c)), ...secondaries.map((s) => s.data)]);
}

// ---------- PNG ----------

// Image data and how to render it. Everything else (text, eXIf, tIME, C2PA caBX, vendor chunks) is dropped.
export const PNG_KEEP = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCv', 'cLLi', 'bKGD', 'pHYs',
  'acTL', 'fcTL', 'fdAT',
]);

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

export function stripPng(buf: Buffer, orientation = 1): Buffer {
  const out: Buffer[] = [PNG_SIGNATURE];
  let exifWritten = orientation === 1;
  let i = 8;
  while (i < buf.length) {
    const length = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    const chunk = buf.subarray(i, i + 12 + length);
    i += 12 + length;
    if (!PNG_KEEP.has(type)) continue;
    if (!exifWritten && type === 'IDAT') {
      out.push(pngChunk('eXIf', buildTiff({ orientation })!));
      exifWritten = true;
    }
    out.push(chunk);
    if (type === 'IEND') break;
  }
  return Buffer.concat(out);
}

// ---------- WebP ----------

const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;
const VP8X_ANIMATION = 0x02;

const isAnimatedWebp = (buf: Buffer) => buf.toString('latin1', 12, 16) === 'VP8X' && (buf[20]! & VP8X_ANIMATION) !== 0;

function riffChunk(fourcc: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

// Image data and how to render it. EXIF, XMP, C2PA and vendor chunks are dropped.
export const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

export function stripWebp(buf: Buffer, orientation = 1): Buffer {
  const chunks: { fourcc: string; data: Buffer }[] = [];
  let i = 12;
  while (i < buf.length) {
    const fourcc = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    chunks.push({ fourcc, data: Buffer.from(buf.subarray(i + 8, i + 8 + size)) });
    i += 8 + size + (size % 2);
  }
  const vp8x = chunks.find((c) => c.fourcc === 'VP8X');
  const keepExif = orientation !== 1 && Boolean(vp8x);
  const kept = chunks.filter((c) => WEBP_KEEP.has(c.fourcc));
  if (vp8x) vp8x.data[0] = (vp8x.data[0]! & ~(VP8X_EXIF | VP8X_XMP)) | (keepExif ? VP8X_EXIF : 0);
  if (keepExif) kept.push({ fourcc: 'EXIF', data: buildTiff({ orientation })! });
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...kept.map((c) => riffChunk(c.fourcc, c.data))]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

// ---------- GIF ----------

// Application extensions that control playback; every other one (XMP, vendor data) and all comments are dropped.
const GIF_KEEP_APPS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);

function gifSubBlocksEnd(buf: Buffer, at: number): number {
  while (buf[at] !== 0) {
    if (at >= buf.length) throw new Error('truncated GIF');
    at += buf[at]! + 1;
  }
  return at + 1;
}

export function stripGif(buf: Buffer): Buffer {
  const packed = buf[10]!;
  let i = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);
  const out: Buffer[] = [buf.subarray(0, i)];
  while (i < buf.length) {
    const introducer = buf[i]!;
    if (introducer === 0x3b) {
      out.push(buf.subarray(i, i + 1));
      break;
    }
    if (introducer === 0x2c) {
      const flags = buf[i + 9]!;
      const tableEnd = i + 10 + (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
      const end = gifSubBlocksEnd(buf, tableEnd + 1); // +1 skips the LZW minimum code size
      out.push(buf.subarray(i, end));
      i = end;
      continue;
    }
    if (introducer !== 0x21) throw new Error(`unexpected GIF block 0x${introducer.toString(16)} at ${i}`);
    const label = buf[i + 1]!;
    const end = gifSubBlocksEnd(buf, i + 2);
    const keep = label === 0xff ? GIF_KEEP_APPS.has(buf.toString('latin1', i + 3, i + 14)) : label !== 0xfe;
    if (keep) out.push(buf.subarray(i, end));
    i = end;
  }
  return Buffer.concat(out);
}
