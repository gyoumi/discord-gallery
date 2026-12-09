/*
 * storeReady (src/bot/upload.ts) against the test database, with a fake user whose DM is the storage.
 *
 * Return shape these tests expect (the spec left it open; chosen here as a discriminated union on `status`):
 *   type StoreResult =
 *     | { status: 'stored'; messageId: string; place: Place;
 *         images: { name: string; url: string; mime: string }[];      // fresh files only, upload order
 *         galleries: string[]; differs: { gallery: string; image: number; name: string }[];
 *         repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped: string[]; gone: Gone[] }
 *     | { status: 'allRepeats'; repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped: string[]; gone: Gone[] }  // nothing posted
 *   type Gone = { id: string; filename: string }
 *     // an own repeat whose original was deleted after the repeat lookup: not in `repeats`, shown as not uploaded
 *   type Repeat = { id: string; filename: string; name: string; addedTo: string[] }
 *     // id: the Ready.id passed in (the web page maps it to its staged item); filename: source.name; name: global name
 *   type AlreadyIn = { gallery: string; name: string; by: string; byYou: boolean }
 *     // by: display name of whoever added the existing entry; byYou: that person is the uploader
 * UploadSummary (the views' input) is StoreResult & { rejected; splits }.
 */
import { createHash } from 'node:crypto';
import { Collection, type Client, type User } from 'discord.js';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { startDelete } from '../../src/core/deletes.js';
import { createGallery } from '../../src/core/galleries.js';
import { invite, respondToInvite } from '../../src/core/sharing.js';
import { newImageId, requireUploadTargets } from '../../src/core/uploads.js';
import { galleryImages, images } from '../../src/db/schema.js';
import { user, useTestDb } from './helpers.js';

// src/db/client.ts connects to DATABASE_URL when imported; point the bot code at the test database instead.
vi.mock('../../src/db/client.js', async () => {
  const { connect } = await import('../../src/db/connect.js');
  const { TEST_DATABASE_URL } = await import('./url.js');
  return connect(TEST_DATABASE_URL);
});

const { storeReady } = await import('../../src/bot/upload.js');
type Ready = import('../../src/bot/upload.js').Ready;
type Destination = import('../../src/bot/upload.js').Destination;
const client = await import('../../src/db/client.js');
afterAll(() => client.sql.end());

const db = useTestDb();

const sha = (tag: string) => createHash('sha256').update(tag).digest('hex');

/** A prepared file whose stored bytes are identified by `tag`: equal tags mean the same photo. */
const ready = (filename: string, tag: string): Ready => ({
  id: newImageId(),
  source: { name: filename, url: '' },
  prepared: {
    data: Buffer.from(tag),
    ext: 'jpg',
    mime: 'image/jpeg',
    sha256: sha(tag),
    meta: { takenAt: null, takenAtOffset: null, lat: null, lon: null, orientation: 1 },
  },
});

const DM: Destination = { storage: { kind: 'dm' }, place: { kind: 'dm' }, sizeLimit: 25 * 1024 * 1024 };
const noClient = {} as Client;

type Payload = { content: string; files: { attachment: Buffer; name: string }[] };

