import { randomBytes } from 'node:crypto';
import type { WriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import type { Destination, Ready } from '../bot/upload.js';
import { placeKey, shortPlace } from '../bot/views/storage.js';
import { formatSize, GONE_REASON, MAX_FILES_PER_MESSAGE, type AlreadyIn, type Gone } from '../bot/views/upload.js';
import { Denied } from '../core/errors.js';
import { cleanCaption, cleanName, defaultName, partName } from '../core/names.js';
import type { GalleryAccess } from '../core/permissions.js';
import { newImageId } from '../core/uploads.js';
import { prepareMedia, Rejected, type PreparedImage } from '../media/prepare.js';
import { MAX_SPLIT_BYTES, splitVideo, type Split } from '../media/split.js';
import { describeJpegStructure, detectFormat, type JpegStructure } from '../media/strip.js';
import { detectVideo } from '../media/video.js';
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

/**
 * The size the web page aims a split video's parts at, for the page's per-file limit `sizeLimit`. Cleaning a part holds
 * the raw and cleaned part in memory with copies (about 3x its size), and a send of a part costs several times its size
 * too, so parts aim at the 25 MiB send budget the page already uses (WEB_FLUSH_BYTES) on the 512 MB VM. It's a target:
 * where keyframes are far apart a part can still come out up to `sizeLimit`.
 */
export const webSplitPartBytes = (sizeLimit: number) => Math.min(sizeLimit, WEB_FLUSH_BYTES);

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
  | {
      kind: 'flushFailed';
      message: string;
      status: number;
      failedIds: string[];
      savedCount: number;
      flushedBatches: FlushedBatch[];
      parts?: SplitPartAtFailure[];
    }
  // A split whose storage changed after this request stored something (`parts` when some were its own parts).
  | {
      kind: 'storageChanged';
      message: string;
      current: Destination;
      savedCount: number;
      flushedBatches: FlushedBatch[];
      parts?: SplitPartAtFailure[];
    };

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
    }
  | {
      /** A video over the per-file limit (sent with `video: true`), cut into parts each staged or rejected on its own. */
      status: 'split';
      parts: SplitPartResult[];
      flushedBatches: FlushedBatch[];
      totals: BatchTotals;
    };

/** One part of a split video, as of the response: 'stored' or 'repeat' when a flush during the request sent it. */
export type SplitPartResult = {
  id: string;
  name: string;
  size: number;
  mime: string;
  status: 'staged' | 'stored' | 'repeat' | 'rejected';
  reason?: string;
};

/**
 * A split's part when one of its flushes failed: 'failed' for parts in the failed flush or never flushed; the others as
 * in a split result.
 */
export type SplitPartAtFailure = Omit<SplitPartResult, 'status'> & { status: SplitPartResult['status'] | 'failed' };

export class StorageChangedError extends Error {
  override name = 'StorageChangedError';
  readonly current: Destination;
  readonly savedCount: number;
  /** Set when a split's request had stored something before the storage changed: the batches it stored. */
  readonly flushedBatches: FlushedBatch[] | undefined;
  /**
   * Set when some of the split video's own parts were among them: every part's status ('failed' for the ones not
   * stored), so the page keeps the row partly saved instead of resending the video.
   */
  readonly parts: SplitPartAtFailure[] | undefined;

  constructor(
    message: string,
    current: Destination,
    savedCount: number,
    opts: { flushedBatches?: FlushedBatch[]; parts?: SplitPartAtFailure[] } = {},
  ) {
    super(message);
    this.current = current;
    this.savedCount = savedCount;
    this.flushedBatches = opts.flushedBatches;
    this.parts = opts.parts;
  }
}

