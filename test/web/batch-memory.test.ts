/*
 * Per-file memory logging in the batch path (spec "per-step memory logging for photo preparation", section 4):
 * batch.file carries heapTotalMb, rssAnonMb, rssFileMb, the RSS change after each step (rssStepsMb) and, for a JPEG,
 * a size-only summary of its structure (jpeg); batch.file.start carries the three new memory fields.
 * Uses the real prepareMedia, so the prepare steps are the real ones.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeKey } from '../../src/bot/views/storage.js';
import { serial } from '../../src/core/serial.js';
import { describeJpegStructure } from '../../src/media/strip.js';
import { processBatchFile, startBatchRun, type BatchDeps } from '../../src/web/batch.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';
import { captureEvents, type LoggedEvent } from '../log-capture.js';
import { phoneJpeg, phonePng, uprightPng } from '../media/fixtures.js';
import { DM_DEST } from './server-harness.js';

const MiB = 1024 * 1024;

/** Text that must never appear in any log line: it is only ever part of the filenames sent. */
const SECRET = 'Grandmas-Secret-Garden';

const MEMORY_KEYS = ['heapTotalMb', 'rssAnonMb', 'rssFileMb'];
const FILE_BASE_KEYS = ['evt', 'session', 'run', 'ext', 'bytes', 'outcome', 'receiveMs', 'prepareMs', 'rssMb', 'availMb', ...MEMORY_KEYS];
const START_KEYS = ['evt', 'session', 'run', 'ext', 'bytes', 'rssMb', 'availMb', ...MEMORY_KEYS];
const IMAGE_STEPS = ['read', 'strip', 'verify', 'extract', 'write'];
const STRUCTURE_KEYS = ['exifKb', 'xmpKb', 'app2Kb', 'mpfImages', 'trailerKb'];

async function* toStream(buf: Buffer, chunkSize = 8 * 1024): AsyncIterable<Uint8Array> {
  for (let i = 0; i < buf.length; i += chunkSize) yield buf.subarray(i, Math.min(i + chunkSize, buf.length));
}

const box = (type: string, ...body: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + Buffer.concat(body).length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...body]);
};
/** Stripping succeeds but verification rejects it (no image in the container): reaches strip and verify, not extract. */
const EMPTY_HEIC = Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1')), box('meta', Buffer.alloc(4))]);

/** Checks the memory fields batch.file and batch.file.start both carry. */
function expectMemoryFields(e: LoggedEvent, label: string) {
  expect(typeof e.heapTotalMb, `${label}: heapTotalMb is a number (got ${String(e.heapTotalMb)})`).toBe('number');
  for (const key of ['rssAnonMb', 'rssFileMb']) {
    expect(key in e, `${label}: has a ${key} key (null where /proc/self/status can't be read)`).toBe(true);
    expect(e[key] === null || typeof e[key] === 'number', `${label}: ${key} is a number or null (got ${String(e[key])})`).toBe(true);
  }
}

/** Checks rssStepsMb has exactly `steps` as keys in that order, each a finite number of MiB at one decimal. */
function expectSteps(e: LoggedEvent, label: string, steps: string[]) {
  const value = e.rssStepsMb as Record<string, unknown> | undefined;
  expect(value !== null && typeof value === 'object', `${label}: rssStepsMb is an object (got ${JSON.stringify(value)})`).toBe(true);
  expect(Object.keys(value ?? {}), `${label}: rssStepsMb has exactly the steps reached, in order: ${steps.join(', ')}`).toEqual(steps);
  for (const [step, mb] of Object.entries(value ?? {})) {
    expect(typeof mb === 'number' && Number.isFinite(mb), `${label}: rssStepsMb.${step} is a finite number (got ${String(mb)})`).toBe(true);
    expect(Math.round((mb as number) * 10) / 10, `${label}: rssStepsMb.${step} (${String(mb)}) is MiB rounded to one decimal`).toBe(mb);
  }
}

let jpeg: Buffer;
let png: Buffer;

