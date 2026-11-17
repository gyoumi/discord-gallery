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
