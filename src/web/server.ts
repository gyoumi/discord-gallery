import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Destination } from '../bot/upload.js';
import { describePlace, placeKey, shortPlace } from '../bot/views/storage.js';
import { MAX_FILES_PER_MESSAGE } from '../bot/views/upload.js';
import { Denied } from '../core/errors.js';
import {
  ActiveRunConflictError,
  BatchFlushError,
  flushBatchRun,
  InvalidRunError,
  processBatchFile,
  startBatchRun,
  StorageChangedError,
  WEB_FLUSH_BYTES,
  type BatchDeps,
} from './batch.js';
import type { BatchSession, BatchSessionStore } from './sessions.js';

export const SESSION_COOKIE = 'batch_session';

const MAX_JSON_BYTES = 64 * 1024;

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': CSP,
};

const INDEX_HTML = readFileSync(new URL('./assets/index.html', import.meta.url), 'utf8');
const APP_CSS = readFileSync(new URL('./assets/app.css', import.meta.url), 'utf8');
const APP_JS = readFileSync(new URL('./assets/app.js', import.meta.url), 'utf8');
const LANDING_JS = readFileSync(new URL('./assets/landing.js', import.meta.url), 'utf8');

const LANDING_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Opening batch uploader · Discord Gallery</title>
    <link rel="stylesheet" href="/batch/app.css" />
    <script src="/batch/landing.js" defer></script>
  </head>
  <body>
    <main class="expired-page">
      <section class="card expired-card">
        <h1>Opening batch uploader…</h1>
        <p>If you aren't redirected automatically, use the button below.</p>
        <div class="actions-row">
          <a href="/batch" class="btn btn-primary">Continue to batch uploader</a>
        </div>
      </section>
    </main>
  </body>
</html>
`;

function expiredHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} · Discord Gallery</title>
    <link rel="stylesheet" href="/batch/app.css" />
  </head>
  <body>
    <main class="expired-page">
      <section class="card expired-card">
        <h1>${title}</h1>
        <p>${message}</p>
      </section>
    </main>
  </body>
</html>
`;
}

const EXPIRED_LINK_HTML = expiredHtml(
  'Link expired',
  'This private batch upload link has expired or been closed. Run <code>/batch-upload</code> in Discord to get a fresh link.',
);

const EXPIRED_SESSION_HTML = expiredHtml(
  'Session expired',
  'Your batch upload session has expired or is missing. Run <code>/batch-upload</code> in Discord to open a new link.',
);

class BadJsonError extends Error {}
class PayloadTooLargeError extends Error {}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function getCookie(req: IncomingMessage, name: string): string | null {
  const raw = header(req, 'cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const value = part.slice(idx + 1).trim();
      return value || null;
    }
  }
  return null;
}

function formatStorage(dest: Destination) {
  return {
    placeKey: placeKey(dest.place),
    description: describePlace(dest.place),
    shortPlace: shortPlace(dest.place),
    sizeLimit: dest.sizeLimit,
  };
}

function writeSecurityHeaders(res: ServerResponse): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(key, value);
  }
}

