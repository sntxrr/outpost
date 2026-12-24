import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth/capabilities';
import { ThemeProvider } from '@/theme';

import { EmailListPane } from './EmailListPane';
import type {
  EmailListItem,
  MailAccountResource,
  MailFolderResource,
  MailSelection,
} from './mail-queries';
import {
  DEFAULT_POP3_TRASH_CAP_BYTES,
  computePop3TrashUsageLevel,
  formatPop3StorageBytes,
  selectPop3TrashWarningBanners,
  supportsPop3TrashUsage,
  type MailPOP3TrashUsage,
} from './pop3-trash-usage';

const MIB = 1024 * 1024;
const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

function makeUsage(
  usedBytes: number,
  overrides: Partial<MailPOP3TrashUsage> = {},
): MailPOP3TrashUsage {
  const cap = overrides.cap_bytes ?? DEFAULT_POP3_TRASH_CAP_BYTES;
  const level =
    overrides.level ??
    (usedBytes >= cap ? 'exceeded' : usedBytes * 4 >= cap * 3 ? 'warning' : 'normal');
  return {
    used_bytes: usedBytes,
    trash_bytes: overrides.trash_bytes ?? usedBytes,
    spam_bytes: overrides.spam_bytes ?? 0,
    cap_bytes: cap,
    level,
  };
}

function makeAccount(overrides: Partial<MailAccountResource> = {}): MailAccountResource {
  return {
    id: 'mac_pop3_1',
    name: 'Home POP',
    email: 'home@example.test',
    color: '#3b82f6',
    provider: 'pop3',
    protocol: 'pop3',
    auth_kind: 'password',
    imap_host: 'pop.example.test',
    imap_port: 995,
    imap_security: 'tls',
    imap_username: 'home@example.test',
    has_smtp: false,
    saves_sent_mail: false,
    local_copy_window: 'all',
    search_all_mail: false,
    include_in_all_inboxes: true,
    plain_text_default: false,
    smtp_max_message_bytes: 0,
    has_pinned_cert: false,
    state: 'ready',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    etag: '"mac_pop3_1-1"',
    pop3: {
      retention: 'keep',
      retention_days: 14,
      delete_on_empty_trash: false,
    },
    ...overrides,
  };
}

function makeFolder(overrides: Partial<MailFolderResource> = {}): MailFolderResource {
  return {
    id: 'mfl_trash_1',
    account_id: 'mac_pop3_1',
    imap_name: 'Trash',
    display_name: 'Trash',
    delimiter: '/',
    role: 'trash',
    selectable: true,
    unread_count: 0,
    total_count: 2,
    ...overrides,
  };
}

function makeItem(overrides: Partial<EmailListItem> = {}): EmailListItem {
  return {
    id: 'msg_1',
    mode: 'flat',
    latestMessageId: 'msg_1',
    messageIds: ['msg_1'],
    threadId: 'thr_1',
    accountId: 'mac_pop3_1',
    folderId: 'mfl_trash_1',
    from: { name: 'Samira', address: 'samira@example.test' },
    participants: [{ name: 'Samira', address: 'samira@example.test' }],
    subject: 'Old newsletter',
    snippet: 'Preview snippet',
    sortAt: '2026-12-20T12:00:00Z',
    receivedAt: '2026-12-20T12:00:00Z',
    isRead: true,
    isFlagged: false,
    isPinned: false,
    hasAttachments: false,
    messageCount: 1,
    unreadCount: 0,
    hasDraft: false,
    draftId: null,
    draftSnippet: null,
    draftUpdatedAt: null,
    draftCount: 0,
    snoozedUntil: null,
    canMoveToInbox: true,
    ...overrides,
  };
}

