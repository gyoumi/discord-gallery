import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { addFromUploads, nameAdded } from '../../src/core/add.js';
import { placeImages, removeEntry } from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { createGallery } from '../../src/core/galleries.js';
import { invite, leaveGallery, respondToInvite } from '../../src/core/sharing.js';
import {
  nameUpload, newImageId, recordUpload, requireUploadTargets, updateScanFlags, uploadBatch, uploadTargets, type PostedImage,
} from '../../src/core/uploads.js';
import { clearAvatarEmoji, leastRecentEmojiUser, needsAvatarEmoji, setAvatarEmoji, upsertUser } from '../../src/core/users.js';
import { galleryImages, images } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

/** Each file gets its own sha256 unless one is given: matching sha256 values mean the same stored bytes. */
function posted(originalFilename: string, extra: Partial<PostedImage> = {}): PostedImage {
  const id = newImageId();
  return {
    id,
    attachmentId: `att-${id}`,
    filename: `${id}.jpg`,
    originalFilename,
    mime: 'image/jpeg',
    size: 100,
    width: 4,
    height: 3,
    sha256: createHash('sha256').update(id).digest('hex'),
    scanFlags: 0,
    takenAt: null,
    takenAtOffset: null,
    gpsLat: null,
    gpsLon: null,
    ...extra,
  };
}

async function names(galleryId: string) {
  const rows = await db
    .select({ imageId: galleryImages.imageId, name: galleryImages.name, caption: galleryImages.caption })
    .from(galleryImages)
    .where(eq(galleryImages.galleryId, galleryId));
  return new Map(rows.map((r) => [r.imageId, r]));
}

async function scene() {
  const olive = await user(db, 'Olive');
  const max = await user(db, 'Max');
  const kyoto = await createGallery(db, olive.id, 'Kyoto');
  const osaka = await createGallery(db, olive.id, 'Osaka');
  await invite(db, olive.id, kyoto.id, { id: max.id, displayName: 'Max', avatarHash: null });
  await respondToInvite(db, max.id, kyoto.id, true);
  return { olive, max, kyoto, osaka };
}

const upload = (uploaderId: string, files: PostedImage[], galleryIds: string[] = [], caption: string | null = null) =>
  recordUpload(db, {
    uploaderId,
    storageChannelId: 'dm-1',
    storageGuildId: null,
    messageId: `msg-${files[0]!.id}`,
    images: files,
    galleryIds,
    caption,
  });

describe('uploadTargets', () => {
  it('lists shared galleries the user is in, most recently used first, filtered by name', async () => {
    const { olive, max, kyoto, osaka } = await scene();
    expect((await uploadTargets(db, olive.id)).map((g) => g.name)).toEqual(['Osaka', 'Kyoto']);
    await placeImages(db, kyoto.id, olive.id, [{ imageId: await image(db, olive.id), name: 'a' }]);
    expect((await uploadTargets(db, olive.id)).map((g) => g.id)).toEqual([kyoto.id, osaka.id]);
    expect((await uploadTargets(db, olive.id, 'osa')).map((g) => g.id)).toEqual([osaka.id]);
    expect((await uploadTargets(db, olive.id, '%')).map((g) => g.id)).toEqual([]);
    expect((await uploadTargets(db, max.id)).map((g) => g.id)).toEqual([kyoto.id]);
  });

  it('refuses galleries the uploader is not in before anything is posted', async () => {
    const { max, kyoto, osaka } = await scene();
    expect((await requireUploadTargets(db, max.id, [kyoto.id, kyoto.id])).map((a) => a.gallery.id)).toEqual([kyoto.id]);
    await expect(requireUploadTargets(db, max.id, [kyoto.id, osaka.id])).rejects.toThrow(Denied);
  });

  it('accepts My uploads but never lists it as an extra target', async () => {
    const { olive } = await scene();
    expect(await requireUploadTargets(db, olive.id, [olive.uploadsGalleryId])).toEqual([]);
  });
});

