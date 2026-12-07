/*
 * Batch upload flushes where some staged files were already uploaded (dedup spec, "Web page").
 *
 * Shapes these tests expect (src/web/batch.ts):
 *   StoreBatchResult (what deps.storeBatch returns; storeReady's result fits it):
 *     | { status: 'stored'; messageId: string; images: { name; url; mime }[]; galleries; differs; skipped;
 *         repeats: { id: string; name: string; addedTo: string[] }[]; alreadyIn: AlreadyIn[] }
 *     | { status: 'allRepeats'; skipped; repeats: { id; name; addedTo }[]; alreadyIn: AlreadyIn[] }
 *     (repeat `id` is the Ready id, i.e. the staged item id; storeReady's repeats also carry `filename`, which the web
 *      result drops)
 *   AlreadyIn = { gallery: string; name: string; by: string; byYou: boolean }
 *   FlushedBatch (the flush response's flushedBatch and each FileResult.flushedBatches entry):
 *     { messageId: string | null;   // null when every staged file was a repeat
 *       images: { id; name; mime }[];  // newly stored files only
 *       galleries; differs; skipped;
 *       repeats: { id: string; name: string; addedTo: string[] }[];   // id = staged item id
 *       alreadyIn: AlreadyIn[] }
 *   Both StoreBatchResult variants and FlushedBatch also carry `gone`: staged files whose own earlier copy was deleted
 *   during the upload (not in `repeats`). StoreBatchResult.gone is { id, filename }[]; FlushedBatch.gone is { id }[].
 *   batch.flush log: gains `repeats: <count>` (see FLUSH_KEYS in batch-events.test.ts), never filenames or names.
 *   FileResult (POST /file) gains a variant for the file the request handled when its auto-flush reused it:
 *     { status: 'repeat'; id: string; name: string; size: number; mime: string; flushedBatches: FlushedBatch[]; totals }
 *   and, when that file was gone, the existing { status: 'rejected'; filename; reason: GONE_REASON; flushedBatches; totals }.
 *   batch.file logs outcome 'repeat' (no reason) or 'rejected' with reason GONE_REASON for those.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareMedia, type PreparedImage } from '../../src/media/prepare.js';
import { captureEvents } from '../log-capture.js';
import { createServerHarness, type StoredCall } from './server-harness.js';

vi.mock('../../src/media/prepare.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/prepare.js')>();
  return { ...actual, prepareMedia: vi.fn(actual.prepareMedia) };
});

/** A request body whose prepared sha256 comes from `tag`. */
const body = (tag: string) => {
  const buf = Buffer.alloc(2048, 0x20);
  buf.write(tag, 0, 'latin1');
  return buf;
};

const fakePrepared = (tag: string): PreparedImage => ({
  data: Buffer.alloc(1024, 7),
  ext: 'jpg',
  mime: 'image/jpeg',
  sha256: createHash('sha256').update(tag).digest('hex'),
  meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
});

const ALREADY_IN = { gallery: 'Osaka', name: 'Temple', by: 'Max', byYou: false };
const GONE_REASON = 'its earlier copy was deleted during this upload; upload it again';

/**
 * A storeBatch that treats every file named `again-…` as already uploaded (as 'Temple', newly added to Kyoto), every
 * file named `gone-…` as a repeat whose original was deleted meanwhile, and stores the rest, as storeReady would.
 */
const storeBatch = vi.fn(async (input: StoredCall) => {
  const isRepeat = (r: StoredCall['ready'][number]) => r.source.name.startsWith('again-');
  const isGone = (r: StoredCall['ready'][number]) => r.source.name.startsWith('gone-');
  const repeats = input.ready.filter(isRepeat).map((r) => ({ id: r.id, filename: r.source.name, name: 'Temple', addedTo: ['Kyoto'] }));
  const gone = input.ready.filter(isGone).map((r) => ({ id: r.id, filename: r.source.name }));
  const fresh = input.ready.filter((r) => !isRepeat(r) && !isGone(r));
  if (!fresh.length) return { status: 'allRepeats' as const, repeats, alreadyIn: [ALREADY_IN], skipped: [], gone };
  return {
    status: 'stored' as const,
    messageId: 'msg-1',
    images: fresh.map((r) => ({ name: `stored ${r.id}`, url: `https://cdn.example/${r.id}.jpg`, mime: r.prepared.mime })),
    galleries: ['Kyoto'],
    differs: [],
    skipped: [],
    repeats,
    alreadyIn: [ALREADY_IN],
    gone,
  };
});

type Flushed = {
  messageId?: string | null;
  images: { id: string; name: string; mime: string }[];
  galleries: string[];
  differs: unknown[];
  skipped: string[];
  repeats: { id: string; name: string; addedTo: string[] }[];
  alreadyIn: unknown[];
  gone: { id: string }[];
};

