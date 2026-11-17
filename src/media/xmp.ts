import { XMLBuilder, XMLParser } from 'fast-xml-parser';

// Namespaces needed to render HDR gain maps. Everything else in XMP is dropped.
export const KEEP_NS = new Set([
  'http://ns.adobe.com/hdr-gain-map/1.0/', // hdrgm (Ultra HDR / Adobe gain map parameters)
  'http://ns.google.com/photos/1.0/container/', // Container:Directory (where the gain map lives)
  'http://ns.google.com/photos/1.0/container/item/',
  'http://ns.apple.com/HDRGainMap/1.0/', // Apple gain map version and headroom
  'http://ns.apple.com/pixeldatainfo/1.0/', // Apple auxiliary image type
]);
const CONTAINER_NS = 'http://ns.google.com/photos/1.0/container/';
const ITEM_NS = 'http://ns.google.com/photos/1.0/container/item/';
const KEEP_ITEMS = new Set(['Primary', 'GainMap']);

const OPTIONS = {
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  trimValues: true,
};
const parser = new XMLParser(OPTIONS);
const builder = new XMLBuilder({ ...OPTIONS, suppressEmptyNode: true, format: false });

const PACKET_HEAD = '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>';
const PACKET_TAIL = '<?xpacket end="w"?>';
export const EMPTY_XMP = `${PACKET_HEAD}<x:xmpmeta xmlns:x="adobe:ns:meta/"/>${PACKET_TAIL}`;

/** fast-xml-parser's preserveOrder shape: `{ [tag]: children, ':@'?: attributes }` or `{ '#text': string }`. */
type XmlNode = { [tag: string]: XmlNode[] | Record<string, string> | string | undefined; ':@'?: Record<string, string> };
type Scope = Record<string, string>;

const tagOf = (node: XmlNode) => Object.keys(node).find((k) => k !== ':@') ?? '#text';
const childrenOf = (node: XmlNode) => node[tagOf(node)] as XmlNode[];

function withDeclarations(scope: Scope, attrs: Record<string, string> = {}): Scope {
  const next = { ...scope };
  for (const [k, v] of Object.entries(attrs)) if (k.startsWith('xmlns:')) next[k.slice(6)] = v;
  return next;
}

const nsOf = (qname: string, scope: Scope) => (qname.includes(':') ? scope[qname.split(':')[0]!] : undefined);
const kept = (qname: string, scope: Scope) => KEEP_NS.has(nsOf(qname, scope) ?? '');

const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XMPMETA_NS = 'adobe:ns:meta/';
const RDF_STRUCTURE = new Set(['Description', 'Seq', 'Bag', 'Alt', 'li']);
const isRdf = (qname: string, scope: Scope, names: Set<string>) =>
  nsOf(qname, scope) === RDF_NS && names.has(qname.split(':')[1]!);

/** Inside a kept property, keeps only HDR properties and the RDF structure around them. */
function pruneProperty(node: XmlNode, scope: Scope): XmlNode {
  const tag = tagOf(node);
  if (tag === '#text') return node;
  const attrs = node[':@'] ?? {};
  const local = withDeclarations(scope, attrs);
  const keptAttrs = Object.fromEntries(
    Object.entries(attrs).filter(([k, v]) =>
      k.startsWith('xmlns:') ? KEEP_NS.has(v) || v === RDF_NS : kept(k, local) || isRdf(k, local, new Set(['parseType'])),
    ),
  );
  const children = childrenOf(node)
    .filter((child) => {
      const childTag = tagOf(child);
      const childScope = withDeclarations(local, child[':@']);
      return childTag === '#text' || kept(childTag, childScope) || isRdf(childTag, childScope, RDF_STRUCTURE);
    })
    .map((child) => pruneProperty(child, local));
  return { [tag]: children, ':@': keptAttrs };
}

function* elements(nodes: XmlNode[], scope: Scope): Generator<{ node: XmlNode; tag: string; scope: Scope }> {
  for (const node of nodes) {
    const tag = tagOf(node);
    if (tag === '#text') continue;
    const local = withDeclarations(scope, node[':@']);
    yield { node, tag, scope: local };
    yield* elements(childrenOf(node), local);
  }
}

function semanticOf(li: { node: XmlNode; scope: Scope }): string | null {
  for (const { node, scope } of elements([li.node], li.scope)) {
    for (const [k, v] of Object.entries(node[':@'] ?? {})) if (nsOf(k, scope) === ITEM_NS && k.endsWith(':Semantic')) return v;
  }
  return null;
}

