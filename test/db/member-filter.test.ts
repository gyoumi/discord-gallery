// Filter a gallery by member, end to end through the real component/modal handlers and a real database.
// Handlers are dispatched the way src/bot/router.ts does (custom id split on ':'; first part is the prefix). The fake
// interactions carry no message components, so every handler must take its state from the custom id and select values.
import { and, eq } from 'drizzle-orm';
import { ComponentType } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { image, useTestDb } from './helpers.js';

/**
 * The bot's db, with its transactions tracked: renderGallery prefetches the next page in the background, and a
 * prefetch still running when the next test truncates the tables can deadlock it. afterEach waits for them.
 */
vi.mock('../../src/db/client.js', async () => {
  const { connect } = await import('../../src/db/connect.js');
  const { TEST_DATABASE_URL } = await import('./url.js');
  const client = connect(TEST_DATABASE_URL);
  const pending = new Set<Promise<unknown>>();
  const transaction = client.db.transaction.bind(client.db);
  client.db.transaction = ((...args: Parameters<typeof transaction>) => {
    const run = transaction(...args);
    pending.add(run);
    void run.catch(() => {}).finally(() => pending.delete(run));
    return run;
  }) as typeof transaction;
  return { ...client, pending };
});

/** No Discord: "signing" returns the unsigned CDN URL, which embeds the image id (attachment `att-<imageId>`). */
vi.mock('../../src/bot/urls.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/bot/urls.js')>();
  return { ...actual, signedUrls: vi.fn(async (_rest: unknown, urls: string[]) => urls) };
});

const { browseComponents, browseModals } = await import('../../src/bot/browse.js');
const { postComponents, refreshPostsShowing } = await import('../../src/bot/posts.js');
const { ids } = await import('../../src/bot/views/galleries.js');
const { postIds } = await import('../../src/bot/views/post-ids.js');
const { signedUrls } = await import('../../src/bot/urls.js');
const { addImages, placeImages, removeEntry } = await import('../../src/core/entries.js');
const { Denied } = await import('../../src/core/errors.js');
const { createGallery } = await import('../../src/core/galleries.js');
const { recordPost } = await import('../../src/core/posts.js');
const { invite, leaveGallery, respondToInvite } = await import('../../src/core/sharing.js');
const { ensureUser } = await import('../../src/core/users.js');
const { galleryImages, images, users } = await import('../../src/db/schema.js');

const db = useTestDb();

const { pending } = (await import('../../src/db/client.js')) as unknown as { pending: Set<Promise<unknown>> };
afterEach(async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (!pending.size) break;
    await Promise.allSettled([...pending]);
  }
});

const OLIVE = '100000000000000009';
const ALICE = '100000000000000001';
const BOB = '100000000000000002';
const XIA = '100000000000000004';
const NOBODY = '123456789012345678'; // a valid snowflake with no user row
const NAMES: Record<string, string> = { [OLIVE]: 'Olive', [ALICE]: 'Alice', [BOB]: 'Bob', [XIA]: 'Xia' };

type Node = { type: number; components?: Node[]; content?: string; custom_id?: string; options?: { value: string; default?: boolean }[]; items?: { media: { url: string }; spoiler: boolean }[] };
type Payload = { components: Node[]; message?: string };

const walk = (p: Payload): Node[] => {
  const out: Node[] = [];
  const visit = (n: Node) => {
    out.push(n);
    n.components?.forEach(visit);
  };
  p.components.forEach(visit);
  return out;
};
const textOf = (p: Payload) => walk(p).filter((n) => n.content).map((n) => n.content).join('\n');
const customIds = (p: Payload) => walk(p).flatMap((n) => (n.custom_id ? [n.custom_id] : []));
const gridItems = (p: Payload) => walk(p).find((n) => n.type === ComponentType.MediaGallery)?.items ?? [];
/** cdnUrl is `…/attachments/<channel>/att-<imageId>/<file>`. */
const gridIds = (p: Payload) => gridItems(p).map((i) => i.media.url.split('/')[5]!.replace(/^att-/, ''));
const menu = (p: Payload, id: string) => walk(p).find((n) => n.type === ComponentType.StringSelect && n.custom_id === id);
const defaultOf = (p: Payload, id: string) => menu(p, id)?.options?.find((o) => o.default)?.value;

