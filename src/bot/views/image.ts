import { ComponentType } from 'discord.js';
import type { Entry } from '../../core/browse.js';
import type { GalleryAccess } from '../../core/permissions.js';
import { container, plain, safe, text, view, type View } from '../ui.js';
import { spoilered } from './galleries.js';
import { formatSize } from './upload.js';

/** Users without an avatar get one of Discord's default ones, picked from their ID. */
export function avatarUrl(userId: string, hash: string | null): string {
  if (hash) return `https://cdn.discordapp.com/avatars/${userId}/${hash}.png?size=128`;
  const index = /^\d+$/.test(userId) ? Number((BigInt(userId) >> 22n) % 6n) : 0;
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

/** One image with its entry name, caption and uploader. The original filename is shown only to the uploader. */
export function entryView(access: GalleryAccess, e: Entry, url: string, viewerId: string): View {
  const lines = [`## ${safe(e.name)}`];
  if (e.caption) lines.push(safe(e.caption, 1000));
  const uploaded = Math.floor(e.uploadedAt.getTime() / 1000);
  lines.push(`-# Uploaded by ${safe(e.uploaderName, 40)} · <t:${uploaded}:D> · ${formatSize(e.size)}`);
  if (e.uploaderId === viewerId) lines.push(`-# Original file: ${safe(e.originalFilename)}`);
  return view(
    container(
      {
        type: ComponentType.Section,
        components: [text(lines.join('\n'))],
        accessory: { type: ComponentType.Thumbnail, media: { url: avatarUrl(e.uploaderId, e.uploaderAvatarHash) } },
      },
      {
        type: ComponentType.MediaGallery,
        items: [{ media: { url }, description: plain(e.name, 500), spoiler: spoilered(access.gallery.kind, e) }],
      },
    ),
  );
}
