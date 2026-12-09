/*
 * Splitting oversized videos on the batch upload web page (web-split spec).
 *
 * Contract these tests assume (src/web/batch.ts, src/web/server.ts):
 *   - The page marks a video with the request header `X-File-Kind: video` on POST /file. The server passes it to
 *     processBatchFile as `BatchFileInput.video: true` (absent/false otherwise). With it, the receive limit (and the
 *     Content-Length check) is MAX_SPLIT_BYTES instead of run.sizeLimit; without it nothing changes.
 *   - Over run.sizeLimit, a body that sniffs as a video is cut with `splitVideo` imported from src/media/split.ts,
 *     called inside deps.queue as splitVideo(<received file inside run.tempDir>, <dir inside run.tempDir>, run.sizeLimit,
 *     Math.min(run.sizeLimit, 25 MiB)): parts may be up to the run's limit, but cuts aim at 25 MiB (webSplitPartBytes).
 *     A body that doesn't sniff as a video is rejected with a reason ending in run.overLimit (never split).
 *   - A video declared (Content-Length) over MAX_SPLIT_BYTES is rejected before receiving, with a reason holding its
 *     size and "over the 500 MB the bot can split".
 *   - Rejected from splitVideo -> { status: 'rejected', reason: <its message> }; any other error -> reason
 *     "couldn't be split" (logged with describeError only).
 *   - New FileResult variant:
 *       { status: 'split';
 *         parts: { id: string; name: string; size: number; mime: string;
 *                  status: 'staged' | 'stored' | 'repeat' | 'rejected'; reason?: string }[];   // in part order
 *         flushedBatches: FlushedBatch[]; totals: BatchTotals }
 *     A part's status is where it stands when the response is sent: 'stored' if a flush during this request stored it.
 *     Part names are partName(customName ?? defaultName(filename, meta.takenAt), n, N); every Ready for a part has
 *     `name` set to that, source.name = the uploaded filename, prepared.ext/mime/meta from the split.
 *   - totals count parts as files (uploaded on flush, rejected for a rejected part); the source video itself is not
 *     counted.
 *   - storage (GET /state, POST /start, 409 STORAGE_CHANGED) gains `maxSplitBytes: MAX_SPLIT_BYTES`.
 *   - batch.file logs outcome 'split' with `parts: <part count>`, never the filename or part names.
 *   - Keyed retries (X-File-Key) replay a split result without splitting again.
 *   - Types: FileResult is one union that includes the split member; processBatchFile(session, deps, input:
 *     BatchFileInput): Promise<FileResult>, with `video?: boolean` on BatchFileInput (no overloads).
 *   - A flush that fails partway through a split, after an earlier flush in the same request stored some parts:
 *     BatchFlushError gains `flushedBatches: FlushedBatch[]` (the batches stored earlier in that request, [] when none),
 *     and the 502 BATCH_FLUSH_FAILED body carries it as `flushedBatches` next to error, failedIds and savedCount.
 *     savedCount and the session totals (GET /state) include the stored parts; failedIds lists the parts in the failed
 *     flush. A keyed retry replays the same failure, flushedBatches included.
 *   - That failure also carries the split's part list as of the failure: `parts` on BatchFlushError and in the 502 body,
 *     shaped like the split result's parts ({ id, name, size, mime, status, reason? }, in part order). Parts stored by
 *     an earlier flush are 'stored' (or 'repeat'), parts rejected before the failure are 'rejected' with their reason,
 *     and parts in the failed flush or never flushed are 'failed'. The keyed replay carries the same parts.
 *   - When a split ends in BatchFlushError, one batch.file line is still logged for the source: outcome 'flushFailed',
 *     `parts: N`, and no filename, part names or raw error text.
 *   - Session totals gain `repeats`: each successful flush adds the number of already-uploaded items it filed (single
 *     files and split parts alike). Every /file result, /flush result and GET /state carries it. (The
 *     batch.session.end log keeps uploaded/rejected/batches only.)
 *   - When the storage changes (StorageChangedError, 409 STORAGE_CHANGED) at a flush after an earlier flush in the same
 *     split request stored parts: the error carries `flushedBatches` (the earlier stored batches) and `parts` (same
 *     shape as the flush-failure parts: stored/repeat parts as stored, every other part 'failed' with reason
 *     "storage changed; upload the rest again"), and the 409 body adds both. A keyed replay returns the same 409 body
 *     without splitting or storing again. When nothing was stored yet, the 409 body is unchanged (no flushedBatches or
 *     parts), so the page requeues the whole video.
 *   - `parts` is attached only when at least one of this video's parts was stored (or a repeat). If the request's flushes
 *     stored only earlier files before the storage changed, the 409 carries those batches as `flushedBatches` but no
 *     `parts`, so the page applies them and requeues the whole video.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeKey, shortPlace } from '../../src/bot/views/storage.js';
import { formatSize } from '../../src/bot/views/upload.js';
import { defaultName } from '../../src/core/names.js';
import { serial } from '../../src/core/serial.js';
import { Rejected } from '../../src/media/prepare.js';
import { MAX_SPLIT_BYTES, splitVideo } from '../../src/media/split.js';
import {
  BatchFlushError,
  InvalidRunError,
  StorageChangedError,
  processBatchFile,
  startBatchRun,
  type ActiveBatchRun,
  type BatchDeps,
  type FileResult,
} from '../../src/web/batch.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';
import { captureEvents, expectedMb } from '../log-capture.js';
import { phoneVideo } from '../media/video-fixtures.js';
import { createServerHarness, type Destination, type StoredCall } from './server-harness.js';

vi.mock('../../src/media/split.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/split.js')>();
  return { ...actual, splitVideo: vi.fn(actual.splitVideo) };
});

const actualSplit = (await vi.importActual<typeof import('../../src/media/split.js')>('../../src/media/split.js')).splitVideo;

const MiB = 1024 * 1024;

type Flushed = {
  messageId: string | null;
  images: { id: string; name: string; mime: string }[];
  repeats: { id: string; name: string }[];
  gone: { id: string }[];
};
type Totals = { uploaded: number; rejected: number; batches: number; repeats: number };
type PartJson = { id?: string; name: string; size: number; mime: string; status: string; reason?: string };
type FileJson = {
  status: string;
  reason?: string;
  id?: string;
  parts?: PartJson[];
  flushedBatches?: Flushed[];
  totals?: Totals;
};

/** An 8 s H.264 MP4 (keyframe every second, about 135 KB) with a creation time and location, as a phone writes. */
let VIDEO: Buffer;
/** The run's per-file limit in these tests: a third of VIDEO, so it splits into a few parts (4 with the fixture). */
let LIMIT: number;
/** A DM destination whose limit is LIMIT. */
let TINY: Destination;
/** An 8 s WebM cut off at 70%: still sniffs as a video, but splitVideo refuses it as cut off. */
let CUT_WEBM: Buffer;
/** What splitVideo itself makes of VIDEO at LIMIT (part sizes and hashes), for comparing with what the server stored. */
let EXPECTED: { count: number; meta: { takenAt: string | null; lat: number | null; lon: number | null }; part1: Buffer };
let fixtureDir = '';

beforeAll(async () => {
  VIDEO = await phoneVideo({ container: 'mp4', seconds: 8, keyframeEvery: 30 });
  LIMIT = Math.ceil(VIDEO.length / 3);
  TINY = { storage: { kind: 'dm' }, place: { kind: 'dm' }, sizeLimit: LIMIT };
  const webm = await phoneVideo({ container: 'webm', seconds: 8, keyframeEvery: 30 });
  CUT_WEBM = webm.subarray(0, Math.floor(webm.length * 0.7));
  fixtureDir = await mkdtemp(join(tmpdir(), 'web-video-split-fixture-'));
  await writeFile(join(fixtureDir, 'original'), VIDEO);
  const split = await actualSplit(join(fixtureDir, 'original'), fixtureDir, LIMIT);
  EXPECTED = { count: split.parts.length, meta: split.meta, part1: await readFile(split.parts[0]!.file) };
}, 60_000);

afterAll(async () => {
  if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
});

const overLimit = () => `over the ${formatSize(LIMIT)} limit for ${shortPlace(TINY.place)}`;
const partNameOf = (base: string, n: number, total: number) => `${base} (part ${n} of ${total})`;
const VIDEO_HEADERS = { 'Content-Type': 'video/mp4', 'X-File-Kind': 'video' };

/** A body that is clearly not a video: a JPEG header followed by `size` bytes of filler. */
const notAVideo = (size: number) => Buffer.concat([Buffer.from('ffd8ffe000104a46494600', 'hex'), Buffer.alloc(size, 0x41)]);

function describeResult(json: FileJson): string {
  if (json.status === 'rejected') return `rejected with reason ${JSON.stringify(json.reason)}`;
  if (json.status === 'split') return `split into ${json.parts?.length} parts: ${JSON.stringify(json.parts?.map((p) => [p.name, p.status, p.reason]))}`;
  return JSON.stringify(json).slice(0, 300);
}

