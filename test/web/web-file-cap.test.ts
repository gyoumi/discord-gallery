import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeKey, shortPlace } from '../../src/bot/views/storage.js';
import { formatSize } from '../../src/bot/views/upload.js';
import { defaultName } from '../../src/core/names.js';
import { serial } from '../../src/core/serial.js';
import { prepareMedia, type PreparedImage } from '../../src/media/prepare.js';
import {
  flushBatchRun,
  processBatchFile,
  startBatchRun,
  StorageChangedError,
  WEB_MAX_FILE_BYTES,
  type ActiveBatchRun,
  type BatchDeps,
  type FileResult,
} from '../../src/web/batch.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';
import { createServerHarness, DM_DEST, type Destination, type StoredCall } from './server-harness.js';

vi.mock('../../src/media/prepare.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/prepare.js')>();
  return { ...actual, prepareMedia: vi.fn(actual.prepareMedia) };
});

const MiB = 1024 * 1024;
const KiB = 1024;

/**
 * The spec's cap. Expected texts are built from the exported WEB_MAX_FILE_BYTES; until it exists, fall back to the spec
 * value so the other tests still fail on behaviour rather than on "NaN KB" text. The first test checks the export itself.
 */
const CAP: number = (WEB_MAX_FILE_BYTES as number | undefined) ?? 50 * MiB;

/** A level-3 boosted channel: Discord allows 100 MiB per file, above the web page's 50 MiB cap. */
const BOOSTED_100: Destination = {
  storage: { kind: 'channel', channelId: '999888777666555444', guildId: '111222333444555666' },
  place: { kind: 'channel', channelId: '999888777666555444', guildName: 'Friends' },
  sizeLimit: 100 * MiB,
};
/** The same channel at level 2: exactly 50 MiB per file, so the cap is not what bites. */
const BOOSTED_50: Destination = { ...BOOSTED_100, sizeLimit: 50 * MiB };
/** The same channel unboosted. */
const CHANNEL_20: Destination = { ...BOOSTED_100, sizeLimit: 20 * MiB };

/** The new wording for a too-big file when the 50 MiB cap is the binding limit. */
function capReason(sizePrefix?: number): string {
  const tail = `over the ${formatSize(CAP)} limit for the upload page; use /upload for bigger files`;
  return sizePrefix === undefined ? tail : `${formatSize(sizePrefix)}, ${tail}`;
}

/** The unchanged wording for a too-big file when the destination's own limit (at most 50 MiB) is the binding limit. */
function ownLimitReason(dest: Destination, sizePrefix?: number): string {
  const tail = `over the ${formatSize(dest.sizeLimit)} limit for ${shortPlace(dest.place)}`;
  return sizePrefix === undefined ? tail : `${formatSize(sizePrefix)}, ${tail}`;
}

/** A prepared file of exactly `size` bytes, standing in for prepareMedia's output so big sizes are cheap. */
function fakePrepared(size: number, tag: string): PreparedImage {
  return {
    data: Buffer.alloc(size, 7),
    ext: 'jpg',
    mime: 'image/jpeg',
    sha256: createHash('sha256').update(tag).digest('hex'),
    meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
  };
}

/** Yields `total` bytes in `chunk`-sized pieces without holding them all in memory at once. */
async function* zeros(total: number, chunk = 1 * MiB): AsyncIterable<Uint8Array> {
  const piece = new Uint8Array(chunk).fill(0x20);
  for (let sent = 0; sent < total; sent += chunk) yield piece.subarray(0, Math.min(chunk, total - sent));
}

/** The active run's sizeLimit (sessions.ts types activeRun loosely; batch.ts's ActiveBatchRun has sizeLimit). */
function runSizeLimit(session: BatchSession): number | undefined {
  return (session.activeRun as ActiveBatchRun | null)?.sizeLimit;
}

/** Describes a FileResult for assertion messages: its status plus the reason if rejected. */
function show(result: FileResult): string {
  return result.status === 'rejected' ? `rejected with reason ${JSON.stringify(result.reason)}` : `${result.status} (size ${result.size})`;
}

