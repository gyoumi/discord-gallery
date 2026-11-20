import { eq } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { users } from '../db/schema.js';

/** Where a person's new uploads are posted. Changing it never moves images already uploaded. */
export type Storage = { kind: 'dm' } | { kind: 'channel'; channelId: string; guildId: string };

export async function getStorage(ex: Executor, userId: string): Promise<Storage> {
  const [u] = await ex
    .select({ kind: users.storageKind, channelId: users.storageChannelId, guildId: users.storageGuildId })
    .from(users)
    .where(eq(users.id, userId));
  if (!u || u.kind === 'dm' || !u.channelId || !u.guildId) return { kind: 'dm' };
  return { kind: 'channel', channelId: u.channelId, guildId: u.guildId };
}

/** `created` marks a channel the bot made for this user with `/storage`, rather than one they picked. */
export async function useChannelStorage(ex: Executor, userId: string, channelId: string, guildId: string, created = false) {
  await ex
    .update(users)
    .set({ storageKind: created ? 'created_channel' : 'channel', storageChannelId: channelId, storageGuildId: guildId })
    .where(eq(users.id, userId));
}

export async function useDmStorage(ex: Executor, userId: string) {
  await ex.update(users).set({ storageKind: 'dm', storageChannelId: null, storageGuildId: null }).where(eq(users.id, userId));
}
