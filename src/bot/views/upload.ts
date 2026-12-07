import {
  ButtonStyle, ComponentType, TextInputStyle,
  type APIComponentInContainer, type APIModalInteractionResponseCallbackData,
} from 'discord.js';
import { CAPTION_MAX, NAME_MAX } from '../../core/names.js';
import type { BatchImage, NamedImage } from '../../core/uploads.js';
import { button, capitalized, container, countFiles, fileKind, fileRange, GRID_ORDER, plural, row, safe, text, view, type View } from '../ui.js';
import { describePlace, placeKey, shortPlace, type Place } from './storage.js';

export const ids = {
  form: 'up',
  files: 'files',
  galleries: 'galleries',
  caption: 'caption',
  /** Button and form share the ID; the batch is found again from the storage message. */
  name: (messageId: string, start: number) => `nm:${messageId}:${start}`,
  /** Splits an oversized video; the key finds the upload request the bot remembers. */
  split: (key: string) => `sp:${key}`,
};

export const NAMES_PER_FORM = 5;
/** Discord's limit on files in one message. */
export const MAX_FILES_PER_MESSAGE = 10;

/** Plain-text label for selects and form fields, which don't render markdown. */
const label = (s: string, max = 100) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${+(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

export function uploadForm(
  targets: { id: string; name: string }[],
  preselect: string | null,
  sizeLimit: number,
  place: Place,
): APIModalInteractionResponseCallbackData {
  return {
    custom_id: `${ids.form}:${placeKey(place)}`,
    title: 'Upload photos and videos',
    components: [
      { type: ComponentType.TextDisplay, content: `-# Saving to: ${describePlace(place)} · up to ${formatSize(sizeLimit)} per file · change with /storage` },
      {
        type: ComponentType.Label,
        label: 'Photos and videos',
        description: 'Up to 10 (use /batch-upload for more). Original quality; private metadata is removed.',
        component: { type: ComponentType.FileUpload, custom_id: ids.files, min_values: 1, max_values: 10, file_types: ['image', 'video'] },
      },
      ...galleriesField(targets, preselect),
      captionField(),
    ],
  };
}

/** The optional "Also add to" gallery list, left out when the user isn't in any shared gallery. */
export const galleriesField = (targets: { id: string; name: string }[], preselect: string | null = null) =>
  targets.length
    ? [
        {
          type: ComponentType.Label as const,
          label: 'Also add to',
          description: 'Your My uploads always gets them.',
          component: {
            type: ComponentType.StringSelect as const,
            custom_id: ids.galleries,
            placeholder: 'Pick galleries (optional)',
            required: false,
            min_values: 0,
            max_values: targets.length,
            options: targets.map((t) => ({ label: label(t.name), value: t.id, default: t.id === preselect })),
          },
        },
      ]
    : [];

export const captionField = (value?: string) => ({
  type: ComponentType.Label as const,
  label: 'Caption',
  description: 'Optional. Added to every file in this upload.',
  component: {
    type: ComponentType.TextInput as const,
    custom_id: ids.caption,
    style: TextInputStyle.Paragraph,
    required: false,
    max_length: CAPTION_MAX,
    ...(value ? { value: value.slice(0, CAPTION_MAX) } : {}),
  },
});

/** A file the uploader had already stored: not posted again, but filed into the chosen galleries that lacked it. */
export type Repeat = {
  /** The `Ready.id` of the file in this upload. */
  id: string;
  /** The uploaded file's original name, for display only. */
  filename: string;
  /** The existing image's global name. */
  name: string;
  /** Galleries it was newly added to. */
  addedTo: string[];
};

/** A file not added to a gallery that already held the same content. `byYou`: the uploader added that entry. */
export type AlreadyIn = { gallery: string; name: string; by: string; byYou: boolean };

/** What `storeReady` did: `allRepeats` when every file was already stored, so nothing was posted. */
export type StoreResult =
  | {
      status: 'stored';
      messageId: string;
      place: Place;
      /** Global names of the newly stored files in upload order, with each one's URL for the preview strip. */
      images: { name: string; url: string; mime: string }[];
      galleries: string[];
      /** Names that came out different in a gallery because of a clash there. */
      differs: { gallery: string; image: number; name: string }[];
      repeats: Repeat[];
      alreadyIn: AlreadyIn[];
      skipped: string[];
    }
  | { status: 'allRepeats'; repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped: string[] };

export type UploadSummary = StoreResult & {
  /** `repeat`: the same bytes as an earlier file in this upload. */
  rejected: { filename: string; reason: string; repeat?: boolean }[];
  /** Videos over the size limit that can be split instead, with about how many parts they'd make. */
  splits: SplitOffer[];
};

export type SplitOffer = { key: string; filename: string; parts: number };

const numbered = (names: string[], from = 0) => names.map((n, i) => `${from + i + 1}. ${safe(n)}`).join('\n');

/** One upload can clash in up to 25 galleries per image, so only the first few are listed, to stay under 4,000 characters. */
const MAX_CLASH_NOTES = 5;

function clashNotes(clashes: { gallery: string; image: number; name: string; mime: string }[]): string[] {
  const lines = clashes
    .slice(0, MAX_CLASH_NOTES)
    .map((d) => `-# In ${safe(d.gallery, 60)}, ${fileKind(d.mime)} ${d.image + 1} is called ${safe(d.name)} (name taken).`);
  const more = clashes.length - MAX_CLASH_NOTES;
  if (more > 0) lines.push(`-# …and ${plural(more, 'more name')} changed because of clashes.`);
  return lines;
}

function rejectedLines(rejected: UploadSummary['rejected'], splits: SplitOffer[] = []): string | null {
  if (!rejected.length) return null;
  const lines = rejected.map((r) => `- ${safe(r.filename, 40)}: ${r.reason}`);
  if (splits.length) lines.push('-# A video over the limit can be split into parts that each fit, at full quality.');
  if (rejected.some((r) => r.repeat)) {
    lines.push(
      '-# Your phone sent the same photo more than once. Some pickers do this, such as Google Photos collections on ' +
        'Android; picking the photos from the main Photos view instead usually works.',
    );
  }
  return `**Not uploaded**\n${lines.join('\n')}`;
}

const listed = (galleries: string[], max = 3) => {
  const shown = galleries.slice(0, max).map((g) => safe(g, 60)).join(', ');
  return galleries.length > max ? `${shown} and ${galleries.length - max} more` : shown;
};

/** Like the clash notes, only the first few "already in" lines are listed, to stay under 4,000 characters. */
const MAX_ALREADY_IN = 10;

function repeatSections(s: Pick<UploadSummary, 'repeats' | 'alreadyIn'>): string[] {
  const sections: string[] = [];
  if (s.repeats.length) {
    const lines = s.repeats.map((r) => {
      const line = `- ${safe(r.filename, 40)}: already uploaded as **${safe(r.name)}**`;
      if (r.addedTo.length) return `${line}; added to ${listed(r.addedTo)}`;
      return s.alreadyIn.some((a) => a.name === r.name) ? `${line}; already in every gallery you picked` : line;
    });
    sections.push(`**Already uploaded**\n${lines.join('\n')}`);
  }
  if (s.alreadyIn.length) {
    const lines = s.alreadyIn
      .slice(0, MAX_ALREADY_IN)
      .map((a) => `- ${safe(a.name)} is already in ${safe(a.gallery, 60)} (added by ${a.byYou ? 'you' : safe(a.by, 60)}), so it wasn't added again`);
    const more = s.alreadyIn.length - MAX_ALREADY_IN;
    if (more > 0) lines.push(`-# …and ${more} more already in a gallery.`);
    sections.push(`**Already in a gallery**\n${lines.join('\n')}`);
  }
  return sections;
}

const skippedNote = (skipped: string[]) => (skipped.length ? [`-# Not added to ${listed(skipped)}: you're no longer a member.`] : []);

export function uploadResultView(s: UploadSummary): View {
  switch (s.status) {
    case 'stored':
      return storedView(s);
    case 'allRepeats':
      return nothingNewView(s);
    default:
      return s satisfies never;
  }
}

/** Every file was already uploaded, so nothing was posted: no preview strip and no naming buttons. */
function nothingNewView(s: Extract<UploadSummary, { status: 'allRepeats' }>): View {
  const parts: APIComponentInContainer[] = [text(['## Nothing new uploaded', ...repeatSections(s)].join('\n'))];
  const notes = skippedNote(s.skipped);
  if (notes.length) parts.push(text(notes.join('\n')));
  const rejected = rejectedLines(s.rejected, s.splits);
  if (rejected) parts.push(text(rejected));
  return view(container(...parts, ...splitRows(s.splits)));
}

function storedView(s: Extract<UploadSummary, { status: 'stored' }>): View {
  const where = listed(['My uploads', ...s.galleries], 4);
  const mimes = s.images.map((i) => i.mime);
  const parts: APIComponentInContainer[] = [
    text(`## Uploaded ${countFiles(mimes)}\n-# Saved to ${shortPlace(s.place)} · in ${where}\n${GRID_ORDER}`),
    {
      type: ComponentType.MediaGallery,
      items: s.images.map((img, i) => ({ media: { url: img.url }, description: label(`${i + 1} · ${img.name}`) })),
    },
    text(numbered(s.images.map((i) => i.name))),
  ];
  const notes = [
    ...clashNotes(s.differs.map((d) => ({ ...d, mime: mimes[d.image]! }))),
    ...skippedNote(s.skipped),
  ];
  if (notes.length) parts.push(text(notes.join('\n')));
  for (const section of repeatSections(s)) parts.push(text(section));
  const rejected = rejectedLines(s.rejected, s.splits);
  if (rejected) parts.push(text(rejected));

  const buttons = [];
  for (let start = 0; start < s.images.length; start += NAMES_PER_FORM) {
    const range = fileRange(mimes.slice(start, start + NAMES_PER_FORM), start);
    buttons.push(button(ids.name(s.messageId, start), `Name ${range}`, ButtonStyle.Primary));
  }
  parts.push(row(...buttons), ...splitRows(s.splits));
  return view(container(...parts));
}

/** Five buttons fit in a row. */
function splitRows(splits: SplitOffer[]) {
  const buttons = splits.map((s) => {
    const parts = ` into about ${s.parts} parts`;
    return button(ids.split(s.key), `Split ${label(s.filename, 80 - 'Split '.length - parts.length)}${parts}`);
  });
  return Array.from({ length: Math.ceil(buttons.length / 5) }, (_, i) => row(...buttons.slice(i * 5, i * 5 + 5)));
}

export function nothingUploadedView(rejected: UploadSummary['rejected'], splits: SplitOffer[] = []): View {
  return view(container(text(`## Nothing uploaded\n${rejectedLines(rejected, splits) ?? ''}`), ...splitRows(splits)));
}

export function namingForm(messageId: string, start: number, batch: BatchImage[]): APIModalInteractionResponseCallbackData {
  const slice = batch.slice(start, start + NAMES_PER_FORM);
  return {
    custom_id: ids.name(messageId, start),
    title: `Name ${fileRange(slice.map((img) => img.mime), start)}`,
    components: slice.map((img, i) => ({
      type: ComponentType.Label,
      label: `${capitalized(fileKind(img.mime))} ${start + i + 1}`,
      description: label(img.originalFilename),
      component: {
        type: ComponentType.TextInput,
        custom_id: img.id,
        style: TextInputStyle.Short,
        required: false,
        max_length: NAME_MAX,
        value: img.name,
      },
    })),
  };
}

export function namedView(named: (NamedImage & { position: number; mime: string })[]): View {
  if (!named.length) return view(container(text('No names changed.')));
  const lines = named.map((n) => `${n.position + 1}. ${safe(n.name)}`);
  const notes = clashNotes(named.flatMap((n) => n.differs.map((d) => ({ ...d, image: n.position, mime: n.mime }))));
  return view(container(text([`**Renamed**`, ...lines, ...notes].join('\n'))));
}
