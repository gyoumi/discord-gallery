/*
 * UploadSummary, the input of uploadResultView, is a discriminated union on `status` (the dedup spec left the
 * "nothing new stored" shape open; this is the shape chosen):
 *   | { status: 'stored'; messageId; place; images; galleries; differs;   // as before, fresh files only
 *       repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped; rejected; splits }
 *   | { status: 'allRepeats';                                           // every file was already uploaded: nothing posted
 *       repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped; rejected; splits }
 *   Repeat = { id: string; filename: string; name: string; addedTo: string[] }   // id is the Ready id; filename for display
 *   AlreadyIn = { gallery: string; name: string; by: string; byYou: boolean }      // byYou: shown as "you"
 * A repeat line ends "; already in every gallery you picked" when its addedTo is empty and alreadyIn has an entry with
 * its name, and ends after the name when addedTo is empty and alreadyIn has none (no shared galleries were picked).
 */
import { ComponentType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { namedView, namingForm, nothingUploadedView, uploadForm, uploadResultView, type UploadSummary } from '../../src/bot/views/upload.js';

type Node = {
  type: number;
  components?: Node[];
  component?: Node;
  items?: { description: string }[];
  content?: string;
  custom_id?: string;
  label?: string;
  description?: string;
  value?: string;
  options?: { label: string; default?: boolean }[];
};

function walk(nodes: Node[]): Node[] {
  return nodes.flatMap((n) => [n, ...walk(n.components ?? []), ...(n.component ? walk([n.component]) : [])]);
}

const SNOWFLAKE = '1312345678901234567';

describe('uploadForm', () => {
  it('fits the 5-field limit and preselects the chosen gallery', () => {
    const targets = Array.from({ length: 25 }, (_, i) => ({ id: `G${i}`, name: 'n'.repeat(80) }));
    const form = uploadForm(targets, 'G3', 25 * 1024 * 1024, { kind: 'dm' });
    expect(form.components.length).toBeLessThanOrEqual(5);
    expect(form.custom_id).toBe('up:dm');
    const nodes = walk(form.components as Node[]);
    expect(nodes[0]!.content).toContain('Saving to: your DMs with the bot · up to 25 MB per file · change with /storage');
    const select = nodes.find((n) => n.custom_id === 'galleries')!;
    expect(select.options).toHaveLength(25);
    expect(select.options!.filter((o) => o.default).length).toBe(1);
  });

  it('leaves out the gallery picker when there are no galleries', () => {
    const place = { kind: 'channel', channelId: SNOWFLAKE, guildName: 'Friends *' } as const;
    const nodes = walk(uploadForm([], null, 50 * 1024 * 1024, place).components as Node[]);
    expect(nodes[0]!.content).toContain(`Saving to: <#${SNOWFLAKE}> in Friends \\* · up to 50 MB per file`);
    expect(uploadForm([], null, 1, place).custom_id).toBe(`up:${SNOWFLAKE}`);
    expect(nodes.some((n) => n.custom_id === 'galleries')).toBe(false);
    expect(nodes.some((n) => n.custom_id === 'files')).toBe(true);
  });
});

type StoredSummary = Extract<UploadSummary, { status: 'stored' }>;
type AllRepeatsSummary = Extract<UploadSummary, { status: 'allRepeats' }>;

const summary = (count: number, over: Partial<StoredSummary> = {}): StoredSummary => ({
  status: 'stored',
  messageId: SNOWFLAKE,
  place: { kind: 'dm' },
  images: Array.from({ length: count }, (_, i) => ({ name: `photo ${i + 1}`, url: `https://cdn.example/${i}.jpg`, mime: 'image/jpeg' })),
  galleries: ['Kyoto'],
  differs: [],
  rejected: [],
  skipped: [],
  splits: [],
  repeats: [],
  alreadyIn: [],
  ...over,
});

describe('split offers', () => {
  const big = { filename: 'walk.mp4', reason: '180 MB, over the 25 MB limit for your DMs' };
  const splits = [{ key: 'k1', filename: 'walk.mp4', parts: 8 }];

  it('offers to split an oversized video, under the upload result or on its own', () => {
    for (const [what, components] of [
      ['upload result', uploadResultView(summary(2, { rejected: [big], splits })).components],
      ['nothing uploaded', nothingUploadedView([big], splits).components],
    ] as const) {
      const nodes = walk(components as Node[]);
      const buttons = nodes.filter((n) => n.type === ComponentType.Button && n.custom_id!.startsWith('sp:'));
      expect(buttons.map((b) => [b.label, b.custom_id]), `split button on the ${what}`).toEqual([['Split walk.mp4 into about 8 parts', 'sp:k1']]);
      expect(nodes.map((n) => n.content ?? '').join('\n'), `explanation on the ${what}`).toContain('can be split into parts');
    }
  });

  it('keeps long filenames within the button label limit and offers no split when there is none', () => {
    const long = uploadResultView(summary(1, { rejected: [big], splits: [{ key: 'k', filename: `${'v'.repeat(120)}.mov`, parts: 3 }] }));
    const label = walk(long.components as Node[]).find((n) => n.custom_id === 'sp:k')!.label!;
    expect(label.length, `label for a 124-character filename: ${label}`).toBeLessThanOrEqual(80);
    expect(label.endsWith(' into about 3 parts'), label).toBe(true);
    const text = walk(uploadResultView(summary(1, { rejected: [big] })).components as Node[]).map((n) => n.content ?? '').join('\n');
    expect(text, 'upload result with no split offered').not.toContain('can be split');
  });
});

describe('uploadResultView', () => {
  it('numbers the preview and offers naming buttons in groups of five', () => {
    const nodes = walk(uploadResultView(summary(10)).components as Node[]);
    const gallery = nodes.find((n) => n.type === ComponentType.MediaGallery)!;
    expect(gallery.items!.map((i) => i.description).slice(0, 2)).toEqual(['1 · photo 1', '2 · photo 2']);
    const heading = nodes.find((n) => n.type === ComponentType.TextDisplay)!.content!;
    expect(heading).toContain('-# Saved to your DMs · in My uploads, Kyoto');
    expect(heading).toContain('\n-# Numbered left to right, top to bottom.');
    const buttons = nodes.filter((n) => n.type === ComponentType.Button);
    expect(buttons.map((b) => b.label)).toEqual(['Name images 1–5', 'Name images 6–10']);
    expect(buttons.every((b) => b.custom_id!.length <= 100)).toBe(true);
    expect(buttons[1]!.custom_id).toBe(`nm:${SNOWFLAKE}:5`);
  });

  it('lists rejected files, clashes and skipped galleries', () => {
    const view = uploadResultView(
      summary(6, {
        rejected: [{ filename: 'doc.pdf', reason: 'not a supported image type' }],
        differs: [{ gallery: 'Kyoto', image: 0, name: 'photo 1-2' }],
        skipped: ['Osaka'],
      }),
    );
    const text = walk(view.components as Node[]).map((n) => n.content ?? '').join('\n');
    expect(text).toContain('doc.pdf: not a supported image type');
    expect(text).toContain('In Kyoto, image 1 is called photo 1\\-2');
    expect(text).toContain("Not added to Osaka: you're no longer a member.");
    expect(walk(view.components as Node[]).filter((n) => n.type === ComponentType.Button).map((b) => b.label)).toEqual([
      'Name images 1–5',
      'Name image 6',
    ]);
    expect(text).not.toContain('sent the same photo');
  });

  it('calls videos videos, and a mix of photos and videos files', () => {
    const video = { name: 'clip', url: 'https://cdn.example/v.mp4', mime: 'video/mp4' };
    const one = walk(uploadResultView(summary(0, { images: [video], differs: [{ gallery: 'Kyoto', image: 0, name: 'clip-2' }] })).components as Node[]);
    const oneText = one.map((n) => n.content ?? '').join('\n');
    expect(oneText, 'heading for one video').toContain('## Uploaded 1 video\n');
    expect(oneText, 'clash note for a video').toContain('In Kyoto, video 1 is called clip\\-2');
    expect(one.filter((n) => n.type === ComponentType.Button).map((b) => b.label), 'naming button for one video').toEqual(['Name video 1']);

    const mixed = walk(uploadResultView(summary(5, { images: [...summary(5).images, video] })).components as Node[]);
    expect(mixed.find((n) => n.type === ComponentType.TextDisplay)!.content, 'heading for photos and a video').toContain('## Uploaded 5 images and 1 video\n');
    expect(mixed.filter((n) => n.type === ComponentType.Button).map((b) => b.label), 'naming buttons for photos then a video').toEqual([
      'Name images 1–5',
      'Name video 6',
    ]);
  });

  it('explains repeated photos once, below the list', () => {
    const repeat = (filename: string) => ({ filename, reason: 'the same photo as image 1', repeat: true });
    const text = walk(uploadResultView(summary(1, { rejected: [repeat('b.jpg'), repeat('c.jpg')] })).components as Node[])
      .map((n) => n.content ?? '')
      .join('\n');
    expect(text).toContain('- b.jpg: the same photo as image 1\n- c.jpg: the same photo as image 1\n-# Your phone sent the same photo');
    expect(text.match(/sent the same photo/g)).toHaveLength(1);
  });
});

describe('reply size', () => {
  const textLength = (nodes: Node[]) =>
    nodes.reduce((n, node) => n + (node.content?.length ?? 0) + (node.items ?? []).reduce((m, i) => m + i.description.length, 0), 0);

  // One upload has at most 10 files, split between uploaded and rejected.
  it.each([10, 5, 1])('stays under 4,000 characters in the worst case with %i of 10 files uploaded', (uploaded) => {
    const name = '*'.repeat(80);
    const galleries = Array.from({ length: 25 }, (_, g) => `${'_'.repeat(78)}${g}`);
    const view = uploadResultView(
      summary(uploaded, {
        images: Array.from({ length: uploaded }, (_, i) => ({ name, url: `https://cdn.example/${i}.jpg`, mime: i % 2 ? 'video/mp4' : 'image/jpeg' })),
        galleries,
        differs: galleries.flatMap((gallery) => Array.from({ length: uploaded }, (_, image) => ({ gallery, image, name }))),
        skipped: galleries,
        rejected: Array.from({ length: 10 - uploaded }, () => ({
          filename: `${'#'.repeat(100)}.heic`,
          reason: "still had private metadata after cleaning, so it wasn't uploaded",
        })),
      }),
    );
    expect(textLength(walk(view.components as Node[]))).toBeLessThan(4000);
  });
});

describe('namingForm', () => {
  it('prefills up to five names with the original filename as the description', () => {
    const batch = Array.from({ length: 7 }, (_, i) => ({ id: `I${i}`, originalFilename: `IMG_${i}.HEIC`, name: `IMG_${i}`, mime: 'image/heic' }));
    const form = namingForm(SNOWFLAKE, 5, batch);
    expect(form.title).toBe('Name images 6–7');
    expect(form.custom_id).toBe(`nm:${SNOWFLAKE}:5`);
    const labels = form.components as Node[];
    expect(labels.map((l) => [l.label, l.description, l.component!.custom_id, l.component!.value])).toEqual([
      ['Image 6', 'IMG_5.HEIC', 'I5', 'IMG_5'],
      ['Image 7', 'IMG_6.HEIC', 'I6', 'IMG_6'],
    ]);
  });

  it('names videos as videos', () => {
    const video = { id: 'V', originalFilename: 'PXL_1.mp4', name: 'PXL_1', mime: 'video/mp4' };
    const one = namingForm(SNOWFLAKE, 0, [video]);
    expect([one.title, (one.components as Node[])[0]!.label], 'form for one video').toEqual(['Name video 1', 'Video 1']);
    const mixed = namingForm(SNOWFLAKE, 0, [{ ...video, id: 'P', mime: 'image/jpeg' }, video]);
    expect([mixed.title, ...(mixed.components as Node[]).map((l) => l.label)], 'form for a photo and a video').toEqual(['Name files 1–2', 'Image 1', 'Video 2']);
  });
});

describe('namedView', () => {
  it('shows the final names', () => {
    const view = namedView([{ imageId: 'a', name: 'Shrine', position: 2, mime: 'image/jpeg', differs: [{ gallery: 'Kyoto', name: 'Shrine-2' }] }]);
    const text = walk(view.components as Node[]).map((n) => n.content ?? '').join('\n');
    expect(text).toContain('3. Shrine');
    expect(text).toContain('In Kyoto, image 3 is called Shrine\\-2');
  });

  it('calls a renamed video a video in clash notes', () => {
    const view = namedView([{ imageId: 'a', name: 'Clip', position: 0, mime: 'video/mp4', differs: [{ gallery: 'Kyoto', name: 'Clip-2' }] }]);
    expect(walk(view.components as Node[]).map((n) => n.content ?? '').join('\n')).toContain('In Kyoto, video 1 is called Clip\\-2');
  });
});

const textOf = (v: { components: unknown[] }) => walk(v.components as Node[]).map((n) => n.content ?? '').join('\n');
const linesOf = (v: { components: unknown[] }) => textOf(v).split('\n');
const repeat = (filename: string, name: string, addedTo: string[] = []) => ({ id: `id-${filename}`, filename, name, addedTo });

describe('files already uploaded', () => {
  it('lists each repeat under Already uploaded with the galleries it was added to', () => {
    const text = textOf(uploadResultView(summary(1, { repeats: [repeat('again.jpg', 'Temple', ['Kyoto', 'Osaka'])] })));
    expect(text, 'a stored upload with one repeat shows an **Already uploaded** section').toContain('**Already uploaded**');
    expect(text, "repeat again.jpg of 'Temple' added to Kyoto and Osaka").toContain('- again.jpg: already uploaded as **Temple**; added to Kyoto, Osaka');

    const many = textOf(uploadResultView(summary(1, { repeats: [repeat('again.jpg', 'Temple', ['A', 'B', 'C', 'D', 'E'])] })));
    expect(many, 'five galleries are shortened like other gallery lists (listed())').toContain('- again.jpg: already uploaded as **Temple**; added to A, B, C and 2 more');
  });

  it('says a repeat is already in every gallery picked, or stops after its name when no shared gallery was picked', () => {
    const lines = linesOf(
      uploadResultView(
        summary(1, {
          repeats: [repeat('again.jpg', 'Temple'), repeat('old.jpg', 'Pagoda')],
          alreadyIn: [{ gallery: 'Kyoto', name: 'Temple', by: 'Max', byYou: false }],
        }),
      ),
    );
    expect(
      lines,
      "repeat 'Temple' with empty addedTo and an alreadyIn entry (Kyoto) should read '; already in every gallery you picked'",
    ).toContain('- again.jpg: already uploaded as **Temple**; already in every gallery you picked');
    expect(lines, "repeat 'Pagoda' with empty addedTo and no alreadyIn entry (no shared gallery picked) should be exactly this line, nothing after the name").toContain(
      '- old.jpg: already uploaded as **Pagoda**',
    );
  });

  it('lists Already in a gallery lines, saying "you" when the uploader added the existing entry', () => {
    const text = textOf(
      uploadResultView(
        summary(1, {
          alreadyIn: [
            { gallery: 'Kyoto', name: 'photo 1', by: 'Max', byYou: false },
            { gallery: 'Osaka', name: 'Temple', by: 'Olive', byYou: true },
          ],
        }),
      ),
    );
    expect(text, 'a stored upload with alreadyIn entries shows an **Already in a gallery** section').toContain('**Already in a gallery**');
    expect(text, "alreadyIn { Kyoto, 'photo 1', by Max, byYou false }").toContain("- photo 1 is already in Kyoto (added by Max), so it wasn't added again");
    expect(text, "alreadyIn { Osaka, 'Temple', by Olive, byYou true } names the uploader as 'you'").toContain(
      "- Temple is already in Osaka (added by you), so it wasn't added again",
    );
    expect(text, "byYou entries never show the uploader's own display name").not.toContain('added by Olive');
  });

  it('escapes markdown in filenames, names, galleries and who added them', () => {
    const text = textOf(
      uploadResultView(
        summary(1, {
          repeats: [repeat('IMG_1.jpg', 'Sun*set', ['Ky_oto'])],
          alreadyIn: [{ gallery: 'Os*aka', name: 'Sun*set', by: 'M_ax', byYou: false }],
        }),
      ),
    );
    expect(text, "filename IMG_1.jpg, name Sun*set and gallery Ky_oto go through safe()").toContain('- IMG\\_1.jpg: already uploaded as **Sun\\*set**; added to Ky\\_oto');
    expect(text, 'gallery Os*aka and adder M_ax go through safe()').toContain("- Sun\\*set is already in Os\\*aka (added by M\\_ax), so it wasn't added again");
  });

  it('leaves both sections out when nothing was a repeat', () => {
    const text = textOf(uploadResultView(summary(2)));
    expect(text, 'no repeats: no Already uploaded section').not.toContain('Already uploaded');
    expect(text, 'no alreadyIn: no Already in a gallery section').not.toContain('Already in a gallery');
  });

  it('keeps the heading, preview and naming buttons for the stored files only', () => {
    const nodes = walk(uploadResultView(summary(1, { repeats: [repeat('a.jpg', 'A'), repeat('b.jpg', 'B')] })).components as Node[]);
    expect(nodes.find((n) => n.type === ComponentType.TextDisplay)!.content, 'one stored image plus two repeats is headed "Uploaded 1 image"').toContain('## Uploaded 1 image\n');
    expect(nodes.find((n) => n.type === ComponentType.MediaGallery)!.items, 'the preview shows only the stored image').toHaveLength(1);
    expect(nodes.filter((n) => n.type === ComponentType.Button).map((b) => b.label), 'naming buttons cover only the stored image').toEqual(['Name image 1']);
  });
});

describe('uploadResultView when every file was already uploaded', () => {
  const allRepeats = (over: Partial<AllRepeatsSummary> = {}): AllRepeatsSummary => ({
    status: 'allRepeats',
    repeats: [repeat('again.jpg', 'Temple', ['Kyoto'])],
    alreadyIn: [{ gallery: 'Osaka', name: 'Temple', by: 'Olive', byYou: true }],
    skipped: [],
    rejected: [],
    splits: [],
    ...over,
  });

  it('is headed "Nothing new uploaded" with both sections, and has no naming buttons or media gallery', () => {
    const view = uploadResultView(allRepeats());
    const nodes = walk(view.components as Node[]);
    const text = textOf(view);
    expect(text, "status 'allRepeats' is headed '## Nothing new uploaded'").toContain('## Nothing new uploaded');
    expect(text, "an all-repeat result never says 'Uploaded N' or where files were saved").not.toMatch(/## Uploaded|Saved to/);
    expect(text, 'the Already uploaded line for again.jpg').toContain('- again.jpg: already uploaded as **Temple**; added to Kyoto');
    expect(text, 'the Already in a gallery line, with "you"').toContain("- Temple is already in Osaka (added by you), so it wasn't added again");
    expect(nodes.some((n) => n.type === ComponentType.MediaGallery), 'an all-repeat result has no media gallery').toBe(false);
    expect(nodes.filter((n) => n.custom_id?.startsWith('nm:')).map((n) => n.label), 'an all-repeat result has no naming buttons').toEqual([]);
  });

  it('keeps the rejected lines, split rows and lost-access note', () => {
    const big = { filename: 'walk.mp4', reason: '180 MB, over the 25 MB limit for your DMs' };
    const view = uploadResultView(allRepeats({ rejected: [big], splits: [{ key: 'k1', filename: 'walk.mp4', parts: 8 }], skipped: ['Nara'] }));
    const nodes = walk(view.components as Node[]);
    const text = textOf(view);
    expect(text, 'the rejected walk.mp4 line is shown').toContain('- walk.mp4: 180 MB, over the 25 MB limit for your DMs');
    expect(text, 'the split explanation is shown').toContain('can be split into parts');
    expect(nodes.filter((n) => n.custom_id?.startsWith('sp:')).map((n) => n.custom_id), 'the Split button is kept').toEqual(['sp:k1']);
    expect(text, "a gallery the uploader lost access to is still noted").toContain("Not added to Nara: you're no longer a member.");
  });
});
