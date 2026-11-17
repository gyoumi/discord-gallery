import { and, eq, exists, inArray, ne, or, sql } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { galleryImages, galleryMembers, images } from '../db/schema.js';
import { deny } from './errors.js';
import { lockGallery, requireAccess } from './galleries.js';
import { cleanCaption, cleanName, freeName } from './names.js';
import { can } from './permissions.js';

export const ENTRY_NOT_FOUND = "That image isn't in this gallery any more.";

export type Placement = { imageId: string; name: string };
export type Placed = Placement & { added: boolean };

async function takenNames(tx: Executor, galleryId: string, exceptImageId?: string): Promise<Set<string>> {
  const rows = await tx
    .select({ name: sql<string>`lower(${galleryImages.name})` })
    .from(galleryImages)
    .where(
      exceptImageId
        ? and(eq(galleryImages.galleryId, galleryId), ne(galleryImages.imageId, exceptImageId))
        : eq(galleryImages.galleryId, galleryId),
    );
  return new Set(rows.map((r) => r.name));
}

/**
 * Inserts entries, renaming clashes to `name-2`, `name-3`… Images already in the gallery are skipped.
 * Callers check permissions first; `/upload` uses this directly for the uploader's own new images.
 */
export async function placeImages(
  ex: Executor,
  galleryId: string,
  addedBy: string,
  items: Placement[],
  caption?: string | null,
): Promise<Placed[]> {
  return ex.transaction(async (tx) => {
    await lockGallery(tx, galleryId);
    const taken = await takenNames(tx, galleryId);
    const placed: Placed[] = [];
    for (const item of items) {
      const name = freeName(cleanName(item.name), taken);
      const inserted = await tx
        .insert(galleryImages)
        .values({ galleryId, imageId: item.imageId, name, caption: cleanCaption(caption), addedBy })
        .onConflictDoNothing({ target: [galleryImages.galleryId, galleryImages.imageId] })
        .returning({ name: galleryImages.name });
      if (inserted.length) {
        taken.add(name.toLowerCase());
        placed.push({ imageId: item.imageId, name, added: true });
        continue;
      }
      const [existing] = await tx
        .select({ name: galleryImages.name })
        .from(galleryImages)
        .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, item.imageId)));
      placed.push({ imageId: item.imageId, name: existing!.name, added: false });
    }
    return placed;
  });
}

/** `/add`: a member adds images they uploaded, each with its name for this gallery. */
export async function addImages(
  ex: Executor,
  actorId: string,
  galleryId: string,
  items: Placement[],
): Promise<Placed[]> {
  return ex.transaction(async (tx) => {
    // Check membership under the gallery lock so a concurrent leave or removal can't slip in between.
    await lockGallery(tx, galleryId);
    const access = await requireAccess(tx, actorId, galleryId, () => true, '');
    const found = await tx
      .select({ id: images.id, uploaderId: images.uploaderId })
      .from(images)
      .where(and(inArray(images.id, items.map((i) => i.imageId)), eq(images.status, 'ok')));
    const uploaderOf = new Map(found.map((i) => [i.id, i.uploaderId]));
    for (const item of items) {
      const uploaderId = uploaderOf.get(item.imageId);
      if (!uploaderId) deny('One of the images you picked no longer exists.');
      if (!can.addImage(access, actorId, uploaderId)) deny('You can only add images you uploaded.');
    }
    return placeImages(tx, galleryId, actorId, items);
  });
}

/** Locks the gallery, then checks the actor may edit the entry. Call inside a transaction. */
async function editableEntry(tx: Executor, actorId: string, galleryId: string, imageId: string, action: string) {
  await lockGallery(tx, galleryId);
  const access = await requireAccess(tx, actorId, galleryId, () => true, '');
  const [entry] = await tx
    .select({ uploaderId: images.uploaderId })
    .from(galleryImages)
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
  if (!entry) deny(ENTRY_NOT_FOUND);
  if (!can.editEntry(access, actorId, entry.uploaderId)) deny(`Only the person who uploaded this image can ${action} it.`);
}

/** Uploader only. Renames this gallery's entry; other galleries keep their names. */
export async function renameEntry(
  ex: Executor,
  actorId: string,
  galleryId: string,
  imageId: string,
  rawName: string,
): Promise<{ name: string }> {
  const wanted = cleanName(rawName);
  return ex.transaction(async (tx) => {
    await editableEntry(tx, actorId, galleryId, imageId, 'rename');
    const name = freeName(wanted, await takenNames(tx, galleryId, imageId));
    await tx
      .update(galleryImages)
      .set({ name })
      .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
    return { name };
  });
}

/** Uploader only. An empty caption clears it. */
export async function setCaption(
  ex: Executor,
  actorId: string,
  galleryId: string,
  imageId: string,
  rawCaption: string | null,
): Promise<{ caption: string | null }> {
  const caption = cleanCaption(rawCaption);
  return ex.transaction(async (tx) => {
    await editableEntry(tx, actorId, galleryId, imageId, 'edit the caption of');
    await tx
      .update(galleryImages)
      .set({ caption })
      .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
    return { caption };
  });
}

/** Any member. The file and its other entries are untouched. */
export async function removeEntry(ex: Executor, actorId: string, galleryId: string, imageId: string): Promise<void> {
  await ex.transaction(async (tx) => {
    await lockGallery(tx, galleryId);
    await requireAccess(tx, actorId, galleryId, can.removeEntry, 'To remove an image from My uploads, use Delete everywhere.');
    const removed = await tx
      .delete(galleryImages)
      .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)))
      .returning({ imageId: galleryImages.imageId });
    if (!removed.length) deny(ENTRY_NOT_FOUND);
  });
}

/** The uploader, or a member of any gallery containing the image. */
export async function canViewImage(ex: Executor, userId: string, imageId: string): Promise<boolean> {
  const inMemberGallery = ex
    .select({ one: sql`1` })
    .from(galleryImages)
    .innerJoin(galleryMembers, eq(galleryMembers.galleryId, galleryImages.galleryId))
    .where(and(eq(galleryImages.imageId, images.id), eq(galleryMembers.userId, userId)));
  const rows = await ex
    .select({ id: images.id })
    .from(images)
    .where(
      and(eq(images.id, imageId), eq(images.status, 'ok'), or(eq(images.uploaderId, userId), exists(inMemberGallery))),
    )
    .limit(1);
  return rows.length > 0;
}
