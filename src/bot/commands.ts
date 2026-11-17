import {
  ApplicationIntegrationType, InteractionContextType, MessageFlags, SlashCommandBuilder,
  type ChatInputCommandInteraction, type MessageComponentInteraction, type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { createGallery, getAccess, listGalleries, requireAccess } from '../core/galleries.js';
import { can } from '../core/permissions.js';
import { respondToInvite } from '../core/sharing.js';
import { db, sql } from '../db/client.js';
import { safe } from './ui.js';
import { galleryListView, galleryView, ids } from './views/galleries.js';

export type Command = {
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  run(interaction: ChatInputCommandInteraction): Promise<void>;
};

/**
 * Handles components whose custom ID starts with `prefix:`; `args` are the remaining `:`-separated parts.
 * The router acknowledges first: `defer: 'reply'` opens a private reply, `'update'` edits the clicked message.
 * Either way the handler answers with `editReply`. Commands always get a private reply.
 */
export type ComponentHandler = {
  prefix: string;
  defer: 'reply' | 'update';
  run(interaction: MessageComponentInteraction, args: string[]): Promise<void>;
};

const ephemeral = <T extends { flags: number }>(v: T) => ({ ...v, flags: v.flags | MessageFlags.Ephemeral });

/** Works in servers, the bot's DM and other DMs, whether the app is installed to a server or a user. */
const command = (name: string, description: string) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall);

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
    await interaction.editReply(galleryView(access, `Created **${safe(gallery.name)}**. Invite people with \`/share\`.`));
  },
};

const galleries: Command = {
  data: command('galleries', 'Show your galleries and invites'),
  async run(interaction) {
    await interaction.editReply(galleryListView(await listGalleries(db, interaction.user.id)));
  },
};

export const commands: Command[] = [ping, create, galleries];

const openGallery: ComponentHandler = {
  prefix: 'gl',
  defer: 'reply',
  async run(interaction) {
    if (!interaction.isStringSelectMenu() || interaction.customId !== ids.open) return;
    const access = await requireAccess(db, interaction.user.id, interaction.values[0]!, can.view, '');
    await interaction.editReply(galleryView(access));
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
      if (access) await interaction.followUp(ephemeral(galleryView(access)));
    }
  },
};

export const components: ComponentHandler[] = [openGallery, answerInvite];
