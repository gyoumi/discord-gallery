import { ComponentType, MessageFlags } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { Entry, Page, Sort } from '../../src/core/browse.js';
import type { GallerySummary } from '../../src/core/galleries.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import { galleryListView, galleryView, ids } from '../../src/bot/views/galleries.js';
import { avatarUrl, deleteConfirmView, entryView, ids as imageIds, publicEntryView, renameForm } from '../../src/bot/views/image.js';
import { addedView, addNamingForm, ids as addIds, imageTargetsView, pickerView } from '../../src/bot/views/add.js';
import type { View } from '../../src/bot/ui.js';
import { postIds } from '../../src/bot/views/post-ids.js';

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
    const body = textOf(galleryListView({ invites: [], uploads, owned: [], shared: [] }));
    expect(body, 'one upload, no galleries').toContain('/create');
    expect(body, 'one upload, no galleries: not new, so no /help hint').not.toContain('/help');
  });

  it('points a new user with nothing yet to /help', () => {
    const empty = { ...uploads, imageCount: 0 };
    expect(textOf(galleryListView({ invites: [], uploads: empty, owned: [], shared: [] })), 'no uploads, galleries or invites').toContain(
      'New here? Try `/help`',
    );
  });
});

const GALLERY_ID = '01JGALLERY0000000000000000';
const access = (kind: 'shared' | 'uploads' = 'shared'): GalleryAccess => ({
  gallery: { id: GALLERY_ID, name: 'Kyoto_trip', kind, ownerId: 'o' },
  role: 'owner',
});

const entry = (n: number, over: Partial<Entry> = {}): Entry => ({
  imageId: `01JIMAGE${String(n).padStart(18, '0')}`,
  name: `Photo ${n}`,
  caption: null,
  addedAt: new Date('2026-11-17T00:00:00Z'),
  uploadedAt: new Date('2026-11-17T00:00:00Z'),
  storageChannelId: 'c',
  attachmentId: `a${n}`,
  filename: `${n}.jpg`,
  originalFilename: `IMG_${n}.jpg`,
  mime: 'image/jpeg',
  size: 2_500_000,
  scanFlags: 0,
  takenAt: null,
  uploaderId: '81431674457436160',
  uploaderName: 'Max',
  uploaderAvatarHash: null,
  uploaderEmojiId: '1572114628199059497',
  ...over,
});

const pageOf = (entries: Entry[], page = 1, pages = 1, total = entries.length): Page => ({ entries, page, pages, total });
const render = (entries: Entry[], over: { page?: number; pages?: number; total?: number; sort?: Sort; kind?: 'shared' | 'uploads' } = {}) =>
  galleryView({
    access: access(over.kind),
    page: pageOf(entries, over.page, over.pages, over.total),
    sort: over.sort ?? 'newest',
    urls: entries.map((e) => `https://cdn/${e.filename}`),
  });

type Item = { media: { url: string }; description: string; spoiler: boolean };
type Option = { label: string; value: string; description?: string; emoji?: { id: string; name: string } };
const gridOf = (v: View) => (walk(v).find((n) => n.type === ComponentType.MediaGallery) as unknown as { items: Item[] }).items;
const buttonsOf = (v: View) =>
  walk(v).filter((n) => n.type === ComponentType.Button) as unknown as { custom_id: string; label: string; disabled?: boolean }[];
const optionsOf = (v: View) => (walk(v).find((n) => n.type === ComponentType.StringSelect) as unknown as { options: Option[] }).options;