/** What is left in a run directory: names, and whether each is a directory. */
async function listing(dir: string): Promise<{ name: string; dir: boolean }[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

describe('POST /file splits an oversized video into parts', () => {
  const harness = createServerHarness();
  let log: ReturnType<typeof captureEvents>;

  beforeEach(async () => {
    await harness.setup();
    log = captureEvents();
    vi.mocked(splitVideo).mockClear();
    vi.mocked(splitVideo).mockImplementation(actualSplit);
  });

  afterEach(async () => {
    log.restore();
    await harness.cleanup();
  });

  async function client(depsOverrides: Partial<BatchDeps> = {}) {
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides });
    const start = await c.postJson('/start', { galleryIds: ['G1'], caption: 'Kyoto day', storagePlaceKey: placeKey(TINY.place) });
    expect(start.status, 'setup: POST /start on the small DM destination succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };
    const tempDir = (c.session.activeRun as ActiveBatchRun).tempDir;
    return { ...c, runId, tempDir };
  }

  async function postVideo(c: Awaited<ReturnType<typeof client>>, filename: string, bytes: Buffer, extra: Record<string, string> = {}) {
    const res = await c.postFile(c.runId, filename, bytes, { ...VIDEO_HEADERS, ...extra });
    expect(res.status, `POST /file for ${filename} (${bytes.length} bytes, X-File-Kind: video) answers 200`).toBe(200);
    return (await res.json()) as FileJson;
  }

  it('stages a video over the limit as parts "Name (part n of N)", each at most the limit, and the final flush stores them with the run caption, galleries and the video metadata', { timeout: 60_000 }, async () => {
    const c = await client();
    const json = await postVideo(c, 'Kyoto trip.mp4', VIDEO);
    const what = `a ${VIDEO.length}-byte MP4 'Kyoto trip.mp4' sent with X-File-Kind: video to a run whose limit is ${LIMIT} bytes`;

    expect(json.status, `${what} must be split, not rejected; got ${describeResult(json)}`).toBe('split');
    const parts = json.parts ?? [];
    expect(parts.length, `${what}: splitVideo makes ${EXPECTED.count} parts of the fixture at this limit, so the result lists ${EXPECTED.count} parts`).toBe(EXPECTED.count);
    expect(parts.length, `${what}: a split always has at least 2 parts`).toBeGreaterThanOrEqual(2);
    expect(
      parts.map((p) => p.name),
      `${what}: parts are named partName(defaultName('Kyoto trip.mp4'), n, N) = "Kyoto trip (part n of N)", in order`,
    ).toEqual(parts.map((_, i) => partNameOf('Kyoto trip', i + 1, parts.length)));
    for (const [i, p] of parts.entries()) {
      expect(p.status, `${what}: part ${i + 1} fits a 10-file / 25 MiB batch, so it is 'staged' (not flushed yet)`).toBe('staged');
      expect(typeof p.id === 'string' && p.id.length > 0, `${what}: part ${i + 1} has a staged item id (got ${String(p.id)})`).toBe(true);
      expect(p.size, `${what}: part ${i + 1} is at most the ${LIMIT}-byte limit (got ${p.size})`).toBeLessThanOrEqual(LIMIT);
      expect(p.mime, `${what}: part ${i + 1} is a video/mp4`).toBe('video/mp4');
    }
    expect(new Set(parts.map((p) => p.id)).size, `${what}: every part has its own id`).toBe(parts.length);
    expect(json.flushedBatches, `${what}: nothing was flushed while staging ${parts.length} small parts`).toEqual([]);
    expect(json.totals, `${what}: nothing is stored or rejected yet, so totals stay at zero`).toEqual({ uploaded: 0, rejected: 0, batches: 0, repeats: 0 });
    expect(
      vi.mocked(splitVideo).mock.calls.map(([input, dir, max, target]) => ({ inRun: input.startsWith(c.tempDir) && dir.startsWith(c.tempDir), max, target })),
      `${what}: splitVideo is called once, on the received file and a directory both inside the run's temp dir ${c.tempDir}, with maxPartBytes = the run's limit ${LIMIT} and targetBytes = min(limit, 25 MiB) = ${Math.min(LIMIT, 25 * MiB)}`,
    ).toEqual([{ inRun: true, max: LIMIT, target: Math.min(LIMIT, 25 * MiB) }]);

    const left = await listing(c.tempDir);
    expect(
      left.filter((e) => e.dir || e.name.startsWith('received-')),
      `${what}: after the response the run dir holds no received original and no split directory (got ${JSON.stringify(left)})`,
    ).toEqual([]);
    expect(left.length, `${what}: the run dir holds exactly one file per staged part (got ${JSON.stringify(left)})`).toBe(parts.length);

    const flush = await c.postJson('/flush', { runId: c.runId });
    expect(flush.status, 'the final flush succeeds').toBe(200);
    const flushed = (await flush.json()) as { flushedBatch: Flushed; totals: Totals };
    expect(c.storedCalls.length, 'all parts fit one message, so the final flush calls storeBatch once').toBe(1);
    const [call] = c.storedCalls as [StoredCall];
    expect(call.ready.map((r) => r.id), 'storeBatch gets the staged parts, by their ids, in part order').toEqual(parts.map((p) => p.id));
    expect(call.ready.map((r) => r.name), 'each Ready carries its part name').toEqual(parts.map((p) => p.name));
    for (const [i, r] of call.ready.entries()) {
      const label = `stored part ${i + 1}`;
      expect(r.prepared.data.length, `${label}: its bytes are at most the ${LIMIT}-byte limit`).toBeLessThanOrEqual(LIMIT);
      expect(r.prepared.data.length, `${label}: its bytes match the size the split result reported`).toBe(parts[i]!.size);
      expect({ ext: r.prepared.ext, mime: r.prepared.mime }, `${label}: ext and mime come from the split`).toEqual({ ext: 'mp4', mime: 'video/mp4' });
      expect(r.source.name, `${label}: source.name is the uploaded filename`).toBe('Kyoto trip.mp4');
      expect(
        { takenAt: r.prepared.meta.takenAt, lat: r.prepared.meta.lat, lon: r.prepared.meta.lon },
        `${label}: date taken and location come from the split's meta (the original video's), ${JSON.stringify(EXPECTED.meta)}`,
      ).toEqual({ takenAt: EXPECTED.meta.takenAt, lat: EXPECTED.meta.lat, lon: EXPECTED.meta.lon });
    }
    expect(call.caption, "parts get the run's caption").toBe('Kyoto day');
    expect(call.accesses.map((a) => a.gallery.id), "parts go to the run's galleries").toEqual(['G1']);
    expect(call.destination, 'storeBatch gets the real destination').toEqual(TINY);
    expect(flushed.flushedBatch.images.map((i) => i.id), 'the final flush reports every part stored, by part id').toEqual(parts.map((p) => p.id));
    expect(flushed.totals, `totals count each of the ${parts.length} parts as an uploaded file, in 1 batch, with no repeats`).toEqual({
      uploaded: parts.length,
      rejected: 0,
      batches: 1,
      repeats: 0,
    });
  });

  it('flushes parts within maxFilesPerMessage and maxUploadBytes while staging them, the received original already gone when storeBatch runs', { timeout: 60_000 }, async () => {
    const maxFiles = 2;
    const maxBytes = Math.floor(LIMIT * 1.5);
    let c!: Awaited<ReturnType<typeof client>>;
    const dirAtStore: { name: string; dir: boolean }[][] = [];
    const inner = vi.fn();
    c = await client({
      maxFilesPerMessage: maxFiles,
      maxUploadBytes: maxBytes,
      storeBatch: vi.fn(async (input: StoredCall) => {
        dirAtStore.push(await listing(c.tempDir));
        inner(input);
        return {
          status: 'stored' as const,
          messageId: `msg-${inner.mock.calls.length}`,
          images: input.ready.map((r) => ({ name: r.name ?? defaultName(r.source.name), url: 'https://cdn.example/x', mime: r.prepared.mime })),
          galleries: ['Kyoto'],
          differs: [],
          skipped: [],
          repeats: [],
          alreadyIn: [],
          gone: [],
        };
      }),
    });
    const json = await postVideo(c, 'Kyoto trip.mp4', VIDEO);
    const what = `a ${VIDEO.length}-byte video split at ${LIMIT} bytes into ${EXPECTED.count} parts, with ${maxFiles} files and ${maxBytes} bytes per message`;
    expect(json.status, `${what}: must be split; got ${describeResult(json)}`).toBe('split');
    const parts = json.parts ?? [];
    expect(
      (json.flushedBatches ?? []).length,
      `${what}: never more than ${maxFiles} staged files, so staging ${parts.length} parts must flush at least once during the request`,
    ).toBeGreaterThanOrEqual(1);
    const storedInRequest = new Set((json.flushedBatches ?? []).flatMap((b) => b.images.map((i) => i.id)));
    for (const [i, p] of parts.entries()) {
      expect(
        p.status,
        `${what}: part ${i + 1} (id ${p.id}) is ${storedInRequest.has(p.id!) ? '' : 'not '}in this response's flushedBatches, so its status is ${storedInRequest.has(p.id!) ? "'stored'" : "'staged'"}`,
      ).toBe(storedInRequest.has(p.id!) ? 'stored' : 'staged');
    }

    const flush = await c.postJson('/flush', { runId: c.runId });
    expect(flush.status, 'the final flush succeeds').toBe(200);
    const final = (await flush.json()) as { flushedBatch: Flushed | null; totals: Totals };

    const calls = inner.mock.calls.map(([input]) => input as StoredCall);
    for (const [i, call] of calls.entries()) {
      const sizes = call.ready.map((r) => r.prepared.data.length);
      expect(call.ready.length, `storeBatch call ${i + 1} holds at most ${maxFiles} files (got ${call.ready.length})`).toBeLessThanOrEqual(maxFiles);
      expect(
        call.ready.length === 1 || sizes.reduce((a, b) => a + b, 0) <= maxBytes,
        `storeBatch call ${i + 1} holds one file or at most ${maxBytes} bytes in total (sizes ${JSON.stringify(sizes)})`,
      ).toBe(true);
      for (const size of sizes) expect(size, `storeBatch call ${i + 1}: every part is at most the ${LIMIT}-byte limit`).toBeLessThanOrEqual(LIMIT);
    }
    for (const [i, entries] of dirAtStore.entries()) {
      expect(
        entries.filter((e) => e.name.startsWith('received-')),
        `when storeBatch call ${i + 1} ran, the received original was already deleted from the run dir (got ${JSON.stringify(entries)})`,
      ).toEqual([]);
    }
    expect(
      calls.flatMap((call) => call.ready.map((r) => r.id)),
      `across all ${calls.length} storeBatch calls, every part is stored exactly once, in part order`,
    ).toEqual(parts.map((p) => p.id));
    expect(
      calls.flatMap((call) => call.ready.map((r) => r.name)),
      'every stored part carries its "Kyoto trip (part n of N)" name',
    ).toEqual(parts.map((_, i) => partNameOf('Kyoto trip', i + 1, parts.length)));
    expect(final.totals, `totals count the ${parts.length} parts as uploaded files in ${calls.length} batches, with no repeats`).toEqual({
      uploaded: parts.length,
      rejected: 0,
      batches: calls.length,
      repeats: 0,
    });
  });

  it('names parts after X-Custom-Name when given, and logs one batch.file line with outcome split and the part count but never the filename or names', { timeout: 60_000 }, async () => {
    const c = await client();
    const json = await postVideo(c, 'Kyoto-Secret.mp4', VIDEO, { 'X-Custom-Name': encodeURIComponent('Temple walk') });
    expect(json.status, `a video over the limit with a custom name must be split; got ${describeResult(json)}`).toBe('split');
    const parts = json.parts ?? [];
    expect(parts.map((p) => p.name), 'parts take the custom name: "Temple walk (part n of N)"').toEqual(
      parts.map((_, i) => partNameOf('Temple walk', i + 1, parts.length)),
    );

    const files = log.named('batch.file');
    expect(files.length, 'one batch.file line for the source video (not one per part)').toBe(1);
    const line = files[0]!;
    expect(
      { outcome: line.outcome, parts: line.parts, ext: line.ext, bytes: line.bytes },
      `batch.file for the split: outcome 'split', parts ${parts.length}, ext 'mp4', bytes = the received size in MiB (${expectedMb(VIDEO.length)})`,
    ).toEqual({ outcome: 'split', parts: parts.length, ext: 'mp4', bytes: expectedMb(VIDEO.length) });
    expect('reason' in line, 'a split has no rejection reason in its batch.file line').toBe(false);
    for (const key of ['session', 'run', 'receiveMs', 'prepareMs', 'rssMb', 'availMb', 'heapTotalMb', 'rssAnonMb', 'rssFileMb']) {
      expect(key in line, `batch.file for a split keeps the usual field '${key}'`).toBe(true);
    }
    for (const raw of log.raw()) {
      for (const secret of ['Kyoto-Secret', 'Temple', 'part 1 of']) {
        expect(raw.includes(secret), `no log line contains '${secret}' (a filename or part name); line: ${raw.slice(0, 200)}`).toBe(false);
      }
    }
  });

  it('rejects a video over the limit sent without X-File-Kind: video with the existing over-limit text, without splitting', async () => {
    const c = await client();
    const res = await c.postFile(c.runId, 'Kyoto trip.mp4', VIDEO, { 'Content-Type': 'video/mp4' });
    const json = (await res.json()) as FileJson;
    expect(
      json,
      `a ${VIDEO.length}-byte MP4 without X-File-Kind: video over a ${LIMIT}-byte limit is rejected by Content-Length as before, reason ${JSON.stringify(`${formatSize(VIDEO.length)}, ${overLimit()}`)}; got ${describeResult(json)}`,
    ).toMatchObject({ status: 'rejected', reason: `${formatSize(VIDEO.length)}, ${overLimit()}` });
    expect(splitVideo, 'a file not marked as a video is never split').not.toHaveBeenCalled();
  });

  it('rejects a non-video over the limit marked X-File-Kind: video with the over-limit text after sniffing it, without splitting', async () => {
    const c = await client();
    const body = notAVideo(LIMIT * 2);
    const res = await c.postFile(c.runId, 'fake.mp4', body, VIDEO_HEADERS);
    const json = (await res.json()) as FileJson;
    expect(json.status, `a ${body.length}-byte body starting like a JPEG, marked as a video, is over the ${LIMIT}-byte limit and not a video: rejected; got ${describeResult(json)}`).toBe('rejected');
    expect(
      json.reason?.endsWith(overLimit()),
      `its reason is the existing over-limit text ending in ${JSON.stringify(overLimit())} (not a split error); got ${JSON.stringify(json.reason)}`,
    ).toBe(true);
    expect(splitVideo, 'bytes that do not sniff as MP4/MOV/WebM are never passed to splitVideo').not.toHaveBeenCalled();
    expect(json.totals, 'the rejected file counts once in totals.rejected').toEqual({ uploaded: 0, rejected: 1, batches: 0, repeats: 0 });
    expect(await listing(c.tempDir), 'the received body is removed from the run dir').toEqual([]);
  });

  it('turns a Rejected from splitting (a WebM cut off partway) into a rejection with its message, leaving no temp files', { timeout: 60_000 }, async () => {
    const c = await client();
    const res = await c.postFile(c.runId, 'cut.webm', CUT_WEBM, { 'Content-Type': 'video/webm', 'X-File-Kind': 'video' });
    const json = (await res.json()) as FileJson;
    expect(
      json.status,
      `a ${CUT_WEBM.length}-byte WebM cut off at 70% (over the ${LIMIT}-byte limit) is refused by splitVideo with a Rejected, which must become a rejection; got ${describeResult(json)}`,
    ).toBe('rejected');
    expect(
      json.reason,
      "the rejection reason is splitVideo's own Rejected message (\"seems to be cut off partway, so it wasn't uploaded\" or \"couldn't be read safely, so it wasn't uploaded\")",
    ).toMatch(/^(seems to be cut off partway, so it wasn't uploaded|couldn't be read safely, so it wasn't uploaded)$/);
    expect(json.totals, 'the cut-off video counts once in totals.rejected').toEqual({ uploaded: 0, rejected: 1, batches: 0, repeats: 0 });
    expect(c.storedCalls, 'nothing is stored').toEqual([]);
    expect(await listing(c.tempDir), 'neither the received original nor the split directory is left in the run dir').toEqual([]);
    const files = log.named('batch.file');
    expect(
      files.map((e) => ({ outcome: e.outcome, reason: e.reason })),
      'batch.file logs the rejection with its reason',
    ).toEqual([{ outcome: 'rejected', reason: json.reason }]);
  });

  it('replays a keyed retry of a split from the first answer without splitting, staging or storing again', { timeout: 60_000 }, async () => {
    const c = await client({ maxFilesPerMessage: 2 });
    const key = 'split-key-1';
    const first = await postVideo(c, 'Kyoto trip.mp4', VIDEO, { 'X-File-Key': key });
    expect(first.status, `setup: the first attempt is split; got ${describeResult(first)}`).toBe('split');
    const storedBefore = c.storedCalls.length;
    const stagedBefore = (c.session.activeRun as ActiveBatchRun).staged.map((s) => s.id);

    const again = await postVideo(c, 'Kyoto trip.mp4', VIDEO, { 'X-File-Key': key });
    expect(again, 'a retry with the same X-File-Key and run gets exactly the first split result back').toEqual(first);
    expect(vi.mocked(splitVideo).mock.calls.length, 'splitVideo ran once, for the first attempt only').toBe(1);
    expect(c.storedCalls.length, 'the retry stores nothing more').toBe(storedBefore);
    expect((c.session.activeRun as ActiveBatchRun).staged.map((s) => s.id), 'the retry stages nothing more').toEqual(stagedBefore);
    expect(log.named('batch.file').map((e) => e.outcome), "batch.file outcomes: 'split' then 'replayed'").toEqual(['split', 'replayed']);
  });

  it('rejects a part equal to an earlier file in the run as part of the split, and still stages and stores the other parts', { timeout: 60_000 }, async () => {
    const c = await client();
    const firstRes = await c.postFile(c.runId, 'first.mp4', EXPECTED.part1, { 'Content-Type': 'video/mp4' });
    const firstJson = (await firstRes.json()) as FileJson;
    expect(firstJson.status, `setup: the video's own first part (${EXPECTED.part1.length} bytes, under the limit) is staged as an ordinary file`).toBe('staged');

    const json = await postVideo(c, 'Kyoto trip.mp4', VIDEO);
    expect(json.status, `the whole video must still be split; got ${describeResult(json)}`).toBe('split');
    const parts = json.parts ?? [];
    const total = EXPECTED.count;
    expect(parts.length, `all ${total} parts are listed, the repeated one included`).toBe(total);
    expect(
      { name: parts[0]?.name, status: parts[0]?.status, reason: parts[0]?.reason },
      "part 1 equals file 1 of this run (first.mp4), so it is rejected with 'the same video as file 1'",
    ).toEqual({ name: partNameOf('Kyoto trip', 1, total), status: 'rejected', reason: 'the same video as file 1' });
    for (const [i, p] of parts.slice(1).entries()) {
      expect(p.status, `part ${i + 2} is new and still staged`).toBe('staged');
    }
    expect(json.totals, 'the rejected part counts once in totals.rejected (the source video itself is not counted)').toEqual({
      uploaded: 0,
      rejected: 1,
      batches: 0,
      repeats: 0,
    });

    const flush = await c.postJson('/flush', { runId: c.runId });
    expect(flush.status, 'the final flush succeeds').toBe(200);
    const names = c.storedCalls.flatMap((call) => call.ready.map((r) => r.name ?? `(default) ${r.source.name}`));
    expect(
      names,
      `stored: first.mp4 (no custom name), then parts 2..${total}, which keep their "part n of ${total}" numbering`,
    ).toEqual([`(default) first.mp4`, ...parts.slice(1).map((_, i) => partNameOf('Kyoto trip', i + 2, total))]);
  });

  it('keeps GET /state working while a split video is staged, with totals', { timeout: 60_000 }, async () => {
    const c = await client();
    const json = await postVideo(c, 'Kyoto trip.mp4', VIDEO);
    expect(json.status, `setup: split; got ${describeResult(json)}`).toBe('split');
    const res = await c.getState();
    expect(res.status, 'GET /state during a run with staged parts answers 200').toBe(200);
    const body = (await res.json()) as { totals: Totals };
    expect(body.totals, 'GET /state reports the session totals').toEqual({ uploaded: 0, rejected: 0, batches: 0, repeats: 0 });
  });
});

describe('storage.maxSplitBytes', () => {
  const harness = createServerHarness();

  beforeEach(async () => {
    await harness.setup();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it(`GET /state, POST /start and a 409 STORAGE_CHANGED all report storage.maxSplitBytes = MAX_SPLIT_BYTES (${MAX_SPLIT_BYTES})`, async () => {
    const c = await harness.authorizedClient({ dest: TINY });
    const state = (await (await c.getState()).json()) as { storage: { maxSplitBytes?: number; sizeLimit: number } };
    expect(state.storage.maxSplitBytes, `GET /state storage.maxSplitBytes must be ${MAX_SPLIT_BYTES}; got ${String(state.storage.maxSplitBytes)}`).toBe(MAX_SPLIT_BYTES);
    expect(state.storage.sizeLimit, 'storage.sizeLimit is unchanged').toBe(LIMIT);

    const start = await c.postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(TINY.place) });
    const started = (await start.json()) as { storage: { maxSplitBytes?: number } };
    expect(started.storage.maxSplitBytes, `POST /start storage.maxSplitBytes must be ${MAX_SPLIT_BYTES}; got ${String(started.storage.maxSplitBytes)}`).toBe(MAX_SPLIT_BYTES);

    const stale = await c.postJson('/start', {
      galleryIds: [],
      caption: '',
      storagePlaceKey: 'channel:000',
      replaceRunId: (c.session.activeRun as ActiveBatchRun).runId,
    });
    expect(stale.status, 'a stale storagePlaceKey gives 409').toBe(409);
    const conflict = (await stale.json()) as { storage: { maxSplitBytes?: number } };
    expect(conflict.storage.maxSplitBytes, `409 STORAGE_CHANGED storage.maxSplitBytes must be ${MAX_SPLIT_BYTES}; got ${String(conflict.storage.maxSplitBytes)}`).toBe(MAX_SPLIT_BYTES);
  });
});

describe('processBatchFile with video: true', () => {
  let tempBaseDir = '';
  let session: BatchSession;

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'web-video-split-direct-'));
    session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
    vi.mocked(splitVideo).mockClear();
    vi.mocked(splitVideo).mockImplementation(actualSplit);
  });

  afterEach(async () => {
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  async function start(overrides: Partial<BatchDeps> = {}) {
    const storedCalls: StoredCall[] = [];
    const deps: BatchDeps = {
      getDestination: vi.fn(async () => TINY),
      getTargets: vi.fn(async () => []),
      requireTargets: vi.fn(async () => []),
      storeBatch: vi.fn(async (input: StoredCall) => {
        storedCalls.push(input);
        return {
          status: 'stored' as const,
          messageId: `msg-${storedCalls.length}`,
          images: input.ready.map((r) => ({ name: r.name ?? defaultName(r.source.name), url: 'https://cdn.example/x', mime: r.prepared.mime })),
          galleries: [],
          differs: [],
          skipped: [],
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
    const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(TINY.place) });
    return { deps, runId, storedCalls, tempDir: (session.activeRun as ActiveBatchRun).tempDir };
  }

  async function* once(buf: Buffer): AsyncIterable<Uint8Array> {
    yield buf;
  }

  const show = (r: FileResult) => JSON.stringify(r).slice(0, 300);

  it('rejects by Content-Length a video declared over MAX_SPLIT_BYTES with its size and "over the 500 MB the bot can split", without receiving or splitting it', async () => {
    const { deps, runId } = await start();
    const declared = 600 * MiB;
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'huge.mp4',
      contentType: 'video/mp4',
      contentLength: declared,
      video: true,
      stream: once(VIDEO.subarray(0, 1024)),
    });
    expect(result.status, `a video declaring Content-Length ${declared} (over MAX_SPLIT_BYTES ${MAX_SPLIT_BYTES}) must be rejected; got ${show(result)}`).toBe('rejected');
    const reason = result.status === 'rejected' ? result.reason : '';
    expect(reason, `the reason names its size (${formatSize(declared)})`).toContain(formatSize(declared));
    expect(reason, `the reason says it is over the ${formatSize(MAX_SPLIT_BYTES)} the bot can split`).toContain(`over the ${formatSize(MAX_SPLIT_BYTES)} the bot can split`);
    expect(splitVideo, 'a video over the split ceiling is never split').not.toHaveBeenCalled();
  });

  it('keeps rejecting a non-video declared over the limit with the existing "<size>, over ..." text', async () => {
    const { deps, runId } = await start();
    const declared = LIMIT * 4;
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      contentLength: declared,
      stream: once(Buffer.alloc(1024)),
    });
    expect(
      result,
      `Content-Length ${declared} over a ${LIMIT}-byte limit without video: true keeps reason ${JSON.stringify(`${formatSize(declared)}, ${overLimit()}`)}; got ${show(result)}`,
    ).toMatchObject({ status: 'rejected', reason: `${formatSize(declared)}, ${overLimit()}` });
  });

  it('accepts a video declared between the limit and MAX_SPLIT_BYTES and splits it inside deps.queue', { timeout: 60_000 }, async () => {
    let depth = 0;
    const inner = serial();
    const { deps, runId } = await start({
      queue: async <T>(fn: () => Promise<T>) => inner(async () => {
        depth += 1;
        try {
          return await fn();
        } finally {
          depth -= 1;
        }
      }),
    });
    const depthAtSplit: number[] = [];
    vi.mocked(splitVideo).mockImplementationOnce(async (...args) => {
      depthAtSplit.push(depth);
      return actualSplit(...args);
    });
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'Kyoto trip.mp4',
      contentType: 'video/mp4',
      contentLength: VIDEO.length,
      video: true,
      stream: once(VIDEO),
    });
    expect(result.status, `a ${VIDEO.length}-byte video with video: true over the ${LIMIT}-byte limit is split; got ${show(result)}`).toBe('split');
    expect(depthAtSplit, 'splitVideo runs inside deps.queue (one heavy job at a time)').toEqual([1]);
  });

  it('on a 100 MiB destination calls splitVideo with maxPartBytes 50 MiB (the run limit) and targetBytes 25 MiB', { timeout: 60_000 }, async () => {
    const BIG: Destination = { storage: { kind: 'dm' }, place: { kind: 'dm' }, sizeLimit: 100 * MiB };
    const { deps, runId } = await start({ getDestination: vi.fn(async () => BIG) });
    const runLimit = (session.activeRun as ActiveBatchRun).sizeLimit;
    expect(runLimit, 'setup: the web page caps a 100 MiB destination at 50 MiB').toBe(50 * MiB);
    const seen: { max: number; target: number | undefined }[] = [];
    vi.mocked(splitVideo).mockImplementationOnce(async (_input, _dir, max, target) => {
      seen.push({ max, target });
      throw new Rejected('stopped by the test after recording the arguments');
    });
    const total = 51 * MiB;
    async function* bigVideo(): AsyncIterable<Uint8Array> {
      yield VIDEO;
      const pad = new Uint8Array(MiB);
      for (let sent = VIDEO.length; sent < total; sent += pad.length) yield pad.subarray(0, Math.min(pad.length, total - sent));
    }
    const result = await processBatchFile(session, deps, {
      runId,
      filename: 'big.mp4',
      contentType: 'video/mp4',
      contentLength: total,
      video: true,
      stream: bigVideo(),
    });
    expect(result.status, `setup: a 51 MiB body that starts like an MP4 reaches splitVideo; got ${show(result)}`).toBe('rejected');
    expect(
      seen,
      'splitVideo gets maxPartBytes = run.sizeLimit (50 MiB) and targetBytes = min(run.sizeLimit, 25 MiB) = 25 MiB: parts aim at 25 MiB but may be up to 50 MiB',
    ).toEqual([{ max: 50 * MiB, target: 25 * MiB }]);
  });

  it("rejects with \"couldn't be split\" when splitting fails unexpectedly, logs no raw error, and leaves no temp files", { timeout: 60_000 }, async () => {
    const { deps, runId, tempDir } = await start();
    vi.mocked(splitVideo).mockImplementationOnce(async (_input, dir) => {
      await writeFile(join(dir, 'raw-000.mp4'), randomBytes(64));
      throw new Error('ffmpeg crashed on /Users/someone/Kyoto-Secret.mp4');
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = captureEvents();
    try {
      const result = await processBatchFile(session, deps, {
        runId,
        filename: 'Kyoto-Secret.mp4',
        contentType: 'video/mp4',
        contentLength: VIDEO.length,
        video: true,
        stream: once(VIDEO),
      });
      expect(result, `a non-Rejected error from splitVideo becomes reason "couldn't be split"; got ${show(result)}`).toMatchObject({
        status: 'rejected',
        reason: "couldn't be split",
      });
      const printed = [...errSpy.mock.calls, ...warnSpy.mock.calls, ...log.spy.mock.calls].map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '));
      for (const line of printed) {
        expect(line.includes('Kyoto-Secret'), `no console line holds the raw error or filename (line: ${line.slice(0, 200)})`).toBe(false);
      }
      expect(await listing(tempDir), 'the received original and the split directory (with the file splitVideo wrote) are removed').toEqual([]);
    } finally {
      log.restore();
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('cleans the received file, split directory and parts when the run is replaced while splitting', { timeout: 60_000 }, async () => {
    const { deps, runId, tempDir } = await start();
    vi.mocked(splitVideo).mockImplementationOnce(async (...args) => {
      const split = await actualSplit(...args);
      // The run ends meanwhile (e.g. another tab took the link over); its directory is left for this request to tidy.
      session.activeRun = null;
      return split;
    });
    const attempt = processBatchFile(session, deps, {
      runId,
      filename: 'Kyoto trip.mp4',
      contentType: 'video/mp4',
      contentLength: VIDEO.length,
      video: true,
      stream: once(VIDEO),
    });
    await expect(attempt, 'a split whose run ended while splitting throws InvalidRunError').rejects.toBeInstanceOf(InvalidRunError);
    expect(await listing(tempDir), 'no received original, split directory or part file is left in the old run dir').toEqual([]);
  });
});

/** A storeBatch failure as @discordjs/rest reports a Discord 500. */
const discord500 = () => Object.assign(new Error('Discord upstream 500 for Kyoto-Secret.mp4'), { name: 'DiscordAPIError', status: 500 });

/**
 * A storeBatch that stores its first call (as the harness does) and throws a Discord 500 on every later call, recording
 * each call's ready ids and names. With 2 files per message, a 4-part split stores parts 1-2 in a pre-flush during the
 * request, then fails flushing parts 3-4.
 */
function failingAfterFirstStore() {
  const calls: { ids: string[]; names: (string | undefined)[]; ok: boolean }[] = [];
  const storeBatch = vi.fn(async (input: StoredCall) => {
    const ok = calls.length === 0;
    calls.push({ ids: input.ready.map((r) => r.id), names: input.ready.map((r) => r.name), ok });
    if (!ok) throw discord500();
    return {
      status: 'stored' as const,
      messageId: 'msg-1',
      images: input.ready.map((r) => ({ name: r.name ?? defaultName(r.source.name), url: `https://cdn.example/${r.id}.mp4`, mime: r.prepared.mime })),
      galleries: ['Kyoto'],
      differs: [],
      skipped: [],
      repeats: [],
      alreadyIn: [],
      gone: [],
    };
  });
  return { storeBatch, calls };
}

type FlushFailedJson = {
  code?: string;
  error?: string;
  failedIds?: string[];
  savedCount?: number;
  flushedBatches?: Flushed[];
  parts?: PartJson[];
};

/** A failed split's part list as name, status and (for a rejected part) reason, in order. */
const partStates = (parts: PartJson[] | undefined) =>
  parts?.map((p) => ({ name: p.name, status: p.status, ...(p.status === 'rejected' ? { reason: p.reason } : {}) }));

/** Checks the per-part fields every reported part has, whatever its status. */
function expectPartShapes(parts: PartJson[] | undefined, label: string) {
  for (const [i, p] of (parts ?? []).entries()) {
    expect(typeof p.id === 'string' && p.id.length > 0, `${label}: part ${i + 1} has an id (got ${String(p.id)})`).toBe(true);
    expect(p.size, `${label}: part ${i + 1}'s size is at most the ${LIMIT}-byte limit`).toBeLessThanOrEqual(LIMIT);
    expect(p.size, `${label}: part ${i + 1}'s size is positive`).toBeGreaterThan(0);
    expect(p.mime, `${label}: part ${i + 1} is video/mp4`).toBe('video/mp4');
  }
}

describe('a flush failing partway through a split reports the parts stored before it', () => {
  const harness = createServerHarness();
  let errSpy: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof captureEvents>;

  beforeEach(async () => {
    await harness.setup();
    log = captureEvents();
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(splitVideo).mockClear();
    vi.mocked(splitVideo).mockImplementation(actualSplit);
  });

  afterEach(async () => {
    errSpy.mockRestore();
    log.restore();
    await harness.cleanup();
  });

  it('answers 502 BATCH_FLUSH_FAILED with flushedBatches holding the earlier stored batch, failedIds holding the failed parts, savedCount and totals counting the stored parts, and replays it for the same X-File-Key', { timeout: 60_000 }, async () => {
    const { storeBatch, calls } = failingAfterFirstStore();
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 2 } });
    const runId = await c.startRun(['G1']);
    const key = 'split-flush-fails';
    const send = () => c.postFile(runId, 'Kyoto trip.mp4', VIDEO, { ...VIDEO_HEADERS, 'X-File-Key': key });
    const what = `a ${EXPECTED.count}-part split with 2 files per message whose first storeBatch call succeeds and the next throws a Discord 500`;

    const res = await send();
    const body = (await res.json()) as FlushFailedJson;
    expect(res.status, `${what}: POST /file answers 502 (got ${res.status}, body ${JSON.stringify(body).slice(0, 300)})`).toBe(502);
    expect(body.code, `${what}: the body's code is BATCH_FLUSH_FAILED`).toBe('BATCH_FLUSH_FAILED');
    expect(calls.map((call) => call.ok), `${what}: storeBatch was called twice during the request, the first stored and the second failed`).toEqual([true, false]);
    const [stored, failed] = calls as [(typeof calls)[number], (typeof calls)[number]];

    expect(
      body.flushedBatches?.map((b) => ({ messageId: b.messageId, ids: b.images.map((i) => i.id), names: b.images.map((i) => i.name) })),
      `${what}: the 502 body carries flushedBatches with the batch the first flush stored (message msg-1, parts ${JSON.stringify(stored.names)}), so the page learns those parts were saved`,
    ).toEqual([{ messageId: 'msg-1', ids: stored.ids, names: stored.names }]);
    expect(body.failedIds, `${what}: failedIds lists the parts of the failed flush (${JSON.stringify(failed.names)}) by staged id`).toEqual(failed.ids);
    expect(
      body.failedIds?.filter((id) => stored.ids.includes(id)),
      `${what}: no part the earlier flush stored is listed as failed`,
    ).toEqual([]);
    expect(body.savedCount, `${what}: savedCount counts the ${stored.ids.length} parts stored before the failure`).toBe(stored.ids.length);
    expect(
      partStates(body.parts),
      `${what}: the 502 body's parts list all ${EXPECTED.count} parts in order: the ones the first flush stored are 'stored', the ones in the failed flush are 'failed'`,
    ).toEqual([
      ...stored.ids.map((_, i) => ({ name: partNameOf('Kyoto trip', i + 1, EXPECTED.count), status: 'stored' })),
      ...failed.ids.map((_, i) => ({ name: partNameOf('Kyoto trip', stored.ids.length + i + 1, EXPECTED.count), status: 'failed' })),
    ]);
    expect(body.parts?.map((p) => p.id), `${what}: the parts' ids are the stored ids then the failed ids`).toEqual([...stored.ids, ...failed.ids]);
    expectPartShapes(body.parts, what);

    const state = (await (await c.getState()).json()) as { totals: Totals };
    expect(
      { uploaded: state.totals.uploaded, batches: state.totals.batches },
      `${what}: the session totals (GET /state) count the ${stored.ids.length} stored parts in 1 batch`,
    ).toEqual({ uploaded: stored.ids.length, batches: 1 });

    const again = await send();
    const replayed = (await again.json()) as FlushFailedJson;
    expect(again.status, 'a retry with the same X-File-Key gets the same 502').toBe(502);
    expect(replayed, 'the replayed 502 body equals the first one, flushedBatches and parts included').toEqual(body);
    expect(vi.mocked(splitVideo).mock.calls.length, 'the retry does not split again').toBe(1);
    expect(calls.length, 'the retry stores nothing more').toBe(2);
  });

  it('throws a BatchFlushError carrying flushedBatches from processBatchFile, and the keyed replay throws the same', { timeout: 60_000 }, async () => {
    const tempBaseDir = await mkdtemp(join(tmpdir(), 'web-video-split-flushfail-'));
    try {
      const session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
      const { storeBatch, calls } = failingAfterFirstStore();
      const deps: BatchDeps = {
        getDestination: vi.fn(async () => TINY),
        getTargets: vi.fn(async () => []),
        requireTargets: vi.fn(async () => []),
        storeBatch,
        refreshAvatar: vi.fn(async () => {}),
        queue: serial(),
        tempBaseDir,
        maxFilesPerMessage: 2,
      };
      const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(TINY.place) });
      async function* once(buf: Buffer): AsyncIterable<Uint8Array> {
        yield buf;
      }
      const input = () => ({
        runId,
        filename: 'Kyoto trip.mp4',
        contentType: 'video/mp4',
        contentLength: VIDEO.length,
        video: true,
        fileKey: 'split-flush-fails',
        stream: once(VIDEO),
      });

      const first = await processBatchFile(session, deps, input()).then(
        (result) => result,
        (err: unknown) => err,
      );
      expect(first, `a split whose second flush fails rejects with BatchFlushError; got ${JSON.stringify(first).slice(0, 300)}`).toBeInstanceOf(BatchFlushError);
      const err = first as BatchFlushError;
      const [stored, failed] = calls as [(typeof calls)[number], (typeof calls)[number]];
      expect(calls.map((call) => call.ok), 'setup: one storeBatch call stored, the next failed').toEqual([true, false]);
      expect(err.status, 'a Discord 500 from storeBatch is reported as 502').toBe(502);
      expect(
        err.flushedBatches?.map((b) => b.images.map((i) => i.id)),
        `BatchFlushError.flushedBatches holds the batch stored earlier in the request (parts ${JSON.stringify(stored.names)})`,
      ).toEqual([stored.ids]);
      expect(err.failedIds, `failedIds lists the parts of the failed flush (${JSON.stringify(failed.names)})`).toEqual(failed.ids);
      expect(err.savedCount, `savedCount counts the ${stored.ids.length} parts stored before the failure`).toBe(stored.ids.length);
      const errParts: PartJson[] | undefined = err.parts;
      expect(
        partStates(errParts),
        `BatchFlushError.parts lists all ${EXPECTED.count} parts in order: 'stored' for the first flush's, 'failed' for the failed flush's`,
      ).toEqual([
        ...stored.ids.map((_, i) => ({ name: partNameOf('Kyoto trip', i + 1, EXPECTED.count), status: 'stored' })),
        ...failed.ids.map((_, i) => ({ name: partNameOf('Kyoto trip', stored.ids.length + i + 1, EXPECTED.count), status: 'failed' })),
      ]);
      expect(errParts?.map((p) => p.id), 'BatchFlushError.parts ids are the stored ids then the failed ids').toEqual([...stored.ids, ...failed.ids]);
      expectPartShapes(errParts, 'BatchFlushError.parts');
      expect(
        { uploaded: session.totals.uploaded, batches: session.totals.batches },
        `session.totals count the ${stored.ids.length} stored parts in 1 batch`,
      ).toEqual({ uploaded: stored.ids.length, batches: 1 });

      const replay = await processBatchFile(session, deps, input()).then(
        (result) => result,
        (e: unknown) => e,
      );
      expect(replay, 'the keyed replay of the failure rejects with BatchFlushError too').toBeInstanceOf(BatchFlushError);
      const replayed = replay as BatchFlushError;
      expect(
        { status: replayed.status, message: replayed.message, failedIds: replayed.failedIds, savedCount: replayed.savedCount, flushedBatches: replayed.flushedBatches, parts: replayed.parts },
        'the replayed BatchFlushError has the same status, message, failedIds, savedCount, flushedBatches and parts as the first',
      ).toEqual({ status: err.status, message: err.message, failedIds: err.failedIds, savedCount: err.savedCount, flushedBatches: err.flushedBatches, parts: err.parts });
      expect(vi.mocked(splitVideo).mock.calls.length, 'the replay does not split again').toBe(1);
      expect(calls.length, 'the replay stores nothing more').toBe(2);
    } finally {
      await rm(tempBaseDir, { recursive: true, force: true });
    }
  });

  it("reports a part rejected before the failure as 'rejected' with its reason, next to 'stored' and 'failed' parts, in the 502 body and its replay", { timeout: 60_000 }, async () => {
    const { storeBatch, calls } = failingAfterFirstStore();
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 2 } });
    const runId = await c.startRun(['G1']);
    const firstRes = await c.postFile(runId, 'first.mp4', EXPECTED.part1, { 'Content-Type': 'video/mp4' });
    expect(((await firstRes.json()) as FileJson).status, "setup: the video's own first part, sent alone as first.mp4, is staged as file 1").toBe('staged');

    const key = 'split-flush-fails-dup';
    const send = () => c.postFile(runId, 'Kyoto trip.mp4', VIDEO, { ...VIDEO_HEADERS, 'X-File-Key': key });
    const total = EXPECTED.count;
    const what = `a ${total}-part split after first.mp4 (equal to part 1), 2 files per message, first storeBatch stores and the next throws`;
    const res = await send();
    const body = (await res.json()) as FlushFailedJson;
    expect(res.status, `${what}: POST /file answers 502 (body ${JSON.stringify(body).slice(0, 300)})`).toBe(502);
    expect(calls.map((call) => call.ok), `${what}: setup: storeBatch stored once (first.mp4 + part 2), then failed (parts 3-4)`).toEqual([true, false]);
    const [stored, failed] = calls as [(typeof calls)[number], (typeof calls)[number]];
    expect(stored.names, `${what}: setup: the stored batch was first.mp4 (no custom name) and part 2`).toEqual([undefined, partNameOf('Kyoto trip', 2, total)]);

    expect(
      partStates(body.parts),
      `${what}: parts = [part 1 'rejected' as the same video as file 1, part 2 'stored', parts 3..${total} 'failed']`,
    ).toEqual([
      { name: partNameOf('Kyoto trip', 1, total), status: 'rejected', reason: 'the same video as file 1' },
      { name: partNameOf('Kyoto trip', 2, total), status: 'stored' },
      ...Array.from({ length: total - 2 }, (_, i) => ({ name: partNameOf('Kyoto trip', i + 3, total), status: 'failed' })),
    ]);
    expect(body.parts?.[1]?.id, `${what}: part 2's id is the one the first storeBatch call stored`).toBe(stored.ids[1]);
    expect(body.parts?.slice(2).map((p) => p.id), `${what}: the failed parts' ids are the failed flush's ids, which are failedIds`).toEqual(failed.ids);
    expect(body.failedIds, `${what}: failedIds lists the parts of the failed flush`).toEqual(failed.ids);

    const again = await send();
    expect(again.status, 'a retry with the same X-File-Key gets the same 502').toBe(502);
    expect(await again.json(), 'the replayed 502 body equals the first one, parts included').toEqual(body);
    expect(calls.length, 'the retry stores nothing more').toBe(2);
  });

  it("marks parts that were never flushed as 'failed' on BatchFlushError.parts when a pre-flush fails, and the keyed replay carries the same parts", { timeout: 60_000 }, async () => {
    const tempBaseDir = await mkdtemp(join(tmpdir(), 'web-video-split-neverflushed-'));
    try {
      const session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
      const { storeBatch, calls } = failingAfterFirstStore();
      const deps: BatchDeps = {
        getDestination: vi.fn(async () => TINY),
        getTargets: vi.fn(async () => []),
        requireTargets: vi.fn(async () => []),
        storeBatch,
        refreshAvatar: vi.fn(async () => {}),
        queue: serial(),
        tempBaseDir,
        maxFilesPerMessage: 1,
      };
      const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(TINY.place) });
      async function* once(buf: Buffer): AsyncIterable<Uint8Array> {
        yield buf;
      }
      const input = () => ({
        runId,
        filename: 'Kyoto trip.mp4',
        contentType: 'video/mp4',
        contentLength: VIDEO.length,
        video: true,
        fileKey: 'split-never-flushed',
        stream: once(VIDEO),
      });
      const total = EXPECTED.count;
      const what = `a ${total}-part split with 1 file per message: part 1 stored, then flushing part 2 fails, so parts 3..${total} are never flushed`;

      const first = await processBatchFile(session, deps, input()).then(
        (result) => result,
        (e: unknown) => e,
      );
      expect(first, `${what}: rejects with BatchFlushError; got ${JSON.stringify(first).slice(0, 300)}`).toBeInstanceOf(BatchFlushError);
      const err = first as BatchFlushError;
      expect(calls.map((call) => call.ok), `${what}: setup: storeBatch stored part 1, then failed on part 2`).toEqual([true, false]);
      const [stored, failed] = calls as [(typeof calls)[number], (typeof calls)[number]];
      expect(err.failedIds, `${what}: failedIds is only the part in the failed flush (part 2)`).toEqual(failed.ids);
      const errParts: PartJson[] | undefined = err.parts;
      expect(
        partStates(errParts),
        `${what}: BatchFlushError.parts = [part 1 'stored', part 2 'failed' (its flush failed), parts 3..${total} 'failed' (never flushed)]`,
      ).toEqual([
        { name: partNameOf('Kyoto trip', 1, total), status: 'stored' },
        ...Array.from({ length: total - 1 }, (_, i) => ({ name: partNameOf('Kyoto trip', i + 2, total), status: 'failed' })),
      ]);
      expect(errParts?.slice(0, 2).map((p) => p.id), `${what}: parts 1 and 2 carry the ids storeBatch saw`).toEqual([...stored.ids, ...failed.ids]);
      expectPartShapes(errParts, what);

      const replay = await processBatchFile(session, deps, input()).then(
        (result) => result,
        (e: unknown) => e,
      );
      expect(replay, 'the keyed replay rejects with BatchFlushError too').toBeInstanceOf(BatchFlushError);
      const replayedParts: PartJson[] | undefined = (replay as BatchFlushError).parts;
      expect(replayedParts, 'the keyed replay carries the same parts').toEqual(errParts);
      expect(calls.length, 'the replay stores nothing more').toBe(2);
    } finally {
      await rm(tempBaseDir, { recursive: true, force: true });
    }
  });
});

