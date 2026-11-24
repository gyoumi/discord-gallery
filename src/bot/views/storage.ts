import {
  ButtonStyle, ChannelType, ComponentType, PermissionFlagsBits, TextInputStyle,
  type APIComponentInContainer, type APIModalInteractionResponseCallbackData, type PermissionsBitField,
} from 'discord.js';
import { button, container, plain, row, safe, text, view, type View } from '../ui.js';

export const ids = {
  dm: 'st:dm',
  pick: 'st:pick',
  use: (channelId: string) => `st:use:${channelId}`,
  again: (channelId: string) => `st:again:${channelId}`,
  back: 'st:back',
  /** The create button and the form it opens share the ID. */
  create: 'sc',
  name: 'name',
};

/** What the bot needs in a storage channel, and asks for when added to a server. */
export const BOT_CHANNEL_PERMISSIONS = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
  AttachFiles: PermissionFlagsBits.AttachFiles,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
} as const;

/** What the uploader needs there: the channel is theirs to see and post in. */
export const USER_CHANNEL_PERMISSIONS = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  SendMessages: PermissionFlagsBits.SendMessages,
} as const;

/** What the bot needs in the server to create a private storage channel; only asked for when someone wants one. */
export const BOT_CREATE_PERMISSIONS = {
  ManageChannels: PermissionFlagsBits.ManageChannels,
  ManageRoles: PermissionFlagsBits.ManageRoles,
} as const;

/** Who may have the bot create a channel: people who could create one themselves. */
export const USER_CREATE_PERMISSIONS = { ManageChannels: PermissionFlagsBits.ManageChannels } as const;

/**
 * Adds the bot to one server, preselected, with the channel permissions it needs plus `extra`. Re-adding a bot that's
 * already there updates its permissions.
 */
export const serverInstallUrl = (applicationId: string, guildId: string, extra: Record<string, bigint> = {}) => {
  const permissions = Object.values({ ...BOT_CHANNEL_PERMISSIONS, ...extra }).reduce((all, p) => all | p, 0n);
  return (
    `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot+applications.commands` +
    `&permissions=${permissions}&integration_type=0&guild_id=${guildId}&disable_guild_select=true`
  );
};

type Overwrite = { id: string; allow: Readonly<PermissionsBitField>; deny: Readonly<PermissionsBitField> };

/**
 * Whether a created channel is still visible only to `keep` (the bot and the user). The `@everyone` deny, whose ID is
 * the server's, hides it from every role; without it, roles that can view channels server-wide see it.
 */
export function stillPrivate(overwrites: Iterable<Overwrite>, everyoneId: string, keep: string[]) {
  const all = [...overwrites];
  return (
    all.some((o) => o.id === everyoneId && o.deny.has(PermissionFlagsBits.ViewChannel)) &&
    !all.some((o) => o.id !== everyoneId && !keep.includes(o.id) && o.allow.has(PermissionFlagsBits.ViewChannel))
  );
}

/** Discord's permission names, as its settings screens show them. */
export const permissionLabel = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1 $2');

const MB = 1024 * 1024;

/**
 * Per-file upload limit for the bot's DMs and unboosted servers (SPEC §8). Discord refuses bigger files from the bot even
 * where an interaction reports 25 MiB.
 */
export const DEFAULT_SIZE_LIMIT = 20 * MB;

/** A server's per-file upload limit by boost level. Level 1 keeps the default. */
export const serverSizeLimit = (premiumTier: number) => (premiumTier >= 3 ? 100 * MB : premiumTier === 2 ? 50 * MB : DEFAULT_SIZE_LIMIT);

/**
 * The most one upload holds in memory until it's posted: ten full-size files before Discord lowered its limit. The bot runs in 512 MB
 * (SPEC §8), so boosted servers' larger files fit fewer per upload.
 */
export const MAX_UPLOAD_BYTES = 250 * MB;

/** How big the next file can be, given the bytes the upload already holds. */
export const roomForNextFile = (held: number, sizeLimit: number) => Math.max(0, Math.min(sizeLimit, MAX_UPLOAD_BYTES - held));

/** Labels of the `required` permissions that `perms` lacks. Administrator counts as having them all. */
export const missingPermissions = (perms: Readonly<PermissionsBitField> | null, required: Record<string, bigint>) =>
  Object.entries(required).filter(([, bit]) => !perms?.has(bit)).map(([name]) => permissionLabel(name));

