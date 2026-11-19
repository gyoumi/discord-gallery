import { describe, expect, it, vi } from 'vitest';
import { startDelete } from '../../src/core/deletes.js';
import { addImages, removeEntry } from '../../src/core/entries.js';
import { Denied } from '../../src/core/errors.js';
import { createGallery, removeGallery } from '../../src/core/galleries.js';
import {
  closePost, findPost, livePost, POST_GONE, postDetails, postsShowing, publishPost, recordPost, requirePostable,
} from '../../src/core/posts.js';
import { invite, leaveGallery, respondToInvite } from '../../src/core/sharing.js';
import { image, user, useTestDb } from './helpers.js';

const db = useTestDb();

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(Denied);
  return (error as Denied).message;
}

/** Owner Olive, member Max, outsider Xia; Max posts the gallery and one of his images. */
async function scene() {
  const olive = await user(db, 'Olive');
  const max = await user(db, 'Max');
  const xia = await user(db, 'Xia');
  const kyoto = await createGallery(db, olive.id, 'Kyoto');
  await invite(db, olive.id, kyoto.id, { id: max.id, displayName: 'Max', avatarHash: null });
  await respondToInvite(db, max.id, kyoto.id, true);
  const img = await image(db, max.id);
  await addImages(db, max.id, kyoto.id, [{ imageId: img, name: 'Temple' }]);
  await recordPost(db, { messageId: 'm-gallery', channelId: 'c', kind: 'gallery', galleryId: kyoto.id, postedBy: max.id });
  await recordPost(db, { messageId: 'm-image', channelId: 'c', kind: 'image', galleryId: kyoto.id, imageId: img, postedBy: max.id });
  return { olive, max, xia, kyoto, img };
}

