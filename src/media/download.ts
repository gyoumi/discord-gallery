import { Rejected } from './prepare.js';

/** Bounds a download, body included, so a stalled one can't hold up the upload queue. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * Fetches a file of at most `maxBytes`, stopping as soon as it's known to be larger: images shown from links don't
 * report a size up front, and the bot has little memory to spare. `overLimit` is the rejection shown to the uploader.
 */
export async function download(url: string, maxBytes: number, overLimit: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body.cancel();
    throw new Rejected(overLimit);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    // Leaving the loop cancels the rest of the response.
    if (total > maxBytes) throw new Rejected(overLimit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}
