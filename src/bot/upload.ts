import {
  AttachmentFlags, DiscordAPIError, InteractionContextType, MessageFlags, RESTJSONErrorCodes, SnowflakeUtil,
  type ChatInputCommandInteraction, type Client, type Message, type MessageComponentInteraction,
  type MessageContextMenuCommandInteraction, type ModalSubmitInteraction, type PartialMessage, type User,
} from 'discord.js';
import sharp from '../media/sharp.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { deny, Denied } from '../core/errors.js';
import { getAccess } from '../core/galleries.js';
import { defaultName, partName } from '../core/names.js';
import { can, type GalleryAccess } from '../core/permissions.js';
import { serial } from '../core/serial.js';
import {
  findOwnRepeats, nameUpload, newImageId, recordUpload, requireUploadTargets, reuseImages, updateScanFlags, uploadBatch,
  uploadTargets, type PostedImage, type ReusedImages,
} from '../core/uploads.js';
import { forgetMessages } from '../core/integrity.js';
import { getStorage, type Storage } from '../core/storage.js';
import { clearAvatarEmoji, leastRecentEmojiUser, needsAvatarEmoji, setAvatarEmoji } from '../core/users.js';
import { db } from '../db/client.js';
import { download, downloadToFile } from '../media/download.js';
import { prepareMedia, Rejected, type PreparedImage } from '../media/prepare.js';
import { batches, estimateParts, MAX_SPLIT_BYTES, splitVideo } from '../media/split.js';
import { describeJpegStructure } from '../media/strip.js';
import { describeError, logEvent, logExt } from '../ops/log.js';
import { mb, memorySnapshot, rssSteps } from '../ops/memory.js';
import { command, ephemeral, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { storageMessageGone } from './integrity.js';
import { refreshPostsShowing } from './posts.js';
import { checkStorageChannel, placeOf } from './storage.js';
import { plural, safe } from './ui.js';
import {
  formatSize, ids, MAX_FILES_PER_MESSAGE, namedView, namingForm, nothingUploadedView, uploadForm, uploadResultView, type AlreadyIn,
  type SplitOffer, type StoreResult, type UploadSummary,
} from './views/upload.js';
export { MAX_FILES_PER_MESSAGE };
import {
  DEFAULT_SIZE_LIMIT, MAX_UPLOAD_BYTES, placeKey, roomForNextFile, serverSizeLimit, shortPlace, type Place,
} from './views/storage.js';

const SCAN_FLAGS =
  AttachmentFlags.ContainsExplicitContent | AttachmentFlags.ContainsGoreContent | AttachmentFlags.ContainsSelfHarmContent;

export type Destination = { storage: Storage; place: Place; sizeLimit: number };

/** Where `userId`'s uploads go and the largest file that fits there, without interaction context. */
export async function destinationForUser(client: Client, userId: string): Promise<Destination> {
  const storage = await getStorage(db, userId);
  const sizeLimit =
    storage.kind === 'channel'
      ? serverSizeLimit(client.guilds.cache.get(storage.guildId)?.premiumTier ?? 0)
      : DEFAULT_SIZE_LIMIT;
  return { storage, place: placeOf(client, storage), sizeLimit };
}

/**
 * Where the user's uploads go and the largest file that fits there. The limit in an interaction describes the channel
 * it came from, so it's only used for DM storage when run in the bot's DM; a server's comes from its boost level.
 */
export async function destination(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction | MessageContextMenuCommandInteraction | ModalSubmitInteraction,
): Promise<Destination> {
  const dest = await destinationForUser(interaction.client, interaction.user.id);
  if (dest.storage.kind === 'dm' && interaction.context === InteractionContextType.BotDM) {
    return { ...dest, sizeLimit: Math.min(interaction.attachmentSizeLimit, DEFAULT_SIZE_LIMIT) };
  }
  return dest;
}

export const upload: Command = {
  data: command('upload', 'Upload photos and videos to My uploads and your galleries').addStringOption((o) =>
    o.setName('gallery').setDescription('Gallery to add them to').setAutocomplete(true),
  ),
  defer: 'form',
  run: (interaction) => openUploadForm(interaction, interaction.options.getString('gallery')),
  async autocomplete(interaction) {
    const targets = await uploadTargets(db, interaction.user.id, interaction.options.getFocused());
    await interaction.respond(targets.map((t) => ({ name: t.name, value: t.id })));
  },
};

/** The `/upload` form, with `preselect` ticked in its gallery list. Also opened by `/add`'s Upload new. */
export async function openUploadForm(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  preselect: string | null,
): Promise<void> {
  const userId = interaction.user.id;
  let targets: { id: string; name: string }[] = await uploadTargets(db, userId);
  if (preselect && !targets.some((t) => t.id === preselect)) {
    const access = await getAccess(db, userId, preselect);
    if (access?.gallery.kind === 'shared' && can.upload(access)) targets = [access.gallery, ...targets.slice(0, 24)];
  }
  const { place, sizeLimit } = await destination(interaction);
  await interaction.showModal(uploadForm(targets, preselect, sizeLimit, place));
}

/** A file to store: an uploaded attachment, or an image in a message. `size` is unknown for images shown from links. */
export type Source = { name: string; url: string; size?: number; contentType?: string | null };

/** `name` replaces the one made from the filename, for the parts of a split video. */
export type Ready = { id: string; source: Source; prepared: PreparedImage; name?: string };

/** `prepareMedia`, logging `upload.prepare` with the RSS change after each step. Sizes only: never the filename. */
async function prepareLogged(source: Source, original: Buffer, maxBytes: number): Promise<PreparedImage> {
  const memory = rssSteps();
  const started = performance.now();
  let outcome: 'ok' | 'rejected' = 'rejected';
  try {
    const prepared = await prepareMedia(original, { maxBytes, onStep: memory.mark });
    outcome = 'ok';
    return prepared;
  } finally {
    const prepareMs = Math.round(performance.now() - started);
    // Diagnostics only: a failure here must never replace the result or the original error.
    try {
      const { rssMb, availMb, heapTotalMb, rssAnonMb, rssFileMb } = memorySnapshot();
      logEvent('upload.prepare', {
        ext: logExt(source.name),
        bytes: mb(original.length),
        outcome,
        prepareMs,
        rssMb,
        availMb,
        heapTotalMb,
        rssAnonMb,
        rssFileMb,
        rssStepsMb: memory.steps,
        jpeg: describeJpegStructure(original) ?? undefined,
      });
    } catch {
      // Ignored.
    }
  }
}

async function prepareAll(files: Source[], { place, sizeLimit }: Destination) {
  const ready: Ready[] = [];
  const rejected: UploadSummary['rejected'] = [];
  /** Videos over the limit that could be split instead. */
  const oversized: Source[] = [];
  const tooBig = (bytes: number) => `${formatSize(bytes)}, over the ${formatSize(sizeLimit)} limit for ${shortPlace(place)}`;
  const overTotal = `over the ${formatSize(MAX_UPLOAD_BYTES)} total for one upload; upload it separately`;
  let held = 0;
  for (const source of files) {
    if (source.size !== undefined && source.size > sizeLimit) {
      console.info('Upload over the size limit', { reported: source.size, limit: sizeLimit, type: source.contentType });
      const video = source.contentType?.startsWith('video/') ?? false;
      const splittable = video && source.size <= MAX_SPLIT_BYTES;
      const unsplittable = video && !splittable ? `, and over the ${formatSize(MAX_SPLIT_BYTES)} the bot can split` : '';
      rejected.push({ filename: source.name, reason: tooBig(source.size) + unsplittable });
      if (splittable) oversized.push(source);
      continue;
    }
    const room = roomForNextFile(held, sizeLimit);
    if (room === 0 || (source.size !== undefined && source.size > room)) {
      rejected.push({ filename: source.name, reason: overTotal });
      continue;
    }
    try {
      const original = await download(source.url, room, room < sizeLimit ? overTotal : `over the ${formatSize(sizeLimit)} limit for ${shortPlace(place)}`);
      const prepared = await prepareLogged(source, original, sizeLimit);
      // Some phone pickers (Google Photos collections on Android) send one photo several times when several were picked.
      const first = ready.findIndex((r) => r.prepared.sha256 === prepared.sha256);
      if (first >= 0) {
        const same = prepared.mime.startsWith('video/') ? `the same video as file ${first + 1}` : `the same photo as image ${first + 1}`;
        rejected.push({ filename: source.name, reason: same, repeat: true });
      } else if (prepared.data.length > sizeLimit) {
        console.info('Upload over the size limit after cleaning', { original: original.length, stored: prepared.data.length, limit: sizeLimit });
        rejected.push({ filename: source.name, reason: tooBig(prepared.data.length) });
      } else if (prepared.data.length > room) {
        rejected.push({ filename: source.name, reason: overTotal });
      } else {
        held += prepared.data.length;
        ready.push({ id: newImageId(), source, prepared });
      }
    } catch (error) {
      // Never the filename or raw error: both can carry the file's name or metadata.
      if (!(error instanceof Rejected)) console.error('Preparing upload failed', logExt(source.name), describeError(error));
      rejected.push({ filename: source.name, reason: error instanceof Rejected ? error.message : "couldn't be processed" });
    }
  }
  return { ready, rejected, oversized };
}

/**
 * Text on each storage message. The spoilered `gimg:v1 u=<uploaderId>` tag, with the image IDs in the filenames, lets the
 * index be rebuilt by scanning storage; a rebuild matches the tag anywhere in the message.
 */
export const storageNote = (uploaderId: string, count: number) =>
  `-# ${plural(count, 'file')} stored for your galleries\n\n` +
  `-# This hidden tag lets the bot rebuild your galleries if its database is lost: ||gimg:v1 u=${uploaderId}||`;

const CHANGE_STORAGE = 'Pick another place with `/storage`, then try again.';

/** Posts the files to the user's storage. A channel is re-checked first: access can change after it was chosen. */
async function postToStorage(client: Client, user: User, { storage, place }: Destination, ready: Ready[]): Promise<Message> {
  const payload = {
    content: storageNote(user.id, ready.length),
    files: ready.map((r) => ({ attachment: r.prepared.data, name: `${r.id}.${r.prepared.ext}` })),
    flags: MessageFlags.SuppressNotifications,
    allowedMentions: { parse: [] },
    // discord.js retries a send that times out, which can succeed on Discord's side each time; with an enforced nonce
    // Discord returns the first message instead of posting the files again.
    nonce: SnowflakeUtil.generate().toString(),
    enforceNonce: true,
  } as const;
  try {
    if (storage.kind === 'dm') return await (await user.createDM()).send(payload);
    const check = await checkStorageChannel(client, storage.channelId, user.id);
    if (!check.ok) deny(`${check.reason} ${CHANGE_STORAGE}`);
    const channel = await client.channels.fetch(storage.channelId);
    if (!channel?.isSendable()) deny(`The bot can't post in <#${storage.channelId}>. ${CHANGE_STORAGE}`);
    return await channel.send(payload);
  } catch (error) {
    if (error instanceof DiscordAPIError) {
      if (error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
          error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds) {
        deny("I can't send you DMs, which is where your uploads are stored. Allow DMs from this app, or share a server with it, then try again.");
      }
      if (error.code === RESTJSONErrorCodes.MissingAccess || error.code === RESTJSONErrorCodes.MissingPermissions) {
        deny(`The bot can't post in ${shortPlace(place)} anymore. ${CHANGE_STORAGE}`);
      }
      if (error.code === RESTJSONErrorCodes.RequestEntityTooLarge || error.status === 413) {
        const total = ready.reduce((sum, r) => sum + r.prepared.data.length, 0);
        console.info(`Upload refused by Discord (${error.status} ${error.code}): ${ready.length} files, ${total} bytes in total`);
        deny(`Those files are too large for ${shortPlace(place)}. Try fewer or smaller files.`);
      }
    }
    throw error;
  }
}

export const selectValues = (interaction: ModalSubmitInteraction, id: string) =>
  interaction.fields.fields.has(id) ? [...interaction.fields.getStringSelectValues(id)] : [];

/** Uploads run one at a time: each holds up to `MAX_UPLOAD_BYTES` of files in memory until posted, on a 512 MB machine (fly.toml). */
export const oneUploadAtATime = serial();
/** Longest an upload waits in the queue, leaving time to finish within the 15-minute interaction token (SPEC §8). */
const MAX_QUEUE_WAIT_MS = 10 * 60_000;

const submitUpload: ModalHandler = {
  prefix: ids.form,
  async run(interaction, [shown = 'dm']) {
    await storeUpload(interaction, {
      files: [...interaction.fields.getUploadedFiles(ids.files, true).values()],
      galleryIds: selectValues(interaction, ids.galleries),
      caption: interaction.fields.getTextInputValue(ids.caption),
      shown,
      again: 'Run `/upload` again',
    });
  },
};

export type UploadRequest = {
  files: Source[];
  galleryIds: string[];
  caption: string;
  /** The storage the form showed (`placeKey`); nothing is stored if it has changed since. */
  shown: string;
  /** How to start over, for the storage-changed message: "Run `/upload` again". */
  again: string;
};

/**
 * Stores the files in the user's storage and records them in My uploads and the chosen galleries, then replies with
 * the result and its naming buttons. Runs in the upload queue.
 */
export async function storeUpload(interaction: ModalSubmitInteraction, request: UploadRequest) {
  const { user } = interaction;
  const { files, galleryIds, caption } = request;
  const accesses = await requireUploadTargets(db, user.id, galleryIds);
  await oneUploadAtATime(async () => {
    waitedTooLong(interaction);
    const dest = await unchangedDestination(interaction, request);
    const { ready, rejected, oversized } = await prepareAll(files, dest);
    const { files: _files, ...rest } = request;
    const splits = oversized.map((source) => offerSplit({ ...rest, userId: user.id, source }, dest.sizeLimit));
    if (!ready.length) {
      await interaction.editReply(nothingUploadedView(rejected, splits));
      return;
    }
    // Preparing can take minutes, and the storage may have been changed meanwhile.
    const stored = await storeReady(interaction.client, user, await unchangedDestination(interaction, request), accesses, ready, caption);
    await interaction.editReply(uploadResultView({ ...stored, rejected, splits }));
    refreshAvatarEmoji(interaction.client, user).catch((error) => console.warn('Avatar emoji failed', user.id, describeError(error)));
  });
}

function waitedTooLong(interaction: ModalSubmitInteraction | MessageComponentInteraction) {
  if (Date.now() - interaction.createdTimestamp > MAX_QUEUE_WAIT_MS) {
    deny('The bot was busy with other uploads for too long, so nothing was uploaded. Try again.');
  }
}

async function unchangedDestination(
  interaction: ModalSubmitInteraction | MessageComponentInteraction,
  { shown, again }: Pick<UploadRequest, 'shown' | 'again'>,
): Promise<Destination> {
  const dest = await destination(interaction);
  if (placeKey(dest.place) !== shown) {
    deny(`Your storage changed to ${shortPlace(dest.place)} after this form opened, so nothing was uploaded. ${again} to save there.`);
  }
  return dest;
}

/**
 * Stores prepared files: those the uploader already stored are filed into the chosen galleries instead of being posted
 * again; the rest are posted as one storage message and recorded in My uploads and the chosen galleries.
 * Runs in the caller's upload queue.
 */
export async function storeReady(
  client: Client,
  user: User,
  dest: Destination,
  accesses: GalleryAccess[],
  ready: Ready[],
  caption: string,
): Promise<StoreResult> {
  const galleryIds = accesses.map((a) => a.gallery.id);
  // Looked up before anything is posted, so a file the uploader already stored is never posted again.
  const own = await findOwnRepeats(db, user.id, ready.map((r) => r.prepared.sha256));
  const fresh = ready.filter((r) => !own.has(r.prepared.sha256));
  const repeated = ready.filter((r) => own.has(r.prepared.sha256));
  // Fresh files first: if storing them fails, the repeats haven't been filed anywhere yet.
  const stored = fresh.length ? await storeFresh(client, user, dest, galleryIds, fresh, caption) : null;
  const reuse: ReusedImages = repeated.length
    ? await reuseImages(db, {
        uploaderId: user.id,
        imageIds: repeated.map((r) => own.get(r.prepared.sha256)!.imageId),
        galleryIds,
        caption,
      })
    : { reused: [], alreadyIn: [], skipped: [], missing: [] };

  // A repeat whose earlier copy was deleted since the lookup is reported as not uploaded; it isn't posted this time.
  const missing = new Set(reuse.missing);
  const isGone = (r: Ready) => missing.has(own.get(r.prepared.sha256)!.imageId);
  const gone = repeated.filter(isGone).map((r) => ({ id: r.id, filename: r.source.name }));
  // `reused` is in input order, one per repeat not gone; paired by position, since identical files share an image id
  // and only the first of them reports where it was added.
  const repeats = repeated
    .filter((r) => !isGone(r))
    .map((r, i) => {
      const { name, addedTo } = reuse.reused[i]!;
      return { id: r.id, filename: r.source.name, name, addedTo };
    });
  const names = new Map(reuse.reused.map((r) => [r.imageId, r.name]));
  const alreadyIn: AlreadyIn[] = [
    ...(stored?.alreadyIn ?? []),
    ...reuse.alreadyIn.map((a) => ({ gallery: a.gallery, name: names.get(a.imageId)!, by: a.by, byYou: a.byId === user.id })),
  ];
  const skipped = [...new Set([...(stored?.skipped ?? []), ...reuse.skipped])];
  if (!stored) return { status: 'allRepeats', repeats, gone, alreadyIn, skipped };
  return { ...stored, status: 'stored', repeats, gone, alreadyIn, skipped };
}

/** Posts files new to the uploader as one storage message and records them in My uploads and the chosen galleries. */
async function storeFresh(client: Client, user: User, dest: Destination, galleryIds: string[], ready: Ready[], caption: string) {
  const message = await postToStorage(client, user, dest, ready);
  const stored = new Map(message.attachments.map((a) => [a.name, a]));
  const images: PostedImage[] = ready.map((r) => {
    const filename = `${r.id}.${r.prepared.ext}`;
    const attachment = stored.get(filename);
    if (!attachment) throw new Error(`Posted message ${message.id} is missing ${filename}`);
    const { meta } = r.prepared;
    return {
      id: r.id,
      attachmentId: attachment.id,
      filename,
      originalFilename: r.source.name,
      mime: r.prepared.mime,
      size: attachment.size,
      width: attachment.width,
      height: attachment.height,
      sha256: r.prepared.sha256,
      scanFlags: attachment.flags.bitfield & SCAN_FLAGS,
      takenAt: meta.takenAt,
      takenAtOffset: meta.takenAtOffset,
      gpsLat: meta.lat,
      gpsLon: meta.lon,
      ...(r.name ? { name: r.name } : {}),
    };
  });

  let recorded;
  try {
    recorded = await recordUpload(db, {
      uploaderId: user.id,
      storageChannelId: message.channelId,
      storageGuildId: dest.storage.kind === 'channel' ? dest.storage.guildId : null,
      messageId: message.id,
      images,
      galleryIds,
      caption,
    });
  } catch (error) {
    // Files nobody can find through the bot shouldn't stay in storage.
    await message.delete().catch(() => {});
    throw error;
  }
  // A scan update that arrived before the rows existed matched nothing, so re-read the flags now they do. A delete
  // that arrived before then matched nothing either, so a message that's gone by now is forgotten here.
  message
    .fetch()
    .then(onStorageMessageUpdate)
    .catch(async (error) => {
      if (storageMessageGone(error)) await forgetMessages(db, message.channelId, [message.id]);
      else console.warn('Scan flag reconcile failed', message.id, describeError(error));
    })
    .catch((error) => console.warn('Forgetting a deleted upload failed', message.id, describeError(error)));

  const urls = ready.map((r) => stored.get(`${r.id}.${r.prepared.ext}`)!.url);
  const indexOf = new Map(images.map((img, i) => [img.id, i]));
  const names = recorded.uploads.map((p) => p.name);
  return {
    messageId: message.id,
    place: dest.place,
    images: names.map((name, i) => ({ name, url: urls[i]!, mime: ready[i]!.prepared.mime })),
    galleries: recorded.galleries.map((g) => g.name),
    differs: recorded.galleries.flatMap((g) =>
      g.placed.flatMap((p) => {
        const i = indexOf.get(p.imageId)!;
        return p.name !== names[i] ? [{ gallery: g.name, image: i, name: p.name }] : [];
      }),
    ),
    alreadyIn: recorded.alreadyIn.map((a) => ({ gallery: a.gallery, name: names[a.image]!, by: a.by, byYou: a.byId === user.id })),
    skipped: recorded.skipped,
  };
}

/** What a Split button needs to store a video's parts as the upload it came from would have. */
type SplitRequest = Omit<UploadRequest, 'files'> & { userId: string; source: Source };
const splitRequests = new Map<string, SplitRequest & { expires: number }>();
/** Discord's links to uploaded files last about a day. */
const SPLIT_OFFER_MS = 60 * 60_000;

function offerSplit(request: SplitRequest, sizeLimit: number): SplitOffer {
  const key = randomBytes(9).toString('base64url');
  splitRequests.set(key, { ...request, expires: Date.now() + SPLIT_OFFER_MS });
  setTimeout(() => splitRequests.delete(key), SPLIT_OFFER_MS).unref();
  return { key, filename: request.source.name, parts: estimateParts(request.source.size!, sizeLimit) };
}

/** Ascending part numbers as "parts 1–3, 5 and 7–9" (runs of consecutive numbers as en-dash ranges), or "part 4". */
function partList(numbers: number[]): string {
  const runs: [number, number][] = [];
  for (const n of [...numbers].sort((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  const items = runs.map(([from, to]) => (from === to ? String(from) : `${from}–${to}`));
  const joined = items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? '');
  return `${items.length === 1 && runs[0]![0] === runs[0]![1] ? 'part' : 'parts'} ${joined}`;
}

/**
 * Downloads an oversized video to disk, cuts it into parts that fit the storage, and stores them like an upload. Parts
 * are posted at most ten and `MAX_UPLOAD_BYTES` at a time, so the bot never holds more in memory than an upload does;
 * each batch gets its own result. `onPosted` runs once a batch stores or files at least one part.
 */
async function storeSplit(interaction: MessageComponentInteraction, request: SplitRequest, onPosted: () => void) {
  const { user } = interaction;
  const accesses = await requireUploadTargets(db, user.id, request.galleryIds);
  await oneUploadAtATime(async () => {
    waitedTooLong(interaction);
    const { sizeLimit } = await unchangedDestination(interaction, request);
    const dir = await mkdtemp(join(tmpdir(), 'split-'));
    try {
      const input = join(dir, 'original');
      const split = await (async () => {
        await downloadToFile(request.source.url, input, MAX_SPLIT_BYTES, `is over the ${formatSize(MAX_SPLIT_BYTES)} the bot can split`);
        return splitVideo(input, dir, sizeLimit);
      })().catch((error) => {
        if (error instanceof Rejected) deny(`${safe(request.source.name, 40)} ${error.message}.`);
        throw error;
      });
      await rm(input);
      const base = defaultName(request.source.name, split.meta.takenAt);
      const groups = batches(split.parts.map((p) => p.size), MAX_FILES_PER_MESSAGE, MAX_UPLOAD_BYTES);
      // Part numbers (from 1) stored or filed so far; a part whose earlier copy was deleted meanwhile isn't.
      const stored: number[] = [];
      try {
        for (const [i, group] of groups.entries()) {
          // Splitting and posting take minutes, and the storage may have been changed meanwhile.
          const dest = await unchangedDestination(interaction, request);
          const ready: Ready[] = [];
          for (const p of group) {
            const part = split.parts[p]!;
            ready.push({
              id: newImageId(),
              source: request.source,
              name: partName(base, p + 1, split.parts.length),
              prepared: { data: await readFile(part.file), ext: split.ext, mime: split.mime, sha256: part.sha256, meta: split.meta },
            });
          }
          const done = await storeReady(interaction.client, user, dest, accesses, ready, request.caption);
          const gone = new Set(done.gone.map((g) => g.id));
          const storedBefore = stored.length;
          for (const [j, p] of group.entries()) if (!gone.has(ready[j]!.id)) stored.push(p + 1);
          // A gone part is named as the part, not as the video it was cut from.
          const partOf = new Map(group.map((p, j) => [ready[j]!.id, p + 1]));
          const named = {
            ...done,
            gone: done.gone.map((g) => ({ ...g, filename: base, part: { n: partOf.get(g.id)!, of: split.parts.length } })),
          };
          const result = uploadResultView({ ...named, rejected: [], splits: [] });
          // A group whose parts all came back gone stored nothing, so the Split button stays usable.
          if (stored.length > storedBefore) onPosted();
          // A reply can fail once the interaction's 15 minutes are up; the rest of the parts still need storing.
          await (i === 0 ? interaction.editReply(result) : interaction.followUp(ephemeral(result))).catch((error) =>
            console.warn('Split result reply failed', user.id, describeError(error)),
          );
        }
      } catch (error) {
        if (!stored.length) throw error;
        console.error('Split stopped partway', user.id, describeError(error));
        const why = error instanceof Denied ? error.message : 'Something went wrong storing the rest.';
        const total = split.parts.length;
        const missed = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !stored.includes(n));
        const content =
          `Stored ${partList(stored)} of ${total} of ${safe(request.source.name, 40)}; ` +
          `${partList(missed)} ${missed.length === 1 ? "wasn't" : "weren't"} stored. ${why}`;
        // After the interaction's 15 minutes a follow-up fails, so say it in a DM instead.
        await interaction
          .followUp({ content, flags: MessageFlags.Ephemeral })
          .catch(() => user.send({ content }))
          .catch((error) => console.warn('Partial split report failed', user.id, describeError(error)));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    refreshAvatarEmoji(interaction.client, user).catch((error) => console.warn('Avatar emoji failed', user.id, describeError(error)));
  });
}

const splitOversized: ComponentHandler = {
  prefix: 'sp',
  defer: 'reply',
  async run(interaction, [key]) {
    const request = key ? splitRequests.get(key) : undefined;
    if (!key || !request || request.userId !== interaction.user.id) {
      deny('This button has expired. Upload the video again to split it.');
    }
    // Taken at once, so pressing the button twice can't store the parts twice.
    splitRequests.delete(key);
    let posted = false;
    try {
      await storeSplit(interaction, request, () => {
        posted = true;
      });
    } finally {
      // Nothing stored (it failed, or every part's earlier copy was deleted meanwhile): put back for another try until
      // the offer's hour is up; the timer set when it was made still removes it.
      if (!posted && Date.now() < request.expires) splitRequests.set(key, request);
    }
  },
};

const openNamingForm: ComponentHandler = {
  prefix: 'nm',
  defer: 'form',
  async run(interaction, [messageId, startArg]) {
    const start = Number(startArg);
    if (!messageId || !Number.isInteger(start) || !interaction.isButton()) return;
    const batch = await uploadBatch(db, interaction.user.id, messageId);
    if (start >= batch.length) deny("Those images aren't available any more.");
    await interaction.showModal(namingForm(messageId, start, batch));
  },
};

const submitNames: ModalHandler = {
  prefix: 'nm',
  async run(interaction, [messageId]) {
    if (!messageId) return;
    const batch = await uploadBatch(db, interaction.user.id, messageId);
    const changes = batch.flatMap((img, position) => {
      if (!interaction.fields.fields.has(img.id)) return [];
      const name = interaction.fields.getTextInputValue(img.id).trim();
      return name && name !== img.name ? [{ imageId: img.id, name, position }] : [];
    });
    const named = await nameUpload(db, interaction.user.id, messageId, changes);
    const positions = new Map(changes.map((c) => [c.imageId, c.position]));
    await interaction.editReply(
      namedView(named.map((n) => ({ ...n, position: positions.get(n.imageId)!, mime: batch[positions.get(n.imageId)!]!.mime }))),
    );
  },
};

export const uploadComponents: ComponentHandler[] = [openNamingForm, splitOversized];
export const uploadModals: ModalHandler[] = [submitUpload, submitNames];

const EMOJI_DELETE_GRACE_MS = 10_000;
const emojiRefreshes = new Map<string, Promise<void>>();
/** Across users too, so a slot freed at the emoji cap is used by the refresh that freed it. */
const oneEmojiRefreshAtATime = serial();

/**
 * Makes the `u_<userId>` app emoji used to show who uploaded what. Runs after uploads, never while viewing, because
 * emoji routes are tightly rate limited. One refresh per user at a time, so concurrent uploads can't each create an
 * emoji and orphan one of them.
 */
export function refreshAvatarEmoji(client: Client, user: User): Promise<void> {
  const running = emojiRefreshes.get(user.id);
  if (running) return running;
  const refresh = oneEmojiRefreshAtATime(() => replaceAvatarEmoji(client, user)).finally(() => emojiRefreshes.delete(user.id));
  emojiRefreshes.set(user.id, refresh);
  return refresh;
}

async function replaceAvatarEmoji(client: Client, user: User): Promise<void> {
  if (!(await needsAvatarEmoji(db, user.id))) return;
  // Gateway updates mutate the cached User, so read the hash and URL together (same tick) and record that hash:
  // an avatar change mid-refresh then leaves the emoji marked stale rather than current.
  const avatar = user.avatar;
  const res = await fetch(user.displayAvatarURL({ extension: 'png', size: 128, forceStatic: true }));
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) {
    throw new Error(`avatar download failed: HTTP ${res.status} ${res.headers.get('content-type')}`);
  }
  const png = await sharp(Buffer.from(await res.arrayBuffer())).resize(128, 128).png().toBuffer();
  const name = `u_${user.id}`;
  const emojis = client.application!.emojis;
  const old = (await emojis.fetch()).filter((e) => e.name === name);
  // Discord rejects a whole message that uses a deleted emoji, so views must drop it before it goes. The wait lets
  // renders that read the old ID before it was cleared finish sending; this runs in the background after an upload.
  if (old.size) {
    await clearAvatarEmoji(db, user.id);
    await sleep(EMOJI_DELETE_GRACE_MS);
  }
  for (const e of old.values()) await e.delete().catch(ignoreUnknownEmoji);
  const emoji = await emojis.create({ attachment: png, name }).catch(async (error) => {
    if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.MaximumNumberOfEmojisReached)) throw error;
    await evictAvatarEmoji(client, user.id);
    return emojis.create({ attachment: png, name });
  });
  await setAvatarEmoji(db, user.id, emoji.id, avatar);
}

/** An emoji's replacement and its removal at the cap can both delete it; the second finds it gone. */
function ignoreUnknownEmoji(error: unknown): void {
  if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownEmoji)) throw error;
}

