// Registers slash commands: instantly in DEV_GUILD_ID if set, otherwise globally.
import { REST, Routes } from 'discord.js';
import { commands } from './commands/index.js';
import { config } from './config.js';

const token = config.discordToken();
const rest = new REST().setToken(token);
const app = (await rest.get(Routes.currentApplication())) as { id: string };
const guild = config.devGuildId();
const body = commands.map((c) => c.data.toJSON());

await rest.put(guild ? Routes.applicationGuildCommands(app.id, guild) : Routes.applicationCommands(app.id), { body });
console.log(`Registered ${body.length} command(s) ${guild ? `in guild ${guild}` : 'globally'}.`);
process.exit(0);