beforeAll(async () => {
  const upright = await uprightPng();
  [jpeg, png] = await Promise.all([phoneJpeg(upright, 6), phonePng(upright)]);
});

describe('batch.file memory and structure fields', () => {
  let tempBaseDir = '';
  let session: BatchSession;
  let log: ReturnType<typeof captureEvents>;

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'batch-memory-test-'));
    session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
    log = captureEvents();
  });

  afterEach(async () => {
    log.restore();
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  function makeDeps(): BatchDeps {
    return {
      getDestination: vi.fn(async () => DM_DEST),
      getTargets: vi.fn(async () => []),
      requireTargets: vi.fn(async () => []),
      storeBatch: vi.fn(async () => {
        throw new Error('storeBatch is not expected in these tests');
      }),
      refreshAvatar: vi.fn(async () => {}),
      queue: serial(),
      tempBaseDir,
    };
  }

  async function startRun(deps: BatchDeps) {
    const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    return runId;
  }

  const send = (deps: BatchDeps, runId: string, filename: string, buf: Buffer, extra: { fileKey?: string; contentLength?: number } = {}) =>
    processBatchFile(session, deps, {
      runId,
      filename,
      contentType: 'application/octet-stream',
      contentLength: extra.contentLength ?? buf.length,
      ...(extra.fileKey ? { fileKey: extra.fileKey } : {}),
      stream: toStream(buf),
    });

  function expectNoSecret() {
    for (const line of log.raw()) {
      expect(line.includes(SECRET), `no console.log line contains the filename text "${SECRET}" (line: ${line.slice(0, 160)})`).toBe(false);
    }
  }

  it('logs a staged JPEG with all five step deltas, the memory split and its structure, in the spec field order', async () => {
    const deps = makeDeps();
    const runId = await startRun(deps);
    const result = await send(deps, runId, `${SECRET} 1.JPG`, jpeg);
    expect(result.status, 'the phone JPEG is staged').toBe('staged');

    const [file] = log.named('batch.file');
    expect(file, 'one batch.file line for the staged JPEG').toBeDefined();
    expect(file, 'the staged JPEG line keeps its existing fields: ext jpg, outcome staged').toMatchObject({ ext: 'jpg', outcome: 'staged' });
    expect(
      Object.keys(file!),
      'batch.file for a staged JPEG: existing fields, then heapTotalMb, rssAnonMb, rssFileMb, rssStepsMb, jpeg (no reason)',
    ).toEqual([...FILE_BASE_KEYS, 'rssStepsMb', 'jpeg']);
    expectMemoryFields(file!, 'staged JPEG batch.file');
    expectSteps(file!, 'staged JPEG batch.file', IMAGE_STEPS);

    const structure = file!.jpeg as Record<string, unknown>;
    expect(Object.keys(structure ?? {}), 'jpeg has exactly exifKb, xmpKb, app2Kb, mpfImages, trailerKb, in that order').toEqual(STRUCTURE_KEYS);
    for (const key of STRUCTURE_KEYS) {
      expect(typeof structure[key], `jpeg.${key} is a number (got ${String(structure[key])})`).toBe('number');
    }
    expect(structure, 'jpeg is describeJpegStructure() of the received original (not of the stripped copy)').toEqual(describeJpegStructure(jpeg));
    expect(
      { exif: (structure.exifKb as number) > 0, xmp: (structure.xmpKb as number) > 0, trailer: (structure.trailerKb as number) > 0 },
      'the phone JPEG original has EXIF, XMP and trailing bytes, so all three are above 0 (the stripped copy would have none)',
    ).toEqual({ exif: true, xmp: true, trailer: true });
    expectNoSecret();
  });

  it('logs batch.file.start with heapTotalMb, rssAnonMb and rssFileMb after its existing fields', async () => {
    const deps = makeDeps();
    const runId = await startRun(deps);
    await send(deps, runId, `${SECRET} 2.jpg`, jpeg);

    const [start] = log.named('batch.file.start');
    expect(start, 'one batch.file.start line for the JPEG').toBeDefined();
    expect(Object.keys(start!), 'batch.file.start: session, run, ext, bytes, rssMb, availMb, then heapTotalMb, rssAnonMb, rssFileMb').toEqual(START_KEYS);
    expectMemoryFields(start!, 'batch.file.start');
    expect('rssStepsMb' in start!, 'batch.file.start has no rssStepsMb (it is logged before any step)').toBe(false);
    expectNoSecret();
  });

  it('logs no jpeg field for a staged PNG, but still all five steps', async () => {
    const deps = makeDeps();
    const runId = await startRun(deps);
    const result = await send(deps, runId, `${SECRET} 3.png`, png);
    expect(result.status, 'the phone PNG is staged').toBe('staged');

    const [file] = log.named('batch.file');
    expect(Object.keys(file!), 'batch.file for a staged PNG: existing fields, the memory split and rssStepsMb, with no jpeg and no reason').toEqual([
      ...FILE_BASE_KEYS,
      'rssStepsMb',
    ]);
    expectSteps(file!, 'staged PNG batch.file', IMAGE_STEPS);
    expectNoSecret();
  });

  it('logs only the steps reached, and reason last, for a file rejected after verification', async () => {
    const deps = makeDeps();
    const runId = await startRun(deps);
    const result = await send(deps, runId, `${SECRET} 4.heic`, EMPTY_HEIC);
    expect(result.status, 'an empty HEIC container is rejected').toBe('rejected');

    const [file] = log.named('batch.file');
    expect(file, 'the rejected HEIC line has outcome rejected and ext heic').toMatchObject({ outcome: 'rejected', ext: 'heic' });
    expect(
      Object.keys(file!),
      'batch.file for a HEIC rejected while preparing: existing fields, the memory split, rssStepsMb, then reason (no jpeg: not a JPEG)',
    ).toEqual([...FILE_BASE_KEYS, 'rssStepsMb', 'reason']);
    expectSteps(file!, 'HEIC rejected for leftovers', ['read', 'strip', 'verify']);
    expectNoSecret();
  });

  it('logs no rssStepsMb and no jpeg for a JPEG refused by Content-Length before preparing', async () => {
    const deps = makeDeps();
    const runId = await startRun(deps);
    const result = await send(deps, runId, `${SECRET} 5.jpg`, jpeg, { contentLength: DM_DEST.sizeLimit + MiB });
    expect(result.status, 'a JPEG whose Content-Length is over the 20 MiB DM limit is rejected').toBe('rejected');

    const [file] = log.named('batch.file');
    expect(file, 'the refused file still logs one batch.file').toBeDefined();
    expect(Object.keys(file!), 'batch.file for a file refused by Content-Length: existing fields, the memory split, then reason (no rssStepsMb, no jpeg)').toEqual([
      ...FILE_BASE_KEYS,
      'reason',
    ]);
    expectMemoryFields(file!, 'refused JPEG batch.file');
    expect(log.named('batch.file.start'), 'a file refused by Content-Length logs no batch.file.start').toEqual([]);
    expectNoSecret();
  });

  it('logs no rssStepsMb and no jpeg for a replayed X-File-Key', async () => {
    const deps = makeDeps();
    const runId = await startRun(deps);
    await send(deps, runId, `${SECRET} 6.jpg`, jpeg, { fileKey: 'key-1' });
    await send(deps, runId, `${SECRET} 6.jpg`, jpeg, { fileKey: 'key-1' });

    const [first, replay] = log.named('batch.file');
    expect([first?.outcome, replay?.outcome], "the first attempt is 'staged' and the retry 'replayed'").toEqual(['staged', 'replayed']);
    expect(Object.keys(first!), 'the first attempt of the JPEG logs rssStepsMb and jpeg').toEqual([...FILE_BASE_KEYS, 'rssStepsMb', 'jpeg']);
    expect(Object.keys(replay!), 'the replayed JPEG logs the existing fields and the memory split only (no rssStepsMb, no jpeg, no reason)').toEqual(
      FILE_BASE_KEYS,
    );
    expectMemoryFields(replay!, 'replayed batch.file');
    expectNoSecret();
  });
});
