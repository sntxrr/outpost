import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth';
import { resetComposerBus, takePendingComposerRequest } from '@/navigation';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerContactsReplayRules,
} from '@/queue';
import { openCacheDatabase, openDurableDatabase, searchContactsOffline } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider, type ModePreference, type SurfaceStyle } from '@/theme';

import { AlphabetRail, resolveRailLetterAtY } from './AlphabetRail';
import { ContactsBulkBar } from './ContactsBulkBar';
import { ContactsDrawerContent } from './ContactsDrawerContent';
import { ContactsListPane } from './ContactsListPane';
import { ContactsScreen } from './ContactsScreen';
import {
  ADDRESS_BOOK_COLOR_PRESETS,
  ALPHABET_LETTERS,
  buildWebCalendarContactsSettingsUrl,
  evaluateBulkSelectionGuards,
  formatContactDisplayName,
  getContactsSyncIssues,
  isSyncedAddressBook,
  MIXED_BOOK_GROUP_DISABLED_REASON,
  resolveDefaultContactsScope,
  type AddressBook,
  type ContactIndexSection,
  type ContactSummary,
  type GroupSummary,
  type SyncConnectionResource,
} from './contacts-queries';

function makeBook(overrides: Partial<AddressBook> = {}): AddressBook {
  return {
    id: 'ab_personal',
    name: 'Personal',
    slug: 'personal',
    color: '#3b82f6',
    contact_count: 12,
    dav_exposed: true,
    photos_writable: true,
    writable: true,
    ...overrides,
  };
}

function makeContact(overrides: Partial<ContactSummary> = {}): ContactSummary {
  return {
    id: 'cnt_1',
    address_book_id: 'ab_personal',
    display_name: 'Ada Lovelace',
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    email: 'ada@example.com',
    phone: '+1-555-0101',
    etag: '"etag-1"',
    ...overrides,
  };
}

function makeSyncConnection(
  overrides: Partial<SyncConnectionResource> = {},
): SyncConnectionResource {
  return {
    id: 'conn_google',
    kind: 'google',
    provider: 'google',
    name: 'Work Google',
    origin: 'https://people.googleapis.com',
    calendar_id: '',
    state: 'ready',
    refreshable: true,
    conflicts: 0,
    ...overrides,
  };
}

describe('Contacts directory domain logic (contacts-queries)', () => {
  it('defaults to unified All Contacts when 2+ books exist and unified_contacts is supported, falling back cleanly otherwise', () => {
    const books = [
      makeBook({ id: 'ab_personal', name: 'Personal' }),
      makeBook({
        id: 'ab_work',
        name: 'Work Directory',
        color: '#10b981',
        sync_connection_id: 'conn_google',
        writable: false,
      }),
    ];

    expect(resolveDefaultContactsScope(books, true)).toEqual({ kind: 'all' });
    expect(resolveDefaultContactsScope(books, false)).toEqual({
      kind: 'book',
      bookId: 'ab_personal',
    });
    expect(resolveDefaultContactsScope([books[0]!], true)).toEqual({
      kind: 'book',
      bookId: 'ab_personal',
    });
    expect(resolveDefaultContactsScope([], true)).toBeNull();
  });

  it('distinguishes synced vs local Address Books and exposes the 6 preset swatches', () => {
    expect(ADDRESS_BOOK_COLOR_PRESETS).toEqual([
      '#3b82f6',
      '#10b981',
      '#f59e0b',
      '#f43f5e',
      '#8b5cf6',
      '#06b6d4',
    ]);
    expect(isSyncedAddressBook(makeBook())).toBe(false);
    expect(isSyncedAddressBook(makeBook({ sync_connection_id: 'conn_icloud' }))).toBe(true);
  });

  it('evaluates mixed-book bulk action guards strictly', () => {
    const personal = makeBook({ id: 'ab_personal', writable: true });
    const team = makeBook({ id: 'ab_team', name: 'Team', writable: true });
    const corp = makeBook({
      id: 'ab_corp',
      name: 'Corp Directory',
      sync_connection_id: 'conn_1',
      writable: false,
    });
    const booksById = new Map<string, AddressBook>([
      [personal.id, personal],
      [team.id, team],
      [corp.id, corp],
    ]);

    const cPersonal1 = makeContact({ id: 'cnt_1', address_book_id: 'ab_personal' });
    const cPersonal2 = makeContact({ id: 'cnt_2', address_book_id: 'ab_personal' });
    const cTeam = makeContact({ id: 'cnt_3', address_book_id: 'ab_team' });
    const cCorp = makeContact({ id: 'cnt_4', address_book_id: 'ab_corp' });

    // Single writable book: Copy, Move, Delete, Add to Group all enabled.
    expect(evaluateBulkSelectionGuards([cPersonal1, cPersonal2], booksById)).toEqual({
      selectedCount: 2,
      allWritable: true,
      singleBookId: 'ab_personal',
      canCopy: true,
      canMove: true,
      canDelete: true,
      canAddToGroup: true,
      moveDisabledReason: null,
      deleteDisabledReason: null,
      addToGroupDisabledReason: null,
    });

    // Mixed writable books: Copy/Move/Delete enabled, Add to Group disabled with exact hint.
    expect(evaluateBulkSelectionGuards([cPersonal1, cTeam], booksById)).toEqual({
      selectedCount: 2,
      allWritable: true,
      singleBookId: null,
      canCopy: true,
      canMove: true,
      canDelete: true,
      canAddToGroup: false,
      moveDisabledReason: null,
      deleteDisabledReason: null,
      addToGroupDisabledReason: 'Select contacts from one Address Book to add to a group',
    });

    // Mixed writable + read-only: Copy enabled, Move/Delete/Add to Group disabled.
    const mixedReadOnly = evaluateBulkSelectionGuards([cPersonal1, cCorp], booksById);
    expect(mixedReadOnly.canCopy).toBe(true);
    expect(mixedReadOnly.canMove).toBe(false);
    expect(mixedReadOnly.canDelete).toBe(false);
    expect(mixedReadOnly.canAddToGroup).toBe(false);
    expect(mixedReadOnly.moveDisabledReason).toContain('writable');
    expect(mixedReadOnly.deleteDisabledReason).toContain('writable');
    expect(mixedReadOnly.addToGroupDisabledReason).toBe(
      'Select contacts from one Address Book to add to a group',
    );

    // Single read-only book: Copy enabled, Move/Delete/Add to Group disabled.
    const singleReadOnly = evaluateBulkSelectionGuards([cCorp], booksById);
    expect(singleReadOnly.canCopy).toBe(true);
    expect(singleReadOnly.canMove).toBe(false);
    expect(singleReadOnly.canDelete).toBe(false);
    expect(singleReadOnly.canAddToGroup).toBe(false);
    expect(singleReadOnly.addToGroupDisabledReason).toContain('Read-only');
  });

  it('formats display names according to First/Last sort and detects Sync Conflict / connection issues', () => {
    const contact = makeContact({
      display_name: 'Grace Hopper',
      first_name: 'Grace',
      last_name: 'Hopper',
    });
    expect(formatContactDisplayName(contact, 'first')).toBe('Grace Hopper');
    expect(formatContactDisplayName(contact, 'last')).toBe('Hopper, Grace');

    const syncedBook = makeBook({ id: 'ab_sync', sync_connection_id: 'conn_google' });
    expect(getContactsSyncIssues([makeSyncConnection()], [syncedBook])).toBeNull();

    const conflictIssue = getContactsSyncIssues(
      [makeSyncConnection({ conflicts: 3 })],
      [syncedBook],
    );
    expect(conflictIssue).not.toBeNull();
    expect(conflictIssue?.conflictCount).toBe(3);
    expect(conflictIssue?.headline).toContain('3 sync conflicts');

    const authIssue = getContactsSyncIssues(
      [makeSyncConnection({ state: 'reauthorization_required' })],
      [syncedBook],
    );
    expect(authIssue).not.toBeNull();
    expect(authIssue?.errorCount).toBe(1);

    expect(buildWebCalendarContactsSettingsUrl('https://outpost.example.com/')).toBe(
      'https://outpost.example.com/settings/calendar-contacts',
    );
    expect(buildWebCalendarContactsSettingsUrl(null)).toBeNull();
  });
});

