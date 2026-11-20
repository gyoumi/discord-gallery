import { ChannelType, type BaseInteraction, type Client } from 'discord.js';
import { getStorage, useChannelStorage, useDmStorage, type Storage } from '../core/storage.js';
import { db } from '../db/client.js';
import { command, type Command, type ComponentHandler } from './handlers.js';
import {
  BOT_CHANNEL_PERMISSIONS, confirmChannelView, missingPermissions, serverInstallUrl, storageView, USER_CHANNEL_PERMISSIONS,
  type Here, type Place,
} from './views/storage.js';

const list = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0]!);

export type ChannelCheck = { ok: true; guildId: string } | { ok: false; reason: string };

/**
 * Whether the bot can store `userId`'s uploads in the channel: a text channel the bot can see, post files in and read,
 * and that the user can see and post in. Checked when choosing it and again before each upload.
 */
export async function checkStorageChannel(client: Client, channelId: string, userId: string): Promise<ChannelCheck> {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || channel.isDMBased() || channel.type !== ChannelType.GuildText) {
    return { ok: false, reason: `The bot can't use <#${channelId}>. It has to be a text channel in a server the bot is in.` };
  }
  const { guild } = channel;
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const botMissing = missingPermissions(channel.permissionsFor(me), BOT_CHANNEL_PERMISSIONS);
  if (botMissing.length) {
    return { ok: false, reason: `The bot needs ${list(botMissing)} in <#${channelId}>. A server admin can grant them in the channel's settings.` };
  }
  const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
  if (!member) return { ok: false, reason: `You need to be in the server that <#${channelId}> belongs to.` };
  if (member.isCommunicationDisabled()) return { ok: false, reason: `You can't post in <#${channelId}> while you're timed out.` };
  const userMissing = missingPermissions(channel.permissionsFor(member), USER_CHANNEL_PERMISSIONS);
  if (userMissing.length) return { ok: false, reason: `You need ${list(userMissing)} in <#${channelId}>.` };
  return { ok: true, guildId: guild.id };
}

export const placeOf = (client: Client, s: Storage): Place =>
  s.kind === 'dm' ? s : { kind: 'channel', channelId: s.channelId, guildName: client.guilds.cache.get(s.guildId)?.name ?? null };

/** Run in a server with the bot: pick a channel there. Without the bot: add it. In DMs: neither. */
function hereFor(interaction: BaseInteraction): Here {
  const { guildId } = interaction;
  if (!guildId) return { kind: 'elsewhere' };
  if (interaction.client.guilds.cache.has(guildId)) return { kind: 'pick' };
  return { kind: 'install', url: serverInstallUrl(interaction.applicationId, guildId) };
}

async function currentView(interaction: BaseInteraction, notice?: string) {
  const current = placeOf(interaction.client, await getStorage(db, interaction.user.id));
  return storageView({ current, here: hereFor(interaction), ...(notice ? { notice } : {}) });
}

export const storage: Command = {
  data: command('storage', 'Choose where your uploads are stored'),
  async run(interaction) {
    await interaction.editReply(await currentView(interaction));
  },
};

/** Picking a channel, confirming it, going back to DMs, or cancelling. Each edits the `/storage` message in place. */
const storageButtons: ComponentHandler = {
  prefix: 'st',
  defer: 'update',
  async run(interaction, [action, channelId]) {
    const userId = interaction.user.id;
    if (action === 'pick' && interaction.isChannelSelectMenu()) {
      const picked = interaction.values[0]!;
      const check = await checkStorageChannel(interaction.client, picked, userId);
      await interaction.editReply(check.ok ? confirmChannelView(picked) : await currentView(interaction, check.reason));
    } else if (action === 'use' && channelId) {
      const check = await checkStorageChannel(interaction.client, channelId, userId);
      if (check.ok) await useChannelStorage(db, userId, channelId, check.guildId);
      await interaction.editReply(await currentView(interaction, check.ok ? `New uploads now go to <#${channelId}>.` : check.reason));
    } else if (action === 'dm') {
      await useDmStorage(db, userId);
      await interaction.editReply(await currentView(interaction, 'New uploads now go to your DMs with the bot.'));
    } else if (action === 'back') {
      await interaction.editReply(await currentView(interaction));
    }
  },
};

export const storageComponents: ComponentHandler[] = [storageButtons];
