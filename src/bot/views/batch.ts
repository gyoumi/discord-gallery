import { ButtonStyle, ComponentType } from 'discord.js';
import { container, row, safe, text, view, type View } from '../ui.js';
import { describePlace, type Place } from './storage.js';
import { formatSize } from './upload.js';

export type BatchUploadLinkInput = {
  url: string;
  place: Place;
  sizeLimit: number;
  preselectName?: string | null;
};

export function batchUploadLinkView({ url, place, sizeLimit, preselectName }: BatchUploadLinkInput): View {
  const lines = ['## Batch upload'];
  if (preselectName) {
    lines.push(`Preset to **${safe(preselectName)}** (you can change galleries on the page).`);
  } else {
    lines.push('Select as many photos and videos as you like in one go. Everything also goes into **My uploads**.');
  }
  lines.push(`-# Saving to: ${describePlace(place)} · up to ${formatSize(sizeLimit)} per file · change with \`/storage\``);
  lines.push("-# Don't share this private link — anyone with it can upload as you. It expires after 30 minutes of inactivity.");
  return view(
    container(
      text(lines.join('\n')),
      row({ type: ComponentType.Button, style: ButtonStyle.Link, label: 'Open batch uploader', url }),
    ),
  );
}
