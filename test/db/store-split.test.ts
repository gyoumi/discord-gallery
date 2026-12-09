/*
 * Storing a split video (storeSplit in src/bot/upload.ts), driven the way a user does it: /upload's form with a video
 * over the size limit (storeUpload) offers a Split button, and pressing it (the `sp` component handler) downloads the
 * video, splits it and stores the parts in groups, one storage message per group.
 *
 * Faked: the DM storage channel (answers like Discord, and can run a step while posting or fail a given post), the
 * download (writes a placeholder file), and splitVideo (writes parts with chosen bytes and declared sizes; the real
 * `batches` then groups them by those sizes). Everything else, including storeReady and the database, is real.
 *
 * Covers: the partial-split message lists the stored and missing part numbers; a split part whose earlier copy was
 * deleted during the upload ("gone") is named by its part name; and no console output carries the video's filename,
 * even when an error's message does.
 */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Collection, type MessageComponentInteraction, type ModalSubmitInteraction, type User } from 'discord.js';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { startDelete } from '../../src/core/deletes.js';
import { newImageId, recordUpload } from '../../src/core/uploads.js';
import { galleryImages, images } from '../../src/db/schema.js';
import { GONE_REASON } from '../../src/bot/views/upload.js';
import { MAX_UPLOAD_BYTES } from '../../src/bot/views/storage.js';
import { user, useTestDb } from './helpers.js';

// src/db/client.ts connects to DATABASE_URL when imported; point the bot code at the test database instead.
vi.mock('../../src/db/client.js', async () => {
  const { connect } = await import('../../src/db/connect.js');
  const { TEST_DATABASE_URL } = await import('./url.js');
  return connect(TEST_DATABASE_URL);
});

vi.mock('../../src/media/download.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/download.js')>();
  return {
    ...actual,
    downloadToFile: vi.fn(async (_url: string, file: string) => {
      await writeFile(file, 'placeholder: splitVideo is faked');
    }),
  };
});

/** The parts the faked splitVideo makes: `tag` stands for the part's bytes (equal tags, same bytes); `size` is what it reports. */
const split = vi.hoisted(() => ({ parts: [] as { tag: string; size: number }[] }));
vi.mock('../../src/media/split.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/split.js')>();
  const { createHash: hash } = await import('node:crypto');
  const { writeFile: write } = await import('node:fs/promises');
  const { join: joinPath } = await import('node:path');
  return {
    ...actual,
    splitVideo: vi.fn(async (_input: string, dir: string) => {
      const parts = [];
      for (const [i, p] of split.parts.entries()) {
        const file = joinPath(dir, `part-${i}.mp4`);
        await write(file, p.tag);
        parts.push({ file, size: p.size, sha256: hash('sha256').update(p.tag).digest('hex') });
      }
      return {
        parts,
        ext: 'mp4',
        mime: 'video/mp4',
        meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
      };
    }),
  };
});

// The avatar emoji refresh after an upload would fetch the avatar from Discord; these tests don't need it.
vi.mock('../../src/core/users.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/users.js')>();
  return { ...actual, needsAvatarEmoji: vi.fn(async () => false) };
});

/**
 * `beforeReuse`, when set, runs just before storeReady files repeats (reuseImages), after it looked them up: the moment
 * an earlier copy can be deleted so its repeat comes back gone, even in a group where nothing new is posted.
 */
const reuse = vi.hoisted(() => ({ beforeReuse: null as null | (() => Promise<unknown>) }));
vi.mock('../../src/core/uploads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/uploads.js')>();
  return {
    ...actual,
    reuseImages: async (...args: Parameters<typeof actual.reuseImages>) => {
      const hook = reuse.beforeReuse;
      reuse.beforeReuse = null;
      if (hook) await hook();
      return actual.reuseImages(...args);
    },
  };
});

const { storeUpload, uploadComponents } = await import('../../src/bot/upload.js');
const { splitVideo } = await import('../../src/media/split.js');
const client = await import('../../src/db/client.js');
afterAll(() => client.sql.end());

const db = useTestDb();

/** The uploaded video's filename. Private: it may appear in replies to the uploader, never in a log. */
const FILENAME = 'Lakeside Secret 2026.mp4';
const PRIVATE = 'Lakeside Secret';
const MB = 1024 * 1024;

const sha = (tag: string) => createHash('sha256').update(tag).digest('hex');

/**
 * Declared part sizes that make the real `batches` put the parts in groups of these lengths: each group's first part
 * fills MAX_UPLOAD_BYTES with the rest of the group at 1 byte each, so the next part always starts a new group.
 */
