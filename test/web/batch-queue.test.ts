import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeKey, type Place } from '../../src/bot/views/storage.js';
import { formatSize } from '../../src/bot/views/upload.js';
import { defaultName } from '../../src/core/names.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { serial } from '../../src/core/serial.js';
import type { Storage } from '../../src/core/storage.js';
import { prepareMedia, type PreparedImage } from '../../src/media/prepare.js';
import {
  flushBatchRun,
  processBatchFile,
  startBatchRun,
  WEB_FLUSH_BYTES,
  type ActiveBatchRun,
  type BatchDeps,
} from '../../src/web/batch.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';

vi.mock('../../src/media/prepare.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/prepare.js')>();
  return { ...actual, prepareMedia: vi.fn(actual.prepareMedia) };
});

const actualPrepare = await vi.importActual<typeof import('../../src/media/prepare.js')>('../../src/media/prepare.js');

type Destination = { storage: Storage; place: Place; sizeLimit: number };
type ReadyEntry = { id: string; source: { name: string; url: string }; prepared: PreparedImage; name?: string };
type StoredCall = {
  userId: string;
  destination: Destination;
  accesses: GalleryAccess[];
  ready: ReadyEntry[];
  caption: string;
};

const MiB = 1024 * 1024;

const DM_DEST: Destination = {
  storage: { kind: 'dm' },
  place: { kind: 'dm' },
  sizeLimit: 20 * MiB,
};

const CHANNEL_DEST: Destination = {
  storage: { kind: 'channel', channelId: '999888777666555444', guildId: '111222333444555666' },
  place: { kind: 'channel', channelId: '999888777666555444', guildName: 'Friends' },
  sizeLimit: 50 * MiB,
};

async function* toStream(buf: Buffer, chunkSize = 8 * 1024): AsyncIterable<Uint8Array> {
  for (let i = 0; i < buf.length; i += chunkSize) {
    yield buf.subarray(i, Math.min(i + chunkSize, buf.length));
  }
}

async function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ kind: 'resolved'; value: T } | { kind: 'rejected'; error: unknown } | { kind: 'timeout' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ kind: 'resolved' as const, value }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A prepared file of exactly `size` bytes, standing in for prepareMedia's output so byte thresholds can be hit cheaply. */
function fakePrepared(size: number, tag: string): PreparedImage {
  return {
    data: Buffer.alloc(size, 7),
    ext: 'jpg',
    mime: 'image/jpeg',
    sha256: createHash('sha256').update(tag).digest('hex'),
    meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
  };
}

/** A deps.queue whose tasks don't start until `open()` is called; tracks whether a task is running inside it. */
function gatedQueue() {
  const runSerial = serial();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const state = { depth: 0, entered: 0 };
  const queue = <T>(fn: () => Promise<T>): Promise<T> =>
    gate.then(() =>
      runSerial(async () => {
        state.entered += 1;
        state.depth += 1;
        try {
          return await fn();
        } finally {
          state.depth -= 1;
        }
      }),
    );
  return { queue, open, state };
}

let jpegBytes: Buffer;

beforeAll(async () => {
  jpegBytes = await sharp({ create: { width: 48, height: 32, channels: 3, background: { r: 200, g: 90, b: 30 } } })
    .jpeg({ quality: 90 })
    .toBuffer();
});

