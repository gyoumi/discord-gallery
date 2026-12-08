// libvips' operation cache holds every gain-map JPEG it reads (about 5 MiB each) without counting it against its
// memory limit, so the bot turns the cache off. sharp's cache is process-wide, so each test puts it back to sharp's
// defaults and re-imports our modules fresh, then checks that importing them turned it off again.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ultraHdrJpeg } from './fixtures.js';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const SHARP_MODULE = 'src/media/sharp.ts';

/** sharp's default limits, after emptying the cache, so nothing from earlier work in this process is counted. */
function resetCacheToDefaults() {
  sharp.cache(false);
  sharp.cache({ memory: 50, files: 20, items: 100 });
}

const limits = () => {
  const { memory, files, items } = sharp.cache();
  return { 'memory.max': memory.max, 'files.max': files.max, 'items.max': items.max };
};
const OFF = { 'memory.max': 0, 'files.max': 0, 'items.max': 0 };

let gainMapJpegs: Buffer[];

beforeAll(async () => {
  // Distinct small base images (different sizes and colours), so no two reads are the same operation on the same input.
  const bases = await Promise.all(
    [0, 1, 2, 3].map((n) =>
      sharp({ create: { width: 200 + n * 16, height: 150 + n * 8, channels: 3, background: { r: 40 * n, g: 200 - 30 * n, b: 90 + 25 * n } } })
        .png()
        .toBuffer(),
    ),
  );
  gainMapJpegs = await Promise.all(bases.map((base) => ultraHdrJpeg(base)));
});

beforeEach(() => {
  vi.resetModules();
  resetCacheToDefaults();
  expect(limits(), 'test setup: sharp.cache({ memory: 50, files: 20, items: 100 }) restores the default limits').toEqual({
    'memory.max': 50,
    'files.max': 20,
    'items.max': 100,
  });
  expect(sharp.cache().items.current, 'test setup: the cache starts empty').toBe(0);
});

describe("sharp's operation cache is off", () => {
  it('importing src/media/sharp.ts turns the cache off and default-exports the sharp function', async () => {
    const mod = await import('../../src/media/sharp.js');
    expect(
      limits(),
      'after resetting the cache to defaults (memory 50, files 20, items 100) and then importing src/media/sharp.ts, ' +
        'sharp.cache() should report memory.max, files.max and items.max all 0 (the module calls sharp.cache(false) at load)',
    ).toEqual(OFF);
    expect(mod.default, "src/media/sharp.ts's default export should be the same `sharp` function the 'sharp' package exports").toBe(sharp);
  });

  it('importing src/media/prepare.ts alone is enough to turn the cache off', async () => {
    await import('../../src/media/prepare.js');
    expect(
      limits(),
      'after resetting the cache to defaults (memory 50, files 20, items 100) and then importing only src/media/prepare.ts ' +
        '(the entry both upload paths use), sharp.cache() should report memory.max, files.max and items.max all 0',
    ).toEqual(OFF);
  });

  it('leftoverMetadata on distinct Ultra HDR gain-map JPEGs leaves nothing in the cache', async () => {
    const { leftoverMetadata } = await import('../../src/media/verify.js');
    for (let round = 0; round < 2; round++) {
      for (const jpeg of gainMapJpegs) {
        const findings = await leftoverMetadata(jpeg);
        expect(findings, 'sharp must read each gain-map JPEG (otherwise an empty cache would prove nothing)').not.toContain(
          'a file the image library could not read',
        );
      }
    }
    const { current } = sharp.cache().items;
    expect(
      current,
      `after resetting the cache to defaults, importing src/media/verify.ts, and running leftoverMetadata twice on each of ` +
        `${gainMapJpegs.length} distinct Ultra HDR gain-map JPEGs, sharp.cache().items.current should be 0 (cache off), but was ${current}`,
    ).toBe(0);
  });

  it('prepareMedia on distinct Ultra HDR gain-map JPEGs leaves nothing in the cache', async () => {
    const { prepareMedia } = await import('../../src/media/prepare.js');
    for (let round = 0; round < 2; round++) for (const jpeg of gainMapJpegs) await prepareMedia(jpeg);
    const { current } = sharp.cache().items;
    expect(
      current,
      `after resetting the cache to defaults, importing src/media/prepare.ts, and running prepareMedia twice on each of ` +
        `${gainMapJpegs.length} distinct Ultra HDR gain-map JPEGs, sharp.cache().items.current should be 0 (cache off), but was ${current}`,
    ).toBe(0);
  });
});

/** Every .ts file under src/, as paths relative to the repo root with forward slashes. */
function sourceFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(c|m)?tsx?$/.test(entry.name) ? [relative(join(SRC, '..'), path).split(sep).join('/')] : [];
  });
}

// `from 'sharp'`, a bare `import 'sharp'`, `import('sharp')` or `require('sharp')`, including subpaths like 'sharp/lib/x'.
const SHARP_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])sharp(?:\/[^'"]*)?\1/;

describe("guard: only src/media/sharp.ts imports the 'sharp' package", () => {
  it("no other file under src/ imports from 'sharp'", () => {
    const root = join(SRC, '..');
    const importers = sourceFiles().filter((file) => SHARP_IMPORT.test(readFileSync(join(root, file), 'utf8')));
    const others = importers.filter((file) => file !== SHARP_MODULE);
    expect(
      others,
      `files under src/ other than ${SHARP_MODULE} must import sharp from that module (so the cache is off before any ` +
        `sharp call), not from the 'sharp' package directly; these import the package directly`,
    ).toEqual([]);
    expect(importers, `${SHARP_MODULE} should be the one file under src/ that imports the 'sharp' package`).toEqual([SHARP_MODULE]);
  });
});
