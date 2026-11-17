// HEIF/HEIC/AVIF: metadata lives in separate items (Exif, XMP) referenced by offset from the `iloc` box.
// Rewriting those items in place, at their original length, leaves every offset and all image data untouched.
import { EMPTY_XMP, padXmp, sanitizeXmp } from './xmp.js';

const IMAGE_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'mif2', 'msf1', 'avif', 'avis']);

type Box = { type: string; start: number; body: number; end: number };
type Extent = { start: number; length: number };
export type HeifItem = {
  id: number;
  type: string;
  /** `item_name` from the `infe` box: free text that some writers fill with the original filename. */
  name: string;
  nameRange: Extent;
  /** `item_uri_type` of a `uri ` item, which sits in the header rather than the item data. */
  uriType?: string;
  uriTypeRange?: Extent;
  contentType?: string;
  contentEncoding?: string;
  extents: Extent[];
};

export function isHeifImage(buf: Buffer): boolean {
  if (buf.length < 16 || buf.toString('latin1', 4, 8) !== 'ftyp') return false;
  // The declared box size is untrusted; never scan past the bytes we actually have.
  const end = Math.min(buf.readUInt32BE(0), buf.length);
  const brands = [buf.toString('latin1', 8, 12)];
  for (let i = 16; i + 4 <= end; i += 4) brands.push(buf.toString('latin1', i, i + 4));
  return brands.some((b) => IMAGE_BRANDS.has(b));
}

function* boxes(buf: Buffer, start: number, end: number): Generator<Box> {
  let i = start;
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(i + 8));
      header = 16;
    } else if (size === 0) size = end - i;
    if (size < header || i + size > end) throw new Error(`bad HEIF box ${type} at ${i}`);
    yield { type, start: i, body: i + header, end: i + size };
    i += size;
  }
}

function readUInt(buf: Buffer, at: number, bytes: number): number {
  if (bytes === 0) return 0;
  if (bytes === 2) return buf.readUInt16BE(at);
  if (bytes === 4) return buf.readUInt32BE(at);
  if (bytes === 8) return Number(buf.readBigUInt64BE(at));
  throw new Error(`unsupported field size ${bytes}`);
}

function cString(buf: Buffer, at: number, end: number) {
  const stop = buf.indexOf(0, at);
  const to = stop === -1 || stop > end ? end : stop;
  return { value: buf.toString('utf8', at, to), next: Math.min(to + 1, end) };
}

function parseIinf(buf: Buffer, box: Box) {
  const items = new Map<number, Omit<HeifItem, 'extents'>>();
  const version = buf[box.body]!;
  const first = box.body + 4 + (version === 0 ? 2 : 4);
  for (const infe of boxes(buf, first, box.end)) {
    if (infe.type !== 'infe') continue;
    const v = buf[infe.body]!;
    if (v < 2) continue;
    let at = infe.body + 4;
    const id = v === 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
    at += (v === 2 ? 2 : 4) + 2;
    const type = buf.toString('latin1', at, at + 4);
    at += 4;
    const name = cString(buf, at, infe.end);
    const nameLength = Buffer.byteLength(name.value);
    const item: Omit<HeifItem, 'extents'> = { id, type, name: name.value, nameRange: { start: at, length: nameLength } };
    if (type === 'uri ') {
      const uriType = cString(buf, name.next, infe.end);
      item.uriType = uriType.value;
      item.uriTypeRange = { start: name.next, length: Buffer.byteLength(uriType.value) };
    }
    if (type === 'mime') {
      const contentType = cString(buf, name.next, infe.end);
      item.contentType = contentType.value;
      item.contentEncoding = contentType.next < infe.end ? cString(buf, contentType.next, infe.end).value : '';
    }
    items.set(id, item);
  }
  return items;
}

function parseIloc(buf: Buffer, box: Box, idat: Box | undefined) {
  const locations = new Map<number, Extent[]>();
  const version = buf[box.body]!;
  let at = box.body + 4;
  const offsetSize = buf[at]! >> 4;
  const lengthSize = buf[at]! & 0xf;
  const baseOffsetSize = buf[at + 1]! >> 4;
  const indexSize = version === 1 || version === 2 ? buf[at + 1]! & 0xf : 0;
  at += 2;
  const count = version < 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
  at += version < 2 ? 2 : 4;
  for (let n = 0; n < count; n++) {
    const id = version < 2 ? buf.readUInt16BE(at) : buf.readUInt32BE(at);
    at += version < 2 ? 2 : 4;
    let construction = 0;
    if (version === 1 || version === 2) {
      construction = buf.readUInt16BE(at) & 0xf;
      at += 2;
    }
    at += 2; // data_reference_index
    const baseOffset = readUInt(buf, at, baseOffsetSize);
    at += baseOffsetSize;
    const extentCount = buf.readUInt16BE(at);
    at += 2;
    const extents: Extent[] = [];
    for (let e = 0; e < extentCount; e++) {
      at += indexSize;
      const offset = readUInt(buf, at, offsetSize);
      at += offsetSize;
      const length = readUInt(buf, at, lengthSize);
      at += lengthSize;
      if (construction === 0) extents.push({ start: baseOffset + offset, length });
      else if (construction === 1 && idat) extents.push({ start: idat.body + baseOffset + offset, length });
    }
    locations.set(id, extents);
  }
  return locations;
}

