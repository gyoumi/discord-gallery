import {
  ChannelType, DiscordAPIError, OverwriteType, PermissionFlagsBits, RESTJSONErrorCodes, Routes,
  type BaseInteraction, type Client, type Guild, type GuildMember, type MessageComponentInteraction,
  type ModalSubmitInteraction, type TextChannel, type User,
} from 'discord.js';
import { getStorage, useChannelStorage, useDmStorage, type Storage } from '../core/storage.js';
import { db } from '../db/client.js';
import { command, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import {
  BOT_CHANNEL_PERMISSIONS, BOT_CREATE_PERMISSIONS, channelNameFrom, confirmChannelView, createChannelForm,
  defaultChannelName, ids, missingPermissions, serverInstallUrl, storageSetView, storageView, USER_CHANNEL_PERMISSIONS,
  USER_CREATE_PERMISSIONS, type Here, type Place,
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

/** Marks a channel the bot made for the user. Mentions render as names in the topic, and it's how the channel is found again. */
const createdMarker = (userId: string) => `<@${userId}>, created with /storage`;

/** The private channel the bot made for the user in this server. There's at most one, so it can't be repeated endlessly. */
const findCreated = (guild: Guild, userId: string) =>
  guild.channels.cache.find(
    (c): c is TextChannel => c.type === ChannelType.GuildText && !!c.topic?.includes(createdMarker(userId)),
  );

type CreateCheck = { ok: true; guild: Guild; me: GuildMember } | { ok: false; reason: string };

/**
 * Whether the bot can create a storage channel for the user in the server the interaction came from: the bot needs
 * Manage Channels and Manage Roles there, plus every permission the channel's overwrites grant (Discord only lets it
 * grant what it has), and the user needs Manage Channels, so members can't have it make channels they couldn't make
 * themselves. Reads only cached and interaction data, so it fits before opening a form.
 */
function checkCreate(interaction: MessageComponentInteraction | ModalSubmitInteraction): CreateCheck {
  if (!interaction.inCachedGuild()) return { ok: false, reason: 'Run `/storage` in a server the bot is in to create a channel there.' };
  const { guild, member } = interaction;
  const me = guild.members.me;
  if (!me) return { ok: false, reason: "The bot is still connecting to this server. Try again in a moment." };
  const botMissing = missingPermissions(me.permissions, { ...BOT_CREATE_PERMISSIONS, ...BOT_CHANNEL_PERMISSIONS });
  if (botMissing.length) {
    const url = serverInstallUrl(interaction.applicationId, guild.id, BOT_CREATE_PERMISSIONS);
    return { ok: false, reason: `The bot needs ${list(botMissing)} in this server to create a channel. A server admin can [grant them](${url}).` };
  }
  if (member.isCommunicationDisabled()) return { ok: false, reason: "You can't create a channel while you're timed out." };
  const userMissing = missingPermissions(member.permissions, USER_CREATE_PERMISSIONS);
  if (userMissing.length) {
    return { ok: false, reason: `You need ${list(userMissing)} in this server to have the bot create a channel. You can still pick an existing one.` };
  }
  return { ok: true, guild, me };
}

/** A text channel only the user, the bot and server admins can see. */
async function createStorageChannel(
  guild: Guild,
  me: GuildMember,
  user: User,
  name: string,
): Promise<{ ok: true; channelId: string } | { ok: false; reason: string }> {
  try {
    const channel = await guild.channels.create({
      name,
      type: ChannelType.GuildText,
      topic: `Photo storage for ${createdMarker(user.id)}. Images uploaded with /upload are kept here.`,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
        { id: me.id, type: OverwriteType.Member, allow: Object.values(BOT_CHANNEL_PERMISSIONS) },
        {
          id: user.id,
          type: OverwriteType.Member,
          allow: [...Object.values(USER_CHANNEL_PERMISSIONS), PermissionFlagsBits.ReadMessageHistory],
        },
      ],
      reason: `Upload storage for ${user.username}, requested with /storage`,
    });
    return { ok: true, channelId: channel.id };
  } catch (error) {
    if (error instanceof DiscordAPIError) {
      if (error.code === RESTJSONErrorCodes.InvalidFormBodyOrContentType) {
        return { ok: false, reason: "Discord didn't accept that channel name. Try letters, numbers and dashes." };
      }
      if (error.code === RESTJSONErrorCodes.MissingPermissions) {
        return { ok: false, reason: "Discord didn't let the bot create the channel. A server admin may need to check the bot's role and its permissions." };
      }
      if (error.code === RESTJSONErrorCodes.MaximumNumberOfGuildChannelsReached) {
        return { ok: false, reason: 'This server has reached its channel limit. Pick an existing channel instead.' };
      }
    }
    throw error;
  }
}

/**
 * Makes the user's created channel their storage again: straight away while it's still private, through the usual
 * warning if someone opened it up, and not at all if either side lost access.
 */
async function reuseCreated(interaction: MessageComponentInteraction | ModalSubmitInteraction, channel: TextChannel, notice?: string) {
  const userId = interaction.user.id;
  const check = await checkStorageChannel(interaction.client, channel.id, userId);
  if (!check.ok) return currentView(interaction, check.reason);
  const me = channel.guild.members.me?.id;
  const opened =
    channel.permissionsFor(channel.guild.roles.everyone).has(PermissionFlagsBits.ViewChannel) ||
    channel.permissionOverwrites.cache.some((o) => o.id !== me && o.id !== userId && o.allow.has(PermissionFlagsBits.ViewChannel));
  if (opened) return confirmChannelView(channel.id);
  await useChannelStorage(db, userId, channel.id, channel.guild.id, true);
  return storageSetView(channel.id, notice);
}

/** One channel creation per user at a time, so a double submit can't make two. */
const creating = new Set<string>();

export const placeOf = (client: Client, s: Storage): Place =>
  s.kind === 'dm' ? s : { kind: 'channel', channelId: s.channelId, guildName: client.guilds.cache.get(s.guildId)?.name ?? null };

/** Run in a server with the bot: pick a channel there. Without the bot: add it. In DMs: neither. */
function hereFor(interaction: BaseInteraction, storage: Storage): Here {
  const { guildId } = interaction;
  if (!guildId) return { kind: 'elsewhere' };
  const guild = interaction.client.guilds.cache.get(guildId);
  if (!guild) return { kind: 'install', url: serverInstallUrl(interaction.applicationId, guildId) };
  const found = findCreated(guild, interaction.user.id);
  if (!found) return { kind: 'pick' };
  const current = storage.kind === 'channel' && storage.channelId === found.id;
  return { kind: 'pick', created: { channelId: found.id, name: found.name, current } };
}

async function currentView(interaction: BaseInteraction, notice?: string) {
  const storage = await getStorage(db, interaction.user.id);
  const current = placeOf(interaction.client, storage);
  return storageView({ current, here: hereFor(interaction, storage), ...(notice ? { notice } : {}) });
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
      if (!check.ok) {
        await interaction.editReply(await currentView(interaction, check.reason));
        return;
      }
      const guild = interaction.client.guilds.cache.get(check.guildId);
      const created = !!guild && findCreated(guild, userId)?.id === channelId;
      await useChannelStorage(db, userId, channelId, check.guildId, created);
      await interaction.editReply(storageSetView(channelId));
    } else if (action === 'again' && channelId) {
      const guild = interaction.guildId ? interaction.client.guilds.cache.get(interaction.guildId) : undefined;
      const created = guild && findCreated(guild, userId);
      await interaction.editReply(created?.id === channelId ? await reuseCreated(interaction, created) : await currentView(interaction));
    } else if (action === 'dm') {
      await useDmStorage(db, userId);
      await interaction.editReply(await currentView(interaction, 'New uploads now go to your DMs with the bot.'));
    } else if (action === 'back') {
      await interaction.editReply(await currentView(interaction));
    }
  },
};

