import { ButtonStyle, ComponentType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  BOT_CHANNEL_PERMISSIONS, BOT_CREATE_PERMISSIONS, channelNameFrom, confirmChannelView, createChannelForm,
  DEFAULT_SIZE_LIMIT, defaultChannelName, missingPermissions, roomForNextFile, serverInstallUrl, serverSizeLimit,
  stillPrivate, storageSetView, storageView,
  USER_CHANNEL_PERMISSIONS,
} from '../../src/bot/views/storage.js';

type Node = { type: number; components?: Node[]; content?: string; custom_id?: string; label?: string; url?: string; style?: number; channel_types?: number[] };

const walk = (nodes: Node[]): Node[] => nodes.flatMap((n) => [n, ...walk(n.components ?? [])]);
const nodesOf = (v: { components: unknown[] }) => walk(v.components as Node[]);
const textOf = (v: { components: unknown[] }) => nodesOf(v).map((n) => n.content ?? '').join('\n');

const CHANNEL = '1312345678901234567';

describe('storageView', () => {
  it('in a server with the bot, offers text channels there', () => {
    const v = storageView({ current: { kind: 'dm' }, here: { kind: 'pick' } });
    expect(textOf(v)).toContain('New uploads go to your DMs with the bot.');
    const select = nodesOf(v).find((n) => n.type === ComponentType.ChannelSelect)!;
    expect(select.custom_id).toBe('st:pick');
    expect(select.channel_types).toEqual([0]);
    expect(nodesOf(v).find((n) => n.custom_id === 'sc')).toMatchObject({ label: 'Create a private channel for me' });
    expect(nodesOf(v).some((n) => n.custom_id === 'st:dm')).toBe(false);
  });

  it('in a server without the bot, links to adding it', () => {
    const v = storageView({ current: { kind: 'dm' }, here: { kind: 'install', url: 'https://discord.com/x' } });
    const link = nodesOf(v).find((n) => n.type === ComponentType.Button)!;
    expect(link).toMatchObject({ style: ButtonStyle.Link, url: 'https://discord.com/x' });
    expect(nodesOf(v).some((n) => n.type === ComponentType.ChannelSelect)).toBe(false);
  });

  it('elsewhere, says where to run it, and offers DMs back when using a channel', () => {
    const current = { kind: 'channel', channelId: CHANNEL, guildName: 'Friends_' } as const;
    const v = storageView({ current, here: { kind: 'elsewhere' }, notice: 'Done.' });
    expect(textOf(v)).toMatch(/Done\.\n\n## Storage\nNew uploads go to <#1312345678901234567> in Friends\\_\./);
    expect(textOf(v)).toContain('run `/storage` in that server');
    expect(nodesOf(v).find((n) => n.type === ComponentType.Button)).toMatchObject({ custom_id: 'st:dm', label: 'Use my DMs' });
  });
});

describe('confirmChannelView', () => {
  it('warns who will see uploads and carries the channel in the confirm button', () => {
    const v = confirmChannelView(CHANNEL);
    expect(textOf(v)).toContain('Everyone who can see that channel will see the images you upload');
    const buttons = nodesOf(v).filter((n) => n.type === ComponentType.Button);
    expect(buttons.map((b) => b.custom_id)).toEqual([`st:use:${CHANNEL}`, 'st:back']);
  });
});

describe('private channel', () => {
  const buttonsOf = (v: { components: unknown[] }) => nodesOf(v).filter((n) => n.type === ComponentType.Button);

  it('counts as private only while @everyone is denied and nobody else is let in', () => {
    const VIEW = PermissionFlagsBits.ViewChannel;
    const o = (id: string, allow = 0n, deny = 0n) => ({ id, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) });
    const made = [o('GUILD', 0n, VIEW), o('BOT', VIEW), o('USER', VIEW)];
    const isPrivate = (overwrites: ReturnType<typeof o>[]) => stillPrivate(overwrites, 'GUILD', ['BOT', 'USER']);
    expect(isPrivate(made), 'as created').toBe(true);
    expect(isPrivate([o('GUILD'), o('BOT', VIEW), o('USER', VIEW)]), '@everyone deny removed').toBe(false);
    expect(isPrivate(made.slice(1)), '@everyone overwrite deleted').toBe(false);
    expect(isPrivate([...made, o('MEMBERS_ROLE', VIEW)]), 'a role let in').toBe(false);
    expect(isPrivate([...made, o('MODS_ROLE', 0n, PermissionFlagsBits.SendMessages)]), 'an unrelated overwrite').toBe(true);
  });

  it('offers the channel already made for you instead of making another', () => {
    const created = { channelId: CHANNEL, name: 'gallery-max', current: false };
    const v = storageView({ current: { kind: 'dm' }, here: { kind: 'pick', created } });
    expect(buttonsOf(v).map((b) => [b.custom_id, b.label])).toEqual([[`st:again:${CHANNEL}`, 'Use #gallery-max again']]);
    const long = storageView({ current: { kind: 'dm' }, here: { kind: 'pick', created: { ...created, name: 'a'.repeat(100) } } });
    expect(buttonsOf(long)[0]!.label!.length).toBeLessThanOrEqual(80);
  });

  it('offers neither while that channel is your storage', () => {
    const current = { kind: 'channel', channelId: CHANNEL, guildName: 'Friends' } as const;
    const v = storageView({ current, here: { kind: 'pick', created: { channelId: CHANNEL, name: 'gallery-max', current: true } } });
    expect(buttonsOf(v).map((b) => b.custom_id)).toEqual(['st:dm']);
  });

  it('asks for an editable name, prefilled, and says who can see the channel', () => {
    const form = createChannelForm('gallery-max');
    expect(form.custom_id).toBe('sc');
    const nodes = walk(form.components as Node[]);
    expect(nodes[0]!.content).toContain('only you, the bot and server admins can see');
    const input = (form.components[1] as { component: { custom_id: string; value: string; required: boolean } }).component;
    expect(input).toMatchObject({ custom_id: 'name', value: 'gallery-max', required: true });
  });

  it('ends on the chosen channel, not the picker', () => {
    const v = storageSetView(CHANNEL, `Created <#${CHANNEL}>.`);
    expect(textOf(v)).toContain(`Created <#${CHANNEL}>.\n\n## Storage\nNew uploads now go to <#${CHANNEL}>.`);
    expect(nodesOf(v).some((n) => n.type === ComponentType.ChannelSelect)).toBe(false);
    expect(buttonsOf(v).map((b) => b.label)).toEqual(['Change storage', 'Use my DMs']);
  });

  it('suggests gallery-<username> and tidies typed names like Discord does', () => {
    expect(defaultChannelName('max_power')).toBe('gallery-max_power');
    expect(defaultChannelName('Max.Power')).toBe('gallery-max-power');
    expect(defaultChannelName('..')).toBe('gallery-uploads');
    expect(defaultChannelName('a'.repeat(120))).toHaveLength(100);
    expect(channelNameFrom('  My Photos  2026 ')).toBe('my-photos-2026');
    expect(channelNameFrom('   ')).toBe('');
  });
});