describe('batch.file for a split whose flush fails', () => {
  const harness = createServerHarness();
  let errSpy: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof captureEvents>;

  beforeEach(async () => {
    await harness.setup();
    log = captureEvents();
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(splitVideo).mockClear();
    vi.mocked(splitVideo).mockImplementation(actualSplit);
  });

  afterEach(async () => {
    errSpy.mockRestore();
    log.restore();
    await harness.cleanup();
  });

  it("logs one batch.file line with outcome 'flushFailed' and the part count, without the filename, part names or raw error", { timeout: 60_000 }, async () => {
    const { storeBatch, calls } = failingAfterFirstStore();
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 2 } });
    const runId = await c.startRun(['G1']);
    const res = await c.postFile(runId, 'Kyoto-Secret trip.mp4', VIDEO, VIDEO_HEADERS);
    expect(res.status, `setup: the split's second flush fails, so POST /file answers 502 (body ${(await res.text()).slice(0, 200)})`).toBe(502);
    expect(calls.map((call) => call.ok), 'setup: one storeBatch call stored, the next failed').toEqual([true, false]);

    const files = log.named('batch.file');
    expect(
      files.map((e) => ({ outcome: e.outcome, parts: e.parts, ext: e.ext })),
      `a split ending in BatchFlushError still logs one batch.file line for the source video: outcome 'flushFailed', parts ${EXPECTED.count}, ext 'mp4'`,
    ).toEqual([{ outcome: 'flushFailed', parts: EXPECTED.count, ext: 'mp4' }]);
    for (const key of ['session', 'run', 'bytes', 'receiveMs', 'prepareMs', 'rssMb', 'availMb']) {
      expect(key in files[0]!, `the flushFailed batch.file line keeps the usual field '${key}'`).toBe(true);
    }
    const printed = [
      ...log.raw(),
      ...(errSpy.mock.calls as unknown[][]).map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')),
    ];
    for (const line of printed) {
      for (const secret of ['Kyoto-Secret', 'part 1 of', 'Discord upstream 500']) {
        expect(line.includes(secret), `no log or console.error line contains '${secret}' (filename, part name or raw error); line: ${line.slice(0, 200)}`).toBe(false);
      }
    }
  });
});

