import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Denied } from '../../src/core/errors.js';
import {
  cleanupStaleTempDirs,
  createSessionStore,
  MAX_SESSIONS_PER_USER,
  MAX_TOTAL_SESSIONS,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  TEMP_DIR_PREFIX,
  type BatchSession,
} from '../../src/web/sessions.js';

const BASE64URL_256_BIT = /^[A-Za-z0-9_-]{43}$/;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Attaches a staging tempDir to `session.activeRun` so lifecycle cleanup paths can be verified in isolation. */
function attachTempDir(session: BatchSession, tempDir: string): void {
  session.activeRun = { tempDir } as unknown as NonNullable<BatchSession['activeRun']>;
}

describe('batch session store', () => {
  let baseDir = '';

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'sessions-test-'));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('exports the documented defaults and temp directory prefix', () => {
    expect(SESSION_IDLE_MS, 'default idle timeout (30 minutes)').toBe(30 * 60_000);
    expect(SESSION_MAX_MS, 'default hard timeout (2 hours)').toBe(2 * 60 * 60_000);
    expect(MAX_SESSIONS_PER_USER, 'default concurrent sessions per user').toBe(3);
    expect(MAX_TOTAL_SESSIONS, 'default global session cap').toBeGreaterThan(MAX_SESSIONS_PER_USER);
    expect(TEMP_DIR_PREFIX, 'batch staging directory prefix').toBe('discord-gallery-batch-');
  });

  it('creates sessions with distinct 256-bit base64url secrets and expected initial state', () => {
    const now = 1_700_000_000_000;
    const store = createSessionStore({ now: () => now });
    const first = store.create({ userId: 'u1', displayName: 'Olive', preselect: 'G1' });
    const second = store.create({ userId: 'u1', displayName: 'Olive' });

    for (const [label, value] of [
      ['first.token', first.token],
      ['first.cookieSecret', first.cookieSecret],
      ['first.csrfToken', first.csrfToken],
      ['second.token', second.token],
      ['second.cookieSecret', second.cookieSecret],
      ['second.csrfToken', second.csrfToken],
    ] as const) {
      expect(value, `${label} is 43-char base64url (256-bit)`).toMatch(BASE64URL_256_BIT);
    }

    const secrets = new Set([
      first.token,
      first.cookieSecret,
      first.csrfToken,
      second.token,
      second.cookieSecret,
      second.csrfToken,
    ]);
    expect(secrets.size, 'all six generated tokens/secrets across two sessions are distinct').toBe(6);

    expect(first.id, 'session id is non-empty').toBeTruthy();
    expect(first.id, 'distinct sessions have distinct ids').not.toBe(second.id);
    expect(first.userId, 'userId stored on session').toBe('u1');
    expect(first.displayName, 'displayName stored on session').toBe('Olive');
    expect(first.preselect, 'explicit preselect gallery id').toBe('G1');
    expect(second.preselect, 'omitted preselect defaults to null').toBeNull();
    expect(first.createdAt, 'createdAt uses clock').toBe(now);
    expect(first.expiresAt, 'expiresAt is createdAt + idleMs').toBe(now + SESSION_IDLE_MS);
    expect(first.hardExpiresAt, 'hardExpiresAt is createdAt + maxMs').toBe(now + SESSION_MAX_MS);
    expect(first.closed, 'new session starts open').toBe(false);
    expect(first.activeRun, 'new session starts with no activeRun').toBeNull();
    expect(first.totals, 'new session starts with zero totals').toEqual({ uploaded: 0, rejected: 0, batches: 0, repeats: 0 });
    expect(typeof first.serial, 'session carries a serial queue function').toBe('function');
  });

  it('looks up active sessions by token and cookieSecret, rejecting unknown or wrong-length values', () => {
    const store = createSessionStore({ now: () => 1_000 });
    const session = store.create({ userId: 'u1', displayName: 'Max' });

    expect(store.getByToken(session.token), 'lookup with valid token').toBe(session);
    expect(store.getByCookie(session.cookieSecret), 'lookup with valid cookieSecret').toBe(session);

    const mutatedToken = `${session.token.slice(0, -1)}${session.token.endsWith('a') ? 'b' : 'a'}`;
    const mutatedCookie = `${session.cookieSecret.slice(0, -1)}${session.cookieSecret.endsWith('a') ? 'b' : 'a'}`;

    expect(store.getByToken(mutatedToken), 'same-length unknown token').toBeNull();
    expect(store.getByToken(''), 'empty token').toBeNull();
    expect(store.getByToken(session.token.slice(0, 10)), 'short token').toBeNull();
    expect(store.getByToken(`${session.token}extra`), 'overlong token').toBeNull();
    expect(store.getByToken(session.cookieSecret), 'cookieSecret passed to getByToken').toBeNull();

    expect(store.getByCookie(mutatedCookie), 'same-length unknown cookieSecret').toBeNull();
    expect(store.getByCookie(''), 'empty cookieSecret').toBeNull();
    expect(store.getByCookie(session.cookieSecret.slice(0, 10)), 'short cookieSecret').toBeNull();
    expect(store.getByCookie(`${session.cookieSecret}extra`), 'overlong cookieSecret').toBeNull();
    expect(store.getByCookie(session.token), 'token passed to getByCookie').toBeNull();
  });

  it('verifies CSRF tokens with exact match only', () => {
    const store = createSessionStore({ now: () => 1_000 });
    const session = store.create({ userId: 'u1', displayName: 'Max' });
    const mutated = `${session.csrfToken.slice(0, -1)}${session.csrfToken.endsWith('a') ? 'b' : 'a'}`;

    expect(store.verifyCsrf(session, session.csrfToken), 'exact csrfToken matches').toBe(true);
    expect(store.verifyCsrf(session, mutated), 'same-length mismatched csrfToken fails').toBe(false);
    expect(store.verifyCsrf(session, ''), 'empty csrfToken fails').toBe(false);
    expect(store.verifyCsrf(session, session.csrfToken.slice(0, 12)), 'truncated csrfToken fails').toBe(false);
    expect(store.verifyCsrf(session, `${session.csrfToken}x`), 'extended csrfToken fails').toBe(false);
    expect(store.verifyCsrf(session, session.token), 'link token is not accepted as csrfToken').toBe(false);
  });

  it('touches idle expiry up to hardExpiresAt and invalidates lookups past idle or hard expiry', () => {
    let clock = 10_000;
    const store = createSessionStore({ idleMs: 1_000, maxMs: 2_500, now: () => clock });

    const idleSession = store.create({ userId: 'u1', displayName: 'Idle' });
    clock = 10_999;
    expect(store.getByToken(idleSession.token), 'active just before idleMs').toBe(idleSession);
    expect(store.getByCookie(idleSession.cookieSecret), 'cookie active just before idleMs').toBe(idleSession);

    clock = 11_001;
    expect(store.getByToken(idleSession.token), 'token invalidated after idleMs').toBeNull();
    expect(store.getByCookie(idleSession.cookieSecret), 'cookie invalidated after idleMs').toBeNull();

    clock = 20_000;
    const active = store.create({ userId: 'u2', displayName: 'Active' });
    expect(active.expiresAt, 'initial idle deadline').toBe(21_000);
    expect(active.hardExpiresAt, 'initial hard deadline').toBe(22_500);

    clock = 20_800;
    store.touch(active);
    expect(active.expiresAt, 'touch extends expiresAt by idleMs').toBe(21_800);

    clock = 21_700;
    store.touch(active);
    expect(active.expiresAt, 'touch never pushes expiresAt past hardExpiresAt').toBe(22_500);
    expect(store.getByToken(active.token), 'still active before hardExpiresAt').toBe(active);
    expect(store.getByCookie(active.cookieSecret), 'cookie still active before hardExpiresAt').toBe(active);

    clock = 22_501;
    expect(store.getByToken(active.token), 'token invalidated after hardExpiresAt despite touches').toBeNull();
    expect(store.getByCookie(active.cookieSecret), 'cookie invalidated after hardExpiresAt despite touches').toBeNull();
  });

  it('evicts the oldest session when a user exceeds maxPerUser, removing its tempDir and invoking onCleanup', async () => {
    let clock = 1_000;
    const cleaned: BatchSession[] = [];
    const store = createSessionStore({
      maxPerUser: 3,
      now: () => clock,
      onCleanup: (s: BatchSession) => {
        cleaned.push(s);
      },
    });

    const s1 = store.create({ userId: 'u1', displayName: 'Olive' });
    const dir1 = await mkdtemp(join(baseDir, TEMP_DIR_PREFIX));
    await writeFile(join(dir1, 'staged.bin'), 'bytes');
    attachTempDir(s1, dir1);

    clock += 10;
    const s2 = store.create({ userId: 'u1', displayName: 'Olive' });
    clock += 10;
    const s3 = store.create({ userId: 'u1', displayName: 'Olive' });
    const otherUser = store.create({ userId: 'u2', displayName: 'Max' });

    clock += 10;
    const s4 = store.create({ userId: 'u1', displayName: 'Olive' });

    expect(store.getByToken(s1.token), 'oldest session token evicted on 4th create').toBeNull();
    expect(store.getByCookie(s1.cookieSecret), 'oldest session cookie evicted on 4th create').toBeNull();
    expect(store.getByToken(s2.token), '2nd session kept').toBe(s2);
    expect(store.getByToken(s3.token), '3rd session kept').toBe(s3);
    expect(store.getByToken(s4.token), '4th session active').toBe(s4);
    expect(store.getByToken(otherUser.token), 'other user session untouched').toBe(otherUser);

    await vi.waitFor(async () => {
      expect(await exists(dir1), 'evicted session tempDir removed from disk').toBe(false);
      expect(cleaned, 'onCleanup called with evicted session').toContain(s1);
    });
  });

  it('throws Denied when total active sessions would exceed maxTotal', () => {
    const store = createSessionStore({ maxPerUser: 3, maxTotal: 2, now: () => 1_000 });
    store.create({ userId: 'u1', displayName: 'One' });
    store.create({ userId: 'u2', displayName: 'Two' });

    expect(() => store.create({ userId: 'u3', displayName: 'Three' }), 'creating 3rd session past maxTotal=2').toThrow(Denied);
  });

  it('close marks the session closed, invalidates lookups, removes activeRun.tempDir, and calls onCleanup', async () => {
    const cleaned: BatchSession[] = [];
    const store = createSessionStore({
      now: () => 1_000,
      onCleanup: (s: BatchSession) => {
        cleaned.push(s);
      },
    });
    const session = store.create({ userId: 'u1', displayName: 'Olive' });
    const tempDir = await mkdtemp(join(baseDir, TEMP_DIR_PREFIX));
    await writeFile(join(tempDir, 'part.jpg'), 'data');
    attachTempDir(session, tempDir);

    await store.close(session);

    expect(session.closed, 'session marked closed').toBe(true);
    expect(store.getByToken(session.token), 'token lookup after close').toBeNull();
    expect(store.getByCookie(session.cookieSecret), 'cookie lookup after close').toBeNull();
    expect(await exists(tempDir), 'activeRun.tempDir deleted on close').toBe(false);
    expect(cleaned, 'onCleanup called on close').toEqual([session]);
  });

  it('close revokes token and cookie lookups immediately but waits for active session.serial work before deleting tempDir and calling onCleanup', async () => {
    const cleaned: BatchSession[] = [];
    const store = createSessionStore({
      now: () => 1_000,
      onCleanup: (s: BatchSession) => {
        cleaned.push(s);
      },
    });
    const session = store.create({ userId: 'u1', displayName: 'Olive' });
    const tempDir = await mkdtemp(join(baseDir, TEMP_DIR_PREFIX));
    await writeFile(join(tempDir, 'in-flight.jpg'), 'data');
    attachTempDir(session, tempDir);

    let enteredSerial!: () => void;
    const inSerial = new Promise<void>((resolve) => {
      enteredSerial = resolve;
    });
    let releaseSerial!: () => void;
    const serialGate = new Promise<void>((resolve) => {
      releaseSerial = resolve;
    });

    const serialTask = session.serial(async () => {
      enteredSerial();
      await serialGate;
    });
    await inSerial;

    let closeSettled = false;
    const closePromise = store.close(session).then(() => {
      closeSettled = true;
    });

    // Synchronous revocation immediately on store.close(session).
    expect(session.closed, 'session.closed flipped synchronously on close').toBe(true);
    expect(store.getByToken(session.token), 'getByToken immediately returns null while serial task is running').toBeNull();
    expect(store.getByCookie(session.cookieSecret), 'getByCookie immediately returns null while serial task is running').toBeNull();

    // Wait briefly to verify cleanup does NOT run prematurely while session.serial is occupied.
    await new Promise((r) => setTimeout(r, 25));
    expect(closeSettled, 'store.close(session) stays pending while session.serial task is still running').toBe(false);
    expect(await exists(tempDir), 'activeRun.tempDir still exists while session.serial task is still running').toBe(true);
    expect(cleaned, 'onCleanup has NOT fired while session.serial task is still running').toEqual([]);

    // Finish the in-flight serial task; close must now delete tempDir and invoke onCleanup once.
    releaseSerial();
    await serialTask;
    await closePromise;

    expect(closeSettled, 'store.close(session) resolves once session.serial task finishes').toBe(true);
    expect(await exists(tempDir), 'activeRun.tempDir is deleted after session.serial task finishes').toBe(false);
    expect(cleaned, 'onCleanup is called exactly once after session.serial task finishes').toEqual([session]);
  });

  it('sweep removes expired sessions and their tempDirs while leaving active sessions untouched', async () => {
    let clock = 5_000;
    const cleaned: BatchSession[] = [];
    const store = createSessionStore({
      idleMs: 1_000,
      maxMs: 5_000,
      now: () => clock,
      onCleanup: (s: BatchSession) => {
        cleaned.push(s);
      },
    });

    const stale = store.create({ userId: 'u1', displayName: 'Stale' });
    const staleDir = await mkdtemp(join(baseDir, TEMP_DIR_PREFIX));
    attachTempDir(stale, staleDir);

    clock = 5_600;
    const fresh = store.create({ userId: 'u2', displayName: 'Fresh' });
    const freshDir = await mkdtemp(join(baseDir, TEMP_DIR_PREFIX));
    attachTempDir(fresh, freshDir);

    clock = 6_200; // stale expired at 6_000; fresh expires at 6_600
    await store.sweep();

    expect(store.getByToken(stale.token), 'stale session removed by sweep').toBeNull();
    expect(await exists(staleDir), 'stale tempDir removed by sweep').toBe(false);
    expect(cleaned, 'onCleanup called for stale session').toEqual([stale]);

    expect(store.getByToken(fresh.token), 'fresh session survives sweep').toBe(fresh);
    expect(await exists(freshDir), 'fresh tempDir survives sweep').toBe(true);
  });

  it('cleanupStaleTempDirs removes only TEMP_DIR_PREFIX directories and preserves unrelated files and directories', async () => {
    const stale1 = join(baseDir, `${TEMP_DIR_PREFIX}abc123`);
    const stale2 = join(baseDir, `${TEMP_DIR_PREFIX}def456`);
    const unrelatedDir = join(baseDir, 'other-work-dir');
    const unrelatedFile = join(baseDir, 'keep-me.txt');

    await mkdir(stale1);
    await writeFile(join(stale1, 'nested.jpg'), 'nested');
    await mkdir(stale2);
    await mkdir(unrelatedDir);
    await writeFile(join(unrelatedDir, 'inside.txt'), 'keep');
    await writeFile(unrelatedFile, 'keep');

    await cleanupStaleTempDirs(baseDir);

    expect(await exists(stale1), 'first stale batch temp dir removed').toBe(false);
    expect(await exists(stale2), 'second stale batch temp dir removed').toBe(false);
    expect(await exists(unrelatedDir), 'unrelated directory preserved').toBe(true);
    expect(await exists(join(unrelatedDir, 'inside.txt')), 'file inside unrelated directory preserved').toBe(true);
    expect(await exists(unrelatedFile), 'unrelated file preserved').toBe(true);
  });

  it('stats() counts open sessions, sessions with an activeRun, and the sum of activeRun.stagedBytes', async () => {
    const store = createSessionStore({ now: () => 1_000 });
    expect(store.stats(), 'an empty store reports 0 sessions, 0 active runs and 0 staged bytes').toEqual({
      sessions: 0,
      activeRuns: 0,
      stagedBytes: 0,
    });

    const idle = store.create({ userId: 'u1', displayName: 'Olive' });
    const uploading = store.create({ userId: 'u2', displayName: 'Max' });
    const starting = store.create({ userId: 'u3', displayName: 'Ada' });
    const finished = store.create({ userId: 'u4', displayName: 'Lin' });
    uploading.activeRun = { tempDir: join(baseDir, 'a'), runId: 'run-a', staged: [{}, {}], stagedBytes: 3 * 1024 * 1024 };
    // A run whose staging has not set stagedBytes yet counts as active with 0 bytes.
    attachTempDir(starting, join(baseDir, 'b'));
    finished.activeRun = { tempDir: join(baseDir, 'c'), runId: 'run-c', staged: [{}], stagedBytes: 1024 };

    expect(store.stats(), '4 sessions, 3 with an activeRun (3 MiB, unset and 1 KiB staged)').toEqual({
      sessions: 4,
      activeRuns: 3,
      stagedBytes: 3 * 1024 * 1024 + 1024,
    });
    expect(idle.activeRun, 'the idle session has no activeRun').toBeNull();

    await store.close(finished);
    expect(store.stats(), 'closing the session with 1 KiB staged leaves 3 sessions, 2 active runs and 3 MiB staged').toEqual({
      sessions: 3,
      activeRuns: 2,
      stagedBytes: 3 * 1024 * 1024,
    });
  });
});
