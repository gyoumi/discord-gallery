import { addedBatch, addFromUploads, nameAdded, uploadsGalleryId } from '../core/add.js';
import { galleryPage } from '../core/browse.js';
import { deny } from '../core/errors.js';
import { requireAccess } from '../core/galleries.js';
import { can } from '../core/permissions.js';
import { uploadTargets } from '../core/uploads.js';
import { db } from '../db/client.js';
import { openBatchUpload } from './batch.js';
import { command, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { renderEntry } from './image.js';
import { pickOption, ULID } from './pick.js';
import { safe } from './ui.js';
import { openUploadForm } from './upload.js';
import { cdnUrl, signedUrls } from './urls.js';
import { addedView, addNamingForm, addStartView, pickerView } from './views/add.js';
import { galleryChoiceList } from './views/sharing.js';
import { NAMES_PER_FORM } from './views/upload.js';

/** A shared gallery the user is in. My uploads already holds everything they've uploaded. */
export async function addTarget(userId: string, galleryId: string) {
  const access = await requireAccess(db, userId, galleryId, can.upload, "You can't add to that gallery.");
  if (access.gallery.kind !== 'shared') deny('Everything you upload is already in My uploads.');
  return { id: access.gallery.id, name: access.gallery.name };
}

export const add: Command = {
  data: command('add', 'Add images to a gallery').addStringOption((o) =>
    o.setName('gallery').setDescription('Gallery to add to').setRequired(true).setAutocomplete(true),
  ),
  async run(interaction) {
    const userId = interaction.user.id;
    const raw = interaction.options.getString('gallery', true);
    // Typed text can look like a gallery ID, so it only counts as one when no gallery is called that (see `pickOption`).
    const byId = ULID.test(raw) ? (await uploadTargets(db, userId, '', Infinity)).find((g) => g.id === raw) : undefined;
    const { id: galleryId } = pickOption(raw, byId, await uploadTargets(db, userId, raw.trim(), Infinity), (g) => g.id, {
      missing: "You're not in a gallery called {name}.",
      ambiguous: 'More than one gallery matches {name}.',
    });
    await interaction.editReply(addStartView(await addTarget(userId, galleryId)));
  },
  async autocomplete(interaction) {
    const targets = await uploadTargets(db, interaction.user.id, interaction.options.getFocused());
    await interaction.respond(galleryChoiceList(targets));
  },
};

const uploadNew: ComponentHandler = {
  prefix: 'au',
  defer: 'form',
  async run(interaction, [galleryId]) {
    if (!galleryId || !interaction.isButton()) return;
    await addTarget(interaction.user.id, galleryId);
    await openUploadForm(interaction, galleryId);
  },
};

const batchUpload: ComponentHandler = {
  prefix: 'ab',
  defer: 'reply',
  async run(interaction, [galleryId]) {
    if (!galleryId || !interaction.isButton()) return;
    await addTarget(interaction.user.id, galleryId);
    await openBatchUpload(interaction, galleryId);
  },
};

/** Pick from my uploads, and its page buttons. */
const showPicker: ComponentHandler = {
  prefix: 'ap',
  defer: 'update',
  async run(interaction, [galleryId, page]) {
    if (!galleryId || !interaction.isButton()) return;
    const userId = interaction.user.id;
    const target = await addTarget(userId, galleryId);
    const uploadsId = await uploadsGalleryId(db, userId);
    const loaded = await galleryPage(db, uploadsId, Number(page), 'newest', { notInGalleryId: galleryId });
    const hasUploads = loaded.total > 0 || (await galleryPage(db, uploadsId, 1, 'newest')).total > 0;
    const urls = await signedUrls(interaction.client.rest, loaded.entries.map(cdnUrl));
    await interaction.editReply(pickerView({ target, page: loaded, urls, hasUploads }));
  },
};

/** Picking images adds them at once under their global names; the reply's Name buttons rename them for this gallery. */
const addPicked: ComponentHandler = {
  prefix: 'as',
  defer: 'update',
  async run(interaction, [galleryId]) {
    if (!galleryId || !interaction.isStringSelectMenu()) return;
    const userId = interaction.user.id;
    const target = await addTarget(userId, galleryId);
    const { batch, already } = await addFromUploads(db, userId, galleryId, interaction.values);
    if (!batch) deny(`${interaction.values.length === 1 ? "It's" : "They're"} already in ${safe(target.name)}.`);
    const images = await addedBatch(db, userId, galleryId, batch);
    await interaction.editReply(addedView({ target, batch, images, clashes: [], already }));
  },
};

const openAddNaming: ComponentHandler = {
  prefix: 'an',
  defer: 'form',
  async run(interaction, [galleryId, batch, sizeArg, startArg]) {
    const size = Number(sizeArg);
    const start = Number(startArg);
    if (!galleryId || !batch || !Number.isInteger(size) || !Number.isInteger(start) || !interaction.isButton()) return;
    const userId = interaction.user.id;
    const target = await addTarget(userId, galleryId);
    const images = await addedBatch(db, userId, galleryId, batch);
    // Entries were removed since this list was shown, so its numbers no longer match: show the list again instead.
    if (images.length !== size) {
      await interaction.update(addedView({ target, batch, images, clashes: [], renumbered: true }));
      return;
    }
    await interaction.showModal(addNamingForm(galleryId, batch, start, images));
  },
};

const submitAddNaming: ModalHandler = {
  prefix: 'an',
  defer: 'update',
  async run(interaction, [galleryId, batch]) {
    if (!galleryId || !batch) return;
    const userId = interaction.user.id;
    const target = await addTarget(userId, galleryId);
    const before = await addedBatch(db, userId, galleryId, batch);
    const names = before
      .filter((img) => interaction.fields.fields.has(img.imageId))
      .map((img) => ({ imageId: img.imageId, name: interaction.fields.getTextInputValue(img.imageId) }))
      .slice(0, NAMES_PER_FORM);
    const changed = await nameAdded(db, userId, galleryId, batch, names);
    const images = await addedBatch(db, userId, galleryId, batch);
    const clashes = changed.filter((c) => c.name !== c.wanted);
    await interaction.editReply(addedView({ target, batch, images, clashes }));
  },
};

/**
 * The image view's Add to gallery, after picking the gallery: adds it under its global name and shows it there, where
 * Rename gives it a different name in that gallery.
 */
const addImageTo: ComponentHandler = {
  prefix: 'ig',
  defer: 'update',
  async run(interaction, [, imageId]) {
    if (!imageId || !interaction.isStringSelectMenu()) return;
    const userId = interaction.user.id;
    const target = await addTarget(userId, interaction.values[0]!);
    const { added } = await addFromUploads(db, userId, target.id, [imageId]);
    if (!added.length) deny(`It's already in ${safe(target.name)}.`);
    const access = await requireAccess(db, userId, target.id, can.view, '');
    const notice = `-# Added to **${safe(target.name)}** as **${safe(added[0]!.name)}**. Use Rename to call it something else here.`;
    await interaction.editReply(await renderEntry(interaction.client.rest, userId, access, imageId, notice));
  },
};

export const addComponents: ComponentHandler[] = [uploadNew, batchUpload, showPicker, addPicked, openAddNaming, addImageTo];
export const addModals: ModalHandler[] = [submitAddNaming];
