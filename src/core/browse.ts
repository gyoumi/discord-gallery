import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { galleryImages, images, users } from '../db/schema.js';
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

/**
 * One page of a gallery. Callers check access first. Out-of-range pages are clamped, so stale buttons still work.
 * The count and the page come from one snapshot, so a removal in between can't leave an empty page.
 */
export async function galleryPage(ex: Executor, galleryId: string, page: number, sort: Sort): Promise<Page> {
  const live = and(eq(galleryImages.galleryId, galleryId), eq(images.status, 'ok'));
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
