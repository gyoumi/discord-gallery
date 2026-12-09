/*
 * Don't store or file the same photo twice: the core queries (spec: dedup-spec.md, "Core").
 *
 * Shapes these tests expect, from src/core/uploads.ts:
 *   findOwnRepeats(ex, uploaderId, sha256s): Promise<Map<sha256, { imageId: string; name: string }>>
 *   RecordedUpload.alreadyIn: { galleryId: string; gallery: string; image: number; byId: string; by: string }[]
 *     (`image` indexes `upload.images`; `by` is users.display_name of gallery_images.added_by)
 *   reuseImages(ex, { uploaderId, imageIds, galleryIds, caption }): Promise<{
 *     reused: { imageId: string; name: string; addedTo: string[] }[];
 *     alreadyIn: { galleryId: string; gallery: string; imageId: string; byId: string; by: string }[];
 *     skipped: string[];   // gallery names, each listed once per call
 *     missing: string[];   // input image ids not found as the uploader's own status='ok' image (deleted meanwhile)
 *   }>
 */
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { startDelete } from '../../src/core/deletes.js';
import { createGallery } from '../../src/core/galleries.js';
import { invite, leaveGallery, respondToInvite } from '../../src/core/sharing.js';
import { findOwnRepeats, newImageId, recordUpload, reuseImages, type PostedImage } from '../../src/core/uploads.js';
import { galleryImages, images } from '../../src/db/schema.js';
import { user, useTestDb } from './helpers.js';

const db = useTestDb();

/** The sha256 of a tag, standing in for the stored bytes of one photo: equal tags mean the same photo. */
const sha = (tag: string) => createHash('sha256').update(tag).digest('hex');

function posted(originalFilename: string, tag: string): PostedImage {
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
    sha256: sha(tag),
    scanFlags: 0,
    takenAt: null,
    takenAtOffset: null,
    gpsLat: null,
    gpsLon: null,
  };
}

/** Olive owns Kyoto (Max is a member) and Osaka (only Olive). */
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

async function entries(galleryId: string) {
  const rows = await db
    .select({ imageId: galleryImages.imageId, name: galleryImages.name, caption: galleryImages.caption, addedBy: galleryImages.addedBy })
    .from(galleryImages)
    .where(eq(galleryImages.galleryId, galleryId));
  return new Map(rows.map((r) => [r.imageId, { name: r.name, caption: r.caption, addedBy: r.addedBy }]));
}

const imageCount = async () => (await db.select({ id: images.id }).from(images)).length;
const markDeleting = (imageId: string) => db.update(images).set({ status: 'deleting' }).where(eq(images.id, imageId));