// Drops directory entries for data we don't keep (motion photo video, depth) and points the rest at the rewritten images.
function fixDirectory(directory: XmlNode, scope: Scope, itemLengths: number[]): boolean {
  const lis = [...elements([directory], scope)].filter(({ tag }) => tag === 'rdf:li');
  const keep = new Set(lis.filter((li) => KEEP_ITEMS.has(semanticOf(li) ?? '')).map((li) => li.node));
  for (const { node, tag } of elements([directory], scope)) {
    if (tag === 'rdf:Seq') node[tag] = childrenOf(node).filter((child) => tagOf(child) !== 'rdf:li' || keep.has(child));
  }

  const secondaries = lis.filter((li) => keep.has(li.node) && semanticOf(li) !== 'Primary');
  if (secondaries.length !== itemLengths.length) return false;
  secondaries.forEach((li, i) => {
    for (const { node, scope: s } of elements([li.node], li.scope)) {
      const attrs = node[':@'];
      if (!attrs) continue;
      for (const k of Object.keys(attrs)) {
        if (nsOf(k, s) !== ITEM_NS) continue;
        if (k.endsWith(':Length')) attrs[k] = String(itemLengths[i]);
        if (k.endsWith(':Padding')) delete attrs[k];
      }
    }
  });
  return true;
}

/**
 * Returns an XMP packet holding only HDR gain map properties, or null if none are present.
 * `itemLengths` are the byte sizes of the images that follow the primary, in file order.
 */
export function sanitizeXmp(xml: string, { itemLengths = [] as number[] } = {}): string | null {
  let tree: XmlNode[];
  try {
    tree = parser.parse(xml) as XmlNode[];
  } catch {
    return null;
  }
  let properties = 0;

  const walk = (nodes: XmlNode[], scope: Scope): XmlNode[] =>
    nodes.flatMap((node): XmlNode[] => {
      const tag = tagOf(node);
      if (tag === '#text') return [];
      const attrs = node[':@'] ?? {};
      const local = withDeclarations(scope, attrs);
      if (!isRdf(tag, local, new Set(['Description']))) {
        if (nsOf(tag, local) !== XMPMETA_NS && !isRdf(tag, local, new Set(['RDF']))) return [];
        // Wrappers like x:xmpmeta carry attributes such as x:xmptk (the writing software); keep only the declarations
        // the kept properties and structure can use.
        const declarations = Object.fromEntries(
          Object.entries(attrs).filter(([k, v]) => k.startsWith('xmlns:') && (KEEP_NS.has(v) || v === RDF_NS || v === XMPMETA_NS)),
        );
        return [{ [tag]: walk(childrenOf(node), local), ':@': declarations }];
      }

      const keptAttrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(attrs)) {
        if (k.startsWith('xmlns:')) keptAttrs[k] = v;
        else if (k === 'rdf:about') keptAttrs[k] = '';
        else if (kept(k, local)) {
          keptAttrs[k] = v;
          properties++;
        }
      }
      const children = childrenOf(node)
        .filter((child) => {
          const childTag = tagOf(child);
          if (childTag === '#text') return false;
          const childScope = withDeclarations(local, child[':@']);
          if (!kept(childTag, childScope)) return false;
          if (nsOf(childTag, childScope) === CONTAINER_NS && childTag.endsWith(':Directory')) {
            return fixDirectory(child, childScope, itemLengths);
          }
          return true;
        })
        .map((child) => pruneProperty(child, local));
      properties += children.length;
      if (!children.length && Object.keys(keptAttrs).every((k) => k.startsWith('xmlns:') || k === 'rdf:about')) return [];
      for (const k of Object.keys(keptAttrs)) {
        if (k.startsWith('xmlns:') && !KEEP_NS.has(keptAttrs[k]!) && keptAttrs[k] !== RDF_NS) delete keptAttrs[k];
      }
      return [{ [tag]: children, ':@': keptAttrs }];
    });

  const cleaned = walk(tree, {});
  if (!properties) return null;
  return `${PACKET_HEAD}${builder.build(cleaned)}${PACKET_TAIL}`;
}

/** Pads an XMP packet with whitespace to exactly `length` bytes, the standard way to resize XMP in place. */
export function padXmp(packet: string, length: number): Buffer | null {
  const body = packet.slice(0, -PACKET_TAIL.length);
  const spare = length - Buffer.byteLength(body) - PACKET_TAIL.length;
  if (spare < 0) return null;
  return Buffer.from(body + ' '.repeat(spare) + PACKET_TAIL);
}
