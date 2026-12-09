import { readdir } from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIN_FREE_BYTES, SESSION_COOKIE } from '../../src/web/server.js';
import { captureEvents } from '../log-capture.js';
import { createServerHarness } from './server-harness.js';

const MiB = 1024 * 1024;
const BUSY_BODY = { error: 'The server is busy. Try again in a minute.', code: 'SERVER_BUSY' };

let jpegBytes: Buffer;

beforeAll(async () => {
  jpegBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 50, b: 50 } } })
    .jpeg({ quality: 90 })
    .toBuffer();
});

describe('batch web server low-memory guard', () => {
  const harness = createServerHarness();
  let log: ReturnType<typeof captureEvents>;
  /** What the injected memoryAvailable reports; tests change it between requests. */
  let available: number | null = 500 * MiB;
  const memoryAvailable = vi.fn(() => available);

  beforeEach(async () => {
    await harness.setup();
    log = captureEvents();
    available = 500 * MiB;
    memoryAvailable.mockClear();
  });

  afterEach(async () => {
    log.restore();
    await harness.cleanup();
  });

  /** A client whose server refuses /file and /flush below 100 MiB available, per the injected reader. */
  const client = (minFreeBytes: number = 100 * MiB, extra: Parameters<typeof harness.authorizedClient>[0] = {}) =>
    harness.authorizedClient({ ...extra, serverOptions: { memoryAvailable, minFreeBytes } });

  it('exports MIN_FREE_BYTES as 100 MiB', () => {
    expect(MIN_FREE_BYTES, 'the default minimum free memory for /file and /flush is 100 MiB').toBe(100 * MiB);
  });

  it('refuses POST /file with 503, Retry-After: 30 and SERVER_BUSY when available memory is below minFreeBytes, without storing or staging', async () => {
    const { postFile, startRun, session, deps, storedCalls, getState } = await client();
    const runId = await startRun();
    const tempDir = session.activeRun!.tempDir;

    available = 50 * MiB;
    // A 2 MiB body: the server must answer without reading it into the run.
    const big = Buffer.concat([jpegBytes, Buffer.alloc(2 * MiB, 1)]);
    const res = await postFile(runId, 'one.jpg', big);
    expect(res.status, 'POST /file with 50 MiB available and a 100 MiB minimum is refused with 503').toBe(503);
    expect(res.headers.get('retry-after'), 'the 503 for POST /file carries Retry-After: 30').toBe('30');
    expect(res.headers.get('cache-control'), 'the 503 for POST /file keeps the standard no-store security header').toBe('no-store');
    expect(await res.json(), 'the 503 for POST /file has the SERVER_BUSY JSON body').toEqual(BUSY_BODY);
    expect(memoryAvailable, 'the guard consulted the injected memoryAvailable for POST /file').toHaveBeenCalled();

    expect(deps.storeBatch, 'a refused POST /file never calls storeBatch').not.toHaveBeenCalled();
    expect(storedCalls, 'a refused POST /file stores nothing').toHaveLength(0);
    expect(
      (session.activeRun as { staged?: unknown[] } | null)?.staged,
      'a refused POST /file stages nothing in the run',
    ).toEqual([]);
    expect(await readdir(tempDir), 'a refused POST /file leaves no received or staged temp files in the run directory').toEqual([]);
    const state = (await (await getState()).json()) as { totals: unknown };
    expect(state.totals, 'GET /state after a refused POST /file shows no uploaded or rejected files').toEqual({
      uploaded: 0,
      rejected: 0,
      batches: 0,
      repeats: 0,
    });
    expect(log.named('batch.file'), 'a refused POST /file is not logged as a handled batch.file').toEqual([]);
  });

  it('logs batch.busy with the short session id, the route and availMb when refusing', async () => {
    const { postFile, postJson, startRun, session } = await client();
    const runId = await startRun();

    available = 50 * MiB;
    expect((await postFile(runId, 'one.jpg', jpegBytes)).status, 'POST /file at 50 MiB available is refused').toBe(503);
    expect((await postJson('/flush', { runId })).status, 'POST /flush at 50 MiB available is refused').toBe(503);

    expect(log.named('batch.busy'), 'two refusals log two batch.busy events for file then flush, with session = first 8 chars of the id and availMb 50').toEqual([
      { evt: 'batch.busy', session: session.id.slice(0, 8), route: 'file', availMb: 50 },
      { evt: 'batch.busy', session: session.id.slice(0, 8), route: 'flush', availMb: 50 },
    ]);
  });

  it('refuses POST /flush with 503 SERVER_BUSY while memory is low, keeping the staged file for a later flush', async () => {
    const { postFile, postJson, startRun, session, deps, storedCalls } = await client();
    const runId = await startRun();
    const staged = await postFile(runId, 'one.jpg', jpegBytes);
    expect(staged.status, 'POST /file at 500 MiB available is accepted').toBe(200);

    available = 99 * MiB;
    const res = await postJson('/flush', { runId });
    expect(res.status, 'POST /flush with 99 MiB available and a 100 MiB minimum is refused with 503').toBe(503);
    expect(res.headers.get('retry-after'), 'the 503 for POST /flush carries Retry-After: 30').toBe('30');
    expect(await res.json(), 'the 503 for POST /flush has the SERVER_BUSY JSON body').toEqual(BUSY_BODY);
    expect(deps.storeBatch, 'a refused POST /flush never calls storeBatch').not.toHaveBeenCalled();
    expect(
      (session.activeRun as { staged?: unknown[] } | null)?.staged,
      'a refused POST /flush leaves the staged file in the run (flushBatchRun was not called)',
    ).toHaveLength(1);
    expect(log.named('batch.flush'), 'a refused POST /flush is not a flush attempt').toEqual([]);

    available = 400 * MiB;
    const retry = await postJson('/flush', { runId });
    expect(retry.status, 'the same POST /flush retried once memory recovers to 400 MiB succeeds').toBe(200);
    expect(storedCalls, 'the retried flush stores the one staged file').toHaveLength(1);
    expect(storedCalls[0]!.ready, 'the stored batch holds the file staged before the refusal').toHaveLength(1);
  });

  it('runs only after auth: without a cookie POST /file and /flush still get 401, and with a bad CSRF token 403', async () => {
    const { postFile, postJson, startRun, authHeaders, deps } = await client();
    const runId = await startRun();
    available = 10 * MiB;

    const noCookie = { Origin: authHeaders.Origin, 'X-CSRF-Token': authHeaders['X-CSRF-Token'] };
    const badCsrf = { ...authHeaders, 'X-CSRF-Token': 'a'.repeat(43) };

    expect((await postFile(runId, 'one.jpg', jpegBytes, {}, noCookie)).status, 'POST /file without a cookie at 10 MiB available is 401, not 503').toBe(401);
    expect((await postJson('/flush', { runId }, noCookie)).status, 'POST /flush without a cookie at 10 MiB available is 401, not 503').toBe(401);
    expect((await postFile(runId, 'one.jpg', jpegBytes, {}, badCsrf)).status, 'POST /file with a wrong CSRF token at 10 MiB available is 403, not 503').toBe(403);
    expect((await postJson('/flush', { runId }, badCsrf)).status, 'POST /flush with a wrong CSRF token at 10 MiB available is 403, not 503').toBe(403);
    expect(
      (await postJson('/flush', { runId }, { Cookie: `${SESSION_COOKIE}=wrong`, Origin: authHeaders.Origin, 'X-CSRF-Token': authHeaders['X-CSRF-Token'] })).status,
      'POST /flush with an invalid cookie at 10 MiB available is 401, not 503',
    ).toBe(401);
    expect(log.named('batch.busy'), 'unauthorised requests are never logged as batch.busy').toEqual([]);
    expect(deps.storeBatch, 'nothing is stored').not.toHaveBeenCalled();
  });

  it('never refuses when the reading is null, even with a huge minFreeBytes', async () => {
    available = null;
    const { postFile, postJson, startRun, storedCalls } = await client(Number.MAX_SAFE_INTEGER);
    const runId = await startRun();
    const file = await postFile(runId, 'one.jpg', jpegBytes);
    expect(file.status, 'POST /file with memoryAvailable() === null is accepted (200)').toBe(200);
    const flush = await postJson('/flush', { runId });
    expect(flush.status, 'POST /flush with memoryAvailable() === null is accepted (200)').toBe(200);
    expect(storedCalls, 'the file is stored by the final flush').toHaveLength(1);
    expect(log.named('batch.busy'), 'a null reading never logs batch.busy').toEqual([]);
  });

  it('allows requests when available memory is exactly minFreeBytes', async () => {
    available = 100 * MiB;
    const { postFile, postJson, startRun, storedCalls } = await client(100 * MiB);
    const runId = await startRun();
    expect((await postFile(runId, 'one.jpg', jpegBytes)).status, 'POST /file with exactly 100 MiB available and a 100 MiB minimum is accepted').toBe(200);
    expect((await postJson('/flush', { runId })).status, 'POST /flush with exactly 100 MiB available and a 100 MiB minimum is accepted').toBe(200);
    expect(storedCalls, 'the file is stored').toHaveLength(1);
  });

  it('refuses one byte below minFreeBytes', async () => {
    available = 100 * MiB - 1;
    const { postFile, startRun } = await client(100 * MiB);
    const runId = await startRun();
    expect((await postFile(runId, 'one.jpg', jpegBytes)).status, 'POST /file with 100 MiB - 1 byte available and a 100 MiB minimum is refused').toBe(503);
  });

  it('does not guard POST /start or /close', async () => {
    const { postJson, startRun, sessions, session } = await client();
    available = 10 * MiB;
    const runId = await startRun();
    expect(runId, 'POST /start at 10 MiB available still starts a run').toBeTruthy();
    const close = await postJson('/close', {});
    expect(close.status, 'POST /close at 10 MiB available still closes the session (200)').toBe(200);
    expect(sessions.getByCookie(session.cookieSecret), 'the session is closed').toBeNull();
  });

  it('uses MIN_FREE_BYTES (100 MiB) when minFreeBytes is not given', async () => {
    const { postFile, startRun } = await harness.authorizedClient({ serverOptions: { memoryAvailable } });
    const runId = await startRun();
    available = 101 * MiB;
    expect((await postFile(runId, 'one.jpg', jpegBytes)).status, 'POST /file with 101 MiB available and the default minimum is accepted').toBe(200);
    available = 99 * MiB;
    expect((await postFile(runId, 'two.jpg', jpegBytes)).status, 'POST /file with 99 MiB available and the default 100 MiB minimum is refused').toBe(503);
  });
});
