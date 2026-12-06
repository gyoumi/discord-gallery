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

async function cancelStream(stream: AsyncIterable<Buffer | Uint8Array>): Promise<void> {
  if ('on' in stream && typeof stream.on === 'function') {
    (stream as unknown as NodeJS.EventEmitter).on('error', () => {});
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
  if (isIncomingMessage(stream)) {
    return new Promise<Buffer | null>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;

      const onData = (raw: Buffer | Uint8Array | string) => {
        if (done) return;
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
        resolve(Buffer.concat(chunks, total));
      };
      const onError = (err: Error) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        stream.off('data', onData);
        stream.off('end', onEnd);
        stream.off('error', onError);
      };

      stream.on('data', onData);
      stream.on('end', onEnd);
      stream.on('error', onError);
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
    const dest = await deps.getDestination(session.userId);
    if (placeKey(dest.place) !== run.storagePlaceKey) {
      await rm(run.tempDir, { recursive: true, force: true });
      session.activeRun = null;
      throw new StorageChangedError(
        `Your storage changed to ${shortPlace(dest.place)} during this upload. Reload storage info to upload remaining files there.`,
        dest,
        run.savedCount,
      );
    }

    const items = [...run.staged];
    const ready: Ready[] = [];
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

    const stored = await deps.storeBatch({
      userId: session.userId,
      destination: dest,
      accesses: run.accesses,
      ready,
      caption: run.caption,
    });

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
      await rm(item.tempPath, { force: true });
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
    if (placeKey(dest.place) !== input.storagePlaceKey) {
      throw new StorageChangedError(
        `Your storage changed to ${shortPlace(dest.place)} after this page loaded. Reload storage info to save there.`,
        dest,
        0,
      );
    }
    const accesses = await deps.requireTargets(session.userId, input.galleryIds);

    if (session.activeRun?.tempDir) {
      await rm(session.activeRun.tempDir, { recursive: true, force: true });
      session.activeRun = null;
    }

    const tempDir = await mkdtemp(join(deps.tempBaseDir ?? tmpdir(), TEMP_DIR_PREFIX));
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

    const original = await readLimited(input.stream, run.sizeLimit);
    if (original === null) {
      return reject(`over the ${formatSize(run.sizeLimit)} limit for ${shortPlace(run.place)}`);
    }
    if (original.length === 0) {
      return reject('file is empty');
    }

    let prepared: PreparedImage;
    try {
      prepared = await prepareMedia(original, { maxBytes: run.sizeLimit });
    } catch (error) {
      if (!(error instanceof Rejected)) console.error('Preparing batch upload failed', input.filename, error);
      return reject(error instanceof Rejected ? error.message : "couldn't be processed");
    }

    if (prepared.data.length > run.sizeLimit) {
      return reject(tooBig(prepared.data.length));
    }

    const firstIndex = run.seenHashes.get(prepared.sha256);
    if (firstIndex !== undefined) {
      const same = prepared.mime.startsWith('video/')
        ? `the same video as file ${firstIndex}`
        : `the same photo as image ${firstIndex}`;
      return reject(same, true);
    }

    const cleanedName = optionalCleanName(input.customName);
    const maxFiles = deps.maxFilesPerMessage ?? MAX_FILES_PER_MESSAGE;
    const maxBytes = deps.maxUploadBytes ?? MAX_UPLOAD_BYTES;
    const flushedBatches: FlushedBatch[] = [];

    if (run.staged.length > 0 && (run.staged.length >= maxFiles || run.stagedBytes + prepared.data.length > maxBytes)) {
      flushedBatches.push(await flushStaged(session, deps, run));
    }

    const id = newImageId();
    const tempPath = join(run.tempDir, `${id}.${prepared.ext}`);
    await writeFile(tempPath, prepared.data);

    run.staged.push({
      id,
      tempPath,
      originalFilename: input.filename,
      ext: prepared.ext,
      mime: prepared.mime,
      size: prepared.data.length,
      sha256: prepared.sha256,
      meta: prepared.meta,
      ...(cleanedName ? { customName: cleanedName } : {}),
    });
    run.stagedBytes += prepared.data.length;
    run.acceptedSeq += 1;
    run.seenHashes.set(prepared.sha256, run.acceptedSeq);

    let storedNow = false;
    if (run.staged.length >= maxFiles || run.stagedBytes >= maxBytes) {
      flushedBatches.push(await flushStaged(session, deps, run));
      storedNow = true;
    }

    return {
      status: storedNow ? 'stored' : 'staged',
      id,
      size: prepared.data.length,
      mime: prepared.mime,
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
