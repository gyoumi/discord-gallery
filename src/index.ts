import { writeSync } from 'node:fs';
import { Client, Events, GatewayIntentBits, Options, Partials } from 'discord.js';
import { batchSessions, createBotBatchDeps } from './bot/batch.js';
import { startJobWorker } from './bot/deletes.js';
import { watchStorage } from './bot/integrity.js';
import { handleInteraction } from './bot/router.js';
import { onStorageMessageUpdate } from './bot/upload.js';
import { config } from './config.js';
import { sql } from './db/client.js';
import { describeError, formatEvent, logEvent } from './ops/log.js';
import { memorySnapshot, topProcesses } from './ops/memory.js';
import { startMemoryTelemetry } from './ops/telemetry.js';
import { createBatchWebServer } from './web/server.js';
import { cleanupStaleTempDirs } from './web/sessions.js';

logEvent('start', { ...memorySnapshot(), image: process.env.FLY_IMAGE_REF });

// Log the crash with memory and the biggest processes, then exit so Fly restarts the machine.
for (const kind of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(kind, (error: unknown) => {
    try {
      // Written synchronously: process.exit doesn't wait for an asynchronous stdout.
      writeSync(1, `${formatEvent('crash', { kind, error: describeError(error), ...memorySnapshot(), top: topProcesses() })}\n`);
    } finally {
      process.exit(1);
    }
  });
}

// Messages aren't cached (storage channels can be busy server channels); the partials let their update events through.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages],
  partials: [Partials.Channel, Partials.Message],
  makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
  // Uploads carry tens of MB; the 15 s default aborts them on slow connections.
  rest: { timeout: 120_000 },
});

let stopJobs = () => {};
let closeWebServer: () => Promise<void> = async () => {};
let sweepTimer: ReturnType<typeof setInterval> | null = null;
const stopTelemetry = startMemoryTelemetry({ stats: () => batchSessions.stats() });

client.once(Events.ClientReady, (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  stopJobs = startJobWorker(c.rest);
});
client.on(Events.InteractionCreate, handleInteraction);
// ShardError, not Error: an Error listener would also swallow listener rejections (captureRejections) that should crash.
client.on(Events.ShardError, (error) => logEvent('gateway.error', { error: describeError(error), ...memorySnapshot() }));
client.on(Events.Warn, (message) => logEvent('gateway.warn', { message, ...memorySnapshot() }));
client.on(Events.ShardDisconnect, (event) => logEvent('gateway.disconnect', { code: event.code, ...memorySnapshot() }));
client.on(Events.ShardReconnecting, () => logEvent('gateway.reconnecting', memorySnapshot()));
client.on(Events.ShardResume, () => logEvent('gateway.resume', memorySnapshot()));
watchStorage(client);
client.on(Events.MessageUpdate, (_, message) => {
  onStorageMessageUpdate(message).catch((error) => console.error('Scan flag update failed', message.id, describeError(error)));
});

const publicUrl = config.publicUrl();
if (publicUrl) {
  await cleanupStaleTempDirs();
  const web = createBatchWebServer({
    publicUrl,
    sessions: batchSessions,
    deps: createBotBatchDeps(client),
  });
  closeWebServer = web.close;
  const port = config.port();
  await new Promise<void>((resolve, reject) => {
    web.server.once('error', reject);
    web.server.listen(port, '0.0.0.0', () => {
      web.server.off('error', reject);
      resolve();
    });
  });
  console.log(`Batch upload web server listening on 0.0.0.0:${port} (${publicUrl})`);
  sweepTimer = setInterval(() => {
    void batchSessions.sweep();
  }, 60_000);
  sweepTimer.unref();
}

async function shutdown() {
  stopJobs();
  stopTelemetry();
  if (sweepTimer) clearInterval(sweepTimer);
  // Concurrently: a stalled upload keeps server.close() waiting until closeAll() aborts its receiver.
  const closed = await Promise.allSettled([closeWebServer(), batchSessions.closeAll()]);
  for (const result of closed) {
    if (result.status === 'rejected') console.error('Shutdown step failed', describeError(result.reason));
  }
  await client.destroy();
  await sql.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await client.login(config.discordToken());
