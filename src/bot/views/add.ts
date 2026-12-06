import {
  ButtonStyle, ComponentType, TextInputStyle,
  type APIComponentInContainer, type APIModalInteractionResponseCallbackData,
} from 'discord.js';
import type { AddedImage } from '../../core/add.js';
import type { Page } from '../../core/browse.js';
import { NAME_MAX } from '../../core/names.js';
import { button, capitalized, container, countFiles, fileKind, fileRange, GRID_ORDER, plain, plural, row, safe, select, text, view, type View } from '../ui.js';
import { ids as galleryIds } from './galleries.js';
import { ids as imageIds } from './image.js';
import { NAMES_PER_FORM } from './upload.js';

export const ids = {
  uploadNew: (galleryId: string) => `au:${galleryId}`,
  batchUpload: (galleryId: string) => `ab:${galleryId}`,
  pick: (galleryId: string, page: number) => `ap:${galleryId}:${page}`,
  picked: (galleryId: string) => `as:${galleryId}`,
  /**
   * Button and form share the ID; the batch is found again from when its entries were added. `size` is how many
   * images the numbered reply listed, so a button left stale by a removal refreshes the list instead of renumbering.
   */
  name: (galleryId: string, batch: string, size: number, start: number) => `an:${galleryId}:${batch}:${size}:${start}`,
  /** The image view's Add to gallery: which gallery to add it to. */
  imageTarget: (fromGalleryId: string, imageId: string) => `ig:${fromGalleryId}:${imageId}`,
};

type Target = { id: string; name: string };

export function addStartView(target: Target): View {
  return view(
    container(
      text(`## Add to ${safe(target.name)}\nUpload new photos and videos, or pick ones you've already uploaded.`),
      row(
        button(ids.uploadNew(target.id), 'Upload new', ButtonStyle.Primary),
        button(ids.batchUpload(target.id), 'Batch upload'),
        button(ids.pick(target.id, 1), 'Pick from my uploads'),
      ),
    ),
  );
}

/** `page` holds only the uploads not yet in the target gallery; `hasUploads` says whether My uploads has any at all. */
export type PickerInput = { target: Target; page: Page; urls: string[]; hasUploads: boolean };

/** A page of My uploads that aren't in the target gallery yet, with a multi-select of them. */
export function pickerView({ target, page, urls, hasUploads }: PickerInput): View {
  const where = page.pages > 1 ? `Page ${page.page} of ${page.pages}` : countFiles(page.entries.map((e) => e.mime));
  const header = text(`## Add to ${safe(target.name)}\n-# From My uploads that aren't here yet · ${where}\n${GRID_ORDER}`);
  if (!page.entries.length) {
    const why = hasUploads ? `Everything in My uploads is already in ${safe(target.name)}.` : 'Nothing in My uploads yet.';
    return view(
      container(
        text(`## Add to ${safe(target.name)}\n${why}`),
        row(button(ids.uploadNew(target.id), 'Upload new', ButtonStyle.Primary)),
      ),
    );
  }
  const parts: APIComponentInContainer[] = [
    header,
    {
      type: ComponentType.MediaGallery,
      items: page.entries.map((e, i) => ({ media: { url: urls[i]! }, description: plain(`${i + 1} · ${e.name}`) })),
    },
  ];
  if (page.pages > 1) {
    parts.push(
      row(
        { ...button(ids.pick(target.id, page.page - 1), '◀'), disabled: page.page === 1 },
        { ...button(`ap:${target.id}:${page.page}:at`, `${page.page} / ${page.pages}`), disabled: true },
        { ...button(ids.pick(target.id, page.page + 1), '▶'), disabled: page.page === page.pages },
      ),
    );
  }
  const options = page.entries.map((e, i) => ({ label: plain(`${i + 1} · ${e.name}`), value: e.imageId }));
  parts.push(row({ ...select(ids.picked(target.id), plain(`Add to ${target.name}…`, 150), options), min_values: 1, max_values: options.length }));
  return view(container(...parts));
}

/** The naming form after adding: each new entry prefilled with its current name. */
export function addNamingForm(galleryId: string, batch: string, start: number, images: AddedImage[]): APIModalInteractionResponseCallbackData {
  const slice = images.slice(start, start + NAMES_PER_FORM);
  return {
    custom_id: ids.name(galleryId, batch, images.length, start),
    title: `Name ${fileRange(slice.map((img) => img.mime), start)}`,
    components: slice.map((img, i) => ({
      type: ComponentType.Label,
      label: `${capitalized(fileKind(img.mime))} ${start + i + 1}`,
      description: plain(img.originalFilename),
      component: {
        type: ComponentType.TextInput,
        custom_id: img.imageId,
        style: TextInputStyle.Short,
        required: false,
        max_length: NAME_MAX,
        value: img.name,
      },
    })),
  };
}

export type AddedInput = {
  target: Target;
  batch: string;
  images: AddedImage[];
  /** Names that came out different from what was typed, because they were taken. */
  clashes: { imageId: string; name: string }[];
  already?: number;
  /** Some were removed since the list was shown, so its numbers changed. */
  renumbered?: boolean;
};

/** After adding (and after each naming form): the new entries, buttons to name them, and a way back. */
export function addedView({ target, batch, images, clashes, already = 0, renumbered = false }: AddedInput): View {
  const position = new Map(images.map((img, i) => [img.imageId, i]));
  const mimes = images.map((img) => img.mime);
  const lines = [`## Added ${countFiles(mimes)} to ${safe(target.name)}`];
  lines.push(images.map((img, i) => `${i + 1}. ${safe(img.name)}`).join('\n'));
  const notes = clashes.map((c) => {
    const i = position.get(c.imageId)!;
    return `-# ${capitalized(fileKind(mimes[i]))} ${i + 1} is called ${safe(c.name)} (name taken).`;
  });
  if (renumbered) notes.push(`-# Some of these were removed from ${safe(target.name)}, so the numbers changed.`);
  if (already) notes.push(`-# ${plural(already, 'other')} ${already === 1 ? 'was' : 'were'} already there.`);
  if (notes.length) lines.push(notes.join('\n'));

  const naming = [];
  for (let start = 0; start < images.length; start += NAMES_PER_FORM) {
    const range = fileRange(mimes.slice(start, start + NAMES_PER_FORM), start);
    naming.push(button(ids.name(target.id, batch, images.length, start), `Name ${range}`, ButtonStyle.Primary));
  }
  return view(
    container(
      text(lines.join('\n')),
      row(...naming, button(ids.pick(target.id, 1), 'Add more'), button(galleryIds.page(target.id, 1, 'newest'), 'Open gallery')),
    ),
  );
}

/** The image view's Add to gallery: which of your galleries to add it to. */
export function imageTargetsView(fromGalleryId: string, imageId: string, name: string, targets: Target[]): View {
  const back = button(imageIds.view(fromGalleryId, imageId), 'Back');
  if (!targets.length) {
    return view(
      container(
        text(`## Add ${safe(name)} to a gallery\nIt's already in every gallery you're in. Create another with \`/create\`.`),
        row(back),
      ),
    );
  }
  const options = targets.map((t) => ({ label: plain(t.name), value: t.id }));
  return view(
    container(
      text(`## Add ${safe(name)} to a gallery\nIt goes in under its My uploads name. Use Rename there to call it something else.`),
      row(select(ids.imageTarget(fromGalleryId, imageId), 'Pick a gallery…', options)),
      row(back),
    ),
  );
}