type Opts = { userId: string; values?: string[]; messageId?: string; pageInput?: string; postedId?: string };

function fake(customId: string, o: Opts) {
  const replies: Payload[] = [];
  const followUps: Payload[] = [];
  const modals: { custom_id: string }[] = [];
  const interaction = {
    customId,
    user: { id: o.userId, globalName: NAMES[o.userId] ?? 'Someone', username: 'someone', avatar: null },
    client: { rest: { post: vi.fn() } },
    message: { id: o.messageId ?? 'm-private', components: [] },
    values: o.values ?? [],
    isButton: () => !o.values,
    isStringSelectMenu: () => !!o.values,
    isMessageComponent: () => true,
    isRepliable: () => true,
    fields: { getTextInputValue: () => o.pageInput ?? '1' },
    editReply: vi.fn(async (p: Payload) => {
      replies.push(p);
      return { id: p.message ?? o.messageId ?? 'm-private' };
    }),
    followUp: vi.fn(async (p: Payload) => {
      followUps.push(p);
      return { id: o.postedId ?? 'm-posted', channelId: 'c', flags: { has: () => false } };
    }),
    deleteReply: vi.fn(async () => {}),
    showModal: vi.fn(async (m: { custom_id: string }) => {
      modals.push(m);
    }),
  };
  return { interaction, replies, followUps, modals };
}

async function press(customId: string, o: Opts) {
  const [prefix, ...args] = customId.split(':');
  const handler = [...browseComponents, ...postComponents].find((h) => h.prefix === prefix);
  if (!handler) throw new Error(`No component handler for prefix "${prefix}" (custom id "${customId}")`);
  const f = fake(customId, o);
  await handler.run(f.interaction as never, args);
  return f;
}

async function submit(customId: string, pageInput: string, o: Opts) {
  const [prefix, ...args] = customId.split(':');
  const handler = browseModals.find((h) => h.prefix === prefix);
  if (!handler) throw new Error(`No modal handler for prefix "${prefix}" (custom id "${customId}")`);
  const f = fake(customId, { ...o, pageInput });
  await handler.run(f.interaction as never, args);
  return f;
}

const only = (f: { replies: Payload[] }, what: string) => {
  expect(f.replies, `${what}: expected exactly one editReply`).toHaveLength(1);
  return f.replies[0]!;
};

/** Olive owns Kyoto; Alice and Bob are members; Xia is not. Alice adds 10 images, then Bob 2, then Olive 1. */
async function scene() {
  for (const id of [OLIVE, ALICE, BOB, XIA]) await ensureUser(db, { id, displayName: NAMES[id]!, avatarHash: null });
  await db.update(users).set({ avatarEmojiId: '1572114628199059497' }).where(eq(users.id, ALICE));
  const { id: galleryId } = await createGallery(db, OLIVE, 'Kyoto');
  for (const id of [ALICE, BOB]) {
    await invite(db, OLIVE, galleryId, { id, displayName: NAMES[id]!, avatarHash: null });
    await respondToInvite(db, id, galleryId, true);
  }
  const byUser: Record<string, string[]> = { [ALICE]: [], [BOB]: [], [OLIVE]: [] };
  let minute = 0;
  for (const [userId, n] of [[ALICE, 10], [BOB, 2], [OLIVE, 1]] as const) {
    for (let i = 0; i < n; i++) {
      const imageId = await image(db, userId);
      await addImages(db, userId, galleryId, [{ imageId, name: `${NAMES[userId]} ${i}` }]);
      await db
        .update(galleryImages)
        .set({ addedAt: new Date(Date.UTC(2026, 10, 17, 0, minute++)) })
        .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
      byUser[userId]!.push(imageId);
    }
  }
  return { galleryId, byUser };
}

