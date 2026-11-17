import { and, eq } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { Executor } from '../db/connect.js';
import { galleries, users } from '../db/schema.js';

export type Profile = { id: string; displayName: string; avatarHash: string | null };

export async function upsertUser(ex: Executor, p: Profile): Promise<void> {
  await ex
    .insert(users)
    .values(p)
    .onConflictDoUpdate({ target: users.id, set: { displayName: p.displayName, avatarHash: p.avatarHash } });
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

/** Stops views from using the user's emoji, e.g. while it is replaced. `needsAvatarEmoji` is then true until a new one is set. */
export async function clearAvatarEmoji(ex: Executor, userId: string) {
  await ex.update(users).set({ avatarEmojiId: null }).where(eq(users.id, userId));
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
