import { DiscordAPIError, RESTJSONErrorCodes, Routes, type REST } from 'discord.js';
import {
  claimJob, completeJob, DELETE_FILE, finishDelete, pendingDelete, retryJob, startDelete, unlockJobs,
} from '../core/deletes.js';
import { db } from '../db/client.js';
import { describeError } from '../ops/log.js';
import { storageNote } from './upload.js';

/** Gone already counts as done: someone deleted the message or channel themselves. */
const GONE = new Set<number>([RESTJSONErrorCodes.UnknownMessage, RESTJSONErrorCodes.UnknownChannel]);

/** One change at a time per storage message, so two deletes from the same upload can't undo each other's edit. */
const messageLocks = new Map<string, Promise<unknown>>();

function serialised<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (messageLocks.get(key) ?? Promise.resolve()).then(task, task);
  const settled = run.catch(() => {});
  messageLocks.set(key, settled);
  settled.then(() => messageLocks.get(key) === settled && messageLocks.delete(key));
  return run;
}

/**
 * Deletes the image's storage message, or edits it to drop just this file when it holds other live images, then the
 * rows. Never uses bulk delete, so message age doesn't matter.
 */
async function removeFile(rest: REST, imageId: string): Promise<void> {
  const first = await pendingDelete(db, imageId);
  if (!first) return;
  await serialised(first.messageId, async () => {
    const file = await pendingDelete(db, imageId);
    if (!file) return;
    const route = Routes.channelMessage(file.storageChannelId, file.messageId);
    try {
      if (file.keptAttachmentIds.length) {
        const content = storageNote(file.uploaderId, file.keptAttachmentIds.length);
        await rest.patch(route, { body: { content, attachments: file.keptAttachmentIds.map((id) => ({ id })) } });
      } else {
        await rest.delete(route);
      }
    } catch (error) {
      if (!(error instanceof DiscordAPIError && typeof error.code === 'number' && GONE.has(error.code))) throw error;
    }
    await finishDelete(db, imageId);
  });
}

/**
 * Delete everywhere: hidden at once, file removed inline. `startDelete` has already queued the removal, so if Discord
 * refuses (or the bot stops) the worker picks it up after the grace period.
 */
export async function deleteEverywhere(rest: REST, actorId: string, imageId: string): Promise<{ queued: boolean }> {
  await startDelete(db, actorId, imageId);
  try {
    await removeFile(rest, imageId);
    return { queued: false };
  } catch (error) {
    console.warn('Deleting a stored file failed; the queued job will retry', imageId, describeError(error));
    return { queued: true };
  }
}

const POLL_MS = 5_000;
const backoff = (attempts: number) => Math.min(2 ** attempts, 60) * 60_000;

/** Runs due jobs one at a time until none are due. Unknown kinds stay queued for whichever version knows them. */
export async function runDueJobs(rest: REST): Promise<void> {
  for (let job = await claimJob(db); job; job = await claimJob(db)) {
    try {
      if (job.kind !== DELETE_FILE) throw new Error(`unknown job kind ${job.kind}`);
      await removeFile(rest, (job.payload as { imageId: string }).imageId);
      await completeJob(db, job.id);
    } catch (error) {
      console.warn('Job failed; will retry', job.id, job.kind, describeError(error));
      // If this release fails too, the claim expires after JOB_LEASE_MS and the job is taken again.
      await retryJob(db, job.id, String(error), backoff(job.attempts));
    }
  }
}

export function startJobWorker(rest: REST): () => void {
  let busy = false;
  let unlocked = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (!unlocked) {
        await unlockJobs(db);
        unlocked = true;
      }
      await runDueJobs(rest);
    } catch (error) {
      console.error('Job worker failed; trying again shortly', describeError(error));
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), POLL_MS);
  return () => clearInterval(timer);
}
