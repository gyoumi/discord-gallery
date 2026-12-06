import { createGallery, listGalleries, requireAccess } from '../core/galleries.js';
import { add, addComponents, addModals } from './add.js';
import { batchUpload } from './batch.js';
import { can } from '../core/permissions.js';
import { db, sql } from '../db/client.js';
import { browseComponents, browseModals, renderGallery } from './browse.js';
import { command, type Command, type ComponentHandler, type MessageCommand, type ModalHandler } from './handlers.js';
import { help, helpComponents } from './help.js';
import { image, imageComponents, imageModals } from './image.js';
import { postComponents } from './posts.js';
import { saveModals, saveToGallery } from './save.js';
import { sharingCommands, sharingComponents, sharingModals } from './sharing.js';
import { storage, storageComponents, storageModals } from './storage.js';
import { safe } from './ui.js';
import { upload, uploadComponents, uploadModals } from './upload.js';
import { galleryListView, ids } from './views/galleries.js';

const ping: Command = {
  data: command('ping', 'Check the bot and database are up'),
  async run(interaction) {
    const started = Date.now();
    await sql`select 1`;
    await interaction.editReply(`Pong. Database ${Date.now() - started} ms.`);
  },
};

const create: Command = {
  data: command('create', 'Create a gallery and share it with friends').addStringOption((o) =>
    o.setName('name').setDescription('Gallery name').setRequired(true).setMinLength(1).setMaxLength(80),
  ),
  async run(interaction) {
    const gallery = await createGallery(db, interaction.user.id, interaction.options.getString('name', true));
    const access = await requireAccess(db, interaction.user.id, gallery.id, can.view, '');
    const notice = `Created **${safe(gallery.name)}**. Invite people with \`/share\`.`;
    await interaction.editReply(await renderGallery(interaction.client.rest, access, { notice }));
  },
};

const galleries: Command = {
  data: command('galleries', 'Show your galleries and invites'),
  async run(interaction) {
    await interaction.editReply(galleryListView(await listGalleries(db, interaction.user.id)));
  },
};

export const commands: Command[] = [ping, help, create, galleries, upload, batchUpload, image, add, storage, ...sharingCommands];
export const messageCommands: MessageCommand[] = [saveToGallery];

const openGallery: ComponentHandler = {
  prefix: 'gl',
  defer: 'reply',
  async run(interaction) {
    if (!interaction.isStringSelectMenu() || interaction.customId !== ids.open) return;
    const access = await requireAccess(db, interaction.user.id, interaction.values[0]!, can.view, '');
    await interaction.editReply(await renderGallery(interaction.client.rest, access));
  },
};

export const components: ComponentHandler[] = [
  openGallery, ...sharingComponents, ...uploadComponents, ...browseComponents, ...imageComponents, ...addComponents,
  ...postComponents, ...storageComponents, ...helpComponents,
];
export const modals: ModalHandler[] = [...uploadModals, ...browseModals, ...imageModals, ...addModals, ...sharingModals, ...storageModals, ...saveModals];
