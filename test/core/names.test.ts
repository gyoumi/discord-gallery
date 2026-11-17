import { describe, expect, it } from 'vitest';
import { Denied } from '../../src/core/errors.js';
import { NAME_MAX, cleanCaption, cleanName, defaultName, freeName } from '../../src/core/names.js';

describe('defaultName', () => {
  it('uses the filename without its extension', () => {
    expect(defaultName('Golden hall.HEIC')).toBe('Golden hall');
    expect(defaultName('PXL_20261114_174203.jpg')).toBe('PXL_20261114_174203');
  });

  it('replaces generic picker names with the date taken', () => {
    expect(defaultName('image0.jpg', '2026:11:14 17:42:03')).toBe('2026-11-14 17.42');
    expect(defaultName('image.png', '2026:11:14 17:42:03')).toBe('2026-11-14 17.42');
  });

  it('keeps generic names when there is no date, and real names even when there is', () => {
    expect(defaultName('image0.jpg')).toBe('image0');
    expect(defaultName('Kyoto.jpg', '2026:11:14 17:42:03')).toBe('Kyoto');
  });

  it('never returns an empty or overlong name', () => {
    expect(defaultName('.jpg')).toBe('Untitled');
    expect(defaultName(`${'a'.repeat(200)}.jpg`)).toHaveLength(NAME_MAX);
  });
});

describe('cleanName and cleanCaption', () => {
  it('collapses whitespace, drops control characters and clamps', () => {
    expect(cleanName('  Golden \n\t hall\u200b ')).toBe('Golden hall');
    expect(cleanName('Golden\nhall\tpath\u0000x')).toBe('Golden hall pathx');
    expect(cleanName('x'.repeat(100))).toHaveLength(NAME_MAX);
  });

  it('rejects names that end up empty', () => {
    expect(() => cleanName(' \u200b ')).toThrow(Denied);
  });

  it('keeps caption line breaks and treats blank as no caption', () => {
    expect(cleanCaption(' line one\nline two ')).toBe('line one\nline two');
    expect(cleanCaption('   ')).toBeNull();
    expect(cleanCaption(null)).toBeNull();
  });
});

describe('freeName', () => {
  it('suffixes clashes case-insensitively', () => {
    expect(freeName('Kyoto', new Set())).toBe('Kyoto');
    expect(freeName('Kyoto', new Set(['kyoto']))).toBe('Kyoto-2');
    expect(freeName('Kyoto', new Set(['kyoto', 'kyoto-2']))).toBe('Kyoto-3');
  });

  it('shortens long names to fit the suffix', () => {
    const long = 'a'.repeat(NAME_MAX);
    const result = freeName(long, new Set([long]));
    expect(result).toHaveLength(NAME_MAX);
    expect(result.endsWith('-2')).toBe(true);
  });
});
