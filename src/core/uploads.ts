import { and, asc, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { monotonicFactory } from 'ulid';
import { upTo, type Executor } from '../db/connect.js';
import { galleries, galleryImages, galleryMembers, images, users } from '../db/schema.js';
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
  /** Galleries where at least one image was placed; `placed` holds only those images. */
  galleries: { id: string; name: string; placed: Placed[] }[];
  /** Galleries the uploader lost access to while the files were posting. */
  skipped: string[];
  /** Images not placed in a gallery because it already holds the same content; `image` indexes `upload.images`. */
  alreadyIn: { galleryId: string; gallery: string; image: number; byId: string; by: string }[];
};

/**
 * The uploader's own `ok` images with these fingerprints, keyed by sha256, with their global (My uploads) names.
 * When several match, the oldest wins.
 */
export async function findOwnRepeats(
  ex: Executor,
  uploaderId: string,
  sha256s: string[],
): Promise<Map<string, { imageId: string; name: string }>> {
  const found = new Map<string, { imageId: string; name: string }>();
  if (!sha256s.length) return found;
  const rows = await ex
    .select({ imageId: images.id, sha256: images.sha256, name: galleryImages.name })
    .from(images)
    .innerJoin(galleryImages, eq(galleryImages.imageId, images.id))
    .innerJoin(
      galleries,
      and(eq(galleries.id, galleryImages.galleryId), eq(galleries.kind, 'uploads'), eq(galleries.ownerId, uploaderId)),
    )
    .where(and(eq(images.uploaderId, uploaderId), eq(images.status, 'ok'), inArray(images.sha256, [...new Set(sha256s)])))
    .orderBy(asc(images.createdAt), asc(images.id));
  for (const { sha256, imageId, name } of rows) if (!found.has(sha256)) found.set(sha256, { imageId, name });
  return found;
}

/**
 * Entries in a gallery whose `ok` image has one of these fingerprints, oldest first, with who added each.
 * Call under the gallery's lock.
 */
const entriesWithContent = (ex: Executor, galleryId: string, sha256s: string[]) =>
  sha256s.length
    ? ex
        .select({ sha256: images.sha256, byId: galleryImages.addedBy, by: users.displayName })
        .from(galleryImages)
        .innerJoin(images, eq(images.id, galleryImages.imageId))
        .leftJoin(users, eq(users.id, galleryImages.addedBy))
        .where(and(eq(galleryImages.galleryId, galleryId), eq(images.status, 'ok'), inArray(images.sha256, sha256s)))
        .orderBy(asc(galleryImages.addedAt), asc(galleryImages.imageId))
    : Promise.resolve([]);

/** Who added the first entry with each fingerprint. */
async function heldContent(ex: Executor, galleryId: string, sha256s: string[]) {
  const held = new Map<string, { byId: string; by: string }>();
  for (const e of await entriesWithContent(ex, galleryId, [...new Set(sha256s)])) {
    if (!held.has(e.sha256)) held.set(e.sha256, { byId: e.byId, by: e.by ?? e.byId });
  }
  return held;
}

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
      alreadyIn: [],
    };
    const targets = [...new Set(upload.galleryIds)];
    const [named] = await tx.select({ by: users.displayName }).from(users).where(eq(users.id, upload.uploaderId));
    const uploader = { byId: upload.uploaderId, by: named?.by ?? upload.uploaderId };
    // Lock every target up front, in ID order, so concurrent uploads can't deadlock on each other's galleries,
    // then check access under the lock so a concurrent leave or removal can't slip in between.
    for (const id of [...targets].sort()) await lockGallery(tx, id);
    for (const id of targets) {
      const access = await getAccess(tx, upload.uploaderId, id);
      if (!access || access.gallery.kind !== 'shared' || !can.upload(access)) {
        if (access) result.skipped.push(access.gallery.name);
        continue;
      }
      // A gallery that already holds the same content (from anyone) doesn't get it again. Two images of this upload
      // with the same content (split parts can repeat) are placed once: the first counts as held for the rest.
      const held = await heldContent(tx, id, upload.images.map((img) => img.sha256));
      const fresh = items.filter((_, i) => {
        const { sha256 } = upload.images[i]!;
        const existing = held.get(sha256);
        if (existing) result.alreadyIn.push({ galleryId: id, gallery: access.gallery.name, image: i, ...existing });
        else held.set(sha256, uploader);
        return !existing;
      });
      if (!fresh.length) continue;
      const placed = await placeImages(tx, id, upload.uploaderId, fresh, upload.caption);
      result.galleries.push({ id, name: access.gallery.name, placed });
    }
    return result;
  });
}

