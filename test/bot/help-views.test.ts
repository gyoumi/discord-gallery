import { ComponentType, MessageFlags } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { HELP_TOPICS, helpView, ids } from '../../src/bot/views/help.js';

type Node = {
  type: number;
  components?: Node[];
  content?: string;
  custom_id?: string;
  options?: { label: string; value: string; default?: boolean }[];
};

const walk = (nodes: Node[]): Node[] => nodes.flatMap((n) => [n, ...walk(n.components ?? [])]);
const nodesOf = (v: { components: unknown[] }) => walk(v.components as Node[]);
const textOf = (v: { components: unknown[] }) => nodesOf(v).map((n) => n.content ?? '').join('\n');
const menuOf = (v: { components: unknown[] }) => nodesOf(v).find((n) => n.type === ComponentType.StringSelect)!;

const topics = Object.keys(HELP_TOPICS) as (keyof typeof HELP_TOPICS)[];

describe('helpView', () => {
  it('opens on Getting started: create a gallery, upload, share', () => {
    const body = textOf(helpView());
    for (const step of ['/create', '/upload', '/share']) expect(body, `Getting started mentions ${step}`).toContain(step);
    expect(body.indexOf('/create'), '/create comes before /upload').toBeLessThan(body.indexOf('/upload'));
    expect(body.indexOf('/upload'), '/upload comes before /share').toBeLessThan(body.indexOf('/share'));
  });

  it('offers every topic in one menu, with the open one selected', () => {
    const labels = [
      'Getting started', 'Galleries', 'Uploading photos and videos', 'Viewing and posting', 'Sharing', 'Where photos are stored',
      'Add to gallery (Apps menu)',
    ];
    for (const topic of topics) {
      const menu = menuOf(helpView(topic));
      expect(menu.custom_id, `menu ID on ${topic}`).toBe(ids.topic);
      expect(menu.options!.map((o) => o.label), `menu labels on ${topic}`).toEqual(labels);
      expect(menu.options!.filter((o) => o.default).map((o) => o.value), `selected option on ${topic}`).toEqual([topic]);
    }
  });

  it('stays within Discord limits on every page', () => {
    for (const topic of topics) {
      const v = helpView(topic);
      expect(v.flags, `${topic} uses Components V2`).toBe(MessageFlags.IsComponentsV2);
      expect(textOf(v).length, `${topic} text characters`).toBeLessThanOrEqual(4000);
      expect(nodesOf(v).length, `${topic} components`).toBeLessThanOrEqual(40);
      expect(v.allowedMentions, `${topic} never pings`).toEqual({ parse: [] });
    }
  });

  it('explains every command and the Apps menu somewhere', () => {
    const all = topics.map((t) => textOf(helpView(t))).join('\n');
    for (const name of ['/create', '/galleries', '/upload', '/batch-upload', '/add', '/image', '/share', '/leave', '/remove', '/storage']) {
      expect(all, `help mentions ${name}`).toContain(name);
    }
    expect(all, 'help mentions the Add to gallery Apps menu command').toContain('Add to gallery');
    expect(all, 'help mentions Post here').toContain('Post here');
  });

  it('shows Getting started for a topic it does not know', () => {
    expect(textOf(helpView('nope')), 'unknown topic').toBe(textOf(helpView()));
  });
});
