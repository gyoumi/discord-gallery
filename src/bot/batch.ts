import type { ChatInputCommandInteraction, Client, MessageComponentInteraction } from 'discord.js';
import { config } from '../config.js';
import { deny } from '../core/errors.js';
import { getAccess } from '../core/galleries.js';
import { can } from '../core/permissions.js';
import { requireUploadTargets, uploadTargets } from '../core/uploads.js';
import { db } from '../db/client.js';
import { webLimit, type BatchDeps } from '../web/batch.js';
import { createSessionStore } from '../web/sessions.js';
import { command, type Command } from './handlers.js';
import { pickOption, ULID } from './pick.js';
import { destination, destinationForUser, oneUploadAtATime, refreshAvatarEmoji, storeReady } from './upload.js';
import { batchUploadLinkView } from './views/batch.js';
import { galleryChoiceList } from './views/sharing.js';

export const batchSessions = createSessionStore();

export async function openBatchUpload(
  interaction: ChatInputCommandInteraction | MessageComponentInteraction,
  preselect: string | null = null,
): Promise<void> {
  const publicUrl = config.publicUrl();
  if (!publicUrl) {
    deny('Batch upload is not enabled on this bot. Use `/upload` to upload up to 10 files at a time.');
  }

  let preselectId: string | null = null;
  let preselectName: string | undefined;
  if (preselect) {
    const access = await getAccess(db, interaction.user.id, preselect);
    if (access?.gallery.kind === 'shared' && can.upload(access)) {
      preselectId = access.gallery.id;
      preselectName = access.gallery.name;
    }
  }

  const dest = await destination(interaction);
  const session = batchSessions.create({
    userId: interaction.user.id,
    displayName: interaction.user.globalName ?? interaction.user.username,
    preselect: preselectId,
  });

  const url = `${publicUrl}/u/${session.token}`;
  await interaction.editReply(batchUploadLinkView({ url, place: dest.place, sizeLimit: webLimit(dest).sizeLimit, preselectName }));
}

export const batchUpload: Command = {
  data: command('batch-upload', 'Open a private web page to upload many photos and videos at once').addStringOption((o) =>
    o.setName('gallery').setDescription('Gallery to preselect').setAutocomplete(true),
  ),
  async run(interaction) {
    const userId = interaction.user.id;
    const raw = interaction.options.getString('gallery');
    let preselect: string | null = null;
    if (raw) {
      const byId = ULID.test(raw) ? (await uploadTargets(db, userId, '', Infinity)).find((g) => g.id === raw) : undefined;
      const picked = pickOption(raw, byId, await uploadTargets(db, userId, raw.trim(), Infinity), (g) => g.id, {
        missing: "You're not in a gallery called {name}.",
        ambiguous: 'More than one gallery matches {name}.',
      });
      preselect = picked.id;
    }
    await openBatchUpload(interaction, preselect);
  },
  async autocomplete(interaction) {
    const targets = await uploadTargets(db, interaction.user.id, interaction.options.getFocused());
    await interaction.respond(galleryChoiceList(targets));
  },
};

export function createBotBatchDeps(client: Client): BatchDeps {
  return {
    getDestination: (userId) => destinationForUser(client, userId),
    getTargets: async (userId) => (await uploadTargets(db, userId, '', Infinity)).map((g) => ({ id: g.id, name: g.name })),
    requireTargets: (userId, galleryIds) => requireUploadTargets(db, userId, galleryIds),
    storeBatch: async ({ userId, destination: dest, accesses, ready, caption }) => {
      const user = await client.users.fetch(userId);
      return storeReady(client, user, dest, accesses, ready, caption);
    },
    refreshAvatar: async (userId) => {
      const user = await client.users.fetch(userId);
      await refreshAvatarEmoji(client, user);
    },
    queue: oneUploadAtATime,
  };
}