describe('recordUpload', () => {
  it('records images and files them in My uploads and each chosen gallery with the caption', async () => {
    const { olive, kyoto, osaka } = await scene();
    const a = posted('Temple.HEIC', { takenAt: '2026:11:14 17:42:03', gpsLat: 35.04, gpsLon: 135.73 });
    const b = posted('image0.jpg', { takenAt: '2026:11:14 18:05:00' });
    const result = await upload(olive.id, [a, b], [kyoto.id, osaka.id], 'Golden hour');

    expect(result.uploads.map((p) => p.name)).toEqual(['Temple', '2026-11-14 18.05']);
    expect(result.galleries.map((g) => g.name)).toEqual(['Kyoto', 'Osaka']);
    for (const galleryId of [olive.uploadsGalleryId, kyoto.id, osaka.id]) {
      expect((await names(galleryId)).get(a.id)).toEqual({ imageId: a.id, name: 'Temple', caption: 'Golden hour' });
    }
    const [row] = await db.select().from(images).where(eq(images.id, a.id));
    expect(row).toMatchObject({ uploaderId: olive.id, messageId: `msg-${a.id}`, gpsLat: 35.04, storageGuildId: null });
    expect(row!.takenAt!.toISOString()).toBe('2026-11-14T17:42:03.000Z');
  });

  it('uses a name given for a file instead of one from its filename', async () => {
    const { olive, kyoto } = await scene();
    const parts = [posted('walk.mp4', { name: 'walk (part 1 of 2)' }), posted('walk.mp4', { name: 'walk (part 2 of 2)' })];
    const result = await upload(olive.id, parts, [kyoto.id]);
    expect(result.uploads.map((p) => p.name), 'names in My uploads for two parts of walk.mp4').toEqual(['walk (part 1 of 2)', 'walk (part 2 of 2)']);
    expect([...(await names(kyoto.id)).values()].map((r) => r.name).sort(), 'names in Kyoto').toEqual(['walk (part 1 of 2)', 'walk (part 2 of 2)']);
  });

  it('suffixes clashing names per gallery', async () => {
    const { olive, kyoto } = await scene();
    await upload(olive.id, [posted('beach.jpg')], [kyoto.id]);
    const second = await upload(olive.id, [posted('beach.png'), posted('Beach.webp')], [kyoto.id]);
    expect(second.uploads.map((p) => p.name)).toEqual(['beach-2', 'Beach-3']);
  });

  it('skips a gallery the uploader left while files were posting', async () => {
    const { olive, max, kyoto } = await scene();
    await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: false });
    const result = await upload(max.id, [posted('x.jpg')], [kyoto.id]);
    expect(result.skipped).toEqual(['Kyoto']);
    expect(result.uploads).toHaveLength(1);
    expect((await names(kyoto.id)).size).toBe(0);
  });

  it('lets two uploaders pick the same galleries in opposite orders without deadlocking', async () => {
    const { olive, max, kyoto, osaka } = await scene();
    await invite(db, olive.id, osaka.id, { id: max.id, displayName: 'Max', avatarHash: null });
    await respondToInvite(db, max.id, osaka.id, true);
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        i % 2
          ? upload(olive.id, [posted(`p${i}.jpg`)], [kyoto.id, osaka.id])
          : upload(max.id, [posted(`p${i}.jpg`)], [osaka.id, kyoto.id]),
      ),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect((await names(kyoto.id)).size).toBe(6);
    expect(results.map((r) => r.status === 'fulfilled' && r.value.galleries.map((g) => g.name))).toEqual(
      Array.from({ length: 6 }, (_, i) => (i % 2 ? ['Kyoto', 'Osaka'] : ['Osaka', 'Kyoto'])),
    );
  });
});

