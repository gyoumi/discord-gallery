import { MessageFlags } from 'discord.js';
import { countImages, createGallery, getAccess, listGalleries, requireAccess } from '../core/galleries.js';
import { can } from '../core/permissions.js';
import { respondToInvite } from '../core/sharing.js';
import { db, sql } from '../db/client.js';
import { command, ephemeral, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { safe } from './ui.js';
import { upload, uploadComponents, uploadModals } from './upload.js';
import { galleryListView, galleryView, ids } from './views/galleries.js';

const ping: Command = {
  data: command('ping', 'Check the bot and database are up'),
  async run(interaction) {
    const started = Date.now();
    await sql`select 1`;
    await interaction.reply({ content: `Pong. Database ${Date.now() - started} ms.`, flags: MessageFlags.Ephemeral });
  },
};

const create: Command = {
  data: command('create', 'Create a gallery and share it with friends').addStringOption((o) =>
    o.setName('name').setDescription('Gallery name').setRequired(true).setMinLength(1).setMaxLength(80),
  ),
  async run(interaction) {
    const gallery = await createGallery(db, interaction.user.id, interaction.options.getString('name', true));
    const access = await requireAccess(db, interaction.user.id, gallery.id, can.view, '');
    await interaction.reply(
      ephemeral(galleryView(access, `Created **${safe(gallery.name)}**. Invite people with \`/share\`.`)),
    );
  },
};

const galleries: Command = {
  data: command('galleries', 'Show your galleries and invites'),
  async run(interaction) {
    await interaction.reply(ephemeral(galleryListView(await listGalleries(db, interaction.user.id))));
  },
};

export const commands: Command[] = [ping, create, galleries, upload];

const openGallery: ComponentHandler = {
  prefix: 'gl',
  async run(interaction) {
    if (!interaction.isStringSelectMenu() || interaction.customId !== ids.open) return;
    const access = await requireAccess(db, interaction.user.id, interaction.values[0]!, can.view, '');
    await interaction.reply(ephemeral(galleryView(access, undefined, await countImages(db, access.gallery.id))));
  },
};

const answerInvite: ComponentHandler = {
  prefix: 'inv',
  async run(interaction, [choice, galleryId]) {
    if (!galleryId || (choice !== 'a' && choice !== 'd')) return;
    const accept = choice === 'a';
    const { galleryName } = await respondToInvite(db, interaction.user.id, galleryId, accept);
    const notice = accept ? `You joined **${safe(galleryName)}**.` : `Declined the invite to **${safe(galleryName)}**.`;
    await interaction.update(galleryListView(await listGalleries(db, interaction.user.id), notice));
    if (accept) {
      const access = await getAccess(db, interaction.user.id, galleryId);
      if (access) await interaction.followUp(ephemeral(galleryView(access, undefined, await countImages(db, galleryId))));
    }
  },
};

export const components: ComponentHandler[] = [openGallery, answerInvite, ...uploadComponents];
export const modals: ModalHandler[] = [...uploadModals];
