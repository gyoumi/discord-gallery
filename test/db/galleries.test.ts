import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  addImages, canViewImage, ENTRY_NOT_FOUND, placeImages, removeEntry, renameEntry, setCaption,
} from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { startDelete } from '../../src/core/deletes.js';
import { countImages, createGallery, GALLERY_NOT_FOUND, getAccess, listGalleries, removeGallery } from '../../src/core/galleries.js';
import {
  countOwnEntries, galleriesWithRole, invite, leaveGallery, removablePeople, removeMember, respondToInvite,
} from '../../src/core/sharing.js';
import { ensureUser } from '../../src/core/users.js';
import { galleries, galleryImages, galleryInvites, images, users } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

const profile = (u: { id: string; name: string }) => ({ id: u.id, displayName: u.name, avatarHash: null });

async function denied(promise: Promise<unknown>, message?: string | RegExp) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Denied);
  if (message) expect((error as Denied).message).toMatch(message);
}

async function entryName(galleryId: string, imageId: string) {
  const [row] = await db
    .select({ name: galleryImages.name, caption: galleryImages.caption })
    .from(galleryImages)
    .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId)));
  return row;
}

/** Owner Olive, member Max (invited and accepted), outsider Xia, and the gallery "Kyoto". */
async function scene() {
  const olive = await user(db, 'Olive');
  const max = await user(db, 'Max');
  const xia = await user(db, 'Xia');
  const kyoto = await createGallery(db, olive.id, 'Kyoto');
  await invite(db, olive.id, kyoto.id, profile(max));
  await respondToInvite(db, max.id, kyoto.id, true);
  return { olive, max, xia, kyoto };
}

describe('users', () => {
  it('creates exactly one My uploads gallery and keeps the profile current', async () => {
    const first = await ensureUser(db, { id: 'u1', displayName: 'Old name', avatarHash: null });
    const second = await ensureUser(db, { id: 'u1', displayName: 'New name', avatarHash: 'abc' });
    expect(second.uploadsGalleryId).toBe(first.uploadsGalleryId);
    expect(await db.select().from(galleries).where(eq(galleries.ownerId, 'u1'))).toHaveLength(1);
    const [row] = await db.select().from(users).where(eq(users.id, 'u1'));
    expect(row).toMatchObject({ displayName: 'New name', avatarHash: 'abc' });
  });

  it('keeps My uploads private to its owner', async () => {
    const { olive, xia } = await scene();
    expect((await getAccess(db, olive.id, olive.uploadsGalleryId))?.role).toBe('owner');
    expect((await getAccess(db, xia.id, olive.uploadsGalleryId))?.role).toBeNull();
    await denied(invite(db, olive.id, olive.uploadsGalleryId, profile(xia)), "can't be shared");
    await denied(removeGallery(db, olive.id, olive.uploadsGalleryId), "can't be removed");
    await denied(leaveGallery(db, olive.id, olive.uploadsGalleryId, { removeOwnEntries: false }), "can't leave");
  });
});

describe('galleries', () => {
  it('makes the creator the owner and rejects empty names', async () => {
    const olive = await user(db, 'Olive');
    const g = await createGallery(db, olive.id, '  Trip   to Kyoto ');
    expect(g.name).toBe('Trip to Kyoto');
    expect((await getAccess(db, olive.id, g.id))?.role).toBe('owner');
    await denied(createGallery(db, olive.id, '   '), "can't be empty");
  });

  it('lists My uploads, owned and shared galleries with counts, plus pending invites', async () => {
    const { olive, max, xia, kyoto } = await scene();
    const tokyo = await createGallery(db, max.id, 'Tokyo');
    await invite(db, max.id, tokyo.id, profile(xia));
    await placeImages(db, kyoto.id, olive.id, [{ imageId: await image(db, olive.id), name: 'a' }]);

    const forMax = await listGalleries(db, max.id);
    expect(forMax.uploads?.id).toBe(max.uploadsGalleryId);
    expect(forMax.owned.map((g) => g.name)).toEqual(['Tokyo']);
    expect(forMax.shared).toEqual([expect.objectContaining({ name: 'Kyoto', imageCount: 1, memberCount: 2 })]);

    const forXia = await listGalleries(db, xia.id);
    expect(forXia.owned).toEqual([]);
    expect(forXia.shared).toEqual([]);
    expect(forXia.invites).toEqual([expect.objectContaining({ galleryName: 'Tokyo', inviterName: 'Max' })]);
  });

  it('does not count images waiting to be deleted', async () => {
    const { olive, max, kyoto } = await scene();
    const kept = await image(db, olive.id);
    const gone = await image(db, olive.id);
    await placeImages(db, kyoto.id, olive.id, [{ imageId: kept, name: 'a' }, { imageId: gone, name: 'b' }]);
    await startDelete(db, olive.id, gone);

    expect(await countImages(db, kyoto.id)).toBe(1);
    expect((await listGalleries(db, max.id)).shared).toEqual([expect.objectContaining({ name: 'Kyoto', imageCount: 1 })]);
  });

  it('hides galleries from outsiders as if they did not exist', async () => {
    const { xia, kyoto } = await scene();
    const img = await image(db, xia.id);
    await denied(addImages(db, xia.id, kyoto.id, [{ imageId: img, name: 'x' }]), GALLERY_NOT_FOUND);
    await denied(removeGallery(db, xia.id, kyoto.id), GALLERY_NOT_FOUND);
    await denied(invite(db, xia.id, kyoto.id, profile({ id: 'z', name: 'Z' })), GALLERY_NOT_FOUND);
  });

  it('only the owner removes a gallery; files stay in My uploads', async () => {
    const { olive, max, kyoto } = await scene();
    const img = await image(db, max.id);
    await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: img, name: 'mine' }]);
    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'shared' }]);

    await denied(removeGallery(db, max.id, kyoto.id), 'Only the gallery owner');
    expect(await removeGallery(db, olive.id, kyoto.id)).toEqual({ name: 'Kyoto' });
    expect(await getAccess(db, olive.id, kyoto.id)).toBeNull();
    expect(await entryName(max.uploadsGalleryId, img)).toMatchObject({ name: 'mine' });
    expect(await db.select().from(images).where(eq(images.id, img))).toHaveLength(1);
  });
});

