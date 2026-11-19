import { and, eq, inArray, or } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { galleryImages, publicPosts, users } from '../db/schema.js';
import { galleryEntry, type Entry } from './browse.js';
import { Denied, deny } from './errors.js';
import { getAccess, requireAccess } from './galleries.js';
import { can, type GalleryAccess } from './permissions.js';

export const POST_GONE = 'This post is no longer available.';

export type Post = typeof publicPosts.$inferSelect;

/** Checks the poster may post before anything is sent to the channel. */
export const requirePostable = (ex: Executor, userId: string, galleryId: string) =>
  requireAccess(ex, userId, galleryId, can.post, "You can't post this gallery.");

type NewPost = { messageId: string; channelId: string; kind: Post['kind']; galleryId: string; imageId?: string; postedBy: string };

export async function recordPost(ex: Executor, post: NewPost) {
  await ex.insert(publicPosts).values(post).onConflictDoNothing();
}

/**
 * Sends a post and records it. An unrecorded post could never be browsed or closed, so if recording fails the message
 * is taken down again before the error is rethrown.
 */
export async function publishPost<M extends { id: string; channelId: string }>(
  ex: Executor,
  post: Omit<NewPost, 'messageId' | 'channelId'>,
  send: () => Promise<M>,
  unsend: (messageId: string) => Promise<void>,
): Promise<M> {
  const message = await send();
  try {
    await recordPost(ex, { ...post, messageId: message.id, channelId: message.channelId });
  } catch (error) {
    await unsend(message.id).catch(() => {});
    throw error;
  }
  return message;
}

export async function findPost(ex: Executor, messageId: string): Promise<Post | null> {
  const [post] = await ex.select().from(publicPosts).where(eq(publicPosts.messageId, messageId));
  return post ?? null;
}

/** Message IDs of posts that may show any of these images: image posts of them, and posts of galleries holding them. */
export async function postsShowing(ex: Executor, imageIds: string[]): Promise<string[]> {
  if (!imageIds.length) return [];
  const holding = ex.select({ id: galleryImages.galleryId }).from(galleryImages).where(inArray(galleryImages.imageId, imageIds));
  const rows = await ex
    .select({ messageId: publicPosts.messageId })
    .from(publicPosts)
    .where(
      or(
        and(eq(publicPosts.kind, 'image'), inArray(publicPosts.imageId, imageIds)),
        and(eq(publicPosts.kind, 'gallery'), inArray(publicPosts.galleryId, holding)),
      ),
    );
  return rows.map((r) => r.messageId);
}

export type LivePost = { post: Post; access: GalleryAccess; posterName: string };

/**
 * A post that can still be browsed: the gallery (and for image posts, the entry) still exists, and the poster still has
 * access to it. Anything else is reported as gone, so removing a gallery, an image or the poster ends their posts.
 */
export async function livePost(ex: Executor, messageId: string): Promise<LivePost> {
  const post = await findPost(ex, messageId);
  if (!post) deny(POST_GONE);
  const access = await getAccess(ex, post.postedBy, post.galleryId);
  if (!access || !can.post(access)) deny(POST_GONE);
  if (post.kind === 'image') {
    await galleryEntry(ex, post.galleryId, post.imageId ?? '').catch((error: unknown) => {
      throw error instanceof Denied ? new Denied(POST_GONE) : error;
    });
  }
  const [poster] = await ex.select({ name: users.displayName }).from(users).where(eq(users.id, post.postedBy));
  return { post, access, posterName: poster?.name ?? 'Someone' };
}

export type PostDetails =
  | { member: true; access: GalleryAccess }
  | { member: false; entry: Entry; galleryName: string | null; posterName: string };

/**
 * "Image details…" on a posted gallery: gallery members get their own full view, everyone else a read-only entry.
 * Either way the image must be in the posted gallery.
 */
export async function postDetails(ex: Executor, viewerId: string, messageId: string, imageId: string): Promise<PostDetails> {
  const { post, access, posterName } = await livePost(ex, messageId);
  const own = await getAccess(ex, viewerId, post.galleryId);
  if (own && can.view(own)) return { member: true, access: own };
  const entry = await galleryEntry(ex, post.galleryId, imageId);
  const galleryName = access.gallery.kind === 'uploads' ? null : access.gallery.name;
  return { member: false, entry, galleryName, posterName };
}

/**
 * The poster, or anyone currently in the gallery, may close a post, even one that's no longer available.
 * `deleteMessage` runs before the record goes, so a failed delete leaves the post closable.
 */
export async function closePost(ex: Executor, userId: string, messageId: string, deleteMessage: () => Promise<void>) {
  const post = await findPost(ex, messageId);
  if (!post) deny(POST_GONE);
  if (post.postedBy !== userId) {
    const access = await getAccess(ex, userId, post.galleryId);
    if (!access || !can.view(access)) deny('Only the person who posted this, or someone in the gallery, can close it.');
  }
  await deleteMessage();
  await ex.delete(publicPosts).where(eq(publicPosts.messageId, messageId));
}
