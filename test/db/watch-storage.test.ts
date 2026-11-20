import { EventEmitter } from 'node:events';
import { Collection, Events, type Client } from 'discord.js';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { images } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

vi.mock('../../src/db/client.js', async () => {
  const { connect } = await import('../../src/db/connect.js');
  const { TEST_DATABASE_URL } = await import('./url.js');
  return connect(TEST_DATABASE_URL);
});

const { watchStorage } = await import('../../src/bot/integrity.js');
const client = await import('../../src/db/client.js');
afterAll(() => client.sql.end());

const db = useTestDb();

async function storedAt(ownerId: string, channel: string, guild: string, message: string) {
  const id = await image(db, ownerId);
  await db.update(images).set({ storageChannelId: channel, storageGuildId: guild, messageId: message }).where(eq(images.id, id));
  return id;
}

const remaining = async () => (await db.select({ id: images.id }).from(images)).map((r) => r.id).sort();

describe('watchStorage', () => {
  it('forgets images when Discord reports their message, channel or server gone', async () => {
    const max = await user(db, 'Max');
    const single = await storedAt(max.id, 'c1', 'g1', 'm1');
    const bulk = await storedAt(max.id, 'c1', 'g1', 'm2');
    const channel = await storedAt(max.id, 'c2', 'g1', 'm3');
    const guild = await storedAt(max.id, 'c3', 'g2', 'm4');
    const kept = await storedAt(max.id, 'c4', 'g3', 'm5');
    const all = [single, bulk, channel, guild, kept];

    const discord = new EventEmitter();
    watchStorage(discord as unknown as Client);

    discord.emit(Events.MessageDelete, { id: 'm1', channelId: 'c1' });
    await vi.waitFor(async () => expect(await remaining()).toEqual(all.filter((i) => i !== single).sort()));

    discord.emit(Events.MessageBulkDelete, new Collection([['m2', {}], ['other', {}]]), { id: 'c1' });
    discord.emit(Events.ChannelDelete, { id: 'c2' });
    discord.emit(Events.GuildDelete, { id: 'g2' });
    await vi.waitFor(async () => expect(await remaining()).toEqual([kept]));
  });
});