describe('invites', () => {
  it('grant no access until accepted', async () => {
    const { olive, xia, kyoto } = await scene();
    expect(await invite(db, olive.id, kyoto.id, profile(xia))).toEqual({ status: 'invited', galleryName: 'Kyoto' });
    expect((await getAccess(db, xia.id, kyoto.id))?.role).toBeNull();
    await respondToInvite(db, xia.id, kyoto.id, true);
    expect((await getAccess(db, xia.id, kyoto.id))?.role).toBe('member');
  });

  it('any member can invite; repeats are reported, members and self are refused', async () => {
    const { olive, max, xia, kyoto } = await scene();
    expect((await invite(db, max.id, kyoto.id, profile(xia))).status).toBe('invited');
    expect((await invite(db, olive.id, kyoto.id, profile(xia))).status).toBe('already_invited');
    await denied(invite(db, olive.id, kyoto.id, profile(max)), 'already in this gallery');
    await denied(invite(db, olive.id, kyoto.id, profile(olive)), 'already in this gallery');
  });

  it('records invitees who have never used the bot', async () => {
    const { olive, kyoto } = await scene();
    await invite(db, olive.id, kyoto.id, { id: 'newcomer', displayName: 'Newcomer', avatarHash: null });
    expect((await listGalleries(db, 'newcomer')).invites).toHaveLength(1);
  });

  it('can be declined, and stop working once answered or the gallery is gone', async () => {
    const { olive, xia, kyoto } = await scene();
    await invite(db, olive.id, kyoto.id, profile(xia));
    await respondToInvite(db, xia.id, kyoto.id, false);
    expect((await getAccess(db, xia.id, kyoto.id))?.role).toBeNull();
    await denied(respondToInvite(db, xia.id, kyoto.id, true), 'no longer available');

    await invite(db, olive.id, kyoto.id, profile(xia));
    await removeGallery(db, olive.id, kyoto.id);
    await denied(respondToInvite(db, xia.id, kyoto.id, true), 'no longer available');
  });
});