function renderListPane(params: {
  selection: MailSelection;
  accounts: readonly MailAccountResource[];
  folders: readonly MailFolderResource[];
  items?: readonly EmailListItem[];
  capabilities?: CapabilitySource;
  isOffline?: boolean;
  onEmptyFolder?: (folderId: string) => Promise<void>;
}) {
  return render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider>
        <EmailListPane
          selection={params.selection}
          items={params.items ?? [makeItem()]}
          accounts={params.accounts}
          folders={params.folders}
          views={[]}
          selectedItemId={null}
          selectedIds={new Set()}
          rowDensity="comfortable"
          showAvatars={false}
          swipeLeftConfig="trash"
          swipeRightConfig="toggle_read"
          isOffline={params.isOffline ?? false}
          isLoading={false}
          hasMore={false}
          capabilities={params.capabilities}
          onEmptyFolder={params.onEmptyFolder}
          onSelectItem={jest.fn()}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
        />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Mobile POP3 Trash/Spam 500 MiB storage cap & inline Trash/Spam banner (#1325)', () => {
  it('formats binary units and evaluates 75% / 100% thresholds cleanly', () => {
    expect(formatPop3StorageBytes(0)).toBe('0 B');
    expect(formatPop3StorageBytes(375 * MIB)).toBe('375 MiB');
    expect(formatPop3StorageBytes(500 * MIB)).toBe('500 MiB');
    expect(formatPop3StorageBytes(500 * MIB - 1, 500 * MIB)).toBe('499.9 MiB');
    expect(computePop3TrashUsageLevel(makeUsage(375 * MIB - 1))).toBe('normal');
    expect(computePop3TrashUsageLevel(makeUsage(375 * MIB))).toBe('warning');
    expect(computePop3TrashUsageLevel(makeUsage(500 * MIB))).toBe('exceeded');
    expect(supportsPop3TrashUsage([MOBILE_CAPABILITIES.POP3_TRASH_USAGE])).toBe(true);
    expect(supportsPop3TrashUsage([MOBILE_CAPABILITIES.MOBILE_OAUTH])).toBe(false);
  });

  it('disambiguates multiple POP3 accounts in unified views and uses limit reached copy at exact 100%', async () => {
    const onEmptyFolder = jest.fn(async () => undefined);
    const exactUsage = makeUsage(500 * MIB);
    const overUsage = makeUsage(540 * MIB);
    const acctA = makeAccount({
      id: 'mac_pop3_a',
      name: 'Personal POP',
      pop3: {
        retention: 'keep',
        retention_days: 14,
        delete_on_empty_trash: false,
        trash_usage: exactUsage,
      },
    });
    const acctB = makeAccount({
      id: 'mac_pop3_b',
      name: 'Archive POP',
      email: 'archive@example.test',
      pop3: {
        retention: 'keep',
        retention_days: 14,
        delete_on_empty_trash: false,
        trash_usage: overUsage,
      },
    });
    const trashA = makeFolder({
      id: 'mfl_trash_a',
      account_id: acctA.id,
      total_count: 2,
      pop3_trash_usage: exactUsage,
    });
    const trashB = makeFolder({
      id: 'mfl_trash_b',
      account_id: acctB.id,
      total_count: 3,
      pop3_trash_usage: overUsage,
    });

    await renderListPane({
      selection: { kind: 'unified', id: 'all_inboxes' },
      accounts: [acctA, acctB],
      folders: [trashA, trashB],
      capabilities: [MOBILE_CAPABILITIES.POP3_TRASH_USAGE],
      onEmptyFolder,
    });

    expect(
      screen.getByText(/Personal POP: POP3 Trash & Spam limit reached \(500 MiB of 500 MiB, 100%\)/),
    ).toBeTruthy();
    expect(
      screen.getByText(/Archive POP: POP3 Trash & Spam over 500 MiB \(540 MiB, 108%\)/),
    ).toBeTruthy();

    await fireEvent.press(screen.getByTestId('email-pop3-empty-trash-mac_pop3_b'));
    expect(screen.getByText('Empty Trash for Archive POP?')).toBeTruthy();
    expect(screen.getByText(/All messages in Trash for Archive POP/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-list-empty-folder-confirm-confirm'));
    await waitFor(() => {
      expect(onEmptyFolder).toHaveBeenCalledWith(trashB.id);
    });
  });

  it('renders inline Trash/Spam header banner with Empty Trash confirmation on Trash folder', async () => {
    const onEmptyFolder = jest.fn(async () => undefined);
    const usage = makeUsage(120 * MIB);
    const account = makeAccount({
      pop3: {
        retention: 'keep',
        retention_days: 14,
        delete_on_empty_trash: false,
        trash_usage: usage,
      },
    });
    const trash = makeFolder({ total_count: 2, pop3_trash_usage: usage });

    await renderListPane({
      selection: { kind: 'folder', id: trash.id },
      accounts: [account],
      folders: [trash],
      capabilities: [MOBILE_CAPABILITIES.POP3_TRASH_USAGE],
      onEmptyFolder,
    });

    expect(screen.queryByTestId('email-pop3-trash-usage-banner')).toBeNull();
    const emptyBar = screen.getByTestId('email-empty-folder-bar');
    expect(emptyBar).toBeTruthy();
    expect(screen.getByText(/2 messages in Trash · 120 MiB of 500 MiB/)).toBeTruthy();

    await fireEvent.press(screen.getByTestId('email-empty-folder-button'));
    expect(screen.getByTestId('email-list-empty-folder-confirm-dialog')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-list-empty-folder-confirm-confirm'));
    await waitFor(() => {
      expect(onEmptyFolder).toHaveBeenCalledWith(trash.id);
    });
  });

  it('renders warning banner at >=75% (400 MiB) and triggers inline Empty Trash and Empty Spam', async () => {
    const onEmptyFolder = jest.fn(async () => undefined);
    const usage = makeUsage(400 * MIB, { trash_bytes: 250 * MIB, spam_bytes: 150 * MIB });
    const account = makeAccount({
      pop3: {
        retention: 'keep',
        retention_days: 14,
        delete_on_empty_trash: false,
        trash_usage: usage,
      },
    });
    const trash = makeFolder({ id: 'mfl_trash_1', role: 'trash', total_count: 3, pop3_trash_usage: usage });
    const spam = makeFolder({
      id: 'mfl_spam_1',
      imap_name: 'Spam',
      display_name: 'Spam',
      role: 'spam',
      total_count: 1,
      pop3_trash_usage: usage,
    });

    await renderListPane({
      selection: { kind: 'folder', id: trash.id },
      accounts: [account],
      folders: [trash, spam],
      capabilities: [MOBILE_CAPABILITIES.POP3_TRASH_USAGE],
      onEmptyFolder,
    });

    // Warning banner replaces duplicate neutral empty-folder bar when Trash Empty action is already inline.
    expect(screen.queryByTestId('email-empty-folder-bar')).toBeNull();
    expect(screen.getByTestId('email-pop3-trash-usage-banner')).toBeTruthy();
    expect(screen.getByText(/POP3 Trash & Spam using 400 MiB of 500 MiB \(80%\)/)).toBeTruthy();
    expect(screen.getByTestId('email-pop3-empty-trash')).toBeTruthy();
    expect(screen.getByTestId('email-pop3-empty-spam')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('email-pop3-empty-spam'));
    expect(screen.getByText('Empty Spam?')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-list-empty-folder-confirm-confirm'));
    await waitFor(() => {
      expect(onEmptyFolder).toHaveBeenCalledWith(spam.id);
    });
  });

  it('escalates to prominent high-emphasis warning at >=100% (520 MiB) and disables empty actions when offline', async () => {
    const onEmptyFolder = jest.fn(async () => undefined);
    const usage = makeUsage(520 * MIB, { trash_bytes: 370 * MIB, spam_bytes: 150 * MIB });
    const account = makeAccount({
      pop3: {
        retention: 'keep',
        retention_days: 14,
        delete_on_empty_trash: false,
        trash_usage: usage,
      },
    });
    const trash = makeFolder({ id: 'mfl_trash_1', role: 'trash', total_count: 4, pop3_trash_usage: usage });

    await renderListPane({
      selection: { kind: 'unified', id: 'all_inboxes' },
      accounts: [account],
      folders: [trash],
      capabilities: [MOBILE_CAPABILITIES.POP3_TRASH_USAGE],
      isOffline: true,
      onEmptyFolder,
    });

    expect(screen.getByTestId('email-pop3-trash-usage-banner')).toBeTruthy();
    expect(screen.getByText(/POP3 Trash & Spam over 500 MiB \(520 MiB, 104%\)/)).toBeTruthy();
    expect(screen.getByText(/never auto-deletes POP3 mail or blocks moves/i)).toBeTruthy();
    expect(screen.getByText('Empty Trash (online only)')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('email-pop3-empty-trash'));
    expect(screen.queryByTestId('email-list-empty-folder-confirm-dialog')).toBeNull();
    expect(onEmptyFolder).not.toHaveBeenCalled();
  });

  it('gates POP3 storage banners cleanly on pop3_trash_usage while keeping inline Empty Trash on older servers (ADR-0037)', async () => {
    const usage = makeUsage(520 * MIB);
    const account = makeAccount({
      pop3: {
        retention: 'keep',
        retention_days: 14,
        delete_on_empty_trash: false,
        trash_usage: usage,
      },
    });
    const trash = makeFolder({ id: 'mfl_trash_1', role: 'trash', total_count: 2, pop3_trash_usage: usage });

    expect(
      selectPop3TrashWarningBanners({
        selection: { kind: 'folder', id: trash.id },
        selectedFolder: trash,
        accounts: [account],
        folders: [trash],
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
      }),
    ).toEqual([]);

    await renderListPane({
      selection: { kind: 'folder', id: trash.id },
      accounts: [account],
      folders: [trash],
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
      onEmptyFolder: jest.fn(async () => undefined),
    });

    // Older server lacking pop3_trash_usage hides the POP3 cap banner and usage readout,
    // while keeping the standard inline Empty Trash bar intact.
    expect(screen.queryByTestId('email-pop3-trash-usage-banner')).toBeNull();
    expect(screen.getByTestId('email-empty-folder-bar')).toBeTruthy();
    expect(screen.getByText('2 messages in Trash')).toBeTruthy();
    expect(screen.queryByText(/500 MiB/)).toBeNull();
  });
});
