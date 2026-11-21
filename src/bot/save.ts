import { addedBatch, addFromUploads, ownStoredImages } from '../core/add.js';
import { deny } from '../core/errors.js';
import { uploadTargets } from '../core/uploads.js';
import { db } from '../db/client.js';
import { addTarget } from './add.js';
import { messageCommand, type MessageCommand, type ModalHandler } from './handlers.js';
import { kindOf, safe } from './ui.js';
import { destination, selectValues, storeUpload, type Source } from './upload.js';
import { addedView } from './views/add.js';
import { ids, imageSources, MAX_SAVED, saveExistingForm, saveForm } from './views/save.js';
import { ids as uploadIds } from './views/upload.js';

/**
 * Images from right-clicked messages, kept until their form is submitted: the bot can't read a message again in a
 * server it isn't in or a DM between users. Lost on restart, which only means right-clicking again.
 */
const remembered = new Map<string, Source[]>();
const REMEMBER_MS = 30 * 60_000;

function remember(key: string, sources: Source[]) {
  remembered.set(key, sources);
  setTimeout(() => remembered.delete(key), REMEMBER_MS).unref();
}

/**
 * "Add to gallery" in a message's Apps menu. Images the user already stored in that message are added to a gallery
 * as they are; anything else is copied into their storage like an upload.
 */
export const saveToGallery: MessageCommand = {
  data: messageCommand('Add to gallery'),
  defer: (interaction) => (imageSources(interaction.targetMessage).length ? 'form' : 'reply'),
  async run(interaction) {
    const message = interaction.targetMessage;
    const sources = imageSources(message);
    if (!sources.length) deny('There are no images in that message.');
    const userId = interaction.user.id;
    // At once rather than in turn: the form has to open within Discord's 3 seconds.
    const [targets, own, { place, sizeLimit }] = await Promise.all([
      uploadTargets(db, userId),
      ownStoredImages(db, userId, message.channelId, message.id),
      destination(interaction),
    ]);
    const mimes = sources.map((s) => s.contentType);
    if (own.length) {
      if (!targets.length) deny('These are already in My uploads. Create a gallery with `/create` to add them to one.');
      await interaction.showModal(saveExistingForm(message.channelId, message.id, own.length, kindOf(mimes), targets));
      return;
    }
    remember(interaction.id, sources.slice(0, MAX_SAVED));
    const author = message.author.id === userId ? null : (message.member?.displayName ?? message.author.displayName);
    await interaction.showModal(saveForm(interaction.id, mimes, targets, sizeLimit, place, author && `From ${author}`));
  },
};

const submitCopy: ModalHandler = {
  prefix: ids.copy,
  async run(interaction, [key, shown = 'dm']) {
    const files = key ? remembered.get(key) : undefined;
    if (!key || !files) deny('This form has expired. Use Add to gallery on the message again.');
    // Taken at once, so submitting the same form twice can't store the images twice.
    remembered.delete(key);
    await storeUpload(interaction, {
      files,
      galleryIds: selectValues(interaction, uploadIds.galleries),
      caption: interaction.fields.getTextInputValue(uploadIds.caption),
      shown,
      again: 'Use Add to gallery on the message again',
    });
  },
};

const submitExisting: ModalHandler = {
  prefix: ids.existing,
  async run(interaction, [channelId, messageId]) {
    if (!channelId || !messageId) return;
    const userId = interaction.user.id;
    const [galleryId] = selectValues(interaction, ids.gallery);
    if (!galleryId) deny('Pick a gallery.');
    const target = await addTarget(userId, galleryId);
    const imageIds = await ownStoredImages(db, userId, channelId, messageId);
    if (!imageIds.length) deny("Those images aren't available any more.");
    const { batch, already } = await addFromUploads(db, userId, target.id, imageIds);
    if (!batch) deny(`${imageIds.length === 1 ? "It's" : "They're"} already in ${safe(target.name)}.`);
    const images = await addedBatch(db, userId, target.id, batch);
    await interaction.editReply(addedView({ target, batch, images, clashes: [], already }));
  },
};

export const saveModals: ModalHandler[] = [submitCopy, submitExisting];