describe('findOwnRepeats', () => {
  it("returns the uploader's own image for a matching sha256, with its global (My uploads) name", async () => {
    const { olive, max, kyoto } = await scene();
    await upload(max.id, [posted('Temple.png', 'max temple')], [kyoto.id]);
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple], [kyoto.id]);
    // Olive's entry is "Temple-2" in Kyoto (Max's Temple was there first) but "Temple" in My uploads.
    expect((await entries(kyoto.id)).get(temple.id)?.name, 'setup: the Kyoto entry name differs from the global name').toBe('Temple-2');

    const found = await findOwnRepeats(db, olive.id, [sha('temple')]);
    expect(
      Object.fromEntries(found),
      "Olive uploaded Temple.jpg (global name 'Temple', 'Temple-2' in Kyoto); findOwnRepeats(olive, [its sha256]) should map that sha256 to { imageId, name: 'Temple' }",
    ).toEqual({ [sha('temple')]: { imageId: temple.id, name: 'Temple' } });
  });

  it("ignores other users' images, images being deleted, and values nobody uploaded", async () => {
    const { olive, max } = await scene();
    await upload(max.id, [posted('max.jpg', 'max')]);
    const gone = posted('gone.jpg', 'gone');
    await upload(olive.id, [gone]);
    await markDeleting(gone.id);

    const found = await findOwnRepeats(db, olive.id, [sha('max'), sha('gone'), sha('never uploaded')]);
    expect(
      Object.fromEntries(found),
      "findOwnRepeats(olive, [Max's sha256, Olive's status='deleting' image's sha256, an unknown sha256]) should be an empty Map: only the uploader's own status='ok' images count",
    ).toEqual({});
    expect(Object.fromEntries(await findOwnRepeats(db, olive.id, [])), 'findOwnRepeats with no sha256 values returns an empty Map').toEqual({});
  });

  it('uses the oldest match by created_at, then by image id', async () => {
    const { olive } = await scene();
    const first = posted('first.jpg', 'same');
    const second = posted('second.jpg', 'same');
    await upload(olive.id, [first]);
    await upload(olive.id, [second]);

    await db.update(images).set({ createdAt: sql`now() + interval '1 hour'` }).where(eq(images.id, first.id));
    expect(
      (await findOwnRepeats(db, olive.id, [sha('same')])).get(sha('same')),
      "two of Olive's images share a sha256 and 'second' has the older created_at: findOwnRepeats should pick 'second'",
    ).toEqual({ imageId: second.id, name: 'second' });

    await db.update(images).set({ createdAt: new Date('2026-01-01T00:00:00Z') }).where(eq(images.uploaderId, olive.id));
    expect(
      (await findOwnRepeats(db, olive.id, [sha('same')])).get(sha('same')),
      "two of Olive's images share a sha256 and the same created_at: findOwnRepeats should pick the lower image id ('first')",
    ).toEqual({ imageId: first.id, name: 'first' });
  });
});

