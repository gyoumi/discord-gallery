import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Place } from '../../src/bot/views/storage.js';
import type { Storage } from '../../src/core/storage.js';
import { prepareMedia, Rejected, type PreparedImage } from '../../src/media/prepare.js';
import { createSessionStore, type BatchSession } from '../../src/web/sessions.js';
import { captureEvents, expectedMb, type LoggedEvent } from '../log-capture.js';
import { DM_DEST, createServerHarness } from './server-harness.js';

vi.mock('../../src/media/prepare.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/prepare.js')>();
  return { ...actual, prepareMedia: vi.fn(actual.prepareMedia) };
});

const MiB = 1024 * 1024;
const KiB = 1024;

/** Every prepared (staged) file is this big, so batch.flush bytes are predictable. */
const PREPARED_SIZE = 1.5 * MiB;
const REJECT_REASON = 'not a supported image type (JPEG, PNG, WebP, GIF, HEIC or AVIF)';

/** A request body: bodies starting with "bad" are rejected by the mocked prepareMedia, all others prepare to PREPARED_SIZE. */
function body(tag: string, size = 2 * KiB): Buffer {
  const buf = Buffer.alloc(size, 0x20);
  buf.write(tag, 0, 'latin1');
  return buf;
}

function fakePrepared(tag: string): PreparedImage {
  return {
    data: Buffer.alloc(PREPARED_SIZE, 7),
    ext: 'jpg',
    mime: 'image/jpeg',
    sha256: createHash('sha256').update(tag).digest('hex'),
    meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
  };
}

// heapTotalMb, rssAnonMb, rssFileMb: the memory split, on every batch.file; rssStepsMb only once preparation read the file.
const FILE_KEYS = ['session', 'run', 'ext', 'bytes', 'outcome', 'receiveMs', 'prepareMs', 'rssMb', 'availMb', 'heapTotalMb', 'rssAnonMb', 'rssFileMb'];
// `repeats`: how many staged files were already uploaded and reused instead of posted (0 when the flush failed).
const FLUSH_KEYS = ['session', 'run', 'files', 'repeats', 'bytes', 'ms', 'ok', 'final', 'rssBeforeMb', 'rssAfterMb', 'availBeforeMb', 'availAfterMb'];

const FILE_START_KEYS = ['session', 'run', 'ext', 'bytes', 'rssMb', 'availMb', 'heapTotalMb', 'rssAnonMb', 'rssFileMb'];
const FLUSH_START_KEYS = ['session', 'run', 'files', 'bytes', 'final', 'rssMb', 'availMb'];

/** Checks the exact key set and the memory fields of a batch.file.start or batch.flush.start event. */
function expectStartShape(e: LoggedEvent, label: string, keys: string[]) {
  expect(Object.keys(e).filter((k) => k !== 'evt').sort(), `${label}: ${e.evt} has exactly the spec's fields`).toEqual([...keys].sort());
  expect(typeof e.rssMb, `${label}: rssMb is a number`).toBe('number');
  expect(e.availMb === null || typeof e.availMb === 'number', `${label}: availMb is a number or null (got ${String(e.availMb)})`).toBe(true);
}

/** Every batch.flush must directly follow (among flush events) a batch.flush.start for the same run, files and final. */
function expectEachFlushHasStart(all: LoggedEvent[], label: string) {
  const flushEvents = all.filter((e) => e.evt === 'batch.flush' || e.evt === 'batch.flush.start');
  for (const [i, e] of flushEvents.entries()) {
    if (e.evt !== 'batch.flush') continue;
    const prev = flushEvents[i - 1];
    expect(prev?.evt, `${label}: batch.flush #${i} is preceded by a batch.flush.start`).toBe('batch.flush.start');
    expect(
      { run: prev?.run, files: prev?.files, final: prev?.final },
      `${label}: the batch.flush.start before batch.flush #${i} has the same run, files and final`,
    ).toEqual({ run: e.run, files: e.files, final: e.final });
  }
}

/** Everything a console.error spy was given, rendered the way the console would (Errors show message and stack). */
function stderrLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' '));
}

/** The order of the file and flush step events, as evt names. */
const stepOrder = (all: LoggedEvent[]) =>
  all.map((e) => e.evt).filter((evt) => ['batch.file.start', 'batch.file', 'batch.flush.start', 'batch.flush'].includes(evt));

/**
 * Checks the exact key set and the types of the measured fields of a batch.file event. `steps` is the expected
 * rssStepsMb keys in order, or null when preparation never read the file (no rssStepsMb). The mocked prepareMedia here
 * never calls onStep, so a prepared file has only the 'read' and 'write' checkpoints. No body here is a JPEG, so no `jpeg`.
 */
