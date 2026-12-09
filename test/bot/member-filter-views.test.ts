// Filter a gallery by member: the view side (custom IDs, the "Filter by member…" menu, header and empty state).
// API assumed here (see the member-filter spec):
//   galleryView({ ..., uploaders?: Uploader[], filter?: { userId, name } })
//   Uploader = { userId, name, emojiId: string | null, count } as galleryUploaders returns it (count desc, then name)
//   ids.page(galleryId, page, sort, uploaderId?), ids.jump(galleryId, sort, uploaderId?), ids.filter(galleryId, sort)
//   postIds.postGallery(galleryId, page, sort, uploaderId?), postIds.page(page, sort, uploaderId?),
//   postIds.at(page, sort, uploaderId?), postIds.filter(sort)
//   jumpForm(galleryId, sort, uploaderId?)
import { ComponentType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { Entry, Page, Sort } from '../../src/core/browse.js';
import type { GalleryAccess } from '../../src/core/permissions.js';
import type { View } from '../../src/bot/ui.js';
import { galleryView, ids, jumpForm } from '../../src/bot/views/galleries.js';
import { postIds } from '../../src/bot/views/post-ids.js';

type Node = {
  type: number;
  components?: Node[];
  content?: string;
  custom_id?: string;
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  options?: Option[];
};
type Option = { label: string; value: string; description?: string; emoji?: { id: string; name: string }; default?: boolean };
type Uploader = { userId: string; name: string; emojiId: string | null; count: number };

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
const customIdsOf = (v: View) => walk(v).flatMap((n) => (n.custom_id ? [n.custom_id] : []));
const buttonsOf = (v: View) => walk(v).filter((n) => n.type === ComponentType.Button);
const selectWithId = (v: View, id: string) => walk(v).find((n) => n.type === ComponentType.StringSelect && n.custom_id === id);
/** The container's direct children: header, grid, then action rows. */
const topLevel = (v: View) => (v.components[0] as unknown as Node).components ?? [];

const GALLERY_ID = '01JGALLERY0000000000000000';
const ALICE = '100000000000000001';
const BOB = '100000000000000002';
const CAROL = '100000000000000003';
const LONGEST_SNOWFLAKE = '12345678901234567890';
const EMOJI = '1572114628199059497';

const access = (kind: 'shared' | 'uploads' = 'shared'): GalleryAccess => ({
  gallery: { id: GALLERY_ID, name: 'Kyoto', kind, ownerId: 'o' },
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
  uploaderId: ALICE,
  uploaderName: 'Alice',
  uploaderAvatarHash: null,
  uploaderEmojiId: null,
  ...over,
});

const pageOf = (entries: Entry[], page = 1, pages = 1, total = entries.length): Page => ({ entries, page, pages, total });

const alice: Uploader = { userId: ALICE, name: 'Alice', emojiId: EMOJI, count: 4 };
const bob: Uploader = { userId: BOB, name: 'bob', emojiId: null, count: 1 };
const carol: Uploader = { userId: CAROL, name: 'Carol', emojiId: null, count: 2 };
/** As galleryUploaders returns them: most images first, then by name. */
const THREE = [alice, carol, bob];

type Over = {
  kind?: 'shared' | 'uploads';
  sort?: Sort;
  page?: Page;
  uploaders?: Uploader[];
  filter?: { userId: string; name: string };
  post?: { posterName: string };
};
const render = (o: Over = {}) => {
  const page = o.page ?? pageOf([entry(1), entry(2)]);
  return galleryView({
    access: access(o.kind),
    page,
    sort: o.sort ?? 'newest',
    urls: page.entries.map((e) => `https://cdn/${e.filename}`),
    ...(o.post ? { post: o.post } : {}),
    ...(o.uploaders ? { uploaders: o.uploaders } : {}),
    ...(o.filter ? { filter: o.filter } : {}),
  } as Parameters<typeof galleryView>[0]);
};

const nine = (uploaderId = ALICE, uploaderName = 'Alice') =>
  Array.from({ length: 9 }, (_, i) => entry(i + 1, { uploaderId, uploaderName }));

describe('member filter custom IDs', () => {
  it('keeps the old unfiltered forms byte-for-byte and appends the uploader only when filtered', () => {
    expect(ids.page(GALLERY_ID, 2, 'newest'), 'ids.page without a filter must stay the pre-filter form so old buttons match').toBe(
      `g:${GALLERY_ID}:p:2:s:newest`,
    );
    expect(ids.page(GALLERY_ID, 2, 'newest', ALICE), 'ids.page with uploader ALICE: the spec form g:{id}:p:{page}:s:{sort}:u:{userId}').toBe(
      `g:${GALLERY_ID}:p:2:s:newest:u:${ALICE}`,
    );
    expect(ids.jump(GALLERY_ID, 'oldest'), 'ids.jump without a filter must stay gj:{id}:{sort}').toBe(`gj:${GALLERY_ID}:oldest`);
    expect(ids.jump(GALLERY_ID, 'oldest', ALICE), 'ids.jump with a filter: gj:{id}:{sort}:{userId}').toBe(`gj:${GALLERY_ID}:oldest:${ALICE}`);
    expect(ids.filter(GALLERY_ID, 'name'), 'the private filter select: gf:{id}:{sort}').toBe(`gf:${GALLERY_ID}:name`);
    expect(postIds.postGallery(GALLERY_ID, 3, 'name'), 'View together without a filter must stay post:g:{id}:{page}:{sort}').toBe(
      `post:g:${GALLERY_ID}:3:name`,
    );
    expect(postIds.postGallery(GALLERY_ID, 3, 'name', ALICE), 'View together with a filter: post:g:{id}:{page}:{sort}:{userId}').toBe(
      `post:g:${GALLERY_ID}:3:name:${ALICE}`,
    );
    expect(postIds.page(2, 'newest'), 'posted page button without a filter must stay pg:{page}:{sort}').toBe('pg:2:newest');
    expect(postIds.at(2, 'newest'), 'posted page indicator without a filter must stay pg:{page}:{sort}:at').toBe('pg:2:newest:at');
  });

  it('gives filtered posted page buttons, indicators and the posted filter select distinct IDs within 100 characters', () => {
    const filtered = postIds.page(999_999, 'newest', LONGEST_SNOWFLAKE);
    const indicator = postIds.at(999_999, 'newest', LONGEST_SNOWFLAKE);
    expect(filtered, 'a filtered posted page button must differ from the unfiltered one, or the filter is lost').not.toBe(
      postIds.page(999_999, 'newest'),
    );
    expect(filtered, 'a filtered posted page button must contain the uploader id so the handler can read it back').toContain(LONGEST_SNOWFLAKE);
    expect(indicator, 'the filtered page indicator must differ from the filtered page button (IDs must be unique in a message)').not.toBe(filtered);
    expect(indicator, 'the filtered page indicator must differ from the unfiltered one').not.toBe(postIds.at(999_999, 'newest'));
    const posted = postIds.filter('newest');
    expect(typeof posted, 'postIds.filter(sort) must build the posted filter select custom id').toBe('string');
    const prefix = posted.split(':')[0];
    expect(['pg', 'pd', 'px', 'post', 'g', 'gj', 'gd', 'gf'], `posted filter select prefix "${prefix}" must not collide with an existing handler prefix`).not.toContain(prefix);
    expect(postIds.filter('newest'), 'the posted filter select id must carry the sort so a pick keeps it').not.toBe(postIds.filter('oldest'));
    const all = [
      filtered,
      indicator,
      posted,
      ids.page(GALLERY_ID, 999_999, 'oldest', LONGEST_SNOWFLAKE),
      ids.jump(GALLERY_ID, 'oldest', LONGEST_SNOWFLAKE),
      ids.filter(GALLERY_ID, 'oldest'),
      postIds.postGallery(GALLERY_ID, 999_999, 'oldest', LONGEST_SNOWFLAKE),
    ];
    for (const id of all) expect(id.length, `custom id "${id}" is ${id.length} chars; Discord allows 100`).toBeLessThanOrEqual(100);
  });

  it('opens the jump form with the filter in its custom id, and without it for old unfiltered presses', () => {
    expect(jumpForm(GALLERY_ID, 'newest', ALICE).custom_id, 'jumpForm(…, ALICE) submits back with the filter').toBe(ids.jump(GALLERY_ID, 'newest', ALICE));
    expect(jumpForm(GALLERY_ID, 'newest').custom_id, 'jumpForm without a filter keeps the old id').toBe(`gj:${GALLERY_ID}:newest`);
  });
});

describe('galleryView member filter menu', () => {
  it('is shown on its own row between the page buttons and Image details… for a shared gallery with 2+ uploaders', () => {
    const v = render({ uploaders: THREE });
    const menu = selectWithId(v, ids.filter(GALLERY_ID, 'newest'));
    expect(menu, `expected a select with custom_id ${ids.filter(GALLERY_ID, 'newest')} in a shared gallery with 3 uploaders`).toBeDefined();
    expect(menu!.placeholder, 'the filter menu placeholder').toBe('Filter by member…');
    const rows = topLevel(v).filter((n) => n.type === ComponentType.ActionRow);
    const kinds = rows.map((r) =>
      r.components!.every((c) => c.type === ComponentType.Button)
        ? 'buttons'
        : r.components!.some((c) => c.custom_id === ids.filter(GALLERY_ID, 'newest'))
          ? 'filter'
          : r.components!.some((c) => c.custom_id === ids.details(GALLERY_ID))
            ? 'details'
            : 'other',
    );
    expect(kinds, 'action rows in order: nav buttons, then the filter menu alone, then Image details…').toEqual(['buttons', 'filter', 'details']);
    expect(rows[1]!.components, 'the filter menu sits alone in its row').toHaveLength(1);
  });

  it('lists Everyone first (default when unfiltered), then uploaders by name ignoring case, with counts and avatar emoji', () => {
    const options = selectWithId(render({ uploaders: THREE }), ids.filter(GALLERY_ID, 'newest'))!.options!;
    expect(options.map((o) => o.label), 'uploaders [Alice(4), Carol(2), bob(1)] are listed by name, case-insensitive, after Everyone').toEqual([
      'Everyone',
      'Alice',
      'bob',
      'Carol',
    ]);
    expect(options[0], 'Everyone has value "all" and is the default when no filter is active').toMatchObject({ label: 'Everyone', value: 'all', default: true });
    expect(options[1], 'an uploader option: value = user id, description = "N images", emoji = avatar emoji named u_<userId>').toMatchObject({
      label: 'Alice',
      value: ALICE,
      description: '4 images',
      emoji: { id: EMOJI, name: `u_${ALICE}` },
    });
    expect(options[1]!.default, 'Alice is not the default when unfiltered').toBeFalsy();
    expect(options[2], 'one image is singular').toMatchObject({ label: 'bob', value: BOB, description: '1 image' });
    expect(options[2], 'an uploader without an avatar emoji gets no emoji key').not.toHaveProperty('emoji');
  });

  it('marks the active filter as the default instead of Everyone, and says "By <name>" in the header', () => {
    const v = render({ uploaders: THREE, filter: { userId: CAROL, name: 'Carol' }, page: pageOf(nine(CAROL, 'Carol'), 1, 3, 20) });
    const options = selectWithId(v, ids.filter(GALLERY_ID, 'newest'))!.options!;
    expect(options.filter((o) => o.default).map((o) => o.value), 'exactly the active filter (CAROL) is the default option').toEqual([CAROL]);
    expect(textOf(v), 'filtered header with several pages').toContain('-# Page 1 of 3 · Newest first · By Carol');
    const single = render({ uploaders: THREE, filter: { userId: ALICE, name: 'Alice' }, page: pageOf(nine().slice(0, 4)) });
    expect(textOf(single), 'filtered header on a single page').toContain('-# 4 images · Newest first · By Alice');
  });

  it('escapes markdown in the filter name in the header', () => {
    const v = render({ uploaders: THREE, filter: { userId: ALICE, name: 'a_li*ce' }, page: pageOf([entry(1)]) });
    expect(textOf(v), 'name "a_li*ce" must be escaped in the header').toContain('· By a\\_li\\*ce');
  });

  it('is hidden for a shared gallery with a single uploader and no filter, but shown once a filter is active', () => {
    const one = render({ uploaders: [alice] });
    expect(customIdsOf(one), 'one uploader, no filter: nothing to filter, so no filter menu').not.toContain(ids.filter(GALLERY_ID, 'newest'));
    expect(walk(one).filter((n) => n.type === ComponentType.StringSelect), 'one uploader: only the Image details… select').toHaveLength(1);
    const filtered = render({ uploaders: [alice], filter: { userId: ALICE, name: 'Alice' } });
    expect(customIdsOf(filtered), 'one uploader but a filter is active: show the menu so it can be cleared').toContain(ids.filter(GALLERY_ID, 'newest'));
  });

  it('works without uploaders passed (old callers) and shows no filter menu then', () => {
    const v = render();
    expect(walk(v).filter((n) => n.type === ComponentType.StringSelect), 'no uploaders given: only Image details…').toHaveLength(1);
  });

  it('never appears in My uploads', () => {
    const v = render({ kind: 'uploads', uploaders: THREE });
    expect(customIdsOf(v).filter((id) => id.startsWith('gf:')), 'My uploads with 3 uploaders listed: still no filter menu').toEqual([]);
    expect(textOf(v), 'My uploads header has no "By"').not.toContain('· By');
  });

  it('carries the filter on ◀, the page jump, ▶, sort and View together, and keeps every id unique and short', () => {
    const v = render({ uploaders: THREE, filter: { userId: ALICE, name: 'Alice' }, page: pageOf(nine(), 2, 7, 60) });
    expect(buttonsOf(v).map((b) => [b.custom_id, b.label, !!b.disabled]), 'nav buttons when filtered by ALICE on page 2 of 7').toEqual([
      [ids.page(GALLERY_ID, 1, 'newest', ALICE), '◀', false],
      [ids.jump(GALLERY_ID, 'newest', ALICE), '2 / 7', false],
      [ids.page(GALLERY_ID, 3, 'newest', ALICE), '▶', false],
      [ids.page(GALLERY_ID, 1, 'oldest', ALICE), '⇅ Newest', false],
      [postIds.postGallery(GALLERY_ID, 2, 'newest', ALICE), 'View together', false],
    ]);
    const all = customIdsOf(v);
    expect(new Set(all).size, `custom ids must be unique within the message: ${all.join(', ')}`).toBe(all.length);
    for (const id of all) expect(id.length, `custom id "${id}" must be ≤100 chars`).toBeLessThanOrEqual(100);
    const values = selectWithId(v, ids.filter(GALLERY_ID, 'newest'))!.options!.map((o) => o.value);
    expect(new Set(values).size, `filter option values must be unique: ${values.join(', ')}`).toBe(values.length);
  });

  it('shows "No images by <name>." with the menu when the filtered uploader has nothing left', () => {
    const v = render({ uploaders: [alice], filter: { userId: BOB, name: 'Bob' }, page: pageOf([]) });
    expect(textOf(v), 'empty filtered state names the member').toContain('No images by Bob.');
    expect(textOf(v), 'the filtered empty state replaces the "Add some with /upload" hint').not.toContain('No images yet');
    const menu = selectWithId(v, ids.filter(GALLERY_ID, 'newest'));
    expect(menu, 'the filter menu stays so the filter can be cleared').toBeDefined();
    expect(menu!.options![0], 'Everyone is offered to clear it').toMatchObject({ label: 'Everyone', value: 'all' });
    expect(buttonsOf(v), 'no nav buttons on an empty filtered page').toHaveLength(0);
  });

  it('caps the menu at 25 options: the 24 uploaders with most images (ties by name), listed by name', () => {
    // index i: name u{(7i mod 30)}, so name order differs from count order; indices 22..27 tie at 10 images.
    const many: Uploader[] = Array.from({ length: 30 }, (_, i) => ({
      userId: `1000000000000000${String(i).padStart(2, '0')}`,
      name: `u${String((i * 7) % 30).padStart(2, '0')}`,
      emojiId: null,
      count: i < 22 ? 60 - i : i < 28 ? 10 : 5,
    }));
    const ranked = [...many].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const top = ranked.slice(0, 24);
    const options = selectWithId(render({ uploaders: ranked }), ids.filter(GALLERY_ID, 'newest'))!.options!;
    expect(options, '30 uploaders: Everyone + 24 = 25 options (Discord max)').toHaveLength(25);
    const names = options.slice(1).map((o) => o.label);
    expect(names, 'the 24 kept uploaders, ordered by name').toEqual(top.map((u) => u.name).sort());
    expect(names, 'among the six tied at 10 images, u02 and u04 win the last two places by name').toEqual(expect.arrayContaining(['u02', 'u04']));
    expect(names, 'u09 (tied at 10 images, later by name) is dropped').not.toContain('u09');
  });

  it('keeps the active filter in a capped menu, dropping the 24th uploader instead', () => {
    const many: Uploader[] = Array.from({ length: 30 }, (_, i) => ({
      userId: `1000000000000000${String(i).padStart(2, '0')}`,
      name: `u${String((i * 7) % 30).padStart(2, '0')}`,
      emojiId: null,
      count: 60 - i,
    }));
    const outsider = many[29]!; // fewest images, not in the top 24
    const options = selectWithId(
      render({ uploaders: many, filter: { userId: outsider.userId, name: outsider.name }, page: pageOf([entry(1, { uploaderId: outsider.userId })]) }),
      ids.filter(GALLERY_ID, 'newest'),
    )!.options!;
    expect(options, 'still 25 options with an active filter outside the top 24').toHaveLength(25);
    const expected = [...many.slice(0, 23), outsider].map((u) => u.name).sort();
    expect(options.slice(1).map((o) => o.label), `top 23 by count plus the active filter (${outsider.name}), by name; the 24th (${many[23]!.name}) is dropped`).toEqual(expected);
    expect(options.find((o) => o.value === outsider.userId)?.default, 'the active filter is the default option').toBe(true);
    expect(options[0]!.default, 'Everyone is not the default while filtered').toBeFalsy();
  });

  it('truncates long names in option labels to 100 characters', () => {
    const long: Uploader = { userId: CAROL, name: 'x'.repeat(150), emojiId: null, count: 2 };
    const options = selectWithId(render({ uploaders: [alice, long] }), ids.filter(GALLERY_ID, 'newest'))!.options!;
    for (const o of options) expect(o.label.length, `option label "${o.label.slice(0, 20)}…" must be ≤100 chars`).toBeLessThanOrEqual(100);
  });

  it('stays under 4,000 text characters with the longest filtered header', () => {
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
      uploaders: [alice, { ...bob, name: '_'.repeat(32) }],
      filter: { userId: BOB, name: '_'.repeat(32) },
    } as Parameters<typeof galleryView>[0]);
    const grid = walk(v).find((n) => n.type === ComponentType.MediaGallery) as unknown as { items: { description: string }[] };
    const descriptions = grid.items.reduce((n, item) => n + item.description.length, 0);
    expect(textOf(v), 'the filter shows in the header').toContain('· By ');
    expect(textOf(v).length + descriptions, 'text + grid descriptions must stay under Discord’s 4,000').toBeLessThan(4000);
  });
});

