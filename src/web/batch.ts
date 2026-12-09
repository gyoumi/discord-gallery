import { randomBytes } from 'node:crypto';
import type { WriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import type { Destination, Ready } from '../bot/upload.js';
import { placeKey, shortPlace } from '../bot/views/storage.js';
import { formatSize, GONE_REASON, MAX_FILES_PER_MESSAGE, type AlreadyIn, type Gone } from '../bot/views/upload.js';
import { Denied } from '../core/errors.js';
import { cleanCaption, cleanName } from '../core/names.js';
import type { GalleryAccess } from '../core/permissions.js';
import { newImageId } from '../core/uploads.js';
import { prepareMedia, Rejected, type PreparedImage } from '../media/prepare.js';
import { describeJpegStructure, type JpegStructure } from '../media/strip.js';
import { describeError, logEvent, logExt } from '../ops/log.js';
import { mb, memorySnapshot, rssSteps } from '../ops/memory.js';
import { TEMP_DIR_PREFIX, type BatchSession, type BatchTotals } from './sessions.js';

/**
 * Default staged-bytes threshold for one web flush. @discordjs/rest needs each file as a Buffer and the multipart send
 * copies them again: a 100 MiB send measured about 380 MB of RSS growth on the 512 MB VM, 25 MiB about 50 MB. A single
 * file over the threshold is still sent, alone in its message.
 */
export const WEB_FLUSH_BYTES = 25 * 1024 * 1024;

/**
 * Per-file cap for the web page, below the 100 MiB a level 3 server allows: a single send costs several times its size
 * in memory on the 512 MB VM. /upload keeps the destination's full limit.
 */
export const WEB_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** The web page's per-file limit for `dest`, and the "over ..." text that names whichever limit binds. */
export function webLimit(dest: Destination): { sizeLimit: number; overLimit: string } {
  if (dest.sizeLimit > WEB_MAX_FILE_BYTES) {
    return {
      sizeLimit: WEB_MAX_FILE_BYTES,
      overLimit: `over the ${formatSize(WEB_MAX_FILE_BYTES)} limit for the upload page; use /upload for bigger files`,
    };
  }
  return { sizeLimit: dest.sizeLimit, overLimit: `over the ${formatSize(dest.sizeLimit)} limit for ${shortPlace(dest.place)}` };
}

export type StoredBatchItem = {
  id: string;
  name: string;
  mime: string;
};

/** A staged file the uploader had already stored, by its staged item id, filed under its existing name. */
export type BatchRepeat = { id: string; name: string; addedTo: string[] };

export type FlushedBatch = {
  /** Null when every file was already uploaded, so nothing was posted. */
  messageId: string | null;
  /** Newly stored files only. */
  images: StoredBatchItem[];
  galleries: string[];
  differs: { gallery: string; image: number; name: string }[];
  skipped: string[];
  repeats: BatchRepeat[];
  /** Repeats whose earlier copy was deleted during the upload: not uploaded (`GONE_REASON`). */
  gone: { id: string }[];
  alreadyIn: AlreadyIn[];
};

/** What `storeReady` returns; `images` holds only newly stored files, in staged order. */
export type StoreBatchResult =
  | {
      status: 'stored';
      messageId: string;
      images: { name: string; url: string; mime: string }[];
      galleries: string[];
      differs: { gallery: string; image: number; name: string }[];
      repeats: (BatchRepeat & { filename?: string })[];
      gone: Gone[];
      alreadyIn: AlreadyIn[];
      skipped: string[];
    }
  | {
      status: 'allRepeats';
      repeats: (BatchRepeat & { filename?: string })[];
      gone: Gone[];
      alreadyIn: AlreadyIn[];
      skipped: string[];
    };

export type BatchDeps = {
  getDestination(userId: string): Promise<Destination>;
  getTargets(userId: string): Promise<{ id: string; name: string }[]>;
  requireTargets(userId: string, galleryIds: string[]): Promise<GalleryAccess[]>;
  storeBatch(input: {
    userId: string;
    destination: Destination;
    accesses: GalleryAccess[];
    ready: Ready[];
    caption: string;
  }): Promise<StoreBatchResult>;
  refreshAvatar(userId: string): void | Promise<void>;
  queue<T>(fn: () => Promise<T>): Promise<T>;
  maxFilesPerMessage?: number;
  maxUploadBytes?: number;
  tempBaseDir?: string;
};

type StagedFile = {
  id: string;
  tempPath: string;
  originalFilename: string;
  ext: string;
  mime: string;
  size: number;
  sha256: string;
  meta: PreparedImage['meta'];
  customName?: string;
};

export type ActiveBatchRun = {
  runId: string;
  tempDir: string;
  accesses: GalleryAccess[];
  caption: string;
  storagePlaceKey: string;
  /** The web page's capped per-file limit (see webLimit). */
  sizeLimit: number;
  /** Rejection text for a file over sizeLimit, e.g. "over the 20 MB limit for DMs". */
  overLimit: string;
  staged: StagedFile[];
  stagedBytes: number;
  seenHashes: Map<string, number>;
  acceptedSeq: number;
  savedCount: number;
};

/** What a keyed POST /file ended with: a result to send again, or a failed auto-flush to report again. */
export type FileOutcome =
  | { kind: 'result'; result: FileResult }
  // Plain data only: the error's cause (e.g. a Discord HTTPError) can hold the uploaded file buffers.
  | { kind: 'flushFailed'; message: string; status: number; failedIds: string[]; savedCount: number };

export type FileResult =
  | {
      status: 'rejected';
      filename: string;
      reason: string;
      repeat?: boolean;
      /** Set when a pre-flush stored earlier files before this one was rejected. */
      flushedBatches?: FlushedBatch[];
      totals: BatchTotals;
    }
  | {
      status: 'staged' | 'stored';
      id: string;
      size: number;
      mime: string;
      flushedBatches: FlushedBatch[];
      totals: BatchTotals;
    }
  | {
      /** Already uploaded before: the flush this file triggered filed the existing image, under `name`, instead. */
      status: 'repeat';
      id: string;
      name: string;
      size: number;
      mime: string;
      flushedBatches: FlushedBatch[];
      totals: BatchTotals;
    };

export class StorageChangedError extends Error {
  override name = 'StorageChangedError';
  readonly current: Destination;
  readonly savedCount: number;

  constructor(message: string, current: Destination, savedCount: number) {
    super(message);
    this.current = current;
    this.savedCount = savedCount;
  }
}

/** How many recent final-flush results each session keeps for retried POST /flush. */
const MAX_SAVED_FINAL_FLUSHES = 5;

/** How many recent file-key outcomes each session keeps (across runs) for retried POST /file. */
const MAX_SAVED_FILE_OUTCOMES = 20;

export class InvalidRunError extends Error {
  override name = 'InvalidRunError';
}

export class ActiveRunConflictError extends Error {
  override name = 'ActiveRunConflictError';
  readonly activeRunId: string;

  constructor(activeRunId: string) {
    super('Another upload from this link is still running.');
    this.activeRunId = activeRunId;
  }
}

export type FinalFlushResult = { flushedBatch: FlushedBatch | null; totals: BatchTotals };

export class BatchFlushError extends Error {
  override name = 'BatchFlushError';
  readonly failedIds: string[];
  readonly savedCount: number;
  readonly status: number;

  constructor(message: string, opts: { failedIds: string[]; savedCount: number; status: number; cause?: unknown }) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.failedIds = opts.failedIds;
    this.savedCount = opts.savedCount;
    this.status = opts.status;
  }
}