/** A Discord user whose DM channel records every storage message it's sent and answers like Discord would. */
function fakeUser(id: string) {
  const sent: Payload[] = [];
  let failure: Error | null = null;
  /** Runs while a storage message is being posted, i.e. after storeReady's repeat lookup and before its reuse step. */
  let duringSend: (() => Promise<unknown>) | null = null;
  let seq = 0;
  const send = vi.fn(async (payload: Payload) => {
    if (failure) throw failure;
    if (duringSend) await duringSend();
    sent.push(payload);
    seq += 1;
    const messageId = `${id}-msg-${seq}`;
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
  const discordUser = { id, createDM: vi.fn(async () => ({ send })) } as unknown as User;
  return {
    user: discordUser,
    sent,
    send,
    failWith(error: Error) {
      failure = error;
    },
    whileSending(fn: () => Promise<unknown>) {
      duringSend = fn;
    },
  };
}

/** Olive owns Kyoto (Max is a member) and Osaka (only Olive). */
async function scene() {
  const olive = await user(db, 'Olive');
  const max = await user(db, 'Max');
  const kyoto = await createGallery(db, olive.id, 'Kyoto');
  const osaka = await createGallery(db, olive.id, 'Osaka');
  await invite(db, olive.id, kyoto.id, { id: max.id, displayName: 'Max', avatarHash: null });
  await respondToInvite(db, max.id, kyoto.id, true);
  return { olive, max, kyoto, osaka, oliveDm: fakeUser(olive.id), maxDm: fakeUser(max.id) };
}

async function entries(galleryId: string) {
  const rows = await db
    .select({ imageId: galleryImages.imageId, name: galleryImages.name, caption: galleryImages.caption })
    .from(galleryImages)
    .where(eq(galleryImages.galleryId, galleryId));
  return new Map(rows.map((r) => [r.imageId, { name: r.name, caption: r.caption }]));
}

const imageCount = async () => (await db.select({ id: images.id }).from(images)).length;

describe('storeReady with files already uploaded', () => {
  it('never posts a repeat: only the fresh file goes to storage, and the repeat is filed by reference', async () => {
    const { olive, kyoto, oliveDm } = await scene();
    const first = ready('Temple.jpg', 'temple');
    await storeReady(noClient, oliveDm.user, DM, [], [first], '');
    expect(oliveDm.sent, 'setup: the first upload of Temple.jpg posts one storage message').toHaveLength(1);

    const again = ready('again.jpg', 'temple');
    const fresh = ready('new.jpg', 'new');
    const accesses = await requireUploadTargets(db, olive.id, [kyoto.id]);
    const result = await storeReady(noClient, oliveDm.user, DM, accesses, [again, fresh], 'Caption');

    expect(oliveDm.sent, 'uploading [again.jpg (same bytes as Temple.jpg), new.jpg] posts exactly one more storage message').toHaveLength(2);
    expect(
      oliveDm.sent[1]!.files.map((f) => f.name),
      `the second storage message should hold only new.jpg (${fresh.id}.jpg), never the repeat again.jpg (${again.id}.jpg)`,
    ).toEqual([`${fresh.id}.jpg`]);
    expect(oliveDm.sent[1]!.content, "the storage note counts only the posted file: '1 file stored'").toContain('1 file stored');

    expect(result, "result for [repeat again.jpg, fresh new.jpg] into Kyoto: status 'stored' with only new.jpg in images, plus a repeats entry for again.jpg").toEqual({
      status: 'stored',
      messageId: `${olive.id}-msg-2`,
      place: { kind: 'dm' },
      images: [{ name: 'new', url: `https://cdn.example/${fresh.id}.jpg`, mime: 'image/jpeg' }],
      galleries: ['Kyoto'],
      differs: [],
      repeats: [{ id: again.id, filename: 'again.jpg', name: 'Temple', addedTo: ['Kyoto'] }],
      alreadyIn: [],
      skipped: [],
      gone: [],
    });
    expect((await entries(kyoto.id)).get(first.id), "the existing Temple image is filed in Kyoto under 'Temple' with the new upload's caption").toEqual({
      name: 'Temple',
      caption: 'Caption',
    });
  });

  it('posts nothing when every file is a repeat, and files the existing images', async () => {
    const { olive, kyoto, oliveDm } = await scene();
    const first = ready('Temple.jpg', 'temple');
    await storeReady(noClient, oliveDm.user, DM, [], [first], '');
    const before = await imageCount();

    const again = ready('again.jpg', 'temple');
    const accesses = await requireUploadTargets(db, olive.id, [kyoto.id]);
    const result = await storeReady(noClient, oliveDm.user, DM, accesses, [again], 'Again');

    expect(oliveDm.send, 'uploading only again.jpg (same bytes as the earlier Temple.jpg) must not post anything to Discord').toHaveBeenCalledTimes(1);
    expect(result, "an all-repeat upload returns { status: 'allRepeats', repeats, alreadyIn, skipped } with no messageId or images").toEqual({
      status: 'allRepeats',
      repeats: [{ id: again.id, filename: 'again.jpg', name: 'Temple', addedTo: ['Kyoto'] }],
      alreadyIn: [],
      skipped: [],
      gone: [],
    });
    expect(await imageCount(), 'no images rows are added for a repeat').toBe(before);
    expect((await entries(kyoto.id)).get(first.id), "Temple is filed in Kyoto with caption 'Again'").toEqual({ name: 'Temple', caption: 'Again' });
  });

  it('reports files skipped because a gallery already had the same content, saying when that was the uploader', async () => {
    const { olive, max, kyoto, osaka, oliveDm, maxDm } = await scene();
    await storeReady(noClient, maxDm.user, DM, await requireUploadTargets(db, max.id, [kyoto.id]), [ready('max.jpg', 'shared')], '');
    const temple = ready('Temple.jpg', 'temple');
    await storeReady(noClient, oliveDm.user, DM, await requireUploadTargets(db, olive.id, [kyoto.id]), [temple], '');

    const again = ready('again.jpg', 'temple');
    const copy = ready('copy.jpg', 'shared');
    const fresh = ready('new.jpg', 'new');
    const accesses = await requireUploadTargets(db, olive.id, [kyoto.id, osaka.id]);
    const result = await storeReady(noClient, oliveDm.user, DM, accesses, [again, copy, fresh], '');

    expect(
      oliveDm.sent.at(-1)!.files.map((f) => f.name),
      'of [again.jpg (own repeat), copy.jpg (same as Max’s Kyoto photo), new.jpg] only copy.jpg and new.jpg are posted',
    ).toEqual([`${copy.id}.jpg`, `${fresh.id}.jpg`]);
    if (result.status !== 'stored') throw new Error(`expected status 'stored' when two of three files are fresh, got ${JSON.stringify(result)}`);
    expect(result.images.map((i) => i.name), 'images lists only the two fresh files').toEqual(['copy', 'new']);
    expect(result.galleries, 'Kyoto (new.jpg was placed) and Osaka are listed as galleries the stored files are in').toEqual(['Kyoto', 'Osaka']);
    expect(result.repeats, 'again.jpg is reported as a repeat of Temple, newly added to Osaka only (Kyoto already has it)').toEqual([
      { id: again.id, filename: 'again.jpg', name: 'Temple', addedTo: ['Osaka'] },
    ]);
    expect(result.alreadyIn, 'two Kyoto skips: copy (Max added that content) and Temple (Olive added it herself)').toHaveLength(2);
    expect(result.alreadyIn, "copy is already in Kyoto, added by Max (byYou false)").toContainEqual({ gallery: 'Kyoto', name: 'copy', by: 'Max', byYou: false });
    expect(result.alreadyIn, 'Temple is already in Kyoto, added by Olive, the uploader (byYou true)').toContainEqual({
      gallery: 'Kyoto',
      name: 'Temple',
      by: 'Olive',
      byYou: true,
    });
    const inKyoto = await entries(kyoto.id);
    expect([inKyoto.has(copy.id), inKyoto.has(fresh.id)], 'Kyoto gets new.jpg but not copy.jpg: [copy in Kyoto, new in Kyoto]').toEqual([false, true]);
    expect((await entries(osaka.id)).has(temple.id), 'Temple is filed in Osaka').toBe(true);
  });

  it('files no repeats when posting the fresh files fails', async () => {
    const { olive, kyoto, oliveDm } = await scene();
    const first = ready('Temple.jpg', 'temple');
    await storeReady(noClient, oliveDm.user, DM, [], [first], '');
    oliveDm.failWith(new Error('Discord is down'));

    const accesses = await requireUploadTargets(db, olive.id, [kyoto.id]);
    await expect(
      storeReady(noClient, oliveDm.user, DM, accesses, [ready('again.jpg', 'temple'), ready('new.jpg', 'new')], ''),
      'storeReady rethrows the posting error',
    ).rejects.toThrow('Discord is down');
    expect((await entries(kyoto.id)).has(first.id), 'the repeat of Temple must not be filed in Kyoto when posting the fresh file failed').toBe(false);
  });

  // Two identical parts of a split video are both repeats of the same earlier image, filed in one storeReady call.
  it('reports one placement for two repeats of the same earlier image: addedTo on the first repeat only', async () => {
    const { olive, kyoto, oliveDm } = await scene();
    const first = ready('Temple.jpg', 'temple');
    await storeReady(noClient, oliveDm.user, DM, [], [first], '');

    const one = ready('again 1.jpg', 'temple');
    const two = ready('again 2.jpg', 'temple');
    const accesses = await requireUploadTargets(db, olive.id, [kyoto.id]);
    const result = await storeReady(noClient, oliveDm.user, DM, accesses, [one, two], '');

    expect(
      result,
      "storing [again 1.jpg, again 2.jpg], both the same bytes as the earlier Temple.jpg, into Kyoto: nothing is posted ('allRepeats'); " +
        "both are listed as repeats of 'Temple' in input order, but Temple is placed in Kyoto once, so only the first repeat says " +
        "addedTo ['Kyoto'] and the second says addedTo [] (otherwise the result shows 'added to Kyoto' twice for one placement)",
    ).toEqual({
      status: 'allRepeats',
      repeats: [
        { id: one.id, filename: 'again 1.jpg', name: 'Temple', addedTo: ['Kyoto'] },
        { id: two.id, filename: 'again 2.jpg', name: 'Temple', addedTo: [] },
      ],
      alreadyIn: [],
      skipped: [],
      gone: [],
    });
    expect([...(await entries(kyoto.id)).keys()], 'Kyoto holds exactly one entry, for the earlier Temple image').toEqual([first.id]);
  });

  it('reports a repeat whose original was deleted during the upload as gone, not as already uploaded', async () => {
    const { olive, kyoto, oliveDm } = await scene();
    const first = ready('Temple.jpg', 'temple');
    await storeReady(noClient, oliveDm.user, DM, [], [first], '');
    // The original is deleted after storeReady looked up repeats, while the fresh file is being posted.
    oliveDm.whileSending(() => startDelete(db, olive.id, first.id));

    const again = ready('again.jpg', 'temple');
    const fresh = ready('new.jpg', 'new');
    const accesses = await requireUploadTargets(db, olive.id, [kyoto.id]);
    const result = await storeReady(noClient, oliveDm.user, DM, accesses, [again, fresh], '');

    expect(oliveDm.sent.at(-1)!.files.map((f) => f.name), 'only new.jpg is posted; the gone repeat is not reposted in the same attempt').toEqual([`${fresh.id}.jpg`]);
    if (result.status !== 'stored') throw new Error(`expected status 'stored' (new.jpg was stored), got ${JSON.stringify(result)}`);
    expect(
      { repeats: result.repeats, gone: result.gone },
      "again.jpg's original (Temple) was deleted between the repeat lookup and the reuse: it must be in `gone` as { id, filename }, not in `repeats`",
    ).toEqual({ repeats: [], gone: [{ id: again.id, filename: 'again.jpg' }] });
    expect(result.images.map((i) => i.name), 'new.jpg is still stored').toEqual(['new']);
    expect((await entries(kyoto.id)).has(first.id), 'the deleted Temple image is not filed in Kyoto').toBe(false);
  });
});