/** Makes room at Discord's 2,000 app emoji cap by removing the emoji of whoever has gone longest without uploading. */
async function evictAvatarEmoji(client: Client, exceptUserId: string): Promise<void> {
  // Clearing claims the emoji: another uploader's refresh may pick the same one, and whoever loses picks again.
  let oldest;
  do {
    oldest = await leastRecentEmojiUser(db, exceptUserId);
    if (!oldest) throw new Error('App emoji cap reached, with no avatar emoji to remove');
  } while (!(await clearAvatarEmoji(db, oldest.userId, oldest.emojiId)));
  await sleep(EMOJI_DELETE_GRACE_MS);
  await client.application!.emojis.delete(oldest.emojiId).catch(ignoreUnknownEmoji);
  console.info(`Removed the avatar emoji of ${oldest.userId} to stay under the app emoji cap`);
}

/** Discord can finish content scanning after the message is sent, and reports it as an edit, in DMs and channels alike. */
export async function onStorageMessageUpdate(message: Message | PartialMessage): Promise<void> {
  if (!message.attachments.size || (message.author && message.author.id !== message.client.user.id)) return;
  const flagged = await updateScanFlags(
    db,
    { channelId: message.channelId, messageId: message.id },
    message.attachments.map((a) => ({ attachmentId: a.id, scanFlags: a.flags.bitfield & SCAN_FLAGS })),
  );
  if (flagged.length) await refreshPostsShowing(flagged);
}
