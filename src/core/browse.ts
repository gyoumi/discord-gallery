import { and, asc, desc, eq, ilike, sql } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { galleries, galleryImages, galleryMembers, images, users } from '../db/schema.js';
import { deny } from './errors.js';
import { ENTRY_NOT_FOUND } from './entries.js';

export const PAGE_SIZE = 9;
export const SORTS = ['newest', 'oldest', 'name'] as const;
export type Sort = (typeof SORTS)[number];

export const isSort = (s: string | undefined): s is Sort => SORTS.includes(s as Sort);

/** Everything a grid cell, a details option and the details view need about one gallery entry. */
export type Entry = {
  imageId: string;
  name: string;
  caption: string | null;
  addedAt: Date;
  uploadedAt: Date;
  storageChannelId: string;
  attachmentId: string;
  filename: string;
  originalFilename: string;
  mime: string;
  size: number;
  scanFlags: number;
  takenAt: string | null;
  uploaderId: string;
  uploaderName: string;
  uploaderAvatarHash: string | null;
  uploaderEmojiId: string | null;
};

const entryColumns = {
  imageId: galleryImages.imageId,
  name: galleryImages.name,
  caption: galleryImages.caption,
  addedAt: galleryImages.addedAt,
  uploadedAt: images.createdAt,
  storageChannelId: images.storageChannelId,
  attachmentId: images.attachmentId,
  filename: images.filename,
  originalFilename: images.originalFilename,
  mime: images.mime,
  size: images.size,
  scanFlags: images.scanFlags,
  takenAt: sql<string | null>`to_char(${images.takenAt}, 'YYYY-MM-DD HH24:MI')`,
  uploaderId: images.uploaderId,
  uploaderName: users.displayName,
  uploaderAvatarHash: users.avatarHash,
  uploaderEmojiId: users.avatarEmojiId,
};

const order = {
  newest: [desc(galleryImages.addedAt), desc(galleryImages.imageId)],
  oldest: [asc(galleryImages.addedAt), asc(galleryImages.imageId)],
  name: [asc(sql`lower(${galleryImages.name})`), asc(galleryImages.imageId)],
} satisfies Record<Sort, unknown[]>;

export type Page = { entries: Entry[]; page: number; pages: number; total: number };

export type PageOptions = {
  /** Leaves out images that gallery already holds. */
  notInGalleryId?: string;
  /** Only entries whose image this user uploaded. */
  uploaderId?: string;
};

/**
 * One page of a gallery. Callers check access first. Out-of-range pages are clamped, so stale buttons still work.
 * The count and the page come from one snapshot, so a removal in between can't leave an empty page.
 */
