import { describe, expect, it } from 'vitest';
import {
  isDriveSearchActive,
  isDriveTagOnlyFilter,
  MAX_DRIVE_SEARCH_TAGS,
  normalizeDriveSearchTag,
  toggleDriveSearchTag,
  validateDriveSearch,
} from './search-query';

describe('Drive search helpers', () => {
  it('detects active search state from query, tags, and scope filters', () => {
    expect(isDriveSearchActive({})).toBe(false);
    expect(isDriveSearchActive({ q: '   ' })).toBe(false);
    expect(isDriveSearchActive({ tags: [] })).toBe(false);
    expect(isDriveSearchActive({ tags: ['finance'] })).toBe(true);
    expect(isDriveSearchActive({ scope: 'folder' })).toBe(true);
    expect(isDriveSearchActive({ q: 'budget' })).toBe(true);
    expect(isDriveSearchActive({ type: 'pdf' })).toBe(true);
    expect(isDriveSearchActive({ scope: 'trash' })).toBe(true);
    expect(isDriveSearchActive({ hidden: true })).toBe(true);
  });

  it('distinguishes tag-only Drive filters from combined searches', () => {
    expect(isDriveTagOnlyFilter({ tags: ['finance'] })).toBe(true);
    expect(isDriveTagOnlyFilter({ tags: ['finance', 'tax'], sort: 'newest' })).toBe(true);
    expect(isDriveTagOnlyFilter({ tags: ['finance'], q: 'budget' })).toBe(false);
    expect(isDriveTagOnlyFilter({ tags: ['finance'], type: 'pdf' })).toBe(false);
    expect(isDriveTagOnlyFilter({ tags: ['finance'], scope: 'trash' })).toBe(false);
    expect(isDriveTagOnlyFilter({ tags: ['finance'], hidden: true })).toBe(false);
    expect(isDriveTagOnlyFilter({})).toBe(false);
  });

  it('validates tags array, legacy singular tag param, normalization, deduping, and 20-tag cap', () => {
    expect(validateDriveSearch({ tags: ['#Finance', 'work/Q2', 'finance', '828', 'bad!tag'] })).toEqual({
      tags: ['finance', 'work/q2'],
    });
    expect(validateDriveSearch({ tag: '#Legacy/Tag' })).toEqual({
      tags: ['legacy/tag'],
    });
    expect(validateDriveSearch({ tags: 'alpha', tag: ['ALPHA', 'beta'] })).toEqual({
      tags: ['alpha', 'beta'],
    });
    expect(validateDriveSearch({ tags: ['#Straße', 'strasse'] })).toEqual({
      tags: ['strasse'],
    });

    const tooMany = Array.from({ length: MAX_DRIVE_SEARCH_TAGS + 5 }, (_, i) => `tag-${i + 1}`);
    const validated = validateDriveSearch({ tags: tooMany });
    expect(validated.tags).toHaveLength(MAX_DRIVE_SEARCH_TAGS);
    expect(validated.tags?.[0]).toBe('tag-1');
    expect(validated.tags?.at(-1)).toBe(`tag-${MAX_DRIVE_SEARCH_TAGS}`);

    // File and preview routes return early without keeping tags search state.
    expect(validateDriveSearch({ folder: 'fld_1', file: 'itm_1', tags: ['finance'] })).toEqual({
      folder: 'fld_1',
      file: 'itm_1',
    });
    expect(validateDriveSearch({ preview: 'itm_2', tags: ['finance'] })).toEqual({
      preview: 'itm_2',
    });
  });

  it('normalizes and toggles multi-tag OR selections up to the cap', () => {
    expect(normalizeDriveSearchTag(' #Project/Alpha ')).toBe('project/alpha');
    expect(normalizeDriveSearchTag('#828')).toBeNull();
    expect(normalizeDriveSearchTag('a//b')).toBeNull();

    expect(toggleDriveSearchTag(undefined, '#Finance')).toEqual(['finance']);
    expect(toggleDriveSearchTag(['finance'], 'Tax')).toEqual(['finance', 'tax']);
    expect(toggleDriveSearchTag(['finance', 'tax'], '#FINANCE')).toEqual(['tax']);
    expect(toggleDriveSearchTag(['tax'], 'tax')).toBeUndefined();
    expect(toggleDriveSearchTag(['tax'], '#828')).toEqual(['tax']);

    const full = Array.from({ length: MAX_DRIVE_SEARCH_TAGS }, (_, i) => `t${i + 1}`);
    expect(toggleDriveSearchTag(full, 'extra')).toEqual(full);
    expect(toggleDriveSearchTag(full, 't1')).toHaveLength(MAX_DRIVE_SEARCH_TAGS - 1);
  });
});
