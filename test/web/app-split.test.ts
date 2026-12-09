/*
 * The batch upload page (src/web/assets/app.js) and oversized videos (web-split spec, "Page").
 *
 * app.js is a browser script with no exports, so these tests run it in a vm context with a small fake DOM built from
 * index.html's ids, a fake fetch, and plain { name, size, type } objects as Files. They read only what a person sees
 * (text of rows, warnings, the summary) and what the page sends.
 *
 * Contract assumed (same as test/web/web-video-split.test.ts):
 *   - /state and /start storage carry `maxSplitBytes`; the page reads it from there.
 *   - A video (type video/* or .mp4/.mov/.m4v/.webm) over storage.sizeLimit and at most maxSplitBytes is sent to
 *     POST /file with header `X-File-Kind: video`, not skipped. Before sending, its warning says
 *     "will be split into about N parts" with N = estimateParts(size, sizeLimit) = max(2, ceil(size / (0.9 * sizeLimit))).
 *   - A non-video over sizeLimit, or a video over maxSplitBytes, keeps the "will be skipped" warning and is skipped;
 *     the video's warning says "over the 500 MB the bot can split".
 *   - A { status: 'split', parts, flushedBatches, totals } reply keeps one row for the source: "Splitting…" while the
 *     request runs, then "Split into N parts"; rejected parts are listed under the row as "Part n: <reason>"; the row is
 *     done (class is-done) once every part is stored or a repeat, as flushes report part ids. The summary counts parts.
 *   - A 502 BATCH_FLUSH_FAILED reply to POST /file may carry `flushedBatches` (batches stored earlier in that request);
 *     the page applies them like any other flushed batch.
 *   - For a split, that reply also carries `parts` (the split's parts as of the failure: 'stored' / 'repeat' /
 *     'rejected' / 'failed'). The page fills in the source video's split row from it ("Split into N parts") before
 *     applying flushedBatches, and lists each failed part under the row as "Part n: <failure text>", where the failure
 *     text is the page's existing flush-failure wording (the reply's `error`, else "Failed to save batch (<status>)").
 *   - A split row where some parts were saved and others failed is never done: no class is-done, class is-error, and its
 *     badge (the row's `.badge` element) says "Partly saved"; the failed parts are still listed as "Part n: <text>".
 *   - A 409 STORAGE_CHANGED for the current file that carries `parts`: the page applies its flushedBatches, marks the
 *     row "Partly saved: k of N parts" with "Part n: storage changed; upload the rest again" for the unsaved parts, and
 *     does not requeue that video (it is not sent again on the next Start); other unsaved files are requeued as today.
 *   - The same holds when the storage changes later (409 STORAGE_CHANGED from the final POST /flush or a later file's
 *     auto-flush) for a split row that already has stored/repeat parts: its staged parts become failed with "storage
 *     changed; upload the rest again", the row says "Partly saved: k of N parts", and it is not sent again. A split row
 *     with no stored/repeat part, and ordinary staged files, are requeued as before. A 409 with flushedBatches but no
 *     parts applies those batches and requeues the current file.
 *   - Only MP4, MOV, M4V and WebM (by type or extension) are offered a split: any other video over the limit (e.g. an
 *     .avi of type video/x-msvideo) keeps the "will be skipped" warning, is never sent and never gets X-File-Kind.
 *
 * The fake DOM supports createElement / createTextNode / createDocumentFragment, appendChild / append / prepend /
 * insertBefore / replaceChildren / remove, textContent, innerHTML (tags stripped), className / classList, attributes,
 * dataset, hidden, disabled, value, events and simple querySelector(All) (tag, .class, #id, [attr="value"]).
 */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { estimateParts, MAX_SPLIT_BYTES } from '../../src/media/split.js';

const APP_JS = readFileSync(new URL('../../src/web/assets/app.js', import.meta.url), 'utf8');
const INDEX_HTML = readFileSync(new URL('../../src/web/assets/index.html', import.meta.url), 'utf8');

const MiB = 1024 * 1024;

class FakeClassList {
  constructor(private readonly set: Set<string>) {}
  add(...names: string[]) {
    for (const n of names) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name: string, force?: boolean) {
    const on = force === undefined ? !this.set.has(name) : force;
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name: string) {
    return this.set.has(name);
  }
  replace(a: string, b: string) {
    if (!this.set.has(a)) return false;
    this.set.delete(a);
    this.set.add(b);
    return true;
  }
  get length() {
    return this.set.size;
  }
}

