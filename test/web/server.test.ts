import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_UPLOAD_BYTES, describePlace, placeKey, shortPlace, type Place } from '../../src/bot/views/storage.js';
import { defaultName } from '../../src/core/names.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { serial } from '../../src/core/serial.js';
import type { Storage } from '../../src/core/storage.js';
import type { PreparedImage } from '../../src/media/prepare.js';
import type { BatchDeps } from '../../src/web/batch.js';
import { createBatchWebServer, SESSION_COOKIE } from '../../src/web/server.js';
import { createSessionStore } from '../../src/web/sessions.js';

type Destination = { storage: Storage; place: Place; sizeLimit: number };
type ReadyEntry = { id: string; source: { name: string; url: string }; prepared: PreparedImage; name?: string };
type StoredCall = {
  userId: string;
  destination: Destination;
  accesses: GalleryAccess[];
  ready: ReadyEntry[];
  caption: string;
};

const DM_DEST: Destination = {
  storage: { kind: 'dm' },
  place: { kind: 'dm' },
  sizeLimit: 20 * 1024 * 1024,
};

const GALLERY_ACCESS: GalleryAccess = {
  gallery: { id: 'G1', name: 'Kyoto', kind: 'shared', ownerId: 'u1' },
  role: 'owner',
};

let jpegBytes: Buffer;
let pngBytes: Buffer;

beforeAll(async () => {
  jpegBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 220, g: 50, b: 50 } } })
    .jpeg({ quality: 90 })
    .toBuffer();
  pngBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 40, g: 120, b: 220 } } })
    .png()
    .toBuffer();
});

function setCookieHeaders(res: Response): string[] {
  return typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter((v): v is string => Boolean(v));
}

function extractCookiePair(res: Response, name: string): string {
  const header = setCookieHeaders(res).find((h) => h.startsWith(`${name}=`));
  if (!header) throw new Error(`Missing Set-Cookie header for ${name}`);
  return header.split(';', 1)[0]!;
}

function assertSecurityHeaders(res: Response, context: string) {
  expect(res.headers.get('cache-control'), `${context}: Cache-Control`).toBe('no-store');
  expect(res.headers.get('referrer-policy'), `${context}: Referrer-Policy`).toBe('no-referrer');
  expect(res.headers.get('x-content-type-options'), `${context}: X-Content-Type-Options`).toBe('nosniff');
  expect(res.headers.get('x-frame-options'), `${context}: X-Frame-Options`).toBe('DENY');
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp, `${context}: CSP has default-src 'self'`).toContain("default-src 'self'");
  expect(csp, `${context}: CSP forbids 'unsafe-inline'`).not.toContain("'unsafe-inline'");
}

