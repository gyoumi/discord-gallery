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
        if (result.status !== 'rejected') {
          expect(result.id, `file ${i + 1} returns an image id`).toBeTruthy();
          expect(result.size, `file ${i + 1} reports positive stripped size`).toBeGreaterThan(0);
          expect(result.mime, `file ${i + 1} reports image/jpeg`).toBe('image/jpeg');
          expect(result.flushedBatches, `no batch flushed on file ${i + 1}`).toEqual([]);
        }
      } else if (i === 9) {
        expect(result.status, '10th file triggers auto-flush and reports stored').toBe('stored');
        if (result.status !== 'rejected') {
          expect(result.flushedBatches, '10th file returns the flushed first batch').toHaveLength(1);
          expect(result.totals, 'totals after 10th file auto-flush').toEqual({ uploaded: 10, rejected: 0, batches: 1 });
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
    expect(queue, 'flushes run through deps.queue').toHaveBeenCalledTimes(2);
    expect(refreshAvatar, 'refreshAvatar called once at end of run').toHaveBeenCalledTimes(1);
    expect(refreshAvatar, 'refreshAvatar called with session userId').toHaveBeenCalledWith('u1');
    expect(session.totals, 'session totals reflect 12 uploaded across 2 batches').toEqual({ uploaded: 12, rejected: 0, batches: 2 });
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
    expect(session.totals, 'totals count 11 uploaded, 1 rejected, 2 batches').toEqual({ uploaded: 11, rejected: 1, batches: 2 });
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
    expect(session.totals, 'totals track 2 uploaded and 3 rejected').toEqual({ uploaded: 2, rejected: 3, batches: 1 });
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
});
