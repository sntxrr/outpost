import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '../components/ui/icon-button';
import type { NoteFolder } from '../notes/api';
import type { Item } from './listing';
import {
  buildDriveTagPickerOptions,
  CONTENT_TAG_TOOLTIP,
  DriveItemTagEditor,
} from './tag-picker';

function renderWithProviders(element: React.ReactElement): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TooltipProvider>{element}</TooltipProvider>
    </QueryClientProvider>,
  );
}

const noteFolders: NoteFolder[] = [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }];

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: 'itm_1',
    kind: 'file',
    name: 'Spec.md',
    path: 'Docs/Spec.md',
    size_bytes: 120,
    hidden: false,
    starred: false,
    ...overrides,
  };
}

describe('buildDriveTagPickerOptions', () => {
  const shared = [
    { path: 'project/alpha', count: 4, note_count: 1, task_count: 2, drive_count: 1, last_used_at: '2026-12-13T00:00:00Z' },
    { path: 'finance', count: 2, note_count: 0, task_count: 1, drive_count: 1, last_used_at: '2026-12-13T00:00:00Z' },
  ];

  it('filters excluded tags and appends a Create option for valid new canonical tags', () => {
    const options = buildDriveTagPickerOptions('#Project/Beta', shared, new Set(['finance']));
    expect(options).toEqual([
      { key: 'tag:project/alpha', path: 'project/alpha', count: 4 },
      { key: 'create:project/beta', path: 'project/beta', isCreate: true },
    ]);
  });

  it('omits Create option when query matches an existing suggestion, is excluded, or is numeric-only', () => {
    expect(buildDriveTagPickerOptions('#Finance', shared, new Set())).toHaveLength(2);
    expect(buildDriveTagPickerOptions('#828', shared, new Set()).some((opt) => opt.isCreate)).toBe(false);
    expect(buildDriveTagPickerOptions('bad tag!', shared, new Set()).some((opt) => opt.isCreate)).toBe(false);
  });
});

describe('DriveItemTagEditor', () => {
  it('renders editable explicit tags and read-only standalone .md content tags with tooltip', () => {
    const item = makeItem({
      tags: ['doc-only', 'finance', 'shared'],
      explicit_tags: ['finance', 'shared'],
      content_tags: ['doc-only', 'shared'],
    });
    const html = renderWithProviders(
      <DriveItemTagEditor userID="usr_1" item={item} noteFolders={noteFolders} />,
    );

    expect(html).toContain('data-testid="drive-details-tag-finance"');
    expect(html).toContain('data-testid="drive-details-tag-remove-finance"');
    expect(html).toContain('data-testid="drive-details-tag-shared"');
    expect(html).toContain('data-testid="drive-details-tag-remove-shared"');

    // Pure content tag is read-only with exact tooltip, accessible role, and no remove button.
    expect(html).toContain('data-testid="drive-details-content-tag-doc-only"');
    expect(html).toContain('role="note"');
    expect(html).toContain('role="img"');
    expect(html).toContain('data-source="content"');
    expect(html).toContain(`title="${CONTENT_TAG_TOOLTIP}"`);
    expect(html).not.toContain('data-testid="drive-details-tag-remove-doc-only"');
    expect(html).toContain('data-testid="drive-details-content-tag-hint"');
    expect(html).toContain('data-testid="drive-details-tag-input"');
  });

  it('hides Drive tag editing on .md files inside registered Note Folders', () => {
    const noteFile = makeItem({
      id: 'itm_note',
      name: 'Meeting.md',
      path: 'Notes/Meeting.md',
      tags: [],
    });
    const html = renderWithProviders(
      <DriveItemTagEditor userID="usr_1" item={noteFile} noteFolders={noteFolders} />,
    );

    expect(html).toContain('data-testid="drive-details-tags-notes-owned"');
    expect(html).toContain('Tagged in Notes');
    expect(html).not.toContain('data-testid="drive-details-tag-input"');
  });

  it('keeps Drive tag editing enabled for folders and non-Markdown files inside Note Folders', () => {
    const folderInNotes = makeItem({
      id: 'fld_sub',
      kind: 'folder',
      name: 'Archive',
      path: 'Notes/Archive',
    });
    const pdfInNotes = makeItem({
      id: 'itm_pdf',
      kind: 'file',
      name: 'Receipt.pdf',
      path: 'Notes/Receipt.pdf',
    });

    for (const item of [folderInNotes, pdfInNotes]) {
      const html = renderWithProviders(
        <DriveItemTagEditor userID="usr_1" item={item} noteFolders={noteFolders} />,
      );
      expect(html).toContain('data-testid="drive-details-tag-input"');
      expect(html).not.toContain('data-testid="drive-details-tags-notes-owned"');
    }
  });
});
