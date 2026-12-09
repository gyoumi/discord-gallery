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
    expect(all, 'help mentions View together').toContain('View together');
  });

  it('names the public post button "View together" in the intro, as the way to make a reply visible to others', () => {
    const intro = textOf(helpView('start'));
    expect(
      intro,
      `/help Getting started intro should say "Only you can see the bot's replies unless you choose **View together**."; got:\n${intro}`,
    ).toContain("Only you can see the bot's replies unless you choose **View together**.");
  });

  it('explains on Viewing and posting that View together is public: everyone in the channel sees the same copy', () => {
    const body = textOf(helpView('viewing'));
    const line = body.split('\n').find((l) => l.includes('**View together**'));
    expect(line, `/help Viewing and posting should have a bullet naming **View together**; got:\n${body}`).toBeDefined();
    expect(line!, `the View together bullet should say it posts in the channel; got: ${line}`).toMatch(/channel/);
    expect(line!, `the View together bullet should say everyone there sees it (it's public); got: ${line}`).toMatch(/everyone/);
    expect(line!, `the View together bullet should say everyone sees the same copy; got: ${line}`).toContain('same copy');
    expect(line!, `the View together bullet should still warn that some servers block public posts; got: ${line}`).toContain(
      "Some servers don't let apps post publicly; in those servers, only you can see it.",
    );
  });

  it('never says "Post here" (any case) on any help page', () => {
    for (const topic of topics) {
      const json = JSON.stringify(helpView(topic));
      expect(json, `/help ${topic}: must not mention "Post here" (renamed to "View together")`).not.toMatch(/post here/i);
    }
  });

  it('explains the member filter: where it is, that Everyone clears it, and that on a post it changes for everyone', () => {
    const pages = topics.map((t) => ({ topic: t, body: textOf(helpView(t)) }));
    const page = pages.find((p) => p.body.includes('Filter by member'));
    expect(page, 'some /help page must mention the gallery menu "Filter by member"').toBeDefined();
    expect(['galleries', 'viewing'], `"Filter by member" should be explained on a gallery page (Galleries or Viewing and posting), found on "${page!.topic}"`).toContain(page!.topic);
    expect(page!.body, `the "${page!.topic}" page must say picking "Everyone" clears the filter`).toContain('Everyone');
    const filterLines = page!.body.split('\n').filter((l) => /filter/i.test(l));
    expect(
      filterLines.some((l) => l.includes('everyone in the channel')),
      `a line about the filter must say that changing it on a posted gallery changes it for "everyone in the channel"; filter lines: ${JSON.stringify(filterLines)}`,
    ).toBe(true);
  });

  it('shows Getting started for a topic it does not know', () => {
    expect(textOf(helpView('nope')), 'unknown topic').toBe(textOf(helpView()));
  });
});
