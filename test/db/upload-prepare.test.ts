/*
 * The `upload.prepare` log line of /upload (spec "per-step memory logging for photo preparation", section 5): one line
 * per source that was downloaded and reached prepareMedia, with the RSS change after each prepare step, the memory
 * split, and for a JPEG a size-only summary of its structure. Drives storeUpload with a fake interaction whose DM is
 * the storage, downloads served from memory, and the test database.
 */
import { Collection, type ModalSubmitInteraction, type User } from 'discord.js';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { describeJpegStructure } from '../../src/media/strip.js';
import { captureEvents, expectedMb, type LoggedEvent } from '../log-capture.js';
import { phoneJpeg, phonePng, uprightPng } from '../media/fixtures.js';
import { user, useTestDb } from './helpers.js';

// src/db/client.ts connects to DATABASE_URL when imported; point the bot code at the test database instead.
vi.mock('../../src/db/client.js', async () => {
  const { connect } = await import('../../src/db/connect.js');
  const { TEST_DATABASE_URL } = await import('./url.js');
  return connect(TEST_DATABASE_URL);
});

/** Downloads come from this map (by URL); a URL not in it fails like a Discord download that couldn't be fetched. */
const bodies = new Map<string, Buffer>();
vi.mock('../../src/media/download.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/media/download.js')>();
  const { Rejected } = await import('../../src/media/prepare.js');
  return {
    ...actual,
    download: vi.fn(async (url: string) => {
      const body = bodies.get(url);
      if (!body) throw new Rejected("couldn't be downloaded from Discord");
      return body;
    }),
  };
});

// The avatar emoji refresh after an upload would fetch the avatar from Discord; these tests don't need it.
vi.mock('../../src/core/users.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/users.js')>();
  return { ...actual, needsAvatarEmoji: vi.fn(async () => false) };
});

const { storeUpload } = await import('../../src/bot/upload.js');
type Source = import('../../src/bot/upload.js').Source;
const client = await import('../../src/db/client.js');
afterAll(() => client.sql.end());

const db = useTestDb();

/** Text that must never appear in any log line: it is only ever part of the source filenames. */
const SECRET = 'Uncle-Bobs-Private-Lake';

const MEMORY_KEYS = ['rssMb', 'availMb', 'heapTotalMb', 'rssAnonMb', 'rssFileMb'];
const PREPARE_KEYS = ['evt', 'ext', 'bytes', 'outcome', 'prepareMs', ...MEMORY_KEYS, 'rssStepsMb'];
const STRUCTURE_KEYS = ['exifKb', 'xmpKb', 'app2Kb', 'mpfImages', 'trailerKb'];

const box = (type: string, ...body: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + Buffer.concat(body).length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, ...body]);
};
/** Stripping succeeds but verification rejects it (no image in the container): reaches strip and verify, not extract. */
const EMPTY_HEIC = Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0mif1heic', 'latin1')), box('meta', Buffer.alloc(4))]);
const NOT_MEDIA = Buffer.from('%PDF-1.7 not an image');

let jpeg: Buffer;
let png: Buffer;

beforeAll(async () => {
  const upright = await uprightPng();
  [jpeg, png] = await Promise.all([phoneJpeg(upright, 6), phonePng(upright)]);
});

/** A Discord user whose DM is the storage: every storage message is answered like Discord would. */
function fakeDmUser(id: string): User {
  let seq = 0;
  const send = vi.fn(async (payload: { files: { attachment: Buffer; name: string }[] }) => {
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
      fetch: vi.fn(async () => ({ id: messageId, channelId: `${id}-dm`, attachments: new Collection() })),
    };
    return message;
  });
  return { id, createDM: vi.fn(async () => ({ send })) } as unknown as User;
}

function fakeInteraction(discordUser: User) {
  const editReply = vi.fn(async () => {});
  const interaction = {
    user: discordUser,
    client: { guilds: { cache: new Collection() } },
    createdTimestamp: Date.now(),
    attachmentSizeLimit: 25 * 1024 * 1024,
    editReply,
  } as unknown as ModalSubmitInteraction;
  return { interaction, editReply };
}

/** Serves `body` at a fresh URL and returns the source for it. */
function source(name: string, body: Buffer | null, contentType: string): Source {
  const url = `https://cdn.example/attachments/${bodies.size + 1}`;
  if (body) bodies.set(url, body);
  return { name, url, size: body?.length ?? 1234, contentType };
}

async function upload(files: Source[]) {
  const olive = await user(db, 'Olive');
  const { interaction, editReply } = fakeInteraction(fakeDmUser(olive.id));
  await storeUpload(interaction, { files, galleryIds: [], caption: '', shown: 'dm', again: 'Run `/upload` again' });
  return { editReply };
}

function expectStepsShape(e: LoggedEvent, label: string, steps: string[]) {
  const value = (e.rssStepsMb ?? null) as Record<string, unknown> | null;
  expect(value !== null && typeof value === 'object', `${label}: rssStepsMb is an object (got ${JSON.stringify(value)})`).toBe(true);
  expect(Object.keys(value ?? {}), `${label}: rssStepsMb lists the prepare steps reached, in order: ${steps.join(', ') || '(none)'}`).toEqual(steps);
  for (const [step, mb] of Object.entries(value ?? {})) {
    expect(typeof mb === 'number' && Number.isFinite(mb), `${label}: rssStepsMb.${step} is a finite number (got ${String(mb)})`).toBe(true);
    expect(Math.round((mb as number) * 10) / 10, `${label}: rssStepsMb.${step} (${String(mb)}) is MiB rounded to one decimal`).toBe(mb);
  }
}

