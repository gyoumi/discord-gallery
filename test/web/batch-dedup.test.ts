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
 *   batch.flush log: gains `repeats: <count>` (see FLUSH_KEYS in batch-events.test.ts), never filenames or names.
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

/**
 * A storeBatch that treats every file named `again-…` as already uploaded (as 'Temple', newly added to Kyoto) and
 * stores the rest, as storeReady would after its own-repeat lookup.
 */
const storeBatch = vi.fn(async (input: StoredCall) => {
  const isRepeat = (r: StoredCall['ready'][number]) => r.source.name.startsWith('again-');
  const repeats = input.ready.filter(isRepeat).map((r) => ({ id: r.id, filename: r.source.name, name: 'Temple', addedTo: ['Kyoto'] }));
  const fresh = input.ready.filter((r) => !isRepeat(r));
  if (!fresh.length) return { status: 'allRepeats' as const, repeats, alreadyIn: [ALREADY_IN], skipped: [] };
  return {
    status: 'stored' as const,
    messageId: 'msg-1',
    images: fresh.map((r) => ({ name: `stored ${r.id}`, url: `https://cdn.example/${r.id}.jpg`, mime: r.prepared.mime })),
    galleries: ['Kyoto'],
    differs: [],
    skipped: [],
    repeats,
    alreadyIn: [ALREADY_IN],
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
};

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
});
