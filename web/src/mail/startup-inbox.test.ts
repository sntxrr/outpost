import { describe, expect, it } from 'vitest';
import type { MailAccount, MailFolder } from './api';
import { chosenIdentity, defaultFromAccountID } from './compose/from-picker';
import type { MailIdentity } from './identities';
import {
  clearMailSessionViews,
  defaultMailSelection,
  getSessionMailSelection,
  needsPostSyncFolderCheck,
  setSessionMailSelection,
  waitingForDefaultInbox,
} from './unified-nav';

function account(overrides: Partial<MailAccount> & { id: string; name: string; email: string }): MailAccount {
  return {
    color: '#3b82f6',
    provider: 'generic',
    protocol: 'imap',
    auth_kind: 'password',
    imap_host: '127.0.0.1',
    imap_port: 1143,
    imap_security: 'local_bridge',
    imap_username: overrides.email,
    smtp_host: '127.0.0.1',
    smtp_port: 1025,
    smtp_security: 'local_bridge',
    smtp_username: overrides.email,
    smtp_max_message_bytes: 0,
    has_smtp: true,
    saves_sent_mail: false,
    has_pinned_cert: false,
    state: 'ready',
    local_copy_window: '90d',
    search_all_mail: false,
    include_in_all_inboxes: true,
    plain_text_default: false,
    etag: '"1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function folder(overrides: Partial<MailFolder> & { id: string; account_id: string; name: string; role: MailFolder['role'] }): MailFolder {
  const { name, ...rest } = overrides;
  return {
    display_name: name,
    imap_name: name,
    delimiter: '/',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...rest,
  };
}

function identity(overrides: Partial<MailIdentity> & { id: string; account_id: string; email: string }): MailIdentity {
  return {
    is_primary: true,
    display_name: '',
    reply_to: '',
    new_signature_id: '',
    reply_signature_id: '',
    new_signature_html: '',
    new_signature_text: '',
    reply_signature_html: '',
    reply_signature_text: '',
    etag: '"1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('defaultMailSelection', () => {
  const personal = account({ id: 'mac_personal', name: 'Personal', email: 'personal@example.test' });
  const work = account({ id: 'mac_work', name: 'Work', email: 'work@example.test' });
  const folders = [
    folder({ id: 'mfl_personal_inbox', account_id: personal.id, name: 'INBOX', role: 'inbox' }),
    folder({ id: 'mfl_work_inbox', account_id: work.id, name: 'INBOX', role: 'inbox' }),
    folder({ id: 'mfl_work_sent', account_id: work.id, name: 'Sent', role: 'sent' }),
  ];

  it('opens All Inboxes by default with multiple accounts when startup account is empty', () => {
    expect(defaultMailSelection([personal, work], folders, '')).toEqual({ kind: 'unified', id: 'all_inboxes' });
  });

  it('opens the sole account Inbox when startup account is empty and one account exists', () => {
    expect(defaultMailSelection([personal], folders, '')).toEqual({ kind: 'folder', id: 'mfl_personal_inbox' });
  });

  it('opens the configured startup account Inbox when set and available', () => {
    expect(defaultMailSelection([personal, work], folders, work.id)).toEqual({ kind: 'folder', id: 'mfl_work_inbox' });
  });

  it('falls back quietly to All Inboxes when startup account was deleted', () => {
    expect(defaultMailSelection([personal, work], folders, 'mac_deleted')).toEqual({ kind: 'unified', id: 'all_inboxes' });
  });

  it('falls back quietly to All Inboxes when startup account has no Inbox folder', () => {
    const noWorkInbox = folders.filter((f) => f.id !== 'mfl_work_inbox');
    expect(defaultMailSelection([personal, work], noWorkInbox, work.id)).toEqual({ kind: 'unified', id: 'all_inboxes' });
  });
});

describe('waitingForDefaultInbox', () => {
  const pendingPersonal = account({
    id: 'mac_personal',
    name: 'Personal',
    email: 'personal@example.test',
    state: 'pending',
    last_synced_at: undefined,
  });
  const readyPersonal = account({
    id: 'mac_personal',
    name: 'Personal',
    email: 'personal@example.test',
    state: 'ready',
    last_synced_at: '2026-12-01T00:01:00Z',
  });
  const readyWork = account({
    id: 'mac_work',
    name: 'Work',
    email: 'work@example.test',
    state: 'ready',
    last_synced_at: '2026-12-01T00:01:00Z',
  });
  const personalInbox = folder({
    id: 'mfl_personal_inbox',
    account_id: pendingPersonal.id,
    name: 'INBOX',
    role: 'inbox',
  });
  const allInboxes = { kind: 'unified', id: 'all_inboxes' } as const;

  it('waits while a sole pending account has not delivered its Inbox yet', () => {
    expect(
      waitingForDefaultInbox({
        accounts: [pendingPersonal],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: false,
        syncFailed: false,
      }),
    ).toBe(true);
  });

  it('keeps waiting only during the one-time post-sync folder check, not later background folder refetches', () => {
    // 1. Account transitions from pending to ready before folders update: triggers one post-sync check.
    expect(
      needsPostSyncFolderCheck({
        target: readyPersonal,
        folders: [],
        hasPickedSelection: false,
        pendingTargetID: pendingPersonal.id,
        postSyncCheckedID: null,
      }),
    ).toBe(true);
    expect(
      waitingForDefaultInbox({
        accounts: [readyPersonal],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: false,
        syncFailed: false,
        postSyncFoldersPending: true,
      }),
    ).toBe(true);

    // 2. Once the one-time refetch has been triggered for this account, it does not trigger again.
    expect(
      needsPostSyncFolderCheck({
        target: readyPersonal,
        folders: [],
        hasPickedSelection: false,
        pendingTargetID: pendingPersonal.id,
        postSyncCheckedID: pendingPersonal.id,
      }),
    ).toBe(false);
    // 3. Once the one-time refetch settles with no Inbox, Mail falls back to All Inboxes and stays enabled.
    expect(
      waitingForDefaultInbox({
        accounts: [readyPersonal],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: false,
        syncFailed: false,
        postSyncFoldersPending: false,
      }),
    ).toBe(false);
  });

  it('skips the post-sync folder check when the Inbox already arrived or the User picked a view', () => {
    expect(
      needsPostSyncFolderCheck({
        target: readyPersonal,
        folders: [personalInbox],
        hasPickedSelection: false,
        pendingTargetID: pendingPersonal.id,
        postSyncCheckedID: null,
      }),
    ).toBe(false);
    expect(
      needsPostSyncFolderCheck({
        target: readyPersonal,
        folders: [],
        hasPickedSelection: true,
        pendingTargetID: pendingPersonal.id,
        postSyncCheckedID: null,
      }),
    ).toBe(false);
    expect(
      needsPostSyncFolderCheck({
        target: pendingPersonal,
        folders: [],
        hasPickedSelection: false,
        pendingTargetID: pendingPersonal.id,
        postSyncCheckedID: null,
      }),
    ).toBe(false);
  });

  it('stops waiting once the Inbox folder arrives, sync fails, or a ready account still has no Inbox', () => {
    expect(
      waitingForDefaultInbox({
        accounts: [pendingPersonal],
        folders: [personalInbox],
        startupAccountID: '',
        selection: { kind: 'folder', id: personalInbox.id },
        hasPickedSelection: false,
        syncFailed: false,
        postSyncFoldersPending: true,
      }),
    ).toBe(false);
    expect(
      waitingForDefaultInbox({
        accounts: [pendingPersonal],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: false,
        syncFailed: true,
      }),
    ).toBe(false);
    expect(
      waitingForDefaultInbox({
        accounts: [readyPersonal],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: false,
        syncFailed: false,
      }),
    ).toBe(false);
  });

  it('never blocks an explicit User selection or multi-account All Inboxes default', () => {
    expect(
      waitingForDefaultInbox({
        accounts: [pendingPersonal],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: true,
        syncFailed: false,
        postSyncFoldersPending: true,
      }),
    ).toBe(false);
    expect(
      waitingForDefaultInbox({
        accounts: [pendingPersonal, readyWork],
        folders: [],
        startupAccountID: '',
        selection: allInboxes,
        hasPickedSelection: false,
        syncFailed: false,
        postSyncFoldersPending: true,
      }),
    ).toBe(false);
  });
});

describe('session mail selection', () => {
  it('remembers and clears picked views per user', () => {
    clearMailSessionViews('usr_1');
    clearMailSessionViews('usr_2');
    expect(getSessionMailSelection('usr_1')).toBeNull();

    setSessionMailSelection('usr_1', { kind: 'unified', id: 'sent' });
    expect(getSessionMailSelection('usr_1')).toEqual({ kind: 'unified', id: 'sent' });
    expect(getSessionMailSelection('usr_2')).toBeNull();

    clearMailSessionViews('usr_1');
    expect(getSessionMailSelection('usr_1')).toBeNull();
  });
});

describe('defaultFromAccountID', () => {
  const personal = account({ id: 'mac_personal', name: 'Personal', email: 'personal@example.test' });
  const work = account({ id: 'mac_work', name: 'Work', email: 'work@example.test' });
  const receiveOnly = account({
    id: 'mac_ro',
    name: 'Archive',
    email: 'archive@example.test',
    has_smtp: false,
    smtp_host: '',
    smtp_port: 0,
  });
  const paused = account({
    id: 'mac_paused',
    name: 'Paused',
    email: 'paused@example.test',
    state: 'reauthorization_required',
  });
  const ids = [
    identity({ id: 'mid_personal', account_id: personal.id, email: personal.email }),
    identity({ id: 'mid_work', account_id: work.id, email: work.email }),
  ];

  it('picks the configured startup account when it can send', () => {
    expect(defaultFromAccountID([personal, work], work.id, ids)).toBe(work.id);
  });

  it('picks the first sendable account in the chosen order when startup is empty', () => {
    expect(defaultFromAccountID([work, personal], '', ids)).toBe(work.id);
    expect(defaultFromAccountID([receiveOnly, paused, work, personal], '', ids)).toBe(work.id);
  });

  it('falls back to the first sendable account when startup is receive-only, paused, or deleted', () => {
    expect(defaultFromAccountID([receiveOnly, work, personal], receiveOnly.id, ids)).toBe(work.id);
    expect(defaultFromAccountID([paused, work, personal], paused.id, ids)).toBe(work.id);
    expect(defaultFromAccountID([work, personal], 'mac_deleted', ids)).toBe(work.id);
  });

  it('falls back when the startup account has no sendable identity', () => {
    const onlyPersonalIdentity = [identity({ id: 'mid_personal', account_id: personal.id, email: personal.email })];
    expect(defaultFromAccountID([work, personal], work.id, onlyPersonalIdentity)).toBe(personal.id);
  });

  it('resolves the account primary identity via chosenIdentity', () => {
    const alias = identity({ id: 'mid_work_alias', account_id: work.id, email: 'team@example.test', is_primary: false });
    expect(chosenIdentity([alias, ...ids], { accountID: work.id, identityID: '' })?.id).toBe('mid_work');
  });
});