describe('recordUpload with content already in a gallery', () => {
  it('skips only the gallery that already holds the same sha256 from another member, and reports who added it', async () => {
    const { olive, max, kyoto, osaka } = await scene();
    await upload(max.id, [posted('max.jpg', 'shared')], [kyoto.id]);
    const x = posted('x.jpg', 'x');
    const y = posted('y.jpg', 'shared');
    const result = await upload(olive.id, [x, y], [kyoto.id, osaka.id], 'Caption');

    expect(
      result.alreadyIn,
      "Olive uploads [x, y] to Kyoto and Osaka; Kyoto already has Max's image with y's sha256: alreadyIn should be exactly [{ Kyoto, image 1 (y), by Max }]",
    ).toEqual([{ galleryId: kyoto.id, gallery: 'Kyoto', image: 1, byId: max.id, by: 'Max' }]);
    const inKyoto = await entries(kyoto.id);
    expect([inKyoto.has(x.id), inKyoto.has(y.id)], 'Kyoto gets x but not y (y has the same content as an entry already there): [x in Kyoto, y in Kyoto]').toEqual([true, false]);
    const inOsaka = await entries(osaka.id);
    expect([inOsaka.has(x.id), inOsaka.has(y.id)], 'Osaka (no copy of y there) still gets both x and y').toEqual([true, true]);
    const mine = await entries(olive.uploadsGalleryId);
    expect([mine.has(x.id), mine.has(y.id)], "Olive's My uploads still gets both x and y").toEqual([true, true]);
    expect(result.uploads.map((p) => p.name), 'result.uploads still lists both files with their global names').toEqual(['x', 'y']);
    expect(result.galleries.map((g) => g.name), 'Kyoto (x was placed) and Osaka are both in result.galleries').toEqual(['Kyoto', 'Osaka']);
  });

  it('leaves a gallery where nothing was placed out of result.galleries', async () => {
    const { olive, max, kyoto, osaka } = await scene();
    await upload(max.id, [posted('max.jpg', 'shared')], [kyoto.id]);
    const y = posted('y.jpg', 'shared');
    const result = await upload(olive.id, [y], [kyoto.id, osaka.id]);

    expect(
      result.galleries.map((g) => g.name),
      "Olive uploads only y to Kyoto and Osaka; Kyoto already has Max's copy of y, so nothing is placed there and result.galleries should list only Osaka",
    ).toEqual(['Osaka']);
    expect(result.alreadyIn, 'alreadyIn reports the Kyoto skip for image 0, added by Max').toEqual([
      { galleryId: kyoto.id, gallery: 'Kyoto', image: 0, byId: max.id, by: 'Max' },
    ]);
    expect((await entries(olive.uploadsGalleryId)).has(y.id), "y is still in Olive's My uploads").toBe(true);
    expect(result.skipped, 'a content skip is not a lost-access skip: result.skipped stays empty').toEqual([]);
  });

  it('ignores a same-content image that is being deleted, and reports nothing for an ordinary upload', async () => {
    const { olive, max, kyoto } = await scene();
    const old = posted('max.jpg', 'shared');
    await upload(max.id, [old], [kyoto.id]);
    await markDeleting(old.id);
    const y = posted('y.jpg', 'shared');
    const result = await upload(olive.id, [y], [kyoto.id]);

    expect(result.alreadyIn, "Kyoto's only same-content image has status 'deleting', so it doesn't count: alreadyIn should be []").toEqual([]);
    expect((await entries(kyoto.id)).has(y.id), "y is placed in Kyoto despite the 'deleting' image with the same sha256").toBe(true);
    expect(result.galleries.map((g) => g.name), 'Kyoto is in result.galleries').toEqual(['Kyoto']);
  });

  it('places only the first of two same-sha256 images in one upload (like split video parts) in a shared gallery', async () => {
    const { olive, kyoto } = await scene();
    const part1 = { ...posted('walk.mp4', 'same part'), name: 'walk (part 1 of 2)' };
    const part2 = { ...posted('walk.mp4', 'same part'), name: 'walk (part 2 of 2)' };
    const result = await upload(olive.id, [part1, part2], [kyoto.id]);

    const mine = await entries(olive.uploadsGalleryId);
    expect([mine.has(part1.id), mine.has(part2.id)], "one upload of [part1, part2] with the same sha256: Olive's My uploads gets both [part1, part2]").toEqual([true, true]);
    const inKyoto = await entries(kyoto.id);
    expect(
      [inKyoto.has(part1.id), inKyoto.has(part2.id)],
      'Kyoto held neither beforehand; it should get only the first of the two same-content images: [part1 in Kyoto, part2 in Kyoto]',
    ).toEqual([true, false]);
    expect(
      result.alreadyIn,
      "alreadyIn should have exactly one entry: Kyoto, image 1 (part2, the second in upload.images), added by the uploader herself (byId 'Olive-id', by 'Olive')",
    ).toEqual([{ galleryId: kyoto.id, gallery: 'Kyoto', image: 1, byId: olive.id, by: 'Olive' }]);
    expect(result.galleries.map((g) => g.name), 'Kyoto got part1, so it is in result.galleries').toEqual(['Kyoto']);
  });
});

