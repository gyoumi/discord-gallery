import { ButtonStyle, ComponentType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  BOT_CHANNEL_PERMISSIONS, confirmChannelView, missingPermissions, serverInstallUrl, serverSizeLimit, storageView,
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

describe('storage rules', () => {
  it('adds the bot to one server with exactly the channel permissions', () => {
    const url = new URL(serverInstallUrl('app', 'guild'));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'app', scope: 'bot applications.commands', permissions: '101376', integration_type: '0',
      guild_id: 'guild', disable_guild_select: 'true',
    });
  });

  it('sizes uploads by boost level', () => {
    expect([0, 1, 2, 3].map((t) => serverSizeLimit(t) / 1024 / 1024)).toEqual([10, 10, 50, 100]);
  });

  it('names missing permissions, with Administrator covering everything', () => {
    const viewOnly = new PermissionsBitField(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages);
    expect(missingPermissions(viewOnly, BOT_CHANNEL_PERMISSIONS)).toEqual(['Attach Files', 'Read Message History']);
    expect(missingPermissions(viewOnly, USER_CHANNEL_PERMISSIONS)).toEqual([]);
    expect(missingPermissions(new PermissionsBitField(PermissionFlagsBits.Administrator), BOT_CHANNEL_PERMISSIONS)).toEqual([]);
    expect(missingPermissions(null, USER_CHANNEL_PERMISSIONS)).toEqual(['View Channel', 'Send Messages']);
  });
});