type FileJson = { status: string; id?: string; name?: string; reason?: string; flushedBatches?: Flushed[] };

describe('batch flush with files already uploaded', () => {
  const harness = createServerHarness();
  let log: ReturnType<typeof captureEvents>;

  beforeEach(async () => {
    await harness.setup();
    log = captureEvents();
    storeBatch.mockClear();
    vi.mocked(prepareMedia).mockReset();
    vi.mocked(prepareMedia).mockImplementation(async (buf: Buffer) => fakePrepared(buf.subarray(0, 32).toString('latin1').trim()));
  });

  afterEach(async () => {
    log.restore();
    await harness.cleanup();
  });

  /** Posts the files with a 2-file message limit, so the second POST /file flushes both; returns both /file responses. */
  async function postPair(first: string, second: string) {
    const client = await harness.authorizedClient({ depsOverrides: { storeBatch, maxFilesPerMessage: 2 } });
    const runId = await client.startRun(['G1']);
    const a = (await (await client.postFile(runId, first, body(`tag-${first}`))).json()) as FileJson;
    const b = (await (await client.postFile(runId, second, body(`tag-${second}`))).json()) as FileJson;
    return { a, b, client };
  }

  async function stageAndFlush(filenames: string[]) {
    const client = await harness.authorizedClient({ depsOverrides: { storeBatch } });
    const runId = await client.startRun(['G1']);
    const ids: string[] = [];
    for (const name of filenames) {
      const res = await client.postFile(runId, name, body(`tag-${name}`));
      const json = (await res.json()) as { status: string; id: string };
      expect(json.status, `setup: ${name} is staged`).toBe('staged');
      ids.push(json.id);
    }
    const res = await client.postJson('/flush', { runId });
    return { res, ids };
  }

  it('passes repeats and alreadyIn through, keyed by staged item id, with only new files in images', async () => {
    const { res, ids } = await stageAndFlush(['again-Secret.jpg', 'new-Private.jpg']);
    const [againId, newId] = ids as [string, string];
    expect(res.status, 'a final flush where one of two files is a repeat succeeds').toBe(200);
    const { flushedBatch } = (await res.json()) as { flushedBatch: Flushed };

    expect(flushedBatch.messageId, 'the stored part keeps its messageId').toBe('msg-1');
    expect(
      flushedBatch.images,
      `staged [again-Secret.jpg (repeat, id ${againId}), new-Private.jpg (id ${newId})]: images holds only the new file, matched to storeBatch's images[0]`,
    ).toEqual([{ id: newId, name: `stored ${newId}`, mime: 'image/jpeg' }]);
    expect(flushedBatch.repeats, "repeats identifies the repeat by its staged item id (no filename), with storeBatch's name and addedTo").toEqual([
      { id: againId, name: 'Temple', addedTo: ['Kyoto'] },
    ]);
    expect(flushedBatch.alreadyIn, "storeBatch's alreadyIn is passed through unchanged").toEqual([ALREADY_IN]);
    expect(flushedBatch.galleries, 'galleries pass through').toEqual(['Kyoto']);
  });

  it('succeeds when every staged file is a repeat, with no messageId and no images', async () => {
    const { res, ids } = await stageAndFlush(['again-Secret-1.jpg', 'again-Secret-2.jpg']);
    expect(res.status, "a final flush where storeBatch returns status 'allRepeats' succeeds").toBe(200);
    const { flushedBatch } = (await res.json()) as { flushedBatch: Flushed };
    expect(flushedBatch.messageId ?? null, 'nothing was posted, so the flushed batch has no messageId (null)').toBeNull();
    expect(
      { images: flushedBatch.images, galleries: flushedBatch.galleries, differs: flushedBatch.differs, skipped: flushedBatch.skipped },
      'an all-repeat batch has empty images, galleries, differs and skipped arrays (the page iterates them)',
    ).toEqual({ images: [], galleries: [], differs: [], skipped: [] });
    expect(flushedBatch.repeats, 'both staged files are listed as repeats by staged item id, in order').toEqual([
      { id: ids[0], name: 'Temple', addedTo: ['Kyoto'] },
      { id: ids[1], name: 'Temple', addedTo: ['Kyoto'] },
    ]);
    expect(flushedBatch.alreadyIn, 'alreadyIn is passed through').toEqual([ALREADY_IN]);
  });

  it('logs the repeat count on batch.flush and never the filenames or names', async () => {
    await stageAndFlush(['again-Secret.jpg', 'new-Private.jpg']);
    await stageAndFlush(['again-Secret-1.jpg', 'again-Secret-2.jpg']);
    const flushes = log.named('batch.flush');
    expect(
      flushes.map((e) => ({ files: e.files, repeats: e.repeats, ok: e.ok })),
      'batch.flush for [1 repeat + 1 new] then [2 repeats]: files counts every staged file, repeats counts the reused ones',
    ).toEqual([
      { files: 2, repeats: 1, ok: true },
      { files: 2, repeats: 2, ok: true },
    ]);
    for (const line of log.raw()) {
      for (const secret of ['Secret', 'Private', 'Temple']) {
        expect(line.includes(secret), `no log line contains '${secret}' from a filename or global name (line: ${line.slice(0, 160)})`).toBe(false);
      }
    }
  });

  it('passes gone files through by staged item id, apart from repeats and stored images', async () => {
    const { res, ids } = await stageAndFlush(['gone-Secret.jpg', 'new-Private.jpg']);
    const [goneId, newId] = ids as [string, string];
    expect(res.status, 'a final flush with one gone file and one new file succeeds').toBe(200);
    const { flushedBatch } = (await res.json()) as { flushedBatch: Flushed };
    expect(flushedBatch.gone, `storeBatch's gone [gone-Secret.jpg] comes back as gone [{ id: ${goneId} }] (staged item id only, no filename)`).toEqual([{ id: goneId }]);
    expect(flushedBatch.images.map((i) => i.id), 'images holds only the new file').toEqual([newId]);
    expect(flushedBatch.repeats, 'a gone file is not a repeat').toEqual([]);
  });

  it("succeeds when the only staged file is gone, with gone set and repeats empty", async () => {
    const { res, ids } = await stageAndFlush(['gone-Secret.jpg']);
    expect(res.status, "a final flush where storeBatch returns status 'allRepeats' with only gone files succeeds").toBe(200);
    const { flushedBatch } = (await res.json()) as { flushedBatch: Flushed };
    expect(
      { messageId: flushedBatch.messageId ?? null, images: flushedBatch.images, repeats: flushedBatch.repeats, gone: flushedBatch.gone },
      'nothing posted, nothing reused, one gone file by staged item id',
    ).toEqual({ messageId: null, images: [], repeats: [], gone: [{ id: ids[0] }] });
  });

  it("answers POST /file with status 'repeat' and the existing name when that file's auto-flush reused it", async () => {
    const { a, b } = await postPair('new-Private.jpg', 'again-Secret.jpg');
    expect(a.status, 'the first file waits for a second (2-file messages)').toBe('staged');
    expect(
      { status: b.status, id: typeof b.id, name: b.name },
      "the second POST /file flushes both; its own file (again-Secret.jpg) was a repeat, so the response is { status: 'repeat', id, name: 'Temple' } instead of 'stored'",
    ).toEqual({ status: 'repeat', id: 'string', name: 'Temple' });
    expect(b.flushedBatches?.[0]?.repeats.map((r) => r.id), 'the flushed batch lists that same id as the repeat').toEqual([b.id]);

    const files = log.named('batch.file');
    expect(files.map((e) => e.outcome), "batch.file outcomes: 'staged' for the first file, 'repeat' for the reused second file").toEqual(['staged', 'repeat']);
    expect(files[1]!.reason, "a 'repeat' outcome carries no reason").toBeUndefined();
  });

  it("still answers 'stored' when the file that triggered the flush was new, even if an earlier file was a repeat", async () => {
    const { b } = await postPair('again-Secret.jpg', 'new-Private.jpg');
    expect(b.status, "the second POST /file's own file (new-Private.jpg) was newly stored").toBe('stored');
    expect(log.named('batch.file').map((e) => e.outcome), "batch.file outcomes: 'staged' then 'stored'").toEqual(['staged', 'stored']);
  });

  it("answers POST /file with status 'rejected' and the deleted-copy reason when that file was gone", async () => {
    const { b } = await postPair('new-Private.jpg', 'gone-Secret.jpg');
    expect(
      { status: b.status, reason: b.reason },
      "the second POST /file's own file (gone-Secret.jpg) was a repeat whose original was deleted meanwhile: { status: 'rejected', reason: GONE_REASON }",
    ).toEqual({ status: 'rejected', reason: GONE_REASON });
    const goneId = storeBatch.mock.calls[0]![0].ready[1]!.id;
    expect(b.flushedBatches?.[0]?.gone, 'the rejected response still carries the flushed batch, with the gone file by staged item id').toEqual([{ id: goneId }]);
    const files = log.named('batch.file');
    expect(
      files.map((e) => ({ outcome: e.outcome, reason: e.reason })),
      "batch.file: 'staged' for the first file, then 'rejected' with the deleted-copy reason for the gone file",
    ).toEqual([
      { outcome: 'staged', reason: undefined },
      { outcome: 'rejected', reason: GONE_REASON },
    ]);
  });
});