describe('storage rules', () => {
  it('adds the bot to one server with exactly the channel permissions', () => {
    const url = new URL(serverInstallUrl('app', 'guild'));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'app', scope: 'bot applications.commands', permissions: '101376', integration_type: '0',
      guild_id: 'guild', disable_guild_select: 'true',
    });
  });

  it('asks for channel management only when creating a channel', () => {
    const url = new URL(serverInstallUrl('app', 'guild', BOT_CREATE_PERMISSIONS));
    expect(url.searchParams.get('permissions')).toBe('268536848');
  });

  it('sizes uploads by boost level', () => {
    // Discord refused a 22 MiB file from the bot and took a 19.5 MiB one (22 Nov 2026).
    expect(DEFAULT_SIZE_LIMIT / 1024 / 1024, 'default per-file limit').toBe(20);
    expect([0, 1, 2, 3].map((t) => serverSizeLimit(t) / 1024 / 1024)).toEqual([20, 20, 50, 100]);
  });

  it('caps what one upload holds at 250 MiB', () => {
    const MB = 1024 * 1024;
    expect(roomForNextFile(9 * 20 * MB, DEFAULT_SIZE_LIMIT) / MB, 'tenth 20 MB file, unboosted').toBe(20);
    expect(roomForNextFile(100 * MB, 100 * MB) / MB, 'second 100 MB file, level 3').toBe(100);
    expect(roomForNextFile(200 * MB, 100 * MB) / MB, 'third 100 MB file, level 3').toBe(50);
    expect(roomForNextFile(260 * MB, 100 * MB), 'past the cap').toBe(0);
  });

  it('names missing permissions, with Administrator covering everything', () => {
    const viewOnly = new PermissionsBitField(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages);
    expect(missingPermissions(viewOnly, BOT_CHANNEL_PERMISSIONS)).toEqual(['Attach Files', 'Read Message History']);
    expect(missingPermissions(viewOnly, USER_CHANNEL_PERMISSIONS)).toEqual([]);
    expect(missingPermissions(new PermissionsBitField(PermissionFlagsBits.Administrator), BOT_CHANNEL_PERMISSIONS)).toEqual([]);
    expect(missingPermissions(null, USER_CHANNEL_PERMISSIONS)).toEqual(['View Channel', 'Send Messages']);
  });
});
