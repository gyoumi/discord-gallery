import { and, asc, eq, isNotNull, ne, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { Executor } from '../db/connect.js';
import { galleries, images, users } from '../db/schema.js';

export type Profile = { id: string; displayName: string; avatarHash: string | null };

export async function upsertUser(ex: Executor, p: Profile): Promise<void> {
  await ex
    .insert(users)
    .values(p)
    .onConflictDoUpdate({ target: users.id, set: { displayName: p.displayName, avatarHash: p.avatarHash } });
}

/** The user's display name, or null when there's no record of them. */
export async function displayName(ex: Executor, userId: string): Promise<string | null> {
  const [u] = await ex.select({ name: users.displayName }).from(users).where(eq(users.id, userId));
  return u?.name ?? null;
}

/** Users without an avatar get Discord's default one, which still needs an emoji. */
const avatarKey = (hash: string | null) => hash ?? 'default';

/** True if the user has no avatar emoji, or their avatar changed since it was made. */
export async function needsAvatarEmoji(ex: Executor, userId: string): Promise<boolean> {
  const [u] = await ex
    .select({ avatarHash: users.avatarHash, emojiId: users.avatarEmojiId, emojiHash: users.avatarEmojiHash })
    .from(users)
    .where(eq(users.id, userId));
  return !!u && (!u.emojiId || u.emojiHash !== avatarKey(u.avatarHash));
}

export async function setAvatarEmoji(ex: Executor, userId: string, emojiId: string, avatarHash: string | null) {
  await ex.update(users).set({ avatarEmojiId: emojiId, avatarEmojiHash: avatarKey(avatarHash) }).where(eq(users.id, userId));
}

/**
 * Stops views from using the user's emoji, e.g. while it is replaced. `needsAvatarEmoji` is then true until a new one is
 * set. With `emojiId`, only clears that emoji, so one made meanwhile is kept. Returns whether anything was cleared.
 */
export async function clearAvatarEmoji(ex: Executor, userId: string, emojiId?: string): Promise<boolean> {
  const cleared = await ex
    .update(users)
    .set({ avatarEmojiId: null })
    .where(and(eq(users.id, userId), emojiId ? eq(users.avatarEmojiId, emojiId) : undefined))
    .returning({ id: users.id });
  return cleared.length > 0;
}

/**
 * The user, other than `exceptUserId`, whose emoji has gone longest without an upload from them: the one to remove
 * when the app reaches Discord's emoji cap. Users who never uploaded come first.
 */
export async function leastRecentEmojiUser(ex: Executor, exceptUserId: string): Promise<{ userId: string; emojiId: string } | null> {
  const lastUpload = sql`(select max(${images.createdAt}) from ${images} where ${images.uploaderId} = ${users.id})`;
  const [row] = await ex
    .select({ userId: users.id, emojiId: users.avatarEmojiId })
    .from(users)
    .where(and(isNotNull(users.avatarEmojiId), ne(users.id, exceptUserId)))
    .orderBy(sql`${lastUpload} asc nulls first`, asc(users.id))
    .limit(1);
  return row ? { userId: row.userId, emojiId: row.emojiId! } : null;
}

/** Records the user's current name and avatar and makes sure their My uploads gallery exists. */
export async function ensureUser(ex: Executor, p: Profile): Promise<{ uploadsGalleryId: string }> {
  await upsertUser(ex, p);
  await ex.insert(galleries).values({ id: ulid(), ownerId: p.id, name: 'My uploads', kind: 'uploads' }).onConflictDoNothing();
  const [row] = await ex
    .select({ id: galleries.id })
    .from(galleries)
    .where(and(eq(galleries.ownerId, p.id), eq(galleries.kind, 'uploads')));
  return { uploadsGalleryId: row!.id };
}
