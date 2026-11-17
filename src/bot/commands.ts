import { createGallery, getAccess, listGalleries, requireAccess } from '../core/galleries.js';
import { add, addComponents, addModals } from './add.js';
import { can } from '../core/permissions.js';
import { respondToInvite } from '../core/sharing.js';
import { db, sql } from '../db/client.js';
import { browseComponents, browseModals, renderGallery } from './browse.js';
import { command, ephemeral, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { image, imageComponents, imageModals } from './image.js';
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

export const commands: Command[] = [ping, create, galleries, upload, image, add];

const openGallery: ComponentHandler = {
  prefix: 'gl',
  defer: 'reply',
  async run(interaction) {
    if (!interaction.isStringSelectMenu() || interaction.customId !== ids.open) return;
    const access = await requireAccess(db, interaction.user.id, interaction.values[0]!, can.view, '');
    await interaction.editReply(await renderGallery(interaction.client.rest, access));
  },
};

const answerInvite: ComponentHandler = {
  prefix: 'inv',
  defer: 'update',
  async run(interaction, [choice, galleryId]) {
    if (!galleryId || (choice !== 'a' && choice !== 'd')) return;
    const accept = choice === 'a';
    const { galleryName } = await respondToInvite(db, interaction.user.id, galleryId, accept);
    const notice = accept ? `You joined **${safe(galleryName)}**.` : `Declined the invite to **${safe(galleryName)}**.`;
    await interaction.editReply(galleryListView(await listGalleries(db, interaction.user.id), notice));
    if (accept) {
      const access = await getAccess(db, interaction.user.id, galleryId);
      if (access && can.view(access)) await interaction.followUp(ephemeral(await renderGallery(interaction.client.rest, access)));
    }
  },
};

export const components: ComponentHandler[] = [
  openGallery, answerInvite, ...uploadComponents, ...browseComponents, ...imageComponents, ...addComponents,
];
export const modals: ModalHandler[] = [...uploadModals, ...browseModals, ...imageModals, ...addModals];
