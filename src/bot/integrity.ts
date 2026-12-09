import { DiscordAPIError, DiscordjsError, DiscordjsErrorCodes, Events, RESTJSONErrorCodes, type Client } from 'discord.js';
import { forgetChannel, forgetGuild, forgetMessages } from '../core/integrity.js';
import { db } from '../db/client.js';
import { describeError } from '../ops/log.js';

/**
 * Whether re-fetching a storage message failed because it's gone. A deleted channel, or a server the bot left, is
 * dropped from the cache, so fetching its message fails before reaching Discord.
 */
export const storageMessageGone = (error: unknown) =>
  (error instanceof DiscordAPIError &&
    (error.code === RESTJSONErrorCodes.UnknownMessage || error.code === RESTJSONErrorCodes.UnknownChannel)) ||
  (error instanceof DiscordjsError && error.code === DiscordjsErrorCodes.ChannelNotCached);

/**
 * Keeps the index in step with storage (SPEC §3.4): images whose message, channel or server is gone stop appearing.
 * Messages aren't cached, so these arrive as partials with just the IDs, which is all the lookups need. Anything
 * deleted while the bot is offline is missed.
 */
export function watchStorage(client: Client): void {
  const forget = (what: string, run: () => Promise<string[]>) => {
    run()
      .then((ids) => ids.length && console.info(`Forgot ${ids.length} image(s): ${what}`))
      .catch((error) => console.error(`Forgetting ${what} failed`, describeError(error)));
  };
  client.on(Events.MessageDelete, (message) => {
    forget(`message ${message.id} deleted`, () => forgetMessages(db, message.channelId, [message.id]));
  });
  client.on(Events.MessageBulkDelete, (messages, channel) => {
    forget(`${messages.size} messages deleted in ${channel.id}`, () => forgetMessages(db, channel.id, [...messages.keys()]));
  });
  client.on(Events.ChannelDelete, (channel) => {
    forget(`channel ${channel.id} deleted`, () => forgetChannel(db, channel.id));
  });
  // Only fires when the bot is removed or the server deleted; outages fire GuildUnavailable instead.
  client.on(Events.GuildDelete, (guild) => {
    forget(`left server ${guild.id}`, () => forgetGuild(db, guild.id));
  });
}
