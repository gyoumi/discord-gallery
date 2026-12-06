import { ButtonStyle, ComponentType, MessageFlags } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { addStartView } from '../../src/bot/views/add.js';
import { batchUploadLinkView } from '../../src/bot/views/batch.js';
import { describePlace, type Place } from '../../src/bot/views/storage.js';
import { formatSize, uploadForm } from '../../src/bot/views/upload.js';

type Node = {
  type: number;
  components?: Node[];
  component?: Node;
  content?: string;
  custom_id?: string;
  label?: string;
  description?: string;
  url?: string;
  style?: number;
};

const walk = (nodes: Node[]): Node[] =>
  nodes.flatMap((n) => [n, ...walk(n.components ?? []), ...(n.component ? walk([n.component]) : [])]);
const nodesOf = (v: { components: unknown[] }) => walk(v.components as Node[]);
const textOf = (v: { components: unknown[] }) => nodesOf(v).map((n) => n.content ?? '').join('\n');

const SNOWFLAKE = '1312345678901234567';
const GALLERY_ID = '01JGALLERY0000000000000000';

describe('batchUploadLinkView', () => {
  const url = 'https://gallery.example.com/u/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

  it('renders a Components V2 link view with storage info, size limit, safety warning, expiry, and exact link button', () => {
    const place: Place = { kind: 'channel', channelId: SNOWFLAKE, guildName: 'Friends *' };
    const sizeLimit = 50 * 1024 * 1024;
    const v = batchUploadLinkView({ url, place, sizeLimit, preselectName: '**Kyoto_trip**' });
    const nodes = nodesOf(v);
    const body = textOf(v);

    expect(v.flags, 'uses Components V2').toBe(MessageFlags.IsComponentsV2);
    expect(v.allowedMentions, 'never pings').toEqual({ parse: [] });
    expect(nodes.length, 'within Discord 40-component limit').toBeLessThanOrEqual(40);
    expect(body.length, 'within Discord 4,000-character limit').toBeLessThanOrEqual(4000);

    const linkButtons = nodes.filter((n) => n.type === ComponentType.Button && n.style === ButtonStyle.Link);
    expect(
      linkButtons.map((b) => ({ label: b.label, url: b.url })),
      'renders an Open batch uploader link button with exact URL',
    ).toEqual([{ label: 'Open batch uploader', url }]);

    expect(body, 'shows storage destination description').toContain(describePlace(place));
    expect(body, 'shows formatted per-file size limit').toContain(formatSize(sizeLimit));
    expect(body, 'warns not to share the private link').toMatch(/don'?t share|do not share|never share/i);
    expect(body, 'states 30-minute inactivity expiry').toMatch(/30[\s-]*(min|minute)/i);
    expect(body, 'escapes markdown in preselectName').toContain('\\*\\*Kyoto\\_trip\\*\\*');
  });

  it('handles DM storage without a preselected gallery and stays within limits on long markdown names', () => {
    const dm = batchUploadLinkView({ url, place: { kind: 'dm' }, sizeLimit: 20 * 1024 * 1024, preselectName: null });
    expect(dm.flags, 'DM view uses Components V2').toBe(MessageFlags.IsComponentsV2);
    expect(dm.allowedMentions, 'DM view never pings').toEqual({ parse: [] });
    expect(textOf(dm), 'DM view shows DM storage description').toContain(describePlace({ kind: 'dm' }));
    expect(textOf(dm), 'DM view shows 20 MB limit').toContain('20 MB');

    const worst = batchUploadLinkView({
      url,
      place: { kind: 'channel', channelId: SNOWFLAKE, guildName: '*'.repeat(100) },
      sizeLimit: 100 * 1024 * 1024,
      preselectName: '_'.repeat(100),
    });
    expect(nodesOf(worst).length, 'worst-case component count <= 40').toBeLessThanOrEqual(40);
    expect(textOf(worst).length, 'worst-case text length <= 4000').toBeLessThanOrEqual(4000);
  });
});

describe('addStartView', () => {
  it('renders Upload new, Batch upload (ab:<id>), and Pick from my uploads buttons', () => {
    const v = addStartView({ id: GALLERY_ID, name: 'Kyoto_trip' });
    const buttons = nodesOf(v).filter((n) => n.type === ComponentType.Button);

    expect(
      buttons.map((b) => [b.label, b.custom_id]),
      'buttons offered by /add start view',
    ).toEqual([
      ['Upload new', `au:${GALLERY_ID}`],
      ['Batch upload', `ab:${GALLERY_ID}`],
      ['Pick from my uploads', `ap:${GALLERY_ID}:1`],
    ]);
  });
});

describe('uploadForm', () => {
  it('points to /batch-upload in the FileUpload label description within Discord 100-character limit', () => {
    const form = uploadForm([], null, 20 * 1024 * 1024, { kind: 'dm' });
    const fileLabel = (form.components as Node[]).find(
      (n) => n.type === ComponentType.Label && n.component?.type === ComponentType.FileUpload,
    );

    expect(fileLabel, 'FileUpload label component present').toBeDefined();
    expect(fileLabel!.description ?? '', 'FileUpload description mentions /batch-upload').toContain('/batch-upload');
    expect((fileLabel!.description ?? '').length, 'FileUpload description fits Discord 100-char limit').toBeLessThanOrEqual(100);
  });
});
