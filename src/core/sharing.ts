import { and, asc, count, eq, ilike, inArray, sql } from 'drizzle-orm';
import { upTo, type Executor } from '../db/connect.js';
import { galleries, galleryImages, galleryInvites, galleryMembers, images, users } from '../db/schema.js';
import { deny } from './errors.js';
import { getAccess, lockGallery, requireAccess } from './galleries.js';
import { can, type GalleryAccess, type Role } from './permissions.js';
import { upsertUser, type Profile } from './users.js';

const like = (query: string) => `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Shared galleries where the user has `role`, by name: what `/leave` (member) and `/remove` (owner) autocomplete.
 * `limit` may be `Infinity`, for matching typed names against every candidate.
 */
export async function galleriesWithRole(ex: Executor, userId: string, role: Role, query = '', limit = 25) {
  const found = ex
    .select({ id: galleries.id, name: galleries.name, createdAt: galleries.createdAt })
    .from(galleries)
    .innerJoin(galleryMembers, and(eq(galleryMembers.galleryId, galleries.id), eq(galleryMembers.userId, userId)))
    .where(and(eq(galleries.kind, 'shared'), eq(galleryMembers.role, role), query ? ilike(galleries.name, like(query)) : undefined))
    .orderBy(asc(sql`lower(${galleries.name})`), asc(galleries.id))
    .$dynamic();
  return upTo(found, limit);
}

export type Removable = { userId: string; name: string; pending: boolean };

/**
 * `/remove member` autocomplete: the gallery's members other than its owner, then pending invitees. Owner only.
 * `limit` may be `Infinity`, for matching typed names against every candidate.
 */
export async function removablePeople(ex: Executor, ownerId: string, galleryId: string, query = '', limit = 25): Promise<Removable[]> {
  const access = await getAccess(ex, ownerId, galleryId);
  if (!access || !can.removeMember(access)) return [];
  const named = query ? ilike(users.displayName, like(query)) : undefined;
  const members = await upTo(
    ex
      .select({ userId: users.id, name: users.displayName })
      .from(galleryMembers)
      .innerJoin(users, eq(users.id, galleryMembers.userId))
      .where(and(eq(galleryMembers.galleryId, galleryId), eq(galleryMembers.role, 'member'), named))
      .orderBy(asc(sql`lower(${users.displayName})`), asc(users.id))
      .$dynamic(),
    limit,
  );
  const invited = await upTo(
    ex
      .select({ userId: users.id, name: users.displayName })
      .from(galleryInvites)
      .innerJoin(users, eq(users.id, galleryInvites.userId))
      .where(and(eq(galleryInvites.galleryId, galleryId), named))
      .orderBy(asc(sql`lower(${users.displayName})`), asc(users.id))
      .$dynamic(),
    limit,
  );
  return [...members.map((m) => ({ ...m, pending: false })), ...invited.map((i) => ({ ...i, pending: true }))].slice(0, limit);
}

/** Creates a pending invite. Returns 'already_invited' when one exists, so the caller doesn't DM twice. */
export async function invite(
  ex: Executor,
  actorId: string,
  galleryId: string,
  invitee: Profile,
): Promise<{ status: 'invited' | 'already_invited'; galleryName: string }> {
  return ex.transaction(async (tx) => {
    await lockGallery(tx, galleryId);
    const access = await requireAccess(tx, actorId, galleryId, can.invite, "My uploads can't be shared.");
    if (invitee.id === actorId) deny("You're already in this gallery.");
    const [member] = await tx
      .select({ userId: galleryMembers.userId })
      .from(galleryMembers)
      .where(and(eq(galleryMembers.galleryId, galleryId), eq(galleryMembers.userId, invitee.id)));
    if (member) deny(`${invitee.displayName} is already in this gallery.`);

    await upsertUser(tx, invitee);
    const inserted = await tx
      .insert(galleryInvites)
      .values({ galleryId, userId: invitee.id, invitedBy: actorId })
      .onConflictDoNothing()
      .returning({ galleryId: galleryInvites.galleryId });
    return { status: inserted.length ? 'invited' : 'already_invited', galleryName: access.gallery.name };
  });
}

/** Accepting moves the invite into membership; declining just deletes it. */
export async function respondToInvite(
  ex: Executor,
  userId: string,
  galleryId: string,
  accept: boolean,
): Promise<{ galleryName: string }> {
  return ex.transaction(async (tx) => {
    await lockGallery(tx, galleryId);
    const [pending] = await tx
      .delete(galleryInvites)
      .where(and(eq(galleryInvites.galleryId, galleryId), eq(galleryInvites.userId, userId)))
      .returning({ invitedBy: galleryInvites.invitedBy });
    if (!pending) deny('This invite is no longer available.');
    const [gallery] = await tx.select({ name: galleries.name }).from(galleries).where(eq(galleries.id, galleryId));
    if (accept) {
      await tx
        .insert(galleryMembers)
        .values({ galleryId, userId, role: 'member', addedBy: pending.invitedBy })
        .onConflictDoNothing();
    }
    return { galleryName: gallery!.name };
  });
}

const uploadedBy = (ex: Executor, userId: string) =>
  ex.select({ id: images.id }).from(images).where(eq(images.uploaderId, userId));

/** How many entries in the gallery the user uploaded, for the `/leave` confirmation. */
export async function countOwnEntries(ex: Executor, userId: string, galleryId: string): Promise<number> {
  const [row] = await ex
    .select({ n: count() })
    .from(galleryImages)
    .where(and(eq(galleryImages.galleryId, galleryId), inArray(galleryImages.imageId, uploadedBy(ex, userId))));
  return row?.n ?? 0;
}

export const leaveRefusal = (a: GalleryAccess) =>
  a.gallery.kind === 'uploads' ? "You can't leave My uploads." : "Owners can't leave. Use `/remove gallery` instead.";

/** Leaves a gallery, optionally taking your entries with you. Kept entries are frozen until you're re-added. */
export async function leaveGallery(
  ex: Executor,
  userId: string,
  galleryId: string,
  { removeOwnEntries }: { removeOwnEntries: boolean },
): Promise<{ galleryName: string; removedEntries: number }> {
  return ex.transaction(async (tx) => {
    await lockGallery(tx, galleryId);
    const access = await requireAccess(tx, userId, galleryId, can.leave, leaveRefusal);
    const removed = removeOwnEntries
      ? await tx
          .delete(galleryImages)
          .where(and(eq(galleryImages.galleryId, galleryId), inArray(galleryImages.imageId, uploadedBy(tx, userId))))
          .returning({ imageId: galleryImages.imageId })
      : [];
    await tx.delete(galleryMembers).where(and(eq(galleryMembers.galleryId, galleryId), eq(galleryMembers.userId, userId)));
    return { galleryName: access.gallery.name, removedEntries: removed.length };
  });
}

/** Owner only. Removes a member (their entries stay, frozen) or cancels a pending invite. */
export async function removeMember(
  ex: Executor,
  actorId: string,
  galleryId: string,
  userId: string,
): Promise<{ galleryName: string; was: 'member' | 'invite'; name: string; frozen: number }> {
  return ex.transaction(async (tx) => {
    await lockGallery(tx, galleryId);
    const access = await requireAccess(tx, actorId, galleryId, can.removeMember, (a) =>
      a.gallery.kind === 'uploads' ? "My uploads has no members." : 'Only the gallery owner can remove members.',
    );
    if (userId === actorId) deny("You can't remove yourself. Use `/remove gallery` to delete the gallery.");
    const [person] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, userId));
    const done = { galleryName: access.gallery.name, name: person?.name ?? 'That person' };

    // Clear any invite too, so a removed member can't accept a stale one and come back.
    const invites = await tx
      .delete(galleryInvites)
      .where(and(eq(galleryInvites.galleryId, galleryId), eq(galleryInvites.userId, userId)))
      .returning({ userId: galleryInvites.userId });
    const members = await tx
      .delete(galleryMembers)
      .where(and(eq(galleryMembers.galleryId, galleryId), eq(galleryMembers.userId, userId)))
      .returning({ userId: galleryMembers.userId });
    if (members.length) return { ...done, was: 'member' as const, frozen: await countOwnEntries(tx, userId, galleryId) };
    if (invites.length) return { ...done, was: 'invite' as const, frozen: 0 };
    deny("That person isn't in this gallery.");
  });
}
