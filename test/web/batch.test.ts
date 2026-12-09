import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeKey, type Place } from '../../src/bot/views/storage.js';
import { Denied } from '../../src/core/errors.js';
import { defaultName } from '../../src/core/names.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { serial } from '../../src/core/serial.js';
import type { Storage } from '../../src/core/storage.js';
import type { PreparedImage } from '../../src/media/prepare.js';
import { leftoverMetadata } from '../../src/media/verify.js';
import {
  ActiveRunConflictError,
  BatchFlushError,
  flushBatchRun,
  InvalidRunError,
  processBatchFile,
  startBatchRun,
  StorageChangedError,
  type BatchDeps,
} from '../../src/web/batch.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';
import { LAT, LEAKS, LON, phoneJpeg, TAKEN_AT, uprightPng } from '../media/fixtures.js';

type Destination = { storage: Storage; place: Place; sizeLimit: number };
type ReadyEntry = { id: string; source: { name: string; url: string }; prepared: PreparedImage; name?: string };
type StoredCall = {
  userId: string;
  destination: Destination;
  accesses: GalleryAccess[];
  ready: ReadyEntry[];
  caption: string;
};

async function* toStream(buf: Buffer, chunkSize = 8 * 1024): AsyncIterable<Uint8Array> {
  for (let i = 0; i < buf.length; i += chunkSize) {
    yield buf.subarray(i, Math.min(i + chunkSize, buf.length));
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function distinctJpeg(index: number): Promise<Buffer> {
  const hue = (index * 37) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80">
    <rect width="120" height="80" fill="hsl(${hue}, 60%, 50%)"/>
    <text x="12" y="56" font-size="40" font-family="sans-serif" fill="#fff">#${index}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
}

async function sizedJpeg(): Promise<Buffer> {
  const width = 180;
  const height = 180;
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 0x12345678;
  for (let i = 0; i < pixels.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 60 })
    .toBuffer();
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

const GALLERY_ACCESS: GalleryAccess = {
  gallery: { id: 'G1', name: 'Kyoto', kind: 'shared', ownerId: 'u1' },
  role: 'owner',
};

let exifPhoto: Buffer;
let distinctPhotos: Buffer[] = [];

beforeAll(async () => {
  const upright = await uprightPng();
  exifPhoto = await phoneJpeg(upright, 6);
  distinctPhotos = [exifPhoto, ...(await Promise.all(Array.from({ length: 12 }, (_, i) => distinctJpeg(i + 1))))];
});

describe('batch upload pipeline', () => {
  let tempBaseDir = '';
  let session: BatchSession;

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'batch-test-'));
    const store = createSessionStore();
    session = store.create({ userId: 'u1', displayName: 'Olive' });
  });

  afterEach(async () => {
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<BatchDeps> = {}) {
    let dest: Destination = DM_DEST;
    let messageSeq = 0;
    const storedCalls: StoredCall[] = [];
    const refreshAvatar = vi.fn(async (_userId: string) => {});
    const runSerial = serial();
    const queue = vi.fn(<T>(fn: () => Promise<T>) => runSerial(fn));

    const deps: BatchDeps = {
      getDestination: vi.fn(async () => dest),
      getTargets: vi.fn(async () => [{ id: 'G1', name: 'Kyoto' }]),
      requireTargets: vi.fn(async (_userId: string, galleryIds: string[]) => (galleryIds.includes('G1') ? [GALLERY_ACCESS] : [])),
      storeBatch: vi.fn(async (input: StoredCall) => {
        storedCalls.push(input);
        messageSeq += 1;
        return {
          messageId: `msg-${messageSeq}`,
          images: input.ready.map((r) => ({
            name: r.name ?? defaultName(r.source.name, r.prepared.meta.takenAt),
            url: `https://cdn.example/${r.id}.${r.prepared.ext}`,
            mime: r.prepared.mime,
          })),
          galleries: input.accesses.map((a) => a.gallery.name),
          differs: [],
          skipped: [],
          status: 'stored' as const,
          repeats: [],
          alreadyIn: [],
          gone: [],
        };
      }),
      refreshAvatar,
      queue: <T>(fn: () => Promise<T>) => queue(fn) as Promise<T>,
      tempBaseDir,
      ...overrides,
    };

    return {
      deps,
      storedCalls,
      refreshAvatar,
      queue,
      setDestination(next: Destination) {
        dest = next;
      },
    };
  }

  it('auto-flushes 10 distinct images, stages 2, flushes the remainder on flushBatchRun, strips EXIF, refreshes avatar once, and cleans tempDir', async () => {
    const { deps, storedCalls, refreshAvatar, queue } = makeDeps();
    const { runId, destination } = await startBatchRun(session, deps, {
      galleryIds: ['G1'],
      caption: 'Kyoto trip',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    expect(runId, 'startBatchRun returns a non-empty runId').toBeTruthy();
    expect(destination, 'startBatchRun returns the active destination').toEqual(DM_DEST);
    expect(session.activeRun, 'session holds the initialized activeRun').not.toBeNull();
    const tempDir = session.activeRun!.tempDir;
    expect(tempDir.startsWith(tempBaseDir), `staging tempDir (${tempDir}) created under tempBaseDir (${tempBaseDir})`).toBe(true);
    expect(await exists(tempDir), 'staging tempDir exists after startBatchRun').toBe(true);

    for (let i = 0; i < 12; i++) {
      const photo = distinctPhotos[i]!;
      const result = await processBatchFile(session, deps, {
        runId,
        filename: i === 0 ? 'image0.jpg' : `photo_${i + 1}.jpg`,
        contentType: 'image/jpeg',
        contentLength: photo.length,
        stream: toStream(photo),
      });

      if (i < 9) {
        expect(result.status, `file ${i + 1} of 12 is staged before hitting 10`).toBe('staged');
        if (result.status !== 'rejected' && result.status !== 'split') {
          expect(result.id, `file ${i + 1} returns an image id`).toBeTruthy();
          expect(result.size, `file ${i + 1} reports positive stripped size`).toBeGreaterThan(0);
          expect(result.mime, `file ${i + 1} reports image/jpeg`).toBe('image/jpeg');
          expect(result.flushedBatches, `no batch flushed on file ${i + 1}`).toEqual([]);
        }
      } else if (i === 9) {
        expect(result.status, '10th file triggers auto-flush and reports stored').toBe('stored');
        if (result.status !== 'rejected') {
          expect(result.flushedBatches, '10th file returns the flushed first batch').toHaveLength(1);
          expect(result.totals, 'totals after 10th file auto-flush').toEqual({ uploaded: 10, rejected: 0, batches: 1, repeats: 0 });
        }
        expect(storedCalls, 'storeBatch called once after 10th file').toHaveLength(1);
        expect(storedCalls[0]!.ready, 'first flushed batch holds 10 prepared files').toHaveLength(10);
      } else {
        expect(result.status, `file ${i + 1} of 12 stays staged until flushBatchRun`).toBe('staged');
        expect(storedCalls, `no second flush yet on file ${i + 1}`).toHaveLength(1);
      }
    }

    await flushBatchRun(session, deps, runId);

    expect(storedCalls, 'flushBatchRun flushes batch 2').toHaveLength(2);
    expect(storedCalls[1]!.ready, 'second flushed batch holds the remaining 2 files').toHaveLength(2);
    expect(storedCalls[0]!.caption, 'caption forwarded to batch 1').toBe('Kyoto trip');
    expect(storedCalls[1]!.caption, 'caption forwarded to batch 2').toBe('Kyoto trip');
    expect(queue, '12 file prepares plus 2 flushes run through deps.queue (14 total)').toHaveBeenCalledTimes(14);
    expect(refreshAvatar, 'refreshAvatar called once at end of run').toHaveBeenCalledTimes(1);
    expect(refreshAvatar, 'refreshAvatar called with session userId').toHaveBeenCalledWith('u1');
    expect(session.totals, 'session totals reflect 12 uploaded across 2 batches').toEqual({ uploaded: 12, rejected: 0, batches: 2, repeats: 0 });
    expect(session.activeRun, 'activeRun cleared after flushBatchRun').toBeNull();
    expect(await exists(tempDir), 'staging tempDir removed completely after flushBatchRun').toBe(false);

    // Verify private metadata was stripped and EXIF date/GPS extracted on file 1 (phoneJpeg with EXIF + GPS).
    const firstReady = storedCalls[0]!.ready[0]!;
    expect(await leftoverMetadata(firstReady.prepared.data), 'no private metadata remains in stripped JPEG').toEqual([]);
    for (const leak of LEAKS) {
      expect(firstReady.prepared.data.includes(leak), `stripped file does not contain private leak "${leak}"`).toBe(false);
    }
    expect(firstReady.prepared.meta.takenAt, 'EXIF DateTimeOriginal extracted').toBe(TAKEN_AT);
    expect(firstReady.prepared.meta.lat, 'rounded GPS latitude extracted').toBe(Math.round(LAT * 100) / 100);
    expect(firstReady.prepared.meta.lon, 'rounded GPS longitude extracted').toBe(Math.round(LON * 100) / 100);
    expect(firstReady.name, 'omitted customName leaves Ready.name undefined for EXIF default naming').toBeUndefined();
    expect(defaultName(firstReady.source.name, firstReady.prepared.meta.takenAt), 'generic picker filename falls back to EXIF takenAt').toBe(
      '2026-11-14 17.42',
    );
  });

  it('flushes existing staged files before staging a file that would exceed maxUploadBytes', async () => {
    const sample = distinctPhotos.slice(1, 5);
    const twoSize = sample[0]!.length + sample[1]!.length;
    // Allow 2 small JPEGs in a batch, but force a flush before the 3rd JPEG is staged.
    const maxUploadBytes = twoSize + 512;
    const { deps, storedCalls } = makeDeps({ maxFilesPerMessage: 10, maxUploadBytes });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    for (let i = 0; i < sample.length; i++) {
      const buf = sample[i]!;
      const res = await processBatchFile(session, deps, {
        runId,
        filename: `pic-${i + 1}.jpg`,
        contentType: 'image/jpeg',
        contentLength: buf.length,
        stream: toStream(buf),
      });
      expect(res.status, `file ${i + 1} accepted within maxUploadBytes=${maxUploadBytes}`).not.toBe('rejected');
    }

    await flushBatchRun(session, deps, runId);

    expect(storedCalls.length, 'splitting by maxUploadBytes produces at least 2 batches').toBeGreaterThanOrEqual(2);
    const totalStored = storedCalls.reduce((sum, call) => sum + call.ready.length, 0);
    expect(totalStored, 'all 4 files were stored across byte-bounded batches').toBe(4);
    for (const [idx, call] of storedCalls.entries()) {
      const batchBytes = call.ready.reduce((sum, r) => sum + r.prepared.data.length, 0);
      expect(batchBytes, `batch ${idx + 1} total bytes (${batchBytes}) <= maxUploadBytes (${maxUploadBytes})`).toBeLessThanOrEqual(
        maxUploadBytes,
      );
    }
  });

  it('carries cleaned customName on Ready.name and leaves it undefined when omitted or blank', async () => {
    const { deps, storedCalls } = makeDeps();
    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    await processBatchFile(session, deps, {
      runId,
      filename: 'IMG_001.jpg',
      customName: '  Golden   Hall\n\t ',
      contentType: 'image/jpeg',
      stream: toStream(distinctPhotos[1]!),
    });
    await processBatchFile(session, deps, {
      runId,
      filename: 'image0.jpg',
      contentType: 'image/jpeg',
      stream: toStream(exifPhoto),
    });
    await processBatchFile(session, deps, {
      runId,
      filename: 'sunset.jpg',
      customName: '   \t\n  ',
      contentType: 'image/jpeg',
      stream: toStream(distinctPhotos[2]!),
    });

    await flushBatchRun(session, deps, runId);

    expect(storedCalls, 'single flushed batch').toHaveLength(1);
    const ready = storedCalls[0]!.ready;
    expect(ready.map((r) => r.name), 'trimmed custom name vs undefined for omitted/blank customName').toEqual([
      'Golden Hall',
      undefined,
      undefined,
    ]);
    expect(ready[1]!.prepared.meta.takenAt, 'EXIF takenAt preserved on default-named file').toBe(TAKEN_AT);
  });

  it('rejects duplicate bytes across batches in the same run without blocking later files', async () => {
    const { deps, storedCalls } = makeDeps();
    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    // Upload 10 distinct photos so batch 1 auto-flushes.
    for (let i = 0; i < 10; i++) {
      const res = await processBatchFile(session, deps, {
        runId,
        filename: `p${i + 1}.jpg`,
        contentType: 'image/jpeg',
        stream: toStream(distinctPhotos[i]!),
      });
      expect(res.status, `distinct photo ${i + 1} accepted`).not.toBe('rejected');
    }
    expect(storedCalls, 'first 10 files auto-flushed as batch 1').toHaveLength(1);

    // File 11 has the exact same bytes as file 1 (already flushed in batch 1).
    const dup = await processBatchFile(session, deps, {
      runId,
      filename: 'duplicate-of-1.jpg',
      contentType: 'image/jpeg',
      stream: toStream(distinctPhotos[0]!),
    });
    expect(dup, 'repeat photo across flushed batch boundary is rejected with repeat: true').toMatchObject({
      status: 'rejected',
      filename: 'duplicate-of-1.jpg',
      repeat: true,
    });
    if (dup.status === 'rejected') {
      expect(dup.reason, 'rejection includes a human-readable reason').toBeTruthy();
    }

    // File 12 is a new distinct photo and must still succeed.
    const next = await processBatchFile(session, deps, {
      runId,
      filename: 'p12.jpg',
      contentType: 'image/jpeg',
      stream: toStream(distinctPhotos[10]!),
    });
    expect(next.status, 'valid photo after duplicate is still staged').toBe('staged');

    await flushBatchRun(session, deps, runId);

    expect(storedCalls, 'batch 2 stores the valid photo after the duplicate').toHaveLength(2);
    expect(storedCalls[1]!.ready, 'batch 2 contains only file 12').toHaveLength(1);
    expect(session.totals, 'totals count 11 uploaded, 1 rejected, 2 batches').toEqual({ uploaded: 11, rejected: 1, batches: 2, repeats: 0 });
  });

  it('rejects oversized files (declared or streaming) and unsupported types without failing the run', async () => {
    const smallLimit = 15_000;
    const { deps, storedCalls, setDestination } = makeDeps();
    setDestination({ ...DM_DEST, sizeLimit: smallLimit });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    // Small valid image under 15 KB.
    const valid1 = distinctPhotos[1]!;
    const valid2 = distinctPhotos[2]!;
    expect(valid1.length, 'fixture valid1 fits under smallLimit').toBeLessThan(smallLimit);
    expect(valid2.length, 'fixture valid2 fits under smallLimit').toBeLessThan(smallLimit);

    const ok1 = await processBatchFile(session, deps, {
      runId,
      filename: 'ok1.jpg',
      contentType: 'image/jpeg',
      contentLength: valid1.length,
      stream: toStream(valid1),
    });
    expect(ok1.status, 'first valid image staged').toBe('staged');

    // Declared contentLength exceeds sizeLimit.
    const declaredBig = await processBatchFile(session, deps, {
      runId,
      filename: 'declared-big.jpg',
      contentType: 'image/jpeg',
      contentLength: smallLimit + 1,
      stream: toStream(valid2),
    });
    expect(declaredBig, 'file with contentLength > sizeLimit rejected').toMatchObject({
      status: 'rejected',
      filename: 'declared-big.jpg',
    });
    if (declaredBig.status === 'rejected') {
      expect(declaredBig.reason, 'declared oversize rejection has reason').toBeTruthy();
    }

    // Stream exceeds sizeLimit even when contentLength is omitted / under-reported.
    const streamBigBuf = Buffer.alloc(smallLimit + 8_192, 0xaa);
    const streamBig = await processBatchFile(session, deps, {
      runId,
      filename: 'stream-big.jpg',
      contentType: 'image/jpeg',
      contentLength: 100,
      stream: toStream(streamBigBuf, 4_096),
    });
    expect(streamBig, 'file whose stream exceeds sizeLimit rejected').toMatchObject({
      status: 'rejected',
      filename: 'stream-big.jpg',
    });
    if (streamBig.status === 'rejected') {
      expect(streamBig.reason, 'stream oversize rejection has reason').toBeTruthy();
    }

    // Unsupported file type.
    const pdf = Buffer.from('%PDF-1.7 not a photo or video');
    const unsupported = await processBatchFile(session, deps, {
      runId,
      filename: 'notes.pdf',
      contentType: 'application/pdf',
      contentLength: pdf.length,
      stream: toStream(pdf),
    });
    expect(unsupported, 'unsupported PDF rejected').toMatchObject({
      status: 'rejected',
      filename: 'notes.pdf',
    });
    if (unsupported.status === 'rejected') {
      expect(unsupported.reason, 'unsupported file rejection has reason').toBeTruthy();
    }

    // Subsequent valid image still succeeds.
    const ok2 = await processBatchFile(session, deps, {
      runId,
      filename: 'ok2.jpg',
      contentType: 'image/jpeg',
      contentLength: valid2.length,
      stream: toStream(valid2),
    });
    expect(ok2.status, 'valid image after rejections is still staged').toBe('staged');

    await flushBatchRun(session, deps, runId);

    expect(storedCalls, 'one batch stored with only the two valid files').toHaveLength(1);
    expect(storedCalls[0]!.ready.map((r) => r.source.name), 'valid filenames preserved').toEqual(['ok1.jpg', 'ok2.jpg']);
    expect(session.totals, 'totals track 2 uploaded and 3 rejected').toEqual({ uploaded: 2, rejected: 3, batches: 1, repeats: 0 });
  });

  it('throws StorageChangedError when storage changes before startBatchRun or mid-run before a flush, cleaning up temp files', async () => {
    const { deps, storedCalls, setDestination } = makeDeps({ maxFilesPerMessage: 2 });

    // Before startBatchRun: client still holds old channel key while current destination is DM.
    const preStartErr = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(CHANNEL_DEST.place),
    }).then(
      () => expect.unreachable('startBatchRun with stale storagePlaceKey must throw StorageChangedError'),
      (err: unknown) => err,
    );
    expect(preStartErr, 'pre-start mismatch throws StorageChangedError').toBeInstanceOf(StorageChangedError);
    expect((preStartErr as StorageChangedError).current, 'current destination reported on pre-start mismatch').toEqual(DM_DEST);
    expect((preStartErr as StorageChangedError).savedCount, 'savedCount is 0 before any batch is stored').toBe(0);
    expect(session.activeRun, 'no activeRun left behind after pre-start StorageChangedError').toBeNull();

    // Start cleanly with DM destination.
    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    const tempDir = session.activeRun!.tempDir;

    // Upload 2 files -> auto-flushes batch 1 to DM (2 files saved).
    await processBatchFile(session, deps, { runId, filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) });
    await processBatchFile(session, deps, { runId, filename: 'b.jpg', stream: toStream(distinctPhotos[2]!) });
    expect(storedCalls, 'batch 1 stored before storage change').toHaveLength(1);

    // Stage 1 more file, then switch the user's storage to CHANNEL_DEST before flushing.
    await processBatchFile(session, deps, { runId, filename: 'c.jpg', stream: toStream(distinctPhotos[3]!) });
    setDestination(CHANNEL_DEST);

    const midRunErr = await flushBatchRun(session, deps, runId).then(
      () => expect.unreachable('flushBatchRun after mid-run storage change must throw StorageChangedError'),
      (err: unknown) => err,
    );
    expect(midRunErr, 'mid-run storage change throws StorageChangedError').toBeInstanceOf(StorageChangedError);
    expect((midRunErr as StorageChangedError).current, 'current destination reflects the new channel').toEqual(CHANNEL_DEST);
    expect((midRunErr as StorageChangedError).savedCount, 'savedCount carries count of files saved in earlier batches').toBe(2);

    expect(storedCalls, 'storeBatch is NOT called for the wrong destination').toHaveLength(1);
    expect(session.activeRun, 'activeRun cleared after mid-run StorageChangedError').toBeNull();
    expect(await exists(tempDir), 'staged tempDir cleaned up after mid-run StorageChangedError').toBe(false);
  });

  it('throws InvalidRunError for missing or mismatched runId', async () => {
    const { deps } = makeDeps();

    await expect(
      processBatchFile(session, deps, { runId: 'no-active-run', filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) }),
      'processBatchFile when no run is active',
    ).rejects.toThrow(InvalidRunError);
    await expect(flushBatchRun(session, deps, 'no-active-run'), 'flushBatchRun when no run is active').rejects.toThrow(InvalidRunError);

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    await expect(
      processBatchFile(session, deps, { runId: '', filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) }),
      'processBatchFile with empty runId',
    ).rejects.toThrow(InvalidRunError);
    await expect(
      processBatchFile(session, deps, { runId: `${runId}-wrong`, filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) }),
      'processBatchFile with mismatched runId',
    ).rejects.toThrow(InvalidRunError);
    await expect(flushBatchRun(session, deps, `${runId}-wrong`), 'flushBatchRun with mismatched runId').rejects.toThrow(InvalidRunError);

    await flushBatchRun(session, deps, runId);
  });

  it('rejects galleries denied by requireTargets without creating an activeRun or tempDir', async () => {
    const { deps } = makeDeps({
      requireTargets: vi.fn(async () => {
        throw new Denied("You can't upload to that gallery.");
      }),
    });

    await expect(
      startBatchRun(session, deps, {
        galleryIds: ['FORBIDDEN'],
        caption: '',
        storagePlaceKey: placeKey(DM_DEST.place),
      }),
      'startBatchRun propagates Denied from requireTargets',
    ).rejects.toThrow(Denied);

    expect(session.activeRun, 'activeRun stays null when requireTargets denies').toBeNull();
    expect(await readdir(tempBaseDir), 'no tempDir left in tempBaseDir when startBatchRun fails').toEqual([]);
  });

  it('serializes concurrent processBatchFile calls across two sessions sharing the same deps.queue', async () => {
    const store = createSessionStore();
    const sessionA = store.create({ userId: 'u1', displayName: 'Olive' });
    const sessionB = store.create({ userId: 'u2', displayName: 'Max' });

    const sharedSerial = serial();
    let activeInQueue = 0;
    let maxActiveInQueue = 0;
    let queueCalls = 0;

    const sharedQueue = <T>(fn: () => Promise<T>): Promise<T> =>
      sharedSerial(async () => {
        queueCalls += 1;
        activeInQueue += 1;
        maxActiveInQueue = Math.max(maxActiveInQueue, activeInQueue);
        try {
          return await fn();
        } finally {
          activeInQueue -= 1;
        }
      });

    let activeStreams = 0;
    let maxActiveStreams = 0;
    async function* slowStream(buf: Buffer): AsyncIterable<Uint8Array> {
      activeStreams += 1;
      maxActiveStreams = Math.max(maxActiveStreams, activeStreams);
      try {
        const mid = Math.floor(buf.length / 2);
        yield buf.subarray(0, mid);
        await new Promise((r) => setTimeout(r, 20));
        yield buf.subarray(mid);
      } finally {
        activeStreams -= 1;
      }
    }

    const { deps } = makeDeps({ queue: sharedQueue });
    const { runId: runA } = await startBatchRun(sessionA, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    const { runId: runB } = await startBatchRun(sessionB, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    const [resA, resB] = await Promise.all([
      processBatchFile(sessionA, deps, {
        runId: runA,
        filename: 'a.jpg',
        contentType: 'image/jpeg',
        stream: slowStream(distinctPhotos[1]!),
      }),
      processBatchFile(sessionB, deps, {
        runId: runB,
        filename: 'b.jpg',
        contentType: 'image/jpeg',
        stream: slowStream(distinctPhotos[2]!),
      }),
    ]);

    expect(resA.status, 'session A file staged cleanly').toBe('staged');
    expect(resB.status, 'session B file staged cleanly').toBe('staged');
    expect(queueCalls, 'both concurrent processBatchFile calls run inside deps.queue').toBe(2);
    expect(maxActiveInQueue, 'max active tasks inside shared deps.queue is 1 (no overlap)').toBe(1);
    expect(maxActiveStreams, 'request bodies are received outside deps.queue, so the two sessions read concurrently').toBe(2);
  });

  it('rejects startBatchRun with InvalidRunError and creates no tempDir when store.close runs while awaiting getDestination', async () => {
    const store = createSessionStore();
    const closingSession = store.create({ userId: 'u1', displayName: 'Olive' });

    let enteredGetDest!: () => void;
    const getDestStarted = new Promise<void>((resolve) => {
      enteredGetDest = resolve;
    });
    let resolveGetDest!: (dest: Destination) => void;
    const getDestGate = new Promise<Destination>((resolve) => {
      resolveGetDest = resolve;
    });

    const { deps } = makeDeps({
      getDestination: vi.fn(async () => {
        enteredGetDest();
        return getDestGate;
      }),
    });

    const startPromise = startBatchRun(closingSession, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    await getDestStarted;

    // Close the session while startBatchRun is still awaiting getDestination.
    const closePromise = store.close(closingSession);
    resolveGetDest(DM_DEST);

    await expect(
      startPromise,
      'startBatchRun rejects with InvalidRunError when session closes mid-start',
    ).rejects.toThrow(InvalidRunError);
    await closePromise;

    expect(closingSession.activeRun, 'session.activeRun remains null after mid-start close').toBeNull();
    expect(await readdir(tempBaseDir), 'zero directories left in tempBaseDir after mid-start close').toEqual([]);
  });

  it('throws BatchFlushError on failed auto-flush, removes failed staged files, and stores only subsequent files on flushBatchRun', async () => {
    let failNextStore = false;
    let failedBatchIds: string[] = [];
    const { deps, storedCalls } = makeDeps({
      maxFilesPerMessage: 2,
      storeBatch: vi.fn(async (input: StoredCall) => {
        if (failNextStore) {
          failNextStore = false;
          failedBatchIds = input.ready.map((r) => r.id);
          throw new Error('Discord API 500');
        }
        storedCalls.push(input);
        return {
          messageId: `msg-${storedCalls.length}`,
          images: input.ready.map((r) => ({
            name: r.name ?? defaultName(r.source.name, r.prepared.meta.takenAt),
            url: `https://cdn.example/${r.id}.${r.prepared.ext}`,
            mime: r.prepared.mime,
          })),
          galleries: input.accesses.map((a) => a.gallery.name),
          differs: [],
          skipped: [],
          status: 'stored' as const,
          repeats: [],
          alreadyIn: [],
          gone: [],
        };
      }),
    });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    const tempDir = session.activeRun!.tempDir;

    // Batch 1 (files 1 and 2) succeeds.
    const res1 = await processBatchFile(session, deps, { runId, filename: 'f1.jpg', stream: toStream(distinctPhotos[1]!) });
    const res2 = await processBatchFile(session, deps, { runId, filename: 'f2.jpg', stream: toStream(distinctPhotos[2]!) });
    expect(res1.status, 'file 1 staged').toBe('staged');
    expect(res2.status, 'file 2 triggers batch 1 auto-flush').toBe('stored');
    expect(storedCalls, 'batch 1 stored successfully').toHaveLength(1);

    // Batch 2 (files 3 and 4): file 3 stages, then file 4's auto-flush throws.
    const res3 = await processBatchFile(session, deps, { runId, filename: 'f3.jpg', stream: toStream(distinctPhotos[3]!) });
    expect(res3.status, 'file 3 staged').toBe('staged');
    const file3Id = res3.status !== 'rejected' && res3.status !== 'split' ? res3.id : '';

    failNextStore = true;
    const flushErr = await processBatchFile(session, deps, { runId, filename: 'f4.jpg', stream: toStream(distinctPhotos[4]!) }).then(
      () => expect.unreachable('file 4 auto-flush failure must reject with BatchFlushError'),
      (err: unknown) => err,
    );

    expect(flushErr, 'failed auto-flush rejects with BatchFlushError').toBeInstanceOf(BatchFlushError);
    const batchErr = flushErr as BatchFlushError;
    expect(failedBatchIds, 'storeBatch attempted batch 2 with 2 files').toHaveLength(2);
    expect(failedBatchIds[0], 'first attempted file in batch 2 is file 3').toBe(file3Id);
    expect(batchErr.failedIds, 'BatchFlushError.failedIds contains both file 3 and file 4 IDs').toEqual(failedBatchIds);
    expect(batchErr.savedCount, 'BatchFlushError.savedCount preserves batch 1 saved count (2)').toBe(2);
    expect(batchErr.status, 'BatchFlushError.status is 502 for generic storeBatch failure').toBe(502);

    expect(await readdir(tempDir), 'failed staged temp files removed from tempDir').toEqual([]);
    expect(session.activeRun?.staged, 'run.staged cleared after failed flush').toEqual([]);
    expect(session.activeRun?.stagedBytes, 'run.stagedBytes reset to 0 after failed flush').toBe(0);

    // File 5 uploaded next and flushed stores ONLY file 5 (never retrying failed files 3 and 4).
    const res5 = await processBatchFile(session, deps, { runId, filename: 'f5.jpg', stream: toStream(distinctPhotos[5]!) });
    expect(res5.status, 'file 5 staged cleanly after failed batch 2').toBe('staged');

    await flushBatchRun(session, deps, runId);

    expect(storedCalls, 'second successful storeBatch call holds only file 5').toHaveLength(2);
    expect(
      storedCalls[1]!.ready.map((r) => r.source.name),
      'flushBatchRun stores ONLY file 5 and never retries failed files 3 and 4',
    ).toEqual(['f5.jpg']);
  });

  it('allows re-uploading bytes from a failed flush in the same run without false duplicate rejection', async () => {
    let failNextStore = false;
    const { deps, storedCalls } = makeDeps({
      maxFilesPerMessage: 2,
      storeBatch: vi.fn(async (input: StoredCall) => {
        if (failNextStore) {
          failNextStore = false;
          throw new Error('Discord API 500');
        }
        storedCalls.push(input);
        return {
          messageId: `msg-${storedCalls.length}`,
          images: input.ready.map((r) => ({
            name: r.name ?? defaultName(r.source.name, r.prepared.meta.takenAt),
            url: `https://cdn.example/${r.id}.${r.prepared.ext}`,
            mime: r.prepared.mime,
          })),
          galleries: input.accesses.map((a) => a.gallery.name),
          differs: [],
          skipped: [],
          status: 'stored' as const,
          repeats: [],
          alreadyIn: [],
          gone: [],
        };
      }),
    });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    // Batch 1 (files 1 and 2) succeeds.
    await processBatchFile(session, deps, { runId, filename: 'f1.jpg', stream: toStream(distinctPhotos[1]!) });
    await processBatchFile(session, deps, { runId, filename: 'f2.jpg', stream: toStream(distinctPhotos[2]!) });

    // Batch 2 (files 3 and 4) fails on file 4's auto-flush.
    await processBatchFile(session, deps, { runId, filename: 'f3.jpg', stream: toStream(distinctPhotos[3]!) });
    failNextStore = true;
    await expect(
      processBatchFile(session, deps, { runId, filename: 'f4.jpg', stream: toStream(distinctPhotos[4]!) }),
      'batch 2 auto-flush rejects with BatchFlushError',
    ).rejects.toThrow(BatchFlushError);

    // Re-uploading file 3's exact bytes in the SAME run must NOT be rejected as a duplicate.
    const retry3 = await processBatchFile(session, deps, {
      runId,
      filename: 'f3-retry.jpg',
      stream: toStream(distinctPhotos[3]!),
    });
    expect(retry3.status, 're-uploading failed file 3 bytes is accepted as staged, not rejected as duplicate').toBe('staged');

    // Re-uploading file 1's bytes (which DID succeed in batch 1) must still be rejected as a duplicate.
    const dup1 = await processBatchFile(session, deps, {
      runId,
      filename: 'f1-dup.jpg',
      stream: toStream(distinctPhotos[1]!),
    });
    expect(dup1, 're-uploading already-saved file 1 bytes is still rejected as duplicate').toMatchObject({
      status: 'rejected',
      repeat: true,
    });

    await flushBatchRun(session, deps, runId);
    expect(storedCalls[1]!.ready.map((r) => r.source.name), 'retried file 3 stored on flush').toEqual(['f3-retry.jpg']);
  });

  it('rejects promptly on an already-destroyed IncomingMessage without wedging session.serial', async () => {
    const { deps, storedCalls } = makeDeps();
    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    const destroyedReq = Object.assign(new EventEmitter(), {
      httpVersion: '1.1',
      headers: {},
      destroyed: true,
      complete: false,
      readableEnded: false,
      resume: vi.fn(),
    });

    const abortedOutcome = await settleWithin(
      processBatchFile(session, deps, {
        runId,
        filename: 'destroyed.jpg',
        contentType: 'image/jpeg',
        stream: destroyedReq as unknown as AsyncIterable<Buffer>,
      }),
      500,
    );
    expect(abortedOutcome.kind, 'already-destroyed IncomingMessage rejects promptly without hanging').toBe('rejected');

    const followUp = await settleWithin(
      processBatchFile(session, deps, {
        runId,
        filename: 'after-destroyed.jpg',
        contentType: 'image/jpeg',
        stream: toStream(distinctPhotos[1]!),
      }),
      2_000,
    );
    expect(followUp.kind, 'subsequent valid processBatchFile resolves (session.serial not wedged)').toBe('resolved');
    if (followUp.kind === 'resolved') {
      expect(followUp.value.status, 'subsequent valid upload stages normally').toBe('staged');
    }

    await flushBatchRun(session, deps, runId);
    expect(storedCalls[0]!.ready.map((r) => r.source.name), 'subsequent valid upload stored on flush').toEqual(['after-destroyed.jpg']);
  });

  it('rejects promptly when an IncomingMessage emits close before end without wedging session.serial', async () => {
    const { deps, storedCalls } = makeDeps();
    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });

    const closingReq = Object.assign(new EventEmitter(), {
      httpVersion: '1.1',
      headers: {},
      destroyed: false,
      complete: false,
      readableEnded: false,
      resume: vi.fn(),
    });

    const pendingUpload = processBatchFile(session, deps, {
      runId,
      filename: 'disconnect.jpg',
      contentType: 'image/jpeg',
      stream: closingReq as unknown as AsyncIterable<Buffer>,
    });

    await vi.waitFor(() => {
      expect(closingReq.listenerCount('data'), 'readLimited attached data listener before close').toBeGreaterThan(0);
    });
    closingReq.emit('data', Buffer.from([0xff, 0xd8, 0xff]));
    closingReq.destroyed = true;
    closingReq.emit('close');

    const closedOutcome = await settleWithin(pendingUpload, 500);
    expect(closedOutcome.kind, 'IncomingMessage emitting close before end rejects promptly without hanging').toBe('rejected');

    const followUp = await settleWithin(
      processBatchFile(session, deps, {
        runId,
        filename: 'after-close.jpg',
        contentType: 'image/jpeg',
        stream: toStream(distinctPhotos[2]!),
      }),
      2_000,
    );
    expect(followUp.kind, 'subsequent valid processBatchFile resolves (session.serial not wedged)').toBe('resolved');
    if (followUp.kind === 'resolved') {
      expect(followUp.value.status, 'subsequent valid upload stages normally').toBe('staged');
    }

    await flushBatchRun(session, deps, runId);
    expect(storedCalls[0]!.ready.map((r) => r.source.name), 'subsequent valid upload stored on flush').toEqual(['after-close.jpg']);
  });

  it('throws StorageChangedError and cleans tempDir when the same channel sizeLimit drops below a staged file size before flush', async () => {
    const boostedChannel: Destination = { ...CHANNEL_DEST, sizeLimit: 20_000 };
    const downgradedChannel: Destination = { ...CHANNEL_DEST, sizeLimit: 2_000 };
    expect(placeKey(boostedChannel.place), 'boosted and downgraded destinations share the same channel placeKey').toBe(
      placeKey(downgradedChannel.place),
    );

    const { deps, storedCalls, setDestination } = makeDeps();
    setDestination(boostedChannel);

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(boostedChannel.place),
    });
    const tempDir = session.activeRun!.tempDir;

    const mediumPhoto = await sizedJpeg();
    expect(mediumPhoto.length, `fixture JPEG (${mediumPhoto.length} B) fits under boosted limit (20000 B)`).toBeLessThanOrEqual(
      boostedChannel.sizeLimit,
    );
    expect(mediumPhoto.length, `fixture JPEG (${mediumPhoto.length} B) exceeds downgraded limit (2000 B)`).toBeGreaterThan(
      downgradedChannel.sizeLimit,
    );

    const staged = await processBatchFile(session, deps, {
      runId,
      filename: 'boosted-only.jpg',
      contentType: 'image/jpeg',
      contentLength: mediumPhoto.length,
      stream: toStream(mediumPhoto),
    });
    expect(staged.status, 'file staged cleanly while channel has boosted sizeLimit').toBe('staged');
    if (staged.status !== 'rejected' && staged.status !== 'split') {
      expect(staged.size, 'stripped staged file exceeds downgraded channel sizeLimit').toBeGreaterThan(downgradedChannel.sizeLimit);
    }

    // Same channel loses its boost before flush.
    setDestination(downgradedChannel);

    const err = await flushBatchRun(session, deps, runId).then(
      () => expect.unreachable('flushBatchRun must throw StorageChangedError when same channel sizeLimit drops below staged file size'),
      (caught: unknown) => caught,
    );
    expect(err, 'downgraded same-channel sizeLimit throws StorageChangedError').toBeInstanceOf(StorageChangedError);
    expect((err as StorageChangedError).current, 'StorageChangedError carries updated destination with lower sizeLimit').toEqual(
      downgradedChannel,
    );
    expect((err as StorageChangedError).savedCount, 'savedCount is 0 before any batch is stored').toBe(0);
    expect(storedCalls, 'storeBatch is NOT called when staged file exceeds updated sizeLimit').toHaveLength(0);
    expect(session.activeRun, 'activeRun cleared after sizeLimit StorageChangedError').toBeNull();
    expect(await exists(tempDir), 'tempDir cleaned up after sizeLimit StorageChangedError').toBe(false);
  });

  it('turns a getDestination failure during a flush into BatchFlushError 502, dropping staged files and their hashes', async () => {
    let destinationFails = false;
    const { deps, storedCalls } = makeDeps({ maxFilesPerMessage: 2 });
    const realGetDestination = deps.getDestination;
    deps.getDestination = vi.fn(async (userId: string) => {
      if (destinationFails) throw new Error('Discord API 503');
      return realGetDestination(userId);
    });

    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    const tempDir = session.activeRun!.tempDir;

    // Auto-flush path: file 2 fills the batch, and looking up the destination fails.
    const res1 = await processBatchFile(session, deps, { runId, filename: 'f1.jpg', stream: toStream(distinctPhotos[1]!) });
    expect(res1.status, 'file 1 staged').toBe('staged');
    const file1Id = res1.status !== 'rejected' && res1.status !== 'split' ? res1.id : '';

    destinationFails = true;
    const autoErr = await processBatchFile(session, deps, { runId, filename: 'f2.jpg', stream: toStream(distinctPhotos[2]!) }).then(
      () => expect.unreachable('auto-flush must reject when getDestination fails'),
      (err: unknown) => err,
    );
    expect(autoErr, 'getDestination failure during auto-flush rejects with BatchFlushError').toBeInstanceOf(BatchFlushError);
    const autoFlushErr = autoErr as BatchFlushError;
    expect(autoFlushErr.status, 'BatchFlushError.status is 502').toBe(502);
    expect(autoFlushErr.failedIds, 'failedIds lists both staged files').toHaveLength(2);
    expect(autoFlushErr.failedIds[0], 'failedIds starts with file 1').toBe(file1Id);
    expect(autoFlushErr.savedCount, 'nothing saved yet').toBe(0);
    expect(await readdir(tempDir), 'staged temp files removed').toEqual([]);
    expect(session.activeRun?.staged, 'run.staged emptied').toEqual([]);
    expect(session.activeRun?.stagedBytes, 'run.stagedBytes reset to 0').toBe(0);

    // Hashes of the failed files were dropped, so re-uploading file 1 is accepted rather than marked as a repeat.
    destinationFails = false;
    const retry = await processBatchFile(session, deps, { runId, filename: 'f1-retry.jpg', stream: toStream(distinctPhotos[1]!) });
    expect(retry.status, 're-upload of a file from the failed flush is staged, not rejected as a repeat').toBe('staged');
    const retryId = retry.status !== 'rejected' && retry.status !== 'split' ? retry.id : '';

    // Final flush path.
    destinationFails = true;
    const finalErr = await flushBatchRun(session, deps, runId).then(
      () => expect.unreachable('flushBatchRun must reject when getDestination fails'),
      (err: unknown) => err,
    );
    expect(finalErr, 'getDestination failure during flushBatchRun rejects with BatchFlushError').toBeInstanceOf(BatchFlushError);
    expect((finalErr as BatchFlushError).status, 'final flush BatchFlushError.status is 502').toBe(502);
    expect((finalErr as BatchFlushError).failedIds, 'final flush failedIds lists the staged retry').toEqual([retryId]);
    expect(storedCalls, 'storeBatch never called').toHaveLength(0);
  });

  it('returns the saved result when the final flushBatchRun is retried with the same runId, without storing again', async () => {
    const { deps, storedCalls } = makeDeps();
    const { runId } = await startBatchRun(session, deps, {
      galleryIds: [],
      caption: '',
      storagePlaceKey: placeKey(DM_DEST.place),
    });
    await processBatchFile(session, deps, { runId, filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) });
    await processBatchFile(session, deps, { runId, filename: 'b.jpg', stream: toStream(distinctPhotos[2]!) });

    const first = await flushBatchRun(session, deps, runId);
    expect(first.flushedBatch, 'first final flush stores the staged batch').not.toBeNull();
    expect(storedCalls, 'storeBatch called once').toHaveLength(1);

    const retried = await flushBatchRun(session, deps, runId).then(
      (value) => value,
      (err: unknown) => expect.unreachable(`retrying the final flush with the same runId must not throw (got ${String(err)})`),
    );
    expect(retried, 'retried final flush returns the same { flushedBatch, totals }').toEqual(first);
    expect(deps.storeBatch, 'retried final flush does not call storeBatch again').toHaveBeenCalledTimes(1);

    await expect(flushBatchRun(session, deps, `${runId}-other`), 'unknown runId still throws InvalidRunError').rejects.toThrow(
      InvalidRunError,
    );
  });

  it("keeps run A's saved final-flush result after run B starts, so a retried flush for run A still returns it without storing again", async () => {
    const { deps, storedCalls } = makeDeps();
    const input = { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) };
    const { runId: runA } = await startBatchRun(session, deps, input);
    await processBatchFile(session, deps, { runId: runA, filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) });

    const firstA = await flushBatchRun(session, deps, runA);
    expect(firstA.flushedBatch, "run A's final flush stores its staged batch").not.toBeNull();
    expect(storedCalls, 'storeBatch called once for run A').toHaveLength(1);

    const { runId: runB } = await startBatchRun(session, deps, input);
    expect(runB, 'run B gets a new runId').not.toBe(runA);

    const retriedA = await flushBatchRun(session, deps, runA).then(
      (value) => value,
      (err: unknown) => expect.unreachable(`retrying run A's final flush after run B started must not throw (got ${String(err)})`),
    );
    expect(retriedA, "retried run A flush returns run A's saved { flushedBatch, totals }").toEqual(firstA);
    expect(deps.storeBatch, 'retried run A flush does not call storeBatch again').toHaveBeenCalledTimes(1);
    expect(session.activeRun?.runId, 'run B stays active after the run A retry').toBe(runB);

    await flushBatchRun(session, deps, runB);
  });

  it("keeps run A's saved final-flush result after run B also final-flushes, so a retried flush for run A still returns it without storing again", async () => {
    const { deps, storedCalls } = makeDeps();
    const input = { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) };
    const { runId: runA } = await startBatchRun(session, deps, input);
    await processBatchFile(session, deps, { runId: runA, filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) });

    const firstA = await flushBatchRun(session, deps, runA);
    expect(firstA.flushedBatch, "run A's final flush stores its staged batch").not.toBeNull();
    expect(storedCalls, 'storeBatch called once for run A').toHaveLength(1);

    // Run A is no longer active after its final flush, so run B starts without replaceRunId.
    const { runId: runB } = await startBatchRun(session, deps, input);
    expect(runB, 'run B gets a new runId').not.toBe(runA);
    await processBatchFile(session, deps, { runId: runB, filename: 'b.jpg', stream: toStream(distinctPhotos[2]!) });
    const firstB = await flushBatchRun(session, deps, runB);
    expect(firstB.flushedBatch, "run B's final flush stores its staged batch").not.toBeNull();
    expect(deps.storeBatch, 'storeBatch called once per run').toHaveBeenCalledTimes(2);

    const retriedA = await flushBatchRun(session, deps, runA).then(
      (value) => value,
      (err: unknown) => expect.unreachable(`retrying run A's final flush after run B final-flushed must not throw (got ${String(err)})`),
    );
    expect(retriedA, "retried run A flush returns run A's saved { flushedBatch, totals }, not run B's").toEqual(firstA);
    expect(deps.storeBatch, 'retried run A flush does not call storeBatch again').toHaveBeenCalledTimes(2);

    const retriedB = await flushBatchRun(session, deps, runB);
    expect(retriedB, "retried run B flush still returns run B's saved result").toEqual(firstB);
    expect(deps.storeBatch, 'retried run B flush does not call storeBatch again').toHaveBeenCalledTimes(2);
  });

  it('rejects startBatchRun with ActiveRunConflictError while another run is active unless replaceRunId names it', async () => {
    const { deps } = makeDeps();
    const input = { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) };
    const { runId: firstRunId } = await startBatchRun(session, deps, input);
    await processBatchFile(session, deps, { runId: firstRunId, filename: 'a.jpg', stream: toStream(distinctPhotos[1]!) });
    const firstRun = session.activeRun!;
    const firstTempDir = firstRun.tempDir;
    const stagedFiles = await readdir(firstTempDir);
    expect(stagedFiles, 'first run has one staged file').toHaveLength(1);

    for (const [label, extra] of [
      ['without replaceRunId', {}],
      ['with a stale replaceRunId', { replaceRunId: `${firstRunId}-stale` }],
    ] as const) {
      const err = await startBatchRun(session, deps, { ...input, ...extra }).then(
        () => expect.unreachable(`startBatchRun ${label} must throw while a run is active`),
        (caught: unknown) => caught,
      );
      expect(err, `startBatchRun ${label} throws ActiveRunConflictError`).toBeInstanceOf(ActiveRunConflictError);
      expect((err as ActiveRunConflictError).activeRunId, `ActiveRunConflictError ${label} carries the active runId`).toBe(firstRunId);
      expect(session.activeRun, `active run left untouched ${label}`).toBe(firstRun);
      expect(firstRun.staged, `staged files left untouched ${label}`).toHaveLength(1);
      expect(await readdir(firstTempDir), `staged temp file still on disk ${label}`).toEqual(stagedFiles);
    }

    const { runId: secondRunId } = await startBatchRun(session, deps, { ...input, replaceRunId: firstRunId });
    expect(secondRunId, 'replacing run gets a new runId').not.toBe(firstRunId);
    expect(session.activeRun?.runId, 'replacement run is now active').toBe(secondRunId);
    expect(await exists(firstTempDir), "replaced run's tempDir removed").toBe(false);

    await flushBatchRun(session, deps, secondRunId);
  });
});