describe('reuseImages', () => {
  it('files an own image into the chosen galleries under its global name with the new caption, without new image rows or touching My uploads', async () => {
    const { olive, kyoto, osaka } = await scene();
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple], [], 'First');
    const before = await imageCount();

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id], galleryIds: [osaka.id, kyoto.id], caption: 'Again' });
    expect(
      result,
      "reusing Olive's 'Temple' into [Osaka, Kyoto] (neither holds it): reused lists it with addedTo in galleryIds order, nothing alreadyIn or skipped",
    ).toEqual({ reused: [{ imageId: temple.id, name: 'Temple', addedTo: ['Osaka', 'Kyoto'] }], alreadyIn: [], skipped: [], missing: [] });
    for (const [label, galleryId] of [['Kyoto', kyoto.id], ['Osaka', osaka.id]] as const) {
      expect((await entries(galleryId)).get(temple.id), `${label} gets the existing image as 'Temple' with caption 'Again', added by Olive`).toEqual({
        name: 'Temple',
        caption: 'Again',
        addedBy: olive.id,
      });
    }
    expect(
      (await entries(olive.uploadsGalleryId)).get(temple.id),
      "My uploads keeps the original entry (caption 'First'); reuseImages never touches My uploads",
    ).toEqual({ name: 'Temple', caption: 'First', addedBy: olive.id });
    expect(await imageCount(), 'reuseImages inserts no images rows').toBe(before);
  });

  it('renames on a clash in the gallery, as placeImages does, and still reports the global name', async () => {
    const { olive, max, kyoto } = await scene();
    await upload(max.id, [posted('Temple.png', 'max temple')], [kyoto.id]);
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple]);

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id], galleryIds: [kyoto.id], caption: null });
    expect((await entries(kyoto.id)).get(temple.id)?.name, "Kyoto already has a 'Temple' (Max's), so the reused entry is named 'Temple-2'").toBe('Temple-2');
    expect(result.reused, "reused reports the global name 'Temple' and Kyoto in addedTo").toEqual([{ imageId: temple.id, name: 'Temple', addedTo: ['Kyoto'] }]);
  });

  it('reports a gallery that already holds the image itself, and adds it to the others', async () => {
    const { olive, kyoto, osaka } = await scene();
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple], [kyoto.id], 'Kept');

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id], galleryIds: [kyoto.id, osaka.id], caption: 'New' });
    expect(result, "'Temple' is already in Kyoto (Olive put it there) and not in Osaka: alreadyIn [Kyoto by Olive], addedTo [Osaka]").toEqual({
      reused: [{ imageId: temple.id, name: 'Temple', addedTo: ['Osaka'] }],
      alreadyIn: [{ galleryId: kyoto.id, gallery: 'Kyoto', imageId: temple.id, byId: olive.id, by: 'Olive' }],
      skipped: [],
      missing: [],
    });
    expect((await entries(kyoto.id)).get(temple.id)?.caption, "the existing Kyoto entry keeps its caption 'Kept'").toBe('Kept');
  });

  it('reports a gallery that holds another ok image with the same sha256, and ignores one being deleted', async () => {
    const { olive, max, kyoto } = await scene();
    const maxCopy = posted('max.jpg', 'temple');
    await upload(max.id, [maxCopy], [kyoto.id]);
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple]);

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id], galleryIds: [kyoto.id], caption: null });
    expect(result, "Kyoto has Max's image with the same sha256 as Olive's 'Temple': alreadyIn [Kyoto by Max], addedTo []").toEqual({
      reused: [{ imageId: temple.id, name: 'Temple', addedTo: [] }],
      alreadyIn: [{ galleryId: kyoto.id, gallery: 'Kyoto', imageId: temple.id, byId: max.id, by: 'Max' }],
      skipped: [],
      missing: [],
    });
    expect((await entries(kyoto.id)).has(temple.id), "Olive's image is not added to Kyoto").toBe(false);

    await markDeleting(maxCopy.id);
    const again = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id], galleryIds: [kyoto.id], caption: null });
    expect(again.reused, "once Max's copy has status 'deleting' it no longer counts: 'Temple' is added to Kyoto").toEqual([
      { imageId: temple.id, name: 'Temple', addedTo: ['Kyoto'] },
    ]);
    expect(again.alreadyIn, "no alreadyIn once the only same-content image is 'deleting'").toEqual([]);
  });

  it('skips galleries the uploader can no longer upload to, listing each once, and keeps input order', async () => {
    const { max, kyoto } = await scene();
    const a = posted('Alpha.jpg', 'a');
    const b = posted('Bravo.jpg', 'b');
    await upload(max.id, [a, b]);
    await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: false });

    const result = await reuseImages(db, { uploaderId: max.id, imageIds: [b.id, a.id], galleryIds: [kyoto.id], caption: null });
    expect(result, "Max left Kyoto, then reuses [Bravo, Alpha] into Kyoto: skipped ['Kyoto'] once, reused in input order with empty addedTo").toEqual({
      reused: [
        { imageId: b.id, name: 'Bravo', addedTo: [] },
        { imageId: a.id, name: 'Alpha', addedTo: [] },
      ],
      alreadyIn: [],
      skipped: ['Kyoto'],
      missing: [],
    });
    expect((await entries(kyoto.id)).size, 'nothing is added to Kyoto').toBe(0);
  });

  it('reports an image deleted before it was read as missing, and files it nowhere', async () => {
    const { olive, kyoto } = await scene();
    const kept = posted('Kept.jpg', 'kept');
    const deleted = posted('Deleted.jpg', 'deleted');
    const erased = posted('Erased.jpg', 'erased');
    await upload(olive.id, [kept, deleted, erased]);
    // A delete that committed before reuseImages read the rows: one marked 'deleting', one whose row is gone entirely.
    await startDelete(db, olive.id, deleted.id);
    await db.delete(images).where(eq(images.id, erased.id));

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [deleted.id, kept.id, erased.id], galleryIds: [kyoto.id], caption: null });
    expect(
      result,
      "reusing [Deleted (startDelete committed: status 'deleting'), Kept, Erased (row removed)] into Kyoto: only Kept is reused; the other two ids are in `missing`, in input order",
    ).toEqual({
      reused: [{ imageId: kept.id, name: 'Kept', addedTo: ['Kyoto'] }],
      alreadyIn: [],
      skipped: [],
      missing: [deleted.id, erased.id],
    });
    const inKyoto = await entries(kyoto.id);
    expect([inKyoto.has(kept.id), inKyoto.has(deleted.id)], 'Kyoto gets Kept but not the deleted image: [Kept in Kyoto, Deleted in Kyoto]').toEqual([true, false]);
  });

  // Two identical parts of a split video resolve to the same existing image, so its id comes in twice.
  it('places an image id given twice only once, reporting addedTo on its first occurrence only', async () => {
    const { olive, kyoto, osaka } = await scene();
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple]);

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id, temple.id], galleryIds: [kyoto.id, osaka.id], caption: null });
    expect(
      result,
      "reusing [Temple, Temple] (the same image id twice) into [Kyoto, Osaka], neither holding it: `reused` keeps both inputs in order, " +
        "but only the first occurrence is placed and reports addedTo ['Kyoto', 'Osaka']; the second gets addedTo [] (it is the same " +
        'placement, not a second one). Nothing is alreadyIn',
    ).toEqual({
      reused: [
        { imageId: temple.id, name: 'Temple', addedTo: ['Kyoto', 'Osaka'] },
        { imageId: temple.id, name: 'Temple', addedTo: [] },
      ],
      alreadyIn: [],
      skipped: [],
      missing: [],
    });
    for (const [label, galleryId] of [['Kyoto', kyoto.id], ['Osaka', osaka.id]] as const) {
      const rows = await db.select({ imageId: galleryImages.imageId }).from(galleryImages).where(eq(galleryImages.galleryId, galleryId));
      expect(rows.map((r) => r.imageId), `${label} holds exactly one entry for Temple after reusing its id twice`).toEqual([temple.id]);
    }
  });

  it('reports a gallery already holding an image id given twice once, not once per occurrence', async () => {
    const { olive, kyoto, osaka } = await scene();
    const temple = posted('Temple.jpg', 'temple');
    await upload(olive.id, [temple], [kyoto.id]);

    const result = await reuseImages(db, { uploaderId: olive.id, imageIds: [temple.id, temple.id], galleryIds: [kyoto.id, osaka.id], caption: null });
    expect(
      result,
      "reusing [Temple, Temple] into [Kyoto (already holds Temple, added by Olive), Osaka]: one alreadyIn row for Kyoto (from the first " +
        "occurrence only; the second produces none), Osaka placed once on the first occurrence (addedTo ['Osaka']), the second gets addedTo []",
    ).toEqual({
      reused: [
        { imageId: temple.id, name: 'Temple', addedTo: ['Osaka'] },
        { imageId: temple.id, name: 'Temple', addedTo: [] },
      ],
      alreadyIn: [{ galleryId: kyoto.id, gallery: 'Kyoto', imageId: temple.id, byId: olive.id, by: 'Olive' }],
      skipped: [],
      missing: [],
    });
  });
});