class FakeElement {
  tagName: string;
  nodeType: number;
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  ownText = '';
  classes = new Set<string>();
  classList = new FakeClassList(this.classes);
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(e: unknown) => void>>();
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  value = '';
  disabled = false;
  hidden = false;
  checked = false;
  open = false;
  type = '';
  placeholder = '';
  maxLength = -1;
  max = 1;
  src = '';
  alt = '';
  title = '';
  loading = '';
  decoding = '';
  href = '';
  files: unknown = null;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.nodeType = tag === '#text' ? 3 : tag === '#fragment' ? 11 : 1;
  }

  get className() {
    return [...this.classes].join(' ');
  }
  set className(v: string) {
    this.classes.clear();
    for (const c of String(v).split(/\s+/)) if (c) this.classes.add(c);
  }
  get id() {
    return this.attributes.get('id') ?? '';
  }
  set id(v: string) {
    this.attributes.set('id', v);
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: unknown) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.ownText = v == null ? '' : String(v);
  }
  get innerText() {
    return this.textContent;
  }
  set innerText(v: unknown) {
    this.textContent = v;
  }
  set innerHTML(v: unknown) {
    this.textContent = String(v ?? '').replace(/<[^>]*>/g, '');
  }
  get innerHTML() {
    return this.textContent;
  }
  get childNodes() {
    return this.children;
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get lastChild(): FakeElement | null {
    return this.children.at(-1) ?? null;
  }
  get firstElementChild(): FakeElement | null {
    return this.children.find((c) => c.nodeType === 1) ?? null;
  }
  get childElementCount() {
    return this.children.filter((c) => c.nodeType === 1).length;
  }
  get parentElement() {
    return this.parentNode;
  }
  get isConnected() {
    return true;
  }

  private adopt(node: unknown): FakeElement[] {
    const el = typeof node === 'string' ? textNode(node) : (node as FakeElement);
    if (el.nodeType === 11) {
      const moved = [...el.children];
      el.children = [];
      return moved;
    }
    el.parentNode?.removeChild(el);
    return [el];
  }
  appendChild<T>(node: T): T {
    for (const el of this.adopt(node)) {
      el.parentNode = this;
      this.children.push(el);
    }
    return node;
  }
  append(...nodes: unknown[]) {
    for (const n of nodes) this.appendChild(n);
  }
  prepend(...nodes: unknown[]) {
    const els = nodes.flatMap((n) => this.adopt(n));
    for (const el of els) el.parentNode = this;
    this.children.unshift(...els);
  }
  insertBefore<T>(node: T, ref: FakeElement | null): T {
    if (!ref) return this.appendChild(node);
    const els = this.adopt(node);
    for (const el of els) el.parentNode = this;
    const at = this.children.indexOf(ref);
    this.children.splice(at < 0 ? this.children.length : at, 0, ...els);
    return node;
  }
  after(...nodes: unknown[]) {
    const parent = this.parentNode;
    if (!parent) return;
    const next = parent.children[parent.children.indexOf(this) + 1] ?? null;
    for (const n of nodes) parent.insertBefore(n, next);
  }
  before(...nodes: unknown[]) {
    const parent = this.parentNode;
    if (!parent) return;
    for (const n of nodes) parent.insertBefore(n, this);
  }
  replaceChildren(...nodes: unknown[]) {
    this.textContent = '';
    this.append(...nodes);
  }
  replaceWith(...nodes: unknown[]) {
    const parent = this.parentNode;
    if (!parent) return;
    for (const n of nodes) parent.insertBefore(n, this);
    this.remove();
  }
  removeChild<T>(node: T): T {
    const at = this.children.indexOf(node as FakeElement);
    if (at >= 0) this.children.splice(at, 1);
    (node as FakeElement).parentNode = null;
    return node;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(other: FakeElement | null): boolean {
    if (!other) return false;
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }
  closest(selector: string): FakeElement | null {
    for (let el: FakeElement | null = this; el; el = el.parentNode) if (matches(el, selector)) return el;
    return null;
  }
  matches(selector: string) {
    return matches(this, selector);
  }
  setAttribute(name: string, value: unknown) {
    if (name === 'class') this.className = String(value);
    else this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    if (name === 'class') return this.className;
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return name === 'class' ? this.classes.size > 0 : this.attributes.has(name);
  }
  removeAttribute(name: string) {
    if (name === 'class') this.classes.clear();
    else this.attributes.delete(name);
  }
  toggleAttribute(name: string, force?: boolean) {
    const on = force === undefined ? !this.attributes.has(name) : force;
    if (on) this.attributes.set(name, '');
    else this.attributes.delete(name);
    return on;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  dispatchEvent(event: { type: string }) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
    return true;
  }
  fire(type: string) {
    this.dispatchEvent({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} } as { type: string });
  }
  click() {
    this.fire('click');
  }
  focus() {}
  blur() {}
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  descendants(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }
  querySelectorAll(selector: string) {
    const all = this.descendants();
    return selector.split(',').flatMap((s) => all.filter((el) => matches(el, s.trim())));
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  getElementsByTagName(tag: string) {
    return this.querySelectorAll(tag);
  }
  getElementsByClassName(name: string) {
    return this.querySelectorAll(`.${name}`);
  }
}

function textNode(text: string) {
  const el = new FakeElement('#text');
  el.ownText = text;
  return el;
}

/** Simple selectors only: tag, .class, #id and [attr="value"] parts, combined in one compound selector. */
function matches(el: FakeElement, selector: string): boolean {
  if (el.nodeType !== 1) return false;
  const m = /^([a-zA-Z][\w-]*)?((?:[.#][\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/.exec(selector.trim());
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const part of m[2]!.match(/[.#][\w-]+|\[[\w-]+(?:="[^"]*")?\]/g) ?? []) {
    if (part.startsWith('.') && !el.classes.has(part.slice(1))) return false;
    if (part.startsWith('#') && el.id !== part.slice(1)) return false;
    if (part.startsWith('[')) {
      const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part)!;
      const actual = name === 'type' ? el.type || el.attributes.get('type') : el.attributes.get(name!);
      if (actual === undefined || (value !== undefined && actual !== value)) return false;
    }
  }
  return true;
}

type Json = Record<string, unknown>;
type Sent = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Reply = { status?: number; data: unknown } | Promise<{ status?: number; data: unknown }>;

function headerMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  if (typeof (raw as { forEach?: unknown }).forEach === 'function' && typeof (raw as { get?: unknown }).get === 'function') {
    (raw as { forEach(fn: (v: string, k: string) => void): void }).forEach((v, k) => (out[k.toLowerCase()] = v));
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, string>)) out[k.toLowerCase()] = String(v);
  return out;
}

/** Storage as /state and /start report it: a 1 MB limit and the 500 MiB split ceiling. */
const STORAGE = {
  placeKey: 'dm',
  description: 'your DMs',
  shortPlace: 'your DMs',
  sizeLimit: 1 * MiB,
  maxSplitBytes: MAX_SPLIT_BYTES,
};

/**
 * Loads app.js against a fake page. `onFile` answers each POST /file (given the file object sent), `onFlush` the
 * final POST /flush.
 */
async function loadPage(opts: { onFile: (file: { name: string }) => Reply; onFlush: () => Reply }) {
  const byId = new Map<string, FakeElement>();
  const body = new FakeElement('body');
  for (const tag of INDEX_HTML.matchAll(/<(\w+)\b([^>]*)>/g)) {
    const attrs = tag[2]!;
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    if (!id) continue;
    const el = new FakeElement(tag[1]!);
    el.id = id;
    el.className = /\bclass="([^"]*)"/.exec(attrs)?.[1] ?? '';
    if (/\bdisabled\b/.test(attrs)) el.disabled = true;
    const type = /\btype="([^"]+)"/.exec(attrs)?.[1];
    if (type) el.type = type;
    byId.set(id, el);
    body.appendChild(el);
  }

  const sent: Sent[] = [];
  const fetch = async (url: string, init: { method?: string; headers?: unknown; body?: unknown } = {}) => {
    const entry: Sent = { url: String(url), method: init.method ?? 'GET', headers: headerMap(init.headers), body: init.body };
    sent.push(entry);
    let reply: Reply;
    if (entry.url.endsWith('/state')) {
      reply = {
        data: {
          csrfToken: 'csrf',
          user: { displayName: 'Olive' },
          storage: STORAGE,
          galleries: [],
          preselect: null,
          maxFilesPerMessage: 10,
          maxUploadBytes: 25 * MiB,
          expiresAt: Date.now() + 3_600_000,
          totals: { uploaded: 0, rejected: 0, batches: 0, repeats: 0 },
        },
      };
    } else if (entry.url.endsWith('/start')) {
      reply = { data: { runId: 'run-1', storage: STORAGE } };
    } else if (entry.url.endsWith('/file')) {
      reply = opts.onFile(entry.body as { name: string });
    } else if (entry.url.endsWith('/flush')) {
      reply = opts.onFlush();
    } else {
      reply = { status: 404, data: { error: 'not found' } };
    }
    const { status = 200, data } = await reply;
    return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
  };

  class PageURL extends URL {
    static createObjectURL() {
      return 'blob:fake';
    }
    static revokeObjectURL() {}
  }

  const document = {
    body,
    documentElement: body,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => textNode(String(text)),
    createDocumentFragment: () => new FakeElement('#fragment'),
    querySelector: (s: string) => body.querySelector(s),
    querySelectorAll: (s: string) => body.querySelectorAll(s),
    addEventListener() {},
    removeEventListener() {},
    hidden: false,
    visibilityState: 'visible',
  };
  const sandbox: Record<string, unknown> = {
    document,
    fetch,
    URL: PageURL,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
    crypto: webcrypto,
    location: { pathname: '/batch/s/sess1', origin: 'http://batch.test', href: 'http://batch.test/batch/s/sess1' },
    navigator: { userAgent: 'test' },
    confirm: () => true,
    alert: () => {},
    addEventListener() {},
    removeEventListener() {},
    Headers,
    FormData,
    AbortController,
    Blob,
    Intl,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(APP_JS, sandbox, { filename: 'app.js' });
  await settle();

  const el = (id: string) => byId.get(id)!;
  const rows = () => el('queue-list').children.filter((c) => c.nodeType === 1);
  const row = (filename: string) => {
    const found = rows().find((r) => r.textContent.includes(filename));
    if (!found) throw new Error(`no queue row shows ${filename}; rows: ${JSON.stringify(rows().map((r) => r.textContent))}`);
    return found;
  };
  return {
    el,
    sent,
    row,
    addFiles(files: { name: string; size: number; type: string }[]) {
      el('file-input').files = files;
      el('file-input').fire('change');
    },
    async startUpload() {
      el('start-upload-btn').click();
      await settle();
    },
    fileRequests: () => sent.filter((s) => s.url.endsWith('/file')),
  };
}

