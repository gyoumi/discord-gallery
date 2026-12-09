import type { REST } from 'discord.js';
import { galleryPage, galleryUploaders, isSort, type Sort } from '../core/browse.js';
import { requireAccess } from '../core/galleries.js';
import { can, type GalleryAccess } from '../core/permissions.js';
import { displayName } from '../core/users.js';
import { db } from '../db/client.js';
import { describeError } from '../ops/log.js';
import type { ComponentHandler, ModalHandler } from './handlers.js';
import { renderEntry } from './image.js';
import { cdnUrl, signedUrls } from './urls.js';
import { EVERYONE, galleryView, ids, jumpForm } from './views/galleries.js';

const DEFAULT_SORT: Sort = 'newest';

const SNOWFLAKE = /^\d{17,20}$/;
/** A member filter from a custom ID or a menu pick: an uploader's user ID, or nothing for Everyone and anything else. */
export const uploaderFilter = (value: string | undefined): string | undefined =>
  value && value !== EVERYONE && SNOWFLAKE.test(value) ? value : undefined;

export type RenderOptions = {
  page?: number;
  sort?: Sort;
  /** Only this member's entries. Ignored for My uploads. */
  uploaderId?: string;
  notice?: string;
  post?: { posterName: string };
};

/** Renders one page of a gallery, then warms the URL cache for the next page in the background. */
export async function renderGallery(
  rest: REST,
  access: GalleryAccess,
  { page = 1, sort = DEFAULT_SORT, uploaderId: wanted, notice, post }: RenderOptions = {},
) {
  const galleryId = access.gallery.id;
  const shared = access.gallery.kind === 'shared';
  const uploaderId = shared ? uploaderFilter(wanted) : undefined;
  const [loaded, uploaders] = await Promise.all([
    galleryPage(db, galleryId, page, sort, { uploaderId }),
    shared ? galleryUploaders(db, galleryId) : [],
  ]);
  const filter = uploaderId
    ? {
        userId: uploaderId,
        name: uploaders.find((u) => u.userId === uploaderId)?.name ?? (await displayName(db, uploaderId)) ?? 'this member',
      }
    : undefined;
  const urls = await signedUrls(rest, loaded.entries.map(cdnUrl));
  if (loaded.page < loaded.pages) {
    galleryPage(db, galleryId, loaded.page + 1, sort, { uploaderId })
      .then((next) => signedUrls(rest, next.entries.map(cdnUrl)))
      .catch((error) => console.warn('Prefetching the next page failed', describeError(error)));
  }
  return galleryView({ access, page: loaded, sort, urls, notice, post, uploaders, filter });
}

const viewable = (userId: string, galleryId: string) => requireAccess(db, userId, galleryId, can.view, '');

/** ◀, ▶ and ⇅. Every press re-checks access and re-reads the page, so the view is never stale. */
const turnPage: ComponentHandler = {
  prefix: 'g',
  defer: 'update',
  async run(interaction, [galleryId, , page, , sort, u, uploaderId]) {
    if (!galleryId || !isSort(sort)) return;
    const access = await viewable(interaction.user.id, galleryId);
    const filter = u === 'u' ? uploaderId : undefined;
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { page: Number(page), sort, uploaderId: filter }));
  },
};

const openJumpForm: ComponentHandler = {
  prefix: 'gj',
  defer: 'form',
  async run(interaction, [galleryId, sort, uploaderId]) {
    if (!galleryId || !isSort(sort) || !interaction.isButton()) return;
    await viewable(interaction.user.id, galleryId);
    await interaction.showModal(jumpForm(galleryId, sort, uploaderFilter(uploaderId)));
  },
};

const jumpToPage: ModalHandler = {
  prefix: 'gj',
  defer: 'update',
  async run(interaction, [galleryId, sort, uploaderId]) {
    if (!galleryId || !isSort(sort)) return;
    const access = await viewable(interaction.user.id, galleryId);
    const page = Number.parseInt(interaction.fields.getTextInputValue('page'), 10);
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { page, sort, uploaderId }));
  },
};

/** "Filter by member…": back to page 1 with the same sort. */
const filterByMember: ComponentHandler = {
  prefix: 'gf',
  defer: 'update',
  async run(interaction, [galleryId, sort]) {
    if (!galleryId || !isSort(sort) || !interaction.isStringSelectMenu()) return;
    const access = await viewable(interaction.user.id, galleryId);
    const uploaderId = interaction.values[0];
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { page: 1, sort, uploaderId }));
  },
};

/** "Image details…": opens the picked image privately, whoever is looking at the gallery. */
const showDetails: ComponentHandler = {
  prefix: 'gd',
  defer: 'reply',
  async run(interaction, [galleryId]) {
    if (!galleryId || !interaction.isStringSelectMenu()) return;
    const access = await viewable(interaction.user.id, galleryId);
    await interaction.editReply(await renderEntry(interaction.client.rest, interaction.user.id, access, interaction.values[0]!));
  },
};

export const browseComponents: ComponentHandler[] = [turnPage, openJumpForm, filterByMember, showDetails];
export const browseModals: ModalHandler[] = [jumpToPage];