describe('web upload page per-file cap (WEB_MAX_FILE_BYTES)', () => {
  let tempBaseDir = '';
  let session: BatchSession;

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'web-file-cap-test-'));
    session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
    vi.mocked(prepareMedia).mockReset();
    // Every file prepares to a small fake unless a test says otherwise; each call gets a distinct hash.
    let seq = 0;
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(10 * KiB, `small-${++seq}`));
  });

  afterEach(async () => {
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  function makeDeps(initial: Destination, overrides: Partial<BatchDeps> = {}) {
    let dest = initial;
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

  async function startOn(dest: Destination, overrides: Partial<BatchDeps> = {}) {
    const made = makeDeps(dest, overrides);
    const { runId } = await startBatchRun(session, made.deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(dest.place) });
    return { ...made, runId };
  }

  it('exports WEB_MAX_FILE_BYTES from src/web/batch.ts as 50 MiB (52428800 bytes)', () => {
    expect(
      WEB_MAX_FILE_BYTES,
      `src/web/batch.ts must export WEB_MAX_FILE_BYTES = 50 * 1024 * 1024 (52428800); got ${String(WEB_MAX_FILE_BYTES)}`,
    ).toBe(50 * MiB);
  });

  it('startBatchRun caps the run sizeLimit at 50 MiB on a 100 MiB destination, and keeps 20 MiB and 50 MiB destinations as they are', async () => {
    for (const [dest, expected] of [
      [BOOSTED_100, 50 * MiB],
      [BOOSTED_50, 50 * MiB],
      [DM_DEST, 20 * MiB],
    ] as const) {
      const { deps } = makeDeps(dest);
      await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(dest.place), replaceRunId: session.activeRun?.runId });
      expect(
        runSizeLimit(session),
        `startBatchRun on a destination with sizeLimit ${dest.sizeLimit} (${formatSize(dest.sizeLimit)}) must set run.sizeLimit to min(sizeLimit, 50 MiB) = ${expected}; got ${String(runSizeLimit(session))}`,
      ).toBe(expected);
    }
    expect(BOOSTED_100.sizeLimit, 'capping never mutates the destination object getDestination returned (still 100 MiB)').toBe(100 * MiB);
  });

  it('rejects by Content-Length a 60 MiB file on a 100 MiB destination with "<size>, over the 50 MB limit for the upload page; use /upload for bigger files", without preparing it', async () => {
    const { deps, runId } = await startOn(BOOSTED_100);
    const declared = 60 * MiB;
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'big.mp4',
      contentType: 'video/mp4',
      contentLength: declared,
      stream: zeros(64 * KiB),
    });
    expect(
      result,
      `a file declaring Content-Length 60 MiB on a 100 MiB destination is over the web page's 50 MiB cap and must be rejected with reason ${JSON.stringify(capReason(declared))}; got ${show(result)}`,
    ).toMatchObject({ status: 'rejected', reason: capReason(declared) });
    expect(prepareMedia, 'a file rejected by its Content-Length is never prepared').not.toHaveBeenCalled();
  });

  it('rejects by Content-Length a file one byte over 50 MiB on a 100 MiB destination, and accepts one of exactly 50 MiB', async () => {
    const { deps, runId } = await startOn(BOOSTED_100, { maxUploadBytes: 1000 * MiB });
    const over = await processBatchFile(session, deps, {
      runId,
      filename: 'over.mp4',
      contentType: 'video/mp4',
      contentLength: 50 * MiB + 1,
      stream: zeros(64 * KiB),
    });
    expect(
      over,
      `Content-Length 50 MiB + 1 byte on a 100 MiB destination must be rejected with reason ${JSON.stringify(capReason(50 * MiB + 1))}; got ${show(over)}`,
    ).toMatchObject({ status: 'rejected', reason: capReason(50 * MiB + 1) });

    const exact = await processBatchFile(session, deps, {
      runId,
      filename: 'exact.jpg',
      contentType: 'image/jpeg',
      contentLength: 50 * MiB,
      stream: zeros(64 * KiB),
    });
    expect(exact.status, `Content-Length exactly 50 MiB on a 100 MiB destination is within the cap and must be staged; got ${show(exact)}`).toBe('staged');
  });

  it('rejects a body streamed past 50 MiB with no Content-Length on a 100 MiB destination with "over the 50 MB limit for the upload page; use /upload for bigger files"', { timeout: 30_000 }, async () => {
    const { deps, runId } = await startOn(BOOSTED_100);
    const tempDir = session.activeRun!.tempDir;
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'streamed.mp4',
      contentType: 'video/mp4',
      stream: zeros(51 * MiB),
    });
    expect(
      result,
      `a 51 MiB body with no Content-Length on a 100 MiB destination passes the 50 MiB cap while receiving and must be rejected with reason ${JSON.stringify(capReason())}; got ${show(result)}`,
    ).toMatchObject({ status: 'rejected', reason: capReason() });
    expect(prepareMedia, 'a body rejected while receiving is never prepared').not.toHaveBeenCalled();
    expect(await readdir(tempDir), 'the partly received body is removed from the run directory').toEqual([]);
  });

  it('rejects after cleaning a file that prepares to 51 MiB on a 100 MiB destination with "<size>, over the 50 MB limit for the upload page; use /upload for bigger files", and asks prepareMedia for maxBytes 50 MiB', async () => {
    const { deps, runId } = await startOn(BOOSTED_100);
    const preparedSize = 51 * MiB;
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(preparedSize, 'cleaned-big'));
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'cleaned.jpg',
      contentType: 'image/jpeg',
      stream: zeros(64 * KiB),
    });
    expect(
      vi.mocked(prepareMedia).mock.calls[0]?.[1],
      `prepareMedia is called with the run's capped sizeLimit as maxBytes on a 100 MiB destination: expected { maxBytes: ${50 * MiB} }`,
    ).toEqual({ maxBytes: 50 * MiB });
    expect(
      result,
      `a 64 KiB upload whose cleaned output is 51 MiB, on a 100 MiB destination, must be rejected with reason ${JSON.stringify(capReason(preparedSize))}; got ${show(result)}`,
    ).toMatchObject({ status: 'rejected', reason: capReason(preparedSize) });
  });

  it('keeps the existing wording on a 20 MiB destination (Content-Length, streamed, and after cleaning)', { timeout: 30_000 }, async () => {
    const { deps, runId } = await startOn(DM_DEST);
    const declared = await processBatchFile(session, deps, {
      runId,
      filename: 'declared.mp4',
      contentType: 'video/mp4',
      contentLength: 21 * MiB,
      stream: zeros(64 * KiB),
    });
    expect(
      declared,
      `Content-Length 21 MiB on a 20 MiB destination keeps the old reason ${JSON.stringify(ownLimitReason(DM_DEST, 21 * MiB))}; got ${show(declared)}`,
    ).toMatchObject({ status: 'rejected', reason: ownLimitReason(DM_DEST, 21 * MiB) });

    const streamed = await processBatchFile(session, deps, {
      runId,
      filename: 'streamed.mp4',
      contentType: 'video/mp4',
      stream: zeros(21 * MiB),
    });
    expect(
      streamed,
      `a 21 MiB body with no Content-Length on a 20 MiB destination keeps the old reason ${JSON.stringify(ownLimitReason(DM_DEST))}; got ${show(streamed)}`,
    ).toMatchObject({ status: 'rejected', reason: ownLimitReason(DM_DEST) });

    const preparedSize = 20 * MiB + 1;
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(preparedSize, 'dm-cleaned-big'));
    const cleaned = await processBatchFile(session, deps, {
      runId,
      filename: 'cleaned.jpg',
      contentType: 'image/jpeg',
      stream: zeros(64 * KiB),
    });
    expect(
      cleaned,
      `a file whose cleaned output is 20 MiB + 1 byte on a 20 MiB destination keeps the old reason ${JSON.stringify(ownLimitReason(DM_DEST, preparedSize))}; got ${show(cleaned)}`,
    ).toMatchObject({ status: 'rejected', reason: ownLimitReason(DM_DEST, preparedSize) });
  });

  it('keeps the existing wording on a destination whose own limit is exactly 50 MiB (the cap is not what bites)', async () => {
    const { deps, runId } = await startOn(BOOSTED_50);
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'declared.mp4',
      contentType: 'video/mp4',
      contentLength: 51 * MiB,
      stream: zeros(64 * KiB),
    });
    expect(
      result,
      `Content-Length 51 MiB on a 50 MiB destination keeps the old reason ${JSON.stringify(ownLimitReason(BOOSTED_50, 51 * MiB))}, not the upload-page wording; got ${show(result)}`,
    ).toMatchObject({ status: 'rejected', reason: ownLimitReason(BOOSTED_50, 51 * MiB) });
  });

  it('stages a 40 MiB file on a 100 MiB destination and the final flush stores it without a "limit dropped" StorageChangedError', async () => {
    const { deps, runId, storedCalls } = await startOn(BOOSTED_100, { maxUploadBytes: 1000 * MiB });
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(40 * MiB, 'forty'));
    const staged = await processBatchFile(session, deps, {
      runId,
      filename: 'forty.mp4',
      contentType: 'video/mp4',
      contentLength: 40 * MiB,
      stream: zeros(40 * MiB),
    });
    expect(staged.status, `a 40 MiB file on a 100 MiB destination is under the 50 MiB cap and must be staged; got ${show(staged)}`).toBe('staged');

    let thrown: unknown = null;
    await flushBatchRun(session, deps, runId).catch((err: unknown) => {
      thrown = err;
    });
    expect(
      thrown instanceof StorageChangedError ? `StorageChangedError: ${thrown.message}` : thrown,
      'flushing a staged 40 MiB file while the destination is still 100 MiB must not throw (the cap alone is not a "limit dropped")',
    ).toBeNull();
    expect(storedCalls.map((c) => c.ready.map((r) => r.prepared.data.length)), 'the final flush stores one message holding the 40 MiB file').toEqual([
      [40 * MiB],
    ]);
  });

  it('auto-flushes a 40 MiB file on a 100 MiB destination (default 25 MiB threshold) and leaves run.sizeLimit at the capped 50 MiB', async () => {
    const { deps, runId, storedCalls } = await startOn(BOOSTED_100);
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(40 * MiB, 'forty-auto'));
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'forty.mp4',
      contentType: 'video/mp4',
      contentLength: 40 * MiB,
      stream: zeros(40 * MiB),
    });
    expect(result.status, `a 40 MiB file on a 100 MiB destination is over the 25 MiB flush threshold and must be stored at once; got ${show(result)}`).toBe('stored');
    expect(storedCalls, 'one message stored').toHaveLength(1);
    expect(
      runSizeLimit(session),
      `after a flush re-reads the 100 MiB destination, run.sizeLimit must be refreshed to the capped 50 MiB (${50 * MiB}); got ${String(runSizeLimit(session))}`,
    ).toBe(50 * MiB);
  });

  it('when a 50 MiB channel is boosted to 100 MiB mid-run, the flush refreshes run.sizeLimit to the capped 50 MiB, so a later 60 MiB file is still rejected with the upload-page wording', async () => {
    const { deps, runId, setDestination } = await startOn(BOOSTED_50, { maxFilesPerMessage: 1 });
    setDestination(BOOSTED_100);
    const first = await processBatchFile(session, deps, { runId, filename: 'a.jpg', contentType: 'image/jpeg', stream: zeros(64 * KiB) });
    expect(first.status, `with maxFilesPerMessage 1 the first file is stored at once (a flush that re-reads the now-100 MiB destination); got ${show(first)}`).toBe('stored');
    expect(
      runSizeLimit(session),
      `the flush re-read a 100 MiB destination, so run.sizeLimit must become min(100 MiB, 50 MiB) = ${50 * MiB}; got ${String(runSizeLimit(session))}`,
    ).toBe(50 * MiB);

    const later = await processBatchFile(session, deps, {
      runId,
      filename: 'later.mp4',
      contentType: 'video/mp4',
      contentLength: 60 * MiB,
      stream: zeros(64 * KiB),
    });
    expect(
      later,
      `Content-Length 60 MiB after the channel was boosted to 100 MiB must be rejected with reason ${JSON.stringify(capReason(60 * MiB))}; got ${show(later)}`,
    ).toMatchObject({ status: 'rejected', reason: capReason(60 * MiB) });
  });

  it('still throws the "limit dropped" StorageChangedError when a 100 MiB channel drops to 20 MiB under a staged 40 MiB file', async () => {
    const { deps, runId, storedCalls, setDestination } = await startOn(BOOSTED_100, { maxUploadBytes: 1000 * MiB });
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(40 * MiB, 'forty-drop'));
    const staged = await processBatchFile(session, deps, {
      runId,
      filename: 'forty.mp4',
      contentType: 'video/mp4',
      stream: zeros(40 * MiB),
    });
    expect(staged.status, `a 40 MiB file on a 100 MiB destination must be staged; got ${show(staged)}`).toBe('staged');
    setDestination(CHANNEL_20);

    let thrown: unknown = null;
    await flushBatchRun(session, deps, runId).catch((err: unknown) => {
      thrown = err;
    });
    expect(thrown, 'the channel really dropped to 20 MiB, below the staged 40 MiB file, so the flush throws StorageChangedError').toBeInstanceOf(
      StorageChangedError,
    );
    expect(storedCalls, 'nothing is stored after the limit really dropped').toHaveLength(0);
  });
});

