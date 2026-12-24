import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capabilitiesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import { TooltipProvider } from '../components/ui/icon-button';
import { DriveShareDialog, useSharePolicy, type ShareableItem, type ShareLink } from '../drive/shares';
import { resetDateTimePreferencesForTests } from '../lib/date-time';
import {
  canShareNote,
  NoteMenuButton,
  noteMenuActionTable,
  noteToShareableItem,
  type NoteMenuActions,
} from './note-actions';
import { deletedMenuActions, type DeletedMenuTarget } from './recently-deleted';

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ title, testID, children }: { title: string; testID: string; children: React.ReactNode }) => (
    <div role="dialog" data-testid={testID} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </div>
  ),
}));

afterEach(() => {
  resetDateTimePreferencesForTests();
});

function createClientWithCapabilities(userID: string, shareLinksEnabled: boolean, maxLifetimeHours = 0) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const capabilities: components['schemas']['CapabilityOutputBody'] = {
    user_id: userID,
    capabilities: [],
    features: {
      app_passwords: false,
      calendar: false,
      calendar_subscriptions: false,
      contacts: false,
      dav: false,
      drive: true,
      drive_write: true,
      external_lookups: true,
      mail: false,
      mobile_push: false,
      previews: false,
      share_links: shareLinksEnabled,
      soft_quota: false,
      uploads: true,
      web_push: false,
    },
    drive: {
      backend: 'local',
      can_delete: true,
      read_only: false,
    },
    limits: {
      max_simple_upload_bytes: 0,
      share_max_lifetime_hours: maxLifetimeHours,
      tus_chunk_bytes: 0,
    },
  };
  client.setQueryData(capabilitiesQuery(userID).queryKey, capabilities);
  return client;
}

function makeNoteActions(overrides: Partial<NoteMenuActions> = {}): NoteMenuActions {
  return {
    pinned: false,
    pin: vi.fn(),
    rename: vi.fn(),
    duplicate: vi.fn(),
    move: vi.fn(),
    share: vi.fn(),
    showInDrive: vi.fn(),
    addToNewTask: vi.fn(),
    addToExistingTask: vi.fn(),
    remove: vi.fn(),
    ...overrides,
  };
}

describe('Notes Share menu action', () => {
  it('shows Share for an active single note in the shared ⋯ and row context menu action table', () => {
    const onShare = vi.fn();
    const actions = makeNoteActions({ share: onShare });

    const single = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 1 });
    expect(single.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Pin',
      'Rename',
      'Duplicate',
      'Move…',
      'Share',
      'Show in Drive',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
      '---',
      'Delete',
    ]);

    const shareEntry = single.find((entry) => entry.kind === 'item' && entry.id === 'share');
    expect(shareEntry?.kind).toBe('item');
    if (shareEntry?.kind === 'item') {
      shareEntry.onSelect({ target: actions, count: 1 });
    }
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it('hides Share for multi-note batch selections (scope: single)', () => {
    const actions = makeNoteActions({ pinned: true });
    const batch = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 2 });

    expect(batch.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Unpin',
      'Move…',
      '---',
      'Delete',
    ]);
  });

  it('hides Share when omitted from NoteMenuActions (Admin paused sharing or deleted note)', () => {
    const actions = makeNoteActions({ share: undefined });
    const single = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 1 });

    expect(single.some((entry) => entry.kind === 'item' && entry.id === 'share')).toBe(false);
    expect(single.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Pin',
      'Rename',
      'Duplicate',
      'Move…',
      'Show in Drive',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
      '---',
      'Delete',
    ]);
  });

  it('renders NoteMenuButton cleanly for desktop and phone (with mode switcher) when Share is present', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <NoteMenuButton
          title="Roadmap"
          actions={makeNoteActions({ mode: { value: 'styled', set: vi.fn() } })}
        />
      </TooltipProvider>,
    );

    expect(html).toContain('aria-label="Actions for Roadmap"');
  });
});