describe('private gallery view filtered by member (g, gf, gj)', () => {
  it('a filtered page button shows only that member, says "By <name>", and keeps the filter on every control', async () => {
    const { galleryId, byUser } = await scene();
    const bob = only(await press(ids.page(galleryId, 1, 'newest', BOB), { userId: ALICE }), 'Alice presses a page button filtered to Bob');
    expect(textOf(bob), 'header for Bob (2 images)').toContain('-# 2 images · Newest first · By Bob');
    expect(gridIds(bob), "grid holds Bob's 2 images, newest first").toEqual([...byUser[BOB]!].reverse());
    expect(defaultOf(bob, ids.filter(galleryId, 'newest')), 'the filter menu shows Bob as selected').toBe(BOB);
    expect(customIds(bob), 'sort keeps the filter and goes to page 1').toContain(ids.page(galleryId, 1, 'oldest', BOB));
    expect(customIds(bob), 'View together keeps the filter').toContain(postIds.postGallery(galleryId, 1, 'newest', BOB));

    const alice2 = only(await press(ids.page(galleryId, 2, 'newest', ALICE), { userId: BOB }), 'Bob presses page 2 filtered to Alice');
    expect(textOf(alice2), 'Alice has 10 images: page 2 of 2').toContain('-# Page 2 of 2 · Newest first · By Alice');
    expect(gridIds(alice2), "page 2 of Alice's images holds only her oldest").toEqual([byUser[ALICE]![0]]);
    expect(customIds(alice2), '◀ keeps the filter').toContain(ids.page(galleryId, 1, 'newest', ALICE));
    expect(customIds(alice2), 'the page jump keeps the filter').toContain(ids.jump(galleryId, 'newest', ALICE));
  });

  it('old page buttons without a filter keep working unfiltered, with the menu offered (Everyone selected)', async () => {
    const { galleryId } = await scene();
    const v = only(await press(`g:${galleryId}:p:2:s:newest`, { userId: ALICE }), 'old-style id g:{id}:p:2:s:newest');
    expect(textOf(v), '13 images unfiltered: page 2 of 2, no "By"').toContain('-# Page 2 of 2 · Newest first');
    expect(textOf(v), 'unfiltered header has no "By"').not.toContain('· By');
    expect(gridIds(v), 'page 2 of 13 holds 4 images').toHaveLength(4);
    expect(defaultOf(v, ids.filter(galleryId, 'newest')), '3 uploaders: menu shown, Everyone ("all") selected').toBe('all');
  });

  it('treats an invalid uploader id as no filter', async () => {
    const { galleryId } = await scene();
    for (const bad of ['not-a-snowflake', '123', 'x'.repeat(20), `${ALICE}0000`]) {
      const v = only(await press(`g:${galleryId}:p:1:s:newest:u:${bad}`, { userId: ALICE }), `page id with invalid uploader "${bad}"`);
      expect(textOf(v), `uploader "${bad}" is not a 17–20 digit snowflake, so the view is unfiltered`).toContain('-# Page 1 of 2 · Newest first');
      expect(textOf(v), `uploader "${bad}": no "By"`).not.toContain('· By');
    }
  });

  it('says "No images by <name>." for a member with nothing left, and "this member" when the user is unknown', async () => {
    const { galleryId, byUser } = await scene();
    for (const id of byUser[BOB]!) await db.update(images).set({ status: 'deleting' }).where(eq(images.id, id));
    const bob = only(await press(ids.page(galleryId, 1, 'newest', BOB), { userId: ALICE }), "filter to Bob after his images went");
    expect(textOf(bob), "Bob's images are all being deleted").toContain('No images by Bob.');
    expect(customIds(bob), 'the menu stays so the filter can be cleared').toContain(ids.filter(galleryId, 'newest'));

    const nobody = only(await press(ids.page(galleryId, 1, 'newest', NOBODY), { userId: ALICE }), 'filter to a snowflake with no user row');
    expect(textOf(nobody), 'unknown user: name falls back to "this member"').toContain('No images by this member.');
    expect(customIds(nobody), 'menu shown for an active filter even with no entries').toContain(ids.filter(galleryId, 'newest'));
  });

  it('keeps a member whose only image was removed in the menu, preselected with "0 images"', async () => {
    const { galleryId, byUser } = await scene();
    await removeEntry(db, OLIVE, galleryId, byUser[OLIVE]![0]!);
    const v = only(await press(ids.page(galleryId, 1, 'newest', OLIVE), { userId: ALICE }), "filter to Olive after her only image was removed");
    expect(textOf(v), 'Olive has nothing left here').toContain('No images by Olive.');
    const options = menu(v, ids.filter(galleryId, 'newest'))?.options as { label: string; value: string; description?: string; default?: boolean }[] | undefined;
    expect(options, 'the filter menu is shown so the filter can be cleared').toBeDefined();
    expect(options![0], 'Everyone first').toMatchObject({ label: 'Everyone', value: 'all' });
    expect(options![0]!.default, 'Everyone is not the default while Olive is filtered').toBeFalsy();
    expect(options!.find((o) => o.value === OLIVE), `Olive must still be offered, selected, with "0 images"; got values ${options!.map((o) => o.value).join(', ')}`).toMatchObject({
      label: 'Olive',
      description: '0 images',
      default: true,
    });

    const nobody = only(await press(ids.page(galleryId, 1, 'newest', NOBODY), { userId: ALICE }), 'filter to a snowflake with no user row');
    const unknown = menu(nobody, ids.filter(galleryId, 'newest'))?.options as { label: string; value: string; description?: string; default?: boolean }[] | undefined;
    expect(unknown?.find((o) => o.value === NOBODY), 'unknown user: option "this member", "0 images", selected').toMatchObject({
      label: 'this member',
      description: '0 images',
      default: true,
    });
  });

  it('includes a former member whose entries remain', async () => {
    const { galleryId, byUser } = await scene();
    await leaveGallery(db, BOB, galleryId, { removeOwnEntries: false });
    const v = only(await press(ids.page(galleryId, 1, 'newest', BOB), { userId: ALICE }), 'filter to Bob after he left');
    expect(textOf(v), 'Bob left but his 2 entries stay').toContain('-# 2 images · Newest first · By Bob');
    expect(gridIds(v).sort(), "Bob's entries").toEqual([...byUser[BOB]!].sort());
    const all = only(await press(ids.page(galleryId, 1, 'newest'), { userId: ALICE }), 'unfiltered after Bob left');
    const values = menu(all, ids.filter(galleryId, 'newest'))?.options?.map((o) => o.value);
    expect(values, 'Bob is still offered in the filter menu after leaving').toContain(BOB);
  });

  it('the filter select switches member on page 1 keeping the sort, and Everyone (or junk) clears it', async () => {
    const { galleryId, byUser } = await scene();
    const bob = only(await press(ids.filter(galleryId, 'oldest'), { userId: ALICE, values: [BOB] }), 'pick Bob in gf:{id}:oldest');
    expect(textOf(bob), 'sort kept (oldest), filter Bob').toContain('-# 2 images · Oldest first · By Bob');
    expect(gridIds(bob), "Bob's images, oldest first").toEqual(byUser[BOB]);

    const alice = only(await press(ids.filter(galleryId, 'oldest'), { userId: BOB, values: [ALICE] }), 'pick Alice');
    expect(textOf(alice), 'a new filter starts on page 1').toContain('-# Page 1 of 2 · Oldest first · By Alice');

    for (const value of ['all', 'garbage']) {
      const v = only(await press(ids.filter(galleryId, 'oldest'), { userId: ALICE, values: [value] }), `pick "${value}"`);
      expect(textOf(v), `value "${value}" means everyone: 13 images on 2 pages, oldest first`).toContain('-# Page 1 of 2 · Oldest first');
      expect(textOf(v), `value "${value}": no "By"`).not.toContain('· By');
    }
  });

  it('checks access on every filtered press', async () => {
    const { galleryId } = await scene();
    await expect(press(ids.page(galleryId, 1, 'newest', ALICE), { userId: XIA }), 'Xia is not in Kyoto: filtered page press is denied').rejects.toBeInstanceOf(Denied);
    await expect(press(ids.filter(galleryId, 'newest'), { userId: XIA, values: [ALICE] }), 'Xia is not in Kyoto: filter select is denied').rejects.toBeInstanceOf(Denied);
    await expect(press(ids.jump(galleryId, 'newest', ALICE), { userId: XIA }), 'Xia is not in Kyoto: jump button is denied').rejects.toBeInstanceOf(Denied);
  });

  it('the page jump form keeps the filter, and old jump ids still work unfiltered', async () => {
    const { galleryId } = await scene();
    const opened = await press(ids.jump(galleryId, 'newest', ALICE), { userId: BOB });
    expect(opened.modals.map((m) => m.custom_id), 'filtered jump button opens a form that submits with the filter').toEqual([ids.jump(galleryId, 'newest', ALICE)]);
    const old = await press(`gj:${galleryId}:newest`, { userId: BOB });
    expect(old.modals.map((m) => m.custom_id), 'old jump button opens the unfiltered form').toEqual([`gj:${galleryId}:newest`]);

    const filtered = only(await submit(ids.jump(galleryId, 'newest', ALICE), '5', { userId: BOB }), 'submit page 5 filtered to Alice');
    expect(textOf(filtered), 'page 5 clamps to Alice’s last page, 2').toContain('-# Page 2 of 2 · Newest first · By Alice');
    const unfiltered = only(await submit(`gj:${galleryId}:newest`, '2', { userId: BOB }), 'old form id, page 2');
    expect(textOf(unfiltered), 'old form: unfiltered page 2 of 2').toContain('-# Page 2 of 2 · Newest first');
    expect(textOf(unfiltered), 'old form: no "By"').not.toContain('· By');
  });

  it('My uploads ignores a filter in the id and never shows the menu', async () => {
    const { byUser } = await scene();
    const { uploadsGalleryId } = await ensureUser(db, { id: ALICE, displayName: 'Alice', avatarHash: null });
    await placeImages(db, uploadsGalleryId, ALICE, byUser[ALICE]!.slice(0, 3).map((imageId, i) => ({ imageId, name: `mine ${i}` })));
    const v = only(await press(ids.page(uploadsGalleryId, 1, 'newest', BOB), { userId: ALICE }), "Alice's My uploads with a Bob filter in the id");
    expect(textOf(v), 'My uploads shows all 3 of her uploads, unfiltered').toContain('-# 3 images · Newest first');
    expect(textOf(v), 'My uploads: no "By"').not.toContain('By Bob');
    expect(customIds(v).filter((id) => id.startsWith('gf:')), 'My uploads: no filter menu').toEqual([]);
  });

  it('prefetches the next page of the same filter', async () => {
    const { galleryId, byUser } = await scene();
    const sign = vi.mocked(signedUrls);
    sign.mockClear();
    await press(ids.page(galleryId, 1, 'newest', ALICE), { userId: BOB });
    await vi.waitFor(() => expect(sign.mock.calls.length, 'one signedUrls call for the page, one for the prefetch').toBeGreaterThanOrEqual(2));
    const prefetched = sign.mock.calls[1]![1].map((u) => u.split('/')[5]!.replace(/^att-/, ''));
    expect(prefetched, "the prefetch is page 2 of Alice's images (her oldest), not page 2 of everyone").toEqual([byUser[ALICE]![0]]);
  });
});

