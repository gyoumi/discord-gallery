import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { download, downloadToFile } from '../../src/media/download.js';
import { Rejected } from '../../src/media/prepare.js';

let server: Server;
let base = '';
let sent = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url!.startsWith('/blocked')) return void res.writeHead(403).end('blocked by a web filter');
    const size = Number(new URL(req.url!, 'http://x').searchParams.get('size'));
    if (req.url!.startsWith('/declared')) res.setHeader('content-length', size);
    // Chunked: no length up front, like an image shown from a link may be.
    let left = size;
    const pump = () => {
      while (left > 0) {
        const n = Math.min(left, 64 * 1024);
        left -= n;
        sent += n;
        if (!res.write(Buffer.alloc(n))) return void res.once('drain', pump);
      }
      res.end();
    };
    pump();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('download', () => {
  it('returns a file within the limit', async () => {
    const file = await download(`${base}/chunked?size=300000`, 1_000_000, 'too big');
    expect(file.length, 'chunked 300 KB file under a 1 MB limit').toBe(300_000);
  });

  it('refuses a file whose declared size is over the limit', async () => {
    await expect(download(`${base}/declared?size=2000000`, 1_000_000, 'too big')).rejects.toEqual(new Rejected('too big'));
  });

  it('says the file could not be downloaded when the server refuses it or cannot be reached', async () => {
    const failed = new Rejected("couldn't be downloaded from Discord");
    await expect(download(`${base}/blocked`, 1_000_000, 'too big'), 'HTTP 403').rejects.toEqual(failed);
    await expect(download('http://127.0.0.1:1/x', 1_000_000, 'too big'), 'connection refused').rejects.toEqual(failed);
  });

  it('stops reading a file with no declared size once it passes the limit', async () => {
    sent = 0;
    await expect(download(`${base}/chunked?size=50000000`, 1_000_000, 'too big')).rejects.toEqual(new Rejected('too big'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent, 'bytes the server sent for a 50 MB chunked file with a 1 MB limit').toBeLessThan(10_000_000);
  });
});

describe('downloadToFile', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'download-test-'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('writes a file within the limit to disk', async () => {
    const file = join(dir, 'ok');
    await downloadToFile(`${base}/chunked?size=3000000`, file, 5_000_000, 'too big');
    expect((await stat(file)).size, 'chunked 3 MB file under a 5 MB limit, on disk').toBe(3_000_000);
  });

  it('refuses a file over the limit, declared or not, and stops reading it', async () => {
    await expect(downloadToFile(`${base}/declared?size=2000000`, join(dir, 'declared'), 1_000_000, 'too big'), 'declared 2 MB, 1 MB limit').rejects.toEqual(
      new Rejected('too big'),
    );
    sent = 0;
    await expect(downloadToFile(`${base}/chunked?size=50000000`, join(dir, 'chunked'), 1_000_000, 'too big'), 'chunked 50 MB, 1 MB limit').rejects.toEqual(
      new Rejected('too big'),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent, 'bytes the server sent for a 50 MB chunked file with a 1 MB limit').toBeLessThan(10_000_000);
  });

  it('says the file could not be downloaded when the server refuses it', async () => {
    await expect(downloadToFile(`${base}/blocked`, join(dir, 'blocked'), 1_000_000, 'too big')).rejects.toEqual(
      new Rejected("couldn't be downloaded from Discord"),
    );
  });
});