describe('posted views', () => {
  const post = { posterName: 'Olive' };
  const posted = (entries: Entry[], kind: 'shared' | 'uploads' = 'shared', page = 2, pages = 3) =>
    galleryView({ access: access(kind), page: pageOf(entries, page, pages, 20), sort: 'newest', urls: entries.map((e) => `u/${e.filename}`), post });

  it('browses by message, with Close instead of View together and a disabled page indicator', () => {
    const v = posted(Array.from({ length: 9 }, (_, i) => entry(i + 1)));
    expect(textOf(v)).toContain('## Kyoto\\_trip\n-# Page 2 of 3 · Newest first · Posted by Olive');
    expect(buttonsOf(v).map((b) => [b.custom_id, b.label, !!b.disabled])).toEqual([
      [postIds.page(1, 'newest'), '◀', false],
      [postIds.at(2, 'newest'), '2 / 3', true],
      [postIds.page(3, 'newest'), '▶', false],
      [postIds.page(1, 'oldest'), '⇅ Newest', false],
      [postIds.close, 'Close', false],
    ]);
    const customIds = walk(v).flatMap((n) => (n.custom_id ? [n.custom_id] : []));
    expect(new Set(customIds).size).toBe(customIds.length);
    expect(customIds).toContain(postIds.details);
  });

  it("names My uploads after the poster, blurs flagged images even there, and can still be closed when empty", () => {
    const v = posted([entry(1, { scanFlags: 2 }), entry(2)], 'uploads', 1, 1);
    expect(textOf(v)).toContain("## Olive's uploads");
    expect(gridOf(v).map((i) => i.spoiler)).toEqual([true, false]);
    const empty = galleryView({ access: access(), page: pageOf([]), sort: 'newest', urls: [], post });
    expect(textOf(empty)).toContain('No images yet. · Posted by Olive');
    expect(buttonsOf(empty).map((b) => b.custom_id)).toEqual([postIds.close]);
  });

  it('shows a posted image without the original filename or other galleries, Close only on the post itself', () => {
    const e = entry(1, { caption: 'Golden hall', scanFlags: 4 });
    const v = publicEntryView({ entry: e, url: 'u', galleryName: 'Kyoto_trip', posterName: 'Olive', posted: true });
    const body = textOf(v);
    expect(body).toContain('## Photo 1\nGolden hall\n-# Uploaded by Max');
    expect(body).toContain('-# From Kyoto\\_trip · Posted by Olive');
    expect(body).not.toContain('IMG_1');
    expect(body).not.toContain('In:');
    expect(gridOf(v)[0]!.spoiler).toBe(true);
    expect(buttonsOf(v).map((b) => b.custom_id)).toEqual([postIds.close]);
    const details = publicEntryView({ entry: e, url: 'u', galleryName: null, posterName: 'Olive', posted: false });
    expect(textOf(details)).toContain('-# Posted by Olive');
    expect(buttonsOf(details)).toHaveLength(0);
  });
});

