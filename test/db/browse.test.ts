import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { galleryEntry, galleryPage, PAGE_SIZE } from '../../src/core/browse.js';
import { placeImages } from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { createGallery } from '../../src/core/galleries.js';
import { galleryImages, images } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

/** Adds images named as given, each added one minute after the previous one. */
async function galleryWith(names: string[]) {
  const max = await user(db, 'max');
  const { id: galleryId } = await createGallery(db, max.id, 'Kyoto');
  const ids: string[] = [];
  for (const [i, name] of names.entries()) {
    const imageId = await image(db, max.id);
    await placeImages(db, galleryId, max.id, [{ imageId, name }]);
    await db
      .update(galleryImages)
      .set({ addedAt: new Date(Date.UTC(2026, 10, 17, 0, i)) })
      .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
    ids.push(imageId);
  }
  return { galleryId, ids, max };
}

describe('galleryPage', () => {
  it('pages 9 at a time, newest first, and clamps out-of-range pages', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `photo ${String(i).padStart(2, '0')}`);
    const { galleryId } = await galleryWith(names);
    const first = await galleryPage(db, galleryId, 1, 'newest');
    expect(first).toMatchObject({ page: 1, pages: 2, total: 11 });
    expect(first.entries.map((e) => e.name)).toEqual(names.slice(2).reverse());
    expect(first.entries).toHaveLength(PAGE_SIZE);
    expect((await galleryPage(db, galleryId, 2, 'newest')).entries.map((e) => e.name)).toEqual(['photo 01', 'photo 00']);
    expect((await galleryPage(db, galleryId, 99, 'newest')).page).toBe(2);
    expect((await galleryPage(db, galleryId, Number.NaN, 'newest')).page).toBe(1);
  });

  it('sorts oldest first and by name, ignoring case', async () => {
    const { galleryId } = await galleryWith(['banana', 'Apple', 'cherry']);
    expect((await galleryPage(db, galleryId, 1, 'oldest')).entries.map((e) => e.name)).toEqual(['banana', 'Apple', 'cherry']);
    expect((await galleryPage(db, galleryId, 1, 'name')).entries.map((e) => e.name)).toEqual(['Apple', 'banana', 'cherry']);
  });

  it('hides images being deleted and includes uploader details', async () => {
    const { galleryId, ids } = await galleryWith(['kept', 'going']);
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, ids[1]!));
    const page = await galleryPage(db, galleryId, 1, 'newest');
    expect(page.total).toBe(1);
    expect(page.entries[0]).toMatchObject({ name: 'kept', uploaderName: 'max', storageChannelId: 'dm-channel' });
    await expect(galleryEntry(db, galleryId, ids[1]!)).rejects.toBeInstanceOf(Denied);
  });

  it('shows an empty gallery as one empty page', async () => {
    const { galleryId } = await galleryWith([]);
    expect(await galleryPage(db, galleryId, 3, 'name')).toEqual({ entries: [], page: 1, pages: 1, total: 0 });
  });
});
