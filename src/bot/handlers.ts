import {
  ApplicationCommandType, ApplicationIntegrationType, ContextMenuCommandBuilder, InteractionContextType, MessageFlags,
  SlashCommandBuilder,
  type AutocompleteInteraction, type ChatInputCommandInteraction, type MessageComponentInteraction,
  type MessageContextMenuCommandInteraction, type ModalSubmitInteraction, type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type RESTPostAPIContextMenuApplicationCommandsJSONBody,
} from 'discord.js';

/**
 * How the router acknowledges within Discord's 3 seconds, before any database work. `'reply'` opens a private reply
 * and `'update'` edits the clicked message; either way the handler answers with `editReply`. `'form'` doesn't
 * acknowledge, because opening a form must be the first response: the handler calls `showModal` quickly.
 */
export type Defer = 'reply' | 'update' | 'form';

export type Command = {
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  /** Defaults to `'reply'`. A function picks per interaction, e.g. when only some subcommands open a form. */
  defer?: 'reply' | 'form' | ((interaction: ChatInputCommandInteraction) => 'reply' | 'form');
  run(interaction: ChatInputCommandInteraction): Promise<void>;
  autocomplete?(interaction: AutocompleteInteraction): Promise<void>;
};

/** A command in a message's Apps menu (right-click, or long-press on mobile). */
export type MessageCommand = {
  data: { name: string; toJSON(): RESTPostAPIContextMenuApplicationCommandsJSONBody };
  defer: (interaction: MessageContextMenuCommandInteraction) => 'reply' | 'form';
  run(interaction: MessageContextMenuCommandInteraction): Promise<void>;
};

/** Handles components whose custom ID starts with `prefix:`; `args` are the remaining `:`-separated parts. */
export type ComponentHandler = {
  prefix: string;
  defer: Defer;
  run(interaction: MessageComponentInteraction, args: string[]): Promise<void>;
};

/** Same as ComponentHandler, for form submissions. `'update'` edits the message whose button opened the form. */
export type ModalHandler = {
  prefix: string;
  /** Defaults to `'reply'`. */
  defer?: 'reply' | 'update';
  run(interaction: ModalSubmitInteraction, args: string[]): Promise<void>;
};

export const ephemeral = <T extends { flags: number }>(v: T) => ({ ...v, flags: v.flags | MessageFlags.Ephemeral });

/** Works in servers, the bot's DM and other DMs, whether the app is installed to a server or a user. */
export const command = (name: string, description: string) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall);

/** A message Apps-menu command, available in the same places as `command`. */
export const messageCommand = (name: string) =>
  new ContextMenuCommandBuilder()
    .setName(name)
    .setType(ApplicationCommandType.Message)
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall);