function expectFileShape(e: LoggedEvent, label: string, withReason: boolean, steps: string[] | null) {
  expect(
    Object.keys(e).filter((k) => k !== 'evt').sort(),
    `${label}: batch.file has exactly the spec's fields${steps ? ' plus rssStepsMb' : ' (no rssStepsMb)'}${withReason ? ' plus reason' : ' and no reason'}, never jpeg`,
  ).toEqual([...FILE_KEYS, ...(steps ? ['rssStepsMb'] : []), ...(withReason ? ['reason'] : [])].sort());
  if (steps) {
    const value = (e.rssStepsMb ?? {}) as Record<string, unknown>;
    expect(Object.keys(value), `${label}: rssStepsMb lists the checkpoints reached, in order: ${steps.join(', ')}`).toEqual(steps);
    for (const [step, v] of Object.entries(value)) {
      expect(typeof v === 'number' && Number.isFinite(v), `${label}: rssStepsMb.${step} is a finite number (got ${String(v)})`).toBe(true);
    }
  }
  expect(typeof e.heapTotalMb, `${label}: heapTotalMb is a number from memorySnapshot()`).toBe('number');
  for (const key of ['rssAnonMb', 'rssFileMb']) {
    expect(e[key] === null || typeof e[key] === 'number', `${label}: ${key} is a number or null (got ${String(e[key])})`).toBe(true);
  }
  expect(Number.isInteger(e.receiveMs) && (e.receiveMs as number) >= 0, `${label}: receiveMs is a non-negative integer (got ${String(e.receiveMs)})`).toBe(true);
  expect(Number.isInteger(e.prepareMs) && (e.prepareMs as number) >= 0, `${label}: prepareMs is a non-negative integer (got ${String(e.prepareMs)})`).toBe(true);
  expect(typeof e.rssMb, `${label}: rssMb is a number from memorySnapshot()`).toBe('number');
  expect(e.availMb === null || typeof e.availMb === 'number', `${label}: availMb is a number or null (got ${String(e.availMb)})`).toBe(true);
  expect(typeof e.bytes, `${label}: bytes is a number of MiB`).toBe('number');
}

/** Checks the exact key set and the types of the measured fields of a batch.flush event. */
function expectFlushShape(e: LoggedEvent, label: string, withError: boolean) {
  expect(Object.keys(e).filter((k) => k !== 'evt').sort(), `${label}: batch.flush has exactly the spec's fields${withError ? ' plus error' : ' and no error'}`).toEqual(
    [...FLUSH_KEYS, ...(withError ? ['error'] : [])].sort(),
  );
  expect(Number.isInteger(e.ms) && (e.ms as number) >= 0, `${label}: ms is a non-negative integer (got ${String(e.ms)})`).toBe(true);
  for (const key of ['rssBeforeMb', 'rssAfterMb']) {
    expect(typeof e[key], `${label}: ${key} is a number`).toBe('number');
  }
  for (const key of ['availBeforeMb', 'availAfterMb']) {
    expect(e[key] === null || typeof e[key] === 'number', `${label}: ${key} is a number or null (got ${String(e[key])})`).toBe(true);
  }
}

