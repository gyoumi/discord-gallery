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

/** Under every grid that a numbered menu or list refers to, since the grid itself shows no numbers. */
export const GRID_ORDER = '-# Numbered left to right, top to bottom.';