describe('web upload page per-file cap over HTTP', () => {
  const harness = createServerHarness();

  beforeEach(async () => {
    await harness.setup();
    vi.mocked(prepareMedia).mockReset();
    let seq = 0;
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(10 * KiB, `http-small-${++seq}`));
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('GET /state reports storage.sizeLimit as 50 MiB for a 100 MiB destination, and unchanged for 50 MiB and 20 MiB destinations', async () => {
    for (const [dest, expected] of [
      [BOOSTED_100, 50 * MiB],
      [BOOSTED_50, 50 * MiB],
      [DM_DEST, 20 * MiB],
    ] as const) {
      const { getState } = await harness.authorizedClient({ dest });
      const res = await getState();
      expect(res.status, 'GET /state succeeds').toBe(200);
      const body = (await res.json()) as { storage: { sizeLimit: number } };
      expect(
        body.storage.sizeLimit,
        `GET /state for a destination with sizeLimit ${dest.sizeLimit} must report storage.sizeLimit = min(sizeLimit, 50 MiB) = ${expected}; got ${body.storage.sizeLimit}`,
      ).toBe(expected);
    }
  });

  it('POST /start with a stale storage key answers 409 STORAGE_CHANGED whose storage.sizeLimit is capped to 50 MiB for a 100 MiB destination', async () => {
    const { postJson } = await harness.authorizedClient({ dest: BOOSTED_100 });
    const res = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(res.status, 'a stale storagePlaceKey gives 409').toBe(409);
    const body = (await res.json()) as { code: string; storage: { sizeLimit: number } };
    expect(body.code, 'the 409 is STORAGE_CHANGED').toBe('STORAGE_CHANGED');
    expect(
      body.storage.sizeLimit,
      `the 409 STORAGE_CHANGED storage (built by formatStorage) for a 100 MiB destination must report sizeLimit ${50 * MiB}; got ${body.storage.sizeLimit}`,
    ).toBe(50 * MiB);
  });

  it('POST /file with a chunked 51 MiB body (no Content-Length) on a 100 MiB destination is rejected with "over the 50 MB limit for the upload page; use /upload for bigger files"', { timeout: 30_000 }, async () => {
    const { startRun, api, authHeaders } = await harness.authorizedClient({ dest: BOOSTED_100 });
    const runId = await startRun();
    const chunk = new Uint8Array(1 * MiB).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 51) return controller.close();
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const res = await fetch(`${api}/file`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Run-Id': runId, 'X-Filename': 'big.mov', 'Content-Type': 'video/quicktime' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    expect(res.status, 'POST /file answers 200 with a rejected result').toBe(200);
    const json = (await res.json()) as { status: string; reason?: string };
    expect(
      json,
      `a 51 MiB chunked body on a 100 MiB destination must be rejected with reason ${JSON.stringify(capReason())}; got ${JSON.stringify(json)}`,
    ).toMatchObject({ status: 'rejected', reason: capReason() });
  });

  it('POST /file with a 40 MiB body on a 100 MiB destination is stored (auto-flush) and POST /flush then answers 200, with no 409 STORAGE_CHANGED', { timeout: 30_000 }, async () => {
    const { startRun, postFile, postJson, storedCalls } = await harness.authorizedClient({ dest: BOOSTED_100 });
    vi.mocked(prepareMedia).mockImplementation(async () => fakePrepared(40 * MiB, 'http-forty'));
    const runId = await startRun();
    const res = await postFile(runId, 'forty.mov', Buffer.alloc(40 * MiB, 0x20));
    const json = (await res.json()) as { status: string; reason?: string; code?: string; error?: string };
    expect(res.status, `POST /file of 40 MiB on a 100 MiB destination answers 200; got ${res.status} ${JSON.stringify(json)}`).toBe(200);
    expect(json.status, `a 40 MiB file is under the 50 MiB cap and over the 25 MiB flush threshold, so it is stored at once; got ${JSON.stringify(json)}`).toBe('stored');
    const flush = await postJson('/flush', { runId });
    expect(flush.status, `the final POST /flush answers 200, not 409 "limit dropped"; got ${flush.status} ${await flush.clone().text()}`).toBe(200);
    expect(storedCalls, 'one message stored').toHaveLength(1);
  });
});
