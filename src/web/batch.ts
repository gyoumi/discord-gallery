import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Destination, Ready } from '../bot/upload.js';
import { MAX_UPLOAD_BYTES, placeKey, shortPlace, type Place } from '../bot/views/storage.js';
import { formatSize, MAX_FILES_PER_MESSAGE } from '../bot/views/upload.js';
import { Denied } from '../core/errors.js';
import { cleanCaption, cleanName } from '../core/names.js';
import type { GalleryAccess } from '../core/permissions.js';
import { newImageId } from '../core/uploads.js';
import { prepareMedia, Rejected, type PreparedImage } from '../media/prepare.js';
import { TEMP_DIR_PREFIX, type BatchSession, type BatchTotals } from './sessions.js';

export type StoredBatchItem = {
  id: string;
  name: string;
  mime: string;
};

export type FlushedBatch = {
  messageId: string;
  images: StoredBatchItem[];
  galleries: string[];
  differs: { gallery: string; image: number; name: string }[];
  skipped: string[];
};

export type StoreBatchResult = {
  messageId: string;
  images: { name: string; url: string; mime: string }[];
  galleries: string[];
  differs: { gallery: string; image: number; name: string }[];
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
  sizeLimit: number;
  place: Place;
  staged: StagedFile[];
  stagedBytes: number;
  seenHashes: Map<string, number>;
  acceptedSeq: number;
  savedCount: number;
};

