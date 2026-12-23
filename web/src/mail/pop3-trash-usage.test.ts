import { describe, expect, it } from 'vitest';
import type { MailAccount, MailFolder } from './api';
import {
  DEFAULT_POP3_TRASH_CAP_BYTES,
  computePOP3TrashUsageLevel,
  computePOP3TrashUsagePercent,
  formatPOP3StorageBytes,
  resolveAccountPOP3TrashUsage,
  selectPOP3TrashWarningBanners,
  type MailPOP3TrashUsage,
} from './pop3-trash-usage';

const MIB = 1024 * 1024;

function makeAccount(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'mac_pop3',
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
    etag: '"mac_pop3-1"',
    pop3: {
      retention: 'keep',
      retention_days: 14,
      delete_on_empty_trash: false,
    },
    ...overrides,
  };
}

function makeFolder(overrides: Partial<MailFolder> = {}): MailFolder {
  return {
    id: 'mfl_trash',
    account_id: 'mac_pop3',
    imap_name: 'Trash',
    display_name: 'Trash',
    delimiter: '/',
    role: 'trash',
    selectable: true,
    unread_count: 0,
    total_count: 3,
    ...overrides,
  };
}

function makeUsage(usedBytes: number, level?: MailPOP3TrashUsage['level']): MailPOP3TrashUsage {
  const computedLevel =
    level ??
    (usedBytes >= DEFAULT_POP3_TRASH_CAP_BYTES
      ? 'exceeded'
      : usedBytes * 4 >= DEFAULT_POP3_TRASH_CAP_BYTES * 3
        ? 'warning'
        : 'normal');
  return {
    used_bytes: usedBytes,
    trash_bytes: usedBytes,
    spam_bytes: 0,
    cap_bytes: DEFAULT_POP3_TRASH_CAP_BYTES,
    level: computedLevel,
  };
}

describe('pop3-trash-usage', () => {
  it('formats binary byte units cleanly around 375 MiB and 500 MiB', () => {
    expect(formatPOP3StorageBytes(0)).toBe('0 B');
    expect(formatPOP3StorageBytes(512)).toBe('512 B');
    expect(formatPOP3StorageBytes(512 * 1024)).toBe('512 KiB');
    expect(formatPOP3StorageBytes(375 * MIB)).toBe('375 MiB');
    expect(formatPOP3StorageBytes(500 * MIB)).toBe('500 MiB');
    expect(formatPOP3StorageBytes(500 * MIB - 1, 500 * MIB)).toBe('499.9 MiB');
    expect(formatPOP3StorageBytes(412.5 * MIB)).toBe('412.5 MiB');
    expect(formatPOP3StorageBytes(1.5 * 1024 * MIB)).toBe('1.5 GiB');
  });

  it('classifies <75% as normal, >=75% as warning, and >=100% as exceeded', () => {
    expect(computePOP3TrashUsageLevel(makeUsage(375 * MIB - 1))).toBe('normal');
    expect(computePOP3TrashUsageLevel(makeUsage(375 * MIB))).toBe('warning');
    expect(computePOP3TrashUsageLevel(makeUsage(500 * MIB - 1))).toBe('warning');
    expect(computePOP3TrashUsageLevel(makeUsage(500 * MIB))).toBe('exceeded');
    expect(computePOP3TrashUsagePercent(makeUsage(375 * MIB))).toBe(75);
    expect(computePOP3TrashUsagePercent(makeUsage(525 * MIB))).toBe(105);
  });

  it('returns null for IMAP accounts and resolves usage for POP3 accounts', () => {
    const imap = makeAccount({ id: 'mac_imap', protocol: 'imap', provider: 'generic', pop3: undefined });
    expect(resolveAccountPOP3TrashUsage(imap, [makeFolder({ account_id: 'mac_imap' })])).toBeNull();

    const usage = makeUsage(400 * MIB);
    const pop3 = makeAccount({
      pop3: { retention: 'keep', retention_days: 14, delete_on_empty_trash: false, trash_usage: usage },
    });
    expect(resolveAccountPOP3TrashUsage(pop3, [])).toEqual(usage);
  });

  it('selects warning and exceeded POP3 banners with inline Empty Trash / Empty Spam eligibility', () => {
    const usage = makeUsage(510 * MIB);
    usage.trash_bytes = 310 * MIB;
    usage.spam_bytes = 200 * MIB;
    const pop3 = makeAccount({
      pop3: { retention: 'keep', retention_days: 14, delete_on_empty_trash: false, trash_usage: usage },
    });
    const imap = makeAccount({ id: 'mac_imap', protocol: 'imap', provider: 'generic', pop3: undefined });
    const trash = makeFolder({ id: 'mfl_trash', role: 'trash', total_count: 4, pop3_trash_usage: usage });
    const spam = makeFolder({ id: 'mfl_spam', imap_name: 'Spam', display_name: 'Spam', role: 'spam', total_count: 2, pop3_trash_usage: usage });
    const imapInbox = makeFolder({ id: 'mfl_imap_inbox', account_id: 'mac_imap', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox', total_count: 1 });

    const accounts = [pop3, imap];
    const accountsByID = new Map(accounts.map((a) => [a.id, a]));
    const foldersByAccount = new Map<string, MailFolder[]>([
      [pop3.id, [trash, spam]],
      [imap.id, [imapInbox]],
    ]);

    // Unified view surfaces POP3 warning banner with both Empty Trash and Empty Spam actions.
    const unifiedBanners = selectPOP3TrashWarningBanners({
      selection: { kind: 'unified', id: 'all_inboxes' },
      accounts,
      accountsByID,
      foldersByAccount,
    });
    expect(unifiedBanners).toHaveLength(1);
    expect(unifiedBanners[0]?.level).toBe('exceeded');
    expect(unifiedBanners[0]?.percent).toBe(102);
    expect(unifiedBanners[0]?.canEmptyTrash).toBe(true);
    expect(unifiedBanners[0]?.canEmptySpam).toBe(true);

    // Selecting an IMAP folder does not show the POP3 account's banner.
    const imapFolderBanners = selectPOP3TrashWarningBanners({
      selection: { kind: 'folder', id: imapInbox.id },
      selectedFolder: imapInbox,
      accounts,
      accountsByID,
      foldersByAccount,
    });
    expect(imapFolderBanners).toEqual([]);
  });
});