function expectMemoryFields(e: LoggedEvent, label: string) {
  expect(typeof e.rssMb, `${label}: rssMb is a number`).toBe('number');
  expect(e.availMb === null || typeof e.availMb === 'number', `${label}: availMb is a number or null (got ${String(e.availMb)})`).toBe(true);
  expect(typeof e.heapTotalMb, `${label}: heapTotalMb is a number`).toBe('number');
  for (const key of ['rssAnonMb', 'rssFileMb']) {
    expect(e[key] === null || typeof e[key] === 'number', `${label}: ${key} is a number or null (got ${String(e[key])})`).toBe(true);
  }
  expect(typeof e.prepareMs === 'number' && (e.prepareMs as number) >= 0, `${label}: prepareMs is a non-negative number (got ${String(e.prepareMs)})`).toBe(true);
}

describe('/upload upload.prepare log', () => {
  let log: ReturnType<typeof captureEvents>;

  beforeEach(() => {
    bodies.clear();
    log = captureEvents();
  });

  afterEach(() => {
    log.restore();
  });

  it('logs one upload.prepare per downloaded source, in order, with ext, size, outcome, memory and the steps reached', async () => {
    const { editReply } = await upload([
      source(`${SECRET} 1.JPG`, jpeg, 'image/jpeg'),
      source(`${SECRET} 2.png`, png, 'image/png'),
      source(`${SECRET} 3.heic`, EMPTY_HEIC, 'image/heic'),
      source(`${SECRET} 4.jpg`, null, 'image/jpeg'), // the download fails: never reaches prepareMedia
    ]);
    expect(editReply, 'storeUpload replied once with the result').toHaveBeenCalledTimes(1);

    const events = log.named('upload.prepare');
    expect(
      events.map((e) => ({ ext: e.ext, outcome: e.outcome })),
      'three sources were downloaded, so three upload.prepare lines in source order: jpg ok, png ok, heic rejected; none for the failed download',
    ).toEqual([
      { ext: 'jpg', outcome: 'ok' },
      { ext: 'png', outcome: 'ok' },
      { ext: 'heic', outcome: 'rejected' },
    ]);
    const [jpegLine, pngLine, heicLine] = events as [LoggedEvent, LoggedEvent, LoggedEvent];

    expect(Object.keys(jpegLine), 'the JPEG line has evt, ext, bytes, outcome, prepareMs, rssMb, availMb, heapTotalMb, rssAnonMb, rssFileMb, rssStepsMb, jpeg in that order').toEqual([
      ...PREPARE_KEYS,
      'jpeg',
    ]);
    expect(jpegLine.bytes, `the JPEG line's bytes is the original size in MiB to one decimal (${expectedMb(jpeg.length)})`).toBe(expectedMb(jpeg.length));
    expectMemoryFields(jpegLine, 'JPEG upload.prepare');
    expectStepsShape(jpegLine, 'JPEG upload.prepare', ['strip', 'verify', 'extract']);
    const structure = jpegLine.jpeg as Record<string, unknown>;
    expect(Object.keys(structure ?? {}), 'the JPEG line\'s jpeg has exifKb, xmpKb, app2Kb, mpfImages, trailerKb in that order').toEqual(STRUCTURE_KEYS);
    expect(structure, 'the JPEG line\'s jpeg is describeJpegStructure() of the downloaded original').toEqual(describeJpegStructure(jpeg));

    expect(Object.keys(pngLine), 'the PNG line has the same fields in the same order, without jpeg').toEqual(PREPARE_KEYS);
    expect(pngLine.bytes, `the PNG line's bytes is the original size in MiB (${expectedMb(png.length)})`).toBe(expectedMb(png.length));
    expectMemoryFields(pngLine, 'PNG upload.prepare');
    expectStepsShape(pngLine, 'PNG upload.prepare', ['strip', 'verify', 'extract']);

    expect(Object.keys(heicLine), 'the rejected HEIC line has the same fields in the same order, without jpeg').toEqual(PREPARE_KEYS);
    expectMemoryFields(heicLine, 'rejected HEIC upload.prepare');
    expectStepsShape(heicLine, 'HEIC rejected for leftover metadata', ['strip', 'verify']);

    for (const line of log.raw()) {
      expect(line.includes(SECRET), `no console.log line contains the source filename text "${SECRET}" (line: ${line.slice(0, 160)})`).toBe(false);
    }
  });

  it("logs an unsupported file as outcome 'rejected' with ext 'other', no prepare steps and no jpeg", async () => {
    await upload([source(`${SECRET}.pdf`, NOT_MEDIA, 'application/pdf')]);

    const events = log.named('upload.prepare');
    expect(events, 'the one downloaded (unsupported) source logs one upload.prepare').toHaveLength(1);
    const [line] = events as [LoggedEvent];
    expect(line, "the PDF logs ext 'other' (never the name), outcome 'rejected'").toMatchObject({ ext: 'other', outcome: 'rejected', bytes: expectedMb(NOT_MEDIA.length) });
    expect('jpeg' in line, 'the unsupported file has no jpeg field').toBe(false);
    expect(Object.keys((line.rssStepsMb ?? {}) as object), 'prepareMedia reached no step for unsupported bytes, so rssStepsMb lists none').toEqual([]);
    expectMemoryFields(line, 'unsupported upload.prepare');
    for (const raw of log.raw()) {
      expect(raw.includes(SECRET), `no console.log line contains the source filename text (line: ${raw.slice(0, 160)})`).toBe(false);
    }
  });
});
