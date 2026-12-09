import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { addedBatch, addFromUploads, addTargets, nameAdded, ownStoredImages, uploadsGalleryId } from '../../src/core/add.js';
import { galleryPage } from '../../src/core/browse.js';
import { placeImages } from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { createGallery } from '../../src/core/galleries.js';
import { invite, respondToInvite } from '../../src/core/sharing.js';
import { galleryImages, images } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

/** Max has three uploads (oldest first: beach, temple, sunset) and a Kyoto gallery shared with Ana. */
async function setup() {
  const max = await user(db, 'max');
  const ana = await user(db, 'ana');
  const { id: kyoto } = await createGallery(db, max.id, 'Kyoto');
  await invite(db, max.id, kyoto, { id: ana.id, displayName: 'ana', avatarHash: null });
  await respondToInvite(db, ana.id, kyoto, true);
  const ids: string[] = [];
  for (const name of ['beach', 'temple', 'sunset']) {
    const id = await image(db, max.id);
    await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: id, name }]);
    ids.push(id);
  }
  return { max, ana, kyoto, ids };
}

const namesIn = async (galleryId: string) =>
  (await db.select({ name: galleryImages.name }).from(galleryImages).where(eq(galleryImages.galleryId, galleryId)))
    .map((r) => r.name)
    .sort();

describe('addFromUploads', () => {
  it('adds under global names, renaming clashes, and skips images already there', async () => {
    const { max, kyoto, ids } = await setup();
    const other = await image(db, max.id);
    await placeImages(db, kyoto, max.id, [{ imageId: other, name: 'Temple' }]);
    const first = await addFromUploads(db, max.id, kyoto, [ids[0]!, ids[1]!]);
    expect(first.added).toEqual([{ imageId: ids[0], name: 'beach' }, { imageId: ids[1], name: 'temple-2' }]);
    expect(first.batch).toMatch(/^\d+$/);
    const again = await addFromUploads(db, max.id, kyoto, [ids[1]!, ids[2]!]);
    expect(again).toMatchObject({ added: [{ imageId: ids[2], name: 'sunset' }], already: 1 });
    expect(again.batch).not.toBe(first.batch);
    expect(await addFromUploads(db, max.id, kyoto, [ids[0]!])).toEqual({ batch: null, added: [], already: 1 });
  });

  it("refuses other people's images and galleries the actor isn't in", async () => {
    const { max, ana, kyoto, ids } = await setup();
    await expect(addFromUploads(db, ana.id, kyoto, [ids[0]!])).rejects.toBeInstanceOf(Denied);
    const { id: anaOnly } = await createGallery(db, ana.id, 'Ana only');
    await expect(addFromUploads(db, max.id, anaOnly, [ids[0]!])).rejects.toBeInstanceOf(Denied);
    expect(await namesIn(anaOnly)).toEqual([]);
  });
});

describe('naming an added batch', () => {
  it('lists the batch newest upload first and renames only those entries in this gallery', async () => {
    const { max, kyoto, ids } = await setup();
    const { batch } = await addFromUploads(db, max.id, kyoto, ids);
    const listed = await addedBatch(db, max.id, kyoto, batch!);
    expect(listed.map((a) => a.name)).toEqual(['sunset', 'temple', 'beach']);

    const changed = await nameAdded(db, max.id, kyoto, batch!, [
      { imageId: ids[2]!, name: '  Golden   hour ' },
      { imageId: ids[1]!, name: '' },
      { imageId: ids[0]!, name: 'Golden hour' },
    ]);
    expect(changed).toEqual([
      { imageId: ids[2], name: 'Golden hour', wanted: 'Golden hour' },
      { imageId: ids[0], name: 'Golden hour-2', wanted: 'Golden hour' },
    ]);
    expect(await namesIn(kyoto)).toEqual(['Golden hour', 'Golden hour-2', 'temple']);
    expect(await namesIn(max.uploadsGalleryId)).toEqual(['beach', 'sunset', 'temple']);
  });

  it("ignores images outside the batch and won't load someone else's batch", async () => {
    const { max, ana, kyoto, ids } = await setup();
    const { batch: first } = await addFromUploads(db, max.id, kyoto, [ids[0]!]);
    await addFromUploads(db, max.id, kyoto, [ids[1]!]);
    expect(await nameAdded(db, max.id, kyoto, first!, [{ imageId: ids[1]!, name: 'sneaky' }])).toEqual([]);
    expect(await namesIn(kyoto)).toEqual(['beach', 'temple']);
    await expect(addedBatch(db, ana.id, kyoto, first!)).rejects.toBeInstanceOf(Denied);
    await expect(addedBatch(db, max.id, kyoto, 'not-a-batch')).rejects.toBeInstanceOf(Denied);
  });

  it('forgets entries removed since they were added, even if they were added again', async () => {
    const { max, kyoto, ids } = await setup();
    const { batch } = await addFromUploads(db, max.id, kyoto, [ids[0]!]);
    await db.delete(galleryImages).where(and(eq(galleryImages.galleryId, kyoto), eq(galleryImages.imageId, ids[0]!)));
    await expect(addedBatch(db, max.id, kyoto, batch!)).rejects.toBeInstanceOf(Denied);
    await addFromUploads(db, max.id, kyoto, [ids[0]!]);
    await expect(nameAdded(db, max.id, kyoto, batch!, [{ imageId: ids[0]!, name: 'stale' }])).rejects.toBeInstanceOf(Denied);
    expect(await namesIn(kyoto)).toEqual(['beach']);
  });
});