function sizesForGroups(lengths: number[]): number[] {
  return lengths.flatMap((n) => [MAX_UPLOAD_BYTES - (n - 1), ...Array<number>(n - 1).fill(1)]);
}

type Post = { content: string; files: { attachment: Buffer; name: string }[] };

/**
 * A Discord user whose DM is the storage. `onPost[n]` runs during the n-th storage post (1-based), before Discord
 * answers; it can do work (such as deleting an earlier image) or throw to make that post fail.
 */
function fakeDmUser(id: string, onPost: Record<number, () => Promise<unknown>> = {}) {
  let posts = 0;
  const send = vi.fn(async (payload: Post) => {
    posts += 1;
    await onPost[posts]?.();
    const messageId = `${id}-msg-${posts}`;
    const attachments = new Collection(
      payload.files.map((f, i) => {
        const attId = `${messageId}-att-${i}`;
        return [attId, { id: attId, name: f.name, size: f.attachment.length, width: 4, height: 3, url: `https://cdn.example/${f.name}`, flags: { bitfield: 0 } }] as const;
      }),
    );
    const message = {
      id: messageId,
      channelId: `${id}-dm`,
      attachments,
      delete: vi.fn(async () => message),
      // The scan-flag re-read after recording: an empty message makes it a no-op.
      fetch: vi.fn(async () => ({ id: messageId, channelId: `${id}-dm`, attachments: new Collection() })),
    };
    return message;
  });
  /** A direct message to the user, which storeSplit falls back to when its follow-up fails. */
  const directMessage = vi.fn(async (_payload: { content: string }) => ({}));
  const discordUser = { id, createDM: vi.fn(async () => ({ send })), send: directMessage } as unknown as User;
  return { user: discordUser, send, directMessage };
}

const discordClient = { guilds: { cache: new Collection() } };

/** Submits /upload's form with only `FILENAME`, a 30 MB video (over the 20 MB DM limit), and returns its Split button's key. */
async function offerSplit(discordUser: User, filename = FILENAME): Promise<string> {
  const editReply = vi.fn(async (_view: unknown) => {});
  const interaction = {
    user: discordUser,
    client: discordClient,
    createdTimestamp: Date.now(),
    attachmentSizeLimit: 25 * MB,
    editReply,
  } as unknown as ModalSubmitInteraction;
  await storeUpload(interaction, {
    files: [{ name: filename, url: 'https://cdn.example/attachments/video', size: 30 * MB, contentType: 'video/mp4' }],
    galleryIds: [],
    caption: '',
    shown: 'dm',
    again: 'Run `/upload` again',
  });
  const key = JSON.stringify(editReply.mock.calls[0]?.[0] ?? null).match(/"sp:([\w-]+)"/)?.[1];
  if (!key) throw new Error(`test setup: /upload with a 30 MB video should offer a Split button (custom id sp:<key>); reply was ${JSON.stringify(editReply.mock.calls)}`);
  return key;
}

/** Presses the Split button `key` as `discordUser`; `editReply`/`followUp` answer as given (resolve by default). */
async function pressSplit(
  discordUser: User,
  key: string,
  replies: { editReply?: () => Promise<unknown>; followUp?: () => Promise<unknown> } = {},
) {
  const editReply = vi.fn(async (_view: unknown) => (replies.editReply ? replies.editReply() : {}));
  const followUp = vi.fn(async (_view: unknown) => (replies.followUp ? replies.followUp() : {}));
  const interaction = {
    user: discordUser,
    client: discordClient,
    createdTimestamp: Date.now(),
    attachmentSizeLimit: 25 * MB,
    editReply,
    followUp,
  } as unknown as MessageComponentInteraction;
  const button = uploadComponents.find((c) => c.prefix === 'sp');
  if (!button) throw new Error("test setup: uploadComponents should include the Split button handler (prefix 'sp')");
  await button.run(interaction, [key]);
  return { editReply, followUp };
}

/** Records an earlier upload by `uploaderId` of a file whose bytes are `tag`, so a split part with that tag is a repeat of it. */
async function earlierUpload(uploaderId: string, tag: string): Promise<string> {
  const id = newImageId();
  await recordUpload(db, {
    uploaderId,
    storageChannelId: 'dm-earlier',
    storageGuildId: null,
    messageId: `msg-earlier-${id}`,
    images: [
      {
        id,
        attachmentId: `att-${id}`,
        filename: `${id}.mp4`,
        originalFilename: FILENAME,
        mime: 'video/mp4',
        size: 100,
        width: 4,
        height: 3,
        sha256: sha(tag),
        scanFlags: 0,
        takenAt: null,
        takenAtOffset: null,
        gpsLat: null,
        gpsLon: null,
      },
    ],
    galleryIds: [],
    caption: null,
  });
  return id;
}

