/*
 * UploadSummary, the input of uploadResultView, is a discriminated union on `status` (the dedup spec left the
 * "nothing new stored" shape open; this is the shape chosen):
 *   | { status: 'stored'; messageId; place; images; galleries; differs;   // as before, fresh files only
 *       repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped; gone: Gone[]; rejected; splits }
 *   | { status: 'allRepeats';                                           // every file was already uploaded: nothing posted
 *       repeats: Repeat[]; alreadyIn: AlreadyIn[]; skipped; gone: Gone[]; rejected; splits }
 *   Repeat = { id: string; filename: string; name: string; addedTo: string[] }   // id is the Ready id; filename for display
 *   AlreadyIn = { gallery: string; name: string; by: string; byYou: boolean }      // byYou: shown as "you"
 *   Gone = { id: string; filename: string }   // an own repeat whose original was deleted during the upload
 * A repeat line is "- <filename>: already uploaded as **<name>**", plus "; added to <galleries>" only when addedTo is
 * non-empty. Gone files are "Not uploaded" lines with GONE_REASON. The whole reply stays under 4,000 characters.
 */
import { ComponentType } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { NAME_MAX } from '../../src/core/names.js';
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
  gone: [],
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

  it('ends a repeat line after its name when it was added nowhere new, even if a picked gallery already had it', () => {
    const view = uploadResultView(
      summary(1, {
        repeats: [repeat('again.jpg', 'Temple'), repeat('old.jpg', 'Pagoda')],
        alreadyIn: [{ gallery: 'Kyoto', name: 'Temple', by: 'Max', byYou: false }],
      }),
    );
    const lines = linesOf(view);
    expect(lines, "repeat 'Temple' with empty addedTo (and an alreadyIn note for Kyoto) is exactly this line, with nothing after the name").toContain(
      '- again.jpg: already uploaded as **Temple**',
    );
    expect(lines, "repeat 'Pagoda' with empty addedTo is exactly this line, with nothing after the name").toContain('- old.jpg: already uploaded as **Pagoda**');
    expect(textOf(view), "no blanket claim: the text never says 'already in every gallery you picked'").not.toContain('every gallery');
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
    gone: [],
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

const GONE_REASON = 'its earlier copy was deleted during this upload; upload it again';
const gone = (filename: string) => ({ id: `id-${filename}`, filename });
const allRepeatsSummary = (over: Partial<AllRepeatsSummary> = {}): AllRepeatsSummary => ({
  status: 'allRepeats',
  repeats: [],
  alreadyIn: [],
  skipped: [],
  gone: [],
  rejected: [],
  splits: [],
  ...over,
});

describe('repeats whose original was deleted during the upload', () => {
  it('lists them under Not uploaded with the deleted-copy reason, without the phone-picker hint', () => {
    const text = textOf(uploadResultView(summary(1, { gone: [gone('again.jpg')] })));
    expect(text, "a stored result with gone [again.jpg] shows a '**Not uploaded**' section").toContain('**Not uploaded**');
    expect(text, 'the gone file gets a "- <filename>: <reason>" line').toContain(`- again.jpg: ${GONE_REASON}`);
    expect(text, 'a gone file is not a phone sending the same photo twice: no picker hint').not.toContain('sent the same photo');
  });

  it('merges them with rejected files in one Not uploaded section, escaping the filename', () => {
    const text = textOf(
      uploadResultView(summary(1, { rejected: [{ filename: 'doc.pdf', reason: 'not a supported image type' }], gone: [gone('IMG_1.jpg')] })),
    );
    expect(text.match(/Not uploaded/g), 'rejected doc.pdf and gone IMG_1.jpg share a single Not uploaded section').toHaveLength(1);
    expect(text, 'the rejected line is kept').toContain('- doc.pdf: not a supported image type');
    expect(text, 'the gone filename IMG_1.jpg goes through safe()').toContain(`- IMG\\_1.jpg: ${GONE_REASON}`);
  });

  it("shows them on the Nothing new uploaded result when every repeat's original was deleted", () => {
    const view = uploadResultView(allRepeatsSummary({ gone: [gone('again.jpg')] }));
    const text = textOf(view);
    expect(text, "status 'allRepeats' with empty repeats and gone [again.jpg] is still headed '## Nothing new uploaded'").toContain('## Nothing new uploaded');
    expect(text, 'the gone file is listed under Not uploaded with its reason').toContain(`**Not uploaded**`);
    expect(text, 'the gone line').toContain(`- again.jpg: ${GONE_REASON}`);
    expect(text, 'with no repeats there is no Already uploaded section').not.toContain('Already uploaded');
  });
});

describe('repeat sections stay short', () => {
  const sectionLines = (text: string, heading: string) => {
    const start = text.indexOf(heading);
    if (start < 0) return [];
    const rest = text.slice(start + heading.length).split('\n').slice(1);
    const end = rest.findIndex((l) => l === '' || l.startsWith('**'));
    return end < 0 ? rest : rest.slice(0, end);
  };

  it('lists at most 10 repeats, then "…and N more"', () => {
    const repeats = Array.from({ length: 15 }, (_, i) => repeat(`file${i}.jpg`, `Name ${i}`));
    const text = textOf(uploadResultView(summary(1, { repeats })));
    expect(text.match(/already uploaded as/g), '15 repeats show exactly 10 "already uploaded as" lines').toHaveLength(10);
    expect(text, 'the other 5 repeats are summed up as "…and 5 more"').toContain('…and 5 more');
  });

  it('lists at most 10 Already in a gallery lines, then "…and N more"', () => {
    const alreadyIn = Array.from({ length: 15 }, (_, i) => ({ gallery: `G${i}`, name: `Name ${i}`, by: 'Max', byYou: false }));
    const text = textOf(uploadResultView(summary(1, { alreadyIn })));
    expect(text.match(/so it wasn't added again/g), '15 alreadyIn entries show exactly 10 lines').toHaveLength(10);
    expect(sectionLines(text, '**Already in a gallery**').join('\n'), 'the other 5 are summed up as "…and 5 more"').toContain('…and 5 more');
  });

  it('truncates filenames to 40 characters and image names to 60 in both sections', () => {
    const filename = `${'f'.repeat(200)}.jpg`;
    const name = 'n'.repeat(NAME_MAX);
    const text = textOf(
      uploadResultView(
        summary(1, {
          repeats: [repeat(filename, name, ['Kyoto'])],
          alreadyIn: [{ gallery: 'Osaka', name, by: 'Max', byYou: false }],
        }),
      ),
    );
    const repeatLine = text.split('\n').find((l) => l.includes('already uploaded as'))!;
    const [, shownFile, shownName] = repeatLine.match(/^- (.*): already uploaded as \*\*(.*)\*\*/) ?? [];
    expect(shownFile?.length, `a 204-character filename is cut to at most 40 characters (line: ${repeatLine})`).toBeLessThanOrEqual(40);
    expect(shownName?.length, `an ${NAME_MAX}-character name is cut to at most 60 characters in the Already uploaded line (line: ${repeatLine})`).toBeLessThanOrEqual(60);
    const inLine = text.split('\n').find((l) => l.includes('is already in'))!;
    const [, inName] = inLine.match(/^- (.*) is already in /) ?? [];
    expect(inName?.length, `an ${NAME_MAX}-character name is cut to at most 60 characters in the Already in a gallery line (line: ${inLine})`).toBeLessThanOrEqual(60);
  });

  describe('worst case: 10 stored files, 10 repeats, 4 galleries, maximum-length names', () => {
    const replyText = (v: { components: unknown[] }) =>
      walk(v.components as Node[]).reduce((n, node) => n + (node.content?.length ?? 0) + (node.items ?? []).reduce((m, i) => m + i.description.length, 0), 0);
    // Markdown characters double in length when escaped, so these are the longest possible after safe().
    const name = '*'.repeat(NAME_MAX);
    const filename = `${'#'.repeat(251)}.jpg`;
    const galleries = Array.from({ length: 4 }, (_, g) => `${'_'.repeat(99)}${g}`);
    const by = '`'.repeat(100);
    const repeats = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, filename, name, addedTo: galleries }));
    const repeatAlreadyIn = galleries.flatMap((gallery) => repeats.map(() => ({ gallery, name, by, byYou: false })));

    it('keeps a stored result under 4,000 characters', () => {
      const view = uploadResultView(
        summary(10, {
          images: Array.from({ length: 10 }, (_, i) => ({ name, url: `https://cdn.example/${i}.jpg`, mime: 'image/jpeg' })),
          galleries,
          differs: galleries.flatMap((gallery) => Array.from({ length: 10 }, (_, image) => ({ gallery, image, name }))),
          skipped: galleries,
          repeats,
          alreadyIn: [...repeatAlreadyIn, ...galleries.flatMap((gallery) => Array.from({ length: 10 }, () => ({ gallery, name, by, byYou: false })))],
        }),
      );
      const length = replyText(view);
      expect(length, `stored result with 10 files, 10 repeats into 4 galleries and 80 alreadyIn notes, all names at maximum length: ${length} characters`).toBeLessThan(4000);
    });

    it('keeps a Nothing new uploaded result under 4,000 characters', () => {
      const view = uploadResultView(allRepeatsSummary({ repeats, alreadyIn: repeatAlreadyIn, skipped: galleries }));
      const length = replyText(view);
      expect(length, `all-repeat result with 10 repeats into 4 galleries and 40 alreadyIn notes, all names at maximum length: ${length} characters`).toBeLessThan(4000);
    });
  });
});
