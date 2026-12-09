import type { REST } from 'discord.js';
import { describeError } from '../ops/log.js';

/** Signed URLs are reused until this long before they expire, so an open view doesn't go blank mid-browse. */
const MARGIN_MS = 30 * 60_000;
const MAX_CACHED = 5000;

const cache = new Map<string, { url: string; expires: number }>();

/** The unsigned CDN URL for a stored attachment, built from the database without fetching the message. */
export const cdnUrl = (e: { storageChannelId: string; attachmentId: string; filename: string }) =>
  `https://cdn.discordapp.com/attachments/${e.storageChannelId}/${e.attachmentId}/${e.filename}`;

/** When a signed attachment URL expires, from its `ex` parameter (hex Unix seconds). */
export function expiresAt(url: string): number | null {
  const ex = new URL(url).searchParams.get('ex');
  return ex && /^[0-9a-f]+$/i.test(ex) ? parseInt(ex, 16) * 1000 : null;
}

type RefreshResponse = { refreshed_urls: { original: string; refreshed: string }[] };

/**
 * Signed URLs for `urls`, in order. Cache misses go in one `refresh-urls` call. If that fails the unsigned URL is used,
 * which Discord also accepts in components and signs itself.
 */
export async function signedUrls(rest: Pick<REST, 'post'>, urls: string[], now = Date.now()): Promise<string[]> {
  const cached = (u: string) => {
    const hit = cache.get(u);
    return hit && hit.expires - MARGIN_MS > now ? hit.url : undefined;
  };
  const missing = [...new Set(urls.filter((u) => !cached(u)))];
  if (missing.length) {
    try {
      const res = (await rest.post('/attachments/refresh-urls', { body: { attachment_urls: missing } })) as RefreshResponse;
      res.refreshed_urls.forEach((r, i) => {
        const expires = expiresAt(r.refreshed);
        const original = missing.includes(r.original) ? r.original : missing[i];
        if (!expires || !original) return;
        cache.delete(original); // re-insert so the Map's order stays oldest-refresh first
        cache.set(original, { url: r.refreshed, expires });
      });
      // Every URL gets the same lifetime, so the oldest refreshes are the ones closest to expiring.
      for (const k of cache.keys()) {
        if (cache.size <= MAX_CACHED) break;
        cache.delete(k);
      }
    } catch (error) {
      console.warn('refresh-urls failed; using unsigned URLs', describeError(error));
    }
  }
  return urls.map((u) => cached(u) ?? u);
}

export const clearUrlCache = () => cache.clear();
