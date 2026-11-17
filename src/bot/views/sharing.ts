import { ButtonStyle, ComponentType, TextInputStyle, type APIModalInteractionResponseCallbackData } from 'discord.js';
import { NAME_MAX } from '../../core/names.js';
import { button, container, plain, plural, row, safe, text, view, type View } from '../ui.js';

export const ids = {
  /** The same custom ID prefix as the `/galleries` invite buttons; `dm` marks the copy sent to the invitee's DMs. */
  inviteDm: (accept: boolean, galleryId: string) => `inv:${accept ? 'a' : 'd'}:${galleryId}:dm`,
  leave: (galleryId: string) => `lv:${galleryId}`,
  removeGallery: (galleryId: string) => `rg:${galleryId}`,
  /** Field IDs inside those forms. */
  removeOwn: 'remove',
  confirmName: 'name',
};

/** Installs the app to the user's account, so someone new can open galleries anywhere. */
export const installUrl = (applicationId: string) =>
  `https://discord.com/oauth2/authorize?client_id=${applicationId}&integration_type=1&scope=applications.commands`;

/** Sent to the invitee's DMs. */
export function inviteDmView(sharer: string, galleryId: string, galleryName: string): View {
  return view(
    container(
      text(`## You're invited\n**${safe(sharer, 60)}** invited you to **${safe(galleryName)}**.`),
      row(button(ids.inviteDm(true, galleryId), 'Accept', ButtonStyle.Success), button(ids.inviteDm(false, galleryId), 'Decline')),
    ),
  );
}

/** The invite DM once answered, or once the invite is gone: no buttons left to press. */
export const inviteClosedView = (message: string): View => view(container(text(message)));

export type SharedInput = {
  invitee: string;
  galleryName: string;
  status: 'invited' | 'already_invited';
  dm: 'sent' | 'failed' | 'skipped';
  installUrl: string;
};

export function sharedView({ invitee, galleryName, status, dm, installUrl }: SharedInput): View {
  const who = `**${safe(invitee, 60)}**`;
  const gallery = `**${safe(galleryName)}**`;
  const line =
    status === 'already_invited'
      ? `${who} already has an invite to ${gallery}. It's waiting in their \`/galleries\`.`
      : dm === 'sent'
        ? `Invited ${who} to ${gallery}. They'll get a DM to accept or decline.`
        : `Invited ${who} to ${gallery}. I couldn't DM them, so the invite is waiting in their \`/galleries\`.`;
  return view(container(text(`${line}\n-# They need the app to open galleries. If they don't have it, send them this link: <${installUrl}>`)));
}

/** `/leave`: confirms, and offers to take your uploads with you when you have any there. */
export function leaveForm(galleryId: string, galleryName: string, own: number): APIModalInteractionResponseCallbackData {
  return {
    custom_id: ids.leave(galleryId),
    title: `Leave ${plain(galleryName, 38)}?`,
    components: [
      { type: ComponentType.TextDisplay, content: "You'll need a new invite to come back." },
      ...(own
        ? [
            {
              type: ComponentType.Label as const,
              label: `Also remove my ${plural(own, 'upload')} from it`,
              description: "If not, they stay, but nobody can rename them or edit their captions until you're back.",
              component: { type: ComponentType.Checkbox as const, custom_id: ids.removeOwn },
            },
          ]
        : []),
    ],
  };
}

export function leftView(galleryName: string, removed: number, kept: number): View {
  const lines = [`You left **${safe(galleryName)}**.`];
  if (removed) lines.push(`-# Took ${plural(removed, 'image')} you uploaded out of it.`);
  if (kept) lines.push(`-# Your ${plural(kept, 'image')} stay${kept === 1 ? 's' : ''} there, locked until you're back.`);
  return view(container(text(lines.join('\n'))));
}

/** Discord's limit on an autocomplete choice's label. */
const CHOICE_MAX = 100;

