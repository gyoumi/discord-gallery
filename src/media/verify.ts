import exifr from 'exifr';
import { XMLParser } from 'fast-xml-parser';
import sharp from 'sharp';
import { heifHasImageData, heifItemBytes, isOtherMetadataItem, readHeifItems, type HeifItem } from './heif.js';
import { detectFormat } from './strip.js';
import { KEEP_NS } from './xmp.js';

const META_NS = 'adobe:ns:meta/';
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
// Namespaces every XMP packet declares, even an empty one.
const XMP_FRAME_NS = new Set([META_NS, RDF_NS]);
const NS_DECLARATION = /xmlns(?::[\w.-]+)?\s*=\s*(["'])(.*?)\1/g;
// The wrapper carries attributes like x:xmptk; the RDF block holds the properties and can appear without a wrapper.
const XMP_PACKET = /<([\w.-]+):xmpmeta\b(?:[^>]*?\/>|[\s\S]*?<\/\1:xmpmeta>)|<([\w.-]+):RDF\b[\s\S]*?<\/\2:RDF>/g;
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

async function exifProblems(tiff: Buffer, allowed: ReadonlySet<string>): Promise<string[]> {
  const tags = await exifr.parse(tiff, EXIFR_OPTIONS).catch(() => null);
  if (tags === null) return ['EXIF that could not be read'];
  return Object.keys(tags ?? {})
    .filter((tag) => !allowed.has(tag))
    .map((tag) => `EXIF ${tag}`);
}

// Item names and metadata items other than Exif and XMP can carry text such as the original filename or IPTC.
function heifItemProblems(buf: Buffer, items: HeifItem[]): string[] {
  const problems: string[] = [];
  if (items.some((item) => item.name.trim())) problems.push('HEIF item names');
  for (const item of items) {
    if (isOtherMetadataItem(item) && heifItemBytes(buf, item).some((b) => b !== 0)) {
      problems.push(`HEIF ${item.contentType ?? item.type} item`);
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
  for (const tiff of exifBlocks) problems.push(...(await exifProblems(tiff, allowedTags)));

  // Scanning the raw bytes finds XMP packets anywhere, including gain map images and trailing data that libvips
  // skips. Any packet without the usual wrapper still declares its namespaces, which the second scan checks.
  const raw = buf.toString('latin1');
  let rdfInspected = 0;
  for (const [packet] of raw.matchAll(XMP_PACKET)) {
    problems.push(...xmpPacketProblems(packet));
    rdfInspected += packet.split(RDF_NS).length - 1;
  }
  // Every RDF namespace mention must sit in a packet that was inspected; anything else is XMP we couldn't check.
  if (raw.split(RDF_NS).length - 1 > rdfInspected) problems.push('XMP that could not be read');
  for (const [, , uri] of raw.matchAll(NS_DECLARATION)) {
    if (!XMP_FRAME_NS.has(uri!) && !KEEP_NS.has(uri!)) problems.push(`XMP namespace ${uri}`);
  }
  if (format === 'jpeg') {
    if (buf.includes('Photoshop 3.0')) problems.push('IPTC');
    if (jpegHasComment(buf)) problems.push('a JPEG comment');
  }
  return [...new Set(problems)];
}
