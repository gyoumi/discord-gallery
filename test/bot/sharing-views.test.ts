import { ComponentType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { View } from '../../src/bot/ui.js';
import {
  confirmsName, galleryChoiceList, ids, installUrl, inviteClosedView, inviteDmView, leaveForm, leftView, memberChoices, removedMemberView,
  removeGalleryForm, sharedView,
} from '../../src/bot/views/sharing.js';

type Node = { type: number; components?: Node[]; component?: Node; content?: string; custom_id?: string; label?: string };

const nodesOf = (components: unknown[]): Node[] => {
  const out: Node[] = [];
  const visit = (n: Node) => {
    out.push(n);
    n.components?.forEach(visit);
    if (n.component) visit(n.component);
  };
  (components as Node[]).forEach(visit);
  return out;
};
const textOf = (v: View) => nodesOf(v.components).filter((n) => n.content).map((n) => n.content).join('\n');

const GALLERY_ID = '01JCX0000000000000000000AB';
const URL = installUrl('123456789012345678');

describe('/share views', () => {
  it('DMs the invitee Accept and Decline buttons marked as coming from the DM', () => {
    const v = inviteDmView('Olive', GALLERY_ID, 'Kyoto_trip');
    expect(textOf(v)).toBe("## You're invited\n**Olive** invited you to **Kyoto\\_trip**.");
    const buttons = nodesOf(v.components).filter((n) => n.type === ComponentType.Button);
    expect(buttons.map((b) => [b.label, b.custom_id])).toEqual([
      ['Accept', `inv:a:${GALLERY_ID}:dm`],
      ['Decline', `inv:d:${GALLERY_ID}:dm`],
    ]);
    expect(nodesOf(inviteClosedView('You joined **Kyoto**.').components).some((n) => n.type === ComponentType.Button)).toBe(false);
  });

  it('tells the sharer whether the DM went out, and always passes on the install link', () => {
    const base = { invitee: 'Max', galleryName: 'Kyoto', installUrl: URL } as const;
    expect(textOf(sharedView({ ...base, status: 'invited', dm: 'sent' }))).toContain("Invited **Max** to **Kyoto**. They'll get a DM");
    expect(textOf(sharedView({ ...base, status: 'invited', dm: 'failed' }))).toContain("I couldn't DM them, so the invite is waiting in their `/galleries`");
    const again = textOf(sharedView({ ...base, status: 'already_invited', dm: 'skipped' }));
    expect(again).toContain("**Max** already has an invite to **Kyoto**. It's waiting in their `/galleries`.");
    expect(again).not.toContain('DM');
    for (const dm of ['sent', 'failed'] as const) expect(textOf(sharedView({ ...base, status: 'invited', dm }))).toContain(`<${URL}>`);
    expect(URL).toBe('https://discord.com/oauth2/authorize?client_id=123456789012345678&integration_type=1&scope=applications.commands');
  });
});

describe('/leave views', () => {
  it('offers the checkbox only when you have uploads there, within form limits', () => {
    const form = leaveForm(GALLERY_ID, 'k'.repeat(80), 1234);
    expect(form.custom_id).toBe(ids.leave(GALLERY_ID));
    expect(form.title.length).toBeLessThanOrEqual(45);
    const label = nodesOf(form.components).find((n) => n.type === ComponentType.Label)!;
    expect(label.label).toBe('Also remove my 1234 uploads from it');
    expect(label.label!.length).toBeLessThanOrEqual(45);
    expect(label.component).toMatchObject({ type: ComponentType.Checkbox, custom_id: ids.removeOwn });

    const none = leaveForm(GALLERY_ID, 'Kyoto', 0);
    expect(nodesOf(none.components).map((n) => n.type)).toEqual([ComponentType.TextDisplay]);
  });

  it('says what happened to your images', () => {
    expect(textOf(leftView('Kyoto', 3, 0))).toBe('You left **Kyoto**.\n-# Took 3 images you uploaded out of it.');
    expect(textOf(leftView('Kyoto', 0, 1))).toBe("You left **Kyoto**.\n-# Your 1 image stays there, locked until you're back.");
    expect(textOf(leftView('Kyoto', 0, 0))).toBe('You left **Kyoto**.');
  });
});

describe('/remove views', () => {
  it('tells members apart from cancelled invites', () => {
    expect(textOf(removedMemberView({ galleryName: 'Kyoto', name: 'Max', was: 'member', frozen: 2 }))).toBe(
      "Removed **Max** from **Kyoto**.\n-# Their 2 images stay there, locked until they're back.",
    );
    expect(textOf(removedMemberView({ galleryName: 'Kyoto', name: 'Xia', was: 'invite', frozen: 0 }))).toBe("Cancelled **Xia**'s invite to **Kyoto**.");
  });

  it('asks for the gallery name, ignoring case and outer spaces only', () => {
    const form = removeGalleryForm(GALLERY_ID, 'k'.repeat(80));
    expect(form.custom_id).toBe(ids.removeGallery(GALLERY_ID));
    expect(form.title.length).toBeLessThanOrEqual(45);
    const input = nodesOf(form.components).find((n) => n.type === ComponentType.TextInput)!;
    expect(input.custom_id).toBe(ids.confirmName);
    expect(confirmsName('  kyoto trip ', 'Kyoto Trip')).toBe(true);
    expect(confirmsName('Kyoto', 'Kyoto Trip')).toBe(false);
    expect(confirmsName('', 'Kyoto')).toBe(false);
  });
});

describe('/remove member suggestions', () => {
  it('marks invitees, and shows user IDs only where labels would read the same', () => {
    const choices = memberChoices([
      { userId: '111111111111111111', name: 'Max', pending: false },
      { userId: '222222222222222222', name: 'max', pending: false },
      { userId: '333333333333333333', name: 'Max', pending: true },
      { userId: '444444444444444444', name: 'Olive', pending: true },
    ]);
    expect(choices).toEqual([
      { name: 'Max · ID 111111111111111111', value: '111111111111111111' },
      { name: 'max · ID 222222222222222222', value: '222222222222222222' },
      { name: 'Max (invited)', value: '333333333333333333' },
      { name: 'Olive (invited)', value: '444444444444444444' },
    ]);
  });

  it("doesn't let a member whose name ends in (invited) pass for an invitee", () => {
    const choices = memberChoices([
      { userId: '111111111111111111', name: 'Max (invited)', pending: false },
      { userId: '222222222222222222', name: 'Max', pending: true },
    ]);
    expect(choices.map((c) => c.name)).toEqual([
      'Max (invited) · ID 111111111111111111',
      'Max (invited) · ID 222222222222222222',
    ]);
  });
});

describe('gallery suggestions', () => {
  it('shows when galleries were made only for ones that share a name, within the label limit', () => {
    const at = (iso: string) => new Date(iso);
    const long = 'k'.repeat(80);
    const choices = galleryChoiceList([
      { id: 'A', name: 'Kyoto', createdAt: at('2026-11-14T08:03:59Z') },
      { id: 'B', name: 'kyoto', createdAt: at('2026-11-15T21:40:00Z') },
      { id: 'C', name: 'Osaka', createdAt: at('2026-11-15T21:40:00Z') },
      { id: 'D', name: long, createdAt: at('2026-11-15T21:40:00Z') },
      { id: 'E', name: long, createdAt: at('2026-11-16T09:00:00Z') },
    ]);
    expect(choices.slice(0, 3)).toEqual([
      { name: 'Kyoto · created 2026-11-14 08:03 UTC', value: 'A' },
      { name: 'kyoto · created 2026-11-15 21:40 UTC', value: 'B' },
      { name: 'Osaka', value: 'C' },
    ]);
    expect(choices[3]!.name).toMatch(/^k+… · created 2026-11-15 21:40 UTC$/);
    expect(choices.every((c) => c.name.length <= 100)).toBe(true);
  });

  it('adds the gallery ID when same-named galleries were made in the same minute', () => {
    const one = '01JCX0000000000000000000AB';
    const two = '01JCX0000000000000000000CD';
    const choices = galleryChoiceList([
      { id: one, name: 'Kyoto', createdAt: new Date('2026-11-14T08:03:01Z') },
      { id: two, name: 'Kyoto', createdAt: new Date('2026-11-14T08:03:59Z') },
      { id: 'C', name: 'k'.repeat(80), createdAt: new Date('2026-11-14T08:03:01Z') },
      { id: '01JCX0000000000000000000EF', name: 'k'.repeat(80), createdAt: new Date('2026-11-14T08:03:30Z') },
    ]);
    expect(choices[0]!.name).toBe(`Kyoto · created 2026-11-14 08:03 UTC · ${one}`);
    expect(choices[1]!.name).toBe(`Kyoto · created 2026-11-14 08:03 UTC · ${two}`);
    expect(new Set(choices.map((c) => c.name)).size).toBe(4);
    expect(choices.every((c) => c.name.length <= 100)).toBe(true);
  });

  it("doesn't let a gallery named like another's label pass for it", () => {
    const one = '01JCX0000000000000000000AB';
    const two = '01JCX0000000000000000000CD';
    const choices = galleryChoiceList([
      { id: one, name: 'Kyoto', createdAt: new Date('2026-11-14T08:03:01Z') },
      { id: 'B', name: 'Kyoto', createdAt: new Date('2026-11-15T09:00:00Z') },
      { id: two, name: 'Kyoto · created 2026-11-14 08:03 UTC', createdAt: new Date('2026-11-14T08:03:30Z') },
    ]);
    expect(choices[1]!.name).toBe('Kyoto · created 2026-11-15 09:00 UTC');
    expect(choices[0]!.name).toBe(`Kyoto · created 2026-11-14 08:03 UTC · ${one}`);
    expect(new Set(choices.map((c) => c.name.toLowerCase())).size).toBe(3);
  });
});