describe('AlphabetRail', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('maps vertical touch coordinates cleanly across A–Z and #', () => {
    expect(ALPHABET_LETTERS).toHaveLength(27);
    expect(resolveRailLetterAtY(0, 270)).toBe('A');
    expect(resolveRailLetterAtY(125, 270)).toBe('M');
    expect(resolveRailLetterAtY(269, 270)).toBe('#');
    expect(resolveRailLetterAtY(-20, 270)).toBe('A');
    expect(resolveRailLetterAtY(500, 270)).toBe('#');
  });

  it('renders all 27 A–Z and # slots, triggers haptic ticks on populated jumps, and disables empty letters', async () => {
    const hapticSpy = jest.spyOn(Haptics, 'selectionAsync').mockResolvedValue();
    const onSelectLetter = jest.fn();
    const sections: ContactIndexSection[] = [
      { letter: 'A', offset: 0, count: 4, start_cursor: 'cur_a' },
      { letter: 'M', offset: 4, count: 3, start_cursor: 'cur_m' },
      { letter: '#', offset: 7, count: 1, start_cursor: 'cur_hash' },
    ];

    await render(
      <ThemeProvider initialMode="light">
        <AlphabetRail
          sections={sections}
          activeLetter="A"
          onSelectLetter={onSelectLetter}
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('alphabet-rail')).toBeTruthy();
    for (const letter of ALPHABET_LETTERS) {
      expect(screen.getByTestId(`alphabet-rail-letter-${letter}`)).toBeTruthy();
    }

    // Populated letter triggers jump + haptic selection tick.
    await fireEvent.press(screen.getByTestId('alphabet-rail-letter-M'));
    expect(onSelectLetter).toHaveBeenCalledWith('M', sections[1]);
    expect(hapticSpy).toHaveBeenCalledTimes(1);

    // # bucket also jumps and fires haptic tick.
    await fireEvent.press(screen.getByTestId('alphabet-rail-letter-#'));
    expect(onSelectLetter).toHaveBeenCalledWith('#', sections[2]);
    expect(hapticSpy).toHaveBeenCalledTimes(2);

    // Unpopulated letter is disabled and does not jump.
    const emptySlot = screen.getByTestId('alphabet-rail-letter-Q');
    expect(emptySlot.props.accessibilityState?.disabled).toBe(true);
    await fireEvent.press(emptySlot);
    expect(onSelectLetter).toHaveBeenCalledTimes(2);
  });
});

