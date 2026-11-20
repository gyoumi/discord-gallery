import { DiscordAPIError, RESTJSONErrorCodes, type REST } from 'discord.js';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { claimJob, DELETE_FILE, JOB_LEASE_MS } from '../../src/core/deletes.js';
import { images, jobs } from '../../src/db/schema.js';
import { image, user, useTestDb } from './helpers.js';

vi.mock('../../src/db/client.js', async () => {
  const { connect } = await import('../../src/db/connect.js');
  const { TEST_DATABASE_URL } = await import('./url.js');
  return connect(TEST_DATABASE_URL);
});

const { deleteEverywhere, runDueJobs } = await import('../../src/bot/deletes.js');
const client = await import('../../src/db/client.js');
afterAll(() => client.sql.end());

const db = useTestDb();

const discordError = (code: number, status: number) =>
  new DiscordAPIError({ code, message: 'error' }, code, status, 'PATCH', 'url', {});

/** One storage message in a DM, behaving like Discord: unknown attachment ids are rejected, a gone message is 10008. */
function fakeDiscord(attachmentIds: string[]) {
  const message = { exists: true, attachments: [...attachmentIds], content: '' };
  const failures: Error[] = [];
  /** Extra time for each call in turn, to hold a request in flight. */
  const delays: number[] = [];
  const pause = () => new Promise((r) => setTimeout(r, delays.shift() ?? 5));
  const rest = {
    patch: vi.fn(async (_route: string, { body }: { body: { content: string; attachments: { id: string }[] } }) => {
      await pause();
      const failure = failures.shift();
      if (failure) throw failure;
      if (!message.exists) throw discordError(RESTJSONErrorCodes.UnknownMessage, 404);
      const ids = body.attachments.map((a) => a.id);
      if (ids.some((id) => !message.attachments.includes(id))) throw discordError(50035, 400);
      message.attachments = ids;
      message.content = body.content;
    }),
    delete: vi.fn(async () => {
      await pause();
      const failure = failures.shift();
      if (failure) throw failure;
      if (!message.exists) throw discordError(RESTJSONErrorCodes.UnknownMessage, 404);
      message.exists = false;
    }),
  };
  return { rest: rest as unknown as REST & typeof rest, message, failures, delays };
}

/** Max uploaded `count` images in one /upload, so they share a storage message. */
async function upload(count: number) {
  const max = await user(db, 'max');
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await image(db, max.id));
  await db.update(images).set({ messageId: 'msg-1' }).where(inArray(images.id, ids));
  return { max, ids, attachments: ids.map((id) => `att-${id}`) };
}

const remaining = async () => (await db.select({ id: images.id }).from(images)).map((r) => r.id);
const queued = () => db.select().from(jobs);

describe('deleteEverywhere', () => {
  it('deletes the storage message when it held only this image, and leaves no job behind', async () => {
    const { max, ids, attachments } = await upload(1);
    const discord = fakeDiscord(attachments);
    expect(await deleteEverywhere(discord.rest, max.id, ids[0]!)).toEqual({ queued: false });
    expect(discord.message.exists).toBe(false);
    expect(discord.rest.patch).not.toHaveBeenCalled();
    expect(await remaining()).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  it('keeps the other images when two from one upload are deleted at once', async () => {
    const { max, ids, attachments } = await upload(3);
    const discord = fakeDiscord(attachments);
    // The second delete starts while the first edit (still listing the second image) is slow to reach Discord.
    discord.delays.push(300);
    const first = deleteEverywhere(discord.rest, max.id, ids[0]!);
    await vi.waitFor(() => expect(discord.rest.patch).toHaveBeenCalledTimes(1));
    const results = await Promise.all([first, deleteEverywhere(discord.rest, max.id, ids[1]!)]);
    expect(results).toEqual([{ queued: false }, { queued: false }]);
    expect(discord.message).toMatchObject({ exists: true, attachments: [attachments[2]] });
    expect(discord.message.content).toMatch(/^-# 1 image stored for your galleries\n\n.*\|\|gimg:v1 u=max-id\|\|$/);
    expect(await remaining()).toEqual([ids[2]]);
    expect(await queued()).toEqual([]);
  });

  it('treats a message or DM channel that is already gone as done', async () => {
    const { max, ids, attachments } = await upload(1);
    const discord = fakeDiscord(attachments);
    discord.failures.push(discordError(RESTJSONErrorCodes.UnknownChannel, 404));
    expect(await deleteEverywhere(discord.rest, max.id, ids[0]!)).toEqual({ queued: false });
    expect(await remaining()).toEqual([]);
  });

  it('hides the image and leaves the queued job to finish when Discord fails', async () => {
    const { max, ids, attachments } = await upload(1);
    const discord = fakeDiscord(attachments);
    discord.failures.push(discordError(0, 500));
    expect(await deleteEverywhere(discord.rest, max.id, ids[0]!)).toEqual({ queued: true });
    const [image] = await db.select({ status: images.status }).from(images);
    expect(image!.status).toBe('deleting');
    const [job] = await queued();
    expect(job).toMatchObject({ kind: DELETE_FILE, payload: { imageId: ids[0] }, lockedAt: null });

    // Not due until the grace period passes.
    await runDueJobs(discord.rest);
    expect(discord.message.exists).toBe(true);

    await db.update(jobs).set({ runAt: sql`now()` });
    await runDueJobs(discord.rest);
    expect(discord.message.exists).toBe(false);
    expect(await remaining()).toEqual([]);
    expect(await queued()).toEqual([]);
  });
});

describe('runDueJobs', () => {
  it('backs off after a failure, recording the error', async () => {
    const { max, ids, attachments } = await upload(1);
    const discord = fakeDiscord(attachments);
    discord.failures.push(discordError(0, 500), discordError(0, 503));
    await deleteEverywhere(discord.rest, max.id, ids[0]!);
    await db.update(jobs).set({ runAt: sql`now()` });
    await runDueJobs(discord.rest);
    const [job] = await queued();
    expect(job).toMatchObject({ attempts: 1, lockedAt: null });
    expect(job!.lastError).toContain('error');
    expect(job!.runAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it('retakes a job whose claim was never released', async () => {
    const { max, ids, attachments } = await upload(1);
    const discord = fakeDiscord(attachments);
    discord.failures.push(discordError(0, 500));
    await deleteEverywhere(discord.rest, max.id, ids[0]!);
    await db.update(jobs).set({ runAt: sql`now()`, lockedAt: sql`now()` });
    expect(await claimJob(db)).toBeNull();
    await db
      .update(jobs)
      .set({ lockedAt: sql`now() - ${JOB_LEASE_MS + 1000} * interval '1 millisecond'` })
      .where(eq(jobs.kind, DELETE_FILE));
    await runDueJobs(discord.rest);
    expect(await remaining()).toEqual([]);
  });
});