describe('active filter on a member with no live images left (not in uploaders)', () => {
  const DAVE = '100000000000000004';

  it('still lists the member, selected, with "0 images", after Everyone (which is not selected)', () => {
    const v = render({ uploaders: THREE, filter: { userId: DAVE, name: 'Dave' }, page: pageOf([]) });
    const options = selectWithId(v, ids.filter(GALLERY_ID, 'newest'))?.options;
    expect(options, 'filter on Dave (not in uploaders): the filter menu must still be shown').toBeDefined();
    expect(options![0], 'Everyone stays first').toMatchObject({ label: 'Everyone', value: 'all' });
    expect(options![0]!.default, 'Everyone must not be the default while Dave is filtered').toBeFalsy();
    const dave = options!.find((o) => o.value === DAVE);
    expect(dave, `the active filter's member (value ${DAVE}) must be offered even with no live images; got values ${options!.map((o) => o.value).join(', ')}`).toBeDefined();
    expect(dave, 'the absent active member: label = display name, description "0 images", default true').toMatchObject({
      label: 'Dave',
      value: DAVE,
      description: '0 images',
      default: true,
    });
    expect(options!.filter((o) => o.default).map((o) => o.value), 'exactly one default option: Dave').toEqual([DAVE]);
    for (const u of THREE) expect(options!.map((o) => o.value), `the live uploader ${u.name} is still offered`).toContain(u.userId);
  });

  it('labels the member "this member" when there is no user row (the name passed in is "this member")', () => {
    const v = render({ uploaders: [alice, bob], filter: { userId: DAVE, name: 'this member' }, page: pageOf([]) });
    const dave = selectWithId(v, ids.filter(GALLERY_ID, 'newest'))?.options?.find((o) => o.value === DAVE);
    expect(dave, 'unknown member: option labelled "this member", "0 images", selected').toMatchObject({
      label: 'this member',
      value: DAVE,
      description: '0 images',
      default: true,
    });
  });

  it('is offered in the posted menu too', () => {
    const v = render({ post: { posterName: 'Olive' }, uploaders: THREE, filter: { userId: DAVE, name: 'Dave' }, page: pageOf([]) });
    const dave = selectWithId(v, postIds.filter('newest'))?.options?.find((o) => o.value === DAVE);
    expect(dave, 'posted view: absent active member offered, "0 images", selected').toMatchObject({ value: DAVE, description: '0 images', default: true });
  });

  it('takes the 24th uploader slot when 30 uploaders cap the menu', () => {
    const many: Uploader[] = Array.from({ length: 30 }, (_, i) => ({
      userId: `1000000000000000${String(i + 10).padStart(2, '0')}`,
      name: `u${String((i * 7) % 30).padStart(2, '0')}`,
      emojiId: null,
      count: 60 - i,
    }));
    const options = selectWithId(render({ uploaders: many, filter: { userId: DAVE, name: 'Dave' }, page: pageOf([]) }), ids.filter(GALLERY_ID, 'newest'))!
      .options!;
    expect(options, '30 uploaders + absent active member: still 25 options (Discord max)').toHaveLength(25);
    expect(options[0], 'Everyone first, not default').toMatchObject({ value: 'all' });
    expect(options[0]!.default, 'Everyone is not the default').toBeFalsy();
    expect(options.slice(1).map((o) => o.value).sort(), `top 23 uploaders by count plus Dave; the 24th (${many[23]!.name}) is dropped`).toEqual(
      [...many.slice(0, 23).map((u) => u.userId), DAVE].sort(),
    );
    expect(options.find((o) => o.value === DAVE), 'Dave is selected with "0 images"').toMatchObject({ description: '0 images', default: true });
  });
});

