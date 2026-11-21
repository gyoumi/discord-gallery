import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { galleries, galleryImages, images } from '../db/schema.js';
import { deny } from './errors.js';
import { addImages, renameEntry } from './entries.js';
import { lockGallery } from './galleries.js';
import { cleanName } from './names.js';
import { uploadTargets } from './uploads.js';

export const BATCH_GONE = "Those images aren't in this gallery any more.";

/**
 * Entries added together share `added_at` (Postgres `now()` is fixed per transaction), so its microsecond value names
 * the batch in the naming forms' IDs, which can't hold the image IDs themselves.
 */
const batchKey = sql<string>`(extract(epoch from ${galleryImages.addedAt}) * 1000000)::bigint::text`;

/** The actor's global names (their My uploads entries) for the given images; images they didn't upload are left out. */
async function globalNames(ex: Executor, actorId: string, imageIds: string[]): Promise<Map<string, string>> {
  const rows = await ex
    .select({ imageId: galleryImages.imageId, name: galleryImages.name })
    .from(galleryImages)
    .innerJoin(galleries, and(eq(galleries.id, galleryImages.galleryId), eq(galleries.kind, 'uploads')))
    .where(and(eq(galleries.ownerId, actorId), inArray(galleryImages.imageId, imageIds)));
  return new Map(rows.map((r) => [r.imageId, r.name]));
}

export type AddResult = {
  /** Names the first added entries' batch, or null when everything picked was already there. */
  batch: string | null;
  added: { imageId: string; name: string }[];
  /** Picked images that were already in the gallery. */
  already: number;
};

/**
 * `/add` and the image view's Add to gallery: the actor's own images go in under their global names, renamed `-2`…
 * on a clash. The naming form that follows renames just these new entries.
 */
export async function addFromUploads(ex: Executor, actorId: string, galleryId: string, imageIds: string[]): Promise<AddResult> {
  const picked = [...new Set(imageIds)];
  if (!picked.length) deny('Pick at least one image.');
  return ex.transaction(async (tx) => {
    const names = await globalNames(tx, actorId, picked);
    if (names.size !== picked.length) deny('You can only add images you uploaded.');
    const placed = await addImages(tx, actorId, galleryId, picked.map((imageId) => ({ imageId, name: names.get(imageId)! })));
    const added = placed.filter((p) => p.added).map(({ imageId, name }) => ({ imageId, name }));
    let batch: string | null = null;
    if (added.length) {
      const [row] = await tx
        .select({ batch: batchKey })
        .from(galleryImages)
        .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, added[0]!.imageId)));
      batch = row!.batch;
    }
    return { batch, added, already: placed.length - added.length };
  });
}

export type AddedImage = { imageId: string; name: string; originalFilename: string; mime: string };

/** One batch added by the actor, newest upload first (the order the picker lists them). */
export async function addedBatch(ex: Executor, actorId: string, galleryId: string, batch: string): Promise<AddedImage[]> {
  if (!/^\d{1,20}$/.test(batch)) deny(BATCH_GONE);
  const rows = await ex
    .select({ imageId: galleryImages.imageId, name: galleryImages.name, originalFilename: images.originalFilename, mime: images.mime })
    .from(galleryImages)
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .where(
      and(
        eq(galleryImages.galleryId, galleryId),
        eq(galleryImages.addedBy, actorId),
        eq(images.uploaderId, actorId),
        eq(images.status, 'ok'),
        sql`${batchKey} = ${batch}`,
      ),
    )
    .orderBy(desc(images.id));
  if (!rows.length) deny(BATCH_GONE);
  return rows;
}

/**
 * The naming form after adding: renames entries of the batch in this gallery only. Names that clash get `-2`….
 * Returns the entries whose name changed, with their final name.
 */
export async function nameAdded(
  ex: Executor,
  actorId: string,
  galleryId: string,
  batch: string,
  names: { imageId: string; name: string }[],
): Promise<{ imageId: string; name: string; wanted: string }[]> {
  return ex.transaction(async (tx) => {
    // Held until commit, so an entry removed and re-added meanwhile can't be renamed as part of this batch.
    await lockGallery(tx, galleryId);
    const current = new Map((await addedBatch(tx, actorId, galleryId, batch)).map((a) => [a.imageId, a.name]));
    const changed: { imageId: string; name: string; wanted: string }[] = [];
    for (const { imageId, name: raw } of names) {
      const before = current.get(imageId);
      // An emptied field keeps the name it was added with, like skipping the form.
      if (before === undefined || !raw.trim()) continue;
      const wanted = cleanName(raw);
      if (wanted === before) continue;
      const { name } = await renameEntry(tx, actorId, galleryId, imageId, wanted);
      changed.push({ imageId, name, wanted });
    }
    return changed;
  });
}

export async function uploadsGalleryId(ex: Executor, userId: string): Promise<string> {
  const [row] = await ex
    .select({ id: galleries.id })
    .from(galleries)
    .where(and(eq(galleries.ownerId, userId), eq(galleries.kind, 'uploads')));
  if (!row) throw new Error(`${userId} has no My uploads gallery`);
  return row.id;
}

/** Shared galleries the user can add this image to: ones they're in that don't hold it yet, most recently used first. */
export const addTargets = (ex: Executor, userId: string, imageId: string) =>
  uploadTargets(ex, userId, '', 25, imageId);

/** The user's own images stored in a message, in upload order. Empty for anyone else's message or one not in the index. */
export async function ownStoredImages(ex: Executor, userId: string, channelId: string, messageId: string): Promise<string[]> {
  const rows = await ex
    .select({ id: images.id })
    .from(images)
    .where(
      and(
        eq(images.uploaderId, userId),
        eq(images.storageChannelId, channelId),
        eq(images.messageId, messageId),
        eq(images.status, 'ok'),
      ),
    )
    .orderBy(images.id);
  return rows.map((r) => r.id);
}
