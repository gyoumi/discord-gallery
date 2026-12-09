import {
  ButtonStyle, ComponentType, TextInputStyle, type APIComponentInContainer, type APIModalInteractionResponseCallbackData,
} from 'discord.js';
import type { Entry } from '../../core/browse.js';
import { CAPTION_MAX, NAME_MAX } from '../../core/names.js';
import { can, type GalleryAccess } from '../../core/permissions.js';
import { button, container, fileKind, plain, plural, row, safe, text, view, type View } from '../ui.js';
import { spoilered } from './galleries.js';
import { postIds } from './post-ids.js';
import { formatSize } from './upload.js';

export const ids = {
  /** Re-renders the image view; also Cancel on the delete confirmation. */
  view: (galleryId: string, imageId: string) => `im:vw:${galleryId}:${imageId}`,
  addTo: (galleryId: string, imageId: string) => `im:ad:${galleryId}:${imageId}`,
  remove: (galleryId: string, imageId: string) => `im:rm:${galleryId}:${imageId}`,
  delete: (galleryId: string, imageId: string) => `im:dl:${galleryId}:${imageId}`,
  confirmDelete: (galleryId: string, imageId: string) => `im:dx:${galleryId}:${imageId}`,
  /** Buttons and the forms they open share the ID. */
  rename: (galleryId: string, imageId: string) => `imf:rn:${galleryId}:${imageId}`,
  caption: (galleryId: string, imageId: string) => `imf:cp:${galleryId}:${imageId}`,
  field: 'value',
};

