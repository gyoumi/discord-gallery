import { ComponentType, type APIModalInteractionResponseCallbackData } from 'discord.js';
import { kindOf, plural } from '../ui.js';
import type { Source } from '../upload.js';
import { describePlace, placeKey, type Place } from './storage.js';
import { captionField, formatSize, galleriesField } from './upload.js';

export const ids = {
  /** Copies a message's images: `sv:<key>:<placeKey>`, where the key finds the images remembered from the right-click. */
  copy: 'sv',
  /** Adds the user's own stored images to a gallery: `se:<channelId>:<messageId>`. */
  existing: 'se',
  gallery: 'gallery',
};

/** One storage message holds at most 10 files. */
export const MAX_SAVED = 10;

type Asset = { url: string; proxyURL?: string } | null;
type MessageImages = {
  attachments: ReadonlyMap<string, { name: string; url: string; size: number; contentType: string | null }>;
  embeds: readonly { image: Asset; thumbnail: Asset }[];
};

const nameFromUrl = (url: string) => {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').slice(0, 100) || 'image';
  } catch {
    return 'image';
  }
};

/**
 * A message's attached images and videos, then images shown from links (an embed's image, or else its thumbnail). A
 * link's image is fetched through Discord's media proxy, never from the site itself, so a message can't point the bot at
 * any address.
 */
export function imageSources(message: MessageImages): Source[] {
  const attached = [...message.attachments.values()]
    .filter((a) => a.contentType?.startsWith('image/') || a.contentType?.startsWith('video/'))
    .map(({ name, url, size, contentType }) => ({ name, url, size, contentType }));
  const shown = message.embeds.flatMap((e) => {
    const asset = e.image ?? e.thumbnail;
    return asset?.proxyURL ? [{ name: nameFromUrl(asset.url), url: asset.proxyURL }] : [];
  });
  return [...attached, ...shown];
}

function counted(mimes: readonly (string | null | undefined)[]) {
  const kind = kindOf(mimes);
  const total = mimes.length;
  return total > MAX_SAVED ? `The first ${MAX_SAVED} of ${total} ${kind}s` : total === 1 ? `The ${kind}` : `All ${total} ${kind}s`;
}

export function saveForm(
  key: string,
  mimes: readonly (string | null | undefined)[],
  targets: { id: string; name: string }[],
  sizeLimit: number,
  place: Place,
  caption: string | null,
): APIModalInteractionResponseCallbackData {
  return {
    custom_id: `${ids.copy}:${key}:${placeKey(place)}`,
    title: 'Add to gallery',
    components: [
      {
        type: ComponentType.TextDisplay,
        content:
          `${counted(mimes)} in this message will be copied to your storage and My uploads.\n` +
          `-# Saving to: ${describePlace(place)} · up to ${formatSize(sizeLimit)} per file · change with /storage`,
      },
      ...galleriesField(targets),
      captionField(caption ?? undefined),
    ],
  };
}

export function saveExistingForm(
  channelId: string,
  messageId: string,
  count: number,
  kind: 'image' | 'video' | 'file',
  targets: { id: string; name: string }[],
): APIModalInteractionResponseCallbackData {
  return {
    custom_id: `${ids.existing}:${channelId}:${messageId}`,
    title: 'Add to gallery',
    components: [
      {
        type: ComponentType.TextDisplay,
        content: `${count === 1 ? `This ${kind} is` : `These ${plural(count, kind)} are`} already in your storage and My uploads.`,
      },
      {
        type: ComponentType.Label,
        label: 'Add to',
        component: {
          type: ComponentType.StringSelect,
          custom_id: ids.gallery,
          placeholder: 'Pick a gallery',
          options: targets.map((t) => ({ label: t.name.slice(0, 100), value: t.id })),
        },
      },
    ],
  };
}