describe('posts', () => {
  it('only members may post', async () => {
    const { max, xia, kyoto } = await scene();
    await expect(requirePostable(db, max.id, kyoto.id)).resolves.toBeDefined();
    await refusal(requirePostable(db, xia.id, kyoto.id));
  });

  it('stay browsable with the poster’s access and name', async () => {
    const { kyoto } = await scene();
    const live = await livePost(db, 'm-gallery');
    expect(live.posterName).toBe('Max');
    expect(live.access.gallery).toMatchObject({ id: kyoto.id, name: 'Kyoto' });
    expect((await livePost(db, 'm-image')).post.kind).toBe('image');
    expect(await refusal(livePost(db, 'not-a-post'))).toBe(POST_GONE);
  });

  it('end when the poster leaves, without anyone deleting messages', async () => {
    const { max, kyoto } = await scene();
    await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: false });
    expect(await refusal(livePost(db, 'm-gallery'))).toBe(POST_GONE);
    expect(await refusal(livePost(db, 'm-image'))).toBe(POST_GONE);
  });

  it('end when the gallery is removed, and image posts when their image is removed or deleted', async () => {
    const { olive, max, kyoto, img } = await scene();
    await removeEntry(db, olive.id, kyoto.id, img);
    expect(await refusal(livePost(db, 'm-image'))).toBe(POST_GONE);
    await expect(livePost(db, 'm-gallery')).resolves.toBeDefined();

    const other = await image(db, max.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: other, name: 'Gate' }]);
    await recordPost(db, { messageId: 'm-other', channelId: 'c', kind: 'image', galleryId: kyoto.id, imageId: other, postedBy: max.id });
    await startDelete(db, max.id, other);
    expect(await refusal(livePost(db, 'm-other'))).toBe(POST_GONE);

    await removeGallery(db, olive.id, kyoto.id);
    expect(await refusal(livePost(db, 'm-gallery'))).toBe(POST_GONE);
  });

  it('close for the poster (even once gone) or a member, deleting the message before the record', async () => {
    const { olive, max, xia, kyoto } = await scene();
    const order: string[] = [];
    const deleteMessage = vi.fn(async () => {
      order.push(String(!!(await findPost(db, 'm-image'))));
    });

    expect(await refusal(closePost(db, xia.id, 'm-image', deleteMessage))).toContain('Only the person who posted this');
    await closePost(db, olive.id, 'm-image', deleteMessage);
    expect(order).toEqual(['true']);
    expect(await findPost(db, 'm-image')).toBeNull();

    await removeGallery(db, olive.id, kyoto.id);
    expect(await refusal(closePost(db, olive.id, 'm-gallery', deleteMessage))).toContain('Only the person who posted this');
    await closePost(db, max.id, 'm-gallery', deleteMessage);
    expect(await findPost(db, 'm-gallery')).toBeNull();
  });

  it('publish records the sent message, or takes it down when recording fails', async () => {
    const { max, kyoto } = await scene();
    const unsend = vi.fn(async () => {});
    const sent = await publishPost(db, { kind: 'gallery', galleryId: kyoto.id, postedBy: max.id },
      async () => ({ id: 'm-new', channelId: 'c2' }), unsend);
    expect(sent.id).toBe('m-new');
    expect(await findPost(db, 'm-new')).toMatchObject({ channelId: 'c2', postedBy: max.id });
    expect(unsend).not.toHaveBeenCalled();

    await expect(publishPost(db, { kind: 'gallery', galleryId: kyoto.id, postedBy: 'no-such-user' },
      async () => ({ id: 'm-orphan', channelId: 'c2' }), unsend)).rejects.toThrow();
    expect(unsend).toHaveBeenCalledWith('m-orphan');
    expect(await findPost(db, 'm-orphan')).toBeNull();
  });

  it('details: full view for members, read-only for others, and only images in the posted gallery', async () => {
    const { olive, max, xia, kyoto, img } = await scene();
    expect(await postDetails(db, olive.id, 'm-gallery', img)).toMatchObject({ member: true, access: { gallery: { id: kyoto.id } } });

    const outsider = await postDetails(db, xia.id, 'm-gallery', img);
    expect(outsider).toMatchObject({ member: false, galleryName: 'Kyoto', posterName: 'Max' });
    expect(outsider).not.toHaveProperty('access');

    const elsewhere = await image(db, max.id);
    await createGallery(db, max.id, 'Private').then((g) => addImages(db, max.id, g.id, [{ imageId: elsewhere, name: 'Secret' }]));
    await refusal(postDetails(db, xia.id, 'm-gallery', elsewhere));
    await refusal(postDetails(db, xia.id, 'm-gallery', 'not-an-image'));

    await leaveGallery(db, max.id, kyoto.id, { removeOwnEntries: false });
    expect(await refusal(postDetails(db, xia.id, 'm-gallery', img))).toBe(POST_GONE);
  });

  it('found by the images they may show: image posts of them and posts of galleries holding them', async () => {
    const { max, kyoto, img } = await scene();
    const other = await image(db, max.id);
    await addImages(db, max.id, kyoto.id, [{ imageId: other, name: 'Gate' }]);
    const elsewhere = await image(db, max.id);
    const priv = await createGallery(db, max.id, 'Private');
    await addImages(db, max.id, priv.id, [{ imageId: elsewhere, name: 'Secret' }]);
    await recordPost(db, { messageId: 'm-private', channelId: 'c', kind: 'gallery', galleryId: priv.id, postedBy: max.id });

    expect((await postsShowing(db, [img])).sort()).toEqual(['m-gallery', 'm-image']);
    expect(await postsShowing(db, [other])).toEqual(['m-gallery']);
    expect((await postsShowing(db, [other, elsewhere])).sort()).toEqual(['m-gallery', 'm-private']);
    expect(await postsShowing(db, [])).toEqual([]);
  });

  it('stay closable when deleting the message fails', async () => {
    const { max } = await scene();
    await expect(closePost(db, max.id, 'm-gallery', () => Promise.reject(new Error('Discord down')))).rejects.toThrow('Discord down');
    expect(await findPost(db, 'm-gallery')).not.toBeNull();
  });
});