/** Lets the page's promise chains run (all fake replies resolve at once unless a test holds one back). */
async function settle(rounds = 50) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

const file = (name: string, size: number, type: string) => ({ name, size, type });

const emptyBatch = { galleries: [], differs: [], skipped: [], repeats: [], gone: [], alreadyIn: [] };
const totals = (uploaded: number, rejected = 0, batches = 0, repeats = 0) => ({ uploaded, rejected, batches, repeats });

describe('app.js: static checks for the split status', () => {
  it("handles status 'split' as its own case in the POST /file result switch", () => {
    const resultSwitch = /switch\s*\(\s*result\.status\s*\)\s*\{([\s\S]*?)\n\s{6}\}/.exec(APP_JS)?.[1] ?? '';
    expect(resultSwitch, "app.js still has its `switch (result.status) { ... }` over the POST /file reply").not.toBe('');
    expect(
      /case\s+'split'\s*:/.test(resultSwitch),
      "app.js's switch over the POST /file reply status needs a `case 'split':` (the server's new FileResult variant); without it a split reply falls to the 'Unexpected reply' default",
    ).toBe(true);
  });

  it('sends X-File-Kind and reads maxSplitBytes from storage rather than hard-coding 500 MiB', () => {
    expect(APP_JS.includes('X-File-Kind'), 'app.js sets the X-File-Kind request header for videos').toBe(true);
    expect(APP_JS.includes('maxSplitBytes'), "app.js reads storage.maxSplitBytes from /state or /start").toBe(true);
    expect(/524288000|500\s*\*\s*1024\s*\*\s*1024/.test(APP_JS), 'app.js does not hard-code the 500 MiB split ceiling').toBe(false);
  });
});