describe('naming step', () => {
  it('loads the batch for its uploader only, in upload order', async () => {
    const { olive, max } = await scene();
    const files = [posted('one.jpg'), posted('two.jpg')];
    await upload(olive.id, files);
    expect(await uploadBatch(db, olive.id, `msg-${files[0]!.id}`)).toEqual([
      { id: files[0]!.id, originalFilename: 'one.jpg', name: 'one', mime: 'image/jpeg' },
      { id: files[1]!.id, originalFilename: 'two.jpg', name: 'two', mime: 'image/jpeg' },
    ]);
    await expect(uploadBatch(db, max.id, `msg-${files[0]!.id}`)).rejects.toThrow(Denied);
  });

  it('writes each name to every entry the upload created and reports galleries where it differs', async () => {
    const { olive, kyoto, osaka } = await scene();
    await upload(olive.id, [posted('sunset.jpg')], [kyoto.id]);
    const file = posted('IMG_0042.jpg');
    await upload(olive.id, [file], [kyoto.id, osaka.id]);

    const [named] = await nameUpload(db, olive.id, `msg-${file.id}`, [{ imageId: file.id, name: 'Sunset' }]);
    expect(named).toEqual({ imageId: file.id, name: 'Sunset-2', differs: [{ gallery: 'Osaka', name: 'Sunset' }] });
    expect((await names(kyoto.id)).get(file.id)!.name).toBe('Sunset-2');
    expect((await names(osaka.id)).get(file.id)!.name).toBe('Sunset');
  });

  it("leaves entries added later with /add alone, even after a remove and re-add, keeping their gallery's name", async () => {
    const { olive, kyoto, osaka } = await scene();
    const file = posted('IMG_5.jpg');
    await upload(olive.id, [file], [kyoto.id]);
    const added = await addFromUploads(db, olive.id, osaka.id, [file.id]);
    await nameAdded(db, olive.id, osaka.id, added.batch!, [{ imageId: file.id, name: 'Castle' }]);
    await removeEntry(db, olive.id, kyoto.id, file.id);
    await addFromUploads(db, olive.id, kyoto.id, [file.id]);

    const [named] = await nameUpload(db, olive.id, `msg-${file.id}`, [{ imageId: file.id, name: 'Sunset' }]);
    expect(named).toEqual({ imageId: file.id, name: 'Sunset', differs: [] });
    expect((await names(olive.uploadsGalleryId)).get(file.id)!.name).toBe('Sunset');
    expect((await names(osaka.id)).get(file.id)!.name).toBe('Castle');
    expect((await names(kyoto.id)).get(file.id)!.name).toBe('IMG_5');
  });

  it('applies concurrent naming submissions one at a time, so every gallery ends up with the same name', async () => {
    const { olive, kyoto, osaka } = await scene();
    const file = posted('IMG_9.jpg');
    await upload(olive.id, [file], [kyoto.id, osaka.id]);
    const submissions = ['Lantern', 'Bridge', 'Lantern', 'Bridge'].map((name) =>
      nameUpload(db, olive.id, `msg-${file.id}`, [{ imageId: file.id, name }]),
    );
    expect((await Promise.allSettled(submissions)).filter((r) => r.status === 'rejected')).toEqual([]);
    const final = await Promise.all([olive.uploadsGalleryId, kyoto.id, osaka.id].map(async (g) => (await names(g)).get(file.id)!.name));
    expect(new Set(final).size).toBe(1);
  });

  it('reports a gallery whose name differs from the global name', async () => {
    const { olive, kyoto } = await scene();
    await upload(olive.id, [posted('Pagoda.jpg')], [kyoto.id]);
    await db.delete(galleryImages).where(eq(galleryImages.galleryId, olive.uploadsGalleryId));
    const file = posted('IMG_1.jpg');
    await upload(olive.id, [file], [kyoto.id]);
    const [named] = await nameUpload(db, olive.id, `msg-${file.id}`, [{ imageId: file.id, name: 'Pagoda' }]);
    expect(named).toEqual({ imageId: file.id, name: 'Pagoda', differs: [{ gallery: 'Kyoto', name: 'Pagoda-2' }] });
  });

  it("keeps the old name in galleries the uploader has left, and refuses other people's uploads", async () => {
    const { olive, max, kyoto } = await scene();
    const file = posted('IMG_7.jpg');
    await upload(max.id, [file], [kyoto.id]);
    await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: false });

    const [named] = await nameUpload(db, max.id, `msg-${file.id}`, [{ imageId: file.id, name: 'Shrine' }]);
    expect(named!.name).toBe('Shrine');
    expect((await names(kyoto.id)).get(file.id)!.name).toBe('IMG_7');
    await expect(nameUpload(db, olive.id, `msg-${file.id}`, [{ imageId: file.id, name: 'Mine' }])).rejects.toThrow(Denied);
  });

  it('refuses image IDs from a different upload', async () => {
    const { olive } = await scene();
    const a = posted('a.jpg');
    const b = posted('b.jpg');
    await upload(olive.id, [a]);
    await upload(olive.id, [b]);
    await expect(nameUpload(db, olive.id, `msg-${a.id}`, [{ imageId: b.id, name: 'x' }])).rejects.toThrow(Denied);
  });
});

