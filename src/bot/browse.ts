import type { REST } from 'discord.js';
import { galleryEntry, galleryPage, isSort, type Sort } from '../core/browse.js';
import { requireAccess } from '../core/galleries.js';
import { can, type GalleryAccess } from '../core/permissions.js';
import { db } from '../db/client.js';
import type { ComponentHandler, ModalHandler } from './handlers.js';
import { cdnUrl, signedUrls } from './urls.js';
import { galleryView, ids, jumpForm } from './views/galleries.js';
import { entryView } from './views/image.js';

const DEFAULT_SORT: Sort = 'newest';

/** Renders one page of a gallery, then warms the URL cache for the next page in the background. */
export async function renderGallery(
  rest: REST,
  access: GalleryAccess,
  { page = 1, sort = DEFAULT_SORT, notice }: { page?: number; sort?: Sort; notice?: string } = {},
) {
  const loaded = await galleryPage(db, access.gallery.id, page, sort);
  const urls = await signedUrls(rest, loaded.entries.map(cdnUrl));
  if (loaded.page < loaded.pages) {
    galleryPage(db, access.gallery.id, loaded.page + 1, sort)
      .then((next) => signedUrls(rest, next.entries.map(cdnUrl)))
      .catch((error) => console.warn('Prefetching the next page failed', error));
  }
  return galleryView({ access, page: loaded, sort, urls, notice });
}

const viewable = (userId: string, galleryId: string) => requireAccess(db, userId, galleryId, can.view, '');

/** ◀, ▶ and ⇅. Every press re-checks access and re-reads the page, so the view is never stale. */
const turnPage: ComponentHandler = {
  prefix: 'g',
  defer: 'update',
  async run(interaction, [galleryId, , page, , sort]) {
    if (!galleryId || !isSort(sort)) return;
    const access = await viewable(interaction.user.id, galleryId);
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { page: Number(page), sort }));
  },
};

const openJumpForm: ComponentHandler = {
  prefix: 'gj',
  defer: 'form',
  async run(interaction, [galleryId, sort]) {
    if (!galleryId || !isSort(sort) || !interaction.isButton()) return;
    await viewable(interaction.user.id, galleryId);
    await interaction.showModal(jumpForm(galleryId, sort));
  },
};

const jumpToPage: ModalHandler = {
  prefix: 'gj',
  defer: 'update',
  async run(interaction, [galleryId, sort]) {
    if (!galleryId || !isSort(sort)) return;
    const access = await viewable(interaction.user.id, galleryId);
    const page = Number.parseInt(interaction.fields.getTextInputValue('page'), 10);
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { page, sort }));
  },
};

/** "Image details…": opens the picked image privately, whoever is looking at the gallery. */
const showDetails: ComponentHandler = {
  prefix: 'gd',
  defer: 'reply',
  async run(interaction, [galleryId]) {
    if (!galleryId || !interaction.isStringSelectMenu()) return;
    const access = await viewable(interaction.user.id, galleryId);
    const entry = await galleryEntry(db, galleryId, interaction.values[0]!);
    const [url] = await signedUrls(interaction.client.rest, [cdnUrl(entry)]);
    await interaction.editReply(entryView(access, entry, url!, interaction.user.id));
  },
};

export const browseComponents: ComponentHandler[] = [turnPage, openJumpForm, showDetails];
export const browseModals: ModalHandler[] = [jumpToPage];