const STREAM_IDLE_TIMEOUT_MS = 60_000;

type NodeReadableLike = AsyncIterable<Buffer | Uint8Array> & {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  resume(): unknown;
  pause?(): unknown;
  destroy?(err?: Error): unknown;
  destroyed?: boolean;
  errored?: Error | null;
  readableEnded?: boolean;
  complete?: boolean;
};

function isFullRun(run: BatchSession['activeRun']): run is ActiveBatchRun {
  return run !== null && typeof (run as Partial<ActiveBatchRun>).runId === 'string' && Array.isArray((run as Partial<ActiveBatchRun>).staged);
}

function optionalCleanName(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return cleanName(raw);
  } catch (error) {
    if (error instanceof Denied) return undefined;
    throw error;
  }
}

function isIncomingMessage(stream: unknown): stream is IncomingMessage {
  return typeof stream === 'object' && stream !== null && 'httpVersion' in stream && 'headers' in stream;
}

function isNodeReadable(stream: unknown): stream is NodeReadableLike {
  return (
    typeof stream === 'object' &&
    stream !== null &&
    typeof (stream as Partial<NodeReadableLike>).on === 'function' &&
    typeof (stream as Partial<NodeReadableLike>).off === 'function' &&
    typeof (stream as Partial<NodeReadableLike>).resume === 'function'
  );
}

