import { describe, expect, it } from 'vitest';
import {
  MAX_TAG_BYTES,
  MAX_TAG_FILTER_TAGS,
  normalizeCanonicalTag,
  toggleTagSelection,
} from './tags';

describe('normalizeCanonicalTag', () => {
  it('strips leading #, trims whitespace, and preserves nested paths', () => {
    expect(normalizeCanonicalTag('  #Work/Q2  ')).toBe('work/q2');
    expect(normalizeCanonicalTag('Project/Outpost-v1_2')).toBe('project/outpost-v1_2');
    expect(normalizeCanonicalTag('2026-q2')).toBe('2026-q2');
    expect(normalizeCanonicalTag('_123')).toBe('_123');
  });

  it('applies Unicode case folding and NFC normalization matching Go notemeta.NormalizeTag', () => {
    expect(normalizeCanonicalTag('Straße')).toBe('strasse');
    expect(normalizeCanonicalTag('#λόγος')).toBe('λόγοσ');
    // NFD "Cafe\u0301" normalizes to NFC "café".
    expect(normalizeCanonicalTag('Cafe\u0301/Notes')).toBe('café/notes');
    expect(normalizeCanonicalTag('#日本語/設計')).toBe('日本語/設計');
  });

  it('rejects empty, malformed, all-numeric, illegal-char, and overlong tags', () => {
    expect(normalizeCanonicalTag('')).toBeNull();
    expect(normalizeCanonicalTag('   ')).toBeNull();
    expect(normalizeCanonicalTag('#')).toBeNull();
    expect(normalizeCanonicalTag('##double')).toBeNull();
    expect(normalizeCanonicalTag('#123')).toBeNull();
    expect(normalizeCanonicalTag('#2026/12')).toBeNull();
    expect(normalizeCanonicalTag('#work//q2')).toBeNull();
    expect(normalizeCanonicalTag('#/work')).toBeNull();
    expect(normalizeCanonicalTag('#work/')).toBeNull();
    expect(normalizeCanonicalTag('#bad tag')).toBeNull();
    expect(normalizeCanonicalTag('#bad!tag')).toBeNull();
    expect(normalizeCanonicalTag('a'.repeat(MAX_TAG_BYTES))).toBe('a'.repeat(MAX_TAG_BYTES));
    expect(normalizeCanonicalTag('a'.repeat(MAX_TAG_BYTES + 1))).toBeNull();
    // 255 bytes + 2-byte UTF-8 char ("é") = 257 UTF-8 bytes -> rejected.
    expect(normalizeCanonicalTag(`${'a'.repeat(MAX_TAG_BYTES - 1)}é`)).toBeNull();
  });
});

describe('toggleTagSelection', () => {
  it('toggles tags on/off with OR accumulation and Unicode case-folded deduplication', () => {
    const one = toggleTagSelection(undefined, '#Work');
    expect(one).toEqual(['work']);
    const two = toggleTagSelection(one, 'Straße');
    expect(two).toEqual(['work', 'strasse']);
    const removed = toggleTagSelection(two, 'STRASSE');
    expect(removed).toEqual(['work']);
    expect(toggleTagSelection(removed, 'work')).toBeUndefined();
  });

  it('ignores invalid tags without mutating active selection', () => {
    expect(toggleTagSelection(undefined, '#123')).toBeUndefined();
    expect(toggleTagSelection(['work'], 'bad tag!')).toEqual(['work']);
  });

  it('caps active tags at maxTags while still allowing removal', () => {
    const full = Array.from({ length: MAX_TAG_FILTER_TAGS }, (_, i) => `tag${i}`);
    expect(toggleTagSelection(full, 'extra')).toEqual(full);
    const afterRemove = toggleTagSelection(full, 'tag0');
    expect(afterRemove).toHaveLength(MAX_TAG_FILTER_TAGS - 1);
    expect(afterRemove).not.toContain('tag0');
  });
});
