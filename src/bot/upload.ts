import {
  AttachmentFlags, DiscordAPIError, InteractionContextType, MessageFlags, RESTJSONErrorCodes, SnowflakeUtil,
  type Attachment, type ChatInputCommandInteraction, type Client, type Message, type MessageComponentInteraction,
  type ModalSubmitInteraction, type PartialMessage, type User,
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
import { clearAvatarEmoji, needsAvatarEmoji, setAvatarEmoji } from '../core/users.js';
import { db } from '../db/client.js';
import { prepareImage, Rejected, splitRepeats, type PreparedImage } from '../media/prepare.js';
import { command, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { refreshPostsShowing } from './posts.js';
import { plural } from './ui.js';
import {
  formatSize, ids, namedView, namingForm, nothingUploadedView, uploadForm, uploadResultView, type UploadSummary,
} from './views/upload.js';

/**
 * Per-file upload limit for the bot's DMs: Discord's 25 MiB message cap (SPEC §8). The limit in an interaction
 * describes the channel it came from, which may be a boosted server, so it's only used in the bot's DM.
 */
const DEFAULT_SIZE_LIMIT = 25 * 1024 * 1024;

const SCAN_FLAGS =
  AttachmentFlags.ContainsExplicitContent | AttachmentFlags.ContainsGoreContent | AttachmentFlags.ContainsSelfHarmContent;

const storageSizeLimit = (interaction: { context: InteractionContextType | null; attachmentSizeLimit: number }) =>
  interaction.context === InteractionContextType.BotDM ? interaction.attachmentSizeLimit : DEFAULT_SIZE_LIMIT;

export const upload: Command = {
  data: command('upload', 'Upload images to My uploads and your galleries').addStringOption((o) =>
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
  console.info(`/upload in context ${interaction.context}: attachment_size_limit ${interaction.attachmentSizeLimit}`);
  await interaction.showModal(uploadForm(targets, preselect, storageSizeLimit(interaction)));
}

/** Bounds a download, body included, so a stalled one can't hold up the upload queue. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

type Ready = { id: string; source: Attachment; prepared: PreparedImage };

async function prepareAll(files: Attachment[], sizeLimit: number) {
  const ready: Ready[] = [];
  const rejected: UploadSummary['rejected'] = [];
  const tooBig = (bytes: number) => `${formatSize(bytes)}, over the ${formatSize(sizeLimit)} limit for your DMs`;
  for (const source of files) {
    if (source.size > sizeLimit) {
      console.info('Upload over the size limit', { reported: source.size, limit: sizeLimit, type: source.contentType });
      rejected.push({ filename: source.name, reason: tooBig(source.size) });
      continue;
    }
    try {
      const original = await download(source.url);
      const prepared = await prepareImage(original, { maxBytes: sizeLimit });
      if (prepared.data.length > sizeLimit) {
        console.info('Upload over the size limit after cleaning', { original: original.length, stored: prepared.data.length, limit: sizeLimit });
        rejected.push({ filename: source.name, reason: tooBig(prepared.data.length) });
      } else ready.push({ id: newImageId(), source, prepared });
    } catch (error) {
      if (!(error instanceof Rejected)) console.error('Preparing upload failed', source.name, error);
      rejected.push({ filename: source.name, reason: error instanceof Rejected ? error.message : "couldn't be processed" });
    }
  }
  const { unique, repeats } = splitRepeats(ready, (r) => r.prepared.sha256);
  for (const { item, first } of repeats) {
    rejected.push({ filename: item.source.name, reason: `the same photo as file ${files.indexOf(first.source) + 1}`, repeat: true });
  }
  return { ready: unique, rejected };
}

/**
 * Text on each storage message. The spoilered `gimg:v1 u=<uploaderId>` tag, with the image IDs in the filenames, lets the
 * index be rebuilt by scanning storage; a rebuild matches the tag anywhere in the message.
 */
export const storageNote = (uploaderId: string, count: number) =>
  `-# ${plural(count, 'image')} uploaded with /upload\n\n` +
  `-# This hidden tag lets the bot rebuild your galleries if its database is lost: ||gimg:v1 u=${uploaderId}||`;

async function postToDm(user: User, ready: Ready[]): Promise<Message> {
  try {
    const dm = await user.createDM();
    return await dm.send({
      content: storageNote(user.id, ready.length),
      files: ready.map((r) => ({ attachment: r.prepared.data, name: `${r.id}.${r.prepared.ext}` })),
      flags: MessageFlags.SuppressNotifications,
      allowedMentions: { parse: [] },
      // discord.js retries a send that times out, which can succeed on Discord's side each time; with an enforced
      // nonce Discord returns the first message instead of posting the files again.
      nonce: SnowflakeUtil.generate().toString(),
      enforceNonce: true,
    });
  } catch (error) {
    if (error instanceof DiscordAPIError) {
      if (error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
          error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds) {
        deny("I can't send you DMs, which is where your uploads are stored. Allow DMs from this app, or share a server with it, then try again.");
      }
      if (error.code === RESTJSONErrorCodes.RequestEntityTooLarge || error.status === 413) {
        deny('Those files are too large for your DMs. Try fewer or smaller files.');
      }
    }
    throw error;
  }
}

const selectValues = (interaction: ModalSubmitInteraction, id: string) =>
  interaction.fields.fields.has(id) ? [...interaction.fields.getStringSelectValues(id)] : [];

/** Uploads run one at a time: each holds up to ten 25 MiB files in memory until posted, on a 512 MB machine (fly.toml). */
const oneUploadAtATime = serial();
/** Longest an upload waits in the queue, leaving time to finish within the 15-minute interaction token (SPEC §8). */
const MAX_QUEUE_WAIT_MS = 10 * 60_000;

const submitUpload: ModalHandler = {
  prefix: ids.form,
  async run(interaction) {
    const { user } = interaction;
    const galleryIds = selectValues(interaction, ids.galleries);
    const accesses = await requireUploadTargets(db, user.id, galleryIds);
    const files = [...interaction.fields.getUploadedFiles(ids.files, true).values()];
    await oneUploadAtATime(async () => {
      if (Date.now() - interaction.createdTimestamp > MAX_QUEUE_WAIT_MS) {
        deny('The bot was busy with other uploads for too long, so nothing was uploaded. Try again.');
      }
      const { ready, rejected } = await prepareAll(files, storageSizeLimit(interaction));
      if (!ready.length) {
        await interaction.editReply(nothingUploadedView(rejected));
        return;
      }

      const message = await postToDm(user, ready);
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
          storageGuildId: null,
          messageId: message.id,
          images,
          galleryIds: accesses.map((a) => a.gallery.id),
          caption: interaction.fields.getTextInputValue(ids.caption),
        });
      } catch (error) {
        // Files nobody can find through the bot shouldn't stay in storage.
        await message.delete().catch(() => {});
        throw error;
      }
      // A scan update that arrived before the rows existed matched nothing, so re-read the flags now they do.
      message
        .fetch()
        .then(onStorageMessageUpdate)
        .catch((error) => console.warn('Scan flag reconcile failed', message.id, error));

      const urls = ready.map((r) => stored.get(`${r.id}.${r.prepared.ext}`)!.url);
      await interaction.editReply(
        uploadResultView({
          messageId: message.id,
          images: recorded.uploads.map((p, i) => ({ name: p.name, url: urls[i]! })),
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
    await interaction.editReply(namedView(named.map((n) => ({ ...n, position: positions.get(n.imageId)! }))));
  },
};

export const uploadComponents: ComponentHandler[] = [openNamingForm];
export const uploadModals: ModalHandler[] = [submitUpload, submitNames];

const EMOJI_DELETE_GRACE_MS = 10_000;
const emojiRefreshes = new Map<string, Promise<void>>();

/**
 * Makes the `u_<userId>` app emoji used to show who uploaded what. Runs after uploads, never while viewing, because
 * emoji routes are tightly rate limited. One refresh per user at a time, so concurrent uploads can't each create an
 * emoji and orphan one of them.
 */
function refreshAvatarEmoji(client: Client, user: User): Promise<void> {
  const running = emojiRefreshes.get(user.id);
  if (running) return running;
  const refresh = replaceAvatarEmoji(client, user).finally(() => emojiRefreshes.delete(user.id));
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
  for (const e of old.values()) await e.delete();
  const emoji = await emojis.create({ attachment: png, name });
  await setAvatarEmoji(db, user.id, emoji.id, avatar);
}

/** Discord can finish content scanning after the message is sent, and reports it as an edit. */
export async function onStorageMessageUpdate(message: Message | PartialMessage): Promise<void> {
  if (!message.channel.isDMBased() || !message.attachments.size) return;
  const flagged = await updateScanFlags(
    db,
    { channelId: message.channelId, messageId: message.id },
    message.attachments.map((a) => ({ attachmentId: a.id, scanFlags: a.flags.bitfield & SCAN_FLAGS })),
  );
  if (flagged.length) await refreshPostsShowing(flagged);
}