describe('entries', () => {
  it('members add only their own images, with clashes renamed', async () => {
    const { olive, max, kyoto } = await scene();
    const mine = await image(db, max.id);
    const other = await image(db, max.id);
    const olives = await image(db, olive.id);

    const placed = await addImages(db, max.id, kyoto.id, [
      { imageId: mine, name: 'Temple' },
      { imageId: other, name: 'temple' },
    ]);
    expect(placed.map((p) => p.name)).toEqual(['Temple', 'temple-2']);
    await denied(addImages(db, max.id, kyoto.id, [{ imageId: olives, name: 'x' }]), 'images you uploaded');
  });

  it('skips images already in the gallery and refuses deleted ones', async () => {
    const { max, kyoto } = await scene();
    const img = await image(db, max.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'a' }]);
    expect(await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'b' }])).toEqual([
      { imageId: img, name: 'a', added: false },
    ]);

    const gone = await image(db, max.id);
    await db.update(images).set({ status: 'deleting' }).where(eq(images.id, gone));
    await denied(addImages(db, max.id, kyoto.id, [{ imageId: gone, name: 'c' }]), 'no longer exists');
  });

  it('only the uploader renames or captions, and only in that gallery', async () => {
    const { olive, max, kyoto } = await scene();
    const img = await image(db, max.id);
    await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: img, name: 'Global' }]);
    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'Local' }]);

    expect(await renameEntry(db, max.id, kyoto.id, img, 'Renamed')).toEqual({ name: 'Renamed' });
    expect(await entryName(max.uploadsGalleryId, img)).toMatchObject({ name: 'Global' });
    await setCaption(db, max.id, kyoto.id, img, 'Evening light');
    expect(await entryName(kyoto.id, img)).toMatchObject({ name: 'Renamed', caption: 'Evening light' });
    await setCaption(db, max.id, kyoto.id, img, '  ');
    expect((await entryName(kyoto.id, img))?.caption).toBeNull();

    await denied(renameEntry(db, olive.id, kyoto.id, img, 'Nope'), 'Only the person who uploaded');
    await denied(setCaption(db, olive.id, kyoto.id, img, 'Nope'), 'Only the person who uploaded');
  });

  it('renames around clashes but allows changing only the case', async () => {
    const { max, kyoto } = await scene();
    const a = await image(db, max.id);
    const b = await image(db, max.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: a, name: 'Temple' }, { imageId: b, name: 'Gate' }]);
    expect(await renameEntry(db, max.id, kyoto.id, b, 'TEMPLE')).toEqual({ name: 'TEMPLE-2' });
    expect(await renameEntry(db, max.id, kyoto.id, a, 'temple')).toEqual({ name: 'temple' });
  });

  it('any member removes any entry; the file stays in the uploader’s My uploads', async () => {
    const { olive, max, kyoto } = await scene();
    const img = await image(db, max.id);
    await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: img, name: 'mine' }]);
    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'shared' }]);

    await removeEntry(db, olive.id, kyoto.id, img);
    expect(await entryName(kyoto.id, img)).toBeUndefined();
    expect(await entryName(max.uploadsGalleryId, img)).toBeDefined();
    await denied(removeEntry(db, olive.id, kyoto.id, img), ENTRY_NOT_FOUND);
    await denied(removeEntry(db, max.id, max.uploadsGalleryId, img), 'Delete everywhere');
  });
});

describe('leaving and removing members', () => {
  it('leaving keeps entries frozen until the uploader is back', async () => {
    const { olive, max, kyoto } = await scene();
    const img = await image(db, max.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'Temple' }]);

    expect(await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: false })).toEqual({
      galleryName: 'Kyoto',
      removedEntries: 0,
    });
    expect(await entryName(kyoto.id, img)).toBeDefined();
    await denied(renameEntry(db, max.id, kyoto.id, img, 'x'), GALLERY_NOT_FOUND);
    await denied(renameEntry(db, olive.id, kyoto.id, img, 'x'), 'Only the person who uploaded');

    await invite(db, olive.id, kyoto.id, profile(max));
    await respondToInvite(db, max.id, kyoto.id, true);
    expect(await renameEntry(db, max.id, kyoto.id, img, 'Back')).toEqual({ name: 'Back' });
  });

  it('leaving can take only your own entries with you', async () => {
    const { olive, max, kyoto } = await scene();
    const maxs = await image(db, max.id);
    const olives = await image(db, olive.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: maxs, name: 'm' }]);
    await addImages(db, olive.id, kyoto.id, [{ imageId: olives, name: 'o' }]);

    expect(await countOwnEntries(db, max.id, kyoto.id)).toBe(1);
    expect((await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: true })).removedEntries).toBe(1);
    expect(await entryName(kyoto.id, maxs)).toBeUndefined();
    expect(await entryName(kyoto.id, olives)).toBeDefined();
  });

  it('owners cannot leave', async () => {
    const { olive, kyoto } = await scene();
    await denied(leaveGallery(db, olive.id, kyoto.id, { removeOwnEntries: false }), "Owners can't leave");
  });

  it('only the owner removes members, never themselves; entries stay', async () => {
    const { olive, max, xia, kyoto } = await scene();
    const img = await image(db, max.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'Temple' }]);

    await denied(removeMember(db, max.id, kyoto.id, olive.id), 'Only the gallery owner');
    await denied(removeMember(db, olive.id, kyoto.id, olive.id), "can't remove yourself");
    await denied(removeMember(db, olive.id, kyoto.id, xia.id), "isn't in this gallery");

    expect(await removeMember(db, olive.id, kyoto.id, max.id)).toEqual({ galleryName: 'Kyoto', was: 'member', name: 'Max', frozen: 1 });
    expect((await getAccess(db, max.id, kyoto.id))?.role).toBeNull();
    expect(await entryName(kyoto.id, img)).toBeDefined();
  });

  it('removing a pending invitee cancels the invite', async () => {
    const { olive, xia, kyoto } = await scene();
    await invite(db, olive.id, kyoto.id, profile(xia));
    expect((await removeMember(db, olive.id, kyoto.id, xia.id)).was).toBe('invite');
    await denied(respondToInvite(db, xia.id, kyoto.id, true), 'no longer available');
  });

  it('removing a member also clears a leftover invite, so it cannot restore access', async () => {
    const { olive, max, kyoto } = await scene();
    await db.insert(galleryInvites).values({ galleryId: kyoto.id, userId: max.id, invitedBy: olive.id });
    expect((await removeMember(db, olive.id, kyoto.id, max.id)).was).toBe('member');
    await denied(respondToInvite(db, max.id, kyoto.id, true), 'no longer available');
    expect((await getAccess(db, max.id, kyoto.id))?.role).toBeNull();
  });
});

