import { deny } from './errors.js';

/** Fits a select-menu label (100) with room for the `4 · ` grid prefix and a `-NN` suffix. */
export const NAME_MAX = 80;
export const CAPTION_MAX = 500;

/** Whitespace (including newlines and tabs) becomes single spaces; other control and format characters go. */
const collapse = (s: string) => s.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/ {2,}/g, ' ').trim();

export function cleanName(raw: string, what = 'Name'): string {
  const name = collapse(raw).slice(0, NAME_MAX).trim();
  if (!name) deny(`${what} can't be empty.`);
  return name;
}

export function cleanCaption(raw: string | null | undefined): string | null {
  const caption = (raw ?? '').replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' ? c : '')).trim();
  return caption ? caption.slice(0, CAPTION_MAX) : null;
}

/**
 * The name an image gets until someone renames it: the filename without its extension.
 * Phone pickers often send `image0.jpg`, so those use the EXIF date taken (`2026:11:14 17:42:03`) when there is one.
 */
export function defaultName(filename: string, exifTakenAt?: string | null): string {
  const base = collapse(filename.replace(/\.[^.]*$/, ''));
  const taken = exifTakenAt?.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2})/);
  if (taken && (/^image\d*$/i.test(base) || !base)) return `${taken[1]}-${taken[2]}-${taken[3]} ${taken[4]}.${taken[5]}`;
  return base.slice(0, NAME_MAX).trim() || 'Untitled';
}

/** "Name (part 2 of 5)" for a part of a split video, shortening the name so the suffix fits. */
export function partName(name: string, part: number, of: number): string {
  const suffix = ` (part ${part} of ${of})`;
  return name.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
}

/** `name`, or `name-2`, `name-3`… whichever isn't taken. `taken` holds lower-cased names. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = name.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}
