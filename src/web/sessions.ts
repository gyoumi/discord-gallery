import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deny } from '../core/errors.js';
import { serial } from '../core/serial.js';
import { logEvent } from '../ops/log.js';
import type { FileOutcome, FinalFlushResult } from './batch.js';

export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_MAX_MS = 2 * 60 * 60_000;
export const MAX_SESSIONS_PER_USER = 3;
export const MAX_TOTAL_SESSIONS = 100;
export const TEMP_DIR_PREFIX = 'discord-gallery-batch-';

const TOKEN_BYTES = 32;
const TOKEN_LENGTH = 43; // 32 bytes in base64url without padding

export type BatchTotals = {
  uploaded: number;
  rejected: number;
  batches: number;
  /** Files (or split parts) a flush filed under an earlier upload instead of storing again. */
  repeats: number;
};

export type ActiveBatchRun = {
  tempDir: string;
  runId?: string;
  storagePlaceKey?: string;
  staged?: readonly unknown[];
  stagedBytes?: number;
  savedCount?: number;
};

export type BatchSession = {
  id: string;
  token: string;
  cookieSecret: string;
  csrfToken: string;
  userId: string;
  displayName: string;
  preselect: string | null;
  createdAt: number;
  expiresAt: number;
  hardExpiresAt: number;
  closed: boolean;
  activeRun: ActiveBatchRun | null;
  /** Recent successful final flushes by runId (oldest first, at most 5), so a retried POST /batch/flush returns the saved result. */
  finalFlushes: Map<string, FinalFlushResult>;
  /**
   * Outcomes of the most recent keyed POST /file requests across runs (oldest first, at most 20), keyed by fileKey,
   * so a retry for the same run replays its result even after a newer run took the link over.
   */
  fileOutcomes: Map<string, { runId: string; outcome: FileOutcome }>;
  /** Aborted when the session is revoked (closed, replaced or expired), so an in-flight body receive stops at once. */
  receiveAbort: AbortController;
  totals: BatchTotals;
  serial: ReturnType<typeof serial>;
};

export type SessionStoreOptions = {
  now?: () => number;
  idleMs?: number;
  maxMs?: number;
  maxPerUser?: number;
  maxTotal?: number;
  onCleanup?: (session: BatchSession) => void | Promise<void>;
};

/** Why a session ended, for the `batch.session.end` log. */
export type SessionEndReason = 'closed' | 'idle' | 'expired' | 'replaced' | 'shutdown';

export type BatchSessionStats = { sessions: number; activeRuns: number; stagedBytes: number };

export type BatchSessionStore = {
  create(input: { userId: string; displayName: string; preselect?: string | null }): BatchSession;
  getByToken(token: string): BatchSession | null;
  getByCookie(cookieSecret: string): BatchSession | null;
  verifyCsrf(session: BatchSession, token: string): boolean;
  touch(session: BatchSession): void;
  close(session: BatchSession): Promise<void>;
  sweep(): Promise<number>;
  closeAll(): Promise<void>;
  size(): number;
  stats(): BatchSessionStats;
};

const randomSecret = () => randomBytes(TOKEN_BYTES).toString('base64url');