describe('batch upload receiving and byte thresholds', () => {
  let tempBaseDir = '';
  let session: BatchSession;

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'batch-queue-test-'));
    session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
    vi.mocked(prepareMedia).mockReset();
    vi.mocked(prepareMedia).mockImplementation(actualPrepare.prepareMedia);
  });

  afterEach(async () => {
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<BatchDeps> = {}) {
    let dest: Destination = DM_DEST;
    const storedCalls: StoredCall[] = [];
    const runSerial = serial();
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
      queue: runSerial,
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

  /** Runs files of the given prepared sizes through one run with default deps, then final-flushes; returns each message's file sizes. */
  async function messagesFor(sizes: number[], sizeLimit = 500 * MiB) {
    const bigLimit: Destination = { ...CHANNEL_DEST, sizeLimit };
    const { deps, storedCalls, setDestination } = makeDeps();
    expect(deps.maxUploadBytes, 'deps leave maxUploadBytes unset, so the WEB_FLUSH_BYTES default applies').toBeUndefined();
    expect(deps.maxFilesPerMessage, 'deps leave maxFilesPerMessage unset, so the 10-file default applies').toBeUndefined();
    setDestination(bigLimit);

    let seq = 0;
    vi.mocked(prepareMedia).mockImplementation(async () => {
      const size = sizes[seq]!;
      seq += 1;
      return fakePrepared(size, `file-${seq}`);
    });

    const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(bigLimit.place) });
    const results = [];
    for (let i = 0; i < sizes.length; i++) {
      results.push(await processBatchFile(session, deps, { runId, filename: `f${i + 1}.mov`, stream: toStream(Buffer.from(`body-${i}`)) }));
    }
    await flushBatchRun(session, deps, runId);
    return {
      results,
      messages: storedCalls.map((call) => call.ready.map((r) => r.prepared.data.length)),
      names: storedCalls.map((call) => call.ready.map((r) => r.source.name)),
    };
  }

  it('exports WEB_FLUSH_BYTES as 25 MiB', () => {
    expect(WEB_FLUSH_BYTES, 'the default per-message byte threshold for web flushes is 25 MiB').toBe(25 * MiB);
  });

  it('with default deps, sends 10 small files as one message', async () => {
    const { results, messages } = await messagesFor(Array.from({ length: 10 }, () => 100 * 1024));
    expect(results.map((r) => r.status), 'ten 100 KiB files: nine staged, the tenth fills the message and is stored').toEqual([
      ...Array.from({ length: 9 }, () => 'staged'),
      'stored',
    ]);
    expect(messages.map((m) => m.length), 'ten 100 KiB files make exactly one 10-file message').toEqual([10]);
  });

  it('with default deps, splits files totalling more than 25 MiB into messages of at most 25 MiB', { timeout: 30_000 }, async () => {
    const { messages } = await messagesFor(Array.from({ length: 6 }, () => 10 * MiB));
    expect(messages.map((m) => m.length), 'six 10 MiB files (60 MiB) make three 2-file messages of 20 MiB').toEqual([2, 2, 2]);
    for (const [i, m] of messages.entries()) {
      const total = m.reduce((a, b) => a + b, 0);
      expect(total, `message ${i + 1} holds ${total} bytes, at most 25 MiB`).toBeLessThanOrEqual(25 * MiB);
    }
  });

  it('with default deps, sends a single file over 25 MiB (but under sizeLimit) alone in its message', { timeout: 30_000 }, async () => {
    const { results, messages, names } = await messagesFor([30 * MiB, 1 * MiB, 30 * MiB, 1 * MiB]);
    expect(results[0]!.status, 'a 30 MiB first file reaches the 25 MiB threshold on its own and is stored at once').toBe('stored');
    expect(messages, '30, 1, 30 and 1 MiB files go out as four messages, each 30 MiB file alone').toEqual([
      [30 * MiB],
      [1 * MiB],
      [30 * MiB],
      [1 * MiB],
    ]);
    expect(names, 'messages keep upload order').toEqual([['f1.mov'], ['f2.mov'], ['f3.mov'], ['f4.mov']]);
  });

  it('rejects the pending file when a byte-limit pre-flush reports a lower sizeLimit it exceeds, still storing the pre-flushed batch', async () => {
    const boosted: Destination = { ...CHANNEL_DEST, sizeLimit: 50 * MiB };
    const downgraded: Destination = { ...CHANNEL_DEST, sizeLimit: 10 * MiB };
    // 1 MiB + 15 MiB crosses the byte threshold (pre-flush), but 15 MiB alone does not (no post-stage flush).
    const { deps, storedCalls, setDestination } = makeDeps({ maxUploadBytes: 15.5 * MiB });
    setDestination(boosted);

    const sizes = [1 * MiB, 15 * MiB];
    let seq = 0;
    vi.mocked(prepareMedia).mockImplementation(async () => {
      const size = sizes[seq]!;
      seq += 1;
      return fakePrepared(size, `file-${seq}`);
    });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(boosted.place),
    });
    const tempDir = session.activeRun!.tempDir;

    const small = await processBatchFile(session, deps, { runId, filename: 'small.jpg', stream: toStream(Buffer.from('a')) });
    expect(small.status, '1 MiB file staged under the 50 MiB limit').toBe('staged');

    // The channel loses its boost; the next file's pre-flush is the first to see the new 10 MiB limit.
    setDestination(downgraded);

    const pending = await processBatchFile(session, deps, { runId, filename: 'pending.mov', stream: toStream(Buffer.from('b')) });
    expect(pending, '15 MiB pending file is rejected once the pre-flush reveals the 10 MiB limit').toMatchObject({
      status: 'rejected',
      filename: 'pending.mov',
    });
    if (pending.status === 'rejected') {
      expect(pending.reason, 'rejection names the new lower limit').toContain(`over the ${formatSize(downgraded.sizeLimit)} limit`);
    }

    expect(storedCalls, 'the pre-flushed batch was still stored').toHaveLength(1);
    expect(storedCalls[0]!.ready.map((r) => r.source.name), 'pre-flushed batch holds only the small file').toEqual(['small.jpg']);
    expect(session.activeRun?.staged, 'rejected pending file is not staged').toEqual([]);
    expect(session.activeRun?.stagedBytes, 'stagedBytes stays 0').toBe(0);
    expect(await readdir(tempDir), "rejected pending file's temp file removed").toEqual([]);
    expect(session.totals, 'totals: 1 uploaded in 1 batch, 1 rejected').toEqual({ uploaded: 1, rejected: 1, batches: 1, repeats: 0 });

    const final = await flushBatchRun(session, deps, runId);
    expect(final.flushedBatch, 'nothing left to flush at the end of the run').toBeNull();
    expect(storedCalls, 'the over-limit file is never stored').toHaveLength(1);
  });

  it('does not flush a second time in the same request after a pre-flush, even when the pending file alone reaches maxUploadBytes', async () => {
    // 1 MiB + 4 MiB crosses the 4 MiB threshold (pre-flush), and the 4 MiB pending file alone also reaches it.
    const { deps, storedCalls } = makeDeps({ maxUploadBytes: 4 * MiB });

    const sizes = [1 * MiB, 4 * MiB];
    let seq = 0;
    vi.mocked(prepareMedia).mockImplementation(async () => {
      const size = sizes[seq]!;
      seq += 1;
      return fakePrepared(size, `file-${seq}`);
    });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    const small = await processBatchFile(session, deps, { runId, filename: 'small.jpg', stream: toStream(Buffer.from('a')) });
    expect(small.status, '1 MiB file staged under the 4 MiB threshold').toBe('staged');
    expect(storedCalls, 'nothing stored after the first file').toHaveLength(0);

    const pending = await processBatchFile(session, deps, { runId, filename: 'pending.mov', stream: toStream(Buffer.from('b')) });
    expect(pending.status, 'pending file stays staged after the pre-flush').toBe('staged');
    if (pending.status !== 'rejected' && pending.status !== 'split') {
      expect(pending.flushedBatches, 'exactly one batch flushed in this request (the pre-flush)').toHaveLength(1);
      expect((session.activeRun as ActiveBatchRun | null)?.staged.map((s) => s.id), 'run.staged holds only the pending file').toEqual([pending.id]);
    }
    expect(storedCalls, 'storeBatch called once for this request').toHaveLength(1);
    expect(storedCalls[0]!.ready.map((r) => r.source.name), 'the one stored batch is the pre-flushed small file').toEqual(['small.jpg']);

    const final = await flushBatchRun(session, deps, runId);
    expect(final.flushedBatch?.images, 'final flush stores the still-staged pending file').toHaveLength(1);
    expect(storedCalls[1]!.ready.map((r) => r.source.name), 'final batch holds the pending file').toEqual(['pending.mov']);
  });

  it('receives the whole body before entering deps.queue, prepares and stores only inside it, and leaves no received temp files', async () => {
    const gated = gatedQueue();
    const prepareDepths: number[] = [];
    vi.mocked(prepareMedia).mockImplementation(async (buf, opts) => {
      prepareDepths.push(gated.state.depth);
      return actualPrepare.prepareMedia(buf, opts);
    });
    const storeDepths: number[] = [];
    const { deps, storedCalls } = makeDeps({ queue: gated.queue });
    const store = deps.storeBatch;
    deps.storeBatch = vi.fn(async (input: Parameters<BatchDeps['storeBatch']>[0]) => {
      storeDepths.push(gated.state.depth);
      return store(input);
    });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    const tempDir = session.activeRun!.tempDir;

    let pulled = 0;
    let ended = false;
    async function* trackedStream(buf: Buffer): AsyncIterable<Uint8Array> {
      const third = Math.ceil(buf.length / 3);
      for (let i = 0; i < buf.length; i += third) {
        pulled += 1;
        yield buf.subarray(i, Math.min(i + third, buf.length));
      }
      ended = true;
    }

    const upload = processBatchFile(session, deps, {
      runId,
      filename: 'gated.jpg',
      contentType: 'image/jpeg',
      stream: trackedStream(jpegBytes),
    });

    await vi.waitFor(
      () => {
        expect(ended, 'request body fully received while deps.queue is still blocked').toBe(true);
      },
      { timeout: 1_000 },
    );
    expect(pulled, 'all 3 body chunks pulled before the queue opened').toBe(3);
    expect(gated.state.entered, 'no deps.queue task has started yet').toBe(0);
    expect(prepareMedia, 'prepareMedia waits for deps.queue').not.toHaveBeenCalled();

    gated.open();
    const result = await upload;
    expect(result.status, 'file stages once the queue opens').toBe('staged');
    expect(prepareDepths, 'prepareMedia ran inside deps.queue').toEqual([1]);

    const stagedId = result.status !== 'rejected' && result.status !== 'split' ? result.id : '';
    expect(await readdir(tempDir), 'only the staged prepared file remains in the run tempDir').toEqual([`${stagedId}.jpg`]);
    expect(await readdir(tempBaseDir), 'no received temp files left beside the run tempDir').toEqual([basename(tempDir)]);

    const pdf = Buffer.from('%PDF-1.7 not a photo or video');
    const rejected = await processBatchFile(session, deps, { runId, filename: 'notes.pdf', stream: toStream(pdf) });
    expect(rejected.status, 'unsupported file rejected').toBe('rejected');
    expect(await readdir(tempDir), 'rejected file leaves no temp files behind').toEqual([`${stagedId}.jpg`]);
    expect(await readdir(tempBaseDir), 'rejected file leaves no received temp files beside the run tempDir').toEqual([basename(tempDir)]);

    await flushBatchRun(session, deps, runId);
    expect(storedCalls, 'staged file stored on flush').toHaveLength(1);
    expect(storeDepths, 'storeBatch ran inside deps.queue').toEqual([1]);
  });

  it('stops an in-flight body receive promptly when the session is closed, removing the received temp file and letting cleanup finish', async () => {
    const cleaned: BatchSession[] = [];
    const store = createSessionStore({
      onCleanup: (s: BatchSession) => {
        cleaned.push(s);
      },
    });
    const closing = store.create({ userId: 'u1', displayName: 'Olive' });
    const { deps } = makeDeps();
    const { runId } = await startBatchRun(closing, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    const tempDir = closing.activeRun!.tempDir;

    // A slow upload: one chunk arrives, then the client goes quiet without ending the body.
    const body = new PassThrough();
    body.write(jpegBytes.subarray(0, 1024));
    const upload = processBatchFile(closing, deps, { runId, filename: 'slow.jpg', contentType: 'image/jpeg', stream: body });
    await vi.waitFor(
      async () => {
        expect((await readdir(tempDir)).some((name) => name.startsWith('received-')), 'the body is being received into a received-* temp file').toBe(true);
      },
      { timeout: 1_000 },
    );

    try {
      const closed = store.close(closing);
      const outcome = await settleWithin(upload, 1_000);
      expect(outcome.kind, 'processBatchFile settles within 1 s of store.close (well under the 60 s idle timeout)').not.toBe('timeout');
      expect(body.destroyed, 'the in-flight body stream is destroyed when the session closes').toBe(true);

      const cleanup = await settleWithin(closed, 1_000);
      expect(cleanup.kind, 'store.close resolves promptly once the receive stops').toBe('resolved');
      expect(cleaned, 'onCleanup ran for the closed session').toEqual([closing]);
      expect(await readdir(tempBaseDir), 'the run tempDir and its received-* temp file are both gone').toEqual([]);
    } finally {
      // Without the fix the receive would wait out the 60 s idle timer; end it so nothing leaks into later tests.
      body.destroy();
      await settleWithin(upload, 1_000);
    }
  });

  it.each([
    ['an async iterable', (chunks: Buffer[]): AsyncIterable<Uint8Array> => (async function* () { yield* chunks; })()],
    [
      'a Node stream',
      (chunks: Buffer[]): AsyncIterable<Uint8Array> => {
        const body = new PassThrough();
        for (const chunk of chunks) body.write(chunk);
        body.end();
        return body;
      },
    ],
  ])('calls input.onProgress for every received body chunk of %s, before the file is prepared and staged', async (_kind, makeStream) => {
    const { deps } = makeDeps();
    const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });

    const onProgress = vi.fn();
    let progressAtPrepare: number | null = null;
    vi.mocked(prepareMedia).mockImplementation(async (buf, opts) => {
      progressAtPrepare = onProgress.mock.calls.length;
      return actualPrepare.prepareMedia(buf, opts);
    });

    const third = Math.ceil(jpegBytes.length / 3);
    const chunks = [0, 1, 2].map((i) => jpegBytes.subarray(i * third, Math.min((i + 1) * third, jpegBytes.length)));
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'progress.jpg',
      contentType: 'image/jpeg',
      stream: makeStream(chunks),
      onProgress,
    });

    expect(result.status, 'the 3-chunk file is staged').toBe('staged');
    expect(onProgress.mock.calls.length, 'onProgress is called once per received chunk (3 chunks), so the session idle deadline can be extended while the body arrives').toBeGreaterThanOrEqual(3);
    expect(progressAtPrepare, 'all 3 onProgress calls happened while receiving, before prepareMedia/staging ran').toBeGreaterThanOrEqual(3);

    await flushBatchRun(session, deps, runId);
  });

  it('rejects over-limit and empty bodies without waiting on a blocked deps.queue', async () => {
    const gated = gatedQueue();
    const { deps, setDestination } = makeDeps({ queue: gated.queue });
    const smallLimit: Destination = { ...DM_DEST, sizeLimit: 15_000 };
    setDestination(smallLimit);

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    const tempDir = session.activeRun!.tempDir;

    const overLimit = await settleWithin(
      processBatchFile(session, deps, {
        runId,
        filename: 'too-big.jpg',
        contentLength: null,
        stream: toStream(Buffer.alloc(smallLimit.sizeLimit + 8_192, 0xaa), 4_096),
      }),
      1_000,
    );
    expect(overLimit.kind, 'over-limit body is rejected while deps.queue is blocked').toBe('resolved');
    if (overLimit.kind === 'resolved') {
      expect(overLimit.value, 'over-limit body rejected').toMatchObject({ status: 'rejected', filename: 'too-big.jpg' });
      if (overLimit.value.status === 'rejected') {
        expect(overLimit.value.reason, 'over-limit rejection reason').toMatch(/over the .+ limit/);
      }
    }

    const empty = await settleWithin(
      processBatchFile(session, deps, { runId, filename: 'empty.jpg', stream: toStream(Buffer.alloc(0)) }),
      1_000,
    );
    expect(empty.kind, 'empty body is rejected while deps.queue is blocked').toBe('resolved');
    if (empty.kind === 'resolved') {
      expect(empty.value, 'empty body rejected').toMatchObject({ status: 'rejected', filename: 'empty.jpg', reason: 'file is empty' });
    }

    expect(gated.state.entered, 'rejections never entered deps.queue').toBe(0);
    expect(prepareMedia, 'prepareMedia never ran for rejected bodies').not.toHaveBeenCalled();
    expect(await readdir(tempDir), 'rejected bodies leave no temp files').toEqual([]);
    expect(await readdir(tempBaseDir), 'rejected bodies leave no received temp files beside the run tempDir').toEqual([basename(tempDir)]);
    expect(session.totals.rejected, 'both rejections counted').toBe(2);

    gated.open();
    await flushBatchRun(session, deps, runId);
  });
});
