import { Client, Events, GatewayIntentBits, Options, Partials } from 'discord.js';
import { startJobWorker } from './bot/deletes.js';
import { watchStorage } from './bot/integrity.js';
import { handleInteraction } from './bot/router.js';
import { onStorageMessageUpdate } from './bot/upload.js';
import { config } from './config.js';
import { sql } from './db/client.js';

// Messages aren't cached (storage channels can be busy server channels); the partials let their update events through.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages],
  partials: [Partials.Channel, Partials.Message],
  makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
  // Uploads carry tens of MB; the 15 s default aborts them on slow connections.
  rest: { timeout: 120_000 },
});

let stopJobs = () => {};
client.once(Events.ClientReady, (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  stopJobs = startJobWorker(c.rest);
});
client.on(Events.InteractionCreate, handleInteraction);
watchStorage(client);
client.on(Events.MessageUpdate, (_, message) => {
  onStorageMessageUpdate(message).catch((error) => console.error('Scan flag update failed', message.id, error));
});

async function shutdown() {
  stopJobs();
  await client.destroy();
  await sql.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await client.login(config.discordToken());
