import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DELETE_FILE, enqueueJob } from '../../src/core/deletes.js';
import { forgetChannel, forgetGuild, forgetMessages } from '../../src/core/integrity.js';
import { getStorage, useChannelStorage } from '../../src/core/storage.js';
import { galleryImages, images, jobs } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

/** An image stored in a server channel, entered in its uploader's My uploads. */
async function stored(owner: { id: string; uploadsGalleryId: string }, at: { channel: string; guild: string | null; message: string }) {
  const id = await image(db, owner.id);
  await db
    .update(images)
    .set({ storageChannelId: at.channel, storageGuildId: at.guild, messageId: at.message })
    .where(eq(images.id, id));
  await db.insert(galleryImages).values({ galleryId: owner.uploadsGalleryId, imageId: id, name: id, addedBy: owner.id });
  return id;
}

const imageIds = async () => (await db.select({ id: images.id }).from(images)).map((r) => r.id).sort();
const entryIds = async () => (await db.select({ id: galleryImages.imageId }).from(galleryImages)).map((r) => r.id).sort();

describe('integrity', () => {
  it('forgets the images of deleted storage messages, with their entries and queued removals', async () => {
    const max = await user(db, 'Max');
    const a = await stored(max, { channel: 'c1', guild: 'g1', message: 'm1' });
    const b = await stored(max, { channel: 'c1', guild: 'g1', message: 'm1' });
    const c = await stored(max, { channel: 'c1', guild: 'g1', message: 'm2' });
    const otherChannel = await stored(max, { channel: 'c2', guild: 'g1', message: 'm1' });
    await enqueueJob(db, DELETE_FILE, { imageId: a });
    await enqueueJob(db, DELETE_FILE, { imageId: c });

    expect((await forgetMessages(db, 'c1', ['m1'])).sort()).toEqual([a, b].sort());
    expect(await imageIds()).toEqual([c, otherChannel].sort());
    expect(await entryIds()).toEqual([c, otherChannel].sort());
    expect((await db.select({ payload: jobs.payload }).from(jobs)).map((j) => j.payload)).toEqual([{ imageId: c }]);
    expect(await forgetMessages(db, 'c1', [])).toEqual([]);
  });

  it('forgets a deleted channel and moves its users back to DMs', async () => {
    const max = await user(db, 'Max');
    const ada = await user(db, 'Ada');
    await stored(max, { channel: 'c1', guild: 'g1', message: 'm1' });
    const kept = await stored(ada, { channel: 'c2', guild: 'g1', message: 'm2' });
    await useChannelStorage(db, max.id, 'c1', 'g1');
    await useChannelStorage(db, ada.id, 'c2', 'g1');

    await forgetChannel(db, 'c1');
    expect(await imageIds()).toEqual([kept]);
    expect(await getStorage(db, max.id)).toEqual({ kind: 'dm' });
    expect(await getStorage(db, ada.id)).toEqual({ kind: 'channel', channelId: 'c2', guildId: 'g1' });
  });

  it("forgets a server the bot left by each image's server, not its uploader's current storage", async () => {
    const max = await user(db, 'Max');
    const ada = await user(db, 'Ada');
    const inG1 = await stored(max, { channel: 'c1', guild: 'g1', message: 'm1' });
    const inDm = await stored(max, { channel: 'dm', guild: null, message: 'm2' });
    const inG2 = await stored(ada, { channel: 'c3', guild: 'g2', message: 'm3' });
    await useChannelStorage(db, max.id, 'c3', 'g2');
    await useChannelStorage(db, ada.id, 'c1', 'g1');

    expect(await forgetGuild(db, 'g1')).toEqual([inG1]);
    expect(await imageIds()).toEqual([inDm, inG2].sort());
    expect(await getStorage(db, max.id)).toEqual({ kind: 'channel', channelId: 'c3', guildId: 'g2' });
    expect(await getStorage(db, ada.id)).toEqual({ kind: 'dm' });
  });
});
