import { sql } from 'drizzle-orm';
import {
  bigserial, doublePrecision, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex,
} from 'drizzle-orm/pg-core';

// Discord IDs are snowflakes stored as text; our own IDs are ULIDs.

export const storageKind = pgEnum('storage_kind', ['dm', 'channel', 'created_channel']);
export const imageStatus = pgEnum('image_status', ['ok', 'deleting']);
export const galleryKind = pgEnum('gallery_kind', ['shared', 'uploads']);
export const gallerySort = pgEnum('gallery_sort', ['newest', 'oldest', 'name']);
export const memberRole = pgEnum('member_role', ['owner', 'member']);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull(),
  avatarHash: text('avatar_hash'),
  avatarEmojiId: text('avatar_emoji_id'),
  // The avatar the emoji was made from; a different avatar_hash means the emoji is stale.
  avatarEmojiHash: text('avatar_emoji_hash'),
  storageKind: storageKind('storage_kind').notNull().default('dm'),
  storageChannelId: text('storage_channel_id'),
  storageGuildId: text('storage_guild_id'),
  createdAt: createdAt(),
});

export const images = pgTable(
  'images',
  {
    id: text('id').primaryKey(),
    uploaderId: text('uploader_id').notNull().references(() => users.id),
    storageChannelId: text('storage_channel_id').notNull(),
    // Null for DM storage. Kept per image because the uploader's current storage may have moved.
    storageGuildId: text('storage_guild_id'),
    messageId: text('message_id').notNull(),
    attachmentId: text('attachment_id').notNull(),
    filename: text('filename').notNull(),
    originalFilename: text('original_filename').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    width: integer('width'),
    height: integer('height'),
    sha256: text('sha256').notNull(),
    scanFlags: integer('scan_flags').notNull().default(0),
    status: imageStatus('status').notNull().default('ok'),
    // Camera-local time as written in EXIF; the offset is kept separately when the camera recorded one.
    takenAt: timestamp('taken_at', { withTimezone: false }),
    takenAtOffset: text('taken_at_offset'),
    // Rounded to 2 decimal places (about 1 km) before storing.
    gpsLat: doublePrecision('gps_lat'),
    gpsLon: doublePrecision('gps_lon'),
    createdAt: createdAt(),
  },
  (t) => [
    index('images_uploader_idx').on(t.uploaderId, t.createdAt),
    index('images_message_idx').on(t.storageChannelId, t.messageId),
    // Repeat checks: the uploader's own copies, and copies already in a gallery.
    index('images_uploader_sha256_idx').on(t.uploaderId, t.sha256),
    index('images_sha256_idx').on(t.sha256),
  ],
);

export const galleries = pgTable(
  'galleries',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull().references(() => users.id),
    name: text('name').notNull(),
    kind: galleryKind('kind').notNull().default('shared'),
    defaultSort: gallerySort('default_sort').notNull().default('newest'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('galleries_one_uploads_per_user').on(t.ownerId).where(sql`${t.kind} = 'uploads'`)],
);

export const galleryMembers = pgTable(
  'gallery_members',
  {
    galleryId: text('gallery_id').notNull().references(() => galleries.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id),
    role: memberRole('role').notNull().default('member'),
    addedBy: text('added_by').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.galleryId, t.userId] }), index('gallery_members_user_idx').on(t.userId)],
);

// Pending /share invites. Grants no access until accepted, which moves the row into gallery_members.
export const galleryInvites = pgTable(
  'gallery_invites',
  {
    galleryId: text('gallery_id').notNull().references(() => galleries.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id),
    invitedBy: text('invited_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.galleryId, t.userId] }), index('gallery_invites_user_idx').on(t.userId)],
);

export const galleryImages = pgTable(
  'gallery_images',
  {
    galleryId: text('gallery_id').notNull().references(() => galleries.id, { onDelete: 'cascade' }),
    imageId: text('image_id').notNull().references(() => images.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    caption: text('caption'),
    addedBy: text('added_by').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    position: integer('position'),
  },
  (t) => [
    primaryKey({ columns: [t.galleryId, t.imageId] }),
    uniqueIndex('gallery_images_name_unique').on(t.galleryId, sql`lower(${t.name})`),
    index('gallery_images_added_idx').on(t.galleryId, t.addedAt),
    index('gallery_images_image_idx').on(t.imageId),
  ],
);

export const postKind = pgEnum('post_kind', ['gallery', 'image']);

// "View together" messages. No foreign keys to the gallery or image: a post outlives them, so its poster can still close it.
export const publicPosts = pgTable(
  'public_posts',
  {
    messageId: text('message_id').primaryKey(),
    channelId: text('channel_id').notNull(),
    kind: postKind('kind').notNull(),
    galleryId: text('gallery_id').notNull(),
    imageId: text('image_id'),
    postedBy: text('posted_by').notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('public_posts_gallery_idx').on(t.galleryId)],
);

export const jobs = pgTable(
  'jobs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: createdAt(),
  },
  (t) => [index('jobs_due_idx').on(t.runAt).where(sql`${t.lockedAt} is null`)],
);
