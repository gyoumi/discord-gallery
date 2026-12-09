import {
  ButtonStyle, ComponentType, SeparatorSpacingSize, TextInputStyle,
  type APIComponentInContainer, type APIMediaGalleryComponent, type APIModalInteractionResponseCallbackData,
} from 'discord.js';
import { SORTS, type Entry, type Page, type Sort, type Uploader } from '../../core/browse.js';
import type { GallerySummary, PendingInvite } from '../../core/galleries.js';
import type { GalleryAccess } from '../../core/permissions.js';
import { button, container, GRID_ORDER, plain, plural, row, safe, select, text, view, type View } from '../ui.js';
import { postIds } from './post-ids.js';

export const ids = {
  open: 'gl:open',
  invite: (accept: boolean, galleryId: string) => `inv:${accept ? 'a' : 'd'}:${galleryId}`,
  /** Page buttons carry the whole view state, so nothing is held in memory between presses. */
  page: (galleryId: string, page: number, sort: Sort, uploaderId?: string) =>
    `g:${galleryId}:p:${page}:s:${sort}${uploaderId ? `:u:${uploaderId}` : ''}`,
  /** The page indicator and the form it opens. */
  jump: (galleryId: string, sort: Sort, uploaderId?: string) => `gj:${galleryId}:${sort}${uploaderId ? `:${uploaderId}` : ''}`,
  /** "Filter by member…"; the picked value is an uploader ID or `all`. */
  filter: (galleryId: string, sort: Sort) => `gf:${galleryId}:${sort}`,
  details: (galleryId: string) => `gd:${galleryId}`,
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
  if (!list.owned.length && !list.shared.length) {
    const isNew = !list.invites.length && !list.uploads?.imageCount;
    parts.push(text(isNew ? '-# New here? Try `/help`, or create a gallery with `/create`.' : '-# Create a gallery with `/create`.'));
  }

  if (listed.length) {
    const options = listed.map((g) => ({
      label: g.kind === 'uploads' ? 'My uploads' : plain(g.name),
      value: g.id,
      description: counts(g),
    }));
    parts.push(row(select(ids.open, 'Open a gallery…', options)));
  }
  return view(container(...parts));
}

export const SORT_NAMES: Record<Sort, string> = { newest: 'Newest first', oldest: 'Oldest first', name: 'Name A–Z' };
const SORT_BUTTONS: Record<Sort, string> = { newest: '⇅ Newest', oldest: '⇅ Oldest', name: '⇅ A–Z' };
/**
 * Grid descriptions (alt text) count toward Discord's 4,000 text characters per message. Nine at this length plus the
 * header stay under it; the details view shows the full caption.
 */
const GRID_DESCRIPTION = 360;
const nextSort = (s: Sort) => SORTS[(SORTS.indexOf(s) + 1) % SORTS.length]!;

/** Scan-flagged images are blurred wherever other people can see them; the uploader sees My uploads as-is. */
export const spoilered = (kind: GalleryAccess['gallery']['kind'], e: Entry) => kind === 'shared' && e.scanFlags !== 0;

export type GalleryPageView = {
  access: GalleryAccess;
  page: Page;
  sort: Sort;
  urls: string[];
  notice?: string;
  /** Set for a "View together" message in a channel, which anyone there can browse. */
  post?: { posterName: string };
  /** Everyone with an entry in the gallery, most entries first; the member filter offers them. */
  uploaders?: Uploader[];
  /** The member filter, with the uploader's name already looked up. Ignored for My uploads. */
  filter?: { userId: string; name: string };
};

/** The value of the "Everyone" option, which clears the member filter. */
export const EVERYONE = 'all';
/** Select menus allow 25 options: Everyone and 24 members. */
const MAX_FILTER_MEMBERS = 24;

const byName = (a: Uploader, b: Uploader) => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
};
const byCount = (a: Uploader, b: Uploader) => b.count - a.count || byName(a, b);

/**
 * "Filter by member…": Everyone, then the members with the most entries (always including the active filter's, with
 * 0 images when none are left), by name. Shown for shared galleries with two or more uploaders, or whenever a filter
 * is on so it can be cleared.
 */
