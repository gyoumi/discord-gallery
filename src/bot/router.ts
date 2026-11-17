import { MessageFlags, type Interaction } from 'discord.js';
import { Denied } from '../core/errors.js';
import { ensureUser } from '../core/users.js';
import { db } from '../db/client.js';
import { commands, components, modals } from './commands.js';

const commandsByName = new Map(commands.map((c) => [c.data.name, c]));
const componentsByPrefix = new Map(components.map((c) => [c.prefix, c]));
const modalsByPrefix = new Map(modals.map((m) => [m.prefix, m]));

export async function handleInteraction(interaction: Interaction): Promise<void> {
  if (interaction.isAutocomplete()) {
    const command = commandsByName.get(interaction.commandName);
    if (!command?.autocomplete) return;
    await command.autocomplete(interaction).catch((error) => {
      console.error('Autocomplete failed', interaction.id, error);
      return interaction.respond([]).catch(() => {});
    });
    return;
  }

  let run: (() => Promise<void>) | undefined;
  if (interaction.isChatInputCommand()) {
    const command = commandsByName.get(interaction.commandName);
    if (command) run = () => command.run(interaction);
  } else if (interaction.isMessageComponent()) {
    const [prefix, ...args] = interaction.customId.split(':');
    const handler = componentsByPrefix.get(prefix!);
    if (handler) run = () => handler.run(interaction, args);
  } else if (interaction.isModalSubmit()) {
    const [prefix, ...args] = interaction.customId.split(':');
    const handler = modalsByPrefix.get(prefix!);
    if (handler) run = () => handler.run(interaction, args);
  }
  // Ignore interactions this bot doesn't own, so another process on the same app can answer them.
  if (!run || !interaction.isRepliable()) return;

  try {
    const { user } = interaction;
    await ensureUser(db, { id: user.id, displayName: user.globalName ?? user.username, avatarHash: user.avatar });
    await run();
  } catch (error) {
    const denied = error instanceof Denied;
    if (!denied) console.error('Interaction failed', interaction.id, error);
    const reply = {
      content: denied ? error.message : 'Something went wrong. Try again in a moment.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    } as const;
    await (interaction.replied || interaction.deferred ? interaction.followUp(reply) : interaction.reply(reply)).catch(
      () => {},
    );
  }
}