describe('ContactsBulkBar', () => {
  const personal = makeBook({ id: 'ab_personal', name: 'Personal', writable: true });
  const team = makeBook({ id: 'ab_team', name: 'Team', color: '#10b981', writable: true });
  const corp = makeBook({
    id: 'ab_corp',
    name: 'Corp Directory',
    color: '#f59e0b',
    sync_connection_id: 'conn_corp',
    writable: false,
  });
  const books = [personal, team, corp];
  const groupsByBook: Record<string, GroupSummary[]> = {
    ab_personal: [
      { id: 'grp_vip', address_book_id: 'ab_personal', name: 'Close Friends', etag: '"g1"', member_count: 2 },
    ],
    ab_team: [],
    ab_corp: [],
  };

  const safeMetrics = {
    frame: { x: 0, y: 0, width: 390, height: 844 },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };

  it('enforces mixed-book guard states, omits manual Contact Merge, and lets Copy pick a writable target book', async () => {
    const onCopyToBook = jest.fn().mockResolvedValue(undefined);
    const onMoveToBook = jest.fn().mockResolvedValue(undefined);
    const onAddToGroup = jest.fn().mockResolvedValue(undefined);
    const onDelete = jest.fn().mockResolvedValue(undefined);
    const onClear = jest.fn();

    const mixedSelection = [
      makeContact({ id: 'cnt_1', address_book_id: 'ab_personal' }),
      makeContact({ id: 'cnt_4', address_book_id: 'ab_corp' }),
    ];

    await render(
      <SafeAreaProvider initialMetrics={safeMetrics}>
        <ThemeProvider initialMode="light">
          <ContactsBulkBar
            selectedContacts={mixedSelection}
            books={books}
            groupsByBook={groupsByBook}
            busy={false}
            onCopyToBook={onCopyToBook}
            onMoveToBook={onMoveToBook}
            onAddToGroup={onAddToGroup}
            onDelete={onDelete}
            onClearSelection={onClear}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('contacts-bulk-bar')).toBeTruthy();
    expect(screen.getByText('2 selected')).toBeTruthy();

    // No manual Contact Merge action in Wave 1 (web-only in v1).
    expect(screen.queryByText(/merge/i)).toBeNull();

    // Move and Delete are disabled on the primary bar because selection includes a read-only book.
    expect(screen.getByTestId('contacts-bulk-move').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('contacts-bulk-delete').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByText(MIXED_BOOK_GROUP_DISABLED_REASON)).toBeTruthy();

    // Open overflow sheet: Copy is always enabled, Group is disabled with mixed-book explanation, no Merge.
    await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
    expect(screen.queryByText(/merge/i)).toBeNull();
    const copyBtn = screen.getByTestId('contacts-bulk-copy');
    expect(copyBtn.props.accessibilityState?.disabled).toBe(false);
    expect(screen.getByTestId('contacts-bulk-add-to-group').props.accessibilityState?.disabled).toBe(
      true,
    );

    // Opening Copy picker ActionSheet shows writable books only (not Corp Directory).
    await fireEvent.press(copyBtn);
    expect(screen.getByTestId('contacts-bulk-picker-book-ab_personal')).toBeTruthy();
    expect(screen.getByTestId('contacts-bulk-picker-book-ab_team')).toBeTruthy();
    expect(screen.queryByTestId('contacts-bulk-picker-book-ab_corp')).toBeNull();

    await fireEvent.press(screen.getByTestId('contacts-bulk-picker-book-ab_team'));
    expect(onCopyToBook).toHaveBeenCalledWith('ab_team');
  });

  it('enables Add to Group, Move, and Delete when all selected contacts share one writable book', async () => {
    const onAddToGroup = jest.fn().mockResolvedValue(undefined);
    const onDelete = jest.fn().mockResolvedValue(undefined);

    const sameBookSelection = [
      makeContact({ id: 'cnt_1', address_book_id: 'ab_personal' }),
      makeContact({ id: 'cnt_2', address_book_id: 'ab_personal' }),
    ];

    await render(
      <SafeAreaProvider initialMetrics={safeMetrics}>
        <ThemeProvider initialMode="light">
          <ContactsBulkBar
            selectedContacts={sameBookSelection}
            books={books}
            groupsByBook={groupsByBook}
            busy={false}
            onCopyToBook={jest.fn()}
            onMoveToBook={jest.fn()}
            onAddToGroup={onAddToGroup}
            onDelete={onDelete}
            onClearSelection={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('contacts-bulk-move').props.accessibilityState?.disabled).toBe(false);
    expect(screen.getByTestId('contacts-bulk-delete').props.accessibilityState?.disabled).toBe(
      false,
    );

    await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
    const addGroupBtn = screen.getByTestId('contacts-bulk-add-to-group');
    expect(addGroupBtn.props.accessibilityState?.disabled).toBe(false);

    await fireEvent.press(addGroupBtn);
    await fireEvent.press(screen.getByTestId('contacts-bulk-picker-group-grp_vip'));
    expect(onAddToGroup).toHaveBeenCalledWith(groupsByBook.ab_personal![0]);

    await fireEvent.press(screen.getByTestId('contacts-bulk-delete'));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('enforces single-vs-batch action parity and exposes Select all on shared BulkActionBar', async () => {
    const onSelectAll = jest.fn();
    const onCallSingle = jest.fn();
    const onMessageSingle = jest.fn();
    const onEmailSingle = jest.fn();
    const onEditSingle = jest.fn();
    const onAddToTasksSingle = jest.fn();
    const onAddToCalendarSingle = jest.fn();
    const onToggleMailVipSingle = jest.fn();
    const onEmailSelected = jest.fn();
    const onExportVCard = jest.fn();

    const c1 = makeContact({ id: 'cnt_1', address_book_id: 'ab_personal' });
    const c2 = makeContact({
      id: 'cnt_2',
      address_book_id: 'ab_personal',
      display_name: 'Alan Turing',
      first_name: 'Alan',
      last_name: 'Turing',
      email: 'alan@example.com',
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={safeMetrics}>
        <ThemeProvider initialMode="light">
          <ContactsBulkBar
            selectedContacts={[c1]}
            totalCount={2}
            books={books}
            groupsByBook={groupsByBook}
            busy={false}
            showMailVip
            onSelectAll={onSelectAll}
            onCallSingle={onCallSingle}
            onMessageSingle={onMessageSingle}
            onEmailSingle={onEmailSingle}
            onEditSingle={onEditSingle}
            onAddToTasksSingle={onAddToTasksSingle}
            onAddToCalendarSingle={onAddToCalendarSingle}
            onToggleMailVipSingle={onToggleMailVipSingle}
            onEmailSelected={onEmailSelected}
            onExportVCard={onExportVCard}
            onCopyToBook={jest.fn()}
            onMoveToBook={jest.fn()}
            onAddToGroup={jest.fn()}
            onDelete={jest.fn()}
            onClearSelection={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      // Single selection exposes Select all + Call/Message/Email primary actions.
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-select-all'));
      expect(onSelectAll).toHaveBeenCalledTimes(1);

      await fireEvent.press(screen.getByTestId('contacts-bulk-call'));
      expect(onCallSingle).toHaveBeenCalledWith(c1);
      await fireEvent.press(screen.getByTestId('contacts-bulk-message'));
      expect(onMessageSingle).toHaveBeenCalledWith(c1);
      await fireEvent.press(screen.getByTestId('contacts-bulk-email'));
      expect(onEmailSingle).toHaveBeenCalledWith(c1);
      expect(screen.queryByTestId('contacts-bulk-email-selected')).toBeNull();

      // Single overflow exposes full detail parity: Edit, Add to Tasks, Add to Calendar, Mail VIP, Export .vcf, Delete.
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      expect(screen.getByTestId('contacts-bulk-edit')).toBeTruthy();
      expect(screen.getByTestId('contacts-bulk-add-to-tasks')).toBeTruthy();
      expect(screen.getByTestId('contacts-bulk-add-to-calendar')).toBeTruthy();
      expect(screen.getByTestId('contacts-bulk-mail-vip')).toBeTruthy();
      expect(screen.getByTestId('contacts-bulk-export-vcf')).toBeTruthy();
      expect(screen.getByTestId('contacts-bulk-delete')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('contacts-bulk-add-to-calendar'));
      expect(onAddToCalendarSingle).toHaveBeenCalledWith(c1);

      // Batch selection narrows to batch actions (Email selected, Move, Delete, Copy, Group, Export .vcf) and hides Select all once all selected.
      await view.rerender(
        <SafeAreaProvider initialMetrics={safeMetrics}>
          <ThemeProvider initialMode="light">
            <ContactsBulkBar
              selectedContacts={[c1, c2]}
              totalCount={2}
              books={books}
              groupsByBook={groupsByBook}
              busy={false}
              showMailVip
              onSelectAll={onSelectAll}
              onCallSingle={onCallSingle}
              onMessageSingle={onMessageSingle}
              onEmailSingle={onEmailSingle}
              onEditSingle={onEditSingle}
              onAddToTasksSingle={onAddToTasksSingle}
              onAddToCalendarSingle={onAddToCalendarSingle}
              onToggleMailVipSingle={onToggleMailVipSingle}
              onEmailSelected={onEmailSelected}
              onExportVCard={onExportVCard}
              onCopyToBook={jest.fn()}
              onMoveToBook={jest.fn()}
              onAddToGroup={jest.fn()}
              onDelete={jest.fn()}
              onClearSelection={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.queryByTestId('contacts-bulk-bar-select-all')).toBeNull();
      expect(screen.queryByTestId('contacts-bulk-call')).toBeNull();
      await fireEvent.press(screen.getByTestId('contacts-bulk-email-selected'));
      expect(onEmailSelected).toHaveBeenCalledWith([c1, c2]);

      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      expect(screen.queryByTestId('contacts-bulk-edit')).toBeNull();
      expect(screen.queryByTestId('contacts-bulk-add-to-calendar')).toBeNull();
      await fireEvent.press(screen.getByTestId('contacts-bulk-export-vcf'));
      expect(onExportVCard).toHaveBeenCalledWith([c1, c2]);
    } finally {
      await view.unmount();
    }
  });
});

describe('ContactsDrawerContent', () => {
  const localBook = makeBook({
    id: 'ab_personal',
    name: 'Personal',
    color: '#3b82f6',
    contact_count: 10,
    writable: true,
  });
  const syncedBook = makeBook({
    id: 'ab_icloud',
    name: 'iCloud Contacts',
    color: '#10b981',
    contact_count: 24,
    sync_connection_id: 'conn_icloud',
    writable: false,
  });
  const group: GroupSummary = {
    id: 'grp_family',
    address_book_id: 'ab_personal',
    name: 'Family',
    etag: '"grp-1"',
    member_count: 4,
  };

  it('supports local book Create/Rename&color/Delete, synced book Color-only, Group CRUD + Email group, Trash, and Sync Conflict banner', async () => {
    const onSelectScope = jest.fn();
    const onCreateBook = jest.fn().mockResolvedValue(undefined);
    const onUpdateBook = jest.fn().mockResolvedValue(undefined);
    const onDeleteBook = jest.fn().mockResolvedValue(undefined);
    const onCreateGroup = jest.fn().mockResolvedValue(undefined);
    const onRenameGroup = jest.fn().mockResolvedValue(undefined);
    const onDeleteGroup = jest.fn().mockResolvedValue(undefined);
    const onEmailGroup = jest.fn().mockResolvedValue(undefined);
    const onOpenSyncSettings = jest.fn();

    await render(
      <ThemeProvider initialMode="light">
        <ContactsDrawerContent
          books={[localBook, syncedBook]}
          groupsByBook={{ ab_personal: [group], ab_icloud: [] }}
          scope={{ kind: 'all' }}
          capabilities={[
            MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
            MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS,
          ]}
          trashCount={2}
          trashRetentionDays={30}
          syncBanner={{
            conflictCount: 2,
            errorCount: 0,
            headline: '2 sync conflicts need review',
            detail: 'Open web Settings → Calendar & Contacts to resolve.',
            connectionId: 'conn_icloud',
          }}
          onSelectScope={onSelectScope}
          onCreateBook={onCreateBook}
          onUpdateBook={onUpdateBook}
          onDeleteBook={onDeleteBook}
          onCreateGroup={onCreateGroup}
          onRenameGroup={onRenameGroup}
          onDeleteGroup={onDeleteGroup}
          onEmailGroup={onEmailGroup}
          onOpenSyncSettings={onOpenSyncSettings}
        />
      </ThemeProvider>,
    );

    // Sync Conflict banner opens web Settings -> Calendar & Contacts.
    expect(screen.getByTestId('contacts-drawer-sync-banner')).toBeTruthy();
    expect(screen.getByText('2 sync conflicts need review')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('contacts-drawer-sync-banner-action'));
    expect(onOpenSyncSettings).toHaveBeenCalledTimes(1);

    // Local Address Book actions: Rename & color + Delete.
    await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_personal'));
    expect(screen.getByTestId('drawer-book-edit-ab_personal')).toBeTruthy();
    expect(screen.getByTestId('drawer-book-delete-ab_personal')).toBeTruthy();

    // Edit local book name + color.
    await fireEvent.press(screen.getByTestId('drawer-book-edit-ab_personal'));
    await fireEvent.changeText(screen.getByTestId('drawer-book-name-input'), 'Home Personal');
    await fireEvent.press(screen.getByTestId('drawer-color-swatch-#8b5cf6'));
    await fireEvent.press(screen.getByTestId('drawer-book-save-button'));
    expect(onUpdateBook).toHaveBeenCalledWith('ab_personal', {
      name: 'Home Personal',
      color: '#8b5cf6',
    });

    // Synced Address Book actions: Color-only (Rename and Delete hidden!).
    await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_icloud'));
    expect(screen.queryByTestId('drawer-book-delete-ab_icloud')).toBeNull();
    expect(screen.getByTestId('drawer-book-color-only-ab_icloud')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drawer-book-color-only-ab_icloud'));
    expect(screen.queryByTestId('drawer-book-name-input')).toBeNull();
    await fireEvent.press(screen.getByTestId('drawer-color-swatch-#f43f5e'));
    await fireEvent.press(screen.getByTestId('drawer-book-save-button'));
    expect(onUpdateBook).toHaveBeenCalledWith('ab_icloud', { color: '#f43f5e' });

    // Contact Group actions: Email group + Rename + Delete.
    await fireEvent.press(screen.getByTestId('drawer-group-actions-grp_family'));
    await fireEvent.press(screen.getByTestId('drawer-group-email-grp_family'));
    expect(onEmailGroup).toHaveBeenCalledWith(group);

    // Create a new Contact Group.
    await fireEvent.press(screen.getByTestId('drawer-create-group-button'));
    await fireEvent.changeText(screen.getByTestId('drawer-group-name-input'), 'Design Team');
    await fireEvent.press(screen.getByTestId('drawer-group-save-button'));
    expect(onCreateGroup).toHaveBeenCalledWith('ab_personal', 'Design Team');

    // Workspace Trash entry (30-day retention).
    expect(screen.getByTestId('drawer-contacts-trash')).toBeTruthy();
    expect(screen.getByText(/30-day retention/i)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
    expect(onSelectScope).toHaveBeenCalledWith({ kind: 'trash' });
  });

  it('shows CapabilityGateNotice fallback on synced books when address_book_colors is absent', async () => {
    await render(
      <ThemeProvider initialMode="light">
        <ContactsDrawerContent
          books={[localBook, syncedBook]}
          groupsByBook={{ ab_personal: [], ab_icloud: [] }}
          scope={{ kind: 'book', bookId: 'ab_personal' }}
          capabilities={[]}
          trashCount={0}
          trashRetentionDays={30}
          syncBanner={null}
          onSelectScope={jest.fn()}
          onCreateBook={jest.fn()}
          onUpdateBook={jest.fn()}
          onDeleteBook={jest.fn()}
          onCreateGroup={jest.fn()}
          onRenameGroup={jest.fn()}
          onDeleteGroup={jest.fn()}
          onEmailGroup={jest.fn()}
          onOpenSyncSettings={jest.fn()}
        />
      </ThemeProvider>,
    );

    // Unified All Contacts gate notice when 2+ books exist but unified_contacts is absent.
    expect(screen.getByTestId('drawer-all-contacts-gate')).toBeTruthy();

    // Synced book actions show CapabilityGateNotice ("Needs Outpost server ... or later") instead of color edit.
    await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_icloud'));
    expect(screen.queryByTestId('drawer-book-color-only-ab_icloud')).toBeNull();
    expect(screen.queryByTestId('drawer-book-delete-ab_icloud')).toBeNull();
    expect(screen.getByTestId('drawer-book-color-gate-ab_icloud')).toBeTruthy();
    expect(screen.getByTestId('drawer-book-color-gate-ab_icloud-message').props.children).toMatch(
      /Needs Outpost server 1\.0\.4 or later/,
    );
  });

  it('shows Move to Trash copy for local Address Book deletion only when address_book_trash is advertised, and keeps permanent-delete warning on older servers via ConfirmSheet', async () => {
    const onDeleteBook = jest.fn().mockResolvedValue(undefined);
    const safeMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
    };

    const view = await render(
      <SafeAreaProvider initialMetrics={safeMetrics}>
        <ThemeProvider initialMode="light">
          <ContactsDrawerContent
            books={[localBook]}
            groupsByBook={{ ab_personal: [] }}
            scope={{ kind: 'book', bookId: 'ab_personal' }}
            capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
            trashCount={0}
            trashRetentionDays={30}
            syncBanner={null}
            onSelectScope={jest.fn()}
            onCreateBook={jest.fn()}
            onUpdateBook={jest.fn()}
            onDeleteBook={onDeleteBook}
            onCreateGroup={jest.fn()}
            onRenameGroup={jest.fn()}
            onDeleteGroup={jest.fn()}
            onEmailGroup={jest.fn()}
            onOpenSyncSettings={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      // Without address_book_trash: honest permanent-delete wording via shared ConfirmSheet (never Move to Trash).
      await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_personal'));
      expect(screen.queryByText('Move to Trash')).toBeNull();
      expect(screen.getByText('Delete permanently')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('drawer-book-delete-ab_personal'));
      expect(screen.getByTestId('drawer-book-delete-confirm')).toBeTruthy();
      expect(screen.getByText('Delete "Personal" permanently?')).toBeTruthy();
      expect(
        screen.getByText(
          'This permanently deletes this address book, its groups, and all of its contacts. This cannot be undone.',
        ),
      ).toBeTruthy();
      expect(screen.getByTestId('drawer-book-delete-confirm-confirm').props.accessibilityLabel).toBe(
        'Delete permanently',
      );
      await fireEvent.press(screen.getByTestId('drawer-book-delete-confirm-cancel'));

      // With address_book_trash: Move to Trash menu item and 30-day recoverable Trash copy via ConfirmSheet.
      await view.rerender(
        <SafeAreaProvider initialMetrics={safeMetrics}>
          <ThemeProvider initialMode="light">
            <ContactsDrawerContent
              books={[localBook]}
              groupsByBook={{ ab_personal: [] }}
              scope={{ kind: 'book', bookId: 'ab_personal' }}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH,
              ]}
              trashCount={0}
              trashRetentionDays={30}
              syncBanner={null}
              onSelectScope={jest.fn()}
              onCreateBook={jest.fn()}
              onUpdateBook={jest.fn()}
              onDeleteBook={onDeleteBook}
              onCreateGroup={jest.fn()}
              onRenameGroup={jest.fn()}
              onDeleteGroup={jest.fn()}
              onEmailGroup={jest.fn()}
              onOpenSyncSettings={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByText('Move to Trash')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drawer-book-delete-ab_personal'));
      expect(screen.getByTestId('drawer-book-delete-confirm')).toBeTruthy();
      expect(screen.getByText('Move "Personal" to Trash?')).toBeTruthy();
      expect(
        screen.getByText(
          'This address book, its contacts, and its groups will move to Trash for 30 days. You can restore them together from Trash.',
        ),
      ).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drawer-book-delete-confirm-confirm'));
      expect(onDeleteBook).toHaveBeenCalledWith('ab_personal');
    } finally {
      await view.unmount();
    }
  });
});

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

function createFakeContactsServer(options?: {
  books?: AddressBook[];
  contacts?: ContactSummary[];
  groupsByBook?: Record<string, GroupSummary[]>;
  syncConnections?: SyncConnectionResource[];
  trashItems?: {
    id: string;
    address_book_id: string;
    address_book_name: string;
    display_name: string;
    deleted_at: string;
  }[];
  hasMoreOnFirstPage?: boolean;
}) {
  const requests: RecordedRequest[] = [];
  let books: AddressBook[] = options?.books ?? [
    makeBook({
      id: 'ab_personal',
      name: 'Personal',
      color: '#3b82f6',
      contact_count: 2,
      writable: true,
    }),
    makeBook({
      id: 'ab_team',
      name: 'Team',
      color: '#10b981',
      contact_count: 1,
      writable: true,
    }),
    makeBook({
      id: 'ab_corp',
      name: 'Corp Directory',
      color: '#f59e0b',
      contact_count: 1,
      sync_connection_id: 'conn_google',
      writable: false,
    }),
  ];

  const contacts: ContactSummary[] = options?.contacts ?? [
    makeContact({
      id: 'cnt_ada',
      address_book_id: 'ab_personal',
      display_name: 'Ada Lovelace',
      first_name: 'Ada',
      last_name: 'Lovelace',
      organization: 'Analytical Engine',
      email: 'ada@example.com',
      phone: '+1-555-0101',
      etag: '"etag-ada"',
    }),
    makeContact({
      id: 'cnt_maya',
      address_book_id: 'ab_team',
      display_name: 'Maya Lin',
      first_name: 'Maya',
      last_name: 'Lin',
      organization: 'Studio Lin',
      email: 'maya@example.com',
      phone: '+1-555-0102',
      etag: '"etag-maya"',
    }),
    makeContact({
      id: 'cnt_zoe',
      address_book_id: 'ab_corp',
      display_name: 'Zoe Alvarez',
      first_name: 'Zoe',
      last_name: 'Alvarez',
      organization: 'Acme Corp',
      email: 'zoe@acme.test',
      phone: '+1-555-0103',
      etag: '"etag-zoe"',
    }),
    makeContact({
      id: 'cnt_411',
      address_book_id: 'ab_personal',
      display_name: '411 Info',
      first_name: '411',
      last_name: 'Info',
      organization: 'Directory Assistance',
      email: 'info@411.test',
      phone: '411',
      etag: '"etag-411"',
    }),
  ];

  const groupsByBook: Record<string, GroupSummary[]> = options?.groupsByBook ?? {
    ab_personal: [
      {
        id: 'grp_family',
        address_book_id: 'ab_personal',
        name: 'Family',
        etag: '"grp-family-v1"',
        member_count: 2,
      },
    ],
    ab_team: [],
    ab_corp: [],
  };

  const syncConnections: SyncConnectionResource[] = options?.syncConnections ?? [
    makeSyncConnection({
      id: 'conn_google',
      name: 'Work Google',
      conflicts: 2,
      state: 'ready',
    }),
  ];

  const trashItems = options?.trashItems ?? [
    {
      id: 'cnt_old',
      address_book_id: 'ab_personal',
      address_book_name: 'Personal',
      display_name: 'Old Contact',
      deleted_at: '2026-12-10T00:00:00Z',
    },
  ];

  function jsonResponse(payload: unknown, status = 200): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : status === 201 ? 'Created' : status === 204 ? 'No Content' : 'Error',
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => payload,
      text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
    } as unknown as Response;
  }

  function sortItems(list: readonly ContactSummary[], sort: string): ContactSummary[] {
    return [...list].sort((a, b) => {
      const aKey = sort === 'last' ? `${a.last_name} ${a.first_name}` : `${a.first_name} ${a.last_name}`;
      const bKey = sort === 'last' ? `${b.last_name} ${b.first_name}` : `${b.first_name} ${b.last_name}`;
      return aKey.localeCompare(bKey);
    });
  }

  function buildSections(sorted: readonly ContactSummary[]): ContactIndexSection[] {
    const sections: ContactIndexSection[] = [];
    for (let i = 0; i < sorted.length; i += 1) {
      const c = sorted[i]!;
      const raw = (c.first_name || c.display_name || '').charAt(0).toUpperCase();
      const letter = raw >= 'A' && raw <= 'Z' ? raw : '#';
      const last = sections[sections.length - 1];
      if (last && last.letter === letter) {
        sections[sections.length - 1] = { ...last, count: last.count + 1 };
      } else {
        sections.push({
          letter,
          offset: i,
          count: 1,
          start_cursor: `cur_${letter}`,
        });
      }
    }
    return sections;
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? (typeof input !== 'string' && !(input instanceof URL) ? input.method : 'GET') ?? 'GET').toUpperCase();
    const rawBody =
      typeof init?.body === 'string'
        ? init.body
        : typeof input !== 'string' && !(input instanceof URL)
          ? await input.clone().text().catch(() => '')
          : '';
    let parsedBody: unknown = undefined;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    const headerMap: Record<string, string> = {};
    const rawHeaders = init?.headers ?? (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined);
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((v, k) => {
        headerMap[k.toLowerCase()] = v;
      });
    } else if (rawHeaders && typeof rawHeaders === 'object') {
      for (const [k, v] of Object.entries(rawHeaders)) {
        headerMap[k.toLowerCase()] = String(v);
      }
    }

    requests.push({
      method,
      path: url.pathname,
      search: url.search,
      body: parsedBody,
      headers: headerMap,
    });

    // GET /api/v1/address-books
    if (method === 'GET' && url.pathname === '/api/v1/address-books') {
      return jsonResponse({ items: books, has_more: false, next_cursor: null });
    }

    // POST /api/v1/address-books
    if (method === 'POST' && url.pathname === '/api/v1/address-books') {
      const body = parsedBody as { name: string; color?: string };
      const created = makeBook({
        id: `ab_new_${books.length + 1}`,
        name: body.name,
        slug: body.name.toLowerCase().replace(/\s+/g, '-'),
        color: body.color ?? '#8b5cf6',
        contact_count: 0,
        writable: true,
      });
      books = [...books, created];
      groupsByBook[created.id] = [];
      return jsonResponse(created, 201);
    }

    // PATCH /api/v1/address-books/{id}
    const patchBookMatch = /^\/api\/v1\/address-books\/([^/]+)$/.exec(url.pathname);
    if (method === 'PATCH' && patchBookMatch) {
      const bookId = patchBookMatch[1]!;
      const body = parsedBody as { name?: string; color?: string };
      books = books.map((b) =>
        b.id === bookId
          ? { ...b, ...(body.name ? { name: body.name } : {}), ...(body.color ? { color: body.color } : {}) }
          : b,
      );
      const updated = books.find((b) => b.id === bookId);
      return jsonResponse(updated, 200);
    }

    // DELETE /api/v1/address-books/{id}
    if (method === 'DELETE' && patchBookMatch) {
      const bookId = patchBookMatch[1]!;
      books = books.filter((b) => b.id !== bookId);
      return jsonResponse(undefined, 204);
    }

    // GET /api/v1/contacts (unified)
    if (method === 'GET' && url.pathname === '/api/v1/contacts') {
      const sort = url.searchParams.get('sort') ?? 'first';
      const cursor = url.searchParams.get('cursor');
      const sorted = sortItems(contacts, sort);
      if (cursor && cursor.startsWith('cur_')) {
        const targetLetter = cursor.slice(4);
        const idx = sorted.findIndex((c) => {
          const ch = (c.first_name || c.display_name || '').charAt(0).toUpperCase();
          return (ch >= 'A' && ch <= 'Z' ? ch : '#') === targetLetter;
        });
        const sliced = idx >= 0 ? sorted.slice(idx) : sorted;
        return jsonResponse({ items: sliced, has_more: false, next_cursor: null });
      }
      if (options?.hasMoreOnFirstPage) {
        return jsonResponse({
          items: sorted.slice(0, 2),
          has_more: true,
          next_cursor: 'cur_page2',
        });
      }
      return jsonResponse({ items: sorted, has_more: false, next_cursor: null });
    }

    // GET /api/v1/contacts/index (unified)
    if (method === 'GET' && url.pathname === '/api/v1/contacts/index') {
      const sort = url.searchParams.get('sort') ?? 'first';
      const sorted = sortItems(contacts, sort);
      return jsonResponse({
        total_count: sorted.length,
        sections: buildSections(sorted),
      });
    }

    // GET /api/v1/address-books/{id}/contacts
    const bookContactsMatch = /^\/api\/v1\/address-books\/([^/]+)\/contacts$/.exec(url.pathname);
    if (method === 'GET' && bookContactsMatch) {
      const bookId = bookContactsMatch[1]!;
      const sort = url.searchParams.get('sort') ?? 'first';
      const filtered = sortItems(
        contacts.filter((c) => c.address_book_id === bookId),
        sort,
      );
      return jsonResponse({ items: filtered, has_more: false, next_cursor: null });
    }

    // GET /api/v1/address-books/{id}/contacts/index
    const bookIndexMatch = /^\/api\/v1\/address-books\/([^/]+)\/contacts\/index$/.exec(url.pathname);
    if (method === 'GET' && bookIndexMatch) {
      const bookId = bookIndexMatch[1]!;
      const sort = url.searchParams.get('sort') ?? 'first';
      const filtered = sortItems(
        contacts.filter((c) => c.address_book_id === bookId),
        sort,
      );
      return jsonResponse({
        total_count: filtered.length,
        sections: buildSections(filtered),
      });
    }

    // POST /api/v1/address-books/{id}/contacts/bulk
    const bulkMatch = /^\/api\/v1\/address-books\/([^/]+)\/contacts\/bulk$/.exec(url.pathname);
    if (method === 'POST' && bulkMatch) {
      const body = parsedBody as { action: string; contacts: { id: string }[] };
      return jsonResponse({ count: body.contacts?.length ?? 0 });
    }

    // GET /api/v1/address-books/{id}/groups
    const groupsMatch = /^\/api\/v1\/address-books\/([^/]+)\/groups$/.exec(url.pathname);
    if (method === 'GET' && groupsMatch) {
      const bookId = groupsMatch[1]!;
      return jsonResponse({
        items: groupsByBook[bookId] ?? [],
        has_more: false,
        next_cursor: null,
      });
    }

    // POST /api/v1/address-books/{id}/groups
    if (method === 'POST' && groupsMatch) {
      const bookId = groupsMatch[1]!;
      const body = parsedBody as { name: string };
      const created: GroupSummary = {
        id: `grp_new_${Date.now()}`,
        address_book_id: bookId,
        name: body.name,
        etag: '"grp-new-v1"',
        member_count: 0,
      };
      groupsByBook[bookId] = [...(groupsByBook[bookId] ?? []), created];
      return jsonResponse({ vcard: `BEGIN:VCARD\nFN:${body.name}\nEND:VCARD` }, 201);
    }

    // PATCH /api/v1/contact-groups/{id}
    const groupEditMatch = /^\/api\/v1\/contact-groups\/([^/]+)$/.exec(url.pathname);
    if (method === 'PATCH' && groupEditMatch) {
      const groupId = groupEditMatch[1]!;
      const body = parsedBody as { name?: string; add_contact_ids?: string[] };
      for (const list of Object.values(groupsByBook)) {
        for (let i = 0; i < list.length; i += 1) {
          if (list[i]!.id === groupId && body.name) {
            list[i] = { ...list[i]!, name: body.name };
          }
        }
      }
      return jsonResponse({ vcard: 'BEGIN:VCARD\nEND:VCARD' }, 200);
    }

    // DELETE /api/v1/contact-groups/{id}
    if (method === 'DELETE' && groupEditMatch) {
      const groupId = groupEditMatch[1]!;
      for (const [bookId, list] of Object.entries(groupsByBook)) {
        groupsByBook[bookId] = list.filter((g) => g.id !== groupId);
      }
      return jsonResponse(undefined, 204);
    }

    // GET /api/v1/sync/connections
    if (method === 'GET' && url.pathname === '/api/v1/sync/connections') {
      return jsonResponse({ items: syncConnections, has_more: false, next_cursor: null });
    }

    // GET /api/v1/contacts/trash
    if (method === 'GET' && url.pathname === '/api/v1/contacts/trash') {
      return jsonResponse({
        items: trashItems,
        has_more: false,
        next_cursor: null,
        retention_days: 30,
      });
    }

    return jsonResponse({ title: `Not found: ${method} ${url.pathname}` }, 404);
  };

  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fakeFetch,
    auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
  });

  return { apiClient, requests };
}

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

describe('ContactsScreen end-to-end directory integration', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetComposerBus();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-screen-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetComposerBus();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('defaults to unified All Contacts on FlatList, renders 3px color bars & read-only locks, supports sort toggle, A–Z jump, and FTS5 indexing', async () => {
    const metrics = mockViewport(390, 844);
    const hapticSpy = jest.spyOn(Haptics, 'selectionAsync').mockResolvedValue();
    const server = createFakeContactsServer({ hasMoreOnFirstPage: true });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS,
              ]}
              instanceUrl="https://outpost.example.test"
              cacheStore={cacheStore}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      // Loads unified All Contacts via GET /api/v1/contacts + GET /api/v1/contacts/index.
      await waitFor(() => {
        expect(screen.getByTestId('contacts-flatlist')).toBeTruthy();
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
      });
      expect(server.requests.some((r) => r.method === 'GET' && r.path === '/api/v1/contacts')).toBe(
        true,
      );
      expect(
        server.requests.some((r) => r.method === 'GET' && r.path === '/api/v1/contacts/index'),
      ).toBe(true);

      // 3px left-edge AddressBook.color bar in unified view with accessible book name.
      const adaBar = screen.getByTestId('contact-color-bar-cnt_ada');
      expect(adaBar.props.accessibilityLabel).toBe('Personal');
      const flatStyle = Array.isArray(adaBar.props.style)
        ? Object.assign({}, ...adaBar.props.style.filter(Boolean))
        : adaBar.props.style;
      expect(flatStyle.width).toBe(3);
      expect(flatStyle.backgroundColor).toBe('#3b82f6');

      // Hydrated contacts are indexed into SQLite FTS5 cache.db.
      await waitFor(async () => {
        const hits = await searchContactsOffline(cacheStore, 'Ada');
        expect(hits.some((h) => h.contactId === 'cnt_ada' && h.addressBookId === 'ab_personal')).toBe(
          true,
        );
      });

      // A–Z # rail jump to 'Z' (beyond page 1) fetches with start_cursor + fires haptic tick, revealing read-only contact Zoe with lock icon.
      await fireEvent.press(screen.getByTestId('alphabet-rail-letter-Z'));
      expect(hapticSpy).toHaveBeenCalled();

      await waitFor(() => {
        expect(screen.getByText('Zoe Alvarez')).toBeTruthy();
      });
      expect(
        server.requests.some(
          (r) =>
            r.method === 'GET' &&
            r.path === '/api/v1/contacts' &&
            r.search.includes('cursor=cur_Z'),
        ),
      ).toBe(true);
      expect(screen.getByTestId('contact-readonly-lock-cnt_zoe')).toBeTruthy();
      expect(screen.queryByTestId('contact-readonly-lock-cnt_ada')).toBeNull();

      // First / Last sort toggle refetches with sort=last.
      await fireEvent.press(screen.getByTestId('contacts-sort-toggle'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) =>
              r.method === 'GET' &&
              r.path === '/api/v1/contacts' &&
              r.search.includes('sort=last'),
          ),
        ).toBe(true);
      });
    } finally {
      await view.unmount();
      queryClient.clear();
      await cacheStore.close();
    }
  });

  it('falls back cleanly to per-book listing when unified_contacts capability is absent', async () => {
    const metrics = mockViewport(390, 844);
    const server = createFakeContactsServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[]}
              instanceUrl="https://outpost.example.test"
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
      });

      // Must NEVER call unified endpoints when capability is absent.
      expect(server.requests.some((r) => r.path === '/api/v1/contacts')).toBe(false);
      expect(server.requests.some((r) => r.path === '/api/v1/contacts/index')).toBe(false);

      // Uses first Address Book endpoints instead.
      expect(
        server.requests.some(
          (r) => r.method === 'GET' && r.path === '/api/v1/address-books/ab_personal/contacts',
        ),
      ).toBe(true);
      expect(
        server.requests.some(
          (r) =>
            r.method === 'GET' && r.path === '/api/v1/address-books/ab_personal/contacts/index',
        ),
      ).toBe(true);
      // No unified 3px book color bars in single-book view.
      expect(screen.queryByTestId('contact-color-bar-cnt_ada')).toBeNull();
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('runs drawer synced color-only PATCH, Group Email Bcc composer launch, Sync Conflict browser open, Trash view, and mixed-book Copy fan-out', async () => {
    const metrics = mockViewport(1180, 820);
    const openWebBrowser = jest.fn().mockResolvedValue(undefined);
    const server = createFakeContactsServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS,
              ]}
              instanceUrl="https://outpost.example.test"
              openWebBrowser={openWebBrowser}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        expect(screen.getByTestId('contacts-drawer-sync-banner')).toBeTruthy();
      });

      // Sync Conflict banner opens web Settings -> Calendar & Contacts.
      await fireEvent.press(screen.getByTestId('contacts-drawer-sync-banner-action'));
      expect(openWebBrowser).toHaveBeenCalledWith(
        'https://outpost.example.test/settings/calendar-contacts',
      );

      // Synced Address Book color-only edit sends PATCH with { color } only (no name).
      await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_corp'));
      await fireEvent.press(screen.getByTestId('drawer-book-color-only-ab_corp'));
      await fireEvent.press(screen.getByTestId('drawer-color-swatch-#06b6d4'));
      await fireEvent.press(screen.getByTestId('drawer-book-save-button'));

      await waitFor(() => {
        const patchReq = server.requests.find(
          (r) => r.method === 'PATCH' && r.path === '/api/v1/address-books/ab_corp',
        );
        expect(patchReq).toBeDefined();
        expect(patchReq?.body).toEqual({ color: '#06b6d4' });
      });

      // Contact Group "Email group" launches #1085 composer bus with members in Bcc:.
      await fireEvent.press(screen.getByTestId('drawer-group-actions-grp_family'));
      await fireEvent.press(screen.getByTestId('drawer-group-email-grp_family'));

      await waitFor(() => {
        const pending = takePendingComposerRequest();
        expect(pending).not.toBeNull();
        expect(pending?.seed.source).toBe('contacts-group');
        expect(pending?.seed.bcc).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ email: 'ada@example.com' }),
          ]),
        );
      });

      // Multi-select across ab_personal (writable) + ab_corp (read-only): Copy fans out per source book!
      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_ada'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_zoe'));

      expect(screen.getByTestId('contacts-bulk-bar')).toBeTruthy();
      expect(screen.getByText(MIXED_BOOK_GROUP_DISABLED_REASON)).toBeTruthy();
      expect(screen.queryByText(/merge/i)).toBeNull();

      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-copy'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-picker-book-ab_team'));

      await waitFor(() => {
        const copyFromPersonal = server.requests.find(
          (r) =>
            r.method === 'POST' &&
            r.path === '/api/v1/address-books/ab_personal/contacts/bulk',
        );
        const copyFromCorp = server.requests.find(
          (r) =>
            r.method === 'POST' &&
            r.path === '/api/v1/address-books/ab_corp/contacts/bulk',
        );
        expect(copyFromPersonal?.body).toEqual({
          action: 'copy',
          destination_book_id: 'ab_team',
          contacts: [{ id: 'cnt_ada', if_match: '"etag-ada"' }],
        });
        expect(copyFromCorp?.body).toEqual({
          action: 'copy',
          destination_book_id: 'ab_team',
          contacts: [{ id: 'cnt_zoe', if_match: '"etag-zoe"' }],
        });
      });

      // Switching to Workspace Trash shows 30-day retention & trashed contact.
      await fireEvent.press(screen.getByTestId('drawer-contacts-trash'));
      await waitFor(() => {
        expect(screen.getByTestId('contacts-trash-list')).toBeTruthy();
        expect(screen.getByText('Old Contact')).toBeTruthy();
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('supports local Address Book CRUD, Contact Group Create/Rename/Delete, and single-book Bulk Add to Group + Delete', async () => {
    const metrics = mockViewport(1180, 820);
    const server = createFakeContactsServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              capabilities={[
                MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS,
              ]}
              instanceUrl="https://outpost.example.test"
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        expect(screen.getByTestId('drawer-group-grp_family')).toBeTruthy();
      });

      // Create local Address Book.
      await fireEvent.press(screen.getByTestId('drawer-create-book-button'));
      await fireEvent.changeText(screen.getByTestId('drawer-book-name-input'), 'Clients');
      await fireEvent.press(screen.getByTestId('drawer-color-swatch-#8b5cf6'));
      await fireEvent.press(screen.getByTestId('drawer-book-save-button'));

      await waitFor(() => {
        const postBook = server.requests.find(
          (r) => r.method === 'POST' && r.path === '/api/v1/address-books',
        );
        expect(postBook?.body).toEqual({ name: 'Clients', color: '#8b5cf6' });
      });

      // Delete local Address Book (ab_team).
      await fireEvent.press(screen.getByTestId('drawer-book-actions-ab_team'));
      await fireEvent.press(screen.getByTestId('drawer-book-delete-ab_team'));
      await fireEvent.press(screen.getByTestId('drawer-book-delete-confirm-confirm'));
      await waitFor(() => {
        expect(
          server.requests.some(
            (r) => r.method === 'DELETE' && r.path === '/api/v1/address-books/ab_team',
          ),
        ).toBe(true);
      });

      // Single-book multi-select (cnt_ada + cnt_411 both in ab_personal) -> Add to Group + Delete.
      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_ada'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_411'));

      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-add-to-group'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-picker-group-grp_family'));
      await waitFor(() => {
        const addReq = server.requests.find(
          (r) => r.method === 'PATCH' && r.path === '/api/v1/contact-groups/grp_family',
        );
        expect(addReq?.headers['if-match']).toBe('"grp-family-v1"');
        expect(addReq?.body).toEqual({
          add_contact_ids: expect.arrayContaining(['cnt_ada', 'cnt_411']),
        });
      });

      // Rename Contact Group.
      await fireEvent.press(screen.getByTestId('drawer-group-actions-grp_family'));
      await fireEvent.press(screen.getByTestId('drawer-group-rename-grp_family'));
      await fireEvent.changeText(screen.getByTestId('drawer-group-name-input'), 'Close Family');
      await fireEvent.press(screen.getByTestId('drawer-group-save-button'));
      await waitFor(() => {
        const renameReq = server.requests.find(
          (r) =>
            r.method === 'PATCH' &&
            r.path === '/api/v1/contact-groups/grp_family' &&
            typeof (r.body as { name?: string })?.name === 'string',
        );
        expect(renameReq?.body).toEqual({ name: 'Close Family' });
      });

      // Delete Contact Group.
      await fireEvent.press(screen.getByTestId('drawer-group-actions-grp_family'));
      await fireEvent.press(screen.getByTestId('drawer-group-delete-grp_family'));
      await fireEvent.press(screen.getByTestId('drawer-group-save-button'));
      await waitFor(() => {
        const delReq = server.requests.find(
          (r) => r.method === 'DELETE' && r.path === '/api/v1/contact-groups/grp_family',
        );
        expect(delReq?.headers['if-match']).toBe('"grp-family-v1"');
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it.each<[SurfaceStyle, ModePreference]>([
    ['inset', 'light'],
    ['inset', 'dark'],
    ['hybrid', 'light'],
    ['hybrid', 'dark'],
    ['flat', 'light'],
    ['flat', 'dark'],
  ])(
    'renders tablet 2-pane framing cleanly for %s surface in %s mode',
    async (surface, mode) => {
      const metrics = mockViewport(1024, 768);
      const server = createFakeContactsServer();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode={mode}>
              <ContactsScreen
                apiClient={server.apiClient}
                capabilities={[
                  MOBILE_CAPABILITIES.UNIFIED_CONTACTS,
                  MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS,
                ]}
                instanceUrl="https://outpost.example.test"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByTestId('contacts-two-pane-list-pane')).toBeTruthy();
          expect(screen.getByTestId('contacts-two-pane-detail-pane')).toBeTruthy();
          expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        });

        // Persistent drawer is docked open at >=1024pt.
        expect(screen.getByTestId('contacts-app-drawer-panel')).toBeTruthy();
      } finally {
        await view.unmount();
        queryClient.clear();
      }
    },
  );

  it('renders contact.photo_url in ContactsListPane directory rows via PersonAvatar with initials fallback', async () => {
    const book = makeBook({ id: 'ab_personal', name: 'Personal' });
    const photoUri = 'data:image/jpeg;base64,/9j/4A==';
    const contactWithPhoto = makeContact({
      id: 'cnt_maya',
      first_name: 'Maya',
      last_name: 'Lin',
      display_name: 'Maya Lin',
      email: 'maya@example.com',
      photo_url: photoUri,
    });
    const contactWithoutPhoto = makeContact({
      id: 'cnt_no_photo',
      first_name: 'Grace',
      last_name: 'Hopper',
      display_name: 'Grace Hopper',
      email: 'grace@example.com',
      photo_url: undefined,
    });

    const view = await render(
      <ThemeProvider initialMode="light">
        <ContactsListPane
          contacts={[contactWithPhoto, contactWithoutPhoto]}
          books={[book]}
          groupsByBook={{}}
          sections={[]}
          totalCount={2}
          sort="first"
          onToggleSort={jest.fn()}
          showBookColorBar={false}
          selectedContactId={null}
          onSelectContact={jest.fn()}
          selectionMode={false}
          selectedIds={new Set()}
          onToggleSelectionMode={jest.fn()}
          onToggleSelectContact={jest.fn()}
          onEnterSelectionWithContact={jest.fn()}
          onClearSelection={jest.fn()}
          activeLetter={null}
          isJumped={false}
          onJumpToLetter={jest.fn()}
          onJumpToTop={jest.fn()}
          syncBanner={null}
          onOpenSyncSettings={jest.fn()}
          bulkBusy={false}
          onBulkCopyToBook={jest.fn()}
          onBulkMoveToBook={jest.fn()}
          onBulkAddToGroup={jest.fn()}
          onBulkDelete={jest.fn()}
        />
      </ThemeProvider>,
    );

    try {
      const img = screen.getByTestId('contact-avatar-image-cnt_maya');
      expect(img.props.source).toEqual({ uri: photoUri });
      expect(screen.queryByTestId('contact-avatar-initials-cnt_maya')).toBeNull();

      expect(screen.getByTestId('contact-avatar-initials-cnt_no_photo').props.children).toBe('GH');
      expect(screen.queryByTestId('contact-avatar-image-cnt_no_photo')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('supports Email selected, batch Export .vcf, single-select Add to Calendar handoff, and offline cancel-by-ID Undo in ContactsScreen', async () => {
    resetToastStore();
    resetComposerBus();
    const metrics = mockViewport(390, 844);
    const server = createFakeContactsServer();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const exportBatchVCard = jest.fn().mockResolvedValue(undefined);

    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-screen-offline-'));
    const driver = createNodeSqliteDriver();
    const durableStore = await openDurableDatabase({
      dbPath: path.join(dir, 'durable.db'),
      driver,
    });
    const registry = createPendingChangesRegistry();
    registerContactsReplayRules(registry);
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_screen_test',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [],
        },
        getAccessToken: async () => 'tok',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok-2',
          accessExpiresAt: '2026-12-21T00:00:00Z',
        }),
        signOut: async () => undefined,
      },
      fetchImpl: async () => new Response(null, { status: 204 }),
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={server.apiClient}
              queueEngine={queueEngine}
              capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
              instanceUrl="https://outpost.example.test"
              exportBatchVCard={exportBatchVCard}
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('contact-row-cnt_ada')).toBeTruthy();
        expect(screen.getByTestId('contact-row-cnt_zoe')).toBeTruthy();
      });

      // 1) Batch Email selected & Export .vcf
      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_ada'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_zoe'));

      await fireEvent.press(screen.getByTestId('contacts-bulk-email-selected'));
      const composerReq = takePendingComposerRequest();
      expect(composerReq?.seed.source).toBe('contacts');
      expect(composerReq?.seed.to).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ email: 'ada@example.com' }),
          expect.objectContaining({ email: 'zoe@acme.test' }),
        ]),
      );

      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-export-vcf'));
      await waitFor(() => {
        expect(exportBatchVCard).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({ id: 'cnt_ada' }),
            expect.objectContaining({ id: 'cnt_zoe' }),
          ]),
        );
      });

      // 2) Single-selection Add to Calendar opens CalendarCreateEventSheet pre-filled with contact name & email.
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-clear'));
      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_ada'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-add-to-calendar'));

      await waitFor(() => {
        expect(screen.getByTestId('contact-calendar-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe(
          'Meeting with Ada Lovelace',
        );
        expect(screen.getByTestId('calendar-quick-attendees')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('contact-calendar-create-sheet-backdrop'));
      await waitFor(() => {
        expect(screen.queryByTestId('contact-calendar-create-sheet')).toBeNull();
      });

      // 3) Switch offline -> batch delete queues offline with · Offline toast & cancel-by-ID Undo restores list immediately.
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <ContactsScreen
                apiClient={server.apiClient}
                queueEngine={queueEngine}
                isOffline
                capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
                instanceUrl="https://outpost.example.test"
                exportBatchVCard={exportBatchVCard}
              />
              <ToastHost reduceMotion />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_ada'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-delete'));

      await waitFor(() => {
        expect(screen.queryByTestId('contact-row-cnt_ada')).toBeNull();
        expect(screen.getByText('Undo')).toBeTruthy();
      });
      expect(queueEngine.getSnapshot().items).toHaveLength(1);

      // Tap Undo -> cancels queued delete by ID and brings Ada back into the list.
      await fireEvent.press(screen.getByText('Undo'));
      await waitFor(() => {
        expect(queueEngine.getSnapshot().items).toHaveLength(0);
        expect(screen.getByTestId('contact-row-cnt_ada')).toBeTruthy();
      });
    } finally {
      await view.unmount();
      await queueEngine.stop();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
      resetToastStore();
      resetComposerBus();
    }
  });

  it('re-shows contact if a queued offline delete fails/conflicts, and prevents flash-back while refetch settles after a successful drain', async () => {
    resetToastStore();
    const metrics = mockViewport(390, 844);
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-settle-'));
    const driver = createNodeSqliteDriver();
    const durableStore = await openDurableDatabase({
      dbPath: path.join(dir, 'durable.db'),
      driver,
    });
    const registry = createPendingChangesRegistry();
    registerContactsReplayRules(registry);

    let queueResponseMode: 'conflict' | 'ok' = 'conflict';
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_settle_test',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [],
        },
        getAccessToken: async () => 'tok',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok-2',
          accessExpiresAt: '2026-12-21T00:00:00Z',
        }),
        signOut: async () => undefined,
      },
      fetchImpl: async () => {
        if (queueResponseMode === 'conflict') {
          return new Response(
            JSON.stringify({ title: 'Precondition Failed', detail: 'Changed elsewhere.' }),
            { status: 412, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(null, { status: 204 });
      },
    });

    const books = [makeBook({ id: 'ab_personal', name: 'Personal', writable: true })];
    let serverContacts = [
      makeContact({ id: 'cnt_ada', address_book_id: 'ab_personal', display_name: 'Ada Lovelace', etag: '"e1"' }),
      makeContact({ id: 'cnt_bob', address_book_id: 'ab_personal', display_name: 'Bob Smith', first_name: 'Bob', last_name: 'Smith', etag: '"e2"' }),
    ];

    let holdNextListFetch = false;
    const listFetchGate: { release: (() => void) | null } = { release: null };
    const heldListGate = () =>
      new Promise<void>((resolve) => {
        listFetchGate.release = resolve;
      });

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/address-books') {
        return new Response(JSON.stringify({ items: books, has_more: false, next_cursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/v1/address-books/ab_personal/contacts') {
        if (holdNextListFetch) {
          holdNextListFetch = false;
          await heldListGate();
        }
        return new Response(
          JSON.stringify({ items: serverContacts, has_more: false, next_cursor: null }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/address-books/ab_personal/contacts/index') {
        return new Response(
          JSON.stringify({ total_count: serverContacts.length, sections: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/address-books/ab_personal/groups') {
        return new Response(JSON.stringify({ items: [], has_more: false, next_cursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/v1/sync/connections' || url.pathname === '/api/v1/contacts/trash') {
        return new Response(
          JSON.stringify({ items: [], retention_days: 30, has_more: false, next_cursor: null }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      fetch: fakeFetch,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <ContactsScreen
              apiClient={apiClient}
              queueEngine={queueEngine}
              capabilities={[]}
              instanceUrl="https://outpost.example.test"
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('contact-row-cnt_ada')).toBeTruthy();
        expect(screen.getByTestId('contact-row-cnt_bob')).toBeTruthy();
      });

      // Go offline and delete Ada -> hidden while pending.
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <ContactsScreen
                apiClient={apiClient}
                queueEngine={queueEngine}
                isOffline
                capabilities={[]}
                instanceUrl="https://outpost.example.test"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_ada'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-delete'));
      await waitFor(() => {
        expect(screen.queryByTestId('contact-row-cnt_ada')).toBeNull();
      });

      // Reconnect -> queue replays and hits 412 conflict -> Ada MUST reappear (not stay hidden forever).
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <ContactsScreen
                apiClient={apiClient}
                queueEngine={queueEngine}
                capabilities={[]}
                instanceUrl="https://outpost.example.test"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        await queueEngine.start();
        await queueEngine.flush();
      });
      await waitFor(() => {
        expect(screen.getByTestId('contact-row-cnt_ada')).toBeTruthy();
      });

      // Now go offline, delete Bob, reconnect with 204 OK while list refetch is held -> Bob stays hidden (no flash-back!).
      await act(async () => {
        await queueEngine.stop();
      });
      queueResponseMode = 'ok';

      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <ContactsScreen
                apiClient={apiClient}
                queueEngine={queueEngine}
                isOffline
                capabilities={[]}
                instanceUrl="https://outpost.example.test"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await fireEvent.press(screen.getByTestId('contacts-select-mode-toggle'));
      await fireEvent.press(screen.getByTestId('contact-row-cnt_bob'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('contacts-bulk-delete'));
      await waitFor(() => {
        expect(screen.queryByTestId('contact-row-cnt_bob')).toBeNull();
      });

      // Hold the post-drain list refetch and simulate server having deleted Bob.
      holdNextListFetch = true;
      serverContacts = serverContacts.filter((c) => c.id !== 'cnt_bob');

      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <ContactsScreen
                apiClient={apiClient}
                queueEngine={queueEngine}
                capabilities={[]}
                instanceUrl="https://outpost.example.test"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        await queueEngine.start();
        await queueEngine.flush();
      });

      // Queue row drained, refetch is STILL in flight -> Bob MUST stay hidden (no flash-back!).
      expect(screen.queryByTestId('contact-row-cnt_bob')).toBeNull();

      // Release refetch -> fresh server list lands and Bob remains absent.
      await act(async () => {
        listFetchGate.release?.();
      });
      await waitFor(() => {
        expect(screen.queryByTestId('contact-row-cnt_bob')).toBeNull();
        expect(screen.getByTestId('contact-row-cnt_ada')).toBeTruthy();
      });
    } finally {
      listFetchGate.release?.();
      await view.unmount();
      await queueEngine.stop();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
      resetToastStore();
    }
  });

  it('labels Select all as loaded count when more contact pages exist', async () => {
    const metrics = mockViewport(390, 844);
    const book = makeBook({ id: 'ab_personal', name: 'Personal', writable: true });
    const c1 = makeContact({ id: 'cnt_1', address_book_id: 'ab_personal' });
    const c2 = makeContact({ id: 'cnt_2', address_book_id: 'ab_personal', display_name: 'Bob' });

    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialMode="light">
          <ContactsListPane
            contacts={[c1, c2]}
            books={[book]}
            groupsByBook={{}}
            sections={[]}
            totalCount={200}
            hasMoreContacts
            sort="first"
            onToggleSort={jest.fn()}
            showBookColorBar={false}
            selectedContactId={null}
            onSelectContact={jest.fn()}
            selectionMode
            selectedIds={new Set(['cnt_1'])}
            onToggleSelectionMode={jest.fn()}
            onToggleSelectContact={jest.fn()}
            onEnterSelectionWithContact={jest.fn()}
            onSelectAllContacts={jest.fn()}
            onClearSelection={jest.fn()}
            activeLetter={null}
            isJumped={false}
            onJumpToLetter={jest.fn()}
            onJumpToTop={jest.fn()}
            syncBanner={null}
            onOpenSyncSettings={jest.fn()}
            bulkBusy={false}
            onBulkCopyToBook={jest.fn()}
            onBulkMoveToBook={jest.fn()}
            onBulkAddToGroup={jest.fn()}
            onBulkDelete={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      expect(screen.getByText('Select 2 loaded')).toBeTruthy();

      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialMode="light">
            <ContactsListPane
              contacts={[c1, c2]}
              books={[book]}
              groupsByBook={{}}
              sections={[]}
              totalCount={200}
              hasMoreContacts
              sort="first"
              onToggleSort={jest.fn()}
              showBookColorBar={false}
              selectedContactId={null}
              onSelectContact={jest.fn()}
              selectionMode
              selectedIds={new Set(['cnt_1', 'cnt_2'])}
              onToggleSelectionMode={jest.fn()}
              onToggleSelectContact={jest.fn()}
              onEnterSelectionWithContact={jest.fn()}
              onSelectAllContacts={jest.fn()}
              onClearSelection={jest.fn()}
              activeLetter={null}
              isJumped={false}
              onJumpToLetter={jest.fn()}
              onJumpToTop={jest.fn()}
              syncBanner={null}
              onOpenSyncSettings={jest.fn()}
              bulkBusy={false}
              onBulkCopyToBook={jest.fn()}
              onBulkMoveToBook={jest.fn()}
              onBulkAddToGroup={jest.fn()}
              onBulkDelete={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByText('2 of 200 selected')).toBeTruthy();
      expect(screen.queryByTestId('contacts-bulk-bar-select-all')).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});




