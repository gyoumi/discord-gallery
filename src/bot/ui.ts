// Small builders for Components V2 payloads as plain API JSON, so views are pure and easy to test.
import {
  ButtonStyle, ComponentType, MessageFlags,
  type APIActionRowComponent, type APIButtonComponentWithCustomId, type APIComponentInContainer,
  type APIComponentInMessageActionRow, type APIContainerComponent, type APIMessageTopLevelComponent,
  type APISelectMenuOption, type APIStringSelectComponent, type APITextDisplayComponent,
} from 'discord.js';

export type View = {
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
  allowedMentions: { parse: [] };
};

export const view = (...components: APIMessageTopLevelComponent[]): View => ({
  flags: MessageFlags.IsComponentsV2,
  components,
  allowedMentions: { parse: [] },
});

export const text = (content: string): APITextDisplayComponent => ({ type: ComponentType.TextDisplay, content });

export const container = (...components: APIComponentInContainer[]): APIContainerComponent => ({
  type: ComponentType.Container,
  components,
});

export const row = <T extends APIComponentInMessageActionRow>(...components: T[]): APIActionRowComponent<T> => ({
  type: ComponentType.ActionRow,
  components,
});

export const button = (
  customId: string,
  label: string,
  style: ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger = ButtonStyle.Secondary,
): APIButtonComponentWithCustomId => ({ type: ComponentType.Button, custom_id: customId, label, style });

export const select = (customId: string, placeholder: string, options: APISelectMenuOption[]): APIStringSelectComponent => ({
  type: ComponentType.StringSelect,
  custom_id: customId,
  placeholder,
  options,
});

/** Characters Discord markdown treats specially; a backslash before any of them shows it literally. */
const MARKDOWN = /[\\*_~`|<>#\-[\]()]/;

/** User-supplied text shown in markdown: every special character escaped, then cut to `max` characters. */
export function safe(value: string, max = 100): string {
  const chars = [...value].map((c) => (MARKDOWN.test(c) ? `\\${c}` : c));
  const escaped = chars.join('');
  if (escaped.length <= max) return escaped;
  let out = '';
  for (const c of chars) {
    if (out.length + c.length > max - 1) break;
    out += c;
  }
  return `${out}…`;
}

/** Text for fields that don't render markdown (select labels, alt text), cut to `max` characters. */
export const plain = (s: string, max = 100) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const capitalized = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** A file without a type (an image shown from a link) counts as an image. */
export const fileKind = (mime: string | null | undefined): 'image' | 'video' => (mime?.startsWith('video/') ? 'video' : 'image');

/** What to call files together: "image" or "video" when they're all one kind, else "file". */
export function kindOf(mimes: readonly (string | null | undefined)[]): 'image' | 'video' | 'file' {
  const kinds = new Set(mimes.map(fileKind));
  return kinds.size === 1 ? [...kinds][0]! : 'file';
}

/** "3 images", "1 video", or "2 images and 1 video". */
export function countFiles(mimes: readonly (string | null | undefined)[]): string {
  const videos = mimes.filter((m) => fileKind(m) === 'video').length;
  const images = mimes.length - videos;
  return [images && plural(images, 'image'), videos && plural(videos, 'video')].filter(Boolean).join(' and ');
}

/** "image 6", "videos 1–3", or "files 1–5" when they're mixed, for a run of files numbered from `start + 1`. */
export function fileRange(mimes: readonly (string | null | undefined)[], start: number): string {
  const kind = kindOf(mimes);
  return mimes.length === 1 ? `${kind} ${start + 1}` : `${kind}s ${start + 1}–${start + mimes.length}`;
}

/** Under every grid that a numbered menu or list refers to, since the grid itself shows no numbers. */
export const GRID_ORDER = '-# Numbered left to right, top to bottom.';
