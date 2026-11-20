import { describe, expect, it } from 'vitest';
import { getStorage, useChannelStorage, useDmStorage } from '../../src/core/storage.js';
import { ensureUser } from '../../src/core/users.js';
import { users } from '../../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { user, useTestDb } from './helpers.js';

const db = useTestDb();

describe('storage', () => {
  it('starts in DMs, moves to a channel and back', async () => {
    const max = await user(db, 'Max');
    expect(await getStorage(db, max.id)).toEqual({ kind: 'dm' });

    await useChannelStorage(db, max.id, 'chan-1', 'guild-1');
    expect(await getStorage(db, max.id)).toEqual({ kind: 'channel', channelId: 'chan-1', guildId: 'guild-1' });

    await useDmStorage(db, max.id);
    expect(await getStorage(db, max.id)).toEqual({ kind: 'dm' });
  });

  it('survives name and avatar updates', async () => {
    const max = await user(db, 'Max');
    await useChannelStorage(db, max.id, 'chan-1', 'guild-1');
    await ensureUser(db, { id: max.id, displayName: 'Maxine', avatarHash: 'abc' });
    expect(await getStorage(db, max.id)).toEqual({ kind: 'channel', channelId: 'chan-1', guildId: 'guild-1' });
  });

  it('stores in a channel the bot created like any other channel', async () => {
    const max = await user(db, 'Max');
    await useChannelStorage(db, max.id, 'chan-2', 'guild-1', true);
    expect(await getStorage(db, max.id)).toEqual({ kind: 'channel', channelId: 'chan-2', guildId: 'guild-1' });
    const [row] = await db.select({ kind: users.storageKind }).from(users).where(eq(users.id, max.id));
    expect(row!.kind).toBe('created_channel');
  });

  it('treats unknown users as DM storage', async () => {
    expect(await getStorage(db, 'nobody')).toEqual({ kind: 'dm' });
  });
});
