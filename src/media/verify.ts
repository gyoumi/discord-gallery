import exifr from 'exifr';
import { XMLParser } from 'fast-xml-parser';
import sharp from './sharp.js';
import {
  heifFreeformRanges, heifHasImageData, heifItemBytes, isBlank, isOtherMetadataItem, readHeifItems, type HeifItem,
} from './heif.js';
import { detectFormat, PNG_KEEP, WEBP_KEEP } from './strip.js';
import { KEEP_NS } from './xmp.js';

const META_NS = 'adobe:ns:meta/';
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
// Namespaces every XMP packet declares, even an empty one.
const XMP_FRAME_NS = new Set([META_NS, RDF_NS]);
const NS_DECLARATION = /xmlns(?::[\w.-]+)?\s*=\s*(["'])(.*?)\1/g;
// The wrapper carries attributes like x:xmptk; the RDF block holds the properties and can appear without a wrapper.
const XMP_OPENING = /<([\w.-]+):(xmpmeta|RDF)(?![\w.-])/g;

/**
 * XMP packets in the raw bytes, in one forward pass. A packet whose closing tag is missing makes the result null:
 * it can't be inspected, and searching on from every later opening would take quadratic time.
 */
function xmpPackets(raw: string): string[] | null {
  const packets: string[] = [];
  XMP_OPENING.lastIndex = 0;
  for (let m; (m = XMP_OPENING.exec(raw)); ) {
    const [, prefix, kind] = m;
    let end = -1;
    if (kind === 'xmpmeta') {
      const tagEnd = raw.indexOf('>', m.index);
      if (tagEnd !== -1 && raw[tagEnd - 1] === '/') end = tagEnd + 1;
    }
    if (end === -1) {
      const close = `</${prefix}:${kind}>`;
      const at = raw.indexOf(close, m.index);
      if (at === -1) return null;
      end = at + close.length;
    }
    packets.push(raw.slice(m.index, end));
    XMP_OPENING.lastIndex = end;
  }
  return packets;
}
// The only non-HDR names an XMP packet needs: its wrapper and RDF structure.
const STRUCTURE = new Set([`${META_NS}xmpmeta`, ...['RDF', 'Description', 'Seq', 'Bag', 'Alt', 'li'].map((n) => RDF_NS + n)]);

const xmpParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

/** Every element and attribute must be an HDR property or RDF structure; `rdf:about` must be empty. */
function xmpPacketProblems(packet: string): string[] {
  let tree: XmlNode[];
  try {
    tree = xmpParser.parse(packet) as XmlNode[];
  } catch {
    return ['XMP that could not be read'];
  }
  const problems: string[] = [];
  const visit = (nodes: XmlNode[], scope: Record<string, string>) => {
    for (const node of nodes) {
      const tag = Object.keys(node).find((k) => k !== ':@')!;
      if (tag === '#text') continue;
      const attrs = node[':@'] ?? {};
      const local = { ...scope };
      for (const [k, v] of Object.entries(attrs)) if (k.startsWith('xmlns:')) local[k.slice(6)] = v;
      const expand = (qname: string) => {
        const [prefix, name] = qname.includes(':') ? qname.split(':') : ['', qname];
        return { ns: local[prefix!] ?? '', name: name! };
      };
      const el = expand(tag);
      if (!KEEP_NS.has(el.ns) && !STRUCTURE.has(el.ns + el.name)) problems.push(`XMP ${tag}`);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'xmlns' || k.startsWith('xmlns:')) continue;
        const attr = expand(k);
        const structural = attr.ns === RDF_NS && (attr.name === 'parseType' || (attr.name === 'about' && v === ''));
        if (!structural && !KEEP_NS.has(attr.ns)) problems.push(`XMP ${k}`);
      }
      visit(node[tag] as XmlNode[], local);
    }
  };
  visit(tree, {});
  return problems;
}

const EXIFR_OPTIONS = {
  tiff: true, exif: true, gps: true, interop: true, ifd1: true, makerNote: true, userComment: true,
  xmp: false, iptc: false, icc: false, jfif: false, ihdr: false, translateKeys: true, mergeOutput: true,
};

const tiffOf = (exif: Buffer) => (exif.toString('latin1', 0, 6) === 'Exif\0\0' ? exif.subarray(6) : exif);