export type FileResult =
  | {
      status: 'rejected';
      filename: string;
      reason: string;
      repeat?: boolean;
      totals: BatchTotals;
    }
  | {
      status: 'staged' | 'stored';
      id: string;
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

export class InvalidRunError extends Error {
  override name = 'InvalidRunError';
}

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

/** Reads `stream` into a Buffer, aborting early and returning `null` if accumulated bytes exceed `maxBytes`. */
async function readLimited(stream: AsyncIterable<Buffer | Uint8Array>, maxBytes: number): Promise<Buffer | null> {
  if (isNodeReadable(stream)) {
    const hasComplete = typeof (stream as Partial<IncomingMessage>).complete === 'boolean';
    if (stream.errored) {
      throw stream.errored;
    }
    if (stream.destroyed || (hasComplete && stream.readableEnded && !stream.complete)) {
      throw new Error('Request stream closed before body was received.');
    }

    return new Promise<Buffer | null>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (done) return;
          done = true;
          chunks.length = 0;
          cleanup();
          const err = new Error('Timed out waiting for upload data.');
          stream.on('error', () => {});
          stream.destroy?.(err);
          reject(err);
        }, STREAM_IDLE_TIMEOUT_MS);
        idleTimer.unref();
      };

      const onData = (raw: Buffer | Uint8Array | string) => {
        if (done) return;
        resetIdleTimer();
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        total += chunk.length;
        if (total > maxBytes) {
          done = true;
          chunks.length = 0;
          cleanup();
          // Keep draining without buffering so HTTP clients finish sending cleanly and receive the JSON response.
          stream.on('error', () => {});
          stream.resume();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        if (done) return;
        done = true;
        cleanup();
        if (hasComplete && !stream.complete) {
          chunks.length = 0;
          reject(new Error('Request aborted before body completed.'));
          return;
        }
        resolve(Buffer.concat(chunks, total));
      };
      const onError = (err: Error) => {
        if (done) return;
        done = true;
        chunks.length = 0;
        cleanup();
        reject(err);
      };
      const onAborted = () => {
        if (done) return;
        done = true;
        chunks.length = 0;
        cleanup();
        reject(new Error('Request aborted before body completed.'));
      };
      const onClose = () => {
        if (done) return;
        const premature = hasComplete ? !stream.complete : !stream.readableEnded;
        if (premature) {
          done = true;
          chunks.length = 0;
          cleanup();
          reject(new Error('Request closed before body completed.'));
        }
      };
      const cleanup = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        stream.off('data', onData);
        stream.off('end', onEnd);
        stream.off('error', onError);
        stream.off('aborted', onAborted);
        stream.off('close', onClose);
      };

      stream.on('data', onData);
      stream.on('end', onEnd);
      stream.on('error', onError);
      stream.on('aborted', onAborted);
      stream.on('close', onClose);
      resetIdleTimer();
    });
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > maxBytes) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function flushStaged(session: BatchSession, deps: BatchDeps, run: ActiveBatchRun): Promise<FlushedBatch> {
  return deps.queue(async () => {
    if (session.closed || session.activeRun !== run) {
      throw new InvalidRunError('Batch upload run is not active.');
    }

    const dest = await deps.getDestination(session.userId);
    if (session.closed || session.activeRun !== run) {
      throw new InvalidRunError('Batch upload run is not active.');
    }

    const placeChanged = placeKey(dest.place) !== run.storagePlaceKey;
    const limitExceeded = run.staged.some((s) => s.size > dest.sizeLimit);
    if (placeChanged || limitExceeded) {
      await rm(run.tempDir, { recursive: true, force: true }).catch(() => {});
      if (session.activeRun === run) session.activeRun = null;
      const message = placeChanged
        ? `Your storage changed to ${shortPlace(dest.place)} during this upload. Reload storage info to upload remaining files there.`
        : `The file size limit for ${shortPlace(dest.place)} dropped to ${formatSize(dest.sizeLimit)} during this upload. Reload storage info to upload remaining files.`;
      throw new StorageChangedError(message, dest, run.savedCount);
    }
    run.sizeLimit = dest.sizeLimit;

    const items = [...run.staged];
    const ready: Ready[] = [];
    let stored: StoreBatchResult;
    try {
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
      if (err instanceof InvalidRunError) throw err;
      for (const item of items) {
        await rm(item.tempPath, { force: true }).catch(() => {});
        run.seenHashes.delete(item.sha256);
      }
      run.staged = [];
      run.stagedBytes = 0;
      const isDenied = err instanceof Denied;
      if (!isDenied) console.error('Flushing batch upload failed', session.userId, err);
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

    const batch: FlushedBatch = {
      messageId: stored.messageId,
      images: ready.map((r, i) => ({
        id: r.id,
        name: stored.images[i]!.name,
        mime: stored.images[i]!.mime,
      })),
      galleries: stored.galleries,
      differs: stored.differs,
      skipped: stored.skipped,
    };

    for (const item of items) {
      await rm(item.tempPath, { force: true }).catch(() => {});
    }
    run.staged = [];
    run.stagedBytes = 0;
    run.savedCount += ready.length;
    session.totals.uploaded += ready.length;
    session.totals.batches += 1;
    return batch;
  });
}

export async function startBatchRun(
  session: BatchSession,
  deps: BatchDeps,
  input: { galleryIds: string[]; caption?: string; storagePlaceKey: string },
): Promise<{ runId: string; destination: Destination }> {
  return session.serial(async () => {
    if (session.closed) throw new InvalidRunError('Batch upload session is closed.');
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
    const run: ActiveBatchRun = {
      runId,
      tempDir,
      accesses,
      caption: cleanCaption(input.caption) ?? '',
      storagePlaceKey: input.storagePlaceKey,
      sizeLimit: dest.sizeLimit,
      place: dest.place,
      staged: [],
      stagedBytes: 0,
      seenHashes: new Map(),
      acceptedSeq: 0,
      savedCount: 0,
    };
    session.activeRun = run;
    return { runId, destination: dest };
  });
}

export async function processBatchFile(
  session: BatchSession,
  deps: BatchDeps,
  input: {
    runId: string;
    filename: string;
    customName?: string | null;
    contentType?: string | null;
    contentLength?: number | null;
    stream: AsyncIterable<Buffer | Uint8Array>;
  },
): Promise<FileResult> {
  return session.serial(async () => {
    const run = session.activeRun;
    if (session.closed || !isFullRun(run) || run.runId !== input.runId) {
      await cancelStream(input.stream);
      throw new InvalidRunError('Batch upload run is not active.');
    }

    const tooBig = (bytes: number) => `${formatSize(bytes)}, over the ${formatSize(run.sizeLimit)} limit for ${shortPlace(run.place)}`;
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
      return reject(tooBig(input.contentLength));
    }

    type StageOutcome = { ok: false; result: FileResult } | { ok: true; staged: StagedFile };

    const outcome = await deps.queue<StageOutcome>(async () => {
      if (session.closed || session.activeRun !== run) {
        await cancelStream(input.stream);
        throw new InvalidRunError('Batch upload run is not active.');
      }

      const original = await readLimited(input.stream, run.sizeLimit);
      if (original === null) {
        return { ok: false, result: reject(`over the ${formatSize(run.sizeLimit)} limit for ${shortPlace(run.place)}`) };
      }
      if (original.length === 0) {
        return { ok: false, result: reject('file is empty') };
      }

      let prepared: PreparedImage;
      try {
        prepared = await prepareMedia(original, { maxBytes: run.sizeLimit });
      } catch (error) {
        if (!(error instanceof Rejected)) console.error('Preparing batch upload failed', input.filename, error);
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
    });

    if (!outcome.ok) {
      return outcome.result;
    }

    const { staged } = outcome;
    const maxFiles = deps.maxFilesPerMessage ?? MAX_FILES_PER_MESSAGE;
    const maxBytes = deps.maxUploadBytes ?? MAX_UPLOAD_BYTES;
    const flushedBatches: FlushedBatch[] = [];

    if (run.staged.length > 0 && (run.staged.length >= maxFiles || run.stagedBytes + staged.size > maxBytes)) {
      try {
        flushedBatches.push(await flushStaged(session, deps, run));
      } catch (err) {
        await rm(staged.tempPath, { force: true }).catch(() => {});
        throw err;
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

    let storedNow = false;
    if (run.staged.length >= maxFiles || run.stagedBytes >= maxBytes) {
      flushedBatches.push(await flushStaged(session, deps, run));
      storedNow = true;
    }

    return {
      status: storedNow ? 'stored' : 'staged',
      id: staged.id,
      size: staged.size,
      mime: staged.mime,
      flushedBatches,
      totals: { ...session.totals },
    };
  });
}

export async function flushBatchRun(
  session: BatchSession,
  deps: BatchDeps,
  runId: string,
): Promise<{ flushedBatch: FlushedBatch | null; totals: BatchTotals }> {
  return session.serial(async () => {
    const run = session.activeRun;
    if (session.closed || !isFullRun(run) || run.runId !== runId) {
      throw new InvalidRunError('Batch upload run is not active.');
    }

    try {
      let flushedBatch: FlushedBatch | null = null;
      if (run.staged.length > 0) {
        flushedBatch = await flushStaged(session, deps, run);
      }
      if (run.savedCount > 0) {
        await Promise.resolve(deps.refreshAvatar(session.userId)).catch((error) =>
          console.warn('Avatar emoji failed', session.userId, error),
        );
      }
      return { flushedBatch, totals: { ...session.totals } };
    } finally {
      await rm(run.tempDir, { recursive: true, force: true });
      if (session.activeRun === run) session.activeRun = null;
    }
  });
}
