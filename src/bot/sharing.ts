import {
  DiscordAPIError, RESTJSONErrorCodes,
  type AutocompleteInteraction, type ChatInputCommandInteraction, type SlashCommandStringOption, type User,
} from 'discord.js';
import { Denied, deny } from '../core/errors.js';
import { getAccess, listGalleries, removeGallery, removeGalleryRefusal, requireAccess } from '../core/galleries.js';
import { can } from '../core/permissions.js';
import {
  countOwnEntries, galleriesWithRole, invite, leaveGallery, leaveRefusal, removablePeople, removeMember, respondToInvite,
} from '../core/sharing.js';
import { uploadTargets } from '../core/uploads.js';
import type { Profile } from '../core/users.js';
import { db } from '../db/client.js';
import { describeError } from '../ops/log.js';
import { renderGallery } from './browse.js';
import { command, ephemeral, type Command, type ComponentHandler, type ModalHandler } from './handlers.js';
import { pickOption, SNOWFLAKE, ULID } from './pick.js';
import { safe } from './ui.js';
import { galleryListView } from './views/galleries.js';
import {
  confirmsName, galleryChoiceList, ids, installUrl, inviteClosedView, inviteDmView, leaveForm, leftView, memberChoices, removedGalleryView,
  removedMemberView, removeGalleryForm, sharedView,
} from './views/sharing.js';

type Candidates = (query: string, limit: number) => Promise<{ id: string; name: string; createdAt: Date }[]>;

/** Autocomplete suggestions carry the gallery ID; typed text must name one gallery (see `pickOption`). */
async function galleryOption(raw: string, candidates: Candidates, missing = "You're not in a gallery called {name}."): Promise<string> {
  const byId = ULID.test(raw) ? (await candidates('', Infinity)).find((g) => g.id === raw) : undefined;
  const byName = await candidates(raw.trim(), Infinity);
  return pickOption(raw, byId, byName, (g) => g.id, { missing, ambiguous: 'More than one gallery matches {name}.' }).id;
}

const NOT_OWNED = "You don't own a gallery called {name}.";

const profileOf = (user: User): Profile => ({ id: user.id, displayName: user.globalName ?? user.username, avatarHash: user.avatar });

async function galleryChoices(interaction: AutocompleteInteraction, candidates: Candidates) {
  const found = await candidates(interaction.options.getFocused(), 25);
  await interaction.respond(galleryChoiceList(found));
}

const galleryOptionFor = (description: string) => (o: SlashCommandStringOption) =>
  o.setName('gallery').setDescription(description).setRequired(true).setAutocomplete(true);

/** DMs the invitee. Fails quietly when they don't accept DMs from the bot; the invite still shows in `/galleries`. */
async function sendInvite(invitee: User, sharer: string, galleryId: string, galleryName: string): Promise<'sent' | 'failed'> {
  try {
    await invitee.send(inviteDmView(sharer, galleryId, galleryName));
    return 'sent';
  } catch (error) {
    if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser)) {
      console.warn('Sending an invite DM failed', describeError(error));
    }
    return 'failed';
  }
}

export const share: Command = {
  data: command('share', 'Invite someone to a gallery')
    .addStringOption(galleryOptionFor('Gallery to share'))
    .addUserOption((o) => o.setName('user').setDescription('Who to invite').setRequired(true)),
  async run(interaction) {
    const sharer = interaction.user;
    const mine: Candidates = (q, l) => uploadTargets(db, sharer.id, q, l);
    const galleryId = await galleryOption(interaction.options.getString('gallery', true), mine);
    const invitee = interaction.options.getUser('user', true);
    if (invitee.bot) deny("Bots can't join galleries.");
    const { status, galleryName } = await invite(db, sharer.id, galleryId, profileOf(invitee));
    const dm = status === 'invited' ? await sendInvite(invitee, profileOf(sharer).displayName, galleryId, galleryName) : 'skipped';
    await interaction.editReply(
      sharedView({ invitee: profileOf(invitee).displayName, galleryName, status, dm, installUrl: installUrl(interaction.applicationId) }),
    );
  },
  autocomplete: (interaction) => galleryChoices(interaction, (q, l) => uploadTargets(db, interaction.user.id, q, l)),
};

export const leave: Command = {
  data: command('leave', 'Leave a gallery someone shared with you').addStringOption(galleryOptionFor('Gallery to leave')),
  defer: 'form',
  async run(interaction) {
    const userId = interaction.user.id;
    // Any gallery you're in, so an owner who types their gallery's name hears why they can't leave it.
    const galleryId = await galleryOption(interaction.options.getString('gallery', true), (q, l) => uploadTargets(db, userId, q, l));
    const access = await requireAccess(db, userId, galleryId, can.leave, leaveRefusal);
    const own = await countOwnEntries(db, userId, galleryId);
    await interaction.showModal(leaveForm(galleryId, access.gallery.name, own));
  },
  autocomplete: (interaction) => galleryChoices(interaction, (q, l) => galleriesWithRole(db, interaction.user.id, 'member', q, l)),
};

