import { afterAll, beforeEach } from 'vitest';
import { ulid } from 'ulid';
import { connect } from '../../src/db/connect.js';
import { images } from '../../src/db/schema.js';
import { ensureUser } from '../../src/core/users.js';

export const TEST_DATABASE_URL = 'postgres://gallery:gallery@localhost:54329/gallery_test';

/** A connection to the test database, emptied before each test. */
export function useTestDb() {
  const { sql, db } = connect(TEST_DATABASE_URL);
  beforeEach(async () => {
    await sql`truncate users, images, galleries, gallery_members, gallery_invites, gallery_images, jobs cascade`;
  });
  afterAll(() => sql.end());
  return db;
}

type Db = ReturnType<typeof connect>['db'];

export async function user(db: Db, name: string) {
  const id = `${name}-id`;
  const { uploadsGalleryId } = await ensureUser(db, { id, displayName: name, avatarHash: null });
  return { id, name, uploadsGalleryId };
}

/** An image row as `/upload` would record it, without touching Discord. */
export async function image(db: Db, uploaderId: string, filename = 'photo.jpg') {
  const id = ulid();
  await db.insert(images).values({
    id,
    uploaderId,
    storageChannelId: 'dm-channel',
    messageId: `msg-${id}`,
    attachmentId: `att-${id}`,
    filename: `${id}.jpg`,
    originalFilename: filename,
    mime: 'image/jpeg',
    size: 1234,
    sha256: 'x'.repeat(64),
  });
  return id;
}
