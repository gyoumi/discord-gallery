import { ComponentType, MessageFlags } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { GallerySummary } from '../../src/core/galleries.js';
import { galleryListView, galleryView, ids } from '../../src/bot/views/galleries.js';
import type { View } from '../../src/bot/ui.js';

type Node = { type: number; components?: Node[]; content?: string; custom_id?: string; options?: { label: string }[] };

function walk(v: View): Node[] {
  const out: Node[] = [];
  const visit = (n: Node) => {
    out.push(n);
    n.components?.forEach(visit);
  };
  (v.components as Node[]).forEach(visit);
  return out;
}

const textOf = (v: View) => walk(v).filter((n) => n.content).map((n) => n.content).join('\n');

const gallery = (n: number, over: Partial<GallerySummary> = {}): GallerySummary => ({
  id: `G${String(n).padStart(25, '0')}`,
  name: `Gallery ${n}`,
  kind: 'shared',
  role: 'owner',
  imageCount: n,
  memberCount: 2,
  ...over,
});

const uploads = gallery(0, { kind: 'uploads', name: 'My uploads', imageCount: 1 });

describe('galleryListView', () => {
  it('stays within Discord limits with many galleries and invites', () => {
    const list = {
      invites: Array.from({ length: 9 }, (_, i) => ({
        galleryId: `I${String(i).padStart(25, '0')}`,
        galleryName: 'x'.repeat(80),
        invitedBy: 'u',
        inviterName: 'Max',
      })),
      uploads,
      owned: Array.from({ length: 20 }, (_, i) => gallery(i + 1, { name: 'y'.repeat(80) })),
      shared: Array.from({ length: 20 }, (_, i) => gallery(i + 100, { role: 'member', name: 'z'.repeat(80) })),
    };
    const v = galleryListView(list);
    const nodes = walk(v);
    expect(v.flags).toBe(MessageFlags.IsComponentsV2);
    expect(nodes.length).toBeLessThanOrEqual(40);
    expect(textOf(v).length).toBeLessThanOrEqual(4000);
    for (const n of nodes) if (n.custom_id) expect(n.custom_id.length).toBeLessThanOrEqual(100);
    const menu = nodes.find((n) => n.type === ComponentType.StringSelect)!;
    expect(menu.options).toHaveLength(25);
    expect(textOf(v)).toContain('16 more galleries not shown');
    expect(textOf(v)).toContain('4 more invites after these');
  });

  it('stays under 4,000 text characters when every name is markdown that needs escaping', () => {
    const big = { imageCount: 99999, memberCount: 9999 };
    const v = galleryListView(
      {
        invites: Array.from({ length: 9 }, (_, i) => ({
          galleryId: `I${String(i).padStart(25, '0')}`,
          galleryName: '*'.repeat(80),
          invitedBy: 'u',
          inviterName: '_'.repeat(32),
        })),
        uploads: { ...uploads, ...big },
        owned: Array.from({ length: 30 }, (_, i) => gallery(i + 1, { name: '*'.repeat(80), ...big })),
        shared: [],
      },
      `Declined the invite to **${'\\*'.repeat(50)}**.`,
    );
    const body = textOf(v);
    expect(body.length).toBeLessThanOrEqual(4000);
    expect(body).toContain(`**${'\\*'.repeat(39)}…**`);
  });

  it('shows invites with Accept and Decline, then galleries in order', () => {
    const v = galleryListView({
      invites: [{ galleryId: 'g1', galleryName: 'Kyoto', invitedBy: 'u', inviterName: 'Max' }],
      uploads,
      owned: [gallery(1, { name: 'Mine' })],
      shared: [gallery(2, { name: 'Theirs', role: 'member' })],
    });
    const ids_ = walk(v).filter((n) => n.custom_id).map((n) => n.custom_id);
    expect(ids_).toEqual([ids.invite(true, 'g1'), ids.invite(false, 'g1'), ids.open]);
    const body = textOf(v);
    expect(body.indexOf('Kyoto')).toBeLessThan(body.indexOf('My uploads'));
    expect(body.indexOf('Mine')).toBeLessThan(body.indexOf('Theirs'));
    expect(body).toContain('**My uploads** · 1 image');
    expect(body).toContain('**Mine** · 1 image · 2 members');
  });

  it('escapes markdown in names and never pings', () => {
    const v = galleryListView({ invites: [], uploads, owned: [gallery(1, { name: '**@everyone**' })], shared: [] });
    expect(textOf(v)).toContain('\\*\\*@everyone\\*\\*');
    expect(v.allowedMentions).toEqual({ parse: [] });
  });

  it('suggests /create when the user has only My uploads', () => {
    expect(textOf(galleryListView({ invites: [], uploads, owned: [], shared: [] }))).toContain('/create');
  });
});

describe('galleryView', () => {
  it('shows the name and the empty state', () => {
    const v = galleryView({ gallery: { id: 'g', name: 'Kyoto_trip', kind: 'shared', ownerId: 'o' }, role: 'owner' }, 'Created.');
    expect(textOf(v)).toMatch(/^Created\.\n## Kyoto\\_trip\n-# No images yet/);
  });
});
