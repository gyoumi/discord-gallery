import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { images, jobs, users } from '../db/schema.js';
import { DELETE_FILE } from './deletes.js';

/**
 * Drops the images whose stored files Discord no longer has, with their gallery entries (cascade) and any queued
 * removal. Silent: nothing is announced, they just stop appearing. Returns the image IDs dropped. Run in a transaction.
 */
async function forgetImages(tx: Executor, where: SQL | undefined): Promise<string[]> {
  const gone = await tx.delete(images).where(where).returning({ id: images.id });
  const ids = gone.map((g) => g.id);
  if (ids.length) {
    await tx.delete(jobs).where(and(eq(jobs.kind, DELETE_FILE), inArray(sql`${jobs.payload}->>'imageId'`, ids)));
  }
  return ids;
}

/** Back to DMs for whoever stored at a place that's gone. */
const resetStorage = (tx: Executor, where: SQL) =>
  tx.update(users).set({ storageKind: 'dm', storageChannelId: null, storageGuildId: null }).where(where);

/** Storage messages deleted in Discord, one at a time or in bulk. */
export function forgetMessages(ex: Executor, channelId: string, messageIds: string[]): Promise<string[]> {
  if (!messageIds.length) return Promise.resolve([]);
  return ex.transaction((tx) =>
    forgetImages(tx, and(eq(images.storageChannelId, channelId), inArray(images.messageId, messageIds))),
  );
}

/** A deleted storage channel: its images go, and anyone storing there goes back to DMs. */
export function forgetChannel(ex: Executor, channelId: string): Promise<string[]> {
  return ex.transaction(async (tx) => {
    const ids = await forgetImages(tx, eq(images.storageChannelId, channelId));
    await resetStorage(tx, eq(users.storageChannelId, channelId));
    return ids;
  });
}

/**
 * The bot left a server, so it can't serve files stored there. Matched by each image's own server rather than its
 * uploader's current storage, which may have moved since.
 */
export function forgetGuild(ex: Executor, guildId: string): Promise<string[]> {
  return ex.transaction(async (tx) => {
    const ids = await forgetImages(tx, eq(images.storageGuildId, guildId));
    await resetStorage(tx, eq(users.storageGuildId, guildId));
    return ids;
  });
}