export type ReusedImages = {
  /**
   * In input order; `name` is the global name, `addedTo` gallery names in `galleryIds` order. An image id given more
   * than once is filed (and reported in `addedTo` and `alreadyIn`) only for its first occurrence.
   */
  reused: { imageId: string; name: string; addedTo: string[] }[];
  alreadyIn: { galleryId: string; gallery: string; imageId: string; byId: string; by: string }[];
  /** Galleries the uploader lost access to. */
  skipped: string[];
  /** Input image ids no longer the uploader's own `ok` image (deleted meanwhile), in input order; filed nowhere. */
  missing: string[];
};

/**
 * Files the uploader's own existing images into the chosen shared galleries instead of storing the same file again.
 * My uploads already has them. Galleries already holding the same content are reported rather than given a copy.
 */
export async function reuseImages(
  ex: Executor,
  request: { uploaderId: string; imageIds: string[]; galleryIds: string[]; caption: string | null },
): Promise<ReusedImages> {
  const { uploaderId, imageIds, caption } = request;
  return ex.transaction(async (tx) => {
    const targets = [...new Set(request.galleryIds)];
    // Same discipline as `recordUpload`: lock in ID order, then check access under the lock.
    for (const id of [...targets].sort()) await lockGallery(tx, id);
    const rows = imageIds.length
      ? await tx
          .select({ imageId: images.id, sha256: images.sha256, name: galleryImages.name })
          .from(images)
          .innerJoin(galleryImages, eq(galleryImages.imageId, images.id))
          .innerJoin(
            galleries,
            and(eq(galleries.id, galleryImages.galleryId), eq(galleries.kind, 'uploads'), eq(galleries.ownerId, uploaderId)),
          )
          .where(and(inArray(images.id, imageIds), eq(images.uploaderId, uploaderId), eq(images.status, 'ok')))
          // A delete (`startDelete` locks the image row) then waits for this to commit, or committed before it.
          .for('share', { of: images })
      : [];
    const byId = new Map(rows.map((r) => [r.imageId, r]));
    const found = imageIds.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    const result: ReusedImages = {
      reused: found.map((r) => ({ imageId: r.imageId, name: r.name, addedTo: [] })),
      alreadyIn: [],
      skipped: [],
      missing: imageIds.filter((id) => !byId.has(id)),
    };
    for (const id of targets) {
      const access = await getAccess(tx, uploaderId, id);
      if (!access || access.gallery.kind !== 'shared' || !can.upload(access)) {
        if (access) result.skipped.push(access.gallery.name);
        continue;
      }
      const held = await heldContent(tx, id, found.map((r) => r.sha256));
      const toPlace: { imageId: string; name: string }[] = [];
      // Identical files resolve to the same image: only its first occurrence is placed or reported.
      const seen = new Set<string>();
      for (const [i, r] of found.entries()) {
        if (seen.has(r.imageId)) continue;
        seen.add(r.imageId);
        const existing = held.get(r.sha256);
        if (existing) {
          result.alreadyIn.push({ galleryId: id, gallery: access.gallery.name, imageId: r.imageId, ...existing });
          continue;
        }
        toPlace.push({ imageId: r.imageId, name: r.name });
        result.reused[i]!.addedTo.push(access.gallery.name);
      }
      if (toPlace.length) await placeImages(tx, id, uploaderId, toPlace, caption);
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
