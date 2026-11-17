import { Client, Events, GatewayIntentBits } from 'discord.js';
import { handleInteraction } from './bot/router.js';
import { config } from './config.js';
import { sql } from './db/client.js';

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, (c) => console.log(`Logged in as ${c.user.tag}`));
client.on(Events.InteractionCreate, handleInteraction);

async function shutdown() {
  await client.destroy();
  await sql.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await client.login(config.discordToken());