describe('app.js: oversized videos on the page', () => {
  it('warns before sending: a video over the limit "will be split into about N parts"; a photo over the limit or a video over 500 MB "will be skipped"', async () => {
    const page = await loadPage({ onFile: () => ({ status: 500, data: {} }), onFlush: () => ({ status: 500, data: {} }) });
    const clip = 3.5 * MiB;
    const parts = estimateParts(clip, STORAGE.sizeLimit);
    page.addFiles([
      file('clip.mp4', clip, 'video/mp4'),
      file('untyped.webm', 2 * MiB, ''),
      file('photo.jpg', 3 * MiB, 'image/jpeg'),
      file('huge.mov', 600 * MiB, 'video/quicktime'),
    ]);

    const clipText = page.row('clip.mp4').textContent;
    expect(
      clipText,
      `a 3.5 MB video/mp4 over the 1 MB limit (at most maxSplitBytes) must warn "will be split into about ${parts} parts" (estimateParts(3.5 MiB, 1 MiB) = ${parts}); row text: ${clipText}`,
    ).toContain(`will be split into about ${parts} parts`);
    expect(clipText, `the splittable video's row must not say it will be skipped; row text: ${clipText}`).not.toMatch(/will be skipped/);

    const webmText = page.row('untyped.webm').textContent;
    expect(
      webmText,
      `a 2 MB file with no type but a .webm name counts as a video and "will be split into about ${estimateParts(2 * MiB, STORAGE.sizeLimit)} parts"; row text: ${webmText}`,
    ).toContain(`will be split into about ${estimateParts(2 * MiB, STORAGE.sizeLimit)} parts`);

    const photoText = page.row('photo.jpg').textContent;
    expect(photoText, `a 3 MB photo over the 1 MB limit keeps the existing warning; row text: ${photoText}`).toContain(
      'Over the 1 MB per-file limit (3 MB) — will be skipped.',
    );

    const hugeText = page.row('huge.mov').textContent;
    expect(hugeText, `a 600 MB video over the 500 MB split ceiling "will be skipped"; row text: ${hugeText}`).toMatch(/will be skipped/);
    expect(hugeText, `a 600 MB video's warning says it is over the 500 MB the bot can split; row text: ${hugeText}`).toContain(
      'over the 500 MB the bot can split',
    );
  });

  it('sends a splittable video with X-File-Kind: video, skips the photo and the 600 MB video, and shows the split with its rejected part', async () => {
    const page = await loadPage({
      onFile: (f) => {
        if (f.name !== 'clip.mp4') return { status: 500, data: { error: `unexpected file ${f.name}` } };
        return {
          data: {
            status: 'split',
            parts: [
              { id: 'p1', name: 'clip (part 1 of 3)', size: 900_000, mime: 'video/mp4', status: 'stored' },
              { id: 'p2', name: 'clip (part 2 of 3)', size: 900_000, mime: 'video/mp4', status: 'staged' },
              { id: 'p3', name: 'clip (part 3 of 3)', size: 900_000, mime: 'video/mp4', status: 'rejected', reason: 'the same video as file 2' },
            ],
            flushedBatches: [{ messageId: 'm1', images: [{ id: 'p1', name: 'clip (part 1 of 3)', mime: 'video/mp4' }], ...emptyBatch }],
            totals: totals(1, 1, 1),
          },
        };
      },
      onFlush: () => ({
        data: {
          flushedBatch: { messageId: 'm2', images: [{ id: 'p2', name: 'clip (part 2 of 3)', mime: 'video/mp4' }], ...emptyBatch },
          totals: totals(2, 1, 2),
        },
      }),
    });
    page.addFiles([file('clip.mp4', 3.5 * MiB, 'video/mp4'), file('photo.jpg', 3 * MiB, 'image/jpeg'), file('huge.mov', 600 * MiB, 'video/quicktime')]);
    await page.startUpload();

    const sentFiles = page.fileRequests();
    expect(
      sentFiles.map((s) => decodeURIComponent(s.headers['x-filename'] ?? '')),
      'only clip.mp4 (3.5 MB video, at most maxSplitBytes) is sent to POST /file; the 3 MB photo and the 600 MB video are skipped before sending',
    ).toEqual(['clip.mp4']);
    expect(sentFiles[0]?.headers['x-file-kind'], 'the video is sent with header X-File-Kind: video').toBe('video');

    const clipText = page.row('clip.mp4').textContent;
    expect(clipText, `after a split reply the row says "Split into 3 parts"; row text: ${clipText}`).toContain('Split into 3 parts');
    expect(clipText, `the rejected part is listed under the row as "Part 3: <reason>"; row text: ${clipText}`).toContain(
      'Part 3: the same video as file 2',
    );
    expect(clipText, `a split reply is handled, not treated as an unexpected reply; row text: ${clipText}`).not.toContain('Unexpected reply');

    const photo = page.row('photo.jpg');
    expect(photo.textContent, `the photo over the limit is still skipped; row text: ${photo.textContent}`).toContain('Skipped');
    const huge = page.row('huge.mov');
    expect(huge.textContent, `the 600 MB video is skipped; row text: ${huge.textContent}`).toContain('Skipped');

    const headline = page.el('summary-headline').textContent;
    expect(
      headline,
      `the summary counts parts as files: part 1 stored in the request's flush and part 2 in the final flush = "2 files stored in 2 batches"; got ${JSON.stringify(headline)}`,
    ).toMatch(/^2 files stored in 2 batches/);
  });

  it('counts parts an earlier flush stored when a later flush of the split fails (502 BATCH_FLUSH_FAILED with flushedBatches)', async () => {
    const page = await loadPage({
      onFile: () => ({
        status: 502,
        data: {
          code: 'BATCH_FLUSH_FAILED',
          error: 'Could not save batch to Discord.',
          failedIds: ['p3', 'p4'],
          savedCount: 2,
          flushedBatches: [
            {
              messageId: 'm1',
              images: [
                { id: 'p1', name: 'clip (part 1 of 4)', mime: 'video/mp4' },
                { id: 'p2', name: 'clip (part 2 of 4)', mime: 'video/mp4' },
              ],
              ...emptyBatch,
            },
          ],
        },
      }),
      onFlush: () => ({ data: { flushedBatch: null, totals: totals(2, 0, 1) } }),
    });
    page.addFiles([file('clip.mp4', 3.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    expect(page.fileRequests().length, 'setup: the oversized video is sent to POST /file').toBe(1);
    const headline = page.el('summary-headline').textContent;
    expect(
      headline,
      `POST /file answered 502 BATCH_FLUSH_FAILED, but its flushedBatches says parts 1 and 2 were stored in message m1 before parts 3 and 4 failed: the summary must count them ("2 files stored in 1 batch"); got ${JSON.stringify(headline)}`,
    ).toMatch(/2 files stored in 1 batch/);
  });

  it('fills in the split row from the parts of a 502 BATCH_FLUSH_FAILED reply: N parts, the saved ones counted, the failed ones listed with the flush-failure text', async () => {
    const error = 'Could not save batch to Discord.';
    const part = (n: number, status: string) => ({ id: `p${n}`, name: `clip (part ${n} of 4)`, size: 900_000, mime: 'video/mp4', status });
    const page = await loadPage({
      onFile: () => ({
        status: 502,
        data: {
          code: 'BATCH_FLUSH_FAILED',
          error,
          failedIds: ['p3', 'p4'],
          savedCount: 2,
          flushedBatches: [
            {
              messageId: 'm1',
              images: [
                { id: 'p1', name: 'clip (part 1 of 4)', mime: 'video/mp4' },
                { id: 'p2', name: 'clip (part 2 of 4)', mime: 'video/mp4' },
              ],
              ...emptyBatch,
            },
          ],
          parts: [part(1, 'stored'), part(2, 'stored'), part(3, 'failed'), part(4, 'failed')],
        },
      }),
      onFlush: () => ({ data: { flushedBatch: null, totals: totals(2, 0, 1) } }),
    });
    page.addFiles([file('clip.mp4', 3.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    const what = 'POST /file answered 502 BATCH_FLUSH_FAILED for a 4-part split whose parts 1-2 were stored (flushedBatches) and parts 3-4 failed';
    const text = page.row('clip.mp4').textContent;
    expect(text, `${what}: the source video's row is filled in as a split: "Split into 4 parts"; row text: ${text}`).toContain('Split into 4 parts');
    for (const n of [3, 4]) {
      expect(text, `${what}: failed part ${n} is listed under the row as "Part ${n}: ${error}" (the reply's error text); row text: ${text}`).toContain(
        `Part ${n}: ${error}`,
      );
    }
    for (const n of [1, 2]) {
      expect(text, `${what}: part ${n} was saved, so it is not listed as a failure ("Part ${n}:"); row text: ${text}`).not.toContain(`Part ${n}:`);
    }
    expect(
      text,
      `${what}: two parts were saved, so the row must not say the whole video was skipped ("Skipped: ${error}"); row text: ${text}`,
    ).not.toContain(`Skipped: ${error}`);
    const headline = page.el('summary-headline').textContent;
    expect(headline, `${what}: the summary counts the 2 saved parts ("2 files stored in 1 batch"); got ${JSON.stringify(headline)}`).toMatch(
      /2 files stored in 1 batch/,
    );
  });

  it('marks a split row whose parts were partly saved as a partial failure: not is-done, is-error, badge "Partly saved", failed parts still listed', async () => {
    const error = 'Could not save batch to Discord.';
    const part = (n: number, status: string) => ({ id: `s${n}`, name: `clip (part ${n} of 4)`, size: 900_000, mime: 'video/mp4', status });
    const page = await loadPage({
      onFile: () => ({
        status: 502,
        data: {
          code: 'BATCH_FLUSH_FAILED',
          error,
          failedIds: ['s3', 's4'],
          savedCount: 2,
          flushedBatches: [
            {
              messageId: 'm1',
              images: [
                { id: 's1', name: 'clip (part 1 of 4)', mime: 'video/mp4' },
                { id: 's2', name: 'clip (part 2 of 4)', mime: 'video/mp4' },
              ],
              ...emptyBatch,
            },
          ],
          parts: [part(1, 'stored'), part(2, 'stored'), part(3, 'failed'), part(4, 'failed')],
        },
      }),
      onFlush: () => ({ data: { flushedBatch: null, totals: totals(2, 0, 1) } }),
    });
    page.addFiles([file('clip.mp4', 3.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    const what = 'a 4-part split whose parts 1-2 were saved and parts 3-4 failed (502 BATCH_FLUSH_FAILED)';
    const li = page.row('clip.mp4');
    expect(li.classList.contains('is-done'), `${what}: the row must not be marked done (class is-done); classes: ${li.className}`).toBe(false);
    expect(li.classList.contains('is-error'), `${what}: the row shows a failure state (class is-error); classes: ${li.className}`).toBe(true);
    const badges = li.querySelectorAll('.badge').map((b) => b.textContent);
    expect(
      badges.some((t) => t.includes('Partly saved')),
      `${what}: the row's badge says "Partly saved", not a done or plain skipped badge; badge texts: ${JSON.stringify(badges)}`,
    ).toBe(true);
    for (const n of [3, 4]) {
      expect(li.textContent, `${what}: failed part ${n} is still listed as "Part ${n}: ${error}"; row text: ${li.textContent}`).toContain(`Part ${n}: ${error}`);
    }
  });

  it("turns an earlier split's staged parts listed in a failed final flush's failedIds into failed parts: row 'Partly saved', not is-done", async () => {
    const error = 'Could not save batch to Discord.';
    const part = (n: number, status: string) => ({ id: `f${n}`, name: `clip (part ${n} of 4)`, size: 900_000, mime: 'video/mp4', status });
    const page = await loadPage({
      onFile: () => ({
        data: {
          status: 'split',
          parts: [part(1, 'stored'), part(2, 'stored'), part(3, 'staged'), part(4, 'staged')],
          flushedBatches: [
            {
              messageId: 'm1',
              images: [
                { id: 'f1', name: 'clip (part 1 of 4)', mime: 'video/mp4' },
                { id: 'f2', name: 'clip (part 2 of 4)', mime: 'video/mp4' },
              ],
              ...emptyBatch,
            },
          ],
          totals: totals(2, 0, 1),
        },
      }),
      onFlush: () => ({ status: 502, data: { code: 'BATCH_FLUSH_FAILED', error, failedIds: ['f3', 'f4'], savedCount: 2 } }),
    });
    page.addFiles([file('clip.mp4', 3.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    const what = 'a 4-part split whose parts 1-2 were stored during POST /file and parts 3-4 stayed staged, then the final POST /flush answered 502 with failedIds [part 3, part 4]';
    const li = page.row('clip.mp4');
    expect(li.classList.contains('is-done'), `${what}: the row must not be marked done (class is-done); classes: ${li.className}`).toBe(false);
    expect(li.classList.contains('is-error'), `${what}: the row shows a failure state (class is-error); classes: ${li.className}`).toBe(true);
    const badges = li.querySelectorAll('.badge').map((b) => b.textContent);
    expect(
      badges.some((t) => t.includes('Partly saved')),
      `${what}: parts 1-2 were saved, so the row's badge says "Partly saved"; badge texts: ${JSON.stringify(badges)}`,
    ).toBe(true);
    for (const n of [3, 4]) {
      expect(li.textContent, `${what}: part ${n} failed in the final flush and is listed as "Part ${n}: ${error}"; row text: ${li.textContent}`).toContain(
        `Part ${n}: ${error}`,
      );
    }
    for (const n of [1, 2]) {
      expect(li.textContent, `${what}: part ${n} was saved and is not listed as a failure; row text: ${li.textContent}`).not.toContain(`Part ${n}:`);
    }
    const headline = page.el('summary-headline').textContent;
    expect(headline, `${what}: the summary counts the 2 saved parts ("2 files stored in 1 batch"); got ${JSON.stringify(headline)}`).toMatch(
      /2 files stored in 1 batch/,
    );
  });

  it('on a 409 STORAGE_CHANGED with parts keeps the split row partly saved and does not resend it, while other files are requeued and resent', async () => {
    const reason = 'storage changed; upload the rest again';
    const part = (n: number, status: string, extra: Record<string, string> = {}) => ({
      id: `c${n}`,
      name: `clip (part ${n} of 4)`,
      size: 900_000,
      mime: 'video/mp4',
      status,
      ...extra,
    });
    const sentNames: string[] = [];
    let staged = 0;
    const page = await loadPage({
      onFile: (f) => {
        sentNames.push(f.name);
        if (f.name === 'clip.mp4' && sentNames.filter((n) => n === 'clip.mp4').length === 1) {
          return {
            status: 409,
            data: {
              code: 'STORAGE_CHANGED',
              error: 'Your storage changed during this upload.',
              storage: STORAGE,
              savedCount: 2,
              flushedBatches: [
                {
                  messageId: 'm1',
                  images: [
                    { id: 'c1', name: 'clip (part 1 of 4)', mime: 'video/mp4' },
                    { id: 'c2', name: 'clip (part 2 of 4)', mime: 'video/mp4' },
                  ],
                  ...emptyBatch,
                },
              ],
              parts: [part(1, 'stored'), part(2, 'stored'), part(3, 'failed', { reason }), part(4, 'failed', { reason })],
            },
          };
        }
        if (f.name === 'clip.mp4') return { status: 500, data: { error: 'clip.mp4 must not be sent again' } };
        staged += 1;
        return { data: { status: 'staged', id: `photo-${staged}`, size: 1000, mime: 'image/jpeg', flushedBatches: [], totals: totals(0) } };
      },
      onFlush: () => ({ data: { flushedBatch: null, totals: totals(0) } }),
    });
    page.addFiles([file('first.jpg', 200_000, 'image/jpeg'), file('clip.mp4', 3.5 * MiB, 'video/mp4'), file('last.jpg', 200_000, 'image/jpeg')]);
    await page.startUpload();

    const what = 'first.jpg staged, then clip.mp4 (a 4-part split) answered 409 STORAGE_CHANGED with parts 1-2 stored and 3-4 failed';
    expect(sentNames, `${what}: setup: the run stopped at the 409, before last.jpg`).toEqual(['first.jpg', 'clip.mp4']);
    expect(page.el('banner-storage').classList.contains('hidden'), `${what}: the usual storage-changed banner is shown`).toBe(false);
    const clip = page.row('clip.mp4');
    const badges = clip.querySelectorAll('.badge').map((b) => b.textContent);
    expect(
      badges.some((t) => t.includes('Partly saved: 2 of 4 parts')),
      `${what}: the clip row's badge says "Partly saved: 2 of 4 parts"; badge texts: ${JSON.stringify(badges)}`,
    ).toBe(true);
    for (const n of [3, 4]) {
      expect(clip.textContent, `${what}: unsaved part ${n} is listed as "Part ${n}: ${reason}"; row text: ${clip.textContent}`).toContain(`Part ${n}: ${reason}`);
    }
    expect(clip.classList.contains('is-done'), `${what}: the clip row is not done; classes: ${clip.className}`).toBe(false);
    expect(clip.textContent, `${what}: the clip row is not requeued as untouched ("Queued"); row text: ${clip.textContent}`).not.toContain('Queued');
    for (const name of ['first.jpg', 'last.jpg']) {
      const text = page.row(name).textContent;
      expect(text, `${what}: ${name} was not saved, so it is back in the queue ("Queued") as today; row text: ${text}`).toContain('Queued');
    }

    await page.startUpload();
    expect(
      sentNames.slice(2),
      `${what}: the next Start sends the requeued first.jpg and last.jpg, and does not send clip.mp4 again`,
    ).toEqual(['first.jpg', 'last.jpg']);
    const after = page.row('clip.mp4');
    const badgesAfter = after.querySelectorAll('.badge').map((b) => b.textContent);
    expect(
      badgesAfter.some((t) => t.includes('Partly saved: 2 of 4 parts')),
      `${what}: after the next run the clip row still says "Partly saved: 2 of 4 parts"; badge texts: ${JSON.stringify(badgesAfter)}`,
    ).toBe(true);
  });

  /** A fake /file for the storage-change cases: scripted first answers by name, 'staged' afterwards; records what was sent. */
  function scriptedFiles(first: Record<string, Reply>, never: string[] = []) {
    const sent: string[] = [];
    let seq = 0;
    const onFile = (f: { name: string }): Reply => {
      const times = sent.filter((n) => n === f.name).length;
      sent.push(f.name);
      if (never.includes(f.name) && times > 0) return { status: 500, data: { error: `${f.name} must not be sent again` } };
      if (times === 0 && first[f.name]) return first[f.name]!;
      seq += 1;
      return { data: { status: 'staged', id: `again-${seq}`, size: 1000, mime: 'image/jpeg', flushedBatches: [], totals: totals(0) } };
    };
    return { sent, onFile };
  }

  const STORAGE_REASON = 'storage changed; upload the rest again';
  const splitPart = (prefix: string, n: number, status: string) => ({ id: `${prefix}${n}`, name: `${prefix} (part ${n} of 4)`, size: 900_000, mime: 'video/mp4', status });
  const stagedPhoto = (id: string): Reply => ({ data: { status: 'staged', id, size: 1000, mime: 'image/jpeg', flushedBatches: [], totals: totals(0) } });
  const partlyStoredSplit = (prefix: string): Reply => ({
    data: {
      status: 'split',
      parts: [splitPart(prefix, 1, 'stored'), splitPart(prefix, 2, 'stored'), splitPart(prefix, 3, 'staged'), splitPart(prefix, 4, 'staged')],
      flushedBatches: [
        {
          messageId: `${prefix}-m1`,
          images: [
            { id: `${prefix}1`, name: `${prefix} (part 1 of 4)`, mime: 'video/mp4' },
            { id: `${prefix}2`, name: `${prefix} (part 2 of 4)`, mime: 'video/mp4' },
          ],
          ...emptyBatch,
        },
      ],
      totals: totals(2, 0, 1),
    },
  });
  const storageChanged = (extra: Record<string, unknown> = {}): Reply => ({
    status: 409,
    data: { code: 'STORAGE_CHANGED', error: 'Your storage changed during this upload.', storage: STORAGE, savedCount: 2, ...extra },
  });

  /** The clip row is partly saved: badge "Partly saved: 2 of 4 parts", parts 3-4 listed as storage changed, not queued or done. */
  function expectPartlySaved(page: Awaited<ReturnType<typeof loadPage>>, name: string, what: string) {
    const li = page.row(name);
    const badges = li.querySelectorAll('.badge').map((b) => b.textContent);
    expect(
      badges.some((t) => t.includes('Partly saved: 2 of 4 parts')),
      `${what}: ${name}'s badge says "Partly saved: 2 of 4 parts"; badge texts: ${JSON.stringify(badges)}`,
    ).toBe(true);
    for (const n of [3, 4]) {
      expect(li.textContent, `${what}: ${name}'s staged part ${n} is now failed and listed as "Part ${n}: ${STORAGE_REASON}"; row text: ${li.textContent}`).toContain(
        `Part ${n}: ${STORAGE_REASON}`,
      );
    }
    expect(li.textContent, `${what}: ${name} is not requeued ("Queued"); row text: ${li.textContent}`).not.toContain('Queued');
    expect(li.classList.contains('is-done'), `${what}: ${name} is not done; classes: ${li.className}`).toBe(false);
  }

  it('on a 409 STORAGE_CHANGED from the final /flush keeps a partly stored split as "Partly saved" and does not resend it, but requeues an all-staged split and a staged photo', async () => {
    const files = scriptedFiles(
      {
        'photo.jpg': stagedPhoto('ph1'),
        'clip.mp4': partlyStoredSplit('clip'),
        'whole.mp4': {
          data: {
            status: 'split',
            parts: [1, 2, 3, 4].map((n) => splitPart('whole', n, 'staged')),
            flushedBatches: [],
            totals: totals(2, 0, 1),
          },
        },
      },
      ['clip.mp4'],
    );
    let flushes = 0;
    const page = await loadPage({
      onFile: files.onFile,
      onFlush: () => (++flushes === 1 ? storageChanged() : { data: { flushedBatch: null, totals: totals(2, 0, 1) } }),
    });
    page.addFiles([file('photo.jpg', 200_000, 'image/jpeg'), file('clip.mp4', 3.5 * MiB, 'video/mp4'), file('whole.mp4', 3.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    const what = 'photo.jpg staged, clip.mp4 split with parts 1-2 stored and 3-4 staged, whole.mp4 split with all 4 parts staged, then the final /flush answered 409 STORAGE_CHANGED';
    expect(files.sent, `${what}: setup: all three were sent once`).toEqual(['photo.jpg', 'clip.mp4', 'whole.mp4']);
    expect(page.el('banner-storage').classList.contains('hidden'), `${what}: the usual storage-changed banner is shown`).toBe(false);
    expectPartlySaved(page, 'clip.mp4', what);
    for (const name of ['photo.jpg', 'whole.mp4']) {
      const text = page.row(name).textContent;
      expect(text, `${what}: ${name} had nothing stored, so it is requeued ("Queued") as before; row text: ${text}`).toContain('Queued');
    }

    await page.startUpload();
    expect(files.sent.slice(3), `${what}: the next Start resends photo.jpg and whole.mp4, never clip.mp4`).toEqual(['photo.jpg', 'whole.mp4']);
    expectPartlySaved(page, 'clip.mp4', `${what}, after the next run`);
  });

  it("on a 409 STORAGE_CHANGED from a later file's auto-flush keeps the earlier partly stored split as \"Partly saved\" and requeues the later files", async () => {
    const files = scriptedFiles({ 'clip.mp4': partlyStoredSplit('clip'), 'later.jpg': storageChanged() }, ['clip.mp4']);
    const page = await loadPage({ onFile: files.onFile, onFlush: () => ({ data: { flushedBatch: null, totals: totals(2, 0, 1) } }) });
    page.addFiles([file('clip.mp4', 3.5 * MiB, 'video/mp4'), file('later.jpg', 200_000, 'image/jpeg'), file('other.jpg', 200_000, 'image/jpeg')]);
    await page.startUpload();

    const what = "clip.mp4 split with parts 1-2 stored and 3-4 staged, then later.jpg's auto-flush answered 409 STORAGE_CHANGED";
    expect(files.sent, `${what}: setup: the run stopped at later.jpg, before other.jpg`).toEqual(['clip.mp4', 'later.jpg']);
    expectPartlySaved(page, 'clip.mp4', what);
    for (const name of ['later.jpg', 'other.jpg']) {
      const text = page.row(name).textContent;
      expect(text, `${what}: ${name} is requeued ("Queued") as today; row text: ${text}`).toContain('Queued');
    }

    await page.startUpload();
    expect(files.sent.slice(2), `${what}: the next Start sends later.jpg and other.jpg, never clip.mp4`).toEqual(['later.jpg', 'other.jpg']);
  });

  it('on a 409 STORAGE_CHANGED with flushedBatches but no parts shows the earlier file stored and requeues the whole video', async () => {
    const files = scriptedFiles({
      'earlier.jpg': stagedPhoto('e1'),
      'clip.mp4': storageChanged({
        savedCount: 1,
        flushedBatches: [{ messageId: 'm1', images: [{ id: 'e1', name: 'Earlier', mime: 'image/jpeg' }], ...emptyBatch }],
      }),
    });
    const page = await loadPage({ onFile: files.onFile, onFlush: () => ({ data: { flushedBatch: null, totals: totals(1, 0, 1) } }) });
    page.addFiles([file('earlier.jpg', 200_000, 'image/jpeg'), file('clip.mp4', 3.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    const what = "earlier.jpg staged, then clip.mp4 answered 409 STORAGE_CHANGED whose flushedBatches stored earlier.jpg (as 'Earlier') and which has no parts";
    const earlier = page.row('earlier.jpg');
    expect(earlier.textContent, `${what}: earlier.jpg is shown stored ("Stored as Earlier"); row text: ${earlier.textContent}`).toContain('Stored as Earlier');
    expect(earlier.classList.contains('is-done'), `${what}: earlier.jpg's row is done; classes: ${earlier.className}`).toBe(true);
    const clip = page.row('clip.mp4').textContent;
    expect(clip, `${what}: none of clip.mp4 was stored, so it goes back to the queue ("Queued"); row text: ${clip}`).toContain('Queued');
    expect(clip, `${what}: clip.mp4 is not shown as partly saved; row text: ${clip}`).not.toContain('Partly saved');

    await page.startUpload();
    expect(files.sent.slice(2), `${what}: the next Start resends clip.mp4 only (earlier.jpg is already stored)`).toEqual(['clip.mp4']);
  });

  it('offers a split only to MP4, MOV, M4V and WebM: an .avi video over the limit is warned as skipped and never sent, while a .mov is sent with X-File-Kind: video', async () => {
    const page = await loadPage({
      onFile: (f) => {
        if (f.name !== 'clip.mov') return { status: 500, data: { error: `unexpected file ${f.name}` } };
        return {
          data: {
            status: 'split',
            parts: [
              { id: 'm1', name: 'clip (part 1 of 2)', size: 900_000, mime: 'video/quicktime', status: 'staged' },
              { id: 'm2', name: 'clip (part 2 of 2)', size: 900_000, mime: 'video/quicktime', status: 'staged' },
            ],
            flushedBatches: [],
            totals: totals(0),
          },
        };
      },
      onFlush: () => ({ data: { flushedBatch: null, totals: totals(0) } }),
    });
    const size = 3 * MiB;
    page.addFiles([file('clip.avi', size, 'video/x-msvideo'), file('clip.mov', size, 'video/quicktime')]);

    const avi = page.row('clip.avi').textContent;
    expect(
      avi,
      `a 3 MB clip.avi (video/x-msvideo) over the 1 MB limit can't be split (only MP4, MOV, M4V and WebM), so it keeps the usual warning; row text: ${avi}`,
    ).toContain('Over the 1 MB per-file limit (3 MB) — will be skipped.');
    expect(avi, `clip.avi is not offered a split; row text: ${avi}`).not.toMatch(/will be split/);
    const mov = page.row('clip.mov').textContent;
    expect(
      mov,
      `a 3 MB clip.mov (video/quicktime) over the 1 MB limit is offered a split of about ${estimateParts(size, STORAGE.sizeLimit)} parts; row text: ${mov}`,
    ).toContain(`will be split into about ${estimateParts(size, STORAGE.sizeLimit)} parts`);

    await page.startUpload();
    const sent = page.fileRequests();
    expect(
      sent.map((s) => decodeURIComponent(s.headers['x-filename'] ?? '')),
      'only clip.mov is sent to POST /file; clip.avi is skipped before sending',
    ).toEqual(['clip.mov']);
    expect(sent[0]?.headers['x-file-kind'], 'clip.mov is sent with X-File-Kind: video').toBe('video');
    expect(
      sent.filter((s) => (s.headers['x-filename'] ?? '').includes('avi')).map((s) => s.headers['x-file-kind']),
      'clip.avi never goes out with X-File-Kind',
    ).toEqual([]);
    const aviAfter = page.row('clip.avi').textContent;
    expect(aviAfter, `clip.avi's row says it was skipped; row text: ${aviAfter}`).toContain('Skipped');
  });

  it('shows "Splitting…" while the request runs, then marks the row done once flushes report every part stored', async () => {
    let answer!: (reply: { data: unknown }) => void;
    const pending = new Promise<{ data: unknown }>((resolve) => (answer = resolve));
    const page = await loadPage({
      onFile: () => pending,
      onFlush: () => ({
        data: {
          flushedBatch: {
            messageId: 'm1',
            images: [
              { id: 'q1', name: 'clip (part 1 of 2)', mime: 'video/mp4' },
              { id: 'q2', name: 'clip (part 2 of 2)', mime: 'video/mp4' },
            ],
            ...emptyBatch,
          },
          totals: totals(2, 0, 1),
        },
      }),
    });
    page.addFiles([file('clip.mp4', 1.5 * MiB, 'video/mp4')]);
    await page.startUpload();

    const during = page.row('clip.mp4').textContent;
    expect(during, `while POST /file for an oversized video is in flight the row shows "Splitting…"; row text: ${during}`).toMatch(/Splitting/);

    answer({
      data: {
        status: 'split',
        parts: [
          { id: 'q1', name: 'clip (part 1 of 2)', size: 800_000, mime: 'video/mp4', status: 'staged' },
          { id: 'q2', name: 'clip (part 2 of 2)', size: 700_000, mime: 'video/mp4', status: 'staged' },
        ],
        flushedBatches: [],
        totals: totals(0),
      },
    });
    await settle();

    const li = page.row('clip.mp4');
    expect(li.textContent, `after the reply the row says "Split into 2 parts"; row text: ${li.textContent}`).toContain('Split into 2 parts');
    expect(
      li.classList.contains('is-done'),
      `the final flush stored both part ids (q1, q2), which map back to the clip.mp4 row, so it is done (class is-done); classes: ${li.className}`,
    ).toBe(true);
    const headline = page.el('summary-headline').textContent;
    expect(headline, `the summary counts the 2 parts: "2 files stored in 1 batch"; got ${JSON.stringify(headline)}`).toMatch(/^2 files stored in 1 batch/);
  });
});
