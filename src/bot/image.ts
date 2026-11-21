import type { REST } from 'discord.js';
import { addTargets } from '../core/add.js';
import { countEntries, galleryEntry, imageGalleries, searchEntries } from '../core/browse.js';
import { removeEntry, renameEntry, setCaption } from '../core/entries.js';
import { deny } from '../core/errors.js';
import { requireAccess } from '../core/galleries.js';
import { cleanName } from '../core/names.js';
import { can, type GalleryAccess } from '../core/permissions.js';
import { db } from '../db/client.js';
import { deleteEverywhere } from './deletes.js';
import { command, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { plain, safe } from './ui.js';
import { cdnUrl, signedUrls } from './urls.js';
import { imageTargetsView } from './views/add.js';
import { captionForm, deleteConfirmView, doneView, entryView, ids, renameForm } from './views/image.js';

/** The image view for one gallery entry, with the actions this viewer may take. Callers check access first. */
export async function renderEntry(rest: REST, viewerId: string, access: GalleryAccess, imageId: string, notice?: string) {
  const entry = await galleryEntry(db, access.gallery.id, imageId);
  const [[url], galleries] = await Promise.all([signedUrls(rest, [cdnUrl(entry)]), imageGalleries(db, viewerId, imageId)]);
  return entryView({ access, entry, url: url!, viewerId, galleries, notice });
}

const viewable = (userId: string, galleryId: string) => requireAccess(db, userId, galleryId, can.view, '');

/** Autocomplete values point at one gallery entry, so the same name in two galleries stays two choices. */
const entryValue = (galleryId: string, imageId: string) => `${galleryId}:${imageId}`;
const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const ENTRY_VALUE = new RegExp(`^(${ULID}):(${ULID})$`);

export const image: Command = {
  data: command('image', 'Show a photo or video from any gallery you can open').addStringOption((o) =>
    o.setName('name').setDescription('Photo or video name').setRequired(true).setAutocomplete(true).setMaxLength(100),
  ),
  async run(interaction) {
    const userId = interaction.user.id;
    const raw = interaction.options.getString('name', true);
    const picked = raw.match(ENTRY_VALUE);
    // Typed without picking a suggestion: take the best match, as autocomplete would have listed it first.
    const target = picked ? { galleryId: picked[1]!, imageId: picked[2]! } : (await searchEntries(db, userId, raw.trim(), 1))[0];
    if (!target) deny(`No image called ${safe(raw, 80)} in your galleries.`);
    const access = await viewable(userId, target.galleryId);
    await interaction.editReply(await renderEntry(interaction.client.rest, userId, access, target.imageId));
  },
  async autocomplete(interaction) {
    const matches = await searchEntries(db, interaction.user.id, interaction.options.getFocused().trim());
    await interaction.respond(
      matches.map((m) => ({
        name: plain(`${m.galleryKind === 'uploads' ? 'My uploads' : m.galleryName} › ${m.name} · ${m.uploaderName}`),
        value: entryValue(m.galleryId, m.imageId),
      })),
    );
  },
};

/** View, Remove from gallery, Delete everywhere and its confirmation. Each edits the image message in place. */
const imageAction: ComponentHandler = {
  prefix: 'im',
  defer: 'update',
  async run(interaction, [action, galleryId, imageId]) {
    if (!galleryId || !imageId || !interaction.isButton()) return;
    const userId = interaction.user.id;
    const rest = interaction.client.rest;
    const access = await viewable(userId, galleryId);
    if (action === 'vw') {
      await interaction.editReply(await renderEntry(rest, userId, access, imageId));
    } else if (action === 'ad') {
      const entry = await galleryEntry(db, galleryId, imageId);
      if (!can.addImage(access, userId, entry.uploaderId)) deny('You can only add images you uploaded.');
      await interaction.editReply(imageTargetsView(galleryId, imageId, entry.name, await addTargets(db, userId, imageId)));
    } else if (action === 'rm') {
      const entry = await galleryEntry(db, galleryId, imageId);
      await removeEntry(db, userId, galleryId, imageId);
      await interaction.editReply(doneView(`Removed **${safe(entry.name)}** from **${safe(access.gallery.name)}**. It's still in its uploader's My uploads.`));
    } else if (action === 'dl') {
      const entry = await galleryEntry(db, galleryId, imageId);
      if (entry.uploaderId !== userId) deny('Only the person who uploaded this image can delete it.');
      await interaction.editReply(deleteConfirmView(galleryId, entry, await countEntries(db, imageId)));
    } else if (action === 'dx') {
      const entry = await galleryEntry(db, galleryId, imageId);
      const { queued } = await deleteEverywhere(rest, userId, imageId);
      const later = queued ? "\n-# It's hidden everywhere now; the stored file will be removed shortly." : '';
      await interaction.editReply(doneView(`Deleted **${safe(entry.name)}** everywhere.${later}`));
    }
  },
};

/** Rename and Edit caption open a form prefilled with the current value. */
const openImageForm: ComponentHandler = {
  prefix: 'imf',
  defer: 'form',
  async run(interaction, [action, galleryId, imageId]) {
    if (!galleryId || !imageId || !interaction.isButton()) return;
    const userId = interaction.user.id;
    const access = await viewable(userId, galleryId);
    const entry = await galleryEntry(db, galleryId, imageId);
    if (!can.editEntry(access, userId, entry.uploaderId)) deny('Only the person who uploaded this image can change it.');
    if (action === 'rn') await interaction.showModal(renameForm(galleryId, entry, access.gallery.kind === 'uploads'));
    else if (action === 'cp') await interaction.showModal(captionForm(galleryId, entry));
  },
};

const submitImageForm: ModalHandler = {
  prefix: 'imf',
  defer: 'update',
  async run(interaction, [action, galleryId, imageId]) {
    if (!galleryId || !imageId) return;
    const userId = interaction.user.id;
    const value = interaction.fields.getTextInputValue(ids.field);
    let notice: string;
    if (action === 'rn') {
      const { name } = await renameEntry(db, userId, galleryId, imageId, value);
      notice = name === cleanName(value) ? 'Renamed.' : `Renamed to **${safe(name)}** (that name was taken here).`;
    } else if (action === 'cp') {
      const { caption } = await setCaption(db, userId, galleryId, imageId, value);
      notice = caption ? 'Caption updated.' : 'Caption removed.';
    } else {
      return;
    }
    const access = await viewable(userId, galleryId);
    await interaction.editReply(await renderEntry(interaction.client.rest, userId, access, imageId, `-# ${notice}`));
  },
};

export const imageComponents: ComponentHandler[] = [imageAction, openImageForm];
export const imageModals: ModalHandler[] = [submitImageForm];
