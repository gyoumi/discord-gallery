import { DiscordAPIError, MessageFlags, RESTJSONErrorCodes, type MessageComponentInteraction } from 'discord.js';
import { galleryEntry, isSort } from '../core/browse.js';
import { Denied } from '../core/errors.js';
import type { GalleryAccess } from '../core/permissions.js';
import { closePost, livePost, postDetails, postsShowing, publishPost, requirePostable } from '../core/posts.js';
import { db } from '../db/client.js';
import { describeError } from '../ops/log.js';
import { renderGallery, uploaderFilter, type RenderOptions } from './browse.js';
import { ephemeral, type ComponentHandler } from './handlers.js';
import { renderEntry } from './image.js';
import { container, text, view, type View } from './ui.js';
import { cdnUrl, signedUrls } from './urls.js';
import { publicEntryView } from './views/image.js';

/** Shown when Discord turned the post private, which servers that don't allow external apps to post publicly do. */
const POSTED_PRIVATELY =
  "This server doesn't let apps you've added post for everyone, so only you can see that post. " +
  'Ask a server admin to add PhotoGallery, or post it in a DM or group chat instead.';

type RenderPost = (access: GalleryAccess, posterName: string) => Promise<View>;

/**
 * The bot may not be in a post's channel, so it edits posts through interaction tokens, which expire 15 minutes after
 * each press. Scanning usually finishes seconds after an upload, so a post made before then is still editable.
 */
const EDIT_WINDOW_MS = 14 * 60 * 1000;
const editable = new Map<string, { until: number; refresh: () => Promise<unknown> }>();
const editing = new Map<string, Promise<unknown>>();
/** Bumped before each refresh looks for posts, so a post drawn before a flag change but registered after can tell. */
let flagChanges = 0;

/** Renders and edits of one posted message run one at a time, so an older render can't land over a newer one. */
function inOrder<T>(messageId: string, task: () => Promise<T>): Promise<T> {
  const run = (editing.get(messageId) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  editing.set(messageId, tail);
  void tail.then(() => {
    if (editing.get(messageId) === tail) editing.delete(messageId);
  });
  return run;
}

/** Lets `refreshPostsShowing` re-render a post through the interaction that last drew it, while its token lasts. */
function keepEditable(messageId: string, render: RenderPost, edit: (payload: View) => Promise<unknown>) {
  const now = Date.now();
  for (const [id, e] of editable) if (e.until <= now) editable.delete(id);
  const refresh = async () => {
    const { access, posterName } = await livePost(db, messageId);
    await edit(await render(access, posterName));
  };
  editable.set(messageId, { until: now + EDIT_WINDOW_MS, refresh });
}

function refresh(messageId: string): Promise<void> {
  return inOrder(messageId, async () => {
    const e = editable.get(messageId);
    if (e && e.until > Date.now()) await e.refresh();
  }).catch((error: unknown) => {
    if (!(error instanceof Denied)) console.warn('Refreshing a post failed', messageId, describeError(error));
  });
}

/** Re-renders recent posts showing images Discord flagged after they were posted, so the images become spoilered. */
export async function refreshPostsShowing(imageIds: string[]): Promise<void> {
  flagChanges++;
  for (const messageId of await postsShowing(db, imageIds)) await refresh(messageId);
}

/** View together, from the gallery view (`g`) or the image view (`i`): a public copy in the current channel. */
const postHere: ComponentHandler = {
  prefix: 'post',
  defer: 'update',
  async run(interaction, [kind, galleryId, a, b, c]) {
    if (!galleryId || !interaction.isButton()) return;
    const userId = interaction.user.id;
    const posterName = interaction.user.globalName ?? interaction.user.username;
    const access = await requirePostable(db, userId, galleryId);
    const rest = interaction.client.rest;
    let render: RenderPost;
    if (kind === 'g' && isSort(b)) {
      const page = Number(a);
      const uploaderId = uploaderFilter(c);
      render = (access, posterName) => renderGallery(rest, access, { page, sort: b, uploaderId, post: { posterName } });
    } else if (kind === 'i' && a) {
      render = async (access, posterName) => {
        const entry = await galleryEntry(db, access.gallery.id, a);
        const [url] = await signedUrls(rest, [cdnUrl(entry)]);
        const galleryName = access.gallery.kind === 'uploads' ? null : access.gallery.name;
        return publicEntryView({ entry, url: url!, galleryName, posterName, posted: true });
      };
    } else {
      return;
    }
    const changesBefore = flagChanges;
    const payload = await render(access, posterName);
    const message = await publishPost(
      db,
      { kind: kind === 'g' ? 'gallery' : 'image', galleryId, ...(kind === 'i' ? { imageId: a } : {}), postedBy: userId },
      () => interaction.followUp(payload),
      (messageId) => interaction.deleteReply(messageId),
    );
    keepEditable(message.id, render, (p) => interaction.editReply({ ...p, message: message.id }));
    if (flagChanges !== changesBefore) await refresh(message.id);
    if (message.flags.has(MessageFlags.Ephemeral)) await interaction.followUp(ephemeral(view(container(text(POSTED_PRIVATELY)))));
  },
};

/**
 * Redraws a posted gallery for everyone at this page, sort and member filter. The refresh after a scan flag reuses
 * the same view state, so a filtered post stays filtered.
 */
function browsePost(interaction: MessageComponentInteraction, view: Omit<RenderOptions, 'post' | 'notice'>) {
  const messageId = interaction.message.id;
  const render: RenderPost = (access, posterName) =>
    renderGallery(interaction.client.rest, access, { ...view, post: { posterName } });
  return inOrder(messageId, async () => {
    const { access, posterName } = await livePost(db, messageId);
    await interaction.editReply(await render(access, posterName));
    keepEditable(messageId, render, (p) => interaction.editReply(p));
  });
}

/**
 * ◀, ▶ and ⇅ on a posted gallery: anyone who can see it may browse, and the message changes for everyone.
 * `pg:{page}:{sort}` or `pg:{page}:{sort}:u:{uploaderId}`; the disabled indicator (`…:at`, `…:at:{uploaderId}`) does nothing.
 */
const turnPostPage: ComponentHandler = {
  prefix: 'pg',
  defer: 'update',
  async run(interaction, [page, sort, tag, uploaderId]) {
    if (tag === 'at' || !isSort(sort)) return;
    await browsePost(interaction, { page: Number(page), sort, uploaderId: tag === 'u' ? uploaderId : undefined });
  },
};

/** "Filter by member…" on a posted gallery: anyone may change it, like paging; back to page 1 with the same sort. */
const filterPost: ComponentHandler = {
  prefix: 'pf',
  defer: 'update',
  async run(interaction, [sort]) {
    if (!isSort(sort) || !interaction.isStringSelectMenu()) return;
    await browsePost(interaction, { page: 1, sort, uploaderId: interaction.values[0] });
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

export const postComponents: ComponentHandler[] = [postHere, turnPostPage, filterPost, detailsHandler, closePostHandler];