/** A storeBatch for which every staged item was already uploaded: nothing is posted, each is filed as a repeat. */
function allRepeatsStore() {
  const calls: string[][] = [];
  const storeBatch = vi.fn(async (input: StoredCall) => {
    calls.push(input.ready.map((r) => r.id));
    return {
      status: 'allRepeats' as const,
      repeats: input.ready.map((r) => ({ id: r.id, filename: r.source.name, name: `Old ${r.id}`, addedTo: ['Kyoto'] })),
      alreadyIn: [],
      skipped: [],
      gone: [],
    };
  });
  return { storeBatch, calls };
}

describe('totals.repeats', () => {
  const harness = createServerHarness();

  beforeEach(async () => {
    await harness.setup();
    vi.mocked(splitVideo).mockClear();
    vi.mocked(splitVideo).mockImplementation(actualSplit);
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('counts every part of an all-repeat split once in totals.repeats, across the flushes during the request and the final flush, leaving uploaded unchanged', { timeout: 60_000 }, async () => {
    const { storeBatch, calls } = allRepeatsStore();
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 2 } });
    const runId = await c.startRun(['G1']);
    const total = EXPECTED.count;
    const what = `a ${total}-part split, 2 files per message, where storeBatch finds every part already uploaded`;

    const res = await c.postFile(runId, 'Kyoto trip.mp4', VIDEO, VIDEO_HEADERS);
    const json = (await res.json()) as FileJson;
    expect(json.status, `${what}: setup: split; got ${describeResult(json)}`).toBe('split');
    const filedNow = (json.parts ?? []).filter((p) => p.status === 'repeat').length;
    expect(filedNow, `${what}: setup: the flushes during the request filed some parts as repeats`).toBeGreaterThan(0);
    expect(
      json.totals,
      `${what}: the split result's totals count the ${filedNow} parts filed as repeats during the request, with nothing uploaded and no batch posted`,
    ).toEqual({ uploaded: 0, rejected: 0, batches: 0, repeats: filedNow });

    const flush = await c.postJson('/flush', { runId });
    expect(flush.status, 'the final flush succeeds').toBe(200);
    const final = (await flush.json()) as { totals: Totals };
    expect(calls.flat().length, `${what}: setup: every part went through storeBatch exactly once`).toBe(total);
    expect(final.totals, `${what}: after the final flush totals.repeats is ${total} (one per part), uploaded and batches stay 0`).toEqual({
      uploaded: 0,
      rejected: 0,
      batches: 0,
      repeats: total,
    });
    const state = (await (await c.getState()).json()) as { totals: Totals };
    expect(state.totals, `${what}: GET /state reports the same totals, repeats ${total}`).toEqual(final.totals);
  });

  it("counts a single file its own auto-flush filed as a repeat in totals.repeats, in the 'repeat' result and GET /state", { timeout: 60_000 }, async () => {
    const { storeBatch } = allRepeatsStore();
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 1 } });
    const runId = await c.startRun(['G1']);
    const res = await c.postFile(runId, 'clip.mp4', EXPECTED.part1, { 'Content-Type': 'video/mp4' });
    const json = (await res.json()) as FileJson;
    expect(json.status, `a ${EXPECTED.part1.length}-byte video under the limit, flushed alone and found already uploaded, answers 'repeat'; got ${describeResult(json)}`).toBe('repeat');
    expect(json.totals, "the 'repeat' result's totals count it in repeats, not uploaded").toEqual({ uploaded: 0, rejected: 0, batches: 0, repeats: 1 });
    const state = (await (await c.getState()).json()) as { totals: Totals };
    expect(state.totals, 'GET /state reports repeats 1').toEqual({ uploaded: 0, rejected: 0, batches: 0, repeats: 1 });
  });
});