describe('batch event logs', () => {
  let log: ReturnType<typeof captureEvents>;

  beforeEach(() => {
    log = captureEvents();
    let seq = 0;
    vi.mocked(prepareMedia).mockReset();
    vi.mocked(prepareMedia).mockImplementation(async (buf: Buffer) => {
      const text = buf.subarray(0, 16).toString('latin1');
      if (text.startsWith('bad')) throw new Rejected(REJECT_REASON);
      seq += 1;
      return fakePrepared(`${text.trim()}-${seq}`);
    });
  });

  afterEach(() => {
    log.restore();
  });

  describe('session open and end (session store)', () => {
    const endsFor = (s: BatchSession) => log.named('batch.session.end').filter((e) => e.session === s.id.slice(0, 8));

    it('logs batch.session.open with the short session id and user when sessions.create makes a session', () => {
      const store = createSessionStore({ now: () => 1_000 });
      const s = store.create({ userId: 'u1', displayName: 'Olive' });
      expect(log.named('batch.session.open'), 'store.create for u1 logs one batch.session.open with session = first 8 chars of the id').toEqual([
        { evt: 'batch.session.open', session: s.id.slice(0, 8), user: 'u1' },
      ]);
      expect(log.named('batch.session.end'), 'an open session has not logged batch.session.end').toEqual([]);
    });

    it("logs reason 'closed' with session totals when store.close ends a session, exactly once even if closed again or shut down", async () => {
      const store = createSessionStore({ now: () => 1_000 });
      const s = store.create({ userId: 'u1', displayName: 'Olive' });
      s.totals = { uploaded: 3, rejected: 1, batches: 2, repeats: 0 };

      await store.close(s);
      expect(endsFor(s), "store.close logs batch.session.end with reason 'closed' and totals 3/1/2").toEqual([
        { evt: 'batch.session.end', session: s.id.slice(0, 8), user: 'u1', reason: 'closed', uploaded: 3, rejected: 1, batches: 2 },
      ]);

      await store.close(s);
      await store.closeAll();
      await store.sweep();
      expect(endsFor(s), 'closing the same session again, closeAll and sweep do not log a second batch.session.end').toHaveLength(1);
    });

    it("logs reason 'idle' when sweep ends a session past its idle deadline but within its hard lifetime", async () => {
      let clock = 10_000;
      const store = createSessionStore({ idleMs: 1_000, maxMs: 5_000, now: () => clock });
      const s = store.create({ userId: 'u1', displayName: 'Olive' });
      clock = 11_500; // idle deadline 11_000 passed, hard deadline 15_000 not
      await store.sweep();
      expect(endsFor(s), "sweep 500 ms after the idle deadline logs reason 'idle'").toEqual([
        { evt: 'batch.session.end', session: s.id.slice(0, 8), user: 'u1', reason: 'idle', uploaded: 0, rejected: 0, batches: 0 },
      ]);
      await store.sweep();
      await store.closeAll();
      expect(endsFor(s), 'a later sweep and closeAll do not log the idle session again').toHaveLength(1);
    });

    it("logs reason 'idle' when store.create clears an idle-expired session", async () => {
      let clock = 10_000;
      const store = createSessionStore({ idleMs: 1_000, maxMs: 5_000, now: () => clock });
      const s = store.create({ userId: 'u1', displayName: 'Olive' });
      clock = 11_500;
      store.create({ userId: 'u2', displayName: 'Max' });
      await vi.waitFor(() => {
        expect(endsFor(s), "creating another session after u1's idle deadline ends u1's session with reason 'idle'").toMatchObject([
          { reason: 'idle', user: 'u1' },
        ]);
      });
      await store.sweep();
      expect(endsFor(s), 'a sweep afterwards does not log it again').toHaveLength(1);
    });

    it("logs reason 'expired' when sweep ends a session past its hard lifetime, even though it was kept active", async () => {
      let clock = 10_000;
      const store = createSessionStore({ idleMs: 1_000, maxMs: 2_500, now: () => clock });
      const s = store.create({ userId: 'u1', displayName: 'Olive' });
      clock = 10_900;
      store.touch(s);
      clock = 11_800;
      store.touch(s); // idle deadline capped at the 12_500 hard deadline
      clock = 12_600;
      await store.sweep();
      expect(endsFor(s), "sweep past the 2.5 s hard lifetime of a touched session logs reason 'expired' (not 'idle')").toEqual([
        { evt: 'batch.session.end', session: s.id.slice(0, 8), user: 'u1', reason: 'expired', uploaded: 0, rejected: 0, batches: 0 },
      ]);
    });

    it("logs reason 'replaced' when the per-user limit evicts the oldest session", async () => {
      let clock = 1_000;
      const store = createSessionStore({ maxPerUser: 2, now: () => clock });
      const oldest = store.create({ userId: 'u1', displayName: 'Olive' });
      oldest.totals = { uploaded: 5, rejected: 0, batches: 1, repeats: 0 };
      clock += 10;
      const middle = store.create({ userId: 'u1', displayName: 'Olive' });
      clock += 10;
      store.create({ userId: 'u1', displayName: 'Olive' });

      await vi.waitFor(() => {
        expect(endsFor(oldest), "a 3rd session for u1 with maxPerUser 2 ends the oldest with reason 'replaced' and its totals").toEqual([
          { evt: 'batch.session.end', session: oldest.id.slice(0, 8), user: 'u1', reason: 'replaced', uploaded: 5, rejected: 0, batches: 1 },
        ]);
      });
      expect(endsFor(middle), 'the newer session that was not evicted has not ended').toEqual([]);
      await store.close(oldest);
      expect(endsFor(oldest), 'closing the replaced session afterwards does not log it again').toHaveLength(1);
    });

    it("logs reason 'shutdown' for every open session on closeAll, once each", async () => {
      const store = createSessionStore({ now: () => 1_000 });
      const a = store.create({ userId: 'u1', displayName: 'Olive' });
      const b = store.create({ userId: 'u2', displayName: 'Max' });
      await store.closeAll();
      expect(endsFor(a), "closeAll ends u1's session with reason 'shutdown'").toMatchObject([{ reason: 'shutdown', user: 'u1' }]);
      expect(endsFor(b), "closeAll ends u2's session with reason 'shutdown'").toMatchObject([{ reason: 'shutdown', user: 'u2' }]);
      await store.closeAll();
      expect(log.named('batch.session.end'), 'a second closeAll logs nothing more').toHaveLength(2);
    });
  });

  describe('runs, files and flushes (through the HTTP server)', () => {
    const harness = createServerHarness();

    beforeEach(async () => {
      await harness.setup();
    });

    afterEach(async () => {
      await harness.cleanup();
    });

    it('logs batch.session.end after a send that was in flight when the session closed, with that send in its totals', async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const storeBatch = vi.fn(async (input: { ready: { id: string; name?: string; source: { name: string }; prepared: PreparedImage }[] }) => {
        await released;
        return {
          messageId: 'msg-1',
          images: input.ready.map((r) => ({ name: r.name ?? r.source.name, url: `https://cdn.example/${r.id}.jpg`, mime: r.prepared.mime })),
          galleries: [],
          differs: [],
          skipped: [],
          status: 'stored' as const,
          repeats: [],
          alreadyIn: [],
          gone: [],
        };
      });
      const { startRun, postFile, sessions, session } = await harness.authorizedClient({
        depsOverrides: { maxFilesPerMessage: 2, storeBatch },
      });
      const runId = await startRun();
      expect((await postFile(runId, 'a.jpg', body('img-a'))).status, 'first file is staged').toBe(200);

      // The second file fills the 2-file message; its auto-flush then waits inside storeBatch.
      const second = postFile(runId, 'b.jpg', body('img-b'));
      await vi.waitFor(() => expect(storeBatch, 'the auto-flush has reached storeBatch and is blocked there').toHaveBeenCalledTimes(1));

      let endsWhileInFlight: unknown[];
      let closing: Promise<void>;
      try {
        closing = sessions.close(session);
        endsWhileInFlight = log.named('batch.session.end');
      } finally {
        // Always unblock the send, so a failure here can't leave the request hanging.
        release();
      }
      const res = await second;
      await res.text();
      await closing;
      expect(endsWhileInFlight, 'while the send was still in flight, batch.session.end had not been logged').toEqual([]);

      const ends = log.named('batch.session.end');
      expect(ends, "closing mid-send logs exactly one batch.session.end, reason 'closed', counting the 2 files of the in-flight send in 1 batch").toEqual([
        { evt: 'batch.session.end', session: session.id.slice(0, 8), user: 'u1', reason: 'closed', uploaded: 2, rejected: 0, batches: 1 },
      ]);
      const order = log.all().map((e) => e.evt);
      const flushAt = order.indexOf('batch.flush');
      expect(flushAt, 'the in-flight send logged its batch.flush').toBeGreaterThanOrEqual(0);
      expect(log.named('batch.flush')[0], 'the in-flight send succeeded with both files').toMatchObject({ ok: true, files: 2 });
      expect(order.indexOf('batch.session.end'), 'batch.session.end is logged after the batch.flush of the send that was in flight').toBeGreaterThan(flushAt);

      await sessions.closeAll();
      expect(log.named('batch.session.end'), 'a later closeAll does not log the session again').toHaveLength(1);
    });

    it('logs batch.run.start with the short session and run ids and the gallery count', async () => {
      const { startRun, postJson, session } = await harness.authorizedClient();
      const runId = await startRun(['G1']);
      expect(log.named('batch.run.start'), 'POST /start for gallery G1 logs one batch.run.start with galleries 1').toEqual([
        { evt: 'batch.run.start', session: session.id.slice(0, 8), run: runId.slice(0, 8), galleries: 1 },
      ]);

      expect((await postJson('/flush', { runId })).status, 'the first run ends with an empty final flush').toBe(200);
      const second = await startRun([]);
      expect(log.named('batch.run.start')[1], 'POST /start with no galleries logs galleries 0').toEqual({
        evt: 'batch.run.start',
        session: session.id.slice(0, 8),
        run: second.slice(0, 8),
        galleries: 0,
      });
    });

    it('logs batch.file for staged, stored and rejected files with the spec fields, and never logs the filename', async () => {
      const { startRun, postFile, session } = await harness.authorizedClient({ depsOverrides: { maxFilesPerMessage: 2 } });
      const runId = await startRun(['G1']);
      const secret = 'Holiday-Secret-Ñame';

      const stagedRes = await postFile(runId, encodeURIComponent(`${secret} 1.JPG`), body('img-a', 700 * KiB), {
        'X-Custom-Name': encodeURIComponent('Custom-Private-Title'),
      });
      expect(stagedRes.status, 'first file (700 KiB body) is accepted').toBe(200);
      expect(((await stagedRes.json()) as { status: string }).status, 'first file is staged').toBe('staged');

      const storedRes = await postFile(runId, encodeURIComponent(`${secret} 2.jpeg`), body('img-b'));
      expect(((await storedRes.json()) as { status: string }).status, 'second file fills the 2-file message and is stored').toBe('stored');

      const rejectedRes = await postFile(runId, encodeURIComponent(`${secret} 3.Png`), body('bad-c', 1.5 * MiB));
      const rejected = (await rejectedRes.json()) as { status: string; reason: string };
      expect(rejected.status, 'third file (1.5 MiB that prepareMedia rejects) is rejected').toBe('rejected');

      const events = log.named('batch.file');
      expect(events, 'three handled POST /file requests log exactly three batch.file events').toHaveLength(3);
      const [staged, stored, rej] = events as [LoggedEvent, LoggedEvent, LoggedEvent];

      expect(staged, 'staged file: lowercased ext jpg, bytes = received 700 KiB in MiB (0.7), outcome staged').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        ext: 'jpg',
        bytes: expectedMb(700 * KiB),
        outcome: 'staged',
      });
      expectFileShape(staged, 'staged file', false, ['read', 'write']);

      expect(stored, 'stored file: ext jpeg, outcome stored').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        ext: 'jpeg',
        bytes: expectedMb(2 * KiB),
        outcome: 'stored',
      });
      expectFileShape(stored, 'stored file', false, ['read', 'write']);

      expect(rej, 'rejected file: ext png, bytes = received 1.5 MiB, outcome rejected with the reason shown to the user').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        ext: 'png',
        bytes: 1.5,
        outcome: 'rejected',
        reason: rejected.reason,
      });
      expect(rej.reason, 'the rejected file logs the prepareMedia rejection text').toBe(REJECT_REASON);
      expectFileShape(rej, 'rejected file (prepareMedia threw after the read)', true, ['read']);

      expect(stepOrder(log.all()), 'each received file logs batch.file.start before its batch.file; the auto-flush (start, then result) runs inside the 2nd file').toEqual([
        'batch.file.start',
        'batch.file',
        'batch.file.start',
        'batch.flush.start',
        'batch.flush',
        'batch.file',
        'batch.file.start',
        'batch.file',
      ]);
      const starts = log.named('batch.file.start');
      expect(
        starts.map((e) => ({ session: e.session, run: e.run, ext: e.ext, bytes: e.bytes })),
        'batch.file.start carries the short ids, the allowlisted ext and the received size in MiB for each of the three files',
      ).toEqual([
        { session: session.id.slice(0, 8), run: runId.slice(0, 8), ext: 'jpg', bytes: expectedMb(700 * KiB) },
        { session: session.id.slice(0, 8), run: runId.slice(0, 8), ext: 'jpeg', bytes: expectedMb(2 * KiB) },
        { session: session.id.slice(0, 8), run: runId.slice(0, 8), ext: 'png', bytes: 1.5 },
      ]);
      for (const [i, e] of starts.entries()) expectStartShape(e, `batch.file.start #${i + 1}`, FILE_START_KEYS);

      for (const line of log.raw()) {
        expect(line.includes('Holiday-Secret'), `no console.log line contains the original filename (line: ${line.slice(0, 120)})`).toBe(false);
        expect(line.includes(encodeURIComponent(secret)), 'no console.log line contains the URI-encoded filename').toBe(false);
      }
    });

    it("logs ext from the allowlist, 'other' for any other extension, and '' for none", async () => {
      const { startRun, postFile } = await harness.authorizedClient();
      const runId = await startRun();
      const cases: Array<[string, string]> = [
        ['README', ''],
        ['secret.abcdefg', 'other'],
        ['clip.SuperLongExtension', 'other'],
        ['notes.txt', 'other'],
        ['IMG_0001.HEIC', 'heic'],
        ['photo.heif', 'heif'],
        ['photo.WebP', 'webp'],
        ['anim.gif', 'gif'],
        ['pic.avif', 'avif'],
        ['clip.MP4', 'mp4'],
        ['clip.m4v', 'm4v'],
        ['clip.webm', 'webm'],
        ['clip.Mov', 'mov'],
      ];
      for (const [i, [name]] of cases.entries()) await postFile(runId, name, body(`bad-${i}`));
      const exts = log.named('batch.file').map((e) => e.ext);
      expect(exts, "each filename logs its lowercased allowlisted ext, 'other' for abcdefg/SuperLongExtension/txt, and '' for README").toEqual(
        cases.map(([, ext]) => ext),
      );
      expect(log.named('batch.file.start').map((e) => e.ext), 'batch.file.start uses the same ext rules').toEqual(cases.map(([, ext]) => ext));
      for (const line of log.raw()) {
        expect(line.includes('abcdefg'), 'an unknown extension (abcdefg) never appears in any log line').toBe(false);
        expect(line.toLowerCase().includes('superlong'), 'an unknown extension (SuperLongExtension) never appears in any log line').toBe(false);
      }
    });

    it('logs no batch.file.start for files that never reach preparation: too big (streamed), or empty', async () => {
      const smallLimit = { ...DM_DEST, sizeLimit: 1 * MiB };
      const { startRun, postFile, api, authHeaders } = await harness.authorizedClient({ dest: smallLimit });
      const runId = await startRun();

      // A chunked body without Content-Length, so the size is only found while receiving.
      const chunk = new Uint8Array(256 * KiB).fill(0x20);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 8) return controller.close();
          sent += 1;
          controller.enqueue(chunk);
        },
      });
      const tooBig = await fetch(`${api}/file`, {
        method: 'POST',
        headers: { ...authHeaders, 'X-Run-Id': runId, 'X-Filename': 'big.mov', 'Content-Type': 'video/quicktime' },
        body: stream,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });
      expect(((await tooBig.json()) as { status: string }).status, 'a 2 MiB chunked body over the 1 MiB limit is rejected while receiving').toBe('rejected');

      const empty = await postFile(runId, 'empty.jpg', Buffer.alloc(0));
      expect(((await empty.json()) as { reason: string }).reason, 'an empty body is rejected as empty').toBe('file is empty');

      expect(log.named('batch.file').map((e) => e.outcome), 'both requests log a rejected batch.file').toEqual(['rejected', 'rejected']);
      expect(log.named('batch.file.start'), 'neither a too-big streamed body nor an empty body logs batch.file.start').toEqual([]);
    });

    it('logs an early Content-Length rejection with bytes from Content-Length and 0 ms for receive and prepare', async () => {
      const smallLimit = { ...DM_DEST, sizeLimit: 1 * MiB };
      const { startRun, postFile } = await harness.authorizedClient({ dest: smallLimit });
      const runId = await startRun();
      const res = await postFile(runId, 'big.mov', body('img-big', 2 * MiB));
      const json = (await res.json()) as { status: string; reason: string };
      expect(json.status, 'a 2 MiB file over the 1 MiB limit is rejected').toBe('rejected');

      const events = log.named('batch.file');
      expect(events, 'one batch.file for the early rejection').toHaveLength(1);
      expect(events[0], 'early rejection logs ext mov, bytes 2 (the Content-Length), outcome rejected, the reason, and 0 ms stages').toMatchObject({
        ext: 'mov',
        bytes: 2,
        outcome: 'rejected',
        reason: json.reason,
        receiveMs: 0,
        prepareMs: 0,
      });
      expectFileShape(events[0]!, 'early rejection', true, null);
      expect(log.named('batch.file.start'), 'an early Content-Length rejection never starts preparation, so logs no batch.file.start').toEqual([]);
    });

    it("logs a repeated X-File-Key as outcome 'replayed' with 0 ms stages", async () => {
      const { startRun, postFile, session } = await harness.authorizedClient();
      const runId = await startRun();
      const first = await postFile(runId, 'one.jpg', body('img-1'), { 'X-File-Key': 'key-1' });
      const retry = await postFile(runId, 'one.jpg', body('img-1'), { 'X-File-Key': 'key-1' });
      expect(await retry.json(), 'the retry replays the first JSON').toEqual(await first.json());

      const events = log.named('batch.file');
      expect(events.map((e) => e.outcome), "a file then its X-File-Key retry log outcomes 'staged' then 'replayed'").toEqual(['staged', 'replayed']);
      expect(events[1], 'the replay logs the short session and run ids, ext jpg and 0 ms stages').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        ext: 'jpg',
        receiveMs: 0,
        prepareMs: 0,
      });
      expectFileShape(events[1]!, 'replayed file', false, null);
      expect(log.named('batch.file.start'), 'only the first attempt logs batch.file.start; the replay does not').toHaveLength(1);
    });

    it('logs batch.flush for a successful auto-flush (final false) and the final flush (final true)', async () => {
      const { startRun, postFile, postJson, session } = await harness.authorizedClient({ depsOverrides: { maxFilesPerMessage: 2 } });
      const runId = await startRun(['G1']);
      await postFile(runId, 'a.jpg', body('img-a'));
      await postFile(runId, 'b.jpg', body('img-b'));
      expect(log.named('batch.flush'), 'filling a 2-file message logs one batch.flush').toHaveLength(1);
      await postFile(runId, 'c.jpg', body('img-c'));
      const final = await postJson('/flush', { runId });
      expect(final.status, 'final POST /flush succeeds').toBe(200);

      const [auto, last] = log.named('batch.flush') as [LoggedEvent, LoggedEvent];
      expect(log.named('batch.flush'), 'an auto-flush plus a final flush log two batch.flush events').toHaveLength(2);
      expect(auto, 'auto-flush of 2 staged 1.5 MiB files (none already uploaded) logs files 2, repeats 0, bytes 3, ok true, final false').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        files: 2,
        repeats: 0,
        bytes: 3,
        ok: true,
        final: false,
      });
      expectFlushShape(auto, 'auto-flush', false);
      expect(last, 'final flush of 1 staged 1.5 MiB file logs files 1, bytes 1.5, ok true, final true').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        files: 1,
        bytes: 1.5,
        ok: true,
        final: true,
      });
      expectFlushShape(last, 'final flush', false);

      const starts = log.named('batch.flush.start');
      expect(
        starts.map((e) => ({ session: e.session, run: e.run, files: e.files, bytes: e.bytes, final: e.final })),
        'two send attempts log two batch.flush.start: 2 files/3 MiB not final, then 1 file/1.5 MiB final',
      ).toEqual([
        { session: session.id.slice(0, 8), run: runId.slice(0, 8), files: 2, bytes: 3, final: false },
        { session: session.id.slice(0, 8), run: runId.slice(0, 8), files: 1, bytes: 1.5, final: true },
      ]);
      for (const [i, e] of starts.entries()) expectStartShape(e, `batch.flush.start #${i + 1}`, FLUSH_START_KEYS);
      expectEachFlushHasStart(log.all(), 'auto and final flush');
    });

    it('logs batch.flush with ok false and the error description (never the message) when storeBatch fails', async () => {
      const { startRun, postFile, postJson } = await harness.authorizedClient({
        depsOverrides: {
          storeBatch: vi.fn(async () => {
            throw new Error('Discord upstream 500');
          }),
        },
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const runId = await startRun();
        await postFile(runId, 'a.jpg', body('img-a'));
        await postFile(runId, 'b.jpg', body('img-b'));
        const res = await postJson('/flush', { runId });
        expect(res.status, 'a final flush whose storeBatch throws returns 502').toBe(502);
      } finally {
        errSpy.mockRestore();
      }

      const events = log.named('batch.flush');
      expect(events, 'the failed final flush logs one batch.flush').toHaveLength(1);
      expect(events[0], 'the failed flush of 2 staged files logs files 2, repeats 0 (nothing was reused when the flush failed), bytes 3, ok false, final true').toMatchObject({
        files: 2,
        repeats: 0,
        bytes: 3,
        ok: false,
        final: true,
      });
      expect(events[0]!.error, "a plain Error('Discord upstream 500') is described by its name only").toBe('Error');
      expect(String(events[0]!.error), 'the error field never carries the message text').not.toContain('upstream');
      expectFlushShape(events[0]!, 'failed flush', true);
      expect(log.named('batch.flush.start'), 'the failed send attempt still logged batch.flush.start first').toMatchObject([{ files: 2, bytes: 3, final: true }]);
      expectEachFlushHasStart(log.all(), 'failed flush');
    });

    it('rejects a file whose preparation throws an unexpected error, reporting only its ext and description on stderr', async () => {
      vi.mocked(prepareMedia).mockImplementation(async () => {
        throw new Error('ffmpeg failed on Private-Beach-Trip.mp4: title=Secret');
      });
      const { startRun, postFile } = await harness.authorizedClient();
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let stderr: string[] = [];
      let calls: unknown[][] = [];
      let result: { status: string; reason?: string };
      try {
        const runId = await startRun();
        const res = await postFile(runId, encodeURIComponent('Private-Beach-Trip.mp4'), body('img-ffmpeg'), { 'Content-Type': 'video/mp4' });
        expect(res.status, 'POST /file whose prepareMedia throws a plain Error still answers 200').toBe(200);
        result = (await res.json()) as { status: string; reason?: string };
      } finally {
        stderr = stderrLines(errSpy);
        calls = errSpy.mock.calls.map((args) => [...args]);
        errSpy.mockRestore();
      }

      expect(result, "a file whose prepareMedia throws a non-Rejected Error is rejected as \"couldn't be processed\"").toMatchObject({
        status: 'rejected',
        reason: "couldn't be processed",
      });
      expect(log.named('batch.file'), "the failed preparation logs one rejected batch.file with ext mp4").toMatchObject([
        { outcome: 'rejected', ext: 'mp4', reason: "couldn't be processed" },
      ]);
      expect(calls, "console.error is called with ('Preparing batch upload failed', 'mp4', 'Error'), not the raw error").toContainEqual([
        'Preparing batch upload failed',
        'mp4',
        'Error',
      ]);
      for (const line of [...log.raw(), ...stderr]) {
        expect(line.includes('Private-Beach-Trip'), `neither stdout nor stderr contains the filename from the ffmpeg error (line: ${line.slice(0, 160)})`).toBe(false);
        expect(line.includes('Secret'), 'neither stdout nor stderr contains the file metadata (title=Secret) from the ffmpeg error').toBe(false);
      }
    });

    it("never leaks the filename through batch.flush's error when storeBatch's error message quotes it", async () => {
      class PostgresError extends Error {
        override name = 'PostgresError';
        readonly code = '23505';
      }
      const { startRun, postFile, postJson } = await harness.authorizedClient({
        depsOverrides: {
          storeBatch: vi.fn(async (input: { ready: { source: { name: string } }[] }) => {
            throw new PostgresError(`duplicate key value violates unique constraint "images_name" (name)=(${input.ready[0]!.source.name})`);
          }),
        },
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let stderr: string[] = [];
      try {
        const runId = await startRun();
        await postFile(runId, encodeURIComponent('Private-Beach-Trip 7.jpg'), body('img-a'));
        const res = await postJson('/flush', { runId });
        expect(res.status, 'a final flush whose storeBatch throws a PostgresError returns 502').toBe(502);
      } finally {
        stderr = stderrLines(errSpy);
        errSpy.mockRestore();
      }

      const events = log.named('batch.flush');
      expect(events, 'the failed flush logs one batch.flush').toHaveLength(1);
      expect(events[0]!.error, "a PostgresError with code 23505 is described as 'PostgresError 23505'").toBe('PostgresError 23505');
      for (const line of log.raw()) {
        expect(line.includes('Private-Beach-Trip'), `no console.log line contains the filename quoted in the database error (line: ${line.slice(0, 120)})`).toBe(false);
        expect(line.includes('duplicate key'), 'no console.log line contains the database error message').toBe(false);
      }
      expect(stderr.length, 'the failed flush is reported on stderr').toBeGreaterThan(0);
      expect(stderr.some((line) => line.includes('PostgresError 23505')), "stderr describes the failure as 'PostgresError 23505'").toBe(true);
      for (const line of stderr) {
        expect(line.includes('Private-Beach-Trip'), `no console.error output contains the filename (line: ${line.slice(0, 160)})`).toBe(false);
        expect(line.includes('duplicate key'), 'no console.error output contains the database error message').toBe(false);
      }
    });

    it('logs no batch.flush when the run is invalid or storage changed before sending, or nothing is staged', async () => {
      const { startRun, postFile, postJson, setDestination, deps } = await harness.authorizedClient();
      const runId = await startRun();

      const wrongRun = await postJson('/flush', { runId: 'not-the-run-id' });
      expect(wrongRun.status, 'POST /flush for an unknown runId is a 409 INVALID_RUN').toBe(409);

      await postFile(runId, 'a.jpg', body('img-a'));
      setDestination({
        storage: { kind: 'channel', channelId: '999888777666555444', guildId: '111222333444555666' } as Storage,
        place: { kind: 'channel', channelId: '999888777666555444', guildName: 'Friends' } as Place,
        sizeLimit: 50 * MiB,
      });
      const changed = await postJson('/flush', { runId });
      expect(changed.status, 'POST /flush after the storage moved is a 409 STORAGE_CHANGED').toBe(409);
      expect(deps.storeBatch, 'storeBatch was never called').not.toHaveBeenCalled();

      setDestination(DM_DEST);
      const emptyRun = await startRun();
      const empty = await postJson('/flush', { runId: emptyRun });
      expect(empty.status, 'a final flush with nothing staged succeeds').toBe(200);

      expect(log.named('batch.flush'), 'no InvalidRunError, StorageChangedError or empty final flush logs batch.flush').toEqual([]);
      expect(log.named('batch.flush.start'), 'no InvalidRunError, StorageChangedError or empty final flush logs batch.flush.start').toEqual([]);
    });

    it('logs batch.error with the route and error for an unexpected error in the top-level catch', async () => {
      const { getState } = await harness.authorizedClient({
        depsOverrides: {
          getTargets: vi.fn(async () => {
            throw new Error('database unreachable while reading Private-Beach-Trip 7.jpg');
          }),
        },
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let stderr: string[] = [];
      try {
        expect((await getState()).status, 'GET /state whose getTargets throws returns 500').toBe(500);
      } finally {
        stderr = stderrLines(errSpy);
        errSpy.mockRestore();
      }
      const events = log.named('batch.error');
      expect(events, 'the unexpected error logs one batch.error').toHaveLength(1);
      expect(events[0]!.route, "batch.error names the route 'state'").toBe('state');
      expect(events[0]!.error, "batch.error describes a plain Error by its name, 'Error'").toBe('Error');
      expect(Object.keys(events[0]!).sort(), 'batch.error has exactly evt, route and error (no stack: it can quote filenames)').toEqual(['error', 'evt', 'route']);
      for (const line of [...log.raw(), ...stderr]) {
        expect(line.includes('database unreachable'), `neither stdout nor stderr carries the error message text (line: ${line.slice(0, 160)})`).toBe(false);
        expect(line.includes('Private-Beach-Trip'), 'neither stdout nor stderr carries the filename quoted in the error message').toBe(false);
      }
    });
  });
});
