// Small builders for Components V2 payloads as plain API JSON, so views are pure and easy to test.
import {
  ButtonStyle, ComponentType, escapeMarkdown, MessageFlags,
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

/** User-supplied text shown in markdown: escaped, and cut to `max` characters. */
export function safe(value: string, max = 100): string {
  const cut = value.length > max ? `${value.slice(0, max - 1)}…` : value;
  return escapeMarkdown(cut);
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