// The one opaque blob HEIF keeps: Apple's maker note, which may hold only HDR headroom (0x21) and gain (0x30).
const APPLE_HDR_TAGS = new Set([0x0021, 0x0030]);
const TIFF_TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/** Reads the maker note independently of the stripper and checks it holds the HDR tags and nothing else. */
function makerNoteProblems(tiff: Buffer): string[] {
  try {
    const le = tiff.toString('latin1', 0, 2) === 'II';
    const u16 = (b: Buffer, at: number, l = le) => (l ? b.readUInt16LE(at) : b.readUInt16BE(at));
    const u32 = (b: Buffer, at: number, l = le) => (l ? b.readUInt32LE(at) : b.readUInt32BE(at));
    const entry = (b: Buffer, ifd: number, tag: number, l = le) => {
      for (let n = 0; n < u16(b, ifd, l); n++) if (u16(b, ifd + 2 + n * 12, l) === tag) return ifd + 2 + n * 12;
      return -1;
    };
    const ifd0 = u32(tiff, 4);
    const exifAt = entry(tiff, ifd0, 0x8769);
    const noteAt = exifAt === -1 ? -1 : entry(tiff, u32(tiff, exifAt + 8), 0x927c);
    if (noteAt === -1) return [];
    const note = tiff.subarray(u32(tiff, noteAt + 8), u32(tiff, noteAt + 8) + u32(tiff, noteAt + 4));
    if (note.toString('latin1', 0, 10) !== 'Apple iOS\0' || note.toString('latin1', 12, 14) !== 'MM') return ['EXIF MakerNote'];
    const count = u16(note, 14, false);
    let size = 14 + 2 + count * 12 + 4;
    for (let n = 0; n < count; n++) {
      const at = 16 + n * 12;
      if (!APPLE_HDR_TAGS.has(u16(note, at, false))) return ['EXIF MakerNote'];
      const length = (TIFF_TYPE_SIZE[u16(note, at + 2, false)] ?? 1) * u32(note, at + 4, false);
      if (length > 4) size += length;
    }
    return size === note.length ? [] : ['EXIF MakerNote'];
  } catch {
    return ['EXIF that could not be read'];
  }
}

async function exifProblems(tiff: Buffer, allowed: ReadonlySet<string>): Promise<string[]> {
  const tags = await exifr.parse(tiff, EXIFR_OPTIONS).catch(() => null);
  if (tags === null) return ['EXIF that could not be read'];
  return Object.keys(tags ?? {})
    .filter((tag) => !allowed.has(tag))
    .map((tag) => `EXIF ${tag}`);
}

// Stripped Exif items start with zeros, never `Exif\0\0`, so an EXIF header anywhere in a HEIF file is EXIF the item
// parser didn't see (an unreferenced region, a second meta box). Found from the raw bytes, independently of the parser.
const EXIF_HEADERS = [Buffer.from('Exif\0\0MM\0\x2a', 'latin1'), Buffer.from('Exif\0\0II\x2a\0', 'latin1')];
// A TIFF header with IFD0 straight after it, as cameras write EXIF. Eight fixed bytes don't turn up by chance in
// image data, so one outside an Exif item is EXIF nested somewhere the item parser doesn't look (a property, idat).
const TIFF_HEADERS = [Buffer.from('MM\0\x2a\0\0\0\x08', 'latin1'), Buffer.from('II\x2a\0\x08\0\0\0', 'latin1')];

function tiffOutsideExifItems(buf: Buffer, items: HeifItem[]): boolean {
  const exifExtents = items.filter((item) => item.type === 'Exif').flatMap((item) => item.extents);
  for (const header of TIFF_HEADERS) {
    for (let at = buf.indexOf(header); at !== -1; at = buf.indexOf(header, at + 1)) {
      if (!exifExtents.some((e) => at >= e.start && at + header.length <= e.start + e.length)) return true;
    }
  }
  return false;
}

// Item names and metadata items other than Exif and XMP can carry text such as the original filename or IPTC.
function heifItemProblems(buf: Buffer, items: HeifItem[]): string[] {
  const problems: string[] = [];
  if (items.some((item) => item.name.trim())) problems.push('HEIF item names');
  if (items.some((item) => item.uriType?.trim())) problems.push('HEIF item URIs');
  for (const item of items) {
    if (isOtherMetadataItem(item) && heifItemBytes(buf, item).some((b) => b !== 0)) {
      problems.push(`HEIF ${item.contentType ?? item.type.trim()} item`);
    }
  }
  for (const { label, start, end, zero } of heifFreeformRanges(buf)) {
    if (zero ? buf.subarray(start, end).some((b) => b !== 0) : !isBlank(buf, start, end)) problems.push(label);
  }
  if (EXIF_HEADERS.some((h) => buf.includes(h)) || tiffOutsideExifItems(buf, items)) problems.push('unstripped EXIF');
  return problems;
}

