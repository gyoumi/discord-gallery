import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeKey, type Place } from '../../src/bot/views/storage.js';
import { defaultName } from '../../src/core/names.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { serial } from '../../src/core/serial.js';
import type { Storage } from '../../src/core/storage.js';
import { prepareMedia, Rejected, type PreparedImage } from '../../src/media/prepare.js';
import {
  BatchFlushError,
  flushBatchRun,
  InvalidRunError,
  processBatchFile,
  startBatchRun,
  StorageChangedError,
  type ActiveBatchRun,
  type BatchDeps,
} from '../../src/web/batch.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';

vi.mock('../../src/media/prepare.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/prepare.js')>();
  return { ...actual, prepareMedia: vi.fn(actual.prepareMedia) };
});

type Destination = { storage: Storage; place: Place; sizeLimit: number };
type ReadyEntry = { id: string; source: { name: string; url: string }; prepared: PreparedImage; name?: string };
type StoredCall = {
  userId: string;
  destination: Destination;
  accesses: GalleryAccess[];
  ready: ReadyEntry[];
  caption: string;
};

const DM_DEST: Destination = {
  storage: { kind: 'dm' },
  place: { kind: 'dm' },
  sizeLimit: 20 * 1024 * 1024,
};

const CHANNEL_DEST: Destination = {
  storage: { kind: 'channel', channelId: '999888777666555444', guildId: '111222333444555666' },
  place: { kind: 'channel', channelId: '999888777666555444', guildName: 'Friends' },
  sizeLimit: 50 * 1024 * 1024,
};

/** A small prepared file with a unique hash, standing in for prepareMedia's output so many distinct files are cheap. */
function fakePrepared(tag: string): PreparedImage {
  return {
    data: Buffer.alloc(1024, 7),
    ext: 'jpg',
    mime: 'image/jpeg',
    sha256: createHash('sha256').update(tag).digest('hex'),
    meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
  };
}

async function* toStream(buf: Buffer): AsyncIterable<Uint8Array> {
  yield buf;
}

/** A one-shot body stream that records whether it was read to the end or cancelled, so a replay can be shown not to leave it hanging. */
function trackedStream(buf: Buffer) {
  const state = { ended: false, cancelled: false };
  let sent = false;
  const stream: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (!sent) {
            sent = true;
            return { done: false, value: buf };
          }
          state.ended = true;
          return { done: true, value: undefined };
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          state.cancelled = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { stream, settled: () => state.ended || state.cancelled };
}