/** Names of the uploader's `ok` images in My uploads, sorted. */
async function storedNames(uploadsGalleryId: string): Promise<string[]> {
  const rows = await db
    .select({ name: galleryImages.name })
    .from(galleryImages)
    .innerJoin(images, eq(images.id, galleryImages.imageId))
    .where(and(eq(galleryImages.galleryId, uploadsGalleryId), eq(images.status, 'ok')));
  return rows.map((r) => r.name).sort();
}

/** Every `content` string in a reply payload (text displays and plain content), in order. */
function texts(payload: unknown): string[] {
  if (Array.isArray(payload)) return payload.flatMap(texts);
  if (!payload || typeof payload !== 'object') return [];
  return Object.entries(payload).flatMap(([k, v]) => (k === 'content' && typeof v === 'string' ? [v] : texts(v)));
}

beforeEach(() => {
  reuse.beforeReuse = null;
  vi.mocked(splitVideo).mockClear();
});

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
let spies: MockInstance[] = [];
beforeEach(() => {
  spies = METHODS.map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

/** Every console call so far, as `method: arg arg …`, with non-strings shown the way Node's console prints them. */
function consoleLines(): string[] {
  return METHODS.flatMap((m, i) =>
    spies[i]!.mock.calls.map((args) => `${m}: ${args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 5 }))).join(' ')}`),
  );
}

function expectNoFilenameInLogs(situation: string) {
  for (const line of consoleLines()) {
    expect(
      line.includes(PRIVATE),
      `${situation}: no console output may contain the video's filename "${FILENAME}" (errors are logged with describeError, ` +
        `never the raw error whose message carries it). Offending line: ${line.slice(0, 300)}`,
    ).toBe(false);
  }
}

describe('storing a split video', () => {
  it("names the stored and missing parts by number when a later group fails, and names a gone part by its part name", async () => {
    const olive = await user(db, 'Olive');
    // Part 4 repeats an earlier upload, which is deleted while part 4's group is being posted, so part 4 is "gone".
    const earlierPart4 = await earlierUpload(olive.id, 'part 4');
    const dm = fakeDmUser(olive.id, {
      2: () => startDelete(db, olive.id, earlierPart4),
      3: async () => {
        throw new Error(`Request to upload "${FILENAME}" failed`);
      },
    });
    const sizes = sizesForGroups([3, 2, 4]); // groups: parts 1–3, parts 4–5, parts 6–9
    split.parts = sizes.map((size, i) => ({ tag: `part ${i + 1}`, size }));

    const key = await offerSplit(dm.user);
    const { editReply, followUp } = await pressSplit(dm.user, key);

    expect(dm.send, 'setup: three storage posts (groups 1–3, 4–5 and 6–9), the third of which fails').toHaveBeenCalledTimes(3);
    expect(
      await storedNames(olive.uploadsGalleryId),
      "setup: parts 1, 2, 3 and 5 end up stored in My uploads; part 4's earlier copy was deleted and parts 6–9 were never stored",
    ).toEqual(['Lakeside Secret 2026 (part 1 of 9)', 'Lakeside Secret 2026 (part 2 of 9)', 'Lakeside Secret 2026 (part 3 of 9)', 'Lakeside Secret 2026 (part 5 of 9)']);
    expect(editReply, "the first group's result is the button's reply").toHaveBeenCalledTimes(1);
    expect(followUp, "two follow-ups: the second group's result, then the partial-split message").toHaveBeenCalledTimes(2);

    const secondGroup = texts(followUp.mock.calls[0]![0]).join('\n');
    const goneLine = secondGroup.split('\n').find((l) => l.includes(GONE_REASON));
    // Soft: each of these is checked and reported even when another fails.
    expect.soft(
      goneLine,
      `the result for the group of parts 4–5 (part 4 gone) should list part 4 as gone by its part name, markdown-escaped as ` +
        `"- Lakeside Secret 2026 \\(part 4 of 9\\): ${GONE_REASON}", not by the source video's filename "${FILENAME}"; result text:\n${secondGroup}`,
    ).toBe(`- Lakeside Secret 2026 \\(part 4 of 9\\): ${GONE_REASON}`);

    const partial = texts(followUp.mock.calls[1]![0]).join('\n');
    expect.soft(
      partial,
      'after parts 1–3 were stored, part 4 came back gone, part 5 was stored and the post of parts 6–9 failed with a non-Denied ' +
        'error, the partial-split message should list stored and missing parts by number (ranges with an en dash, lists joined ' +
        'with ", " and " and ") followed by the existing reason text',
    ).toBe("Stored parts 1–3 and 5 of 9 of Lakeside Secret 2026.mp4; parts 4 and 6–9 weren't stored. Something went wrong storing the rest.");

    expectNoFilenameInLogs('the post of parts 6–9 failed with an Error whose message quotes the filename');
  });

  it('joins several stored and missing runs with ", " and " and "', async () => {
    const olive = await user(db, 'Olive');
    // Parts 4 and 6 repeat earlier uploads, deleted while their groups are posted; the fourth post (part 10) fails.
    const earlierPart4 = await earlierUpload(olive.id, 'part 4');
    const earlierPart6 = await earlierUpload(olive.id, 'part 6');
    const dm = fakeDmUser(olive.id, {
      2: () => startDelete(db, olive.id, earlierPart4),
      3: () => startDelete(db, olive.id, earlierPart6),
      4: async () => {
        throw new Error('Discord is down');
      },
    });
    const sizes = sizesForGroups([3, 2, 4, 1]); // groups: parts 1–3, 4–5, 6–9, 10
    split.parts = sizes.map((size, i) => ({ tag: `part ${i + 1}`, size }));

    const key = await offerSplit(dm.user);
    const { followUp } = await pressSplit(dm.user, key);

    expect(dm.send, 'setup: four storage posts (groups 1–3, 4–5, 6–9 and 10), the fourth of which fails').toHaveBeenCalledTimes(4);
    expect(
      (await storedNames(olive.uploadsGalleryId)).map((n) => n.match(/part (\d+) of/)?.[1]),
      'setup: parts 1, 2, 3, 5, 7, 8 and 9 end up stored in My uploads (sorted by name)',
    ).toEqual(['1', '2', '3', '5', '7', '8', '9']);
    const partial = texts(followUp.mock.calls.at(-1)![0]).join('\n');
    expect(
      partial,
      'stored parts 1–3, 5 and 7–9 of 10; parts 4 and 6 came back gone and part 10 failed to post: the partial-split message ' +
        'joins three runs as "A, B and C" on both sides',
    ).toBe("Stored parts 1–3, 5 and 7–9 of 10 of Lakeside Secret 2026.mp4; parts 4, 6 and 10 weren't stored. Something went wrong storing the rest.");
  });

  it('logs no filename when replying with a group result fails with an error that quotes it', async () => {
    const olive = await user(db, 'Olive');
    const dm = fakeDmUser(olive.id);
    split.parts = sizesForGroups([1, 1]).map((size, i) => ({ tag: `part ${i + 1}`, size }));
    const replyError = () => Promise.reject(new Error(`Invalid Form Body: components[0].content "${FILENAME}" is too long`));

    const key = await offerSplit(dm.user);
    const { editReply, followUp } = await pressSplit(dm.user, key, { editReply: replyError, followUp: replyError });

    expect(dm.send, 'existing behaviour: both groups are still posted after the first reply fails').toHaveBeenCalledTimes(2);
    expect([editReply.mock.calls.length, followUp.mock.calls.length], 'setup: the first result went to editReply and the second to followUp, and both failed').toEqual([1, 1]);
    const warned = consoleLines().filter((l) => l.startsWith('warn: Split result reply failed'));
    expect(
      warned,
      `each failed result reply should still be logged as 'Split result reply failed' with the user id (${olive.id}); console calls: ${JSON.stringify(consoleLines())}`,
    ).toHaveLength(2);
    for (const line of warned) expect(line, "the 'Split result reply failed' line should include the user id").toContain(olive.id);
    expectNoFilenameInLogs('both result replies failed with an Error whose message quotes the filename');
  });

  it('logs no filename when the partial-split report cannot be delivered either way', async () => {
    const olive = await user(db, 'Olive');
    const dm = fakeDmUser(olive.id, {
      2: async () => {
        throw new Error(`Request to upload "${FILENAME}" failed`);
      },
    });
    dm.directMessage.mockRejectedValue(new Error(`Cannot send "${FILENAME}" to this user`));
    split.parts = sizesForGroups([1, 1]).map((size, i) => ({ tag: `part ${i + 1}`, size }));

    const key = await offerSplit(dm.user);
    await pressSplit(dm.user, key, { followUp: () => Promise.reject(new Error(`Unknown interaction for "${FILENAME}"`)) });

    expect(dm.directMessage, 'existing behaviour: when the follow-up fails, the partial report is sent as a DM instead').toHaveBeenCalledTimes(1);
    const lines = consoleLines();
    expect(
      [lines.some((l) => l.startsWith('error: Split stopped partway')), lines.some((l) => l.startsWith('warn: Partial split report failed'))],
      `the failed second post is logged as 'Split stopped partway' and the undeliverable report as 'Partial split report failed'; console calls: ${JSON.stringify(lines)}`,
    ).toEqual([true, true]);
    expectNoFilenameInLogs('the second post, the follow-up and the DM all failed with Errors whose messages quote the filename');
  });

  it('keeps the full "(part n of N)" suffix on a gone part of a long-named video, shortening only the name', async () => {
    const olive = await user(db, 'Olive');
    const longName = 'Lakeside Secret Summer Holiday Video From The Family Cabin Trip 2026.mp4';
    const earlierPart4 = await earlierUpload(olive.id, 'long part 4');
    const dm = fakeDmUser(olive.id, { 2: () => startDelete(db, olive.id, earlierPart4) });
    split.parts = sizesForGroups([3, 2, 4]).map((size, i) => ({ tag: `long part ${i + 1}`, size }));

    const key = await offerSplit(dm.user, longName);
    const { followUp } = await pressSplit(dm.user, key);

    const secondGroup = texts(followUp.mock.calls[0]?.[0] ?? null).join('\n');
    const goneLine = secondGroup.split('\n').find((l) => l.includes(GONE_REASON));
    const shape = /^- (.+) \\\(part 4 of 9\\\): (.+)$/.exec(goneLine ?? '');
    expect(
      shape,
      `the video "${longName}" (${longName.length} characters) was split into 9 parts and part 4 came back gone. Its line in ` +
        `the parts 4–5 result should be "- <name, shortened to at most 40 characters> \\(part 4 of 9\\): ${GONE_REASON}": ` +
        'only the name is shortened (as safe(name, 40) does today) and the markdown-escaped "(part 4 of 9)" suffix is kept in ' +
        `full, not cut off. Got line: ${JSON.stringify(goneLine)}; result text:\n${secondGroup}`,
    ).not.toBeNull();
    const [, name, reason] = shape!;
    expect(reason, 'the gone line ends with the gone reason').toBe(GONE_REASON);
    expect(name!.length, `the shortened name before the suffix ("${name}") is at most 40 characters`).toBeLessThanOrEqual(40);
    expect(name!.startsWith('Lakeside Secret Summer'), `the shortened name ("${name}") is the start of the video's name`).toBe(true);
  });

  it('lets the Split button be pressed again when its first group came back all gone and the next post failed', async () => {
    const olive = await user(db, 'Olive');
    // Part 1 repeats an earlier upload that's deleted just before it's filed, so the first group (part 1 alone) stores
    // nothing; the post of the second group (part 2) then fails. Nothing at all was stored.
    const earlierPart1 = await earlierUpload(olive.id, 'retry part 1');
    reuse.beforeReuse = () => startDelete(db, olive.id, earlierPart1);
    const dm = fakeDmUser(olive.id, {
      1: async () => {
        throw new Error('Discord is down');
      },
    });
    split.parts = sizesForGroups([1, 1]).map((size, i) => ({ tag: `retry part ${i + 1}`, size }));

    const key = await offerSplit(dm.user);
    await expect(
      pressSplit(dm.user, key),
      "first press: part 1 is gone and part 2's post fails, so nothing was stored and the error reaches the user (the handler rethrows it)",
    ).rejects.toThrow('Discord is down');
    expect(vi.mocked(splitVideo), 'setup: the first press split the video once').toHaveBeenCalledTimes(1);
    expect(await storedNames(olive.uploadsGalleryId), 'setup: no part of the video was stored by the first press').toEqual([]);

    // Discord is back. Pressing the same button again should redo the split, not say the button has expired.
    const second = pressSplit(dm.user, key);
    await expect(
      second,
      'second press of the same Split button: a group whose parts all came back gone stored nothing, so it must not mark the ' +
        'offer as used; with nothing stored, the button should still work and run the split again (not deny with "This button has expired")',
    ).resolves.toBeDefined();
    expect(vi.mocked(splitVideo), 'the second press runs the split again').toHaveBeenCalledTimes(2);
    expect(
      await storedNames(olive.uploadsGalleryId),
      "after the second press both parts are stored (part 1's earlier copy is deleted, so it's stored afresh)",
    ).toEqual(['Lakeside Secret 2026 (part 1 of 2)', 'Lakeside Secret 2026 (part 2 of 2)']);
  });
});