describe('scan flags and avatar emoji', () => {
  it('adds scan flags by attachment, and a stale snapshot never clears them', async () => {
    const { olive } = await scene();
    const file = posted('x.jpg');
    await upload(olive.id, [file]);
    const message = { channelId: 'dm-1', messageId: `msg-${file.id}` };
    const flagsOf = async () =>
      (await db.select({ scanFlags: images.scanFlags }).from(images).where(eq(images.id, file.id)))[0]!.scanFlags;
    const flag = (scanFlags: number, at = message) => updateScanFlags(db, at, [{ attachmentId: file.attachmentId, scanFlags }]);
    expect(await flag(16, { ...message, channelId: 'other' })).toEqual([]);
    expect(await flagsOf()).toBe(0);
    expect(await flag(16)).toEqual([file.id]);
    expect(await flag(16)).toEqual([]);
    expect(await flag(0)).toEqual([]);
    expect(await flag(32)).toEqual([file.id]);
    expect(await flagsOf()).toBe(48);
  });

  it('marks the emoji stale until made, and again when the avatar changes', async () => {
    const { olive } = await scene();
    expect(await needsAvatarEmoji(db, olive.id)).toBe(true);
    await setAvatarEmoji(db, olive.id, 'emoji-1', null);
    expect(await needsAvatarEmoji(db, olive.id)).toBe(false);
    await upsertUser(db, { id: olive.id, displayName: 'Olive', avatarHash: 'abc' });
    expect(await needsAvatarEmoji(db, olive.id)).toBe(true);
    await setAvatarEmoji(db, olive.id, 'emoji-2', 'abc');
    expect(await needsAvatarEmoji(db, olive.id)).toBe(false);
    await clearAvatarEmoji(db, olive.id);
    expect(await needsAvatarEmoji(db, olive.id)).toBe(true);
  });

  it('clears only the given emoji, keeping one made meanwhile', async () => {
    const { olive } = await scene();
    await setAvatarEmoji(db, olive.id, 'emoji-new', null);
    expect(await clearAvatarEmoji(db, olive.id, 'emoji-old'), 'clearing a replaced emoji').toBe(false);
    expect(await needsAvatarEmoji(db, olive.id), 'after clearing a replaced emoji').toBe(false);
    expect(await clearAvatarEmoji(db, olive.id, 'emoji-new'), 'clearing the current emoji').toBe(true);
    expect(await needsAvatarEmoji(db, olive.id), 'after clearing the current emoji').toBe(true);
    expect(await clearAvatarEmoji(db, olive.id, 'emoji-new'), 'a second clear of the same emoji loses the claim').toBe(false);
  });

  it('picks the emoji to remove at the cap: whoever uploaded least recently, never the uploader', async () => {
    const ana = await user(db, 'Ana');
    const ben = await user(db, 'Ben');
    const cat = await user(db, 'Cat');
    const dan = await user(db, 'Dan');
    const eve = await user(db, 'Eve');
    const uploadedAt = async (uploader: string, at: string) => {
      const id = await image(db, uploader);
      await db.update(images).set({ createdAt: new Date(at) }).where(eq(images.id, id));
    };
    await uploadedAt(ana.id, '2026-01-01');
    await uploadedAt(ana.id, '2026-06-01');
    await uploadedAt(ben.id, '2026-03-01');
    await uploadedAt(cat.id, '2026-02-01');
    for (const u of [ana, ben, dan]) await setAvatarEmoji(db, u.id, `emoji-${u.name}`, null);

    expect(await leastRecentEmojiUser(db, eve.id), 'Dan never uploaded; Cat has no emoji').toEqual({ userId: dan.id, emojiId: 'emoji-Dan' });
    await clearAvatarEmoji(db, dan.id);
    expect(await leastRecentEmojiUser(db, eve.id), "Ben's last upload (March) is older than Ana's (June)").toEqual({ userId: ben.id, emojiId: 'emoji-Ben' });
    expect(await leastRecentEmojiUser(db, ben.id), 'Ben is the one uploading').toEqual({ userId: ana.id, emojiId: 'emoji-Ana' });
    await clearAvatarEmoji(db, ana.id);
    expect(await leastRecentEmojiUser(db, ben.id), 'nobody else has an emoji').toBeNull();
  });
});
