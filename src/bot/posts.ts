import { DiscordAPIError, MessageFlags, RESTJSONErrorCodes } from 'discord.js';
import { galleryEntry, isSort } from '../core/browse.js';
import { closePost, livePost, postDetails, publishPost, requirePostable } from '../core/posts.js';
import { db } from '../db/client.js';
import { renderGallery } from './browse.js';
import { ephemeral, type ComponentHandler } from './handlers.js';
import { renderEntry } from './image.js';
import { container, text, view } from './ui.js';
import { cdnUrl, signedUrls } from './urls.js';
import { publicEntryView } from './views/image.js';

/** Shown when Discord turned the post private, which servers that don't allow external apps to post publicly do. */
const POSTED_PRIVATELY =
  "This server doesn't let apps you've added post for everyone, so only you can see that post. " +
  'Ask a server admin to add PhotoGallery, or post it in a DM or group chat instead.';

/** Post here, from the gallery view (`g`) or the image view (`i`): a public copy in the current channel. */
const postHere: ComponentHandler = {
  prefix: 'post',
  defer: 'update',
  async run(interaction, [kind, galleryId, a, b]) {
    if (!galleryId || !interaction.isButton()) return;
    const userId = interaction.user.id;
    const posterName = interaction.user.globalName ?? interaction.user.username;
    const access = await requirePostable(db, userId, galleryId);
    const rest = interaction.client.rest;
    let payload;
    if (kind === 'g' && isSort(b)) {
      payload = await renderGallery(rest, access, { page: Number(a), sort: b, post: { posterName } });
    } else if (kind === 'i' && a) {
      const entry = await galleryEntry(db, galleryId, a);
      const [url] = await signedUrls(rest, [cdnUrl(entry)]);
      const galleryName = access.gallery.kind === 'uploads' ? null : access.gallery.name;
      payload = publicEntryView({ entry, url: url!, galleryName, posterName, posted: true });
    } else {
      return;
    }
    const message = await publishPost(
      db,
      { kind: kind === 'g' ? 'gallery' : 'image', galleryId, ...(kind === 'i' ? { imageId: a } : {}), postedBy: userId },
      () => interaction.followUp(payload),
      (messageId) => interaction.deleteReply(messageId),
    );
    if (message.flags.has(MessageFlags.Ephemeral)) await interaction.followUp(ephemeral(view(container(text(POSTED_PRIVATELY)))));
  },
};

/** ◀, ▶ and ⇅ on a posted gallery: anyone who can see it may browse, and the message changes for everyone. */
const turnPostPage: ComponentHandler = {
  prefix: 'pg',
  defer: 'update',
  async run(interaction, [page, sort, at]) {
    if (at || !isSort(sort)) return;
    const { access, posterName } = await livePost(db, interaction.message.id);
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { page: Number(page), sort, post: { posterName } }));
  },
};

/** "Image details…" on a posted gallery: private to whoever picked it, with actions only for gallery members. */
const detailsHandler: ComponentHandler = {
  prefix: 'pd',
  defer: 'reply',
  async run(interaction) {
    if (!interaction.isStringSelectMenu()) return;
    const viewerId = interaction.user.id;
    const imageId = interaction.values[0]!;
    const rest = interaction.client.rest;
    const details = await postDetails(db, viewerId, interaction.message.id, imageId);
    if (details.member) {
      await interaction.editReply(await renderEntry(rest, viewerId, details.access, imageId));
      return;
    }
    const { entry, galleryName, posterName } = details;
    const [url] = await signedUrls(rest, [cdnUrl(entry)]);
    await interaction.editReply(publicEntryView({ entry, url: url!, galleryName, posterName, posted: false }));
  },
};

const closePostHandler: ComponentHandler = {
  prefix: 'px',
  defer: 'update',
  async run(interaction) {
    await closePost(db, interaction.user.id, interaction.message.id, async () => {
      await interaction.deleteReply().catch((error: unknown) => {
        if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage)) throw error;
      });
    });
  },
};

export const postComponents: ComponentHandler[] = [postHere, turnPostPage, detailsHandler, closePostHandler];