async function cancelStream(stream: AsyncIterable<Buffer | Uint8Array>): Promise<void> {
  if ('on' in stream && typeof stream.on === 'function') {
    (stream as unknown as NodeJS.EventEmitter).on('error', () => {});
  }
  if (isIncomingMessage(stream)) {
    stream.resume();
    return;
  }
  if ('destroy' in stream && typeof (stream as { destroy?: unknown }).destroy === 'function') {
    (stream as { destroy(): void }).destroy();
    return;
  }
  if ('resume' in stream && typeof (stream as { resume?: unknown }).resume === 'function') {
    (stream as { resume(): void }).resume();
    return;
  }
  const iter = stream[Symbol.asyncIterator]();
  if (typeof iter.return === 'function') {
    await iter.return().catch(() => {});
  }
}

type Received = { kind: 'received'; bytes: number } | { kind: 'tooBig'; bytes: number } | { kind: 'empty' };

/** Bytes counted from a body; once past the limit counting stops, so `bytes` is how far it got. */
type ReceiveCount = { bytes: number; overLimit: boolean };

const receiveAborted = () => new InvalidRunError('Batch upload run is not active.');

/**
 * Streams the request body into `path` without buffering it in memory. Past `maxBytes` it stops writing (a Node
 * stream keeps draining so the client still gets the JSON response). `path` is removed unless the result is 'received'.
 * When `signal` aborts (the session was revoked) the body stream is destroyed and this rejects with InvalidRunError.
 */
async function receiveToFile(
  stream: AsyncIterable<Buffer | Uint8Array>,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  onProgress?: () => void,
): Promise<Received> {
  if (signal.aborted) {
    if (isNodeReadable(stream)) {
      stream.on('error', () => {});
      stream.destroy?.();
    } else {
      await cancelStream(stream);
    }
    throw receiveAborted();
  }
  const out = (await open(path, 'wx')).createWriteStream();
  try {
    const { bytes, overLimit } = isNodeReadable(stream)
      ? await receiveEvents(stream, out, maxBytes, signal, onProgress)
      : await receiveIterable(stream, out, maxBytes, signal, onProgress);
    if (!overLimit && bytes > 0) return { kind: 'received', bytes };
    out.destroy();
    await rm(path, { force: true });
    return overLimit ? { kind: 'tooBig', bytes } : { kind: 'empty' };
  } catch (err) {
    out.destroy();
    await rm(path, { force: true }).catch(() => {});
    throw err;
  }
}

/** Writes an async iterable into `out` and counts its bytes, stopping once they pass `maxBytes`. */
async function receiveIterable(
  stream: AsyncIterable<Buffer | Uint8Array>,
  out: WriteStream,
  maxBytes: number,
  signal: AbortSignal,
  onProgress?: () => void,
): Promise<ReceiveCount> {
  if (signal.aborted) throw receiveAborted();
  let total = 0;
  let overLimit = false;
  const piped = pipeline(async function* () {
    for await (const raw of stream) {
      if (signal.aborted) return;
      onProgress?.();
      total += raw.length;
      if (total > maxBytes) {
        overLimit = true;
        return;
      }
      yield raw;
    }
  }, out);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      piped.catch(() => {});
      void cancelStream(stream);
      reject(receiveAborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([piped, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
  return { bytes: total, overLimit };
}

/** Writes a Node request into `out` and counts its bytes, stopping once they pass `maxBytes`. */
async function receiveEvents(
  stream: NodeReadableLike,
  out: WriteStream,
  maxBytes: number,
  signal: AbortSignal,
  onProgress?: () => void,
): Promise<ReceiveCount> {
  const hasComplete = typeof (stream as Partial<IncomingMessage>).complete === 'boolean';
  if (signal.aborted) {
    stream.on('error', () => {});
    stream.destroy?.();
    throw receiveAborted();
  }
  if (stream.errored) {
    throw stream.errored;
  }
  if (stream.destroyed || (hasComplete && stream.readableEnded && !stream.complete)) {
    throw new Error('Request stream closed before body was received.');
  }

  return new Promise<ReceiveCount>((resolve, reject) => {
    let total = 0;
    let done = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const stop = () => {
      done = true;
      cleanup();
    };
    const fail = (err: Error) => {
      if (done) return;
      stop();
      reject(err);
    };

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (done) return;
        const err = new Error('Timed out waiting for upload data.');
        stop();
        stream.on('error', () => {});
        stream.destroy?.(err);
        reject(err);
      }, STREAM_IDLE_TIMEOUT_MS);
      idleTimer.unref();
    };

    const onData = (raw: Buffer | Uint8Array | string) => {
      if (done) return;
      resetIdleTimer();
      onProgress?.();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > maxBytes) {
        stop();
        // Keep draining without writing so HTTP clients finish sending cleanly and receive the JSON response.
        stream.on('error', () => {});
        stream.resume();
        resolve({ bytes: total, overLimit: true });
        return;
      }
      if (!out.write(chunk)) stream.pause?.();
    };
    const onDrain = () => {
      if (!done) stream.resume();
    };
    const onEnd = () => {
      if (done) return;
      stop();
      if (hasComplete && !stream.complete) {
        reject(new Error('Request aborted before body completed.'));
        return;
      }
      out.end();
      finished(out).then(() => resolve({ bytes: total, overLimit: false }), reject);
    };
    const onAborted = () => fail(new Error('Request aborted before body completed.'));
    const onSignalAbort = () => {
      if (done) return;
      stop();
      stream.on('error', () => {});
      stream.destroy?.();
      reject(receiveAborted());
    };
    const onClose = () => {
      const premature = hasComplete ? !stream.complete : !stream.readableEnded;
      if (premature) fail(new Error('Request closed before body completed.'));
    };
    const onWriteError = (err: Error) => {
      if (done) return;
      stop();
      stream.on('error', () => {});
      stream.resume();
      reject(err);
    };
    const cleanup = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', fail);
      stream.off('aborted', onAborted);
      stream.off('close', onClose);
      out.off('drain', onDrain);
      signal.removeEventListener('abort', onSignalAbort);
    };

    // Left attached after cleanup so a late write error on the destroyed file stream is never unhandled.
    out.on('error', onWriteError);
    out.on('drain', onDrain);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', fail);
    stream.on('aborted', onAborted);
    stream.on('close', onClose);
    signal.addEventListener('abort', onSignalAbort, { once: true });
    resetIdleTimer();
  });
}

