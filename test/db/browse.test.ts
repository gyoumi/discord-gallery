import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as browse from '../../src/core/browse.js';
import { galleryEntry, galleryPage, PAGE_SIZE } from '../../src/core/browse.js';
import { addImages, placeImages } from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { createGallery } from '../../src/core/galleries.js';
import { invite, leaveGallery, respondToInvite } from '../../src/core/sharing.js';
import { ensureUser } from '../../src/core/users.js';
import { galleryImages, images, users } from '../../src/db/schema.js';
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

// Filter a gallery by member. Assumed API:
//   galleryPage(ex, galleryId, page, sort, { uploaderId?, notInGalleryId? })
//   galleryUploaders(ex, galleryId) → { userId, name, emojiId, count }[] (live entries only, count desc then name)
type Uploader = { userId: string; name: string; emojiId: string | null; count: number };
const galleryUploaders = (galleryId: string): Promise<Uploader[]> => {
  const fn = (browse as unknown as { galleryUploaders?: (ex: unknown, id: string) => Promise<Uploader[]> }).galleryUploaders;
  if (typeof fn !== 'function') throw new Error('src/core/browse.ts must export galleryUploaders(ex, galleryId)');
  return fn(db, galleryId);
};

const ALICE = '100000000000000001';
const BOB = '100000000000000002';
const CAROL = '100000000000000003';
const OLIVE = '100000000000000009';

/** Olive owns Kyoto; Alice, Bob and Carol are members. `counts` says how many images each adds, one minute apart. */
async function sharedGallery(counts: { alice?: number; bob?: number; carol?: number; olive?: number }) {
  for (const [id, name] of [[OLIVE, 'Olive'], [ALICE, 'Alice'], [BOB, 'Bob'], [CAROL, 'Carol']] as const) {
    await ensureUser(db, { id, displayName: name, avatarHash: null });
  }
  await db.update(users).set({ avatarEmojiId: '1572114628199059497' }).where(eq(users.id, ALICE));
  const { id: galleryId } = await createGallery(db, OLIVE, 'Kyoto');
  for (const [id, name] of [[ALICE, 'Alice'], [BOB, 'Bob'], [CAROL, 'Carol']] as const) {
    await invite(db, OLIVE, galleryId, { id, displayName: name, avatarHash: null });
    await respondToInvite(db, id, galleryId, true);
  }
  const byUser: Record<string, string[]> = { [ALICE]: [], [BOB]: [], [CAROL]: [], [OLIVE]: [] };
  let minute = 0;
  const plan: [string, number][] = [[ALICE, counts.alice ?? 0], [BOB, counts.bob ?? 0], [CAROL, counts.carol ?? 0], [OLIVE, counts.olive ?? 0]];
  for (const [userId, n] of plan) {
    for (let i = 0; i < n; i++) {
      const imageId = await image(db, userId);
      await addImages(db, userId, galleryId, [{ imageId, name: `${userId}-${i}` }]);
      await db
        .update(galleryImages)
        .set({ addedAt: new Date(Date.UTC(2026, 10, 17, 0, minute++)) })
        .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
      byUser[userId]!.push(imageId);
    }
  }
  return { galleryId, byUser };
}