/** The reason for a split's parts not stored when the storage changed partway. */
const STORAGE_CHANGED_PART = 'storage changed; upload the rest again';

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
  /** The ids in the storeBatch call that failed. */
  readonly failedIds: string[];
  readonly savedCount: number;
  readonly status: number;
  /** Batches stored earlier in the same request (a split's earlier parts) before this one failed; [] if none. */
  readonly flushedBatches: FlushedBatch[];
  /** Set when the flush failed while staging a split video's parts: each part's status at that point. */
  readonly parts: SplitPartAtFailure[] | undefined;

  constructor(
    message: string,
    opts: {
      failedIds: string[];
      savedCount: number;
      status: number;
      flushedBatches?: FlushedBatch[];
      parts?: SplitPartAtFailure[];
      cause?: unknown;
    },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.failedIds = opts.failedIds;
    this.savedCount = opts.savedCount;
    this.status = opts.status;
    this.flushedBatches = opts.flushedBatches ?? [];
    this.parts = opts.parts;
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
    session.totals.repeats += batch.repeats.length;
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
  /**
   * The page says the file is a video (X-File-Kind: video): it may be received up to MAX_SPLIT_BYTES, and one over the
   * per-file limit is split into parts if its bytes are a video too.
   */
  video?: boolean;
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
  outcome: FileResult['status'] | 'replayed' | 'flushFailed',
  reason?: string,
  parts?: number,
): void {
  const { rssMb, availMb, heapTotalMb, rssAnonMb, rssFileMb } = memorySnapshot();
  logEvent('batch.file', {
    session: shortId(session.id),
    run: shortId(runId),
    ext: logExt(filename),
    bytes: mb(timing.bytes),
    outcome,
    parts,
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
        flushedBatches: structuredClone(outcome.flushedBatches),
        ...(outcome.parts ? { parts: structuredClone(outcome.parts) } : {}),
      });
    }
    case 'storageChanged':
      throw new StorageChangedError(outcome.message, structuredClone(outcome.current), outcome.savedCount, {
        flushedBatches: structuredClone(outcome.flushedBatches),
        ...(outcome.parts ? { parts: structuredClone(outcome.parts) } : {}),
      });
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

    const timing: FileTiming = { bytes: 0, receiveMs: 0, prepareMs: 0 };
    const handle = async () => {
      const result = await processRunFile(session, deps, run, input, timing);
      switch (result.status) {
        case 'rejected':
          logFile(session, run.runId, input.filename, timing, result.status, result.reason);
          break;
        case 'split':
          logFile(session, run.runId, input.filename, timing, result.status, undefined, result.parts.length);
          break;
        case 'staged':
        case 'stored':
        case 'repeat':
          logFile(session, run.runId, input.filename, timing, result.status);
          break;
        default:
          result satisfies never;
      }
      return result;
    };

    const handleLogged = async () => {
      try {
        return await handle();
      } catch (err) {
        // A split that stopped at a failed send still gets its line (the flush logged its own error).
        if (err instanceof BatchFlushError && err.parts) {
          logFile(session, run.runId, input.filename, timing, 'flushFailed', undefined, err.parts.length);
        }
        throw err;
      }
    };

    if (key === undefined) return handleLogged();
    try {
      const result = await handleLogged();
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
          // Plain data: FlushedBatch holds only ids, names and strings.
          flushedBatches: structuredClone(err.flushedBatches),
          ...(err.parts ? { parts: structuredClone(err.parts) } : {}),
        });
      } else if (err instanceof StorageChangedError && err.flushedBatches) {
        // Remembered so a retry reports the same parts instead of splitting the video again.
        rememberFileOutcome(session, key, run.runId, {
          kind: 'storageChanged',
          message: err.message,
          current: structuredClone(err.current),
          savedCount: err.savedCount,
          flushedBatches: structuredClone(err.flushedBatches),
          ...(err.parts ? { parts: structuredClone(err.parts) } : {}),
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

  // A video may be received up to the split ceiling; whether it really is one is checked once it's on disk.
  const receiveLimit = input.video ? Math.max(run.sizeLimit, MAX_SPLIT_BYTES) : run.sizeLimit;
  const overReceiveLimit = (bytes: number) =>
    input.video ? `${formatSize(bytes)}, ${OVER_SPLIT_LIMIT}` : tooBig(bytes);

  if (input.contentLength != null && Number.isFinite(input.contentLength) && input.contentLength > receiveLimit) {
    await cancelStream(input.stream);
    timing.bytes = input.contentLength;
    return reject(overReceiveLimit(input.contentLength));
  }

  // Receive the body outside deps.queue so slow uploads never hold up other sessions' work.
  const receivedPath = join(run.tempDir, `received-${randomBytes(9).toString('base64url')}`);
  const receiveStarted = performance.now();
  const received = await receiveToFile(input.stream, receivedPath, receiveLimit, session.receiveAbort.signal, input.onProgress);
  timing.receiveMs = roundMs(receiveStarted);
  timing.bytes = received.kind === 'empty' ? 0 : received.bytes;
  switch (received.kind) {
    case 'tooBig':
      return reject(input.video ? OVER_SPLIT_LIMIT : run.overLimit);
    case 'empty':
      return reject('file is empty');
    case 'received':
      break;
    default:
      received satisfies never;
  }

  if (received.bytes > run.sizeLimit) {
    // Only a video can get here (see receiveLimit): it's split into parts that each fit, or rejected.
    return splitRunFile(session, deps, run, input, timing, receivedPath, received.bytes, reject);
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

const OVER_SPLIT_LIMIT = `over the ${formatSize(MAX_SPLIT_BYTES)} the bot can split`;

/** The first bytes of `path`, enough to tell a video's container. */
async function readHead(path: string): Promise<Buffer> {
  const handle = await open(path);
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** A split part moved into the run's temp dir, waiting to be staged. */
type LoosePart = { id: string; tempPath: string; size: number; sha256: string };

/**
 * Splits the received video at `receivedPath` (over run.sizeLimit) into parts and stages each like a file of its own;
 * runs inside session.serial. The received original is removed before any flush, and the split directory on every path,
 * so afterwards the run's temp dir holds only the staged parts.
 */
async function splitRunFile(
  session: BatchSession,
  deps: BatchDeps,
  run: ActiveBatchRun,
  input: BatchFileInput,
  timing: FileTiming,
  receivedPath: string,
  bytes: number,
  reject: (reason: string) => FileResult,
): Promise<FileResult> {
  const splitDir = join(run.tempDir, `split-${randomBytes(9).toString('base64url')}`);
  // Parts moved out of splitDir and not yet staged (or removed); deleted if anything fails.
  const loose = new Map<string, LoosePart>();
  const assertActive = () => {
    if (session.closed || session.activeRun !== run) throw new InvalidRunError('Batch upload run is not active.');
  };
  const removeLoose = async (part: LoosePart) => {
    loose.delete(part.id);
    await rm(part.tempPath, { force: true }).catch(() => {});
  };

  type SplitOutcome = { ok: false; result: FileResult } | { ok: true; split: Split; parts: LoosePart[] };

  let parts: LoosePart[];
  let split: Split;
  let prepareStarted: number | null = null;
  try {
    const head = await readHead(receivedPath);
    // Only a video the bot can split: anything else over the limit is rejected as it always was.
    if (detectFormat(head) !== 'unknown' || detectVideo(head) === null) {
      return reject(`${formatSize(bytes)}, ${run.overLimit}`);
    }

    const outcome = await deps
      .queue<SplitOutcome>(async () => {
        assertActive();
        prepareStarted = performance.now();
        const { rssMb, availMb, heapTotalMb, rssAnonMb, rssFileMb } = memorySnapshot();
        logEvent('batch.file.start', {
          session: shortId(session.id),
          run: shortId(run.runId),
          ext: logExt(input.filename),
          bytes: mb(bytes),
          rssMb,
          availMb,
          heapTotalMb,
          rssAnonMb,
          rssFileMb,
        });

        await mkdir(splitDir);
        let result: Split;
        try {
          result = await splitVideo(receivedPath, splitDir, run.sizeLimit, webSplitPartBytes(run.sizeLimit));
        } catch (error) {
          assertActive();
          if (error instanceof Rejected) return { ok: false, result: reject(error.message) };
          // Not the raw error: ffmpeg's output can quote the file's own metadata.
          console.error('Splitting batch upload failed', logExt(input.filename), describeError(error));
          return { ok: false, result: reject("couldn't be split") };
        }
        // The original isn't needed once it's cut, and would otherwise sit on disk through the flushes below.
        await rm(receivedPath, { force: true });
        assertActive();

        const moved: LoosePart[] = [];
        for (const part of result.parts) {
          const id = newImageId();
          const loosePart = { id, tempPath: join(run.tempDir, `${id}.${result.ext}`), size: part.size, sha256: part.sha256 };
          await rename(part.file, loosePart.tempPath);
          loose.set(id, loosePart);
          moved.push(loosePart);
        }
        await rm(splitDir, { recursive: true, force: true });
        assertActive();
        return { ok: true, split: result, parts: moved };
      })
      .finally(() => {
        if (prepareStarted !== null) timing.prepareMs = roundMs(prepareStarted);
      });
    if (!outcome.ok) return outcome.result;
    ({ split, parts } = outcome);
  } catch (err) {
    for (const part of [...loose.values()]) await removeLoose(part);
    throw err;
  } finally {
    await rm(receivedPath, { force: true }).catch(() => {});
    await rm(splitDir, { recursive: true, force: true }).catch(() => {});
  }

  const maxFiles = deps.maxFilesPerMessage ?? MAX_FILES_PER_MESSAGE;
  const maxBytes = deps.maxUploadBytes ?? WEB_FLUSH_BYTES;
  const flushedBatches: FlushedBatch[] = [];
  const base = optionalCleanName(input.customName) ?? defaultName(input.filename, split.meta.takenAt);
  const entries = parts.map((part, i) => ({
    id: part.id,
    name: partName(base, i + 1, parts.length),
    size: part.size,
    mime: split.mime,
  }));
  // Parts handled so far, in order: staged (maybe since flushed) or rejected.
  const results: SplitPartResult[] = [];

  /** `r` updated with what this request's flushes so far did with it. */
  const asSent = (r: SplitPartResult): SplitPartResult => {
    if (r.status !== 'staged') return r;
    for (const batch of flushedBatches) {
      if (batch.images.some((image) => image.id === r.id)) return { ...r, status: 'stored' };
      const repeat = batch.repeats.find((rp) => rp.id === r.id);
      // Filed under the earlier copy's name, as for a single repeated file.
      if (repeat) return { ...r, status: 'repeat', name: repeat.name };
      // Already counted in totals.rejected by the flush.
      if (batch.gone.some((g) => g.id === r.id)) return { ...r, status: 'rejected', reason: GONE_REASON };
    }
    return r;
  };

  /** Every part when a flush failed: parts in it, or never reached, are 'failed'. */
  const partsAtFailure = (reason?: string): SplitPartAtFailure[] =>
    entries.map((entry): SplitPartAtFailure => {
      const failed = { status: 'failed' as const, ...(reason ? { reason } : {}) };
      const handled = results.find((r) => r.id === entry.id);
      if (!handled) return { ...entry, ...failed };
      const now = asSent(handled);
      return now.status === 'staged' ? { ...now, ...failed } : now;
    });

  // A failed flush still reports the batches this request stored before it (earlier parts) and where each part got to.
  const flush = async () => {
    try {
      flushedBatches.push(await flushStaged(session, deps, run, false));
    } catch (err) {
      if (err instanceof StorageChangedError && flushedBatches.length > 0) {
        // Report what this request stored. With some of this video's parts among it, also each part's status, so the
        // page keeps the row partly saved rather than requeueing (and re-cutting) the whole video; otherwise the
        // batches held only earlier files, and the video is requeued.
        const now = partsAtFailure(STORAGE_CHANGED_PART);
        const someSaved = now.some((p) => p.status === 'stored' || p.status === 'repeat');
        throw new StorageChangedError(err.message, err.current, err.savedCount, {
          flushedBatches: [...flushedBatches],
          ...(someSaved ? { parts: now } : {}),
        });
      }
      if (!(err instanceof BatchFlushError)) throw err;
      throw new BatchFlushError(err.message, {
        failedIds: err.failedIds,
        savedCount: err.savedCount,
        status: err.status,
        flushedBatches: [...flushedBatches],
        parts: partsAtFailure(),
        cause: err.cause,
      });
    }
  };
  const rejectPart = async (part: LoosePart, entry: Omit<SplitPartResult, 'status'>, reason: string) => {
    await removeLoose(part);
    session.totals.rejected += 1;
    results.push({ ...entry, status: 'rejected', reason });
  };

  try {
    for (const [i, part] of parts.entries()) {
      assertActive();
      const entry = entries[i]!;
      if (part.size > run.sizeLimit) {
        await rejectPart(part, entry, `${formatSize(part.size)}, ${run.overLimit}`);
        continue;
      }
      const firstIndex = run.seenHashes.get(part.sha256);
      if (firstIndex !== undefined) {
        await rejectPart(part, entry, `the same video as file ${firstIndex}`);
        continue;
      }

      if (run.staged.length > 0 && (run.staged.length >= maxFiles || run.stagedBytes + part.size > maxBytes)) {
        await flush();
        // The flush refreshed run.sizeLimit; this part may no longer fit.
        if (part.size > run.sizeLimit) {
          await rejectPart(part, entry, `${formatSize(part.size)}, ${run.overLimit}`);
          continue;
        }
      }
      assertActive();

      run.staged.push({
        id: part.id,
        tempPath: part.tempPath,
        originalFilename: input.filename,
        ext: split.ext,
        mime: split.mime,
        size: part.size,
        sha256: part.sha256,
        meta: split.meta,
        customName: entry.name,
      });
      loose.delete(part.id);
      run.stagedBytes += part.size;
      run.acceptedSeq += 1;
      run.seenHashes.set(part.sha256, run.acceptedSeq);
      results.push({ ...entry, status: 'staged' });
    }

    if (run.staged.length >= maxFiles || run.stagedBytes >= maxBytes) {
      await flush();
    }
  } catch (err) {
    for (const part of [...loose.values()]) await removeLoose(part);
    throw err;
  }

  const final = results.map(asSent);

  return { status: 'split', parts: final, flushedBatches, totals: { ...session.totals } };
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