/** Users without an avatar get one of Discord's default ones, picked from their ID. */
export function avatarUrl(userId: string, hash: string | null): string {
  if (hash) return `https://cdn.discordapp.com/avatars/${userId}/${hash}.png?size=128`;
  const index = /^\d+$/.test(userId) ? Number((BigInt(userId) >> 22n) % 6n) : 0;
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

const MAX_LISTED_GALLERIES = 5;

function listed(names: string[]): string {
  const shown = names.slice(0, MAX_LISTED_GALLERIES).map((n) => safe(n, 60)).join(', ');
  const more = names.length - MAX_LISTED_GALLERIES;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

export type EntryViewInput = {
  access: GalleryAccess;
  entry: Entry;
  url: string;
  viewerId: string;
  /** Galleries holding this image that the viewer can open. */
  galleries: string[];
  notice?: string;
};

/**
 * One image with its entry name, caption and uploader, plus the actions this viewer may take. The original filename is
 * shown only to the uploader.
 */
export function entryView({ access, entry: e, url, viewerId, galleries, notice }: EntryViewInput): View {
  const g = access.gallery.id;
  const lines = notice ? [notice] : [];
  lines.push(`## ${safe(e.name)}`);
  if (e.caption) lines.push(safe(e.caption, 1000));
  const uploaded = Math.floor(e.uploadedAt.getTime() / 1000);
  lines.push(`-# Uploaded by ${safe(e.uploaderName, 40)} · <t:${uploaded}:D> · ${formatSize(e.size)}`);
  if (galleries.length) lines.push(`-# In: ${listed(galleries)}`);
  if (e.uploaderId === viewerId) lines.push(`-# Original file: ${safe(e.originalFilename)}`);

  const actions = [];
  if (can.editEntry(access, viewerId, e.uploaderId)) {
    actions.push(button(ids.rename(g, e.imageId), 'Rename'), button(ids.caption(g, e.imageId), 'Edit caption'));
  }
  if (can.addImage(access, viewerId, e.uploaderId)) actions.push(button(ids.addTo(g, e.imageId), 'Add to gallery'));
  if (can.removeEntry(access)) actions.push(button(ids.remove(g, e.imageId), 'Remove from gallery'));
  if (e.uploaderId === viewerId) actions.push(button(ids.delete(g, e.imageId), 'Delete everywhere', ButtonStyle.Danger));
  if (can.post(access)) actions.push(button(postIds.postImage(g, e.imageId), 'View together'));
  const rows = [actions.slice(0, 5), actions.slice(5)].filter((r) => r.length).map((r) => row(...r));

  return view(container(...entryBody(e, url, lines, spoilered(access.gallery.kind, e)), ...rows));
}

function entryBody(e: Entry, url: string, lines: string[], spoiler: boolean): APIComponentInContainer[] {
  return [
    {
      type: ComponentType.Section,
      components: [text(lines.join('\n'))],
      accessory: { type: ComponentType.Thumbnail, media: { url: avatarUrl(e.uploaderId, e.uploaderAvatarHash) } },
    },
    { type: ComponentType.MediaGallery, items: [{ media: { url }, description: plain(e.name, 500), spoiler }] },
  ];
}

export type PublicEntryInput = {
  entry: Entry;
  url: string;
  /** Null for My uploads, which has no name worth showing to others. */
  galleryName: string | null;
  posterName: string;
  /** A posted message gets Close; the private read-only copy opened from a post doesn't. */
  posted: boolean;
};

/**
 * An image as anyone may see it, through a post: name, caption and uploader, never the original filename or the other
 * galleries holding it. Flagged images stay blurred.
 */
export function publicEntryView({ entry: e, url, galleryName, posterName, posted }: PublicEntryInput): View {
  const lines = [`## ${safe(e.name)}`];
  if (e.caption) lines.push(safe(e.caption, 1000));
  lines.push(`-# Uploaded by ${safe(e.uploaderName, 40)} · <t:${Math.floor(e.uploadedAt.getTime() / 1000)}:D>`);
  const from = galleryName ? `From ${safe(galleryName, 60)} · ` : '';
  lines.push(`-# ${from}Posted by ${safe(posterName, 40)}`);
  const close = posted ? [row(button(postIds.close, 'Close'))] : [];
  return view(container(...entryBody(e, url, lines, e.scanFlags !== 0), ...close));
}

/** `entryCount` includes the My uploads entry, which isn't counted as one of the galleries. */
export function deleteConfirmView(galleryId: string, e: Entry, entryCount: number): View {
  const others = entryCount - 1;
  const where =
    others > 1 ? `all ${plural(others, 'gallery', 'galleries')} it's in and My uploads`
    : others === 1 ? 'the 1 gallery it\'s in and My uploads'
    : 'My uploads';
  return view(
    container(
      text(`## Delete ${safe(e.name)} everywhere?\nIt's removed from ${where}, and its stored file is deleted. This can't be undone.`),
      row(
        button(ids.confirmDelete(galleryId, e.imageId), 'Delete everywhere', ButtonStyle.Danger),
        button(ids.view(galleryId, e.imageId), 'Cancel'),
      ),
    ),
  );
}

export const doneView = (message: string): View => view(container(text(message)));

export function renameForm(galleryId: string, e: Entry, inUploads: boolean): APIModalInteractionResponseCallbackData {
  return {
    custom_id: ids.rename(galleryId, e.imageId),
    title: `Rename ${fileKind(e.mime)}`,
    components: [
      {
        type: ComponentType.Label,
        label: 'Name',
        description: inUploads
          ? `Your name for this ${fileKind(e.mime)}. Galleries keep the names they have.`
          : 'The name in this gallery only. Other galleries keep theirs.',
        component: {
          type: ComponentType.TextInput,
          custom_id: ids.field,
          style: TextInputStyle.Short,
          min_length: 1,
          max_length: NAME_MAX,
          value: e.name,
        },
      },
    ],
  };
}

export function captionForm(galleryId: string, e: Entry): APIModalInteractionResponseCallbackData {
  return {
    custom_id: ids.caption(galleryId, e.imageId),
    title: 'Edit caption',
    components: [
      {
        type: ComponentType.Label,
        label: 'Caption',
        description: 'In this gallery only. Leave empty to remove it.',
        component: {
          type: ComponentType.TextInput,
          custom_id: ids.field,
          style: TextInputStyle.Paragraph,
          required: false,
          max_length: CAPTION_MAX,
          ...(e.caption ? { value: e.caption } : {}),
        },
      },
    ],
  };
}