const submitLeave: ModalHandler = {
  prefix: 'lv',
  async run(interaction, [galleryId]) {
    if (!galleryId) return;
    const userId = interaction.user.id;
    const removeOwnEntries = interaction.fields.fields.has(ids.removeOwn) && interaction.fields.getCheckbox(ids.removeOwn);
    const { galleryName, removedEntries } = await leaveGallery(db, userId, galleryId, { removeOwnEntries });
    const kept = removeOwnEntries ? 0 : await countOwnEntries(db, userId, galleryId);
    await interaction.editReply(leftView(galleryName, removedEntries, kept));
  },
};

const owned = (userId: string): Candidates => (q, l) => galleriesWithRole(db, userId, 'owner', q, l);

async function removeMemberCommand(interaction: ChatInputCommandInteraction) {
  const ownerId = interaction.user.id;
  const galleryId = await galleryOption(interaction.options.getString('gallery', true), owned(ownerId), NOT_OWNED);
  const raw = interaction.options.getString('member', true);
  const people = (query: string) => removablePeople(db, ownerId, galleryId, query, Infinity);
  const byId = SNOWFLAKE.test(raw) ? (await people('')).find((p) => p.userId === raw) : undefined;
  const { userId } = pickOption(raw, byId, await people(raw.trim()), (p) => p.userId, {
    missing: 'Nobody called {name} is in that gallery or invited to it.',
    ambiguous: 'More than one person matches {name}.',
  });
  await interaction.editReply(removedMemberView(await removeMember(db, ownerId, galleryId, userId)));
}

async function removeGalleryCommand(interaction: ChatInputCommandInteraction) {
  const ownerId = interaction.user.id;
  const galleryId = await galleryOption(interaction.options.getString('gallery', true), owned(ownerId), NOT_OWNED);
  const access = await requireAccess(db, ownerId, galleryId, can.removeGallery, removeGalleryRefusal);
  await interaction.showModal(removeGalleryForm(galleryId, access.gallery.name));
}

export const remove: Command = {
  data: command('remove', 'Remove a member from a gallery you own, or the gallery itself')
    .addSubcommand((s) =>
      s
        .setName('member')
        .setDescription('Remove someone from a gallery you own, or cancel their invite')
        .addStringOption(galleryOptionFor('Gallery you own'))
        .addStringOption((o) => o.setName('member').setDescription('Who to remove').setRequired(true).setAutocomplete(true)),
    )
    .addSubcommand((s) =>
      s.setName('gallery').setDescription('Delete a gallery you own, for everyone in it').addStringOption(galleryOptionFor('Gallery to delete')),
    ),
  defer: (interaction) => (interaction.options.getSubcommand() === 'gallery' ? 'form' : 'reply'),
  run: (interaction) =>
    interaction.options.getSubcommand() === 'gallery' ? removeGalleryCommand(interaction) : removeMemberCommand(interaction),
  async autocomplete(interaction) {
    const ownerId = interaction.user.id;
    const focused = interaction.options.getFocused(true);
    if (focused.name !== 'member') return galleryChoices(interaction, owned(ownerId));
    const raw = interaction.options.getString('gallery') ?? '';
    const galleryId = await galleryOption(raw, owned(ownerId), NOT_OWNED).catch(() => undefined);
    const people = galleryId ? await removablePeople(db, ownerId, galleryId, focused.value) : [];
    await interaction.respond(memberChoices(people));
  },
};

const submitRemoveGallery: ModalHandler = {
  prefix: 'rg',
  async run(interaction, [galleryId]) {
    if (!galleryId) return;
    const ownerId = interaction.user.id;
    const access = await requireAccess(db, ownerId, galleryId, can.removeGallery, removeGalleryRefusal);
    if (!confirmsName(interaction.fields.getTextInputValue(ids.confirmName), access.gallery.name)) {
      deny("That didn't match the gallery's name, so nothing was removed.");
    }
    const { name } = await removeGallery(db, ownerId, galleryId);
    await interaction.editReply(removedGalleryView(name));
  },
};

/** Accept / Decline, from `/galleries` or from the invite DM (`dm`), which is closed off once answered. */
const answerInvite: ComponentHandler = {
  prefix: 'inv',
  defer: 'update',
  async run(interaction, [choice, galleryId, from]) {
    if (!galleryId || (choice !== 'a' && choice !== 'd')) return;
    const userId = interaction.user.id;
    const accept = choice === 'a';
    let galleryName: string;
    try {
      ({ galleryName } = await respondToInvite(db, userId, galleryId, accept));
    } catch (error) {
      if (from !== 'dm' || !(error instanceof Denied)) throw error;
      await interaction.editReply(inviteClosedView(error.message));
      return;
    }
    const notice = accept ? `You joined **${safe(galleryName)}**.` : `Declined the invite to **${safe(galleryName)}**.`;
    await interaction.editReply(from === 'dm' ? inviteClosedView(notice) : galleryListView(await listGalleries(db, userId), notice));
    if (accept) {
      const access = await getAccess(db, userId, galleryId);
      if (access && can.view(access)) await interaction.followUp(ephemeral(await renderGallery(interaction.client.rest, access)));
    }
  },
};

export const sharingCommands: Command[] = [share, leave, remove];
export const sharingComponents: ComponentHandler[] = [answerInvite];
export const sharingModals: ModalHandler[] = [submitLeave, submitRemoveGallery];
