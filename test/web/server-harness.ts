import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { placeKey, type Place } from '../../src/bot/views/storage.js';
import { defaultName } from '../../src/core/names.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { serial } from '../../src/core/serial.js';
import type { Storage } from '../../src/core/storage.js';
import type { PreparedImage } from '../../src/media/prepare.js';
import type { BatchDeps } from '../../src/web/batch.js';
import { createBatchWebServer, SESSION_COOKIE } from '../../src/web/server.js';
import { createSessionStore, type SessionStoreOptions } from '../../src/web/sessions.js';

export type Destination = { storage: Storage; place: Place; sizeLimit: number };
type ReadyEntry = { id: string; source: { name: string; url: string }; prepared: PreparedImage; name?: string };
export type StoredCall = {
  userId: string;
  destination: Destination;
  accesses: GalleryAccess[];
  ready: ReadyEntry[];
  caption: string;
};

export const DM_DEST: Destination = {
  storage: { kind: 'dm' },
  place: { kind: 'dm' },
  sizeLimit: 20 * 1024 * 1024,
};

export const GALLERY_ACCESS: GalleryAccess = {
  gallery: { id: 'G1', name: 'Kyoto', kind: 'shared', ownerId: 'u1' },
  role: 'owner',
};

/** The per-session base path that the app page and its API live under. */
export function batchPath(sessionId: string): string {
  return `/batch/s/${sessionId}`;
}

export type ServerOptions = {
  publicUrl?: string;
  now?: () => number;
  dest?: Destination;
  depsOverrides?: Partial<BatchDeps>;
  /** Extra createBatchWebServer options (e.g. memoryAvailable, minFreeBytes). */
  serverOptions?: Record<string, unknown>;
  storeOptions?: SessionStoreOptions;
};

/**
 * The same real-HTTP harness server.test.ts builds inline: a session store, fake deps recording storeBatch calls, and
 * createBatchWebServer listening on an ephemeral port. Call `cleanup()` in afterEach.
 */
export function createServerHarness() {
  let tempBaseDir = '';
  let closeServers: Array<() => Promise<void>> = [];

  async function setup() {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'batch-server-harness-'));
    closeServers = [];
  }

  async function cleanup() {
    for (const close of closeServers) await close();
    closeServers = [];
    if (tempBaseDir) await rm(tempBaseDir, { recursive: true, force: true });
  }

  async function startServer({
    publicUrl = 'http://batch.test',
    now = () => Date.now(),
    dest = DM_DEST,
    depsOverrides = {},
    serverOptions = {},
    storeOptions = {},
  }: ServerOptions = {}) {
    let currentDest = dest;
    const storedCalls: StoredCall[] = [];
    let msgSeq = 0;
    const sessions = createSessionStore({ now, ...storeOptions });

    const deps: BatchDeps = {
      getDestination: vi.fn(async () => currentDest),
      getTargets: vi.fn(async () => [
        { id: 'G1', name: 'Kyoto' },
        { id: 'G2', name: 'Osaka' },
      ]),
      requireTargets: vi.fn(async (_userId: string, galleryIds: string[]) => (galleryIds.includes('G1') ? [GALLERY_ACCESS] : [])),
      storeBatch: vi.fn(async (input: StoredCall) => {
        storedCalls.push(input);
        msgSeq += 1;
        return {
          messageId: `msg-${msgSeq}`,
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
      refreshAvatar: vi.fn(async () => {}),
      queue: serial(),
      tempBaseDir,
      ...depsOverrides,
    };

    const { server, close } = createBatchWebServer({ publicUrl, sessions, deps, ...serverOptions } as Parameters<
      typeof createBatchWebServer
    >[0]);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    closeServers.push(close);

    return {
      server,
      baseUrl: `http://127.0.0.1:${port}`,
      origin: new URL(publicUrl).origin,
      sessions,
      deps,
      storedCalls,
      setDestination(next: Destination) {
        currentDest = next;
      },
    };
  }

  /** Starts a server with one session and returns helpers for authorized JSON and file POSTs. */
  async function authorizedClient(options: ServerOptions = {}) {
    const srv = await startServer(options);
    const session = srv.sessions.create({ userId: 'u1', displayName: 'Olive' });
    const authHeaders = {
      Cookie: `${SESSION_COOKIE}=${session.cookieSecret}`,
      Origin: srv.origin,
      'X-CSRF-Token': session.csrfToken,
    };
    const api = `${srv.baseUrl}${batchPath(session.id)}`;
    /** POSTs JSON to this session's API; `path` is relative to /batch/s/:id (e.g. '/start'). */
    const postJson = (path: string, body: unknown, headers: Record<string, string> = authHeaders) =>
      fetch(`${api}${path}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const postFile = (
      runId: string,
      filename: string,
      bytes: Buffer,
      extraHeaders: Record<string, string> = {},
      headers: Record<string, string> = authHeaders,
    ) =>
      fetch(`${api}/file`, {
        method: 'POST',
        headers: { ...headers, 'X-Run-Id': runId, 'X-Filename': filename, 'Content-Type': 'image/jpeg', ...extraHeaders },
        body: new Uint8Array(bytes),
      });
    /** Starts a run on the DM destination and returns its runId. */
    const startRun = async (galleryIds: string[] = []) => {
      const res = await postJson('/start', { galleryIds, caption: '', storagePlaceKey: placeKey((options.dest ?? DM_DEST).place) });
      if (res.status !== 200) throw new Error(`POST /start failed with ${res.status}: ${await res.text()}`);
      return ((await res.json()) as { runId: string }).runId;
    };
    const getState = () => fetch(`${api}/state`, { headers: { Cookie: authHeaders.Cookie } });
    return { ...srv, session, api, authHeaders, postJson, postFile, startRun, getState };
  }

  return { setup, cleanup, startServer, authorizedClient, tempDir: () => tempBaseDir };
}