export async function galleryPage(
  ex: Executor,
  galleryId: string,
  page: number,
  sort: Sort,
  { notInGalleryId, uploaderId }: PageOptions = {},
): Promise<Page> {
  const elsewhere = sql`exists (select 1 from ${galleryImages} other where other.gallery_id = ${notInGalleryId} and other.image_id = ${galleryImages.imageId})`;
  const live = and(
    eq(galleryImages.galleryId, galleryId),
    eq(images.status, 'ok'),
    notInGalleryId ? sql`not ${elsewhere}` : undefined,
    uploaderId ? eq(images.uploaderId, uploaderId) : undefined,
  );
  return ex.transaction(
    async (tx) => {
      const [count] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(galleryImages)
        .innerJoin(images, eq(images.id, galleryImages.imageId))
        .where(live);
      const total = count!.n;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const current = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
      const entries = await tx
        .select(entryColumns)
        .from(galleryImages)
        .innerJoin(images, eq(images.id, galleryImages.imageId))
        .innerJoin(users, eq(users.id, images.uploaderId))
        .where(live)
        .orderBy(...order[sort])
        .limit(PAGE_SIZE)
        .offset((current - 1) * PAGE_SIZE);
      return { entries, page: current, pages, total };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export type Uploader = { userId: string; name: string; emojiId: string | null; count: number };

/**
 * Everyone with a live entry in the gallery, former members included, with how many: most entries first, then by name.
 * Callers check access first.
 */
export async function galleryUploaders(ex: Executor, galleryId: string): Promise<Uploader[]> {
  const count = sql<number>`count(*)::int`;
  return ex
    .select({ userId: images.uploaderId, name: users.displayName, emojiId: users.avatarEmojiId, count })
    .from(galleryImages)
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .innerJoin(users, eq(users.id, images.uploaderId))
    .where(and(eq(galleryImages.galleryId, galleryId), eq(images.status, 'ok')))
    .groupBy(images.uploaderId, users.displayName, users.avatarEmojiId)
    .orderBy(desc(count), asc(sql`lower(${users.displayName})`), asc(users.displayName), asc(images.uploaderId));
}

/** Galleries the user can open: ones they're a member of, and their own My uploads. */
const accessibleTo = (userId: string) =>
  sql`((${galleries.kind} = 'uploads' and ${galleries.ownerId} = ${userId}) or exists (
    select 1 from ${galleryMembers} where ${galleryMembers.galleryId} = ${galleries.id} and ${galleryMembers.userId} = ${userId}))`;

export type EntryMatch = {
  galleryId: string;
  galleryName: string;
  galleryKind: 'shared' | 'uploads';
  imageId: string;
  name: string;
  uploaderName: string;
};

/** `/image` autocomplete: entries in galleries the user can open, names starting with `query` first, then newest. */
export async function searchEntries(ex: Executor, userId: string, query: string, limit = 25): Promise<EntryMatch[]> {
  const pattern = query.replace(/[\\%_]/g, (c) => `\\${c}`);
  return ex
    .select({
      galleryId: galleries.id,
      galleryName: galleries.name,
      galleryKind: galleries.kind,
      imageId: galleryImages.imageId,
      name: galleryImages.name,
      uploaderName: users.displayName,
    })
    .from(galleryImages)
    .innerJoin(galleries, eq(galleries.id, galleryImages.galleryId))
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .innerJoin(users, eq(users.id, images.uploaderId))
    .where(and(accessibleTo(userId), eq(images.status, 'ok'), query ? ilike(galleryImages.name, `%${pattern}%`) : undefined))
    .orderBy(desc(sql`${galleryImages.name} ilike ${`${pattern}%`}`), desc(galleryImages.addedAt), asc(galleryImages.imageId))
    .limit(limit);
}

/** Names of the galleries holding the image that the user can open, My uploads first. */
export async function imageGalleries(ex: Executor, userId: string, imageId: string): Promise<string[]> {
  const rows = await ex
    .select({ name: galleries.name, kind: galleries.kind })
    .from(galleryImages)
    .innerJoin(galleries, eq(galleries.id, galleryImages.galleryId))
    .where(and(eq(galleryImages.imageId, imageId), accessibleTo(userId)))
    .orderBy(desc(sql`${galleries.kind} = 'uploads'`), asc(sql`lower(${galleries.name})`));
  return rows.map((r) => (r.kind === 'uploads' ? 'My uploads' : r.name));
}

/** How many galleries hold the image, including ones the viewer can't open. */
export async function countEntries(ex: Executor, imageId: string): Promise<number> {
  const [row] = await ex
    .select({ n: sql<number>`count(*)::int` })
    .from(galleryImages)
    .where(eq(galleryImages.imageId, imageId));
  return row!.n;
}

/** One entry of a gallery. Callers check access first. */
export async function galleryEntry(ex: Executor, galleryId: string, imageId: string): Promise<Entry> {
  const [entry] = await ex
    .select(entryColumns)
    .from(galleryImages)
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .innerJoin(users, eq(users.id, images.uploaderId))
    .where(and(eq(galleryImages.galleryId, galleryId), eq(galleryImages.imageId, imageId), eq(images.status, 'ok')));
  if (!entry) deny(ENTRY_NOT_FOUND);
  return entry;
}
