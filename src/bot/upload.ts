import {
  AttachmentFlags, DiscordAPIError, InteractionContextType, MessageFlags, RESTJSONErrorCodes, SnowflakeUtil,
  type ChatInputCommandInteraction, type Client, type Message, type MessageComponentInteraction,
  type MessageContextMenuCommandInteraction, type ModalSubmitInteraction, type PartialMessage, type User,
} from 'discord.js';
import sharp from 'sharp';
import { setTimeout as sleep } from 'node:timers/promises';
import { deny } from '../core/errors.js';
import { getAccess } from '../core/galleries.js';
import { can } from '../core/permissions.js';
import { serial } from '../core/serial.js';
import {
  nameUpload, newImageId, recordUpload, requireUploadTargets, updateScanFlags, uploadBatch, uploadTargets,
  type PostedImage,
} from '../core/uploads.js';
import { forgetMessages } from '../core/integrity.js';
import { getStorage, type Storage } from '../core/storage.js';
import { clearAvatarEmoji, leastRecentEmojiUser, needsAvatarEmoji, setAvatarEmoji } from '../core/users.js';
import { db } from '../db/client.js';
import { download } from '../media/download.js';
import { prepareMedia, Rejected, type PreparedImage } from '../media/prepare.js';
import { command, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { storageMessageGone } from './integrity.js';
import { refreshPostsShowing } from './posts.js';
import { checkStorageChannel, placeOf } from './storage.js';
import { plural } from './ui.js';
import {
  formatSize, ids, namedView, namingForm, nothingUploadedView, uploadForm, uploadResultView, type UploadSummary,
} from './views/upload.js';
import {
  DEFAULT_SIZE_LIMIT, MAX_UPLOAD_BYTES, placeKey, roomForNextFile, serverSizeLimit, shortPlace, type Place,
} from './views/storage.js';

const SCAN_FLAGS =
  AttachmentFlags.ContainsExplicitContent | AttachmentFlags.ContainsGoreContent | AttachmentFlags.ContainsSelfHarmContent;

type Destination = { storage: Storage; place: Place; sizeLimit: number };

/**
 * Where the user's uploads go and the largest file that fits there. The limit in an interaction describes the channel
 * it came from, so it's only used for DM storage when run in the bot's DM; a server's comes from its boost level.
 */
export async function destination(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction | MessageContextMenuCommandInteraction | ModalSubmitInteraction,
): Promise<Destination> {
  const storage = await getStorage(db, interaction.user.id);
  const sizeLimit =
    storage.kind === 'channel'
      ? serverSizeLimit(interaction.client.guilds.cache.get(storage.guildId)?.premiumTier ?? 0)
      : interaction.context === InteractionContextType.BotDM
        ? interaction.attachmentSizeLimit
        : DEFAULT_SIZE_LIMIT;
  return { storage, place: placeOf(interaction.client, storage), sizeLimit };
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

type Ready = { id: string; source: Source; prepared: PreparedImage };

async function prepareAll(files: Source[], { place, sizeLimit }: Destination) {
  const ready: Ready[] = [];
  const rejected: UploadSummary['rejected'] = [];
  const tooBig = (bytes: number) => `${formatSize(bytes)}, over the ${formatSize(sizeLimit)} limit for ${shortPlace(place)}`;
  const overTotal = `over the ${formatSize(MAX_UPLOAD_BYTES)} total for one upload; upload it separately`;
  let held = 0;
  for (const source of files) {
    if (source.size !== undefined && source.size > sizeLimit) {
      console.info('Upload over the size limit', { reported: source.size, limit: sizeLimit, type: source.contentType });
      rejected.push({ filename: source.name, reason: tooBig(source.size) });
      continue;
    }
    const room = roomForNextFile(held, sizeLimit);
    if (room === 0 || (source.size !== undefined && source.size > room)) {
      rejected.push({ filename: source.name, reason: overTotal });
      continue;
    }
    try {
      const original = await download(source.url, room, room < sizeLimit ? overTotal : `over the ${formatSize(sizeLimit)} limit for ${shortPlace(place)}`);
      const prepared = await prepareMedia(original, { maxBytes: sizeLimit });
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
      if (!(error instanceof Rejected)) console.error('Preparing upload failed', source.name, error);
      rejected.push({ filename: source.name, reason: error instanceof Rejected ? error.message : "couldn't be processed" });
    }
  }
  return { ready, rejected };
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

/** Uploads run one at a time: each holds up to ten 25 MiB files in memory until posted, on a 512 MB machine (fly.toml). */
const oneUploadAtATime = serial();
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
export async function storeUpload(interaction: ModalSubmitInteraction, { files, galleryIds, caption, shown, again }: UploadRequest) {
  const { user } = interaction;
  const accesses = await requireUploadTargets(db, user.id, galleryIds);
  await oneUploadAtATime(async () => {
    if (Date.now() - interaction.createdTimestamp > MAX_QUEUE_WAIT_MS) {
      deny('The bot was busy with other uploads for too long, so nothing was uploaded. Try again.');
    }
    const unchangedDestination = async () => {
      const dest = await destination(interaction);
      if (placeKey(dest.place) !== shown) {
        deny(`Your storage changed to ${shortPlace(dest.place)} after this form opened, so nothing was uploaded. ${again} to save there.`);
      }
      return dest;
    };
    const { ready, rejected } = await prepareAll(files, await unchangedDestination());
    if (!ready.length) {
      await interaction.editReply(nothingUploadedView(rejected));
      return;
    }
    // Preparing can take minutes, and the storage may have been changed meanwhile.
    const dest = await unchangedDestination();

    const message = await postToStorage(interaction.client, user, dest, ready);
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
        galleryIds: accesses.map((a) => a.gallery.id),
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
        else console.warn('Scan flag reconcile failed', message.id, error);
      })
      .catch((error) => console.warn('Forgetting a deleted upload failed', message.id, error));

    const urls = ready.map((r) => stored.get(`${r.id}.${r.prepared.ext}`)!.url);
    await interaction.editReply(
      uploadResultView({
        messageId: message.id,
        place: dest.place,
        images: recorded.uploads.map((p, i) => ({ name: p.name, url: urls[i]!, mime: ready[i]!.prepared.mime })),
        galleries: recorded.galleries.map((g) => g.name),
        differs: recorded.galleries.flatMap((g) =>
          g.placed.flatMap((p, i) => (p.name !== recorded.uploads[i]!.name ? [{ gallery: g.name, image: i, name: p.name }] : [])),
        ),
        rejected,
        skipped: recorded.skipped,
      }),
    );
    refreshAvatarEmoji(interaction.client, user).catch((error) => console.warn('Avatar emoji failed', user.id, error));
  });
}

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

export const uploadComponents: ComponentHandler[] = [openNamingForm];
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
function refreshAvatarEmoji(client: Client, user: User): Promise<void> {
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
