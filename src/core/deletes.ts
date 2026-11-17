import { and, eq, ne, sql } from 'drizzle-orm';
import type { Executor } from '../db/connect.js';
import { images, jobs } from '../db/schema.js';
import { deny } from './errors.js';

export const IMAGE_GONE = 'That image has already been deleted.';

export type StoredFile = { imageId: string; uploaderId: string; storageChannelId: string; messageId: string };

export const DELETE_FILE = 'delete-file';
/** How long the caller gets to remove the file itself before the queued job does it instead. */
export const DELETE_GRACE_MS = 60_000;

/**
 * Uploader only. Hides the image everywhere at once and queues its removal in the same transaction, so a crash
 * before the storage message is changed can't leave it hidden for good. `finishDelete` drops the job.
 */
export async function startDelete(ex: Executor, actorId: string, imageId: string): Promise<StoredFile> {
  return ex.transaction(async (tx) => {
    const [file] = await tx
      .select({
        imageId: images.id,
        uploaderId: images.uploaderId,
        storageChannelId: images.storageChannelId,
        messageId: images.messageId,
      })
      .from(images)
      .where(and(eq(images.id, imageId), eq(images.status, 'ok')))
      .for('update');
    if (!file) deny(IMAGE_GONE);
    if (file.uploaderId !== actorId) deny('Only the person who uploaded this image can delete it.');
    await tx.update(images).set({ status: 'deleting' }).where(eq(images.id, imageId));
    await enqueueJob(tx, DELETE_FILE, { imageId }, DELETE_GRACE_MS);
    return file;
  });
}

/** A file being deleted, with the other live attachments in its storage message, which must stay. */
export async function pendingDelete(ex: Executor, imageId: string) {
  const [file] = await ex
    .select({ uploaderId: images.uploaderId, storageChannelId: images.storageChannelId, messageId: images.messageId })
    .from(images)
    .where(and(eq(images.id, imageId), eq(images.status, 'deleting')));
  if (!file) return null;
  const kept = await ex
    .select({ attachmentId: images.attachmentId })
    .from(images)
    .where(
      and(
        eq(images.storageChannelId, file.storageChannelId),
        eq(images.messageId, file.messageId),
        eq(images.status, 'ok'),
        ne(images.id, imageId),
      ),
    );
  return { ...file, keptAttachmentIds: kept.map((k) => k.attachmentId) };
}

/** Removes the image, every gallery entry through the cascade, and its queued removal job. */
export async function finishDelete(ex: Executor, imageId: string): Promise<void> {
  await ex.transaction(async (tx) => {
    await tx.delete(images).where(and(eq(images.id, imageId), eq(images.status, 'deleting')));
    await tx.delete(jobs).where(and(eq(jobs.kind, DELETE_FILE), sql`${jobs.payload}->>'imageId' = ${imageId}`));
  });
}

export type Job = { id: number; kind: string; payload: unknown; attempts: number };

/** Due times use the database clock, which `claimJob` compares against. */
const after = (delayMs: number) => sql`now() + ${delayMs} * interval '1 millisecond'`;

export async function enqueueJob(ex: Executor, kind: string, payload: unknown, delayMs = 0): Promise<void> {
  await ex.insert(jobs).values({ kind, payload, runAt: after(delayMs) });
}

/** A claim older than this was never released (the release itself failed, or the process died), so it's taken again. */
export const JOB_LEASE_MS = 10 * 60_000;

/** Takes the oldest due job, if any. `skip locked` keeps two workers from taking the same job. */
export async function claimJob(ex: Executor): Promise<Job | null> {
  const rows = await ex.execute<{ id: number; kind: string; payload: unknown; attempts: number }>(sql`
    update ${jobs} set locked_at = now(), attempts = attempts + 1
    where id = (
      select id from ${jobs}
      where run_at <= now() and (locked_at is null or locked_at < now() - ${JOB_LEASE_MS} * interval '1 millisecond')
      order by run_at, id limit 1 for update skip locked
    )
    returning id, kind, payload, attempts`);
  const [job] = rows;
  return job ? { ...job, id: Number(job.id) } : null;
}

export async function completeJob(ex: Executor, id: number): Promise<void> {
  await ex.delete(jobs).where(eq(jobs.id, id));
}

export async function retryJob(ex: Executor, id: number, error: string, delayMs: number): Promise<void> {
  await ex
    .update(jobs)
    .set({ lockedAt: null, lastError: error.slice(0, 1000), runAt: after(delayMs) })
    .where(eq(jobs.id, id));
}

/** Jobs left locked by a process that stopped mid-run. One bot process runs jobs, so at startup all locks are stale. */
export async function unlockJobs(ex: Executor): Promise<void> {
  await ex.update(jobs).set({ lockedAt: null }).where(sql`${jobs.lockedAt} is not null`);
}