const shortId = (id: string) => id.slice(0, 8);

const roundMs = (since: number) => Math.round(performance.now() - since);

/** `final` marks the end-of-run flush, for the `batch.flush` log. */
async function flushStaged(session: BatchSession, deps: BatchDeps, run: ActiveBatchRun, final: boolean): Promise<FlushedBatch> {
  return deps.queue(async () => {
    if (session.closed || session.activeRun !== run) {
      throw new InvalidRunError('Batch upload run is not active.');
    }

    const items = [...run.staged];
    const started = performance.now();
    const before = memorySnapshot();
    const logFlush = (repeats: number, error?: string) => {
      const after = memorySnapshot();
      logEvent('batch.flush', {
        session: shortId(session.id),
        run: shortId(run.runId),
        files: items.length,
        repeats,
        bytes: mb(items.reduce((sum, item) => sum + item.size, 0)),
        ms: roundMs(started),
        ok: error === undefined,
        final,
        rssBeforeMb: before.rssMb,
        rssAfterMb: after.rssMb,
        availBeforeMb: before.availMb,
        availAfterMb: after.availMb,
        error,
      });
    };
    const ready: Ready[] = [];
    let stored: StoreBatchResult;
    try {
      const dest = await deps.getDestination(session.userId);
      if (session.closed || session.activeRun !== run) {
        throw new InvalidRunError('Batch upload run is not active.');
      }

      const placeChanged = placeKey(dest.place) !== run.storagePlaceKey;
      const limit = webLimit(dest);
      const limitExceeded = items.some((s) => s.size > limit.sizeLimit);
      if (placeChanged || limitExceeded) {
        await rm(run.tempDir, { recursive: true, force: true }).catch(() => {});
        if (session.activeRun === run) session.activeRun = null;
        const message = placeChanged
          ? `Your storage changed to ${shortPlace(dest.place)} during this upload. Reload storage info to upload remaining files there.`
          : `The file size limit for ${shortPlace(dest.place)} dropped to ${formatSize(limit.sizeLimit)} during this upload. Reload storage info to upload remaining files.`;
        throw new StorageChangedError(message, dest, run.savedCount);
      }
      run.sizeLimit = limit.sizeLimit;
      run.overLimit = limit.overLimit;

      // Logged before the files are read and sent, so a crash mid-send still shows which step was running.
      logEvent('batch.flush.start', {
        session: shortId(session.id),
        run: shortId(run.runId),
        files: items.length,
        bytes: mb(items.reduce((sum, item) => sum + item.size, 0)),
        final,
        rssMb: before.rssMb,
        availMb: before.availMb,
      });

      for (const item of items) {
        const data = await readFile(item.tempPath);
        ready.push({
          id: item.id,
          source: { name: item.originalFilename, url: '' },
          prepared: {
            data,
            ext: item.ext,
            mime: item.mime,
            sha256: item.sha256,
            meta: item.meta,
          },
          ...(item.customName ? { name: item.customName } : {}),
        });
      }

      if (session.closed || session.activeRun !== run) {
        throw new InvalidRunError('Batch upload run is not active.');
      }

      stored = await deps.storeBatch({
        userId: session.userId,
        destination: dest,
        accesses: run.accesses,
        ready,
        caption: run.caption,
      });
    } catch (err) {
      if (err instanceof InvalidRunError || err instanceof StorageChangedError) throw err;
      logFlush(0, describeError(err));
      for (const item of items) {
        await rm(item.tempPath, { force: true }).catch(() => {});
        run.seenHashes.delete(item.sha256);
      }
      run.staged = [];
      run.stagedBytes = 0;
      const isDenied = err instanceof Denied;
      // Not the raw error: a failed insert's message quotes the original filenames.
      if (!isDenied) console.error('Flushing batch upload failed', session.userId, describeError(err));
      throw new BatchFlushError(
        isDenied ? err.message : 'Could not save batch to Discord.',
        {
          failedIds: items.map((item) => item.id),
          savedCount: run.savedCount,
          status: isDenied ? 403 : 502,
          cause: err,
        },
      );
    }

    const batch = flushedBatch(ready, stored);
    for (const item of items) {
      await rm(item.tempPath, { force: true }).catch(() => {});
    }
    run.staged = [];
    run.stagedBytes = 0;
    run.savedCount += batch.images.length;
    session.totals.uploaded += batch.images.length;
    session.totals.rejected += batch.gone.length;
    // Not uploaded, so the same file may be sent again in this run.
    for (const { id } of batch.gone) {
      const item = items.find((i) => i.id === id);
      if (item) run.seenHashes.delete(item.sha256);
    }
    if (batch.messageId !== null) session.totals.batches += 1;
    logFlush(batch.repeats.length);
    return batch;
  });
}

