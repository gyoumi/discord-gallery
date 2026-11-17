import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { countEntries, imageGalleries, searchEntries } from '../../src/core/browse.js';
import {
  claimJob,
  completeJob,
  enqueueJob,
  finishDelete,
  pendingDelete,
  retryJob,
  startDelete,
  unlockJobs,
} from '../../src/core/deletes.js';
import { placeImages } from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { createGallery } from '../../src/core/galleries.js';
import { invite, respondToInvite } from '../../src/core/sharing.js';
import { galleryImages, images, jobs } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

/** Max owns Kyoto and shares it with Ana; each has uploads only they can see. */
async function setup() {
  const max = await user(db, 'max');
  const ana = await user(db, 'ana');
  const { id: kyoto } = await createGallery(db, max.id, 'Kyoto');
  await invite(db, max.id, kyoto, { id: ana.id, displayName: 'ana', avatarHash: null });
  await respondToInvite(db, ana.id, kyoto, true);
  const temple = await image(db, max.id);
  await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: temple, name: 'Temple gate' }]);
  await placeImages(db, kyoto, max.id, [{ imageId: temple, name: 'Golden temple' }]);
  const secret = await image(db, max.id);
  await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: secret, name: 'Temple at night' }]);
  return { max, ana, kyoto, temple, secret };
}

describe('searchEntries', () => {
  it("finds entries in galleries the user can open, never someone else's uploads", async () => {
    const { max, ana, kyoto, temple, secret } = await setup();
    const forAna = await searchEntries(db, ana.id, 'temple');
    expect(forAna).toEqual([
      { galleryId: kyoto, galleryName: 'Kyoto', galleryKind: 'shared', imageId: temple, name: 'Golden temple', uploaderName: 'max' },
    ]);
    const forMax = (await searchEntries(db, max.id, 'temple')).map((m) => [m.name, m.imageId]);
    expect(forMax).toHaveLength(3);
    // Prefix matches first, then whatever matches inside the name.
    expect(forMax.slice(0, 2).map(([name]) => name).sort()).toEqual(['Temple at night', 'Temple gate']);
    expect(forMax[2]).toEqual(['Golden temple', temple]);
    expect(forMax.map(([, id]) => id)).toContain(secret);
  });

  it('treats % and _ literally, lists recent entries for an empty query, and skips images being deleted', async () => {
    const { max, temple } = await setup();
    expect(await searchEntries(db, max.id, '%')).toEqual([]);
    expect(await searchEntries(db, max.id, '_')).toEqual([]);
    expect(await searchEntries(db, max.id, '')).toHaveLength(3);
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, temple));
    expect((await searchEntries(db, max.id, 'temple')).map((m) => m.name)).toEqual(['Temple at night']);
  });
});

describe('imageGalleries', () => {
  it('names the galleries the viewer can open, My uploads first', async () => {
    const { max, ana, temple } = await setup();
    expect(await imageGalleries(db, max.id, temple)).toEqual(['My uploads', 'Kyoto']);
    expect(await imageGalleries(db, ana.id, temple)).toEqual(['Kyoto']);
    expect(await countEntries(db, temple)).toBe(2);
  });
});

describe('deleting an image', () => {
  it('is uploader only, hides the image at once, and removes every entry when finished', async () => {
    const { max, ana, temple } = await setup();
    await expect(startDelete(db, ana.id, temple)).rejects.toBeInstanceOf(Denied);
    expect(await startDelete(db, max.id, temple)).toMatchObject({ imageId: temple, uploaderId: max.id, messageId: `msg-${temple}` });
    await expect(startDelete(db, max.id, temple)).rejects.toBeInstanceOf(Denied);
    expect(await searchEntries(db, ana.id, 'temple')).toEqual([]);
    await finishDelete(db, temple);
    expect(await db.select().from(images).where(eq(images.id, temple))).toEqual([]);
    expect(await db.select().from(galleryImages).where(eq(galleryImages.imageId, temple))).toEqual([]);
    expect(await pendingDelete(db, temple)).toBeNull();
  });

  it('keeps the live attachments that share its storage message', async () => {
    const { max, temple, secret } = await setup();
    const third = await image(db, max.id);
    await db.update(images).set({ messageId: 'shared-msg' }).where(inArray(images.id, [temple, secret, third]));
    await startDelete(db, max.id, temple);
    await startDelete(db, max.id, third);
    expect(await pendingDelete(db, temple)).toEqual({
      uploaderId: max.id,
      storageChannelId: 'dm-channel',
      messageId: 'shared-msg',
      keptAttachmentIds: [`att-${secret}`],
    });
  });

  it('only finishes images marked for deletion', async () => {
    const { temple } = await setup();
    await finishDelete(db, temple);
    expect(await db.select({ id: images.id }).from(images).where(eq(images.id, temple))).toHaveLength(1);
  });
});

describe('job queue', () => {
  it('hands out due jobs once, retries later, and unlocks after a restart', async () => {
    await enqueueJob(db, 'delete-file', { imageId: 'a' });
    await enqueueJob(db, 'delete-file', { imageId: 'later' }, 60_000);
    const job = await claimJob(db);
    expect(job).toMatchObject({ kind: 'delete-file', payload: { imageId: 'a' }, attempts: 1 });
    expect(await claimJob(db)).toBeNull();

    await retryJob(db, job!.id, 'Discord said no', 0);
    const again = await claimJob(db);
    expect(again).toMatchObject({ id: job!.id, attempts: 2 });
    const [row] = await db.select().from(jobs).where(eq(jobs.id, job!.id));
    expect(row!.lastError).toBe('Discord said no');

    await unlockJobs(db);
    expect(await claimJob(db)).toMatchObject({ id: job!.id, attempts: 3 });
    await completeJob(db, job!.id);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });
});