const STORAGE_CHANGED_REASON = 'storage changed; upload the rest again';

/**
 * A storeBatch that stores normally and, right after its first call, makes the destination report `next` (e.g. a
 * lower size limit), so the next flush's destination check throws StorageChangedError.
 */
function changingAfterFirstStore(setDestination: (d: Destination) => void, next: Destination) {
  const calls: { ids: string[]; names: (string | undefined)[] }[] = [];
  const storeBatch = vi.fn(async (input: StoredCall) => {
    calls.push({ ids: input.ready.map((r) => r.id), names: input.ready.map((r) => r.name) });
    if (calls.length === 1) setDestination(next);
    return {
      status: 'stored' as const,
      messageId: `msg-${calls.length}`,
      images: input.ready.map((r) => ({ name: r.name ?? defaultName(r.source.name), url: `https://cdn.example/${r.id}.mp4`, mime: r.prepared.mime })),
      galleries: ['Kyoto'],
      differs: [],
      skipped: [],
      repeats: [],
      alreadyIn: [],
      gone: [],
    };
  });
  return { storeBatch, calls };
}

type StorageChangedJson = {
  code?: string;
  error?: string;
  storage?: { sizeLimit: number };
  savedCount?: number;
  flushedBatches?: Flushed[];
  parts?: PartJson[];
};