/** PNG and WebP chunks outside what's needed to render: C2PA manifests, text, vendor data. */
function chunkProblems(buf: Buffer, format: 'png' | 'webp'): string[] {
  const problems: string[] = [];
  if (format === 'png') {
    for (let i = 8; i + 8 <= buf.length; ) {
      const type = buf.toString('latin1', i + 4, i + 8);
      if (!PNG_KEEP.has(type) && type !== 'eXIf') problems.push(`PNG ${type} chunk`);
      if (type === 'IEND') break;
      i += 12 + buf.readUInt32BE(i);
    }
  } else {
    for (let i = 12; i + 8 <= buf.length; ) {
      const fourcc = buf.toString('latin1', i, i + 4);
      if (!WEBP_KEEP.has(fourcc) && fourcc !== 'EXIF') problems.push(`WebP ${fourcc.trim()} chunk`);
      const size = buf.readUInt32LE(i + 4);
      i += 8 + size + (size % 2);
    }
  }
  return problems;
}

// libvips reports only the primary image's EXIF, and HEIF files can hold several Exif items.
function heifExifBlocks(buf: Buffer, items: HeifItem[]): Buffer[] {
  return items
    .filter((item) => item.type === 'Exif')
    .map((item) => {
      const data = heifItemBytes(buf, item);
      return data.subarray(4 + data.readUInt32BE(0));
    });
}

/** Comments and APP0 thumbnails (JFIF thumbnail pixels, JFXX extensions) in the header segments. */
function jpegSegmentProblems(buf: Buffer): string[] {
  const problems: string[] = [];
  for (let i = 2; i + 4 <= buf.length && buf[i] === 0xff; ) {
    const marker = buf[i + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const length = buf.readUInt16BE(i + 2);
    if (marker === 0xfe) problems.push('a JPEG comment');
    if (marker === 0xe0) {
      const payload = buf.subarray(i + 4, i + 2 + length);
      const jfif = payload.toString('latin1', 0, 5) === 'JFIF\0';
      if (!jfif || payload.length > 14 || (payload.length >= 14 && (payload[12] || payload[13]))) problems.push('a JPEG thumbnail');
    }
    i += 2 + length;
  }
  return problems;
}

/**
 * Re-reads a stripped file with libvips and exifr, independently of the stripper, and lists any identifying metadata
 * left in it. An empty list means the file is safe to post.
 */
export async function leftoverMetadata(buf: Buffer): Promise<string[]> {
  const format = detectFormat(buf);
  const problems: string[] = [];
  // HEIF keeps Apple's HDR maker note (exifr calls it makerNote); `makerNoteProblems` checks it holds only HDR tags.
  const allowedTags = new Set(format === 'heif' ? ['Orientation', 'makerNote'] : ['Orientation']);

  const meta = await sharp(buf).metadata().catch(() => null);
  if (!meta && format !== 'heif') return ['a file the image library could not read'];
  // Without a decoder for HEIC, at least make sure the container holds an image.
  if (!meta && format === 'heif') {
    let hasImage = false;
    try {
      hasImage = heifHasImageData(buf);
    } catch {}
    if (!hasImage) return ['a HEIF file with no image in it'];
  }
  if (meta?.iptc) problems.push('IPTC');
  if (meta?.comments?.length) problems.push('text comments');

  let exifBlocks: Buffer[];
  try {
    if (format === 'heif') {
      const items = readHeifItems(buf);
      problems.push(...heifItemProblems(buf, items));
      exifBlocks = heifExifBlocks(buf, items);
    } else exifBlocks = meta?.exif ? [tiffOf(meta.exif)] : [];
  } catch {
    return ['a HEIF structure that could not be read'];
  }
  for (const tiff of exifBlocks) {
    problems.push(...(await exifProblems(tiff, allowedTags)));
    if (format === 'heif') problems.push(...makerNoteProblems(tiff));
  }

  // Scanning the raw bytes finds XMP packets anywhere, including gain map images and trailing data that libvips
  // skips. Any packet without the usual wrapper still declares its namespaces, which the second scan checks.
  const raw = buf.toString('latin1');
  let rdfInspected = 0;
  const packets = xmpPackets(raw);
  if (!packets) problems.push('XMP that could not be read');
  for (const packet of packets ?? []) {
    problems.push(...xmpPacketProblems(packet));
    rdfInspected += packet.split(RDF_NS).length - 1;
  }
  // Every RDF namespace mention must sit in a packet that was inspected; anything else is XMP we couldn't check.
  if (raw.split(RDF_NS).length - 1 > rdfInspected) problems.push('XMP that could not be read');
  for (const [, , uri] of raw.matchAll(NS_DECLARATION)) {
    if (!XMP_FRAME_NS.has(uri!) && !KEEP_NS.has(uri!)) problems.push(`XMP namespace ${uri}`);
  }
  if (format === 'png' || format === 'webp') problems.push(...chunkProblems(buf, format));
  if (format === 'jpeg') {
    if (buf.includes('Photoshop 3.0')) problems.push('IPTC');
    problems.push(...jpegSegmentProblems(buf));
  }
  return [...new Set(problems)];
}