describe('galleryView', () => {
  it('shows the name and the empty state, with no buttons', () => {
    const v = galleryView({ access: access(), page: pageOf([]), sort: 'newest', urls: [], notice: 'Created.' });
    expect(textOf(v)).toMatch(/^Created\.\n## Kyoto\\_trip\n-# No images yet/);
    expect(textOf(v)).not.toContain('Numbered');
    expect(buttonsOf(v)).toHaveLength(0);
  });

  it('shows a full page as a 9-image grid with page, sort and details controls within Discord limits', () => {
    const v = render(Array.from({ length: 9 }, (_, i) => entry(i + 1, { name: '*'.repeat(80), caption: 'c'.repeat(500) })), {
      page: 2,
      pages: 7,
      total: 60,
    });
    const nodes = walk(v);
    expect(nodes.length).toBeLessThanOrEqual(40);
    expect(textOf(v)).toContain('-# Page 2 of 7 · Newest first\n-# Numbered left to right, top to bottom.');
    expect(gridOf(v)).toHaveLength(9);
    const customIds = nodes.flatMap((n) => (n.custom_id ? [n.custom_id] : []));
    expect(new Set(customIds).size).toBe(customIds.length);
    for (const id of customIds) expect(id.length).toBeLessThanOrEqual(100);
    expect(
      buttonsOf(v).map((b) => [b.custom_id, b.label, !!b.disabled]),
      'private gallery view buttons [custom_id, label, disabled]: the last one posts publicly and is labelled "View together" (formerly "Post here")',
    ).toEqual([
      [ids.page(GALLERY_ID, 1, 'newest'), '◀', false],
      [ids.jump(GALLERY_ID, 'newest'), '2 / 7', false],
      [ids.page(GALLERY_ID, 3, 'newest'), '▶', false],
      [ids.page(GALLERY_ID, 1, 'oldest'), '⇅ Newest', false],
      [postIds.postGallery(GALLERY_ID, 2, 'newest'), 'View together', false],
    ]);
    for (const o of optionsOf(v)) {
      expect(o.label.length).toBeLessThanOrEqual(100);
      expect(o.description!.length).toBeLessThanOrEqual(100);
    }
  });

  it('keeps a full page under 4,000 text characters, counting grid descriptions, with the longest header', () => {
    const name = '_'.repeat(100);
    const v = galleryView({
      access: { ...access(), gallery: { ...access().gallery, name } },
      page: pageOf(
        Array.from({ length: 9 }, (_, i) => entry(i + 1, { name: '*'.repeat(80), caption: 'c'.repeat(500), uploaderName: 'u'.repeat(32) })),
        999_999,
        999_999,
        9_000_000,
      ),
      sort: 'newest',
      urls: Array.from({ length: 9 }, (_, i) => `https://cdn/${i}.jpg`),
      notice: `Created **${'\\_'.repeat(50)}**. Invite people with \`/share\`.`,
    });
    const descriptions = gridOf(v).reduce((n, item) => n + item.description.length, 0);
    expect(textOf(v).length + descriptions).toBeLessThan(4000);
  });

  it('labels details options by grid position, with the uploader avatar emoji, and has no labels on the grid itself', () => {
    const v = render([entry(1, { name: 'Golden hall', caption: 'Kinkaku-ji' }), entry(2, { uploaderEmojiId: null })]);
    expect(textOf(v)).not.toContain('Golden hall');
    expect(textOf(v)).toContain('-# 2 images · Newest first');
    const [first, second] = optionsOf(v);
    expect(first).toEqual({
      label: '1 · Golden hall',
      value: entry(1).imageId,
      description: 'Kinkaku-ji · Max',
      emoji: { id: '1572114628199059497', name: 'u_81431674457436160' },
    });
    expect(second).toEqual({ label: '2 · Photo 2', value: entry(2).imageId, description: 'Max' });
    expect(gridOf(v)[0]).toEqual({ media: { url: 'https://cdn/1.jpg' }, description: 'Golden hall · Kinkaku-ji · Max', spoiler: false });
  });

  it('disables ◀ on the first page, ▶ on the last, and the page jump when there is one page', () => {
    const one = buttonsOf(render([entry(1)]));
    expect(one.map((b) => !!b.disabled)).toEqual([true, true, true, false, false]);
    const last = buttonsOf(render([entry(1)], { page: 3, pages: 3, total: 19 }));
    expect(last.map((b) => !!b.disabled)).toEqual([false, false, true, false, false]);
  });

  it('cycles sort Newest → Oldest → Name A–Z → Newest, back to page 1', () => {
    const sortButton = (sort: Sort) => buttonsOf(render([entry(1)], { sort, page: 2, pages: 2, total: 10 }))[3]!;
    expect(sortButton('newest').custom_id).toBe(ids.page(GALLERY_ID, 1, 'oldest'));
    expect(sortButton('oldest')).toMatchObject({ custom_id: ids.page(GALLERY_ID, 1, 'name'), label: '⇅ Oldest' });
    expect(sortButton('name')).toMatchObject({ custom_id: ids.page(GALLERY_ID, 1, 'newest'), label: '⇅ A–Z' });
  });

  it('spoilers scan-flagged images in shared galleries only', () => {
    const flagged = entry(1, { scanFlags: 16 });
    expect(gridOf(render([flagged]))[0]!.spoiler).toBe(true);
    expect(gridOf(render([flagged], { kind: 'uploads' }))[0]!.spoiler).toBe(false);
    expect(textOf(render([flagged], { kind: 'uploads' }))).toContain('## My uploads');
  });
});

describe('entryView', () => {
  const show = (viewerId: string, over: { kind?: 'shared' | 'uploads'; role?: 'owner' | 'member'; e?: Entry; galleries?: string[] } = {}) =>
    entryView({
      access: { ...access(over.kind), role: over.role ?? 'member' },
      entry: over.e ?? entry(1),
      url: 'https://cdn/1.jpg',
      viewerId,
      galleries: over.galleries ?? ['My uploads', 'Kyoto'],
    });
  const UPLOADER = entry(1).uploaderId;

  it('shows name, caption, uploader and galleries, and the original filename only to the uploader', () => {
    const e = entry(1, { name: 'Golden_hall', caption: 'Kinkaku-ji' });
    const other = textOf(show('someone-else', { e, galleries: ['Kyoto'] }));
    expect(other).toContain('## Golden\\_hall\nKinkaku\\-ji\n-# Uploaded by Max · <t:1794873600:D> · 2.4 MB\n-# In: Kyoto');
    expect(other).not.toContain('IMG_1');
    expect(textOf(show(UPLOADER, { e }))).toContain('-# Original file: IMG\\_1.jpg');
  });

  it('gives the uploader every action, other members only Remove, and My uploads no Remove; everyone may post', () => {
    const labels = (v: View) => buttonsOf(v).map((b) => b.label);
    expect(
      labels(show(UPLOADER)),
      'image view button labels for the uploader in a shared gallery; the post button reads "View together" (formerly "Post here")',
    ).toEqual(['Rename', 'Edit caption', 'Add to gallery', 'Remove from gallery', 'Delete everywhere', 'View together']);
    expect(
      labels(show('someone-else', { role: 'owner' })),
      'image view button labels for a non-uploader owner; the post button reads "View together" (formerly "Post here")',
    ).toEqual(['Remove from gallery', 'View together']);
    expect(
      labels(show(UPLOADER, { kind: 'uploads', role: 'owner' })),
      'image view button labels in My uploads; the post button reads "View together" (formerly "Post here")',
    ).toEqual(['Rename', 'Edit caption', 'Add to gallery', 'Delete everywhere', 'View together']);
    expect(buttonsOf(show(UPLOADER)).map((b) => b.custom_id)).toEqual([
      imageIds.rename(GALLERY_ID, entry(1).imageId),
      imageIds.caption(GALLERY_ID, entry(1).imageId),
      imageIds.addTo(GALLERY_ID, entry(1).imageId),
      imageIds.remove(GALLERY_ID, entry(1).imageId),
      imageIds.delete(GALLERY_ID, entry(1).imageId),
      postIds.postImage(GALLERY_ID, entry(1).imageId),
    ]);
    const rows = walk(show(UPLOADER)).filter((n) => n.type === ComponentType.ActionRow);
    expect(rows.map((r) => r.components!.length)).toEqual([5, 1]);
  });

  it('caps the gallery list', () => {
    const names = Array.from({ length: 8 }, (_, i) => `G${i}`);
    expect(textOf(show(UPLOADER, { galleries: names }))).toContain('-# In: G0, G1, G2, G3, G4 and 3 more');
  });

  it('asks before deleting everywhere, with Cancel going back to the image', () => {
    const v = deleteConfirmView(GALLERY_ID, entry(1), 4);
    expect(textOf(v)).toContain("## Delete Photo 1 everywhere?\nIt's removed from all 3 galleries it's in and My uploads");
    expect(buttonsOf(v).map((b) => [b.label, b.custom_id])).toEqual([
      ['Delete everywhere', imageIds.confirmDelete(GALLERY_ID, entry(1).imageId)],
      ['Cancel', imageIds.view(GALLERY_ID, entry(1).imageId)],
    ]);
    expect(textOf(deleteConfirmView(GALLERY_ID, entry(1), 2))).toContain("It's removed from the 1 gallery it's in and My uploads");
    expect(textOf(deleteConfirmView(GALLERY_ID, entry(1), 1))).toContain("It's removed from My uploads,");
  });

  it('uses the default avatar for users without one', () => {
    expect(avatarUrl('81431674457436160', null)).toMatch(/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
    expect(avatarUrl('1', 'abc')).toBe('https://cdn.discordapp.com/avatars/1/abc.png?size=128');
  });
});

describe('View together (the public post button, formerly "Post here")', () => {
  const asMember = (kind: 'shared' | 'uploads' = 'shared'): GalleryAccess => ({ ...access(kind), role: 'member' });
  const postButtonsOf = (v: View) => buttonsOf(v).filter((b) => b.custom_id.startsWith('post:g:') || b.custom_id.startsWith('post:i:'));

  it('labels the gallery view button "View together" for a member, keeping the post:g:<gallery>:<page>:<sort> custom ID', () => {
    const v = galleryView({ access: asMember(), page: pageOf([entry(1), entry(2)], 2, 3, 20), sort: 'oldest', urls: ['u/1', 'u/2'] });
    const posts = postButtonsOf(v);
    expect(
      posts.map((b) => [b.custom_id, b.label]),
      'a gallery member viewing page 2 sorted oldest-first privately should see exactly one public-post button, ' +
        `custom_id "post:g:${GALLERY_ID}:2:oldest" (unchanged) and label "View together" (was "Post here")`,
    ).toEqual([[`post:g:${GALLERY_ID}:2:oldest`, 'View together']]);
    expect(postIds.postGallery(GALLERY_ID, 2, 'oldest'), 'postIds.postGallery custom ID format must not change').toBe(
      `post:g:${GALLERY_ID}:2:oldest`,
    );
    const last = buttonsOf(v).at(-1)!;
    expect(last.label, 'the "View together" button stays in the same position: last in the gallery view nav row').toBe('View together');
  });

  it('labels the image view button "View together" for a member who did not upload it, keeping the post:i:<gallery>:<image> custom ID', () => {
    const e = entry(1);
    const v = entryView({ access: asMember(), entry: e, url: 'https://cdn/1.jpg', viewerId: 'someone-else', galleries: ['Kyoto'] });
    expect(
      postButtonsOf(v).map((b) => [b.custom_id, b.label]),
      'a non-uploader member opening an image privately should see exactly one public-post button, ' +
        `custom_id "post:i:${GALLERY_ID}:${e.imageId}" (unchanged) and label "View together" (was "Post here")`,
    ).toEqual([[`post:i:${GALLERY_ID}:${e.imageId}`, 'View together']]);
    expect(postIds.postImage(GALLERY_ID, e.imageId), 'postIds.postImage custom ID format must not change').toBe(
      `post:i:${GALLERY_ID}:${e.imageId}`,
    );
  });

  it('never says "Post here" (any case) anywhere in the rendered gallery, image and posted views', () => {
    const e = entry(1, { caption: 'Kinkaku-ji' });
    const views: [string, View][] = [
      ['private gallery view (owner)', render([entry(1), entry(2)], { page: 1, pages: 2, total: 12 })],
      ['private gallery view (member)', galleryView({ access: asMember(), page: pageOf([entry(1)]), sort: 'newest', urls: ['u/1'] })],
      ['private My uploads view', render([entry(1)], { kind: 'uploads' })],
      ['empty private gallery view', galleryView({ access: access(), page: pageOf([]), sort: 'newest', urls: [] })],
      [
        'posted gallery view',
        galleryView({ access: access(), page: pageOf([entry(1)]), sort: 'newest', urls: ['u/1'], post: { posterName: 'Olive' } }),
      ],
      ['image view (uploader)', entryView({ access: access(), entry: e, url: 'u', viewerId: e.uploaderId, galleries: ['Kyoto'] })],
      ['image view (other member)', entryView({ access: asMember(), entry: e, url: 'u', viewerId: 'x', galleries: ['Kyoto'] })],
      ['image view (My uploads)', entryView({ access: access('uploads'), entry: e, url: 'u', viewerId: e.uploaderId, galleries: [] })],
      ['posted image view', publicEntryView({ entry: e, url: 'u', galleryName: 'Kyoto', posterName: 'Olive', posted: true })],
      ['posted image details', publicEntryView({ entry: e, url: 'u', galleryName: null, posterName: 'Olive', posted: false })],
    ];
    for (const [name, v] of views) {
      // Every user-facing string (text, button labels, menu labels and placeholders) is in the serialized view.
      const json = JSON.stringify(v);
      expect(json, `${name}: rendered view must not contain "Post here" (renamed to "View together")`).not.toMatch(/post here/i);
    }
  });
});

describe('renameForm', () => {
  it('calls a video a video', () => {
    const form = renameForm(GALLERY_ID, entry(1, { mime: 'video/mp4' }), true);
    expect(form.title).toBe('Rename video');
    expect((form.components[0] as { description?: string }).description).toBe('Your name for this video. Galleries keep the names they have.');
    expect(renameForm(GALLERY_ID, entry(1), true).title).toBe('Rename image');
  });
});

describe('/add views', () => {
  const target = { id: GALLERY_ID, name: 'Kyoto_trip' };
  const picker = (entries: Entry[], hasUploads = true, page = pageOf(entries)) =>
    pickerView({ target, page, urls: entries.map((e) => `https://cdn/${e.filename}`), hasUploads });
  type Select = { custom_id: string; min_values: number; max_values: number; options: Option[] };
  const selectOf = (v: View) => walk(v).find((n) => n.type === ComponentType.StringSelect) as unknown as Select | undefined;

  it('offers every image on the page, numbered by grid position, and says how the numbers run', () => {
    const entries = Array.from({ length: 9 }, (_, i) => entry(i + 1));
    const v = picker(entries, true, pageOf(entries, 2, 3, 20));
    expect(gridOf(v)).toHaveLength(9);
    const s = selectOf(v)!;
    expect(s).toMatchObject({ custom_id: addIds.picked(GALLERY_ID), min_values: 1, max_values: 9 });
    expect(s.options.map((o) => o.label)).toEqual(entries.map((_, i) => `${i + 1} · Photo ${i + 1}`));
    expect(textOf(v)).toContain("-# From My uploads that aren't here yet · Page 2 of 3\n-# Numbered left to right, top to bottom.");
    expect(buttonsOf(v).map((b) => [b.label, !!b.disabled])).toEqual([['◀', false], ['2 / 3', true], ['▶', false]]);
    expect(buttonsOf(v)[0]!.custom_id).toBe(addIds.pick(GALLERY_ID, 1));
  });

  it('tells apart an empty My uploads from one that is all in the gallery already', () => {
    expect(textOf(picker([], true))).toContain('Everything in My uploads is already in Kyoto\\_trip.');
    expect(textOf(picker([], false))).toContain('Nothing in My uploads yet.');
    expect(selectOf(picker([]))).toBeUndefined();
    expect(buttonsOf(picker([])).map((b) => b.custom_id)).toEqual([addIds.uploadNew(GALLERY_ID)]);
  });

  it('offers one naming button per 5 images, plus Add more and Open gallery, all within custom_id limits', () => {
    const images = Array.from({ length: 7 }, (_, i) => ({ imageId: entry(i + 1).imageId, name: `Photo ${i + 1}`, originalFilename: 'x.jpg', mime: 'image/jpeg' }));
    const batch = '1794873600123456';
    const v = addedView({ target, batch, images, clashes: [{ imageId: images[2]!.imageId, name: 'Photo 3-2' }], already: 2 });
    expect(textOf(v)).toContain('## Added 7 images to Kyoto\\_trip\n1. Photo 1');
    expect(textOf(v)).toContain('-# Image 3 is called Photo 3\\-2 (name taken).\n-# 2 others were already there.');
    const buttons = buttonsOf(v);
    expect(buttons.map((b) => b.label)).toEqual(['Name images 1–5', 'Name images 6–7', 'Add more', 'Open gallery']);
    expect(buttons[1]!.custom_id).toBe(addIds.name(GALLERY_ID, batch, 7, 5));
    for (const b of buttons) expect(b.custom_id.length).toBeLessThanOrEqual(100);
  });

  it('notes when removals since the list was shown changed its numbers', () => {
    const images = [{ imageId: entry(2).imageId, name: 'Photo 2', originalFilename: 'x.jpg', mime: 'image/jpeg' }];
    const v = addedView({ target, batch: '1', images, clashes: [], renumbered: true });
    expect(textOf(v)).toContain('-# Some of these were removed from Kyoto\\_trip, so the numbers changed.');
    expect(buttonsOf(v)[0]).toMatchObject({ label: 'Name image 1', custom_id: addIds.name(GALLERY_ID, '1', 1, 0) });
  });

  it('prefills the naming form with the current names, five at a time', () => {
    const images = Array.from({ length: 7 }, (_, i) => ({ imageId: entry(i + 1).imageId, name: `Photo ${i + 1}`, originalFilename: `IMG_${i + 1}.jpg`, mime: 'image/jpeg' }));
    const form = addNamingForm(GALLERY_ID, '1', 5, images);
    expect(form.title).toBe('Name images 6–7');
    expect(form.custom_id).toBe(addIds.name(GALLERY_ID, '1', 7, 5));
    const fields = form.components as unknown as { label: string; component: { custom_id: string; value: string } }[];
    expect(fields.map((f) => [f.label, f.component.custom_id, f.component.value])).toEqual([
      ['Image 6', images[5]!.imageId, 'Photo 6'],
      ['Image 7', images[6]!.imageId, 'Photo 7'],
    ]);
  });

  it('calls added videos videos', () => {
    const clip = { imageId: entry(1).imageId, name: 'Clip', originalFilename: 'PXL_1.mp4', mime: 'video/mp4' };
    const photo = { imageId: entry(2).imageId, name: 'Photo 2', originalFilename: 'x.jpg', mime: 'image/jpeg' };
    const one = addedView({ target, batch: '1', images: [clip], clashes: [{ imageId: clip.imageId, name: 'Clip-2' }] });
    expect(textOf(one), 'one video added').toContain('## Added 1 video to Kyoto\\_trip');
    expect(textOf(one), 'clash note for a video').toContain('-# Video 1 is called Clip\\-2 (name taken).');
    expect(buttonsOf(one)[0]!.label, 'naming button for one video').toBe('Name video 1');
    expect(textOf(addedView({ target, batch: '1', images: [photo, clip], clashes: [] })), 'a photo and a video added').toContain('## Added 1 image and 1 video to');
    const form = addNamingForm(GALLERY_ID, '1', 0, [photo, clip]);
    expect([form.title, ...(form.components as unknown as { label: string }[]).map((f) => f.label)], 'form for a photo and a video').toEqual([
      'Name files 1–2',
      'Image 1',
      'Video 2',
    ]);
  });

  it('explains when the image is already in every gallery', () => {
    const v = imageTargetsView(GALLERY_ID, entry(1).imageId, 'Photo 1', []);
    expect(textOf(v)).toContain("It's already in every gallery you're in");
    expect(buttonsOf(v).map((b) => b.custom_id)).toEqual([imageIds.view(GALLERY_ID, entry(1).imageId)]);
    const pick = imageTargetsView(GALLERY_ID, entry(1).imageId, 'Photo 1', [{ id: 'G2', name: 'Osaka' }]);
    expect(textOf(pick)).toContain('It goes in under its My uploads name.');
    expect(selectOf(pick)).toMatchObject({ custom_id: addIds.imageTarget(GALLERY_ID, entry(1).imageId), options: [{ label: 'Osaka', value: 'G2' }] });
  });
});