/**
 * Each entry's label from the first of `tiers` that no other label reads the same as (ignoring case). Labels that clash
 * move on to the next tier together; the last tier ends with the entry's ID, so it never clashes.
 */
function distinctLabels<T>(items: T[], tiers: ((t: T) => string)[]): string[] {
  const level = items.map(() => 0);
  for (;;) {
    const labels = items.map((t, i) => tiers[level[i]!]!(t));
    const byLabel = new Map<string, number[]>();
    labels.forEach((l, i) => byLabel.set(l.toLowerCase(), [...(byLabel.get(l.toLowerCase()) ?? []), i]));
    const clashing = [...byLabel.values()].filter((g) => g.length > 1).flat().filter((i) => level[i]! < tiers.length - 1);
    if (!clashing.length) return labels;
    for (const i of clashing) level[i]!++;
  }
}

/** `name` followed by `suffix`, with the name cut short when both don't fit in a choice label. */
function fitted(name: string, suffix: string): string {
  const room = CHOICE_MAX - suffix.length;
  return (name.length > room ? `${name.slice(0, room - 1).trimEnd()}…` : name) + suffix;
}

/**
 * Gallery suggestions. Names can repeat, so labels that would read the same also show when the gallery was made (UTC),
 * and then its ID, which matters most for `/remove gallery`.
 */
export function galleryChoiceList(found: { id: string; name: string; createdAt: Date }[]): { name: string; value: string }[] {
  const created = (g: { createdAt: Date }) => ` · created ${g.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const labels = distinctLabels(found, [
    (g) => g.name,
    (g) => fitted(g.name, created(g)),
    (g) => fitted(g.name, `${created(g)} · ${g.id}`),
  ]);
  return found.map((g, i) => ({ name: labels[i]!, value: g.id }));
}

/** `/remove member` suggestions. Labels that would read the same, such as two people with one display name, show the user ID. */
export function memberChoices(people: { userId: string; name: string; pending: boolean }[]): { name: string; value: string }[] {
  const label = (p: (typeof people)[number]) => (p.pending ? `${p.name} (invited)` : p.name);
  const labels = distinctLabels(people, [label, (p) => `${label(p)} · ID ${p.userId}`]);
  return people.map((p, i) => ({ name: labels[i]!, value: p.userId }));
}

export function removedMemberView(r: { galleryName: string; name: string; was: 'member' | 'invite'; frozen: number }): View {
  const who = `**${safe(r.name, 60)}**`;
  const gallery = `**${safe(r.galleryName)}**`;
  if (r.was === 'invite') return view(container(text(`Cancelled ${who}'s invite to ${gallery}.`)));
  const lines = [`Removed ${who} from ${gallery}.`];
  if (r.frozen) lines.push(`-# Their ${plural(r.frozen, 'image')} stay${r.frozen === 1 ? 's' : ''} there, locked until they're back.`);
  return view(container(text(lines.join('\n'))));
}

/** `/remove gallery`: typing the name confirms it. */
export function removeGalleryForm(galleryId: string, galleryName: string): APIModalInteractionResponseCallbackData {
  return {
    custom_id: ids.removeGallery(galleryId),
    title: `Remove ${plain(galleryName, 36)}?`,
    components: [
      {
        type: ComponentType.TextDisplay,
        content: "This deletes the gallery for everyone in it. The images stay in each uploader's My uploads.",
      },
      {
        type: ComponentType.Label,
        label: 'Type the gallery name to confirm',
        component: {
          type: ComponentType.TextInput,
          custom_id: ids.confirmName,
          style: TextInputStyle.Short,
          placeholder: plain(galleryName),
          required: true,
          max_length: NAME_MAX,
        },
      },
    ],
  };
}

export const removedGalleryView = (galleryName: string): View =>
  view(container(text(`Removed **${safe(galleryName)}**. Its images are still in each uploader's My uploads.`)));

/** Case and surrounding spaces don't matter; anything else must match. */
export const confirmsName = (typed: string, galleryName: string) => typed.trim().toLowerCase() === galleryName.trim().toLowerCase();