function metaChildren(buf: Buffer): Box[] {
  const meta = [...boxes(buf, 0, buf.length)].find((b) => b.type === 'meta');
  if (!meta) throw new Error('HEIF file has no meta box');
  return [...boxes(buf, meta.body + 4, meta.end)];
}

/** Lists items with their absolute byte ranges. */
export function readHeifItems(buf: Buffer): HeifItem[] {
  const children = metaChildren(buf);
  const iinf = children.find((b) => b.type === 'iinf');
  const iloc = children.find((b) => b.type === 'iloc');
  const idat = children.find((b) => b.type === 'idat');
  if (!iinf || !iloc) return [];
  const locations = parseIloc(buf, iloc, idat);
  return [...parseIinf(buf, iinf).values()].map((item) => ({ ...item, extents: locations.get(item.id) ?? [] }));
}

export const heifItemBytes = (buf: Buffer, item: HeifItem) =>
  Buffer.concat(item.extents.map((e) => buf.subarray(e.start, e.start + e.length)));

function writeItem(out: Buffer, item: HeifItem, data: Buffer) {
  let from = 0;
  for (const e of item.extents) {
    data.copy(out, e.start, from, from + e.length);
    from += e.length;
  }
}

const METADATA_ITEMS = new Set(['Exif', 'mime', 'uri ']);

// Boxes needed to find and render the images. Others (C2PA `uuid`, `free`, `xml `, vendor boxes) can hold anything.
const TOP_KEEP = new Set(['ftyp', 'meta', 'mdat', 'moov']);
const META_KEEP = new Set(['hdlr', 'pitm', 'iloc', 'iinf', 'iref', 'iprp', 'idat', 'dinf', 'grpl']);

const SEQUENCE_CONTAINERS = new Set(['trak', 'mdia', 'minf', 'edts']);
const TIMED_HEADERS = new Set(['mvhd', 'tkhd', 'mdhd']);
export type HeifRange = { label: string; start: number; end: number; zero?: boolean };

/**
 * Byte ranges that can hold free-form data but aren't items: boxes outside the allowlists, any `meta` after the first,
 * the `hdlr` name, `udes` user descriptions (name, description, tags), data reference URLs, and in image sequences
 * user data (which can hold a location), nested meta and creation times. Stripping blanks them in place (`zero`
 * ranges with zeros) and verification checks they're blank.
 */
export function heifFreeformRanges(buf: Buffer): HeifRange[] {
  const ranges: HeifRange[] = [];
  const drop = (b: Box, start = b.body) => ranges.push({ label: `HEIF ${b.type.trim()} box`, start, end: b.end });
  // The handler's free-text name (often the writing software) follows version, pre_defined, type and reserved.
  const handlerName = (hdlr: Box) => {
    if (hdlr.body + 24 < hdlr.end) drop(hdlr, hdlr.body + 24);
  };
  // `url `/`urn ` entries name where external data lives; self-contained ones hold nothing after their flags.
  const dataReferences = (dinf: Box) => {
    for (const dref of boxes(buf, dinf.body, dinf.end)) {
      if (dref.type !== 'dref') continue;
      for (const entry of boxes(buf, dref.body + 8, dref.end)) drop(entry, entry.body + 4);
    }
  };
  // Image sequences: user data and nested meta can hold anything, and movie, track and media headers carry the
  // creation and modification times (version 1: two 64-bit fields, else two 32-bit) after version and flags.
  const sequence = (parent: Box) => {
    for (const b of boxes(buf, parent.body, parent.end)) {
      if (b.type === 'udta' || b.type === 'meta') drop(b);
      else if (b.type === 'hdlr') handlerName(b);
      else if (SEQUENCE_CONTAINERS.has(b.type)) sequence(b);
      else if (b.type === 'dinf') dataReferences(b);
      else if (TIMED_HEADERS.has(b.type)) {
        const timesEnd = b.body + 4 + (buf[b.body] === 1 ? 16 : 8);
        ranges.push({ label: `HEIF ${b.type} times`, start: b.body + 4, end: timesEnd, zero: true });
      }
    }
  };
  let metaSeen = false;
  for (const top of boxes(buf, 0, buf.length)) {
    // Items are read from the first `meta` only, so any other one is metadata nothing would strip or check.
    if (!TOP_KEEP.has(top.type) || (top.type === 'meta' && metaSeen)) drop(top);
    else if (top.type === 'moov') sequence(top);
    else if (top.type === 'meta') {
      metaSeen = true;
      for (const child of boxes(buf, top.body + 4, top.end)) {
        if (!META_KEEP.has(child.type)) drop(child);
        else if (child.type === 'hdlr') handlerName(child);
        else if (child.type === 'dinf') dataReferences(child);
        else if (child.type === 'iprp') {
          for (const ipco of boxes(buf, child.body, child.end)) {
            if (ipco.type !== 'ipco') continue;
            for (const property of boxes(buf, ipco.body, ipco.end)) if (property.type === 'udes') drop(property, property.body + 4);
          }
        }
      }
    }
  }
  return ranges;
}

