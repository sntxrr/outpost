import { describe, expect, it } from 'vitest';
import {
  collectContentOnlyTags,
  collectExistingExplicitTags,
  driveItemQueryKey,
  driveTagsQueryKey,
  isNoteFolderMarkdown,
  partitionDriveItemTags,
} from './tags';

describe('drive/tags helpers', () => {
  it('builds stable query keys under drive and item prefixes for SSE invalidation', () => {
    expect(driveTagsQueryKey('usr_1')).toEqual(['drive', 'usr_1', 'tags', 'count', null]);
    expect(driveTagsQueryKey('usr_1', 'name', 25)).toEqual(['drive', 'usr_1', 'tags', 'name', 25]);
    expect(driveItemQueryKey('usr_1', 'itm_1', false)).toEqual(['drive', 'usr_1', 'item', 'itm_1', false]);
  });

  it('identifies Markdown files inside registered Note Folders while allowing folders and non-Markdown files', () => {
    const noteFolders = [{ id: 'fld_notes', path: 'Notes', name: 'Notes' }];
    expect(isNoteFolderMarkdown({ kind: 'file', name: 'Plan.md', path: 'Notes/Plan.md' }, noteFolders)).toBe(true);
    expect(isNoteFolderMarkdown({ kind: 'file', name: 'Deep.md', path: 'Notes/Sub/Deep.md' }, noteFolders)).toBe(true);
    expect(isNoteFolderMarkdown({ kind: 'file', name: 'Upper.MD', path: 'Notes/Upper.MD' }, noteFolders)).toBe(true);
    expect(isNoteFolderMarkdown({ kind: 'file', name: 'Spec.pdf', path: 'Notes/Spec.pdf' }, noteFolders)).toBe(false);
    expect(isNoteFolderMarkdown({ kind: 'folder', name: 'Sub', path: 'Notes/Sub' }, noteFolders)).toBe(false);
    expect(isNoteFolderMarkdown({ kind: 'file', name: 'Readme.md', path: 'Docs/Readme.md' }, noteFolders)).toBe(false);
  });

  it('partitions explicit, content-only, and overlapping tags cleanly', () => {
    const result = partitionDriveItemTags({
      tags: ['alpha', 'beta', 'gamma'],
      explicit_tags: ['alpha', 'beta'],
      content_tags: ['beta', 'gamma'],
    });
    expect(result.tags).toEqual(['alpha', 'beta', 'gamma']);
    expect(result.explicitTags).toEqual(['alpha', 'beta']);
    expect(result.contentTags).toEqual(['beta', 'gamma']);
    expect(result.contentOnlyTags).toEqual(['gamma']);
    expect([...result.explicitAndContentSet]).toEqual(['beta']);
  });

  it('collects explicit tag counts and content-only tags across multi-item selections', () => {
    const items = [
      { explicit_tags: ['finance', 'shared'], content_tags: ['doc-a', 'shared'] },
      { explicit_tags: ['finance'], content_tags: ['doc-b'] },
      { explicit_tags: null, content_tags: null },
    ];
    expect(collectExistingExplicitTags(items)).toEqual([
      ['finance', 2],
      ['shared', 1],
    ]);
    expect(collectContentOnlyTags(items)).toEqual(['doc-a', 'doc-b']);
  });
});
