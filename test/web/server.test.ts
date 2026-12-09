import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_UPLOAD_BYTES, describePlace, placeKey, shortPlace, type Place } from '../../src/bot/views/storage.js';
import { Denied } from '../../src/core/errors.js';
import { defaultName } from '../../src/core/names.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { serial } from '../../src/core/serial.js';
import type { Storage } from '../../src/core/storage.js';
import type { PreparedImage } from '../../src/media/prepare.js';
import { WEB_FLUSH_BYTES, type BatchDeps } from '../../src/web/batch.js';
import { createBatchWebServer, SESSION_COOKIE } from '../../src/web/server.js';
import { createSessionStore, SESSION_MAX_MS } from '../../src/web/sessions.js';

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

/** The per-session base path that the app page and its API live under. */
function batchPath(sessionId: string): string {
  return `/batch/s/${sessionId}`;
}

/** Matches a Set-Cookie `Path=` attribute scoped to exactly this session's base path. */
function sessionCookiePath(sessionId: string): RegExp {
  return new RegExp(`;\\s*Path=/batch/s/${sessionId}\\s*(?:;|$)`, 'i');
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
    depsOverrides = {},
  }: {
    publicUrl?: string;
    now?: () => number;
    dest?: Destination;
    depsOverrides?: Partial<BatchDeps>;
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

    const { server, close } = createBatchWebServer({ publicUrl, sessions, deps });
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

  it('exports SESSION_COOKIE as batch_session and serves /health with strict security headers', async () => {
    expect(SESSION_COOKIE, 'cookie name constant').toBe('batch_session');
    const { baseUrl } = await startServer();

    const res = await fetch(`${baseUrl}/health`);
    expect(res.status, 'GET /health status').toBe(200);
    expect((await res.text()).trim(), 'GET /health body').toBe('ok');
    assertSecurityHeaders(res, 'GET /health');
  });

  it('sets server.requestTimeout to SESSION_MAX_MS (2 h) so a slow but progressing upload is not cut off at Node\'s 300 s default', async () => {
    const { server } = await startServer();
    expect(SESSION_MAX_MS, 'SESSION_MAX_MS is 2 hours').toBe(2 * 60 * 60_000);
    expect(server.requestTimeout, 'server.requestTimeout equals SESSION_MAX_MS, not Node\'s 300000 ms default').toBe(SESSION_MAX_MS);
  });

  it('exchanges /u/:token via a 200 same-origin landing page with a per-session-path HttpOnly SameSite=Strict cookie (Secure only on https) and a batch-path meta, serves /batch/landing.js, and rejects unknown or expired tokens with 410', async () => {
    let clock = 10_000;
    const httpSrv = await startServer({ publicUrl: 'http://batch.test', now: () => clock });
    const httpSession = httpSrv.sessions.create({ userId: 'u1', displayName: 'Olive' });

    const okHttp = await fetch(`${httpSrv.baseUrl}/u/${httpSession.token}`, { redirect: 'manual' });
    expect(okHttp.status, 'HTTP GET /u/:token returns 200 landing HTML (not 303 redirect)').toBe(200);
    expect(okHttp.headers.get('content-type') ?? '', 'HTTP GET /u/:token Content-Type is text/html').toContain('text/html');
    assertSecurityHeaders(okHttp, 'HTTP GET /u/:token');
    const httpCookie = setCookieHeaders(okHttp).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(httpCookie, 'HTTP Set-Cookie carries cookieSecret').toContain(`${SESSION_COOKIE}=${httpSession.cookieSecret}`);
    expect(httpCookie, 'HTTP Set-Cookie sets HttpOnly').toMatch(/;\s*HttpOnly\b/i);
    expect(httpCookie, 'HTTP Set-Cookie sets SameSite=Strict').toMatch(/;\s*SameSite=Strict\b/i);
    expect(httpCookie, `HTTP Set-Cookie scopes Path=${batchPath(httpSession.id)} (this session only, not all of /batch)`).toMatch(
      sessionCookiePath(httpSession.id),
    );
    expect(httpCookie, 'HTTP Set-Cookie sets Max-Age=7200').toMatch(/;\s*Max-Age=7200\b/i);
    expect(httpCookie, 'HTTP Set-Cookie omits Secure when publicUrl is http').not.toMatch(/;\s*Secure\b/i);
    const httpHtml = await okHttp.text();
    expect(httpHtml, 'HTTP /u/:token landing HTML references /batch/landing.js').toContain('/batch/landing.js');
    expect(httpHtml, `HTTP /u/:token landing HTML tells landing.js to go to ${batchPath(httpSession.id)} via <meta name="batch-path">`).toMatch(
      new RegExp(`<meta\\s+name=["']batch-path["']\\s+content=["']${batchPath(httpSession.id)}["']\\s*/?>`, 'i'),
    );
    expect(httpHtml, `HTTP /u/:token landing HTML contains fallback <a href="${batchPath(httpSession.id)}"> link`).toMatch(
      new RegExp(`<a\\b[^>]*href=["']${batchPath(httpSession.id)}["'][^>]*>`, 'i'),
    );

    const landingJs = await fetch(`${httpSrv.baseUrl}/batch/landing.js`);
    expect(landingJs.status, 'GET /batch/landing.js returns 200').toBe(200);
    expect(landingJs.headers.get('content-type') ?? '', 'GET /batch/landing.js Content-Type is application/javascript').toContain(
      'application/javascript',
    );
    assertSecurityHeaders(landingJs, 'GET /batch/landing.js');
    const landingBody = await landingJs.text();
    expect(landingBody, 'GET /batch/landing.js reads the batch-path meta').toContain('batch-path');
    expect(landingBody, 'GET /batch/landing.js navigates via location').toMatch(/location\.(?:replace|assign|href)\s*(?:\(|=)/);
    expect(landingBody, 'GET /batch/landing.js no longer hard-codes the unscoped /batch page').not.toMatch(
      /location\.(?:replace|assign|href)\s*(?:\(|=)\s*['"]\/batch['"]/,
    );

    const unknown = await fetch(`${httpSrv.baseUrl}/u/${'a'.repeat(43)}`, { redirect: 'manual' });
    expect(unknown.status, 'unknown token returns 410').toBe(410);

    clock += 31 * 60_000;
    const expired = await fetch(`${httpSrv.baseUrl}/u/${httpSession.token}`, { redirect: 'manual' });
    expect(expired.status, 'expired token returns 410').toBe(410);

    const httpsSrv = await startServer({ publicUrl: 'https://gallery.example.com' });
    const httpsSession = httpsSrv.sessions.create({ userId: 'u2', displayName: 'Max' });
    const okHttps = await fetch(`${httpsSrv.baseUrl}/u/${httpsSession.token}`, { redirect: 'manual' });
    expect(okHttps.status, 'HTTPS GET /u/:token returns 200 landing HTML (not 303 redirect)').toBe(200);
    expect(okHttps.headers.get('content-type') ?? '', 'HTTPS GET /u/:token Content-Type is text/html').toContain('text/html');
    assertSecurityHeaders(okHttps, 'HTTPS GET /u/:token');
    const httpsCookie = setCookieHeaders(okHttps).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(httpsCookie, 'HTTPS Set-Cookie includes Secure when publicUrl is https').toMatch(/;\s*Secure\b/i);
    expect(httpsCookie, 'HTTPS Set-Cookie sets HttpOnly').toMatch(/;\s*HttpOnly\b/i);
    expect(httpsCookie, 'HTTPS Set-Cookie sets SameSite=Strict').toMatch(/;\s*SameSite=Strict\b/i);
    expect(httpsCookie, `HTTPS Set-Cookie scopes Path=${batchPath(httpsSession.id)}`).toMatch(sessionCookiePath(httpsSession.id));
    expect(httpsCookie, 'HTTPS Set-Cookie sets Max-Age=7200').toMatch(/;\s*Max-Age=7200\b/i);
    const httpsHtml = await okHttps.text();
    expect(httpsHtml, 'HTTPS /u/:token landing HTML references /batch/landing.js').toContain('/batch/landing.js');
    expect(httpsHtml, `HTTPS /u/:token landing HTML carries <meta name="batch-path" content="${batchPath(httpsSession.id)}">`).toMatch(
      new RegExp(`<meta\\s+name=["']batch-path["']\\s+content=["']${batchPath(httpsSession.id)}["']\\s*/?>`, 'i'),
    );
    expect(httpsHtml, `HTTPS /u/:token landing HTML contains fallback <a href="${batchPath(httpsSession.id)}"> link`).toMatch(
      new RegExp(`<a\\b[^>]*href=["']${batchPath(httpsSession.id)}["'][^>]*>`, 'i'),
    );
  });

  it('guards /batch/s/:id with session cookie, serves HTML referencing app.css and app.js, and serves those assets without a cookie', async () => {
    const { baseUrl, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const pagePath = batchPath(session.id);

    expect((await fetch(`${baseUrl}${pagePath}`)).status, `GET ${pagePath} without cookie returns 401`).toBe(401);
    expect(
      (await fetch(`${baseUrl}${pagePath}`, { headers: { Cookie: `${SESSION_COOKIE}=bogus` } })).status,
      `GET ${pagePath} with invalid cookie returns 401`,
    ).toBe(401);

    const page = await fetch(`${baseUrl}${pagePath}`, { headers: { Cookie: `${SESSION_COOKIE}=${session.cookieSecret}` } });
    expect(page.status, `GET ${pagePath} with valid cookie returns 200`).toBe(200);
    expect(page.headers.get('content-type') ?? '', `GET ${pagePath} content-type is HTML`).toContain('text/html');
    assertSecurityHeaders(page, `GET ${pagePath}`);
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

  it('guards /batch/s/:id/state and returns full session, storage, galleries, limits, and totals state', async () => {
    const { baseUrl, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive', preselect: 'G1' });
    const statePath = `${batchPath(session.id)}/state`;

    expect((await fetch(`${baseUrl}${statePath}`)).status, `GET ${statePath} without cookie returns 401`).toBe(401);

    const res = await fetch(`${baseUrl}${statePath}`, {
      headers: { Cookie: `${SESSION_COOKIE}=${session.cookieSecret}` },
    });
    expect(res.status, `GET ${statePath} with valid cookie returns 200`).toBe(200);
    assertSecurityHeaders(res, `GET ${statePath}`);

    const state = (await res.json()) as Record<string, unknown>;
    expect(state, `GET ${statePath} JSON payload`).toMatchObject({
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
      expiresAt: session.expiresAt,
      totals: { uploaded: 0, rejected: 0, batches: 0, repeats: 0 },
    });
    expect(state.maxUploadBytes, 'state no longer reports the 250 MiB bot limit as the web flush threshold').not.toBe(MAX_UPLOAD_BYTES);
    expect([undefined, WEB_FLUSH_BYTES], 'state reports the 25 MiB web flush threshold, or omits it when deps leave it unset').toContain(
      state.maxUploadBytes,
    );
  });

  it('enforces session cookie (401), X-CSRF-Token (403), and Origin (403) on every mutating /batch/s/:id endpoint', async () => {
    const { baseUrl, origin, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const cookie = `${SESSION_COOKIE}=${session.cookieSecret}`;

    const endpoints = ['/start', '/file', '/flush', '/close'].map((p) => `${batchPath(session.id)}${p}`);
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

  it('returns 404 for the old unscoped /batch page and API routes, even with a valid cookie, CSRF token and Origin', async () => {
    const { baseUrl, origin, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const headers = { Cookie: `${SESSION_COOKIE}=${session.cookieSecret}`, Origin: origin, 'X-CSRF-Token': session.csrfToken };

    for (const [method, path] of [
      ['GET', '/batch'],
      ['GET', '/batch/state'],
      ['POST', '/batch/start'],
      ['POST', '/batch/file'],
      ['POST', '/batch/flush'],
      ['POST', '/batch/close'],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`, { method, headers });
      expect(res.status, `${method} ${path} (old unscoped route) returns 404`).toBe(404);
    }
    expect(sessions.getByCookie(session.cookieSecret), 'POST /batch/close (404) did not close the session').toBe(session);
  });

  it("returns 401 when the cookie belongs to a different session than the :id in /batch/s/:id, for the page and every API route", async () => {
    const { baseUrl, origin, sessions } = await startServer();
    const a = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const b = sessions.create({ userId: 'u1', displayName: 'Olive' });
    // A's cookie, CSRF token and a correct Origin, aimed at B's paths.
    const aHeaders = { Cookie: `${SESSION_COOKIE}=${a.cookieSecret}`, Origin: origin, 'X-CSRF-Token': a.csrfToken };
    const bBase = `${baseUrl}${batchPath(b.id)}`;

    const page = await fetch(bBase, { headers: aHeaders });
    expect(page.status, "GET /batch/s/<B> with A's cookie returns 401").toBe(401);
    expect(page.headers.get('content-type') ?? '', "GET /batch/s/<B> with A's cookie serves HTML").toContain('text/html');
    expect(await page.text(), "GET /batch/s/<B> with A's cookie serves the expired-session page").toContain('Session expired');

    const state = await fetch(`${bBase}/state`, { headers: aHeaders });
    expect({ status: state.status, body: await state.json() }, "GET /batch/s/<B>/state with A's cookie").toEqual({
      status: 401,
      body: { error: 'Session expired' },
    });

    for (const p of ['/start', '/file', '/flush', '/close']) {
      const res = await fetch(`${bBase}${p}`, {
        method: 'POST',
        headers: { ...aHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect({ status: res.status, body: await res.json() }, `POST /batch/s/<B>${p} with A's cookie`).toEqual({
        status: 401,
        body: { error: 'Session expired' },
      });
    }

    const unknownId = await fetch(`${baseUrl}${batchPath('00000000-0000-4000-8000-000000000000')}/state`, { headers: aHeaders });
    expect(unknownId.status, "GET /batch/s/<unknown id>/state with A's valid cookie returns 401").toBe(401);

    expect(sessions.getByCookie(a.cookieSecret), "session A is still open after the cross-session POST /close").toBe(a);
    expect(sessions.getByCookie(b.cookieSecret), "session B is still open after A's cookie hit its /close").toBe(b);
  });

  it('lets two sessions for the same user, each with its own per-path cookie from /u/:token, both load their own /batch/s/:id/state', async () => {
    const { baseUrl, sessions } = await startServer();
    const first = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const second = sessions.create({ userId: 'u1', displayName: 'Olive' });

    const firstCookie = extractCookiePair(await fetch(`${baseUrl}/u/${first.token}`, { redirect: 'manual' }), SESSION_COOKIE);
    const secondCookie = extractCookiePair(await fetch(`${baseUrl}/u/${second.token}`, { redirect: 'manual' }), SESSION_COOKIE);

    for (const [label, session, cookie] of [
      ['first', first, firstCookie],
      ['second', second, secondCookie],
    ] as const) {
      const res = await fetch(`${baseUrl}${batchPath(session.id)}/state`, { headers: { Cookie: cookie } });
      expect(res.status, `${label} session's GET /batch/s/<own id>/state with its own cookie returns 200`).toBe(200);
      expect(((await res.json()) as { csrfToken: string }).csrfToken, `${label} session's state carries its own CSRF token`).toBe(
        session.csrfToken,
      );
    }
  });

  it('completes an end-to-end HTTP upload flow from /u/:token through start, file uploads, flush, and close', async () => {
    const { baseUrl, origin, sessions, storedCalls } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive', preselect: 'G1' });

    // 1. Exchange link token for session cookie via same-origin landing page.
    const exchange = await fetch(`${baseUrl}/u/${session.token}`, { redirect: 'manual' });
    expect(exchange.status, 'token exchange returns 200 landing HTML').toBe(200);
    expect(exchange.headers.get('content-type') ?? '', 'token exchange Content-Type is text/html').toContain('text/html');
    const cookie = extractCookiePair(exchange, SESSION_COOKIE);
    const api = `${baseUrl}${batchPath(session.id)}`;

    // 2. Fetch state to obtain CSRF token and current storagePlaceKey.
    const stateRes = await fetch(`${api}/state`, { headers: { Cookie: cookie } });
    expect(stateRes.status, 'state fetch succeeds').toBe(200);
    const state = (await stateRes.json()) as { csrfToken: string; storage: { placeKey: string } };

    const authHeaders = {
      Cookie: cookie,
      Origin: origin,
      'X-CSRF-Token': state.csrfToken,
    };

    // 3. Start batch run.
    const startRes = await fetch(`${api}/start`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ galleryIds: ['G1'], caption: 'Kyoto trip', storagePlaceKey: state.storage.placeKey }),
    });
    expect(startRes.status, 'POST /batch/s/:id/start succeeds').toBe(200);
    const { runId } = (await startRes.json()) as { runId: string };
    expect(runId, 'start returns runId').toBeTruthy();

    // 4. Upload two files with URI-encoded non-ASCII/space filename and optional custom name.
    const file1Res = await fetch(`${api}/file`, {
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
    expect(file1Res.status, 'POST /batch/s/:id/file #1 succeeds').toBe(200);
    expect(await file1Res.json(), 'file #1 staged response').toMatchObject({ status: 'staged', mime: 'image/jpeg' });

    const file2Res = await fetch(`${api}/file`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'X-Run-Id': runId,
        'X-Filename': encodeURIComponent('temple 2.png'),
        'Content-Type': 'image/png',
      },
      body: new Uint8Array(pngBytes),
    });
    expect(file2Res.status, 'POST /batch/s/:id/file #2 succeeds').toBe(200);
    expect(await file2Res.json(), 'file #2 staged response').toMatchObject({ status: 'staged', mime: 'image/png' });

    // 5. Flush batch run.
    const flushRes = await fetch(`${api}/flush`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId }),
    });
    expect(flushRes.status, 'POST /batch/s/:id/flush succeeds').toBe(200);
    const flushBody = (await flushRes.json()) as { totals?: { uploaded: number; rejected: number; batches: number; repeats: number } };
    expect(flushBody.totals, 'flush response reports updated totals').toEqual({ uploaded: 2, rejected: 0, batches: 1, repeats: 0 });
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
    const closeRes = await fetch(`${api}/close`, { method: 'POST', headers: authHeaders });
    expect(closeRes.status, 'POST /batch/s/:id/close succeeds').toBe(200);
    const clearCookie = setCookieHeaders(closeRes).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(clearCookie, 'POST /batch/s/:id/close clears cookie with Max-Age=0').toMatch(/;\s*Max-Age=0\b/i);
    expect(clearCookie, 'POST /batch/s/:id/close clears the cookie on the same per-session Path it was set on').toMatch(
      sessionCookiePath(session.id),
    );

    const afterToken = await fetch(`${baseUrl}/u/${session.token}`, { redirect: 'manual' });
    expect(afterToken.status, 'GET /u/:token after close returns 410').toBe(410);

    const afterState = await fetch(`${api}/state`, { headers: { Cookie: cookie } });
    expect(afterState.status, 'GET /batch/s/:id/state after close returns 401').toBe(401);
  });

  it('returns 409 STORAGE_CHANGED with fresh storage details when POST /batch/s/:id/start sends a stale storagePlaceKey', async () => {
    const { baseUrl, origin, sessions } = await startServer();
    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });

    const res = await fetch(`${baseUrl}${batchPath(session.id)}/start`, {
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

  it('returns 403 or 502 with BATCH_FLUSH_FAILED JSON payload when storeBatch fails during POST /batch/s/:id/flush', async () => {
    let storeMode: 'ok' | 'denied' | 'generic' = 'denied';
    let msgSeq = 0;

    const { baseUrl, origin, sessions } = await startServer({
      depsOverrides: {
        maxFilesPerMessage: 2,
        storeBatch: vi.fn(async (input: StoredCall) => {
          if (storeMode === 'denied') throw new Denied('Missing permissions');
          if (storeMode === 'generic') throw new Error('Discord upstream 500');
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
      },
    });

    const session = sessions.create({ userId: 'u1', displayName: 'Olive' });
    const api = `${baseUrl}${batchPath(session.id)}`;
    const authHeaders = {
      Cookie: `${SESSION_COOKIE}=${session.cookieSecret}`,
      Origin: origin,
      'X-CSRF-Token': session.csrfToken,
    };

    // Case 1: storeBatch throws Denied -> 403 with BATCH_FLUSH_FAILED, failedIds, savedCount=0.
    const start1 = await fetch(`${api}/start`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) }),
    });
    expect(start1.status, 'start run #1 succeeds').toBe(200);
    const { runId: runId1 } = (await start1.json()) as { runId: string };

    const up1 = await fetch(`${api}/file`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Run-Id': runId1, 'X-Filename': 'one.jpg', 'Content-Type': 'image/jpeg' },
      body: new Uint8Array(jpegBytes),
    });
    expect(up1.status, 'upload file #1 staged').toBe(200);
    const staged1 = (await up1.json()) as { id: string };

    const flushDenied = await fetch(`${api}/flush`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: runId1 }),
    });
    expect(flushDenied.status, 'POST /batch/s/:id/flush returns 403 when storeBatch throws Denied').toBe(403);
    assertSecurityHeaders(flushDenied, 'POST /batch/s/:id/flush 403 BATCH_FLUSH_FAILED');
    const deniedBody = (await flushDenied.json()) as Record<string, unknown>;
    expect(deniedBody, '403 BATCH_FLUSH_FAILED JSON payload').toEqual({
      code: 'BATCH_FLUSH_FAILED',
      error: 'Missing permissions',
      failedIds: [staged1.id],
      savedCount: 0,
    });

    // Case 2: batch 1 (2 files) succeeds, then generic error on flush of file 3 -> 502 with savedCount=2.
    storeMode = 'ok';
    const start2 = await fetch(`${api}/start`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) }),
    });
    expect(start2.status, 'start run #2 succeeds').toBe(200);
    const { runId: runId2 } = (await start2.json()) as { runId: string };

    const thirdBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 180, b: 80 } } })
      .jpeg({ quality: 90 })
      .toBuffer();

    expect(
      (
        await fetch(`${api}/file`, {
          method: 'POST',
          headers: { ...authHeaders, 'X-Run-Id': runId2, 'X-Filename': 'b1-1.jpg', 'Content-Type': 'image/jpeg' },
          body: new Uint8Array(jpegBytes),
        })
      ).status,
      'run #2 file 1 staged',
    ).toBe(200);
    expect(
      (
        await fetch(`${api}/file`, {
          method: 'POST',
          headers: { ...authHeaders, 'X-Run-Id': runId2, 'X-Filename': 'b1-2.png', 'Content-Type': 'image/png' },
          body: new Uint8Array(pngBytes),
        })
      ).status,
      'run #2 file 2 triggers successful batch 1 auto-flush',
    ).toBe(200);

    const up3 = await fetch(`${api}/file`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Run-Id': runId2, 'X-Filename': 'b2-1.jpg', 'Content-Type': 'image/jpeg' },
      body: new Uint8Array(thirdBytes),
    });
    expect(up3.status, 'run #2 file 3 staged').toBe(200);
    const staged3 = (await up3.json()) as { id: string };

    storeMode = 'generic';
    const flushGeneric = await fetch(`${api}/flush`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: runId2 }),
    });
    expect(flushGeneric.status, 'POST /batch/s/:id/flush returns 502 when storeBatch throws generic Error').toBe(502);
    assertSecurityHeaders(flushGeneric, 'POST /batch/s/:id/flush 502 BATCH_FLUSH_FAILED');
    const genericBody = (await flushGeneric.json()) as {
      code?: unknown;
      error?: unknown;
      failedIds?: unknown;
      savedCount?: unknown;
    };
    expect(genericBody, '502 BATCH_FLUSH_FAILED JSON payload carries code, failedIds, and savedCount=2').toMatchObject({
      code: 'BATCH_FLUSH_FAILED',
      failedIds: [staged3.id],
      savedCount: 2,
    });
    expect(
      typeof genericBody.error === 'string' && genericBody.error.length > 0,
      '502 BATCH_FLUSH_FAILED payload includes a non-empty error string',
    ).toBe(true);
  });

  /** Starts a server with one session and returns helpers for authorized JSON and file POSTs. */
  async function authorizedClient(options: Parameters<typeof startServer>[0] = {}) {
    const srv = await startServer(options);
    const session = srv.sessions.create({ userId: 'u1', displayName: 'Olive' });
    const authHeaders = {
      Cookie: `${SESSION_COOKIE}=${session.cookieSecret}`,
      Origin: srv.origin,
      'X-CSRF-Token': session.csrfToken,
    };
    const api = `${srv.baseUrl}${batchPath(session.id)}`;
    /** POSTs JSON to this session's API; `path` is relative to /batch/s/:id (e.g. '/start'). */
    const postJson = (path: string, body: unknown) =>
      fetch(`${api}${path}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const postFile = (runId: string, filename: string, bytes: Buffer, extraHeaders: Record<string, string> = {}) =>
      fetch(`${api}/file`, {
        method: 'POST',
        headers: { ...authHeaders, 'X-Run-Id': runId, 'X-Filename': filename, 'Content-Type': 'image/jpeg', ...extraHeaders },
        body: new Uint8Array(bytes),
      });
    return { ...srv, session, postJson, postFile };
  }

  it('returns 502 BATCH_FLUSH_FAILED with failedIds when getDestination fails during POST /batch/s/:id/flush', async () => {
    let destinationFails = false;
    const { postJson, postFile, storedCalls } = await authorizedClient({
      depsOverrides: {
        getDestination: vi.fn(async () => {
          if (destinationFails) throw new Error('Discord API 503');
          return DM_DEST;
        }),
      },
    });

    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(start.status, 'start succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };
    const up = await postFile(runId, 'one.jpg', jpegBytes);
    expect(up.status, 'file staged').toBe(200);
    const staged = (await up.json()) as { id: string };

    destinationFails = true;
    const flush = await postJson('/flush', { runId });
    expect(flush.status, 'POST /batch/s/:id/flush returns 502 when getDestination throws').toBe(502);
    expect(await flush.json(), '502 BATCH_FLUSH_FAILED payload lists the staged file').toMatchObject({
      code: 'BATCH_FLUSH_FAILED',
      failedIds: [staged.id],
      savedCount: 0,
    });
    expect(storedCalls, 'storeBatch never called').toHaveLength(0);
  });

  it('returns 200 with the same flushedBatch when POST /batch/s/:id/flush is retried with the same runId', async () => {
    const { postJson, postFile, storedCalls } = await authorizedClient();

    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    const { runId } = (await start.json()) as { runId: string };
    expect((await postFile(runId, 'one.jpg', jpegBytes)).status, 'file staged').toBe(200);

    const first = await postJson('/flush', { runId });
    expect(first.status, 'first POST /batch/s/:id/flush succeeds').toBe(200);
    const firstBody = (await first.json()) as { flushedBatch: unknown };
    expect(firstBody.flushedBatch, 'first flush stores the staged file').not.toBeNull();

    const retry = await postJson('/flush', { runId });
    expect(retry.status, 'retried POST /batch/s/:id/flush with the same runId returns 200').toBe(200);
    const retryBody = (await retry.json()) as { flushedBatch: unknown };
    expect(retryBody.flushedBatch, 'retried flush returns the same flushedBatch').toEqual(firstBody.flushedBatch);
    expect(storedCalls, 'storeBatch called only once').toHaveLength(1);
  });

  /** A deps.queue that, once `hold()` is called, parks the next queued job until `release()`, signalling `entered` when it arrives. */
  function holdableQueue() {
    const inner = serial();
    let held: { release: Promise<void>; onEnter: () => void } | null = null;
    const queue = <T>(fn: () => Promise<T>): Promise<T> => {
      const current = held;
      held = null;
      current?.onEnter();
      return inner(async () => {
        if (current) await current.release;
        return fn();
      });
    };
    function hold() {
      let release!: () => void;
      let onEnter!: () => void;
      const releasePromise = new Promise<void>((resolve) => (release = resolve));
      const entered = new Promise<void>((resolve) => (onEnter = resolve));
      held = { release: releasePromise, onEnter };
      return { entered, release };
    }
    return { queue: queue as BatchDeps['queue'], hold };
  }

  it('returns 401 Session expired (not 409 INVALID_RUN) when the session is closed while POST /batch/s/:id/file is in flight', async () => {
    const { queue, hold } = holdableQueue();
    const { postJson, postFile, sessions, session } = await authorizedClient({ depsOverrides: { queue } });

    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(start.status, 'start succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };

    const gate = hold();
    const fileRes = postFile(runId, 'one.jpg', jpegBytes);
    await gate.entered;
    const closing = sessions.close(session);
    gate.release();

    const res = await fileRes;
    expect(
      { status: res.status, body: await res.json() },
      'POST /batch/s/:id/file whose session closed mid-request returns the expired-session 401',
    ).toEqual({ status: 401, body: { error: 'Session expired' } });
    await closing;
  });

  it('returns 401 Session expired (not 409 INVALID_RUN) when the session is closed while POST /batch/s/:id/flush is in flight', async () => {
    const { queue, hold } = holdableQueue();
    const { postJson, postFile, sessions, session, storedCalls } = await authorizedClient({ depsOverrides: { queue } });

    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(start.status, 'start succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };
    expect((await postFile(runId, 'one.jpg', jpegBytes)).status, 'file staged').toBe(200);

    const gate = hold();
    const flushRes = postJson('/flush', { runId });
    await gate.entered;
    const closing = sessions.close(session);
    gate.release();

    const res = await flushRes;
    expect(
      { status: res.status, body: await res.json() },
      'POST /batch/s/:id/flush whose session closed mid-request returns the expired-session 401',
    ).toEqual({ status: 401, body: { error: 'Session expired' } });
    expect(storedCalls, 'nothing stored after the session closed').toHaveLength(0);
    await closing;
  });

  it('returns 409 RUN_IN_PROGRESS for POST /batch/s/:id/start while a run is active, and replaces it when replaceRunId matches', async () => {
    const { postJson } = await authorizedClient();
    const startBody = { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) };

    const first = await postJson('/start', startBody);
    expect(first.status, 'first start succeeds').toBe(200);
    const { runId: firstRunId } = (await first.json()) as { runId: string };

    const conflict = await postJson('/start', startBody);
    expect(conflict.status, 'second start without replaceRunId returns 409').toBe(409);
    expect(await conflict.json(), '409 payload names the active run').toMatchObject({
      code: 'RUN_IN_PROGRESS',
      activeRunId: firstRunId,
    });

    const replaced = await postJson('/start', { ...startBody, replaceRunId: firstRunId });
    expect(replaced.status, 'start with matching replaceRunId returns 200').toBe(200);
    const { runId: secondRunId } = (await replaced.json()) as { runId: string };
    expect(secondRunId, 'replacement start returns a new runId').toBeTruthy();
    expect(secondRunId, 'replacement runId differs from the replaced one').not.toBe(firstRunId);
  });

  it('replays the same 200 JSON for a POST /batch/s/:id/file retried with the same X-File-Key, without preparing or storing again', async () => {
    const runSerial = serial();
    const queue = vi.fn(<T>(fn: () => Promise<T>) => runSerial(fn));
    const { postJson, postFile, storedCalls } = await authorizedClient({
      depsOverrides: { maxFilesPerMessage: 1, queue: queue as BatchDeps['queue'] },
    });
    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(start.status, 'start succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };

    // 64 chars, the longest allowed key, using every allowed character class.
    const fileKey = `Ab9_-${'k'.repeat(59)}`;
    const first = await postFile(runId, 'one.jpg', jpegBytes, { 'X-File-Key': fileKey });
    expect(first.status, 'first POST with X-File-Key succeeds').toBe(200);
    const firstBody = (await first.json()) as { status: string };
    expect(firstBody.status, 'first file is stored by the 1-file auto-flush').toBe('stored');
    expect(storedCalls, 'storeBatch called once for the first POST').toHaveLength(1);
    const queuedAfterFirst = queue.mock.calls.length;

    const retry = await postFile(runId, 'one.jpg', jpegBytes, { 'X-File-Key': fileKey });
    expect(retry.status, 'retried POST with the same X-File-Key returns 200').toBe(200);
    expect(await retry.json(), 'retried POST returns the same JSON body as the first').toEqual(firstBody);
    expect(storedCalls, 'storeBatch is not called again for the retried X-File-Key').toHaveLength(1);
    expect(queue.mock.calls.length, 'no prepare or flush work is queued for the retried X-File-Key').toBe(queuedAfterFirst);
  });

  it('keeps the session alive while a POST /batch/s/:id/file body is still arriving past the original 30-minute idle deadline, so the upload completes with 200', async () => {
    let clock = 1_000_000;
    const { baseUrl, origin, postJson, sessions, session } = await authorizedClient({ now: () => clock });
    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(start.status, 'start succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };
    const tempDir = session.activeRun!.tempDir;

    // Stream the body in 3 chunks by hand, so the clock can move between them.
    const third = Math.ceil(jpegBytes.length / 3);
    const chunks = [0, 1, 2].map((i) => jpegBytes.subarray(i * third, Math.min((i + 1) * third, jpegBytes.length)));
    const req = httpRequest(`${baseUrl}${batchPath(session.id)}/file`, {
      method: 'POST',
      headers: {
        Cookie: `${SESSION_COOKIE}=${session.cookieSecret}`,
        Origin: origin,
        'X-CSRF-Token': session.csrfToken,
        'X-Run-Id': runId,
        'X-Filename': 'slow.jpg',
        'Content-Type': 'image/jpeg',
      },
    });
    const outcome = new Promise<{ status: number | undefined; body: unknown } | { error: string }>((resolve) => {
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) as unknown }));
      });
      req.on('error', (err) => resolve({ error: err.message }));
    });

    let written = 0;
    /** Sends one chunk and waits until the server has written all bytes sent so far into its received-* temp file. */
    const sendChunk = async (chunk: Buffer) => {
      req.write(chunk);
      written += chunk.length;
      await vi.waitFor(
        async () => {
          const received = (await readdir(tempDir)).find((name) => name.startsWith('received-'));
          expect(received, 'the server is receiving the body into a received-* temp file').toBeDefined();
          expect((await stat(join(tempDir, received!))).size, `the server has received all ${written} bytes sent so far`).toBe(written);
        },
        { timeout: 2_000 },
      );
    };

    try {
      const originalDeadline = session.expiresAt;
      expect(originalDeadline, 'POST /start set a 30-minute idle deadline').toBe(clock + 30 * 60_000);

      await sendChunk(chunks[0]!);
      clock += 20 * 60_000;
      await sendChunk(chunks[1]!);
      expect(session.expiresAt, 'a body chunk arriving 20 min into the upload extends the session idle deadline past the original 30 min').toBeGreaterThan(
        originalDeadline,
      );

      // Past the original deadline, but within 30 min of the last chunk.
      clock += 20 * 60_000;
      expect(await sessions.sweep(), 'sweep does not expire a session whose upload body is still arriving').toBe(0);

      if (!req.destroyed) req.end(chunks[2]);
      expect(await outcome, 'the slow upload finishes with 200 staged instead of the session being revoked mid-body').toMatchObject({
        status: 200,
        body: { status: 'staged', mime: 'image/jpeg' },
      });
    } finally {
      // An early failure would leave the request open and hang server.close in afterEach.
      req.destroy();
    }
  });

  it('returns 400 for a POST /batch/s/:id/file whose X-File-Key is not 1-64 characters of [A-Za-z0-9_-]', async () => {
    const { postJson, postFile, storedCalls } = await authorizedClient({ depsOverrides: { maxFilesPerMessage: 1 } });
    const start = await postJson('/start', { galleryIds: [], caption: '', storagePlaceKey: placeKey(DM_DEST.place) });
    expect(start.status, 'start succeeds').toBe(200);
    const { runId } = (await start.json()) as { runId: string };

    for (const [label, key] of [
      ['65 characters', 'a'.repeat(65)],
      ['a space', 'has space'],
      ['a dot', 'file.key'],
      ['a slash', 'a/b'],
    ] as const) {
      const res = await postFile(runId, 'one.jpg', jpegBytes, { 'X-File-Key': key });
      expect(res.status, `X-File-Key with ${label} returns 400`).toBe(400);
    }
    expect(storedCalls, 'nothing is stored for requests with an invalid X-File-Key').toHaveLength(0);
  });
});
