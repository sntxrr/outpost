import { describe, expect, it } from 'vitest';
import {
  isNoteSearchActive,
  isVirtualInView,
  MAX_NOTE_SEARCH_TAGS,
  toggleNoteSearchTag,
  validateNoteSearch,
} from './search-query';

describe('validateNoteSearch', () => {
  it('normalizes and deduplicates multi-select tags arrays', () => {
    expect(validateNoteSearch({ tags: ['#Work/Alpha', 'personal', 'work/alpha', '1234', 'bad tag!'] })).toEqual({
      tags: ['work/alpha', 'personal'],
    });
  });

  it('keeps legacy singular tag URL param backward-compatible', () => {
    expect(validateNoteSearch({ tag: '#Field/Wood' })).toEqual({
      tags: ['field/wood'],
    });
    expect(validateNoteSearch({ tags: ['personal'], tag: 'Work' })).toEqual({
      tags: ['personal', 'work'],
    });
  });

  it('matches Go Unicode case folding for special characters', () => {
    expect(validateNoteSearch({ tag: 'Straße' })).toEqual({ tags: ['strasse'] });
    expect(validateNoteSearch({ tags: ['Straße', 'strasse'] })).toEqual({ tags: ['strasse'] });
    expect(validateNoteSearch({ tag: 'λόγος' })).toEqual({ tags: ['λόγοσ'] });
  });

  it('caps tags at MAX_NOTE_SEARCH_TAGS', () => {
    const raw = Array.from({ length: MAX_NOTE_SEARCH_TAGS + 5 }, (_, i) => `tag${i}`);
    const parsed = validateNoteSearch({ tags: raw });
    expect(parsed.tags).toHaveLength(MAX_NOTE_SEARCH_TAGS);
    expect(parsed.tags?.[0]).toBe('tag0');
    expect(parsed.tags?.[MAX_NOTE_SEARCH_TAGS - 1]).toBe(`tag${MAX_NOTE_SEARCH_TAGS - 1}`);
  });

  it('preserves valid view params (folders, scratchpad) and drops unknown values', () => {
    expect(validateNoteSearch({ view: 'scratchpad' })).toEqual({ view: 'scratchpad' });
    expect(validateNoteSearch({ view: 'folders' })).toEqual({ view: 'folders' });
    expect(validateNoteSearch({ view: 'unknown' })).toEqual({});
  });

  it('preserves virtual in views while keeping them out of folder search scope', () => {
    expect(validateNoteSearch({ in: 'recent' })).toEqual({ in: 'recent' });
    expect(validateNoteSearch({ in: 'all', folder: 'recent' })).toEqual({ in: 'all' });
    expect(validateNoteSearch({ in: 'pinned' })).toEqual({ in: 'pinned' });
    expect(validateNoteSearch({ in: 'all', folder: 'pinned' })).toEqual({ in: 'all' });
    expect(validateNoteSearch({ folder: 'all' })).toEqual({});
    expect(validateNoteSearch({ folder: 'deleted' })).toEqual({});
    expect(validateNoteSearch({ folder: 'itm_folder1' })).toEqual({ folder: 'itm_folder1' });
  });
});

describe('isVirtualInView', () => {
  it('recognizes virtual views and rejects folder IDs or empty values', () => {
    expect(isVirtualInView('all')).toBe(true);
    expect(isVirtualInView('recent')).toBe(true);
    expect(isVirtualInView('pinned')).toBe(true);
    expect(isVirtualInView('deleted')).toBe(true);
    expect(isVirtualInView('itm_abc123')).toBe(false);
    expect(isVirtualInView('')).toBe(false);
    expect(isVirtualInView(undefined)).toBe(false);
  });
});

describe('toggleNoteSearchTag', () => {
  it('toggles tags on and off and returns undefined when empty', () => {
    const one = toggleNoteSearchTag(undefined, '#Work');
    expect(one).toEqual(['work']);
    const two = toggleNoteSearchTag(one, 'personal');
    expect(two).toEqual(['work', 'personal']);
    const backToOne = toggleNoteSearchTag(two, 'WORK');
    expect(backToOne).toEqual(['personal']);
    const cleared = toggleNoteSearchTag(backToOne, 'personal');
    expect(cleared).toBeUndefined();
  });

  it('does not exceed MAX_NOTE_SEARCH_TAGS when adding, while allowing removal', () => {
    const full = Array.from({ length: MAX_NOTE_SEARCH_TAGS }, (_, i) => `tag${i}`);
    expect(toggleNoteSearchTag(full, 'extra')).toEqual(full);
    const removed = toggleNoteSearchTag(full, 'tag0');
    expect(removed).toHaveLength(MAX_NOTE_SEARCH_TAGS - 1);
    expect(removed).not.toContain('tag0');
  });
});

describe('isNoteSearchActive', () => {
  it('treats non-empty tags as an active search', () => {
    expect(isNoteSearchActive({})).toBe(false);
    expect(isNoteSearchActive({ tags: [] })).toBe(false);
    expect(isNoteSearchActive({ tags: ['work'] })).toBe(true);
  });
});
