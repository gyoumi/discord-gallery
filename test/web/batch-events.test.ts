import { createHash } from 'node:crypto';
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

const FILE_KEYS = ['session', 'run', 'ext', 'bytes', 'outcome', 'receiveMs', 'prepareMs', 'rssMb', 'availMb'];
const FLUSH_KEYS = ['session', 'run', 'files', 'bytes', 'ms', 'ok', 'final', 'rssBeforeMb', 'rssAfterMb', 'availBeforeMb', 'availAfterMb'];

/** Checks the exact key set and the types of the measured fields of a batch.file event. */
function expectFileShape(e: LoggedEvent, label: string, withReason: boolean) {
  expect(Object.keys(e).filter((k) => k !== 'evt').sort(), `${label}: batch.file has exactly the spec's fields${withReason ? ' plus reason' : ' and no reason'}`).toEqual(
    [...FILE_KEYS, ...(withReason ? ['reason'] : [])].sort(),
  );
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
      s.totals = { uploaded: 3, rejected: 1, batches: 2 };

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
      oldest.totals = { uploaded: 5, rejected: 0, batches: 1 };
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
      expectFileShape(staged, 'staged file', false);

      expect(stored, 'stored file: ext jpeg, outcome stored').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        ext: 'jpeg',
        bytes: expectedMb(2 * KiB),
        outcome: 'stored',
      });
      expectFileShape(stored, 'stored file', false);

      expect(rej, 'rejected file: ext png, bytes = received 1.5 MiB, outcome rejected with the reason shown to the user').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        ext: 'png',
        bytes: 1.5,
        outcome: 'rejected',
        reason: rejected.reason,
      });
      expect(rej.reason, 'the rejected file logs the prepareMedia rejection text').toBe(REJECT_REASON);
      expectFileShape(rej, 'rejected file', true);

      for (const line of log.raw()) {
        expect(line.includes('Holiday-Secret'), `no console.log line contains the original filename (line: ${line.slice(0, 120)})`).toBe(false);
        expect(line.includes(encodeURIComponent(secret)), 'no console.log line contains the URI-encoded filename').toBe(false);
      }
    });

    it("logs ext '' for a filename without an extension and at most 8 characters of a long one", async () => {
      const { startRun, postFile } = await harness.authorizedClient();
      const runId = await startRun();
      await postFile(runId, 'README', body('bad-1'));
      await postFile(runId, 'clip.SuperLongExtension', body('bad-2'));
      const [noExt, longExt] = log.named('batch.file') as [LoggedEvent, LoggedEvent];
      expect(noExt?.ext, "a filename without an extension (README) logs ext ''").toBe('');
      expect(typeof longExt?.ext, 'a long extension still logs a string ext').toBe('string');
      expect((longExt!.ext as string).length, 'a long extension (SuperLongExtension) logs at most 8 characters').toBeLessThanOrEqual(8);
      expect(longExt!.ext, 'the truncated ext is lowercased').toBe((longExt!.ext as string).toLowerCase());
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
      expectFileShape(events[0]!, 'early rejection', true);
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
      expectFileShape(events[1]!, 'replayed file', false);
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
      expect(auto, 'auto-flush of 2 staged 1.5 MiB files logs files 2, bytes 3, ok true, final false').toMatchObject({
        session: session.id.slice(0, 8),
        run: runId.slice(0, 8),
        files: 2,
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
    });

    it('logs batch.flush with ok false and the error message when storeBatch fails', async () => {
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
      expect(events[0], 'the failed flush of 2 staged files logs files 2, bytes 3, ok false, final true').toMatchObject({
        files: 2,
        bytes: 3,
        ok: false,
        final: true,
      });
      expect(typeof events[0]!.error === 'string' && (events[0]!.error as string).length > 0, 'the failed flush logs a non-empty error message string').toBe(true);
      expectFlushShape(events[0]!, 'failed flush', true);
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
    });

    it('logs batch.error with the route and error for an unexpected error in the top-level catch', async () => {
      const { getState } = await harness.authorizedClient({
        depsOverrides: {
          getTargets: vi.fn(async () => {
            throw new Error('database unreachable');
          }),
        },
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await getState()).status, 'GET /state whose getTargets throws returns 500').toBe(500);
      } finally {
        errSpy.mockRestore();
      }
      const events = log.named('batch.error');
      expect(events, 'the unexpected error logs one batch.error').toHaveLength(1);
      expect(events[0]!.route, "batch.error names the route 'state'").toBe('state');
      const error = events[0]!.error as unknown;
      const message = typeof error === 'string' ? error : (error as { message?: unknown } | undefined)?.message;
      expect(message, 'batch.error carries the error message').toContain('database unreachable');
    });
  });
});