describe('the storage changing partway through a split', () => {
  const harness = createServerHarness();
  let log: ReturnType<typeof captureEvents>;
  /** The same DM with its limit dropped below every part, so staged parts no longer fit. */
  const dropped = (): Destination => ({ ...TINY, sizeLimit: 1000 });

  beforeEach(async () => {
    await harness.setup();
    log = captureEvents();
    vi.mocked(splitVideo).mockClear();
    vi.mocked(splitVideo).mockImplementation(actualSplit);
  });

  afterEach(async () => {
    log.restore();
    await harness.cleanup();
  });

  it('answers 409 STORAGE_CHANGED with flushedBatches and parts (stored, then "storage changed" failures) after parts were stored, and replays it for the same X-File-Key', { timeout: 60_000 }, async () => {
    let setDestination: (d: Destination) => void = () => {};
    const { storeBatch, calls } = changingAfterFirstStore((d) => setDestination(d), dropped());
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 2 } });
    setDestination = c.setDestination;
    const runId = await c.startRun(['G1']);
    const total = EXPECTED.count;
    const key = 'split-storage-changed';
    const send = () => c.postFile(runId, 'Kyoto trip.mp4', VIDEO, { ...VIDEO_HEADERS, 'X-File-Key': key });
    const what = `a ${total}-part split, 2 files per message, whose first flush stores parts 1-2 and whose next flush finds the DM limit dropped to 1000 bytes`;

    const res = await send();
    const body = (await res.json()) as StorageChangedJson;
    expect(res.status, `${what}: POST /file answers 409 (body ${JSON.stringify(body).slice(0, 300)})`).toBe(409);
    expect(body.code, `${what}: code STORAGE_CHANGED`).toBe('STORAGE_CHANGED');
    expect(calls.length, `${what}: setup: storeBatch was called once (the later flush stopped at the destination check)`).toBe(1);
    const [stored] = calls as [(typeof calls)[number]];
    expect(body.storage?.sizeLimit, `${what}: the 409 still reports the new storage (limit 1000)`).toBe(1000);
    expect(body.savedCount, `${what}: savedCount counts the ${stored.ids.length} stored parts`).toBe(stored.ids.length);
    expect(
      body.flushedBatches?.map((b) => ({ messageId: b.messageId, ids: b.images.map((i) => i.id) })),
      `${what}: the 409 body carries flushedBatches with the batch stored before the change (msg-1, parts 1-2)`,
    ).toEqual([{ messageId: 'msg-1', ids: stored.ids }]);
    expect(
      partStates(body.parts),
      `${what}: parts = [parts 1-2 'stored', parts 3..${total} 'failed' with reason ${JSON.stringify(STORAGE_CHANGED_REASON)}]`,
    ).toEqual([
      ...stored.ids.map((_, i) => ({ name: partNameOf('Kyoto trip', i + 1, total), status: 'stored' })),
      ...Array.from({ length: total - stored.ids.length }, (_, i) => ({ name: partNameOf('Kyoto trip', stored.ids.length + i + 1, total), status: 'failed' })),
    ]);
    expect(
      body.parts?.filter((p) => p.status === 'failed').map((p) => p.reason),
      `${what}: every part not stored has reason ${JSON.stringify(STORAGE_CHANGED_REASON)}`,
    ).toEqual(Array(total - stored.ids.length).fill(STORAGE_CHANGED_REASON));
    expect(body.parts?.slice(0, stored.ids.length).map((p) => p.id), `${what}: the stored parts carry the ids storeBatch stored`).toEqual(stored.ids);
    expectPartShapes(body.parts, what);

    const again = await send();
    expect(again.status, 'a retry with the same X-File-Key gets the same 409').toBe(409);
    expect(await again.json(), 'the replayed 409 body equals the first one, flushedBatches and parts included').toEqual(body);
    expect(vi.mocked(splitVideo).mock.calls.length, 'the retry does not split again').toBe(1);
    expect(calls.length, 'the retry stores nothing more').toBe(1);
  });

  it('keeps the 409 STORAGE_CHANGED body unchanged (no flushedBatches or parts) when the change is found before any part was stored', { timeout: 60_000 }, async () => {
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { maxFilesPerMessage: 2 } });
    const runId = await c.startRun(['G1']);
    c.setDestination(dropped());
    const res = await c.postFile(runId, 'Kyoto trip.mp4', VIDEO, VIDEO_HEADERS);
    const body = (await res.json()) as StorageChangedJson;
    expect(res.status, `the limit dropped before the split's first flush: POST /file answers 409 (body ${JSON.stringify(body).slice(0, 300)})`).toBe(409);
    expect(c.storedCalls, 'nothing was stored').toEqual([]);
    expect(
      Object.keys(body).sort(),
      'with nothing stored the 409 body keeps its old fields only (code, error, storage, savedCount), so the page requeues the whole video',
    ).toEqual(['code', 'error', 'savedCount', 'storage']);
    expect(body.savedCount, 'savedCount is 0').toBe(0);
  });

  it("carries flushedBatches but no parts when the split's pre-flush stored only an earlier file before the storage changed", { timeout: 60_000 }, async () => {
    // A noisy JPEG big enough that it plus part 1 passes the byte threshold, so staging part 1 pre-flushes it alone.
    const noise = { type: 'gaussian', mean: 128, sigma: 50 } as const;
    const photo = await sharp({ create: { width: 160, height: 160, channels: 3, background: '#808080', noise } }).jpeg({ quality: 85 }).toBuffer();
    const maxBytes = LIMIT;
    let setDestination: (d: Destination) => void = () => {};
    const { storeBatch, calls } = changingAfterFirstStore((d) => setDestination(d), dropped());
    const c = await harness.authorizedClient({ dest: TINY, depsOverrides: { storeBatch, maxFilesPerMessage: 10, maxUploadBytes: maxBytes } });
    setDestination = c.setDestination;
    const runId = await c.startRun(['G1']);

    const first = (await (await c.postFile(runId, 'earlier.jpg', photo)).json()) as FileJson & { size?: number };
    expect(first.status, `setup: earlier.jpg (${photo.length} bytes) is staged`).toBe('staged');
    const smallestPart = EXPECTED.part1.length;
    expect(
      (first.size ?? 0) + smallestPart > maxBytes && (first.size ?? 0) < maxBytes,
      `setup: earlier.jpg (${first.size} bytes cleaned) plus a ~${smallestPart}-byte part is over the ${maxBytes}-byte flush threshold, so part 1 pre-flushes it alone`,
    ).toBe(true);

    const res = await c.postFile(runId, 'Kyoto trip.mp4', VIDEO, VIDEO_HEADERS);
    const body = (await res.json()) as StorageChangedJson;
    const what = "earlier.jpg staged; the split's part 1 pre-flushed it (stored), then the limit dropped before any part of the video was stored";
    expect(res.status, `${what}: POST /file answers 409 (body ${JSON.stringify(body).slice(0, 300)})`).toBe(409);
    expect(body.code, `${what}: code STORAGE_CHANGED`).toBe('STORAGE_CHANGED');
    expect(calls.map((call) => call.ids), `${what}: setup: storeBatch stored only earlier.jpg`).toEqual([[first.id]]);
    expect(
      body.flushedBatches?.map((b) => ({ messageId: b.messageId, ids: b.images.map((i) => i.id) })),
      `${what}: the 409 body carries flushedBatches with earlier.jpg's batch, so the page shows it stored`,
    ).toEqual([{ messageId: 'msg-1', ids: [first.id] }]);
    expect('parts' in body, `${what}: no part of the video was stored, so the 409 body has no parts (the page requeues the whole video); got ${JSON.stringify(body.parts)}`).toBe(false);
    expect(body.savedCount, `${what}: savedCount counts earlier.jpg`).toBe(1);
  });

  it('throws a StorageChangedError carrying flushedBatches and parts from processBatchFile, and the keyed replay throws the same', { timeout: 60_000 }, async () => {
    const tempBaseDir = await mkdtemp(join(tmpdir(), 'web-video-split-storage-'));
    try {
      const session = createSessionStore().create({ userId: 'u1', displayName: 'Olive' });
      let dest: Destination = TINY;
      const { storeBatch, calls } = changingAfterFirstStore((d) => (dest = d), dropped());
      const deps: BatchDeps = {
        getDestination: vi.fn(async () => dest),
        getTargets: vi.fn(async () => []),
        requireTargets: vi.fn(async () => []),
        storeBatch,
        refreshAvatar: vi.fn(async () => {}),
        queue: serial(),
        tempBaseDir,
        maxFilesPerMessage: 2,
      };
      const { runId } = await startBatchRun(session, deps, { galleryIds: [], caption: '', storagePlaceKey: placeKey(TINY.place) });
      async function* once(buf: Buffer): AsyncIterable<Uint8Array> {
        yield buf;
      }
      const input = () => ({
        runId,
        filename: 'Kyoto trip.mp4',
        contentType: 'video/mp4',
        contentLength: VIDEO.length,
        video: true,
        fileKey: 'split-storage-changed',
        stream: once(VIDEO),
      });
      const total = EXPECTED.count;

      const first = await processBatchFile(session, deps, input()).then(
        (result) => result,
        (e: unknown) => e,
      );
      expect(first, `a split whose later flush finds the limit dropped rejects with StorageChangedError; got ${JSON.stringify(first).slice(0, 300)}`).toBeInstanceOf(
        StorageChangedError,
      );
      const err = first as StorageChangedError & { flushedBatches?: Flushed[]; parts?: PartJson[] };
      expect(calls.length, 'setup: one storeBatch call (parts 1-2) before the change').toBe(1);
      const [stored] = calls as [(typeof calls)[number]];
      expect(err.savedCount, `savedCount counts the ${stored.ids.length} stored parts`).toBe(stored.ids.length);
      expect(
        err.flushedBatches?.map((b) => b.images.map((i) => i.id)),
        'StorageChangedError.flushedBatches holds the batch stored before the change',
      ).toEqual([stored.ids]);
      expect(
        partStates(err.parts),
        `StorageChangedError.parts = [parts 1-2 'stored', parts 3..${total} 'failed' with reason ${JSON.stringify(STORAGE_CHANGED_REASON)}]`,
      ).toEqual([
        ...stored.ids.map((_, i) => ({ name: partNameOf('Kyoto trip', i + 1, total), status: 'stored' })),
        ...Array.from({ length: total - stored.ids.length }, (_, i) => ({ name: partNameOf('Kyoto trip', stored.ids.length + i + 1, total), status: 'failed' })),
      ]);
      expect(
        err.parts?.filter((p) => p.status === 'failed').map((p) => p.reason),
        `every part not stored has reason ${JSON.stringify(STORAGE_CHANGED_REASON)}`,
      ).toEqual(Array(total - stored.ids.length).fill(STORAGE_CHANGED_REASON));

      const replay = await processBatchFile(session, deps, input()).then(
        (result) => result,
        (e: unknown) => e,
      );
      expect(replay, `the keyed replay rejects with StorageChangedError too (not InvalidRunError for the ended run); got ${String(replay)}`).toBeInstanceOf(
        StorageChangedError,
      );
      const replayed = replay as StorageChangedError & { flushedBatches?: Flushed[]; parts?: PartJson[] };
      expect(
        { message: replayed.message, current: replayed.current, savedCount: replayed.savedCount, flushedBatches: replayed.flushedBatches, parts: replayed.parts },
        'the replayed StorageChangedError has the same message, current destination, savedCount, flushedBatches and parts',
      ).toEqual({ message: err.message, current: err.current, savedCount: err.savedCount, flushedBatches: err.flushedBatches, parts: err.parts });
      expect(vi.mocked(splitVideo).mock.calls.length, 'the replay does not split again').toBe(1);
      expect(calls.length, 'the replay stores nothing more').toBe(1);
    } finally {
      await rm(tempBaseDir, { recursive: true, force: true });
    }
  });
});
