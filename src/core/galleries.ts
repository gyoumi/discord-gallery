import { and, asc, eq, isNotNull, or, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { Executor } from '../db/connect.js';
import { galleries, galleryImages, galleryInvites, galleryMembers, images, users } from '../db/schema.js';
import { deny } from './errors.js';
import { cleanName } from './names.js';
import { can, type GalleryAccess, type Role } from './permissions.js';

export const GALLERY_NOT_FOUND = "That gallery doesn't exist or you're not in it.";

export async function createGallery(ex: Executor, ownerId: string, rawName: string) {
  const name = cleanName(rawName, 'Gallery name');
  const id = ulid();
  await ex.transaction(async (tx) => {
    await tx.insert(galleries).values({ id, ownerId, name });
    await tx.insert(galleryMembers).values({ galleryId: id, userId: ownerId, role: 'owner', addedBy: ownerId });
  });
  return { id, name };
}

/**
 * Row-locks the gallery for the rest of the transaction. Membership changes and entry placement all take
 * this lock first, so they run one at a time per gallery.
 */
export async function lockGallery(tx: Executor, galleryId: string) {
  await tx.select({ id: galleries.id }).from(galleries).where(eq(galleries.id, galleryId)).for('update');
}

export async function getAccess(ex: Executor, userId: string, galleryId: string): Promise<GalleryAccess | null> {
  const [row] = await ex
    .select({
      id: galleries.id,
      name: galleries.name,
      kind: galleries.kind,
      ownerId: galleries.ownerId,
      role: galleryMembers.role,
    })
    .from(galleries)
    .leftJoin(galleryMembers, and(eq(galleryMembers.galleryId, galleries.id), eq(galleryMembers.userId, userId)))
    .where(eq(galleries.id, galleryId));
  if (!row) return null;
  const { role, ...gallery } = row;
  return { gallery, role: gallery.kind === 'uploads' ? (gallery.ownerId === userId ? 'owner' : null) : role };
}

/**
 * Loads the user's access and applies `check`. Galleries the user can't view are reported as missing,
 * so their existence isn't revealed.
 */
export async function requireAccess(
  ex: Executor,
  userId: string,
  galleryId: string,
  check: (a: GalleryAccess) => boolean,
  refusal: string | ((a: GalleryAccess) => string),
): Promise<GalleryAccess> {
  const access = await getAccess(ex, userId, galleryId);
  if (!access || !can.view(access)) deny(GALLERY_NOT_FOUND);
  if (!check(access)) deny(typeof refusal === 'string' ? refusal : refusal(access));
  return access;
}

export async function countImages(ex: Executor, galleryId: string): Promise<number> {
  const [row] = await ex
    .select({ n: sql<number>`count(*)::int` })
    .from(galleryImages)
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .where(and(eq(galleryImages.galleryId, galleryId), eq(images.status, 'ok')));
  return row!.n;
}

export type GallerySummary = {
  id: string;
  name: string;
  kind: 'shared' | 'uploads';
  role: Role;
  imageCount: number;
  memberCount: number;
};

export type PendingInvite = { galleryId: string; galleryName: string; invitedBy: string; inviterName: string | null };

export async function listGalleries(ex: Executor, userId: string) {
  const rows = await ex
    .select({
      id: galleries.id,
      name: galleries.name,
      kind: galleries.kind,
      role: galleryMembers.role,
      // Images being deleted are already hidden from the gallery page, so they aren't counted either.
      imageCount: sql<number>`(select count(*)::int from ${galleryImages} gi join ${images} i on i.id = gi.image_id
        where gi.gallery_id = ${galleries.id} and i.status = 'ok')`,
      memberCount: sql<number>`(select count(*)::int from ${galleryMembers} m where m.gallery_id = ${galleries.id})`,
    })
    .from(galleries)
    .leftJoin(galleryMembers, and(eq(galleryMembers.galleryId, galleries.id), eq(galleryMembers.userId, userId)))
    .where(
      or(and(eq(galleries.kind, 'uploads'), eq(galleries.ownerId, userId)), isNotNull(galleryMembers.userId)),
    )
    .orderBy(asc(sql`lower(${galleries.name})`), asc(galleries.id));

  const summaries: GallerySummary[] = rows.map((r) => ({ ...r, role: r.role ?? 'owner' }));
  const invites: PendingInvite[] = await ex
    .select({
      galleryId: galleryInvites.galleryId,
      galleryName: galleries.name,
      invitedBy: galleryInvites.invitedBy,
      inviterName: users.displayName,
    })
    .from(galleryInvites)
    .innerJoin(galleries, eq(galleries.id, galleryInvites.galleryId))
    .leftJoin(users, eq(users.id, galleryInvites.invitedBy))
    .where(eq(galleryInvites.userId, userId))
    .orderBy(asc(galleryInvites.createdAt));

  return {
    invites,
    uploads: summaries.find((g) => g.kind === 'uploads') ?? null,
    owned: summaries.filter((g) => g.kind === 'shared' && g.role === 'owner'),
    shared: summaries.filter((g) => g.kind === 'shared' && g.role === 'member'),
  };
}

/** Deletes the gallery, its members, invites and entries. Image files stay in their uploaders' My uploads. */
export const removeGalleryRefusal = (a: GalleryAccess) =>
  a.gallery.kind === 'uploads' ? "My uploads can't be removed." : 'Only the gallery owner can remove it.';

export async function removeGallery(ex: Executor, actorId: string, galleryId: string): Promise<{ name: string }> {
  const access = await requireAccess(ex, actorId, galleryId, can.removeGallery, removeGalleryRefusal);
  await ex.delete(galleries).where(eq(galleries.id, galleryId));
  return { name: access.gallery.name };
}