describe('posted gallery member filter', () => {
  const post = { posterName: 'Olive' };

  it('has its own filter select, filtered page buttons, and "By <name>" before "Posted by"', () => {
    const v = render({ post, uploaders: THREE, filter: { userId: ALICE, name: 'Alice' }, page: pageOf(nine(), 2, 3, 20) });
    expect(textOf(v), 'posted filtered header').toContain('-# Page 2 of 3 · Newest first · By Alice · Posted by Olive');
    expect(buttonsOf(v).map((b) => [b.custom_id, !!b.disabled]), 'posted nav buttons carry the filter; indicator disabled').toEqual([
      [postIds.page(1, 'newest', ALICE), false],
      [postIds.at(2, 'newest', ALICE), true],
      [postIds.page(3, 'newest', ALICE), false],
      [postIds.page(1, 'oldest', ALICE), false],
      [postIds.close, false],
    ]);
    const menu = selectWithId(v, postIds.filter('newest'));
    expect(menu, `posted view has a filter select with custom_id ${postIds.filter('newest')}`).toBeDefined();
    expect(customIdsOf(v), 'the posted view must not use the private filter id (it needs gallery access)').not.toContain(ids.filter(GALLERY_ID, 'newest'));
    expect(menu!.options!.find((o) => o.default)?.value, 'the active filter is the default in the posted menu').toBe(ALICE);
    const all = customIdsOf(v);
    expect(new Set(all).size, `posted custom ids must be unique: ${all.join(', ')}`).toBe(all.length);
    for (const id of all) expect(id.length, `custom id "${id}" must be ≤100 chars`).toBeLessThanOrEqual(100);
  });

  it('shows the menu on an unfiltered post with 2+ uploaders, Everyone default', () => {
    const v = render({ post, uploaders: THREE, page: pageOf(nine(), 1, 1, 9) });
    const menu = selectWithId(v, postIds.filter('newest'));
    expect(menu, 'unfiltered posted shared gallery with 3 uploaders shows the posted filter select').toBeDefined();
    expect(menu!.options![0], 'Everyone first and default').toMatchObject({ value: 'all', default: true });
  });

  it('keeps Close and the menu on an empty filtered post', () => {
    const v = render({ post, uploaders: [alice], filter: { userId: BOB, name: 'Bob' }, page: pageOf([]) });
    expect(textOf(v), 'posted empty filtered state').toContain('No images by Bob.');
    expect(customIdsOf(v), 'Close stays on an empty post').toContain(postIds.close);
    expect(customIdsOf(v), 'the posted filter menu stays so the filter can be cleared').toContain(postIds.filter('newest'));
  });

  it('never shows the menu on a posted My uploads', () => {
    const v = render({ post, kind: 'uploads', uploaders: THREE });
    expect(customIdsOf(v), 'posted My uploads: no posted filter select').not.toContain(postIds.filter('newest'));
  });
});