describe('batch upload per-file idempotency key (fileKey)', () => {
  let tempBaseDir = '';
  let session: BatchSession;
  let prepareSeq = 0;

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'batch-file-key-test-'));
    session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
    prepareSeq = 0;
    vi.mocked(prepareMedia).mockReset();
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(`file-${++prepareSeq}`));
  });

  afterEach(async () => {
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<BatchDeps> = {}) {
    let dest: Destination = DM_DEST;
    const storedCalls: StoredCall[] = [];
    const deps: BatchDeps = {
      getDestination: vi.fn(async () => dest),
      getTargets: vi.fn(async () => []),
      requireTargets: vi.fn(async () => []),
      storeBatch: vi.fn(async (input: StoredCall) => {
        storedCalls.push(input);
        return {
          messageId: `msg-${storedCalls.length}`,
          images: input.ready.map((r) => ({
            name: r.name ?? defaultName(r.source.name, r.prepared.meta.takenAt),
            url: `https://cdn.example/${r.id}.${r.prepared.ext}`,
            mime: r.prepared.mime,
          })),
          galleries: [],
          differs: [],
          skipped: [],
          status: 'stored' as const,
          repeats: [],
          alreadyIn: [],
          gone: [],
        };
      }),
      refreshAvatar: vi.fn(async () => {}),
      queue: serial(),
      tempBaseDir,
      ...overrides,
    };
    return {
      deps,
      storedCalls,
      setDestination(next: Destination) {
        dest = next;
      },
    };
  }

  const startInput = { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) };
  const activeRun = () => session.activeRun as ActiveBatchRun | null;

  it('replays a staged result for a retried fileKey without preparing, staging or counting the file again, and settles the retry stream', async () => {
    const { deps, storedCalls } = makeDeps();
    const { runId } = await startBatchRun(session, deps, startInput);

    const first = await processBatchFile(session, deps, { runId, filename: 'a.jpg', fileKey: 'key-a', stream: toStream(Buffer.from('a')) });
    expect(first.status, 'first upload with fileKey is staged').toBe('staged');
    const totalsAfterFirst = { ...session.totals };

    const retryBody = trackedStream(Buffer.from('a'));
    const retry = await processBatchFile(session, deps, { runId, filename: 'a.jpg', fileKey: 'key-a', stream: retryBody.stream });

    expect(retry, 'retry with the same fileKey returns the same staged result').toEqual(first);
    expect(prepareMedia, 'prepareMedia is not called again for the retried fileKey').toHaveBeenCalledTimes(1);
    expect(activeRun()?.staged.map((s) => s.id), 'run.staged still holds only the first copy').toEqual([
      first.status !== 'rejected' && first.status !== 'split' ? first.id : '',
    ]);
    expect(session.totals, 'session totals are not changed by the replay').toEqual(totalsAfterFirst);
    expect(retryBody.settled(), "the retry's body stream is drained or cancelled, not left hanging").toBe(true);

    await flushBatchRun(session, deps, runId);
    expect(storedCalls.flatMap((c) => c.ready.map((r) => r.source.name)), 'only one copy is stored at the final flush').toEqual(['a.jpg']);
  });

  it('replays a rejected result for a retried fileKey without preparing again or counting a second rejection', async () => {
    const { deps } = makeDeps();
    const { runId } = await startBatchRun(session, deps, startInput);
    vi.mocked(prepareMedia).mockImplementationOnce(async () => {
      throw new Rejected('not a supported image type (JPEG, PNG, WebP, GIF, HEIC or AVIF)');
    });

    const first = await processBatchFile(session, deps, { runId, filename: 'notes.pdf', fileKey: 'key-pdf', stream: toStream(Buffer.from('%PDF')) });
    expect(first.status, 'first upload is rejected by prepareMedia').toBe('rejected');
    expect(session.totals.rejected, 'one rejection counted').toBe(1);

    const retryBody = trackedStream(Buffer.from('%PDF'));
    const retry = await processBatchFile(session, deps, { runId, filename: 'notes.pdf', fileKey: 'key-pdf', stream: retryBody.stream });

    expect(retry, 'retry with the same fileKey returns the same rejected result').toEqual(first);
    expect(prepareMedia, 'prepareMedia is not called again for the retried fileKey').toHaveBeenCalledTimes(1);
    expect(session.totals.rejected, 'the replayed rejection is not counted twice').toBe(1);
    expect(retryBody.settled(), "the retry's body stream is drained or cancelled, not left hanging").toBe(true);
  });

  it('replays a stored (auto-flushed) result for a retried fileKey without calling storeBatch again or double-counting totals', async () => {
    const { deps, storedCalls } = makeDeps({ maxFilesPerMessage: 2 });
    const { runId } = await startBatchRun(session, deps, startInput);

    await processBatchFile(session, deps, { runId, filename: 'a.jpg', fileKey: 'key-a', stream: toStream(Buffer.from('a')) });
    const first = await processBatchFile(session, deps, { runId, filename: 'b.jpg', fileKey: 'key-b', stream: toStream(Buffer.from('b')) });
    expect(first.status, 'second file fills the batch and is stored by the auto-flush').toBe('stored');
    expect(session.totals, 'totals after the auto-flush').toEqual({ uploaded: 2, rejected: 0, batches: 1, repeats: 0 });

    const retryBody = trackedStream(Buffer.from('b'));
    const retry = await processBatchFile(session, deps, { runId, filename: 'b.jpg', fileKey: 'key-b', stream: retryBody.stream });

    expect(retry, 'retry with the same fileKey returns the same stored result, flushedBatches included').toEqual(first);
    expect(deps.storeBatch, 'storeBatch is not called again for the retried fileKey').toHaveBeenCalledTimes(1);
    expect(prepareMedia, 'prepareMedia is not called again for the retried fileKey').toHaveBeenCalledTimes(2);
    expect(activeRun()?.staged, 'nothing is staged by the replay').toEqual([]);
    expect(session.totals, 'totals are not double-counted by the replay').toEqual({ uploaded: 2, rejected: 0, batches: 1, repeats: 0 });
    expect(retryBody.settled(), "the retry's body stream is drained or cancelled, not left hanging").toBe(true);

    const final = await flushBatchRun(session, deps, runId);
    expect(final.flushedBatch, 'nothing is left to flush at the end of the run').toBeNull();
    expect(storedCalls, 'storeBatch ran exactly once over the whole run').toHaveLength(1);
  });

  it('rethrows an equivalent BatchFlushError for a retried fileKey whose auto-flush failed, without preparing, staging or storing again', async () => {
    let failStore = true;
    const { deps } = makeDeps({ maxFilesPerMessage: 2 });
    const realStore = deps.storeBatch;
    deps.storeBatch = vi.fn(async (input: Parameters<BatchDeps['storeBatch']>[0]) => {
      if (failStore) {
        failStore = false;
        throw new Error('Discord API 500');
      }
      return realStore(input);
    });
    const { runId } = await startBatchRun(session, deps, startInput);

    await processBatchFile(session, deps, { runId, filename: 'a.jpg', fileKey: 'key-a', stream: toStream(Buffer.from('a')) });
    const firstErr = await processBatchFile(session, deps, { runId, filename: 'b.jpg', fileKey: 'key-b', stream: toStream(Buffer.from('b')) }).then(
      () => expect.unreachable('the auto-flush failure must reject with BatchFlushError'),
      (err: unknown) => err,
    );
    expect(firstErr, 'first call throws BatchFlushError').toBeInstanceOf(BatchFlushError);
    const original = firstErr as BatchFlushError;

    const retryBody = trackedStream(Buffer.from('b'));
    const retryErr = await processBatchFile(session, deps, { runId, filename: 'b.jpg', fileKey: 'key-b', stream: retryBody.stream }).then(
      (value) => expect.unreachable(`retrying a fileKey whose auto-flush failed must rethrow BatchFlushError (got ${JSON.stringify(value)})`),
      (err: unknown) => err,
    );

    expect(retryErr, 'retry with the same fileKey throws BatchFlushError').toBeInstanceOf(BatchFlushError);
    expect(
      { failedIds: (retryErr as BatchFlushError).failedIds, status: (retryErr as BatchFlushError).status },
      'replayed BatchFlushError carries the same failedIds and status',
    ).toEqual({ failedIds: original.failedIds, status: original.status });
    expect(deps.storeBatch, 'storeBatch is not called again for the retried fileKey').toHaveBeenCalledTimes(1);
    expect(prepareMedia, 'prepareMedia is not called again for the retried fileKey').toHaveBeenCalledTimes(2);
    expect(activeRun()?.staged, 'the replay stages nothing').toEqual([]);
    expect(retryBody.settled(), "the retry's body stream is drained or cancelled, not left hanging").toBe(true);
  });

  it("does not keep a failed auto-flush's cause (e.g. a Discord error holding the uploaded file buffers) for a retried fileKey", async () => {
    const marker = Buffer.alloc(16, 0xab);
    const storeError = Object.assign(new Error('Discord 500'), { requestBody: { files: [{ data: marker }] } });
    let failStore = true;
    const { deps } = makeDeps({ maxFilesPerMessage: 2 });
    const realStore = deps.storeBatch;
    deps.storeBatch = vi.fn(async (input: Parameters<BatchDeps['storeBatch']>[0]) => {
      if (failStore) {
        failStore = false;
        throw storeError;
      }
      return realStore(input);
    });
    const { runId } = await startBatchRun(session, deps, startInput);

    await processBatchFile(session, deps, { runId, filename: 'a.jpg', fileKey: 'key-a', stream: toStream(Buffer.from('a')) });
    const firstErr = await processBatchFile(session, deps, { runId, filename: 'b.jpg', fileKey: 'key-b', stream: toStream(Buffer.from('b')) }).then(
      () => expect.unreachable('the auto-flush failure must reject with BatchFlushError'),
      (err: unknown) => err,
    );
    expect(firstErr, 'first call throws BatchFlushError').toBeInstanceOf(BatchFlushError);
    const original = firstErr as BatchFlushError;

    // Every object reachable from the remembered entry (own properties, enumerable or not, e.g. Error#cause).
    const reachable = (root: unknown): Set<unknown> => {
      const seen = new Set<unknown>();
      const visit = (value: unknown) => {
        if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return;
        seen.add(value);
        if (ArrayBuffer.isView(value)) return;
        for (const prop of Reflect.ownKeys(value as object)) visit(Reflect.get(value as object, prop));
      };
      visit(root);
      return seen;
    };
    const remembered = reachable(session.fileOutcomes.get('key-b'));
    expect(remembered.size, 'the session remembers an outcome for key-b').toBeGreaterThan(0);
    expect(remembered.has(storeError), "the remembered outcome does not reference storeBatch's error").toBe(false);
    expect(remembered.has(marker), "the remembered outcome does not reference the error's file buffers").toBe(false);

    const retryErr = await processBatchFile(session, deps, { runId, filename: 'b.jpg', fileKey: 'key-b', stream: toStream(Buffer.from('b')) }).then(
      (value) => expect.unreachable(`retrying a fileKey whose auto-flush failed must rethrow BatchFlushError (got ${JSON.stringify(value)})`),
      (err: unknown) => err,
    );
    expect(retryErr, 'retry with the same fileKey throws BatchFlushError').toBeInstanceOf(BatchFlushError);
    const replayed = retryErr as BatchFlushError;
    expect(
      { message: replayed.message, status: replayed.status, failedIds: replayed.failedIds, savedCount: replayed.savedCount },
      'replayed BatchFlushError carries the same message, status, failedIds and savedCount',
    ).toEqual({ message: original.message, status: original.status, failedIds: original.failedIds, savedCount: original.savedCount });
    expect(replayed.cause, 'replayed BatchFlushError has no cause').toBeUndefined();
    expect(deps.storeBatch, 'storeBatch is not called again for the retried fileKey').toHaveBeenCalledTimes(1);
  });

  it('does not remember InvalidRunError or StorageChangedError outcomes, so a retry with the same fileKey is processed normally', async () => {
    const { deps, setDestination } = makeDeps({ maxFilesPerMessage: 2 });
    const { runId } = await startBatchRun(session, deps, startInput);

    await expect(
      processBatchFile(session, deps, { runId: `${runId}-wrong`, filename: 'x.jpg', fileKey: 'key-x', stream: toStream(Buffer.from('x')) }),
      'a mismatched runId throws InvalidRunError',
    ).rejects.toThrow(InvalidRunError);
    const afterInvalid = await processBatchFile(session, deps, { runId, filename: 'x.jpg', fileKey: 'key-x', stream: toStream(Buffer.from('x')) });
    expect(afterInvalid.status, 'the same fileKey on the real run is processed and staged, not replayed as InvalidRunError').toBe('staged');

    setDestination(CHANNEL_DEST);
    await expect(
      processBatchFile(session, deps, { runId, filename: 'y.jpg', fileKey: 'key-y', stream: toStream(Buffer.from('y')) }),
      'the auto-flush after a storage change throws StorageChangedError',
    ).rejects.toThrow(StorageChangedError);
    await expect(
      processBatchFile(session, deps, { runId, filename: 'y.jpg', fileKey: 'key-y', stream: toStream(Buffer.from('y')) }),
      'retrying the same fileKey is processed against the now-ended run (InvalidRunError), not replayed as StorageChangedError',
    ).rejects.toThrow(InvalidRunError);
  });

  it("replays run A's remembered fileKey outcome after run B takes over with replaceRunId, but still rejects a new key for run A", async () => {
    const { deps } = makeDeps({ maxFilesPerMessage: 2 });
    const { runId: runA } = await startBatchRun(session, deps, startInput);

    await processBatchFile(session, deps, { runId: runA, filename: 'a.jpg', fileKey: 'key-a', stream: toStream(Buffer.from('a')) });
    const first = await processBatchFile(session, deps, { runId: runA, filename: 'b.jpg', fileKey: 'key-b', stream: toStream(Buffer.from('b')) });
    expect(first.status, "run A's second file fills the batch and is stored by the auto-flush").toBe('stored');
    expect(first.status !== 'rejected' && first.flushedBatches, "run A's stored result carries the auto-flushed batch").toHaveLength(1);

    // The client lost the reply to key-b, timed out, and took the link over with a new run.
    const { runId: runB } = await startBatchRun(session, deps, { ...startInput, replaceRunId: runA });
    expect(session.activeRun?.runId, 'run B replaced run A').toBe(runB);

    const retryBody = trackedStream(Buffer.from('b'));
    const retry = await processBatchFile(session, deps, { runId: runA, filename: 'b.jpg', fileKey: 'key-b', stream: retryBody.stream }).then(
      (value) => value,
      (err: unknown) => expect.unreachable(`retrying run A's key-b after run B took over must replay, not throw (got ${String(err)})`),
    );
    expect(retry, "the retry returns run A's remembered stored result, same flushedBatches").toEqual(first);
    expect(deps.storeBatch, 'storeBatch is not called again by the replay').toHaveBeenCalledTimes(1);
    expect(prepareMedia, 'prepareMedia is not called again by the replay').toHaveBeenCalledTimes(2);
    expect(retryBody.settled(), "the retry's body stream is drained or cancelled, not left hanging").toBe(true);
    expect(session.activeRun?.runId, 'run B stays active after the run A replay').toBe(runB);
    expect(activeRun()?.staged, 'the replay stages nothing into run B').toEqual([]);

    await expect(
      processBatchFile(session, deps, { runId: runA, filename: 'c.jpg', fileKey: 'key-c', stream: toStream(Buffer.from('c')) }),
      'a new fileKey for the replaced run A still throws InvalidRunError',
    ).rejects.toThrow(InvalidRunError);
    expect(prepareMedia, 'the new key for run A is not prepared').toHaveBeenCalledTimes(2);
  });

  it('does not replay a remembered fileKey for a different runId: the key is processed for the active run, or rejected as not active', async () => {
    const { deps } = makeDeps({ maxFilesPerMessage: 2 });
    const { runId: runA } = await startBatchRun(session, deps, startInput);

    const firstA = await processBatchFile(session, deps, { runId: runA, filename: 'k.jpg', fileKey: 'key-k', stream: toStream(Buffer.from('k')) });
    expect(firstA.status, "run A's key-k is staged").toBe('staged');

    await expect(
      processBatchFile(session, deps, { runId: `${runA}-other`, filename: 'k.jpg', fileKey: 'key-k', stream: toStream(Buffer.from('k')) }),
      "key-k under an unknown runId is rejected as not active, not replayed from run A",
    ).rejects.toThrow(InvalidRunError);

    const { runId: runB } = await startBatchRun(session, deps, { ...startInput, replaceRunId: runA });
    const underB = await processBatchFile(session, deps, { runId: runB, filename: 'k.jpg', fileKey: 'key-k', stream: toStream(Buffer.from('k')) });
    expect(underB.status, "key-k under run B is processed and staged into run B, not replayed from run A").toBe('staged');
    expect(underB.status !== 'rejected' && underB.status !== 'split' && underB.id, "run B's key-k gets its own image id").not.toBe(firstA.status !== 'rejected' && firstA.status !== 'split' && firstA.id);
    expect(prepareMedia, "key-k under run B is prepared afresh").toHaveBeenCalledTimes(2);
    expect(activeRun()?.staged.map((s) => s.id), "run B's staged list holds run B's key-k file").toEqual([
      underB.status !== 'rejected' && underB.status !== 'split' ? underB.id : '',
    ]);
  });

  it('remembers only the most recent 20 fileKeys per run, so the first key is processed afresh after 21 more distinct keys', async () => {
    const { deps } = makeDeps({ maxFilesPerMessage: 100 });
    const { runId } = await startBatchRun(session, deps, startInput);

    const firstResults: Awaited<ReturnType<typeof processBatchFile>>[] = [];
    for (let i = 0; i <= 21; i++) {
      const result = await processBatchFile(session, deps, { runId, filename: `f${i}.jpg`, fileKey: `key-${i}`, stream: toStream(Buffer.from(`${i}`)) });
      expect(result.status, `file ${i} with key-${i} is staged`).toBe('staged');
      firstResults.push(result);
    }
    expect(prepareMedia, '22 distinct keys each prepared once').toHaveBeenCalledTimes(22);

    // key-2 .. key-21 are the 20 most recent keys.
    const recent = await processBatchFile(session, deps, { runId, filename: 'f2.jpg', fileKey: 'key-2', stream: toStream(Buffer.from('2')) });
    expect(recent, 'key-2 (still among the 20 most recent keys) is replayed').toEqual(firstResults[2]);
    expect(prepareMedia, 'replaying key-2 does not prepare again').toHaveBeenCalledTimes(22);

    const oldest = await processBatchFile(session, deps, { runId, filename: 'f0.jpg', fileKey: 'key-0', stream: toStream(Buffer.from('0')) });
    expect(prepareMedia, 'key-0 (evicted after 21 more distinct keys) is prepared afresh').toHaveBeenCalledTimes(23);
    expect(oldest.status, 'key-0 processed afresh is staged again').toBe('staged');
    expect(oldest.status !== 'rejected' && oldest.status !== 'split' && oldest.id, 'key-0 processed afresh gets a new image id').not.toBe(
      firstResults[0]!.status !== 'rejected' && firstResults[0]!.status !== 'split' && firstResults[0]!.id,
    );

    const second = await processBatchFile(session, deps, { runId, filename: 'f1.jpg', fileKey: 'key-1', stream: toStream(Buffer.from('1')) });
    expect(prepareMedia, 'key-1 (21st most recent before the retries) is also forgotten: only 20 keys are kept').toHaveBeenCalledTimes(24);
    expect(second.status, 'key-1 processed afresh is staged again').toBe('staged');
  });
});