function memberFilter(customId: string, uploaders: Uploader[], filter: GalleryPageView['filter']) {
  if (uploaders.length < 2 && !filter) return null;
  const activeId = filter?.userId;
  const top = [...uploaders].sort(byCount).slice(0, MAX_FILTER_MEMBERS);
  const active = filter
    ? (uploaders.find((u) => u.userId === filter.userId) ?? { userId: filter.userId, name: filter.name, emojiId: null, count: 0 })
    : undefined;
  if (active && !top.includes(active)) top.splice(MAX_FILTER_MEMBERS - 1, 1, active);
  const options = [
    { label: 'Everyone', value: EVERYONE, default: !activeId },
    ...top.sort(byName).map((u) => ({
      label: plain(u.name),
      value: u.userId,
      description: plural(u.count, 'image'),
      ...(u.emojiId ? { emoji: { id: u.emojiId, name: `u_${u.userId}` } } : {}),
      default: u.userId === activeId,
    })),
  ];
  return row(select(customId, 'Filter by member…', options));
}

/**
 * The gallery: a 3×3 grid without labels, page and sort buttons, and a menu to open any image's details. Private views
 * offer View together; posted ones offer Close, and always blur flagged images since anyone may be looking.
 */
export function galleryView({ access, page, sort, urls, notice, post, uploaders = [], filter: wanted }: GalleryPageView): View {
  const { id, kind } = access.gallery;
  const filter = kind === 'shared' ? wanted : undefined;
  const uploaderId = filter?.userId;
  const uploadsTitle = post ? `${safe(post.posterName, 60)}'s uploads` : 'My uploads';
  const title = kind === 'uploads' ? uploadsTitle : safe(access.gallery.name);
  const where = page.pages > 1 ? `Page ${page.page} of ${page.pages}` : plural(page.total, 'image');
  const who = filter ? safe(filter.name, 60) : '';
  const by = post ? ` · Posted by ${safe(post.posterName, 60)}` : '';
  const empty = filter ? `No images by ${who}.` : post ? 'No images yet.' : 'No images yet. Add some with `/upload`.';
  const status = page.total ? `${where} · ${SORT_NAMES[sort]}${filter ? ` · By ${who}` : ''}${by}` : `${empty}${by}`;
  const order = page.entries.length ? `\n${GRID_ORDER}` : '';
  const header = text(`${notice ? `${notice}\n` : ''}## ${title}\n-# ${status}${order}`);
  const close = button(postIds.close, 'Close');
  const members = kind === 'shared' ? memberFilter(post ? postIds.filter(sort) : ids.filter(id, sort), uploaders, filter) : null;
  if (!page.entries.length) return view(container(header, ...(post ? [row(close)] : []), ...(members ? [members] : [])));

  const { entries } = page;
  const grid: APIMediaGalleryComponent = {
    type: ComponentType.MediaGallery,
    items: entries.map((e, i) => ({
      media: { url: urls[i]! },
      description: plain([e.name, e.caption, e.uploaderName].filter(Boolean).join(' · '), GRID_DESCRIPTION),
      spoiler: post ? e.scanFlags !== 0 : spoilered(kind, e),
    })),
  };
  const first = page.page === 1;
  const last = page.page === page.pages;
  const pageId = (p: number, s: Sort) => (post ? postIds.page(p, s, uploaderId) : ids.page(id, p, s, uploaderId));
  const indicator = post
    ? { ...button(postIds.at(page.page, sort, uploaderId), `${page.page} / ${page.pages}`), disabled: true }
    : { ...button(ids.jump(id, sort, uploaderId), `${page.page} / ${page.pages}`), disabled: page.pages === 1 };
  const nav = row(
    { ...button(pageId(page.page - 1, sort), '◀'), disabled: first },
    indicator,
    { ...button(pageId(page.page + 1, sort), '▶'), disabled: last },
    button(pageId(1, nextSort(sort)), SORT_BUTTONS[sort]),
    post ? close : button(postIds.postGallery(id, page.page, sort, uploaderId), 'View together'),
  );
  const details = select(
    post ? postIds.details : ids.details(id),
    'Image details…',
    entries.map((e, i) => ({
      label: plain(`${i + 1} · ${e.name}`),
      value: e.imageId,
      description: plain([e.caption, e.uploaderName].filter(Boolean).join(' · ')),
      ...(e.uploaderEmojiId ? { emoji: { id: e.uploaderEmojiId, name: `u_${e.uploaderId}` } } : {}),
    })),
  );
  return view(container(header, grid, nav, ...(members ? [members] : []), row(details)));
}

/** The "jump to page" form opened from the page indicator. */
export function jumpForm(galleryId: string, sort: Sort, uploaderId?: string): APIModalInteractionResponseCallbackData {
  return {
    custom_id: ids.jump(galleryId, sort, uploaderId),
    title: 'Go to page',
    components: [
      {
        type: ComponentType.Label,
        label: 'Page number',
        description: 'Numbers past the last page open the last page.',
        component: { type: ComponentType.TextInput, custom_id: 'page', style: TextInputStyle.Short, min_length: 1, max_length: 6 },
      },
    ],
  };
}
