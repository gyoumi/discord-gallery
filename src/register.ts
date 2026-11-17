// Registers slash commands: instantly in DEV_GUILD_ID if set, otherwise globally (works in DMs and with user installs).
import { REST, Routes } from 'discord.js';
import { commands } from './bot/commands.js';
import { config } from './config.js';

const rest = new REST().setToken(config.discordToken());
const app = (await rest.get(Routes.currentApplication())) as { id: string };
const guild = config.devGuildId();
const body = commands.map((c) => {
  const json = c.data.toJSON();
  // Install and context settings are only allowed on global commands.
  if (guild) {
    delete json.integration_types;
    delete json.contexts;
  }
  return json;
});

await rest.put(guild ? Routes.applicationGuildCommands(app.id, guild) : Routes.applicationCommands(app.id), { body });
console.log(`Registered ${body.length} command(s) ${guild ? `in guild ${guild}` : 'globally'}: ${body.map((c) => `/${c.name}`).join(' ')}`);
process.exit(0);