/** The suggested name for a created channel, `gallery-<username>`, which the user can change in the form. */
export const defaultChannelName = (username: string) =>
  `gallery-${username.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'uploads'}`.slice(0, 100);

/** A typed channel name the way Discord shows text channel names: lowercase, with dashes for spaces. */
export const channelNameFrom = (input: string) => input.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 100);

export type Place = { kind: 'dm' } | { kind: 'channel'; channelId: string; guildName: string | null };

export const describePlace = (p: Place) =>
  p.kind === 'dm' ? 'your DMs with the bot' : `<#${p.channelId}>${p.guildName ? ` in ${safe(p.guildName, 60)}` : ''}`;

/** Identifies a place in custom IDs, so a form can be held to the place it showed. */
export const placeKey = (p: Place) => (p.kind === 'dm' ? 'dm' : p.channelId);

export const shortPlace = (p: Place) => (p.kind === 'dm' ? 'your DMs' : `<#${p.channelId}>`);

/** The private channel the bot already made for the user in this server, if any; there's at most one per server. */
export type Created = { channelId: string; name: string; current: boolean };

/** What `/storage` can offer where it was run: a channel picker, an install link, or neither (DMs). */
export type Here = { kind: 'elsewhere' } | { kind: 'install'; url: string } | { kind: 'pick'; created?: Created };

export function storageView({ current, here, notice }: { current: Place; here: Here; notice?: string }): View {
  const parts: APIComponentInContainer[] = [
    text(
      `${notice ? `${notice}\n\n` : ''}## Storage\nNew uploads go to ${describePlace(current)}.\n` +
        '-# Changing this only affects new uploads. Images already uploaded stay where they are.',
    ),
  ];
  const why = 'Boosted servers accept bigger files: 50 MB at level 2, 100 MB at level 3.';
  if (here.kind === 'pick') {
    parts.push(
      text(`**Use a channel in this server**\nPick one, or have the bot create a private channel for you.\n-# ${why}`),
      row({
        type: ComponentType.ChannelSelect,
        custom_id: ids.pick,
        placeholder: 'Pick a channel',
        channel_types: [ChannelType.GuildText],
      }),
    );
    const { created } = here;
    if (!created) parts.push(row(button(ids.create, 'Create a private channel for me')));
    else if (!created.current) parts.push(row(button(ids.again(created.channelId), plain(`Use #${created.name} again`, 80))));
  } else if (here.kind === 'install') {
    parts.push(
      text(`**Use a channel in this server**\nThe bot needs to be added to this server first. Then run \`/storage\` again.\n-# ${why}`),
      row({ type: ComponentType.Button, style: ButtonStyle.Link, label: 'Add the bot to this server', url: here.url }),
    );
  } else {
    parts.push(text('-# To use a server channel instead, run `/storage` in that server.'));
  }
  if (current.kind === 'channel') parts.push(row(button(ids.dm, 'Use my DMs')));
  return view(container(...parts));
}

export function confirmChannelView(channelId: string): View {
  return view(
    container(
      text(
        `## Save new uploads to <#${channelId}>?\nEveryone who can see that channel will see the images you upload from now on. ` +
          'Files are named by ID, so original file names stay private, and private metadata is still removed.',
      ),
      row(button(ids.use(channelId), 'Use this channel', ButtonStyle.Primary), button(ids.back, 'Cancel')),
    ),
  );
}

/** Shown once a channel is set, instead of the picker, so it's clear the choice is done. */
export function storageSetView(channelId: string, notice?: string): View {
  return view(
    container(
      text(`${notice ? `${notice}\n\n` : ''}## Storage\nNew uploads now go to <#${channelId}>.\n-# Images already uploaded stay where they are.`),
      row(button(ids.back, 'Change storage'), button(ids.dm, 'Use my DMs')),
    ),
  );
}

export function createChannelForm(defaultName: string): APIModalInteractionResponseCallbackData {
  return {
    custom_id: ids.create,
    title: 'Create a private channel',
    components: [
      {
        type: ComponentType.TextDisplay,
        content: 'The bot creates a text channel in this server that only you, the bot and server admins can see, and saves your new uploads there.',
      },
      {
        type: ComponentType.Label,
        label: 'Channel name',
        component: {
          type: ComponentType.TextInput,
          custom_id: ids.name,
          style: TextInputStyle.Short,
          required: true,
          min_length: 1,
          max_length: 100,
          value: defaultName,
        },
      },
    ],
  };
}