/** The flush response. Repeats weren't posted, so `stored.images` lines up with the staged files that aren't repeats. */
function flushedBatch(ready: Ready[], stored: StoreBatchResult): FlushedBatch {
  const repeats = stored.repeats.map(({ id, name, addedTo }) => ({ id, name, addedTo }));
  const gone = stored.gone.map(({ id }) => ({ id }));
  switch (stored.status) {
    case 'stored': {
      const notStored = new Set([...repeats, ...gone].map((r) => r.id));
      const fresh = ready.filter((r) => !notStored.has(r.id));
      return {
        messageId: stored.messageId,
        images: fresh.map((r, i) => ({ id: r.id, name: stored.images[i]!.name, mime: stored.images[i]!.mime })),
        galleries: stored.galleries,
        differs: stored.differs,
        skipped: stored.skipped,
        repeats,
        gone,
        alreadyIn: stored.alreadyIn,
      };
    }
    case 'allRepeats':
      return {
        messageId: null,
        images: [],
        galleries: [],
        differs: [],
        skipped: stored.skipped,
        repeats,
        gone,
        alreadyIn: stored.alreadyIn,
      };
    default:
      return stored satisfies never;
  }
}

export async function startBatchRun(
  session: BatchSession,
  deps: BatchDeps,
  input: { galleryIds: string[]; caption?: string; storagePlaceKey: string; replaceRunId?: string },
): Promise<{ runId: string; destination: Destination }> {
  return session.serial(async () => {
    if (session.closed) throw new InvalidRunError('Batch upload session is closed.');
    const active = session.activeRun;
    if (isFullRun(active) && input.replaceRunId !== active.runId) {
      throw new ActiveRunConflictError(active.runId);
    }
    const dest = await deps.getDestination(session.userId);
    if (session.closed) throw new InvalidRunError('Batch upload session is closed.');
    if (placeKey(dest.place) !== input.storagePlaceKey) {
      throw new StorageChangedError(
        `Your storage changed to ${shortPlace(dest.place)} after this page loaded. Reload storage info to save there.`,
        dest,
        0,
      );
    }
    const accesses = await deps.requireTargets(session.userId, input.galleryIds);
    if (session.closed) throw new InvalidRunError('Batch upload session is closed.');

    if (session.activeRun?.tempDir) {
      await rm(session.activeRun.tempDir, { recursive: true, force: true });
      session.activeRun = null;
    }
    if (session.closed) throw new InvalidRunError('Batch upload session is closed.');

    const tempDir = await mkdtemp(join(deps.tempBaseDir ?? tmpdir(), TEMP_DIR_PREFIX));
    if (session.closed) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw new InvalidRunError('Batch upload session is closed.');
    }

    const runId = randomBytes(12).toString('base64url');
    const limit = webLimit(dest);
    const run: ActiveBatchRun = {
      runId,
      tempDir,
      accesses,
      caption: cleanCaption(input.caption) ?? '',
      storagePlaceKey: input.storagePlaceKey,
      sizeLimit: limit.sizeLimit,
      overLimit: limit.overLimit,
      staged: [],
      stagedBytes: 0,
      seenHashes: new Map(),
      acceptedSeq: 0,
      savedCount: 0,
    };
    session.activeRun = run;
    logEvent('batch.run.start', { session: shortId(session.id), run: shortId(runId), galleries: accesses.length });
    return { runId, destination: dest };
  });
}

