import {
  ButtonStyle, ChannelType, ComponentType, PermissionFlagsBits, type APIComponentInContainer, type PermissionsBitField,
} from 'discord.js';
import { button, container, row, safe, text, view, type View } from '../ui.js';

export const ids = {
  dm: 'st:dm',
  pick: 'st:pick',
  use: (channelId: string) => `st:use:${channelId}`,
  back: 'st:back',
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

/** Adds the bot to one server, preselected, with the channel permissions it needs. */
export const serverInstallUrl = (applicationId: string, guildId: string) => {
  const permissions = Object.values(BOT_CHANNEL_PERMISSIONS).reduce((all, p) => all | p, 0n);
  return (
    `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot+applications.commands` +
    `&permissions=${permissions}&integration_type=0&guild_id=${guildId}&disable_guild_select=true`
  );
};

/** Discord's permission names, as its settings screens show them. */
export const permissionLabel = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1 $2');

const MB = 1024 * 1024;

/** Per-file upload limit for the bot's DMs and unboosted servers: Discord's 25 MiB message cap (SPEC §8). */
export const DEFAULT_SIZE_LIMIT = 25 * MB;

/** A server's upload limit by boost level. Level 1 keeps the default. */
export const serverSizeLimit = (premiumTier: number) => (premiumTier >= 3 ? 100 * MB : premiumTier === 2 ? 50 * MB : DEFAULT_SIZE_LIMIT);

/** Labels of the `required` permissions that `perms` lacks. Administrator counts as having them all. */
export const missingPermissions = (perms: Readonly<PermissionsBitField> | null, required: Record<string, bigint>) =>
  Object.entries(required).filter(([, bit]) => !perms?.has(bit)).map(([name]) => permissionLabel(name));

export type Place = { kind: 'dm' } | { kind: 'channel'; channelId: string; guildName: string | null };

export const describePlace = (p: Place) =>
  p.kind === 'dm' ? 'your DMs with the bot' : `<#${p.channelId}>${p.guildName ? ` in ${safe(p.guildName, 60)}` : ''}`;

/** Identifies a place in custom IDs, so a form can be held to the place it showed. */
export const placeKey = (p: Place) => (p.kind === 'dm' ? 'dm' : p.channelId);

export const shortPlace = (p: Place) => (p.kind === 'dm' ? 'your DMs' : `<#${p.channelId}>`);

/** What `/storage` can offer where it was run: a channel picker, an install link, or neither (DMs). */
export type Here = { kind: 'elsewhere' } | { kind: 'install'; url: string } | { kind: 'pick' };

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
      text(`**Use a channel in this server**\n-# ${why}`),
      row({
        type: ComponentType.ChannelSelect,
        custom_id: ids.pick,
        placeholder: 'Pick a channel',
        channel_types: [ChannelType.GuildText],
      }),
    );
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
