import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { describeError } from '../ops/log.js';
import { Rejected } from './prepare.js';

/** Bounds a download, body included, so a stalled one can't hold up the upload queue. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** A video to split can be 500 MB. */
const LARGE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

async function* capped(body: AsyncIterable<Uint8Array>, maxBytes: number, overLimit: string) {
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    // Leaving the loop cancels the rest of the response.
    if (total > maxBytes) throw new Rejected(overLimit);
    yield chunk;
  }
}

/**
 * Fetches a file of at most `maxBytes` and hands its body to `consume`, stopping as soon as it's known to be larger.
 * `overLimit` is the rejection shown to the uploader. Any other failure, such as a refused request or a timeout, is
 * shown as the file not downloading.
 */
async function fetchCapped<T>(
  url: string,
  maxBytes: number,
  overLimit: string,
  timeoutMs: number,
  consume: (body: AsyncIterable<Uint8Array>) => Promise<T>,
): Promise<T> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    if (Number(res.headers.get('content-length')) > maxBytes) {
      await res.body.cancel();
      throw new Rejected(overLimit);
    }
    return await consume(capped(res.body, maxBytes, overLimit));
  } catch (error) {
    if (error instanceof Rejected) throw error;
    // The host only: Discord's file URLs carry signed query strings.
    console.warn('Download failed', new URL(url).host, describeError(error));
    throw new Rejected("couldn't be downloaded from Discord");
  }
}

/** Downloads into memory: images shown from links don't report a size up front, and the bot has little memory to spare. */
export const download = (url: string, maxBytes: number, overLimit: string): Promise<Buffer> =>
  fetchCapped(url, maxBytes, overLimit, DOWNLOAD_TIMEOUT_MS, async (body) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) chunks.push(chunk);
    return Buffer.concat(chunks);
  });

/** Downloads to `file`, for videos too large to hold in memory. */
export const downloadToFile = (url: string, file: string, maxBytes: number, overLimit: string): Promise<void> =>
  fetchCapped(url, maxBytes, overLimit, LARGE_DOWNLOAD_TIMEOUT_MS, (body) => pipeline(body, createWriteStream(file)));