describe('posted gallery filtered by member (post, pg, posted filter select)', () => {
  it('posting a filtered view posts it filtered, and a scan-flag refresh keeps the filter', async () => {
    const { galleryId, byUser } = await scene();
    const f = await press(postIds.postGallery(galleryId, 1, 'newest', BOB), { userId: ALICE, postedId: 'm-post-filtered' });
    expect(f.followUps, 'View together sends the post as one followUp').toHaveLength(1);
    const posted = f.followUps[0]!;
    expect(textOf(posted), 'posted header: filter before poster').toContain('-# 2 images · Newest first · By Bob · Posted by Alice');
    expect(gridIds(posted), "posted grid holds Bob's images").toEqual([...byUser[BOB]!].reverse());
    expect(defaultOf(posted, postIds.filter('newest')), 'the post has its own filter select with Bob selected').toBe(BOB);
    expect(customIds(posted), 'posted sort button keeps the filter').toContain(postIds.page(1, 'oldest', BOB));

    await db.update(images).set({ scanFlags: 2 }).where(eq(images.id, byUser[BOB]![0]!));
    await refreshPostsShowing([byUser[BOB]![0]!]);
    const refreshed = f.replies.at(-1);
    expect(refreshed, 'the refresh edits the post').toBeDefined();
    expect(refreshed!.message, 'the refresh edits the posted message').toBe('m-post-filtered');
    expect(textOf(refreshed!), 'the refresh keeps the filter').toContain('By Bob · Posted by Alice');
    expect(gridItems(refreshed!).map((i) => i.spoiler), "Bob's older image (shown second, newest first) is now spoilered").toEqual([false, true]);
  });

  it('old View together ids post unfiltered', async () => {
    const { galleryId } = await scene();
    const f = await press(`post:g:${galleryId}:1:newest`, { userId: ALICE, postedId: 'm-post-old' });
    expect(textOf(f.followUps[0]!), 'old post id: unfiltered 13 images').toContain('-# Page 1 of 2 · Newest first · Posted by Alice');
    expect(textOf(f.followUps[0]!), 'old post id: no "By"').not.toContain('· By');
  });

  it('anyone can page a filtered post; indicators do nothing; old pg ids still work', async () => {
    const { galleryId, byUser } = await scene();
    await recordPost(db, { messageId: 'm-pg', channelId: 'c', kind: 'gallery', galleryId, postedBy: ALICE });
    const page2 = only(await press(postIds.page(2, 'newest', ALICE), { userId: XIA, messageId: 'm-pg' }), 'Xia pages a post filtered to Alice');
    expect(textOf(page2), 'posted page 2 of Alice').toContain('-# Page 2 of 2 · Newest first · By Alice · Posted by Alice');
    expect(gridIds(page2), "Alice's oldest image").toEqual([byUser[ALICE]![0]]);

    const at = await press(postIds.at(2, 'newest', ALICE), { userId: XIA, messageId: 'm-pg' });
    expect(at.replies, 'the filtered page indicator is disabled and its press does nothing').toHaveLength(0);
    const oldAt = await press('pg:2:newest:at', { userId: XIA, messageId: 'm-pg' });
    expect(oldAt.replies, 'the old page indicator id pg:2:newest:at still does nothing').toHaveLength(0);

    const old = only(await press('pg:2:newest', { userId: XIA, messageId: 'm-pg' }), 'old posted page id pg:2:newest');
    expect(textOf(old), 'old posted page id: unfiltered page 2').toContain('-# Page 2 of 2 · Newest first · Posted by Alice');
    expect(textOf(old), 'old posted page id: no "By"').not.toContain('· By');
  });

  it('a scan-flag refresh after paging a filtered post keeps the filter', async () => {
    const { galleryId, byUser } = await scene();
    await recordPost(db, { messageId: 'm-pg-refresh', channelId: 'c', kind: 'gallery', galleryId, postedBy: ALICE });
    const f = await press(postIds.page(1, 'newest', BOB), { userId: XIA, messageId: 'm-pg-refresh' });
    await db.update(images).set({ scanFlags: 2 }).where(eq(images.id, byUser[BOB]![1]!));
    await refreshPostsShowing([byUser[BOB]![1]!]);
    expect(f.replies, 'one edit for the press, one for the refresh').toHaveLength(2);
    expect(textOf(f.replies[1]!), 'refresh keeps Bob filter').toContain('-# 2 images · Newest first · By Bob · Posted by Alice');
  });

  it('anyone can change a post’s filter with its select: page 1, same sort, Everyone clears; a refresh keeps it', async () => {
    const { galleryId, byUser } = await scene();
    await recordPost(db, { messageId: 'm-pf', channelId: 'c', kind: 'gallery', galleryId, postedBy: ALICE });
    const f = await press(postIds.filter('oldest'), { userId: XIA, messageId: 'm-pf', values: [BOB] });
    const bob = only(f, 'Xia picks Bob in the posted filter select');
    expect(textOf(bob), 'posted, sort kept, filtered to Bob').toContain('-# 2 images · Oldest first · By Bob · Posted by Alice');
    expect(gridIds(bob), "Bob's images oldest first").toEqual(byUser[BOB]);

    await db.update(images).set({ scanFlags: 2 }).where(eq(images.id, byUser[BOB]![0]!));
    await refreshPostsShowing([byUser[BOB]![0]!]);
    expect(f.replies, 'the scan-flag refresh re-renders through the filter pick').toHaveLength(2);
    expect(textOf(f.replies[1]!), 'refresh keeps the Bob filter picked from the posted select').toContain('By Bob · Posted by Alice');

    for (const value of ['all', 'garbage']) {
      const v = only(await press(postIds.filter('oldest'), { userId: XIA, messageId: 'm-pf', values: [value] }), `posted pick "${value}"`);
      expect(textOf(v), `posted value "${value}": everyone, page 1 of 2, oldest`).toContain('-# Page 1 of 2 · Oldest first · Posted by Alice');
      expect(textOf(v), `posted value "${value}": no "By"`).not.toContain('· By');
    }
  });
});
