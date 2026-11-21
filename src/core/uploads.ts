import { and, asc, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { monotonicFactory } from 'ulid';
import { upTo, type Executor } from '../db/connect.js';
import { galleries, galleryImages, galleryMembers, images } from '../db/schema.js';
import { Denied, deny } from './errors.js';
import { getAccess, lockGallery, requireAccess } from './galleries.js';
import { placeImages, renameEntry, type Placed } from './entries.js';
import { defaultName } from './names.js';
import { can, type GalleryAccess } from './permissions.js';

export const UPLOAD_NOT_FOUND = "Those images aren't available any more.";

/** Image IDs sort in creation order even within one millisecond, so a batch keeps its upload order. */
export const newImageId = monotonicFactory();

/**
 * Shared galleries the user can upload to, most recently used first. `query` filters by name for autocomplete;
 * `withoutImageId` leaves out galleries that already hold that image. `limit` may be `Infinity`.
 */
export async function uploadTargets(ex: Executor, userId: string, query = '', limit = 25, withoutImageId?: string) {
  const lastUsed = sql`greatest(${galleries.createdAt}, (select max(${galleryImages.addedAt}) from ${galleryImages} where ${galleryImages.galleryId} = ${galleries.id}))`;
  const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`);
  const holdsImage = sql`exists (select 1 from ${galleryImages} where ${galleryImages.galleryId} = ${galleries.id} and ${galleryImages.imageId} = ${withoutImageId})`;
  const found = ex
    .select({ id: galleries.id, name: galleries.name, createdAt: galleries.createdAt })
    .from(galleries)
    .innerJoin(galleryMembers, and(eq(galleryMembers.galleryId, galleries.id), eq(galleryMembers.userId, userId)))
    .where(
      and(
        eq(galleries.kind, 'shared'),
        query ? ilike(galleries.name, `%${escaped}%`) : undefined,
        withoutImageId ? sql`not ${holdsImage}` : undefined,
      ),
    )
    .orderBy(desc(lastUsed), asc(galleries.id))
    .$dynamic();
  return upTo(found, limit);
}

/** Checked before any file is posted, so a refused upload leaves nothing behind in storage. */
export async function requireUploadTargets(ex: Executor, userId: string, galleryIds: string[]): Promise<GalleryAccess[]> {
  const accesses: GalleryAccess[] = [];
  for (const id of new Set(galleryIds)) {
    const access = await requireAccess(ex, userId, id, can.upload, "You can't upload to that gallery.");
    if (access.gallery.kind === 'shared') accesses.push(access);
  }
  return accesses;
}

export type PostedImage = {
  id: string;
  attachmentId: string;
  filename: string;
  originalFilename: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  sha256: string;
  scanFlags: number;
  takenAt: string | null;
  takenAtOffset: string | null;
  gpsLat: number | null;
  gpsLon: number | null;
  /** Instead of one made from the filename, such as "Name (part 1 of 3)" for a split video. */
  name?: string;
};

export type UploadRecord = {
  uploaderId: string;
  storageChannelId: string;
  storageGuildId: string | null;
  messageId: string;
  images: PostedImage[];
  galleryIds: string[];
  caption: string | null;
};

export type RecordedUpload = {
  /** My uploads entries, in upload order; their names are the global names. */
  uploads: Placed[];
  galleries: { id: string; name: string; placed: Placed[] }[];
  /** Galleries the uploader lost access to while the files were posting. */
  skipped: string[];
};

/** `YYYY:MM:DD HH:MM:SS` camera-local time, stored without a time zone. */
const exifToTimestamp = (exif: string | null) => {
  const m = exif?.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!)) : null;
};

/** Records images already posted to storage and files them in My uploads and the chosen galleries. */
export async function recordUpload(ex: Executor, upload: UploadRecord): Promise<RecordedUpload> {
  return ex.transaction(async (tx) => {
    const [uploads] = await tx
      .select({ id: galleries.id })
      .from(galleries)
      .where(and(eq(galleries.ownerId, upload.uploaderId), eq(galleries.kind, 'uploads')));
    if (!uploads) throw new Error(`recordUpload: ${upload.uploaderId} has no My uploads gallery`);

    await tx.insert(images).values(
      upload.images.map(({ takenAt, name: _name, ...img }) => ({
        ...img,
        takenAt: exifToTimestamp(takenAt),
        uploaderId: upload.uploaderId,
        storageChannelId: upload.storageChannelId,
        storageGuildId: upload.storageGuildId,
        messageId: upload.messageId,
      })),
    );
    const items = upload.images.map((img) => ({ imageId: img.id, name: img.name ?? defaultName(img.originalFilename, img.takenAt) }));
    const result: RecordedUpload = {
      uploads: await placeImages(tx, uploads.id, upload.uploaderId, items, upload.caption),
      galleries: [],
      skipped: [],
    };
    const targets = [...new Set(upload.galleryIds)];
    // Lock every target up front, in ID order, so concurrent uploads can't deadlock on each other's galleries,
    // then check access under the lock so a concurrent leave or removal can't slip in between.
    for (const id of [...targets].sort()) await lockGallery(tx, id);
    for (const id of targets) {
      const access = await getAccess(tx, upload.uploaderId, id);
      if (!access || access.gallery.kind !== 'shared' || !can.upload(access)) {
        if (access) result.skipped.push(access.gallery.name);
        continue;
      }
      const placed = await placeImages(tx, id, upload.uploaderId, items, upload.caption);
      result.galleries.push({ id, name: access.gallery.name, placed });
    }
    return result;
  });
}

export type BatchImage = { id: string; originalFilename: string; name: string; mime: string };

/** The images of one upload, in upload order, with their global names. Only the uploader can load it. */
export async function uploadBatch(ex: Executor, userId: string, messageId: string): Promise<BatchImage[]> {
  const rows = await ex
    .select({ id: images.id, originalFilename: images.originalFilename, name: galleryImages.name, mime: images.mime })
    .from(images)
    .innerJoin(galleryImages, eq(galleryImages.imageId, images.id))
    .innerJoin(galleries, and(eq(galleries.id, galleryImages.galleryId), eq(galleries.kind, 'uploads')))
    .where(and(eq(images.messageId, messageId), eq(images.uploaderId, userId), eq(images.status, 'ok')))
    .orderBy(asc(images.id));
  if (!rows.length) deny(UPLOAD_NOT_FOUND);
  return rows;
}

export type NamedImage = {
  imageId: string;
  /** The new global name. */
  name: string;
  /** Galleries where the name clashed and got a suffix, with the name used there. */
  differs: { gallery: string; name: string }[];
};

/**
 * The naming step after `/upload`: writes each name to every entry this upload created (not ones added later with `/add`).
 * Galleries the uploader has since left keep the old name, since their entries are frozen.
 * One transaction, so a second submission for the same images can't interleave and split names across galleries.
 */
export async function nameUpload(
  ex: Executor,
  userId: string,
  messageId: string,
  names: { imageId: string; name: string }[],
): Promise<NamedImage[]> {
  return ex.transaction((tx) => nameUploadIn(tx, userId, messageId, names));
}

/**
 * The entries `recordUpload` made for these images. They share the image's `created_at` (Postgres `now()` is fixed
 * per transaction), so entries added later with `/add`, which have their own per-gallery names, are left out.
 */
const uploadEntries = (ex: Executor, userId: string, imageIds: string[]) =>
  ex
    .select({ imageId: galleryImages.imageId, galleryId: galleries.id, gallery: galleries.name, kind: galleries.kind })
    .from(galleryImages)
    .innerJoin(galleries, eq(galleries.id, galleryImages.galleryId))
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .where(
      and(
        inArray(galleryImages.imageId, imageIds),
        eq(galleryImages.addedBy, userId),
        eq(galleryImages.addedAt, images.createdAt),
      ),
    )
    .orderBy(desc(sql`${galleries.kind} = 'uploads'`), asc(galleries.id));

async function nameUploadIn(
  ex: Executor,
  userId: string,
  messageId: string,
  names: { imageId: string; name: string }[],
): Promise<NamedImage[]> {
  const batch = new Set((await uploadBatch(ex, userId, messageId)).map((b) => b.id));
  if (names.some((n) => !batch.has(n.imageId))) deny(UPLOAD_NOT_FOUND);
  const imageIds = names.map((n) => n.imageId);
  // Same lock order as `recordUpload`: My uploads first, then shared galleries by ID.
  for (const galleryId of new Set((await uploadEntries(ex, userId, imageIds)).map((e) => e.galleryId))) {
    await lockGallery(ex, galleryId);
  }
  // Read again under the locks, so an entry removed and re-added by `/add` meanwhile isn't renamed.
  const entries = await uploadEntries(ex, userId, imageIds);

  const result: NamedImage[] = [];
  for (const { imageId, name: wanted } of names) {
    let globalName = wanted;
    const differs: NamedImage['differs'] = [];
    for (const entry of entries.filter((e) => e.imageId === imageId)) {
      try {
        const { name } = await renameEntry(ex, userId, entry.galleryId, imageId, wanted);
        if (entry.kind === 'uploads') globalName = name;
        else if (name !== globalName) differs.push({ gallery: entry.gallery, name });
      } catch (error) {
        if (!(error instanceof Denied) || entry.kind === 'uploads') throw error;
      }
    }
    result.push({ imageId, name: globalName, differs });
  }
  return result;
}

/**
 * Discord sets content-scan flags on attachments, sometimes after the message is sent. Flags are only ever added,
 * so a stale snapshot (a live update and the post-upload re-read can land in either order) can't clear a newer one.
 * Scoped by channel and message to use `images_message_idx`. Returns the IDs of images whose flags changed.
 */
export async function updateScanFlags(
  ex: Executor,
  message: { channelId: string; messageId: string },
  flags: { attachmentId: string; scanFlags: number }[],
): Promise<string[]> {
  const changed: string[] = [];
  for (const { attachmentId, scanFlags } of flags) {
    if (!scanFlags) continue;
    const rows = await ex
      .update(images)
      .set({ scanFlags: sql`${images.scanFlags} | ${scanFlags}` })
      .where(
        and(
          eq(images.storageChannelId, message.channelId),
          eq(images.messageId, message.messageId),
          eq(images.attachmentId, attachmentId),
          sql`${images.scanFlags} & ${scanFlags} <> ${scanFlags}`,
        ),
      )
      .returning({ id: images.id });
    changed.push(...rows.map((r) => r.id));
  }
  return changed;
}