describe('Notes Share visibility policy (Admin pause and Recently deleted)', () => {
  it('allows sharing only for active notes when Admin has not paused sharing', () => {
    expect(canShareNote({ sharingEnabled: true, deleted: false })).toBe(true);
    expect(canShareNote({ sharingEnabled: true })).toBe(true);
    expect(canShareNote({ sharingEnabled: true, deleted: true })).toBe(false);
    expect(canShareNote({ sharingEnabled: false, deleted: false })).toBe(false);
    expect(canShareNote({ sharingEnabled: false, deleted: true })).toBe(false);
  });

  it('reflects Admin share_links capability via Drive useSharePolicy', () => {
    function PolicyProbe({ userID, deleted = false }: { userID: string; deleted?: boolean }) {
      const { enabled } = useSharePolicy(userID);
      const actions = makeNoteActions({
        share: canShareNote({ sharingEnabled: enabled, deleted }) ? vi.fn() : undefined,
      });
      const labels = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 1 })
        .filter((entry) => entry.kind === 'item')
        .map((entry) => entry.label);
      return <div data-has-share={String(labels.includes('Share'))}>{labels.join('|')}</div>;
    }

    const activeClient = createClientWithCapabilities('u-active', true);
    const activeHtml = renderToStaticMarkup(
      <QueryClientProvider client={activeClient}>
        <PolicyProbe userID="u-active" />
      </QueryClientProvider>,
    );
    expect(activeHtml).toContain('data-has-share="true"');
    expect(activeHtml).toContain('Share');

    const pausedClient = createClientWithCapabilities('u-paused', false);
    const pausedHtml = renderToStaticMarkup(
      <QueryClientProvider client={pausedClient}>
        <PolicyProbe userID="u-paused" />
      </QueryClientProvider>,
    );
    expect(pausedHtml).toContain('data-has-share="false"');
    expect(pausedHtml).not.toContain('|Share|');

    const deletedHtml = renderToStaticMarkup(
      <QueryClientProvider client={activeClient}>
        <PolicyProbe userID="u-active" deleted />
      </QueryClientProvider>,
    );
    expect(deletedHtml).toContain('data-has-share="false"');
    expect(deletedHtml).not.toContain('|Share|');
  });

  it('never includes Share in Recently deleted row context menu', () => {
    const target: DeletedMenuTarget = {
      item: {
        id: 'trash-1',
        kind: 'file',
        original_path: 'Notes/Old note.md',
        expires_at: '2026-12-31T00:00:00Z',
        size_bytes: 120,
      },
      name: 'Old note',
      restore: vi.fn(),
      purge: vi.fn(),
      disabled: false,
    };

    const entries = resolveContextMenuEntries(deletedMenuActions, { target, count: 1 });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Restore',
      '---',
      'Delete permanently',
    ]);
  });
});

describe('Opening DriveShareDialog for a Note', () => {
  it('maps a Note to the exact Drive file item and opens DriveShareDialog with attachment hint and controls', () => {
    const note = {
      id: 'itm_note_123',
      name: 'Quarterly plan.md',
      title: 'Quarterly plan',
      parent_id: 'itm_notes_root',
    };

    let openedItem: ShareableItem | undefined;
    const actions = makeNoteActions({
      share: () => {
        openedItem = noteToShareableItem(note);
      },
    });

    // Trigger Share from the shared action table (used by both ⋯ menu and row context menu).
    const single = resolveContextMenuEntries(noteMenuActionTable, { target: actions, count: 1 });
    const shareEntry = single.find((entry) => entry.kind === 'item' && entry.id === 'share');
    expect(shareEntry?.kind).toBe('item');
    if (shareEntry?.kind === 'item') shareEntry.onSelect({ target: actions, count: 1 });

    expect(openedItem).toEqual({
      id: 'itm_note_123',
      name: 'Quarterly plan.md',
      kind: 'file',
    });

    const client = createClientWithCapabilities('u-1', true, 168);
    const existingLink: ShareLink = {
      id: 'shr_1',
      item_id: 'itm_note_123',
      item_name: 'Quarterly plan.md',
      item_kind: 'file',
      item_path: 'Notes/Quarterly plan.md',
      label: 'Client review',
      permission: 'read',
      status: 'active',
      created_at: '2026-12-10T10:00:00Z',
      updated_at: '2026-12-10T10:00:00Z',
      password_protected: false,
      can_copy: true,
      can_reveal_password: false,
      url: 'https://outpost.example/s/abc123',
      view_count: 2,
      download_count: 1,
    };
    client.setQueryData(['shares', 'u-1', 'itm_note_123', 'current'], {
      pages: [{ items: [existingLink] }],
      pageParams: [''],
    });
    client.setQueryData(['shares', 'u-1', 'itm_note_123', 'archived'], {
      pages: [{ items: [] }],
      pageParams: [''],
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <DriveShareDialog userID="u-1" item={openedItem!} close={() => {}} />
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="drive-share-dialog"');
    expect(html).toContain('Share Quarterly plan.md');
    expect(html).toContain('Anyone with a Share Link can preview and download this file without an Outpost account.');
    expect(html).toContain('To include local Note attachments, share a folder that contains the Note and its attachments.');
    // Create form controls: name, expiry, optional password
    expect(html).toContain('Link name (optional)');
    expect(html).toContain('Expiration');
    expect(html).toContain('Password (optional)');
    expect(html).toContain('Create Share Link');
    // Existing Share Link for this exact Drive item: copy link, edit, revoke
    expect(html).toContain('Client review');
    expect(html).toContain('https://outpost.example/s/abc123');
    expect(html).toContain('Copy link');
    expect(html).toContain('Revoke');
  });
});
