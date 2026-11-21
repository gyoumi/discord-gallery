import { command, type Command, type ComponentHandler } from './handlers.js';
import { helpView, ids } from './views/help.js';

export const help: Command = {
  data: command('help', 'How to use the bot: getting started, then every command'),
  async run(interaction) {
    await interaction.editReply(helpView());
  },
};

const pickTopic: ComponentHandler = {
  prefix: ids.topic,
  defer: 'update',
  async run(interaction) {
    if (!interaction.isStringSelectMenu()) return;
    await interaction.editReply(helpView(interaction.values[0]));
  },
};

export const helpComponents: ComponentHandler[] = [pickTopic];