/** Opens the create form, or explains why not. A form must be the first response, so the checks use no network calls. */
const openCreateForm: ComponentHandler = {
  prefix: ids.create,
  defer: 'form',
  async run(interaction) {
    const check = checkCreate(interaction);
    const existing = check.ok ? findCreated(check.guild, interaction.user.id) : undefined;
    if (check.ok && !existing) {
      await interaction.showModal(createChannelForm(defaultChannelName(interaction.user.username)));
      return;
    }
    await interaction.deferUpdate();
    const notice = check.ok ? `You already have <#${existing!.id}>.` : check.reason;
    await interaction.editReply(await currentView(interaction, notice));
  },
};

/** Creates the channel and makes it the user's storage, or reuses the one already made for them in this server. */
const submitCreate: ModalHandler = {
  prefix: ids.create,
  defer: 'update',
  async run(interaction) {
    const { user } = interaction;
    if (creating.has(user.id)) return;
    creating.add(user.id);
    try {
      const check = checkCreate(interaction);
      if (!check.ok) {
        await interaction.editReply(await currentView(interaction, check.reason));
        return;
      }
      const existing = findCreated(check.guild, user.id);
      if (existing) {
        await interaction.editReply(await reuseCreated(interaction, existing, `You already had <#${existing.id}>.`));
        return;
      }
      const name = channelNameFrom(interaction.fields.getTextInputValue(ids.name)) || defaultChannelName(user.username);
      const made = await createStorageChannel(check.guild, check.me, user, name);
      if (!made.ok) {
        await interaction.editReply(await currentView(interaction, made.reason));
        return;
      }
      await useChannelStorage(db, user.id, made.channelId, check.guild.id, true).catch(async (error) => {
        // A new channel the user's storage doesn't point at would be an orphan.
        await interaction.client.rest.delete(Routes.channel(made.channelId)).catch(() => {});
        throw error;
      });
      await interaction.editReply(storageSetView(made.channelId, `Created <#${made.channelId}>.`));
    } finally {
      creating.delete(user.id);
    }
  },
};

export const storageComponents: ComponentHandler[] = [storageButtons, openCreateForm];
export const storageModals: ModalHandler[] = [submitCreate];