type BatchFileInput = {
  runId: string;
  filename: string;
  customName?: string | null;
  contentType?: string | null;
  contentLength?: number | null;
  /** Client-chosen key for this file; a retry with the same key and runId gets the first attempt's outcome, even after a takeover. */
  fileKey?: string;
  stream: AsyncIterable<Buffer | Uint8Array>;
  /** Called for each body chunk received, e.g. to keep the session alive during a long upload. */
  onProgress?: () => void;
};

function rememberFileOutcome(session: BatchSession, key: string, runId: string, outcome: FileOutcome): void {
  session.fileOutcomes.delete(key);
  session.fileOutcomes.set(key, { runId, outcome });
  while (session.fileOutcomes.size > MAX_SAVED_FILE_OUTCOMES) {
    session.fileOutcomes.delete(session.fileOutcomes.keys().next().value!);
  }
}

/**
 * What one POST /file did, for the `batch.file` log; bytes is the received size (or Content-Length if refused early).
 * `rssStepsMb` (RSS change per preparation step) and `jpeg` are set once the received file has been read.
 */
type FileTiming = {
  bytes: number;
  receiveMs: number;
  prepareMs: number;
  rssStepsMb?: Record<string, number>;
  jpeg?: JpegStructure;
};

function logFile(
  session: BatchSession,
  runId: string,
  filename: string,
  timing: FileTiming,
  outcome: FileResult['status'] | 'replayed',
  reason?: string,
): void {
  const { rssMb, availMb, heapTotalMb, rssAnonMb, rssFileMb } = memorySnapshot();
  logEvent('batch.file', {
    session: shortId(session.id),
    run: shortId(runId),
    ext: logExt(filename),
    bytes: mb(timing.bytes),
    outcome,
    receiveMs: timing.receiveMs,
    prepareMs: timing.prepareMs,
    rssMb,
    availMb,
    heapTotalMb,
    rssAnonMb,
    rssFileMb,
    rssStepsMb: timing.rssStepsMb,
    jpeg: timing.jpeg,
    reason,
  });
}

function replayFileOutcome(outcome: FileOutcome): FileResult {
  switch (outcome.kind) {
    case 'result':
      return outcome.result;
    case 'flushFailed': {
      throw new BatchFlushError(outcome.message, {
        failedIds: [...outcome.failedIds],
        savedCount: outcome.savedCount,
        status: outcome.status,
      });
    }
    default:
      return outcome satisfies never;
  }
}

export async function processBatchFile(session: BatchSession, deps: BatchDeps, input: BatchFileInput): Promise<FileResult> {
  return session.serial(async () => {
    const key = input.fileKey;
    const remembered = key === undefined ? undefined : session.fileOutcomes.get(key);
    if (remembered && remembered.runId === input.runId) {
      // A retry of a file whose reply was lost (possibly after a newer run took over): settle the resent body and
      // report what the first attempt did.
      await cancelStream(input.stream);
      logFile(session, input.runId, input.filename, { bytes: 0, receiveMs: 0, prepareMs: 0 }, 'replayed');
      return replayFileOutcome(remembered.outcome);
    }

    const run = session.activeRun;
    if (session.closed || !isFullRun(run) || run.runId !== input.runId) {
      await cancelStream(input.stream);
      throw new InvalidRunError('Batch upload run is not active.');
    }

    const handle = async () => {
      const timing: FileTiming = { bytes: 0, receiveMs: 0, prepareMs: 0 };
      const result = await processRunFile(session, deps, run, input, timing);
      logFile(session, run.runId, input.filename, timing, result.status, result.status === 'rejected' ? result.reason : undefined);
      return result;
    };

    if (key === undefined) return handle();
    try {
      const result = await handle();
      rememberFileOutcome(session, key, run.runId, { kind: 'result', result });
      return result;
    } catch (err) {
      if (err instanceof BatchFlushError) {
        rememberFileOutcome(session, key, run.runId, {
          kind: 'flushFailed',
          message: err.message,
          status: err.status,
          failedIds: [...err.failedIds],
          savedCount: err.savedCount,
        });
      }
      throw err;
    }
  });
}