function timingSafeEquals(a: string, b: string): boolean {
  if (a.length !== TOKEN_LENGTH || b.length !== TOKEN_LENGTH) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function createSessionStore(opts: SessionStoreOptions = {}): BatchSessionStore {
  const now = opts.now ?? Date.now;
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS;
  const maxMs = opts.maxMs ?? SESSION_MAX_MS;
  const maxPerUser = opts.maxPerUser ?? MAX_SESSIONS_PER_USER;
  const maxTotal = opts.maxTotal ?? MAX_TOTAL_SESSIONS;
  const onCleanup = opts.onCleanup;

  const byId = new Map<string, BatchSession>();
  const cleanupPromises = new WeakMap<BatchSession, Promise<void>>();
  const endReasons = new WeakMap<BatchSession, SessionEndReason>();

  const isExpired = (session: BatchSession, ts = now()) => ts >= session.expiresAt || ts >= session.hardExpiresAt;
  // The hard limit wins when both have passed.
  const expiryReason = (session: BatchSession, ts: number): SessionEndReason =>
    ts >= session.hardExpiresAt ? 'expired' : 'idle';

  function revoke(session: BatchSession, reason: SessionEndReason): void {
    const wasOpen = !session.closed;
    session.closed = true;
    byId.delete(session.id);
    session.receiveAbort.abort();
    if (wasOpen) endReasons.set(session, reason);
  }

  function scheduleCleanup(session: BatchSession): Promise<void> {
    const existing = cleanupPromises.get(session);
    if (existing) return existing;
    const promise = session.serial(async () => {
      // Logged here, after work already queued on the session (such as a send to Discord) has finished, so the totals
      // include it.
      const reason = endReasons.get(session);
      if (reason) {
        endReasons.delete(session);
        const { uploaded, rejected, batches } = session.totals;
        logEvent('batch.session.end', { session: session.id.slice(0, 8), user: session.userId, reason, uploaded, rejected, batches });
      }
      const tempDir = session.activeRun?.tempDir ?? null;
      session.activeRun = null;
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
      if (onCleanup) {
        await onCleanup(session);
      }
    });
    cleanupPromises.set(session, promise);
    return promise;
  }

  function findBy(kind: 'token' | 'cookieSecret', value: string): BatchSession | null {
    if (!value || value.length !== TOKEN_LENGTH) return null;
    const needle = Buffer.from(value, 'utf8');
    if (needle.length !== TOKEN_LENGTH) return null;
    let matched: BatchSession | null = null;
    for (const session of byId.values()) {
      const candidate = Buffer.from(session[kind], 'utf8');
      if (candidate.length === needle.length && timingSafeEqual(candidate, needle)) {
        matched = session;
      }
    }
    if (!matched || matched.closed || isExpired(matched)) return null;
    return matched;
  }

  return {
    create({ userId, displayName, preselect = null }) {
      const ts = now();
      for (const session of [...byId.values()]) {
        if (isExpired(session, ts)) {
          revoke(session, expiryReason(session, ts));
          void scheduleCleanup(session).catch(() => {});
        }
      }

      const userSessions = [...byId.values()]
        .filter((s) => s.userId === userId)
        .sort((a, b) => a.createdAt - b.createdAt);
      while (userSessions.length >= maxPerUser) {
        const oldest = userSessions.shift()!;
        revoke(oldest, 'replaced');
        void scheduleCleanup(oldest).catch(() => {});
      }

      if (byId.size >= maxTotal) {
        deny('Too many batch uploads are active right now. Try again in a moment.');
      }

      const session: BatchSession = {
        id: randomUUID(),
        token: randomSecret(),
        cookieSecret: randomSecret(),
        csrfToken: randomSecret(),
        userId,
        displayName,
        preselect,
        createdAt: ts,
        expiresAt: ts + Math.min(idleMs, maxMs),
        hardExpiresAt: ts + maxMs,
        closed: false,
        activeRun: null,
        finalFlushes: new Map(),
        fileOutcomes: new Map(),
        receiveAbort: new AbortController(),
        totals: { uploaded: 0, rejected: 0, batches: 0, repeats: 0 },
        serial: serial(),
      };
      byId.set(session.id, session);
      logEvent('batch.session.open', { session: session.id.slice(0, 8), user: userId });
      return session;
    },

    getByToken(token) {
      return findBy('token', token);
    },

    getByCookie(cookieSecret) {
      return findBy('cookieSecret', cookieSecret);
    },

    verifyCsrf(session, token) {
      if (!token) return false;
      return timingSafeEquals(session.csrfToken, token);
    },

    touch(session) {
      if (session.closed || isExpired(session)) return;
      session.expiresAt = Math.min(session.hardExpiresAt, now() + idleMs);
    },

    async close(session) {
      revoke(session, 'closed');
      await scheduleCleanup(session);
    },

    async sweep() {
      const ts = now();
      const expired = [...byId.values()].filter((s) => isExpired(s, ts));
      for (const session of expired) {
        revoke(session, expiryReason(session, ts));
      }
      await Promise.all(expired.map((session) => scheduleCleanup(session)));
      return expired.length;
    },

    async closeAll() {
      const active = [...byId.values()];
      for (const session of active) {
        revoke(session, 'shutdown');
      }
      await Promise.all(active.map((session) => scheduleCleanup(session)));
    },

    size() {
      return byId.size;
    },

    stats() {
      let activeRuns = 0;
      let stagedBytes = 0;
      for (const session of byId.values()) {
        if (!session.activeRun) continue;
        activeRuns += 1;
        stagedBytes += session.activeRun.stagedBytes ?? 0;
      }
      return { sessions: byId.size, activeRuns, stagedBytes };
    },
  };
}

export async function cleanupStaleTempDirs(baseDir = tmpdir()): Promise<number> {
  let entries;
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(TEMP_DIR_PREFIX)) continue;
    await rm(join(baseDir, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
