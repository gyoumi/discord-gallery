import { ComponentType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { imageSources, saveExistingForm, saveForm } from '../../src/bot/views/save.js';

type Node = { type: number; component?: Node; content?: string; custom_id?: string; value?: string; options?: { value: string }[]; min_values?: number; required?: boolean };
const fields = (form: { components: unknown[] }) =>
  (form.components as Node[]).flatMap((n) => (n.component ? [n, n.component] : [n]));

const attachment = (name: string, contentType: string | null, size = 1000) =>
  [name, { name, url: `https://cdn.discordapp.com/attachments/1/2/${name}`, size, contentType }] as const;

describe('imageSources', () => {
  it('takes attached images and videos first, then images shown from links through Discord\'s proxy, skipping other files', () => {
    const message = {
      attachments: new Map([
        attachment('a.jpg', 'image/jpeg'),
        attachment('notes.pdf', 'application/pdf'),
        attachment('clip.mov', 'video/quicktime'),
        attachment('b.png', 'image/png'),
      ]),
      embeds: [
        { image: { url: 'https://i.imgur.com/x%20y.png', proxyURL: 'https://media.discordapp.net/external/x.png' }, thumbnail: null },
        { image: null, thumbnail: { url: 'https://example.com/preview.jpg?w=200', proxyURL: 'https://media.discordapp.net/external/p.jpg' } },
        { image: { url: 'http://169.254.169.254/latest' }, thumbnail: null },
        { image: null, thumbnail: null },
      ],
    };
    expect(imageSources(message)).toEqual([
      { name: 'a.jpg', url: 'https://cdn.discordapp.com/attachments/1/2/a.jpg', size: 1000, contentType: 'image/jpeg' },
      { name: 'clip.mov', url: 'https://cdn.discordapp.com/attachments/1/2/clip.mov', size: 1000, contentType: 'video/quicktime' },
      { name: 'b.png', url: 'https://cdn.discordapp.com/attachments/1/2/b.png', size: 1000, contentType: 'image/png' },
      { name: 'x y.png', url: 'https://media.discordapp.net/external/x.png' },
      { name: 'preview.jpg', url: 'https://media.discordapp.net/external/p.jpg' },
    ]);
  });

  it('finds nothing in a text-only message', () => {
    expect(imageSources({ attachments: new Map(), embeds: [] })).toEqual([]);
  });
});

describe('saveForm', () => {
  const place = { kind: 'dm' as const };

  it('remembers the images by key and the storage it showed, with the caption prefilled', () => {
    const form = saveForm('1400000000000000000', 3, [{ id: 'G1', name: 'Trip' }], 25 * 1024 * 1024, place, 'From Alex');
    expect(form.custom_id).toBe('sv:1400000000000000000:dm');
    const nodes = fields(form);
    expect(nodes[0]!.content).toContain('All 3 images in this message will be copied to your storage and My uploads.');
    expect(nodes.find((n) => n.custom_id === 'galleries')?.options?.map((o) => o.value)).toEqual(['G1']);
    expect(nodes.find((n) => n.custom_id === 'caption')?.value).toBe('From Alex');
  });

  it('says only the first 10 are copied, and leaves out the gallery list and caption when there are none', () => {
    const form = saveForm('1', 12, [], 25 * 1024 * 1024, place, null);
    const nodes = fields(form);
    expect(nodes[0]!.content).toContain('The first 10 of 12 images');
    expect(nodes.some((n) => n.custom_id === 'galleries')).toBe(false);
    expect(nodes.find((n) => n.custom_id === 'caption')?.value).toBeUndefined();
  });
});

describe('saveExistingForm', () => {
  it('asks for one gallery to add the stored images to', () => {
    const form = saveExistingForm('C1', 'M1', 2, [{ id: 'G1', name: 'Trip' }, { id: 'G2', name: 'Food' }]);
    expect(form.custom_id).toBe('se:C1:M1');
    const nodes = fields(form);
    expect(nodes[0]!.content).toBe('These 2 images are already in your storage and My uploads.');
    const select = nodes.find((n) => n.type === ComponentType.StringSelect)!;
    expect(select.custom_id).toBe('gallery');
    expect(select.options!.map((o) => o.value)).toEqual(['G1', 'G2']);
  });
});