/** Receives, prepares and stages one file for `run`, filling in `timing`; runs inside session.serial. */
async function processRunFile(
  session: BatchSession,
  deps: BatchDeps,
  run: ActiveBatchRun,
  input: BatchFileInput,
  timing: FileTiming,
): Promise<FileResult> {
  const tooBig = (bytes: number) => `${formatSize(bytes)}, ${run.overLimit}`;
  const reject = (reason: string, repeat?: boolean): FileResult => {
    session.totals.rejected += 1;
    return {
      status: 'rejected',
      filename: input.filename,
      reason,
      ...(repeat ? { repeat: true } : {}),
      totals: { ...session.totals },
    };
  };

  if (input.contentLength != null && Number.isFinite(input.contentLength) && input.contentLength > run.sizeLimit) {
    await cancelStream(input.stream);
    timing.bytes = input.contentLength;
    return reject(tooBig(input.contentLength));
  }

  // Receive the body outside deps.queue so slow uploads never hold up other sessions' work.
  const receivedPath = join(run.tempDir, `received-${randomBytes(9).toString('base64url')}`);
  const receiveStarted = performance.now();
  const received = await receiveToFile(input.stream, receivedPath, run.sizeLimit, session.receiveAbort.signal, input.onProgress);
  timing.receiveMs = roundMs(receiveStarted);
  timing.bytes = received.kind === 'empty' ? 0 : received.bytes;
  switch (received.kind) {
    case 'tooBig':
      return reject(run.overLimit);
    case 'empty':
      return reject('file is empty');
    case 'received':
      break;
    default:
      received satisfies never;
  }

  type StageOutcome = { ok: false; result: FileResult } | { ok: true; staged: StagedFile };

  // Timed from inside the queue, so waiting behind other sessions' work doesn't count as preparing.
  let prepareStarted: number | null = null;
  // Kept for the JPEG summary, which is taken after the last checkpoint so it isn't counted in any step.
  let readOriginal: Buffer | null = null;
  const outcome = await deps.queue<StageOutcome>(async () => {
    if (session.closed || session.activeRun !== run) {
      throw new InvalidRunError('Batch upload run is not active.');
    }
    prepareStarted = performance.now();
    // Logged before preparing, so a crash mid-prepare still shows which step was running.
    const { rssMb, availMb, heapTotalMb, rssAnonMb, rssFileMb } = memorySnapshot();
    logEvent('batch.file.start', {
      session: shortId(session.id),
      run: shortId(run.runId),
      ext: logExt(input.filename),
      bytes: mb(timing.bytes),
      rssMb,
      availMb,
      heapTotalMb,
      rssAnonMb,
      rssFileMb,
    });

    // RSS per step shows which one holds on to memory.
    const memory = rssSteps();
    const original = await readFile(receivedPath);
    memory.mark('read');
    timing.rssStepsMb = memory.steps;
    readOriginal = original;

    let prepared: PreparedImage;
    try {
      prepared = await prepareMedia(original, { maxBytes: run.sizeLimit, onStep: memory.mark });
    } catch (error) {
      // Not the raw error: ffmpeg's output can quote the file's own metadata.
      if (!(error instanceof Rejected)) console.error('Preparing batch upload failed', logExt(input.filename), describeError(error));
      return { ok: false, result: reject(error instanceof Rejected ? error.message : "couldn't be processed") };
    }

    if (prepared.data.length > run.sizeLimit) {
      return { ok: false, result: reject(tooBig(prepared.data.length)) };
    }

    const firstIndex = run.seenHashes.get(prepared.sha256);
    if (firstIndex !== undefined) {
      const same = prepared.mime.startsWith('video/')
        ? `the same video as file ${firstIndex}`
        : `the same photo as image ${firstIndex}`;
      return { ok: false, result: reject(same, true) };
    }

    if (session.closed || session.activeRun !== run) {
      throw new InvalidRunError('Batch upload run is not active.');
    }

    const cleanedName = optionalCleanName(input.customName);
    const id = newImageId();
    const tempPath = join(run.tempDir, `${id}.${prepared.ext}`);
    await writeFile(tempPath, prepared.data);
    memory.mark('write');

    if (session.closed || session.activeRun !== run) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw new InvalidRunError('Batch upload run is not active.');
    }

    return {
      ok: true,
      staged: {
        id,
        tempPath,
        originalFilename: input.filename,
        ext: prepared.ext,
        mime: prepared.mime,
        size: prepared.data.length,
        sha256: prepared.sha256,
        meta: prepared.meta,
        ...(cleanedName ? { customName: cleanedName } : {}),
      },
    };
  }).finally(() => {
    if (prepareStarted !== null) timing.prepareMs = roundMs(prepareStarted);
    if (readOriginal) timing.jpeg = describeJpegStructure(readOriginal) ?? undefined;
    // Released before the async cleanup below, so the next upload doesn't overlap with this file's buffer.
    readOriginal = null;
    return rm(receivedPath, { force: true }).catch(() => {});
  });

  if (!outcome.ok) {
    return outcome.result;
  }

  const { staged } = outcome;
  const maxFiles = deps.maxFilesPerMessage ?? MAX_FILES_PER_MESSAGE;
  const maxBytes = deps.maxUploadBytes ?? WEB_FLUSH_BYTES;
  const flushedBatches: FlushedBatch[] = [];

  if (run.staged.length > 0 && (run.staged.length >= maxFiles || run.stagedBytes + staged.size > maxBytes)) {
    try {
      flushedBatches.push(await flushStaged(session, deps, run, false));
    } catch (err) {
      await rm(staged.tempPath, { force: true }).catch(() => {});
      throw err;
    }
    // The pre-flush refreshed run.sizeLimit; the pending file may no longer fit.
    if (staged.size > run.sizeLimit) {
      await rm(staged.tempPath, { force: true }).catch(() => {});
      return { ...reject(tooBig(staged.size)), flushedBatches };
    }
  }

  if (session.closed || session.activeRun !== run) {
    await rm(staged.tempPath, { force: true }).catch(() => {});
    throw new InvalidRunError('Batch upload run is not active.');
  }

  run.staged.push(staged);
  run.stagedBytes += staged.size;
  run.acceptedSeq += 1;
  run.seenHashes.set(staged.sha256, run.acceptedSeq);

  // At most one flush per request: after a pre-flush the pending file stays staged for the next request or the final flush.
  let storedNow = false;
  if (flushedBatches.length === 0 && (run.staged.length >= maxFiles || run.stagedBytes >= maxBytes)) {
    flushedBatches.push(await flushStaged(session, deps, run, false));
    storedNow = true;
  }

  const base = { id: staged.id, size: staged.size, mime: staged.mime, flushedBatches, totals: { ...session.totals } };
  if (!storedNow) return { status: 'staged', ...base };
  // The flush this file triggered may have found it already uploaded, or its earlier copy deleted meanwhile.
  const [flushed] = flushedBatches;
  const repeat = flushed!.repeats.find((r) => r.id === staged.id);
  if (repeat) return { status: 'repeat', name: repeat.name, ...base };
  if (flushed!.gone.some((g) => g.id === staged.id)) {
    // Already counted in totals.rejected by the flush.
    return { status: 'rejected', filename: input.filename, reason: GONE_REASON, flushedBatches, totals: base.totals };
  }
  return { status: 'stored', ...base };
}