describe('galleryPage filtered by uploader', () => {
  it('pages, counts and clamps only that uploader\'s live entries', async () => {
    const { galleryId, byUser } = await sharedGallery({ alice: 10, bob: 2, olive: 1 });
    const all = await galleryPage(db, galleryId, 1, 'newest');
    expect(all.total, 'unfiltered: 10 + 2 + 1 entries').toBe(13);

    const first = await galleryPage(db, galleryId, 1, 'newest', { uploaderId: ALICE });
    expect({ page: first.page, pages: first.pages, total: first.total }, 'filtered to Alice (10 images): total 10, 2 pages').toEqual({
      page: 1,
      pages: 2,
      total: 10,
    });
    expect(first.entries, 'page 1 holds 9 entries').toHaveLength(PAGE_SIZE);
    expect(new Set(first.entries.map((e) => e.uploaderId)), 'every entry on a page filtered to Alice is hers').toEqual(new Set([ALICE]));
    expect(first.entries.map((e) => e.imageId), 'newest first within the filter').toEqual(byUser[ALICE]!.slice(1).reverse());

    const second = await galleryPage(db, galleryId, 2, 'newest', { uploaderId: ALICE });
    expect(second.entries.map((e) => e.imageId), 'page 2 of Alice holds her oldest image only').toEqual([byUser[ALICE]![0]]);
    expect((await galleryPage(db, galleryId, 99, 'newest', { uploaderId: ALICE })).page, 'page 99 of a 2-page filter clamps to 2').toBe(2);

    const bob = await galleryPage(db, galleryId, 1, 'oldest', { uploaderId: BOB });
    expect(bob.entries.map((e) => e.imageId), 'filtered to Bob, oldest first').toEqual(byUser[BOB]);
    expect({ pages: bob.pages, total: bob.total }, 'Bob: 2 images on 1 page').toEqual({ pages: 1, total: 2 });
  });

  it('leaves out entries being deleted, and shows an uploader with nothing here as one empty page', async () => {
    const { galleryId, byUser } = await sharedGallery({ alice: 3, bob: 1 });
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, byUser[ALICE]![0]!));
    expect((await galleryPage(db, galleryId, 1, 'newest', { uploaderId: ALICE })).total, 'one of Alice\'s 3 images is being deleted').toBe(2);
    expect(await galleryPage(db, galleryId, 4, 'name', { uploaderId: CAROL }), 'Carol has no entries: one empty page').toEqual({
      entries: [],
      page: 1,
      pages: 1,
      total: 0,
    });
  });

  it('takes notInGalleryId in the same options object', async () => {
    const { galleryId, byUser } = await sharedGallery({ alice: 3 });
    const uploads = (await ensureUser(db, { id: ALICE, displayName: 'Alice', avatarHash: null })).uploadsGalleryId;
    await placeImages(db, uploads, ALICE, byUser[ALICE]!.map((imageId, i) => ({ imageId, name: `u${i}` })));
    const notYet = await image(db, ALICE);
    await placeImages(db, uploads, ALICE, [{ imageId: notYet, name: 'new' }]);
    const page = await galleryPage(db, uploads, 1, 'newest', { notInGalleryId: galleryId });
    expect(page.entries.map((e) => e.imageId), 'My uploads not already in Kyoto: only the new image').toEqual([notYet]);
  });
});

describe('galleryUploaders', () => {
  it('lists each uploader with live entries here: most images first, ties by name, with name and avatar emoji', async () => {
    const { galleryId } = await sharedGallery({ alice: 4, bob: 2, carol: 2, olive: 1 });
    expect(await galleryUploaders(galleryId), 'Alice 4, then Bob and Carol tied at 2 (by name), then Olive 1').toEqual([
      { userId: ALICE, name: 'Alice', emojiId: '1572114628199059497', count: 4 },
      { userId: BOB, name: 'Bob', emojiId: null, count: 2 },
      { userId: CAROL, name: 'Carol', emojiId: null, count: 2 },
      { userId: OLIVE, name: 'Olive', emojiId: null, count: 1 },
    ]);
  });

  it('counts only live entries in this gallery and includes former members whose entries remain', async () => {
    const { galleryId, byUser } = await sharedGallery({ alice: 2, bob: 1, carol: 3 });
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, byUser[BOB]![0]!));
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, byUser[CAROL]![0]!));
    await leaveGallery(db, ALICE, galleryId, { removeOwnEntries: false });
    const { id: other } = await createGallery(db, CAROL, 'Elsewhere');
    const extra = await image(db, CAROL);
    await addImages(db, CAROL, other, [{ imageId: extra, name: 'not here' }]);
    expect(await galleryUploaders(galleryId), 'Bob (only image deleting) is gone; Carol 3-1=2; Alice left but kept her 2 entries').toEqual([
      { userId: ALICE, name: 'Alice', emojiId: '1572114628199059497', count: 2 },
      { userId: CAROL, name: 'Carol', emojiId: null, count: 2 },
    ]);
  });

  it('is empty for an empty gallery', async () => {
    const { galleryId } = await sharedGallery({});
    expect(await galleryUploaders(galleryId), 'no entries, no uploaders').toEqual([]);
  });
});