function sendText(res: ServerResponse, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
  writeSecurityHeaders(res);
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  writeSecurityHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  writeSecurityHeaders(res);
  res.writeHead(405, { Allow: allow, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > MAX_JSON_BYTES) {
      throw new PayloadTooLargeError('Request body too large');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadJsonError('Invalid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new BadJsonError('Expected a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function mapBatchError(res: ServerResponse, err: unknown, session: BatchSession): boolean {
  if (err instanceof StorageChangedError) {
    sendJson(res, 409, {
      code: 'STORAGE_CHANGED',
      error: err.message,
      storage: formatStorage(err.current),
      savedCount: err.savedCount,
    });
    return true;
  }
  if (err instanceof BatchFlushError) {
    sendJson(res, err.status, {
      code: 'BATCH_FLUSH_FAILED',
      error: err.message,
      failedIds: err.failedIds,
      savedCount: err.savedCount,
    });
    return true;
  }
  if (err instanceof InvalidRunError) {
    // The link was closed or revoked mid-request: report it like any expired session.
    if (session.closed) {
      sendJson(res, 401, { error: 'Session expired' });
      return true;
    }
    sendJson(res, 409, { code: 'INVALID_RUN', error: err.message });
    return true;
  }
  if (err instanceof ActiveRunConflictError) {
    sendJson(res, 409, { code: 'RUN_IN_PROGRESS', activeRunId: err.activeRunId, error: err.message });
    return true;
  }
  if (err instanceof Denied) {
    sendJson(res, 403, { error: err.message });
    return true;
  }
  if (err instanceof PayloadTooLargeError) {
    sendJson(res, 413, { error: err.message });
    return true;
  }
  if (err instanceof BadJsonError) {
    sendJson(res, 400, { error: err.message });
    return true;
  }
  return false;
}

export type BatchWebServerOptions = {
  publicUrl: string;
  sessions: BatchSessionStore;
  deps: BatchDeps;
};

export function createBatchWebServer({
  publicUrl,
  sessions,
  deps,
}: BatchWebServerOptions): { server: Server; close: () => Promise<void> } {
  const expectedOrigin = new URL(publicUrl).origin;
  const isHttps = publicUrl.startsWith('https://');
  const secureAttr = isHttps ? '; Secure' : '';

  function sessionFromCookie(req: IncomingMessage): BatchSession | null {
    const cookie = getCookie(req, SESSION_COOKIE);
    if (!cookie) return null;
    return sessions.getByCookie(cookie);
  }

  function authorizeMutation(req: IncomingMessage, res: ServerResponse): BatchSession | null {
    const session = sessionFromCookie(req);
    if (!session) {
      sendJson(res, 401, { error: 'Session expired' });
      return null;
    }
    const origin = header(req, 'origin');
    const csrf = header(req, 'x-csrf-token') ?? '';
    if (origin !== expectedOrigin || !sessions.verifyCsrf(session, csrf)) {
      sendJson(res, 403, { error: 'Invalid origin or CSRF token' });
      return null;
    }
    sessions.touch(session);
    return session;
  }

  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      let pathname: string;
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        sendText(res, 400, 'Bad Request');
        return;
      }

      if (pathname === '/health') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        sendText(res, 200, 'ok', 'text/plain');
        return;
      }

      if (pathname.startsWith('/u/')) {
        const token = pathname.slice(3);
        if (!token || token.includes('/')) {
          sendText(res, 404, 'Not Found');
          return;
        }
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        const session = sessions.getByToken(token);
        if (!session) {
          sendText(res, 410, EXPIRED_LINK_HTML, 'text/html; charset=utf-8');
          return;
        }
        sessions.touch(session);
        writeSecurityHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': `${SESSION_COOKIE}=${session.cookieSecret}; HttpOnly; SameSite=Strict; Path=/batch; Max-Age=7200${secureAttr}`,
        });
        res.end(LANDING_HTML);
        return;
      }

      if (pathname === '/batch/landing.js') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        sendText(res, 200, LANDING_JS, 'application/javascript; charset=utf-8');
        return;
      }

      if (pathname === '/batch/app.css') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        sendText(res, 200, APP_CSS, 'text/css; charset=utf-8');
        return;
      }

      if (pathname === '/batch/app.js') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        sendText(res, 200, APP_JS, 'application/javascript; charset=utf-8');
        return;
      }

      if (pathname === '/batch') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        const session = sessionFromCookie(req);
        if (!session) {
          sendText(res, 401, EXPIRED_SESSION_HTML, 'text/html; charset=utf-8');
          return;
        }
        sessions.touch(session);
        sendText(res, 200, INDEX_HTML, 'text/html; charset=utf-8');
        return;
      }

      if (pathname === '/batch/state') {
        if (method !== 'GET') {
          sendMethodNotAllowed(res, 'GET');
          return;
        }
        const session = sessionFromCookie(req);
        if (!session) {
          sendJson(res, 401, { error: 'Session expired' });
          return;
        }
        sessions.touch(session);
        const [dest, galleries] = await Promise.all([
          deps.getDestination(session.userId),
          deps.getTargets(session.userId),
        ]);
        if (session.closed) {
          sendJson(res, 401, { error: 'Session expired' });
          return;
        }
        sendJson(res, 200, {
          csrfToken: session.csrfToken,
          user: { displayName: session.displayName },
          storage: formatStorage(dest),
          galleries,
          preselect: session.preselect,
          maxFilesPerMessage: deps.maxFilesPerMessage ?? MAX_FILES_PER_MESSAGE,
          maxUploadBytes: deps.maxUploadBytes ?? WEB_FLUSH_BYTES,
          expiresAt: session.expiresAt,
          totals: { ...session.totals },
        });
        return;
      }

      if (pathname === '/batch/start') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        const session = authorizeMutation(req, res);
        if (!session) return;
        try {
          const body = await readJsonBody(req);
          const { galleryIds, caption, storagePlaceKey, replaceRunId } = body;
          if (
            !Array.isArray(galleryIds) ||
            !galleryIds.every((id): id is string => typeof id === 'string') ||
            typeof storagePlaceKey !== 'string' ||
            !storagePlaceKey ||
            (caption !== undefined && typeof caption !== 'string') ||
            (replaceRunId !== undefined && typeof replaceRunId !== 'string')
          ) {
            sendJson(res, 400, { error: 'Invalid start payload' });
            return;
          }
          const { runId, destination } = await startBatchRun(session, deps, {
            galleryIds,
            caption: caption ?? '',
            storagePlaceKey,
            replaceRunId,
          });
          sendJson(res, 200, { runId, storage: formatStorage(destination) });
        } catch (err) {
          if (!mapBatchError(res, err, session)) throw err;
        }
        return;
      }

      if (pathname === '/batch/file') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        const session = authorizeMutation(req, res);
        if (!session) return;

        const runId = header(req, 'x-run-id');
        if (!runId) {
          sendJson(res, 400, { error: 'Missing X-Run-Id header' });
          return;
        }

        const rawFilename = header(req, 'x-filename');
        let filename = 'file';
        if (rawFilename) {
          try {
            filename = decodeURIComponent(rawFilename) || 'file';
          } catch {
            sendJson(res, 400, { error: 'Invalid X-Filename header' });
            return;
          }
        }

        const rawCustomName = header(req, 'x-custom-name');
        let customName: string | undefined;
        if (rawCustomName) {
          try {
            customName = decodeURIComponent(rawCustomName);
          } catch {
            sendJson(res, 400, { error: 'Invalid X-Custom-Name header' });
            return;
          }
        }

        const contentType = header(req, 'content-type') ?? null;
        const rawLen = header(req, 'content-length');
        const parsedLen = rawLen !== undefined && rawLen.trim() !== '' ? Number(rawLen) : null;
        const contentLength = parsedLen !== null && Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null;

        try {
          const result = await processBatchFile(session, deps, {
            runId,
            filename,
            customName,
            contentType,
            contentLength,
            stream: req,
          });
          sendJson(res, 200, result);
        } catch (err) {
          if (!mapBatchError(res, err, session)) throw err;
        }
        return;
      }

      if (pathname === '/batch/flush') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        const session = authorizeMutation(req, res);
        if (!session) return;
        try {
          const body = await readJsonBody(req);
          const { runId } = body;
          if (typeof runId !== 'string' || !runId) {
            sendJson(res, 400, { error: 'Invalid runId' });
            return;
          }
          const result = await flushBatchRun(session, deps, runId);
          sendJson(res, 200, result);
        } catch (err) {
          if (!mapBatchError(res, err, session)) throw err;
        }
        return;
      }

      if (pathname === '/batch/close') {
        if (method !== 'POST') {
          sendMethodNotAllowed(res, 'POST');
          return;
        }
        const session = authorizeMutation(req, res);
        if (!session) return;
        await sessions.close(session);
        sendJson(
          res,
          200,
          { ok: true },
          {
            'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/batch; Max-Age=0${secureAttr}`,
          },
        );
        return;
      }

      sendText(res, 404, 'Not Found');
    })().catch((err) => {
      console.error('Batch web server error', err);
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, { error: 'Internal server error' });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    });
  });

  const close = () =>
    new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeIdleConnections?.();
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

  return { server, close };
}
