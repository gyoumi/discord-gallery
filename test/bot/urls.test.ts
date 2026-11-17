import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cdnUrl, clearUrlCache, expiresAt, signedUrls } from '../../src/bot/urls.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-17T00:00:00Z');
const signed = (url: string, expires: number) => `${url}?ex=${Math.floor(expires / 1000).toString(16)}&is=0&hm=sig`;

function fakeRest(expires = NOW + 24 * HOUR) {
  const post = vi.fn(async (_route: string, { body }: { body: { attachment_urls: string[] } }) => ({
    refreshed_urls: body.attachment_urls.map((original) => ({ original, refreshed: signed(original, expires) })),
  }));
  return { post } as unknown as Parameters<typeof signedUrls>[0] & { post: typeof post };
}

const a = cdnUrl({ storageChannelId: 'c', attachmentId: '1', filename: 'x.jpg' });
const b = cdnUrl({ storageChannelId: 'c', attachmentId: '2', filename: 'y.png' });

describe('signedUrls', () => {
  beforeEach(() => clearUrlCache());

  it('builds unsigned URLs and reads expiry from signed ones', () => {
    expect(a).toBe('https://cdn.discordapp.com/attachments/c/1/x.jpg');
    expect(expiresAt(signed(a, NOW))).toBe(NOW);
    expect(expiresAt(a)).toBeNull();
  });

  it('refreshes misses in one call and serves later views from the cache', async () => {
    const rest = fakeRest();
    expect(await signedUrls(rest, [a, b, a], NOW)).toEqual([signed(a, NOW + 24 * HOUR), signed(b, NOW + 24 * HOUR), signed(a, NOW + 24 * HOUR)]);
    expect(rest.post).toHaveBeenCalledTimes(1);
    expect(rest.post.mock.calls[0]![1].body.attachment_urls).toEqual([a, b]);
    await signedUrls(rest, [b, a], NOW + HOUR);
    expect(rest.post).toHaveBeenCalledTimes(1);
  });

  it('refreshes again shortly before expiry', async () => {
    const rest = fakeRest(NOW + HOUR);
    await signedUrls(rest, [a], NOW);
    await signedUrls(rest, [a], NOW + 40 * 60_000);
    expect(rest.post).toHaveBeenCalledTimes(2);
  });

  it('keeps at most 5000 URLs, dropping the oldest refreshes first', async () => {
    const rest = fakeRest();
    const urls = Array.from({ length: 5001 }, (_, i) => cdnUrl({ storageChannelId: 'c', attachmentId: `${i}`, filename: 'x.jpg' }));
    await signedUrls(rest, urls, NOW);
    await signedUrls(rest, [urls[5000]!, urls[1]!], NOW);
    expect(rest.post).toHaveBeenCalledTimes(1);
    await signedUrls(rest, [urls[0]!], NOW);
    expect(rest.post).toHaveBeenCalledTimes(2);
  });

  it('falls back to unsigned URLs when refreshing fails', async () => {
    const rest = { post: vi.fn().mockRejectedValue(new Error('429')) } as unknown as Parameters<typeof signedUrls>[0];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await signedUrls(rest, [a, b], NOW)).toEqual([a, b]);
  });
});