/** Spaces over every non-NUL byte: text stays NUL-terminated where it was, and nothing is left to read. */
export const blankRange = (out: Buffer, start: number, end: number) => {
  for (let i = start; i < end; i++) if (out[i] !== 0) out[i] = 0x20;
};
export const isBlank = (buf: Buffer, start: number, end: number) => {
  for (let i = start; i < end; i++) if (buf[i] !== 0 && buf[i] !== 0x20) return false;
  return true;
};
// Coded and derived image item types from HEIF (ISO 23008-12) and the codec specs it hosts.
const IMAGE_ITEMS = new Set(['hvc1', 'av01', 'avc1', 'vvc1', 'jpeg', 'j2k1', 'unci', 'grid', 'iden', 'iovl', 'tmap']);

/**
 * Structural check for HEIF files the image library can't decode (HEIC without an HEVC decoder): the primary item
 * must be a declared image item, and at least one image item must have data inside the file. Throws if the structure
 * is unreadable.
 */
export function heifHasImageData(buf: Buffer): boolean {
  const pitm = metaChildren(buf).find((b) => b.type === 'pitm');
  if (!pitm || pitm.end - pitm.body < 6) return false;
  const primaryId = buf[pitm.body] === 0 ? buf.readUInt16BE(pitm.body + 4) : buf.readUInt32BE(pitm.body + 4);
  const items = readHeifItems(buf);
  if (!items.some((item) => item.id === primaryId && IMAGE_ITEMS.has(item.type))) return false;
  return items.some(
    (item) =>
      IMAGE_ITEMS.has(item.type) &&
      item.extents.length > 0 &&
      item.extents.every((e) => e.length > 0 && e.start + e.length <= buf.length),
  );
}

export const isXmpItem = (item: HeifItem) => item.type === 'mime' && item.contentType === 'application/rdf+xml';
/** MIME and URI items other than XMP: IPTC, comments and the like, which we can't inspect, so they're blanked. */
export const isOtherMetadataItem = (item: HeifItem) => (item.type === 'mime' || item.type === 'uri ') && !isXmpItem(item);

/** TIFF block from the first Exif item, for reading date taken / GPS / orientation. */
export function heifExifTiff(buf: Buffer): Buffer | null {
  const exif = readHeifItems(buf).find((item) => item.type === 'Exif');
  if (!exif) return null;
  const data = heifItemBytes(buf, exif);
  return data.subarray(4 + data.readUInt32BE(0));
}

export function heifHasGainMap(buf: Buffer): string | null {
  if (readHeifItems(buf).some((item) => item.type === 'tmap')) return 'ISO 21496-1 gain map';
  if (buf.includes(Buffer.from('urn:com:apple:photo:2020:aux:hdrgainmap'))) return 'Apple HDR gain map';
  return null;
}

/**
 * Replaces Exif items with `tiff`, XMP items with HDR-only XMP, other metadata items with zeros, and item names,
 * URI types and free-form boxes with spaces, keeping every byte offset.
 */
export function stripHeif(buf: Buffer, tiff: Buffer): Buffer {
  const out = Buffer.from(buf);
  for (const item of readHeifItems(buf)) {
    // Spaces, not NULs: the name is NUL-terminated and a MIME item's content type follows it.
    for (const range of [item.nameRange, item.uriTypeRange]) if (range) out.fill(0x20, range.start, range.start + range.length);
    const length = item.extents.reduce((sum, e) => sum + e.length, 0);
    if (!length) continue;
    if (item.type === 'Exif') {
      if (4 + tiff.length > length) throw new Error('replacement EXIF larger than original');
      const data = Buffer.alloc(length);
      tiff.copy(data, 4);
      writeItem(out, item, data);
    } else if (isXmpItem(item)) {
      const cleaned = item.contentEncoding ? null : sanitizeXmp(heifItemBytes(buf, item).toString('utf8'));
      const data = padXmp(cleaned ?? EMPTY_XMP, length) ?? padXmp(EMPTY_XMP, length) ?? Buffer.alloc(length, 0x20);
      writeItem(out, item, data);
    } else if (isOtherMetadataItem(item)) {
      writeItem(out, item, Buffer.alloc(length));
    }
  }
  for (const { start, end, zero } of heifFreeformRanges(buf)) {
    if (zero) out.fill(0, start, end);
    else blankRange(out, start, end);
  }
  return out;
}
