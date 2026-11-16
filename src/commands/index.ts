import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { sql } from '../db/client.js';

export type Command = {
  data: { name: string; toJSON(): unknown };
  run(interaction: ChatInputCommandInteraction): Promise<void>;
};

const ping: Command = {
  data: new SlashCommandBuilder().setName('ping').setDescription('Check the bot and database are up'),
  async run(interaction) {
    const started = Date.now();
    await sql`select 1`;
    await interaction.reply({ content: `Pong. Database ${Date.now() - started} ms.`, flags: MessageFlags.Ephemeral });
  },
};

export const commands: Command[] = [ping];