describe('sharing autocomplete', () => {
  it('lists galleries by role: ones you own for /remove, ones you can leave for /leave', async () => {
    const { olive, max } = await scene();
    await createGallery(db, max.id, 'osaka');
    const names = async (userId: string, role: 'owner' | 'member', query?: string) =>
      (await galleriesWithRole(db, userId, role, query)).map((g) => g.name);
    expect(await names(olive.id, 'owner')).toEqual(['Kyoto']);
    expect(await names(max.id, 'owner')).toEqual(['osaka']);
    expect(await names(max.id, 'member')).toEqual(['Kyoto']);
    expect(await names(olive.id, 'member')).toEqual([]);
    expect(await names(max.id, 'owner', 'KYO')).toEqual([]);
    expect(await names(max.id, 'member', 'yot')).toEqual(['Kyoto']);
  });

  it('offers the owner everyone they can remove: members, then pending invitees, never themselves', async () => {
    const { olive, max, xia, kyoto } = await scene();
    await invite(db, olive.id, kyoto.id, profile(xia));
    expect(await removablePeople(db, olive.id, kyoto.id)).toEqual([
      { userId: max.id, name: 'Max', pending: false },
      { userId: xia.id, name: 'Xia', pending: true },
    ]);
    expect((await removablePeople(db, olive.id, kyoto.id, 'xi')).map((p) => p.name)).toEqual(['Xia']);
    expect(await removablePeople(db, max.id, kyoto.id)).toEqual([]);
    expect(await removablePeople(db, xia.id, kyoto.id)).toEqual([]);
  });

  it('can list every match, past the 25 autocomplete shows, so a typed name is checked against all of them', async () => {
    const { olive, kyoto } = await scene();
    for (let i = 0; i < 26; i++) {
      const extra = await user(db, `Max ${String(i).padStart(2, '0')}`);
      await invite(db, olive.id, kyoto.id, profile(extra));
      await respondToInvite(db, extra.id, kyoto.id, true);
    }
    const twin = await user(db, 'Twin');
    await db.update(users).set({ displayName: 'Max' }).where(eq(users.id, twin.id));
    await invite(db, olive.id, kyoto.id, { id: twin.id, displayName: 'Max', avatarHash: null });

    expect(await removablePeople(db, olive.id, kyoto.id, 'Max')).toHaveLength(25);
    const all = await removablePeople(db, olive.id, kyoto.id, 'Max', Infinity);
    expect(all).toHaveLength(28);
    expect(all.filter((p) => p.name === 'Max').map((p) => p.pending)).toEqual([false, true]);
    for (let i = 0; i < 26; i++) await createGallery(db, olive.id, `Kyoto ${i}`);
    expect(await galleriesWithRole(db, olive.id, 'owner', 'Kyoto', Infinity)).toHaveLength(27);
  });
});

describe('viewing images', () => {
  it('allows the uploader and members of a gallery containing it, nobody else', async () => {
    const { olive, max, xia, kyoto } = await scene();
    const img = await image(db, max.id);
    await placeImages(db, max.uploadsGalleryId, max.id, [{ imageId: img, name: 'mine' }]);

    expect(await canViewImage(db, max.id, img)).toBe(true);
    expect(await canViewImage(db, olive.id, img)).toBe(false);

    await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'shared' }]);
    expect(await canViewImage(db, olive.id, img)).toBe(true);
    expect(await canViewImage(db, xia.id, img)).toBe(false);

    await invite(db, olive.id, kyoto.id, profile(xia));
    expect(await canViewImage(db, xia.id, img)).toBe(false);

    await removeEntry(db, olive.id, kyoto.id, img);
    expect(await canViewImage(db, olive.id, img)).toBe(false);
    expect(await canViewImage(db, max.id, img)).toBe(true);
  });
});