describe('picker helpers', () => {
  it('pages My uploads without what a gallery already holds, and knows which galleries can still take one', async () => {
    const { max, kyoto, ids } = await setup();
    const { id: osaka } = await createGallery(db, max.id, 'Osaka');
    await addFromUploads(db, max.id, kyoto, [ids[0]!]);
    const all = await galleryPage(db, max.uploadsGalleryId, 1, 'newest');
    const notInKyoto = await galleryPage(db, max.uploadsGalleryId, 1, 'newest', { notInGalleryId: kyoto });
    expect(notInKyoto.total).toBe(all.total - 1);
    expect(notInKyoto.entries.map((e) => e.imageId)).toEqual(all.entries.map((e) => e.imageId).filter((id) => id !== ids[0]));
    expect((await addTargets(db, max.id, ids[0]!)).map((t) => t.name)).toEqual(['Osaka']);
    expect((await addTargets(db, max.id, ids[1]!)).map((t) => t.id).sort()).toEqual([kyoto, osaka].sort());
    expect(await uploadsGalleryId(db, max.id)).toBe(max.uploadsGalleryId);
  });

  it('still offers older galleries when the most recent ones all hold the image', async () => {
    const { max, ids } = await setup();
    const { id: oldest } = await createGallery(db, max.id, 'Oldest');
    for (let i = 0; i < 50; i++) {
      const { id } = await createGallery(db, max.id, `Recent ${i}`);
      await placeImages(db, id, max.id, [{ imageId: ids[0]!, name: 'beach' }]);
    }
    const targets = await addTargets(db, max.id, ids[0]!);
    expect(targets.map((t) => t.id)).toContain(oldest);
    expect(targets.some((t) => t.name.startsWith('Recent'))).toBe(false);
  });
});

describe('ownStoredImages', () => {
  it("lists the user's images in a storage message in upload order, and nothing for anyone else's", async () => {
    const max = await user(db, 'Max');
    const sam = await user(db, 'Sam');
    const first = await image(db, max.id);
    const second = await image(db, max.id);
    const deleting = await image(db, max.id);
    const elsewhere = await image(db, max.id);
    const samsOwn = await image(db, sam.id);
    const inMessage = (id: string, message = 'm1') =>
      db.update(images).set({ storageChannelId: 'c1', messageId: message }).where(eq(images.id, id));
    for (const id of [second, first, deleting]) await inMessage(id);
    await inMessage(elsewhere, 'm2');
    await inMessage(samsOwn, 'm3');
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, deleting));

    expect(await ownStoredImages(db, max.id, 'c1', 'm1')).toEqual([first, second]);
    expect(await ownStoredImages(db, max.id, 'c1', 'm3')).toEqual([]);
    expect(await ownStoredImages(db, sam.id, 'c1', 'm3')).toEqual([samsOwn]);
    expect(await ownStoredImages(db, max.id, 'other-channel', 'm1')).toEqual([]);
  });
});