describe('batch web server', () => {
  let tempBaseDir = '';
  let closeServers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    tempBaseDir = await mkdtemp(join(tmpdir(), 'batch-server-test-'));
    closeServers = [];
  });

  afterEach(async () => {
    for (const close of closeServers) await close();
    await rm(tempBaseDir, { recursive: true, force: true });
  });

  async function startServer({
    publicUrl = 'http://batch.test',
    now = () => Date.now(),
    dest = DM_DEST,
  }: {
    publicUrl?: string;
    now?: () => number;
    dest?: Destination;
  } = {}) {
    let currentDest = dest;
    const storedCalls: StoredCall[] = [];
    let msgSeq = 0;
    const sessions = createSessionStore({ now });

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
        };
      }),
      refreshAvatar: vi.fn(async () => {}),
      queue: serial(),
      tempBaseDir,
    };

    const { server, close } = createBatchWebServer({ publicUrl, sessions, deps });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    closeServers.push(close);

    return {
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

  it('exports SESSION_COOKIE as batch_session and serves /health with strict security headers', async () => {
    expect(SESSION_COOKIE, 'cookie name constant').toBe('batch_session');
    const { baseUrl } = await startServer();

    const res = await fetch(`${baseUrl}/health`);
    expect(res.status, 'GET /health status').toBe(200);
    expect((await res.text()).trim(), 'GET /health body').toBe('ok');
    assertSecurityHeaders(res, 'GET /health');
  });

  it('exchanges /u/:token for a scoped HttpOnly SameSite=Strict cookie (Secure only on https) and rejects unknown or expired tokens with 410', async () => {
    let clock = 10_000;
    const httpSrv = await startServer({ publicUrl: 'http://batch.test', now: () => clock });
    const httpSession = httpSrv.sessions.create({ userId: 'u1', displayName: 'Olive' });

    const okHttp = await fetch(`${httpSrv.baseUrl}/u/${httpSession.token}`, { redirect: 'manual' });
    expect(okHttp.status, 'HTTP /u/:token redirects with 303').toBe(303);
    expect(okHttp.headers.get('location'), 'HTTP /u/:token Location header').toBe('/batch');
    const httpCookie = setCookieHeaders(okHttp).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(httpCookie, 'HTTP Set-Cookie carries cookieSecret').toContain(`${SESSION_COOKIE}=${httpSession.cookieSecret}`);
    expect(httpCookie, 'HTTP Set-Cookie sets HttpOnly').toMatch(/;\s*HttpOnly\b/i);
    expect(httpCookie, 'HTTP Set-Cookie sets SameSite=Strict').toMatch(/;\s*SameSite=Strict\b/i);
    expect(httpCookie, 'HTTP Set-Cookie scopes Path=/batch').toMatch(/;\s*Path=\/batch\b/i);
    expect(httpCookie, 'HTTP Set-Cookie omits Secure when publicUrl is http').not.toMatch(/;\s*Secure\b/i);

    const unknown = await fetch(`${httpSrv.baseUrl}/u/${'a'.repeat(43)}`, { redirect: 'manual' });
    expect(unknown.status, 'unknown token returns 410').toBe(410);

    clock += 31 * 60_000;
    const expired = await fetch(`${httpSrv.baseUrl}/u/${httpSession.token}`, { redirect: 'manual' });
    expect(expired.status, 'expired token returns 410').toBe(410);

    const httpsSrv = await startServer({ publicUrl: 'https://gallery.example.com' });
    const httpsSession = httpsSrv.sessions.create({ userId: 'u2', displayName: 'Max' });
    const okHttps = await fetch(`${httpsSrv.baseUrl}/u/${httpsSession.token}`, { redirect: 'manual' });
    expect(okHttps.status, 'HTTPS /u/:token redirects with 303').toBe(303);
    const httpsCookie = setCookieHeaders(okHttps).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(httpsCookie, 'HTTPS Set-Cookie includes Secure when publicUrl is https').toMatch(/;\s*Secure\b/i);
    expect(httpsCookie, 'HTTPS Set-Cookie sets HttpOnly').toMatch(/;\s*HttpOnly\b/i);
    expect(httpsCookie, 'HTTPS Set-Cookie sets SameSite=Strict').toMatch(/;\s*SameSite=Strict\b/i);
    expect(httpsCookie, 'HTTPS Set-Cookie scopes Path=/batch').toMatch(/;\s*Path=\/batch\b/i);
  });

  it('guards /batch with session cookie, serves HTML referencing app.css and app.js, and serves those assets', async () => {
    const { baseUrl, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });

    expect((await fetch(`${baseUrl}/batch`)).status, 'GET /batch without cookie returns 401').toBe(401);
    expect(
      (await fetch(`${baseUrl}/batch`, { headers: { Cookie: `${SESSION_COOKIE}=bogus` } })).status,
      'GET /batch with invalid cookie returns 401',
    ).toBe(401);

    const page = await fetch(`${baseUrl}/batch`, { headers: { Cookie: `${SESSION_COOKIE}=${session.cookieSecret}` } });
    expect(page.status, 'GET /batch with valid cookie returns 200').toBe(200);
    expect(page.headers.get('content-type') ?? '', 'GET /batch content-type is HTML').toContain('text/html');
    assertSecurityHeaders(page, 'GET /batch');
    const html = await page.text();
    expect(html, 'HTML references /batch/app.css').toContain('/batch/app.css');
    expect(html, 'HTML references /batch/app.js').toContain('/batch/app.js');

    const css = await fetch(`${baseUrl}/batch/app.css`);
    expect(css.status, 'GET /batch/app.css returns 200').toBe(200);
    expect(css.headers.get('content-type') ?? '', 'app.css content-type is CSS').toContain('text/css');
    expect((await css.text()).length, 'app.css body is non-empty').toBeGreaterThan(0);

    const js = await fetch(`${baseUrl}/batch/app.js`);
    expect(js.status, 'GET /batch/app.js returns 200').toBe(200);
    expect(js.headers.get('content-type') ?? '', 'app.js content-type is JavaScript').toMatch(/javascript/i);
    expect((await js.text()).length, 'app.js body is non-empty').toBeGreaterThan(0);
  });

  it('guards /batch/state and returns full session, storage, galleries, limits, and totals state', async () => {
    const { baseUrl, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive', preselect: 'G1' });

    expect((await fetch(`${baseUrl}/batch/state`)).status, 'GET /batch/state without cookie returns 401').toBe(401);

    const res = await fetch(`${baseUrl}/batch/state`, {
      headers: { Cookie: `${SESSION_COOKIE}=${session.cookieSecret}` },
    });
    expect(res.status, 'GET /batch/state with valid cookie returns 200').toBe(200);
    assertSecurityHeaders(res, 'GET /batch/state');

    const state = (await res.json()) as Record<string, unknown>;
    expect(state, 'GET /batch/state JSON payload').toMatchObject({
      csrfToken: session.csrfToken,
      user: { displayName: 'Olive' },
      storage: {
        placeKey: placeKey(DM_DEST.place),
        description: describePlace(DM_DEST.place),
        shortPlace: shortPlace(DM_DEST.place),
        sizeLimit: DM_DEST.sizeLimit,
      },
      galleries: [
        { id: 'G1', name: 'Kyoto' },
        { id: 'G2', name: 'Osaka' },
      ],
      preselect: 'G1',
      maxFilesPerMessage: 10,
      maxUploadBytes: MAX_UPLOAD_BYTES,
      expiresAt: session.expiresAt,
      totals: { uploaded: 0, rejected: 0, batches: 0 },
    });
  });

  it('enforces session cookie (401), X-CSRF-Token (403), and Origin (403) on every mutating /batch endpoint', async () => {
    const { baseUrl, origin, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const cookie = `${SESSION_COOKIE}=${session.cookieSecret}`;

    const endpoints = ['/batch/start', '/batch/file', '/batch/flush', '/batch/close'] as const;
    for (const path of endpoints) {
      const noCookie = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Origin: origin, 'X-CSRF-Token': session.csrfToken },
      });
      expect(noCookie.status, `POST ${path} without cookie returns 401`).toBe(401);

      const badCookie = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Cookie: `${SESSION_COOKIE}=wrong`, Origin: origin, 'X-CSRF-Token': session.csrfToken },
      });
      expect(badCookie.status, `POST ${path} with invalid cookie returns 401`).toBe(401);

      const missingCsrf = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin },
      });
      expect(missingCsrf.status, `POST ${path} without X-CSRF-Token returns 403`).toBe(403);

      const wrongCsrf = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'X-CSRF-Token': 'a'.repeat(43) },
      });
      expect(wrongCsrf.status, `POST ${path} with wrong X-CSRF-Token returns 403`).toBe(403);

      const badOrigin = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: 'https://evil.example', 'X-CSRF-Token': session.csrfToken },
      });
      expect(badOrigin.status, `POST ${path} with mismatched Origin returns 403`).toBe(403);

      const missingOrigin = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'X-CSRF-Token': session.csrfToken },
      });
      expect(missingOrigin.status, `POST ${path} without Origin returns 403`).toBe(403);
    }
  });

  it('completes an end-to-end HTTP upload flow from /u/:token through start, file uploads, flush, and close', async () => {
    const { baseUrl, origin, sessions, storedCalls } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive', preselect: 'G1' });

    // 1. Exchange link token for session cookie.
    const exchange = await fetch(`${baseUrl}/u/${session.token}`, { redirect: 'manual' });
    expect(exchange.status, 'token exchange redirects').toBe(303);
    const cookie = extractCookiePair(exchange, SESSION_COOKIE);

    // 2. Fetch state to obtain CSRF token and current storagePlaceKey.
    const stateRes = await fetch(`${baseUrl}/batch/state`, { headers: { Cookie: cookie } });
    expect(stateRes.status, 'state fetch succeeds').toBe(200);
    const state = (await stateRes.json()) as { csrfToken: string; storage: { placeKey: string } };

    const authHeaders = {
      Cookie: cookie,
      Origin: origin,
      'X-CSRF-Token': state.csrfToken,
    };

    // 3. Start batch run.
    const startRes = await fetch(`${baseUrl}/batch/start`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ galleryIds: ['G1'], caption: 'Kyoto trip', storagePlaceKey: state.storage.placeKey }),
    });
    expect(startRes.status, 'POST /batch/start succeeds').toBe(200);
    const { runId } = (await startRes.json()) as { runId: string };
    expect(runId, 'start returns runId').toBeTruthy();

    // 4. Upload two files with URI-encoded non-ASCII/space filename and optional custom name.
    const file1Res = await fetch(`${baseUrl}/batch/file`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'X-Run-Id': runId,
        'X-Filename': encodeURIComponent('京都 photo 1.jpg'),
        'X-Custom-Name': encodeURIComponent('Golden Pavilion ☀️'),
        'Content-Type': 'image/jpeg',
      },
      body: new Uint8Array(jpegBytes),
    });
    expect(file1Res.status, 'POST /batch/file #1 succeeds').toBe(200);
    expect(await file1Res.json(), 'file #1 staged response').toMatchObject({ status: 'staged', mime: 'image/jpeg' });

    const file2Res = await fetch(`${baseUrl}/batch/file`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'X-Run-Id': runId,
        'X-Filename': encodeURIComponent('temple 2.png'),
        'Content-Type': 'image/png',
      },
      body: new Uint8Array(pngBytes),
    });
    expect(file2Res.status, 'POST /batch/file #2 succeeds').toBe(200);
    expect(await file2Res.json(), 'file #2 staged response').toMatchObject({ status: 'staged', mime: 'image/png' });

    // 5. Flush batch run.
    const flushRes = await fetch(`${baseUrl}/batch/flush`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId }),
    });
    expect(flushRes.status, 'POST /batch/flush succeeds').toBe(200);
    const flushBody = (await flushRes.json()) as { totals?: { uploaded: number; rejected: number; batches: number } };
    expect(flushBody.totals, 'flush response reports updated totals').toEqual({ uploaded: 2, rejected: 0, batches: 1 });
    const flushSummaryJson = JSON.stringify(flushBody);
    expect(flushSummaryJson, 'flush batch summary includes stored custom-named image').toContain('Golden Pavilion ☀️');
    expect(flushSummaryJson, 'flush batch summary includes stored default-named image').toContain('temple 2');

    expect(storedCalls, 'storeBatch called once on flush').toHaveLength(1);
    const call = storedCalls[0]!;
    expect(call.caption, 'stored batch carries caption').toBe('Kyoto trip');
    expect(call.accesses.map((a) => a.gallery.id), 'stored batch targets G1').toEqual(['G1']);
    expect(call.ready.map((r) => r.source.name), 'URI-encoded filenames decoded intact').toEqual(['京都 photo 1.jpg', 'temple 2.png']);
    expect(call.ready.map((r) => r.name), 'URI-encoded custom name decoded and omitted custom name left undefined').toEqual([
      'Golden Pavilion ☀️',
      undefined,
    ]);

    // 6. Close session: clears cookie and invalidates both link token and session cookie.
    const closeRes = await fetch(`${baseUrl}/batch/close`, { method: 'POST', headers: authHeaders });
    expect(closeRes.status, 'POST /batch/close succeeds').toBe(200);
    const clearCookie = setCookieHeaders(closeRes).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(clearCookie, 'POST /batch/close clears cookie with Max-Age=0').toMatch(/;\s*Max-Age=0\b/i);

    const afterToken = await fetch(`${baseUrl}/u/${session.token}`, { redirect: 'manual' });
    expect(afterToken.status, 'GET /u/:token after close returns 410').toBe(410);

    const afterState = await fetch(`${baseUrl}/batch/state`, { headers: { Cookie: cookie } });
    expect(afterState.status, 'GET /batch/state after close returns 401').toBe(401);
  });

  it('returns 409 STORAGE_CHANGED with fresh storage details when POST /batch/start sends a stale storagePlaceKey', async () => {
    const { baseUrl, origin, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });

    const res = await fetch(`${baseUrl}/batch/start`, {
      method: 'POST',
      headers: {
        Cookie: `${SESSION_COOKIE}=${session.cookieSecret}`,
        Origin: origin,
        'X-CSRF-Token': session.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        galleryIds: [],
        caption: '',
        storagePlaceKey: '999888777666555444',
      }),
    });

    expect(res.status, 'stale storagePlaceKey returns 409 Conflict').toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body, '409 response includes STORAGE_CHANGED code and fresh storage').toMatchObject({
      code: 'STORAGE_CHANGED',
      storage: {
        placeKey: placeKey(DM_DEST.place),
        description: describePlace(DM_DEST.place),
        shortPlace: shortPlace(DM_DEST.place),
        sizeLimit: DM_DEST.sizeLimit,
      },
    });
  });
});
