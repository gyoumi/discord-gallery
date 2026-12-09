import { MessageFlags, type Interaction } from 'discord.js';
import { Denied } from '../core/errors.js';
import { ensureUser } from '../core/users.js';
import { db } from '../db/client.js';
import { describeError } from '../ops/log.js';
import { commands, components, messageCommands, modals } from './commands.js';
import type { Defer } from './handlers.js';

const commandsByName = new Map(commands.map((c) => [c.data.name, c]));
const messageCommandsByName = new Map(messageCommands.map((c) => [c.data.name, c]));
const componentsByPrefix = new Map(components.map((c) => [c.prefix, c]));
const modalsByPrefix = new Map(modals.map((m) => [m.prefix, m]));

export async function handleInteraction(interaction: Interaction): Promise<void> {
  if (interaction.isAutocomplete()) {
    const command = commandsByName.get(interaction.commandName);
    if (!command?.autocomplete) return;
    await command.autocomplete(interaction).catch((error) => {
      console.error('Autocomplete failed', interaction.id, describeError(error));
      return interaction.respond([]).catch(() => {});
    });
    return;
  }

  let run: (() => Promise<void>) | undefined;
  let defer: Defer = 'reply';
  if (interaction.isChatInputCommand()) {
    const command = commandsByName.get(interaction.commandName);
    if (command) {
      run = () => command.run(interaction);
      defer = typeof command.defer === 'function' ? command.defer(interaction) : (command.defer ?? 'reply');
    }
  } else if (interaction.isMessageContextMenuCommand()) {
    const command = messageCommandsByName.get(interaction.commandName);
    if (command) {
      run = () => command.run(interaction);
      defer = command.defer(interaction);
    }
  } else if (interaction.isMessageComponent()) {
    const [prefix, ...args] = interaction.customId.split(':');
    const handler = componentsByPrefix.get(prefix!);
    if (handler) {
      run = () => handler.run(interaction, args);
      defer = handler.defer;
    }
  } else if (interaction.isModalSubmit()) {
    const [prefix, ...args] = interaction.customId.split(':');
    const handler = modalsByPrefix.get(prefix!);
    if (handler) {
      run = () => handler.run(interaction, args);
      defer = handler.defer ?? 'reply';
    }
  }
  // Ignore interactions this bot doesn't own, so another process on the same app can answer them.
  if (!run || !interaction.isRepliable()) return;

  try {
    // Acknowledge within Discord's 3 seconds before any database work; handlers then edit this response.
    // Form openers skip this and the user record update, which their form's submission does instead.
    if (defer !== 'form') {
      const fromMessage = interaction.isMessageComponent() || (interaction.isModalSubmit() && interaction.isFromMessage());
      if (defer === 'update' && fromMessage) await interaction.deferUpdate();
      else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { user } = interaction;
      await ensureUser(db, { id: user.id, displayName: user.globalName ?? user.username, avatarHash: user.avatar });
    }
    await run();
  } catch (error) {
    const denied = error instanceof Denied;
    if (!denied) console.error('Interaction failed', interaction.id, describeError(error));
    const reply = {
      content: denied ? error.message : 'Something went wrong. Try again in a moment.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    } as const;
    const followUp = () => interaction.followUp(reply);
    // A deferred reply still shows "thinking…" unless the handler already answered; replace it if we can.
    const sent = !interaction.deferred && !interaction.replied
      ? interaction.reply(reply)
      : defer === 'reply' && interaction.deferred
        ? interaction.editReply({ content: reply.content, allowedMentions: reply.allowedMentions }).catch(followUp)
        : followUp();
    await sent.catch(() => {});
  }
}
