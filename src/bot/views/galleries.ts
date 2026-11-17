import { ButtonStyle, ComponentType, SeparatorSpacingSize, type APIComponentInContainer } from 'discord.js';
import type { GallerySummary, PendingInvite } from '../../core/galleries.js';
import type { GalleryAccess } from '../../core/permissions.js';
import { button, container, plural, row, safe, select, text, view, type View } from '../ui.js';

export const ids = {
  open: 'gl:open',
  invite: (accept: boolean, galleryId: string) => `inv:${accept ? 'a' : 'd'}:${galleryId}`,
};

/** Select menus allow 25 options; the list shows the same galleries the menu offers. */
const MAX_LISTED = 25;
const MAX_INVITES = 5;
/** Escaped name length in the list, so 25 galleries and 5 invites stay under Discord's 4,000 text characters. */
const LISTED_NAME = 80;

type GalleryList = {
  invites: PendingInvite[];
  uploads: GallerySummary | null;
  owned: GallerySummary[];
  shared: GallerySummary[];
};

const counts = (g: GallerySummary) =>
  g.kind === 'uploads'
    ? plural(g.imageCount, 'image')
    : `${plural(g.imageCount, 'image')} · ${plural(g.memberCount, 'member')}`;

export function galleryListView(list: GalleryList, notice?: string): View {
  const listed = [...(list.uploads ? [list.uploads] : []), ...list.owned, ...list.shared].slice(0, MAX_LISTED);
  const hidden = (list.uploads ? 1 : 0) + list.owned.length + list.shared.length - listed.length;
  const parts: APIComponentInContainer[] = [text(notice ? `${notice}\n## Your galleries` : '## Your galleries')];

  const invites = list.invites.slice(0, MAX_INVITES);
  if (invites.length) {
    parts.push(text('### Invites'));
    for (const inv of invites) {
      const from = inv.inviterName ? ` from ${safe(inv.inviterName, 40)}` : '';
      parts.push(
        text(`**${safe(inv.galleryName, LISTED_NAME)}**${from}`),
        row(
          button(ids.invite(true, inv.galleryId), 'Accept', ButtonStyle.Success),
          button(ids.invite(false, inv.galleryId), 'Decline'),
        ),
      );
    }
    if (list.invites.length > invites.length) {
      parts.push(text(`-# ${plural(list.invites.length - invites.length, 'more invite')} after these.`));
    }
    parts.push({ type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small });
  }

  const section = (title: string, galleries: GallerySummary[]) => {
    const shown = galleries.filter((g) => listed.includes(g));
    if (shown.length) parts.push(text(`### ${title}\n${shown.map((g) => `**${safe(g.name, LISTED_NAME)}** · ${counts(g)}`).join('\n')}`));
  };
  if (list.uploads && listed.includes(list.uploads)) parts.push(text(`**My uploads** · ${counts(list.uploads)}`));
  section('Yours', list.owned);
  section('Shared with you', list.shared);
  if (hidden > 0) parts.push(text(`-# ${plural(hidden, 'more gallery', 'more galleries')} not shown.`));
  if (!list.owned.length && !list.shared.length) parts.push(text('-# Create a gallery with `/create`.'));

  if (listed.length) {
    const options = listed.map((g) => ({
      label: g.kind === 'uploads' ? 'My uploads' : safeLabel(g.name),
      value: g.id,
      description: counts(g),
    }));
    parts.push(row(select(ids.open, 'Open a gallery…', options)));
  }
  return view(container(...parts));
}

/** Select labels are plain text (no markdown), at most 100 characters. */
const safeLabel = (name: string) => (name.length > 100 ? `${name.slice(0, 99)}…` : name);

/** The gallery view. For now it shows the header and image count; the grid arrives in step 4. */
export function galleryView(access: GalleryAccess, notice?: string, imageCount = 0): View {
  const title = access.gallery.kind === 'uploads' ? 'My uploads' : safe(access.gallery.name);
  const status = imageCount ? `${plural(imageCount, 'image')}. Browsing them comes next.` : 'No images yet. Add some with `/upload`.';
  const header = `## ${title}\n-# ${status}`;
  return view(container(text(notice ? `${notice}\n${header}` : header)));
}