export async function flushBatchRun(
  session: BatchSession,
  deps: BatchDeps,
  runId: string,
): Promise<FinalFlushResult> {
  return session.serial(async () => {
    const run = session.activeRun;
    if (session.closed) {
      throw new InvalidRunError('Batch upload run is not active.');
    }
    if (!isFullRun(run) || run.runId !== runId) {
      // A retried final flush (e.g. the response was lost) gets the saved result instead of an error.
      const saved = session.finalFlushes.get(runId);
      if (saved) return saved;
      throw new InvalidRunError('Batch upload run is not active.');
    }

    try {
      let flushedBatch: FlushedBatch | null = null;
      if (run.staged.length > 0) {
        flushedBatch = await flushStaged(session, deps, run, true);
      }
      if (run.savedCount > 0) {
        await Promise.resolve(deps.refreshAvatar(session.userId)).catch((error) =>
          console.warn('Avatar emoji failed', session.userId, describeError(error)),
        );
      }
      const result: FinalFlushResult = { flushedBatch, totals: { ...session.totals } };
      session.finalFlushes.set(runId, result);
      if (session.finalFlushes.size > MAX_SAVED_FINAL_FLUSHES) {
        session.finalFlushes.delete(session.finalFlushes.keys().next().value!);
      }
      return result;
    } finally {
      await rm(run.tempDir, { recursive: true, force: true });
      if (session.activeRun === run) session.activeRun = null;
    }
  });
}
