import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import type { components } from '../api/schema';
import { TooltipProvider } from '../components/ui/icon-button';
import { mailAccountsKey, type MailAccount } from '../mail/accounts-query';
import {
  mailViewConversationsPrefixKey,
  mailViewMessagesPrefixKey,
  mailViewsKey,
} from '../mail/views-api';
import {
  mailVIPsKey,
  mailVIPsPath,
  type MailVIPListResponse,
  type MailVIPResource,
} from '../mail/vips-api';
import { ContactCard } from './contact-card';
import {
  ContactMailVIPToggle,
  findContactMailVIP,
  patchMailVIPsCacheOnAdd,
  patchMailVIPsCacheOnRemove,
  toggleContactMailVIP,
} from './contact-mail-vip';
import { ContactsTrashDetailPane } from './contacts-trash-view';

type Card = components['schemas']['ContactOutputBody'];

const userID = 'usr_test';

function makeAccount(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'mac_1',
    name: 'Personal',
    email: 'me@example.test',
    color: '#3b82f6',
    provider: 'generic',
    protocol: 'imap',
    auth_kind: 'password',
    state: 'ready',
    imap_host: '127.0.0.1',
    imap_port: 1143,
    imap_security: 'local_bridge',
    imap_username: 'me@example.test',
    has_pinned_cert: false,
    has_smtp: false,
    saves_sent_mail: false,
    local_copy_window: '90d',
    search_all_mail: false,
    include_in_all_inboxes: true,
    plain_text_default: false,
    smtp_max_message_bytes: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    etag: 'W/"mac_1:1"',
    ...overrides,
  };
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    id: 'cnt_ada',
    address_book_id: 'abk_local',
    etag: 'W/"cnt_ada:1"',
    display_name: 'Ada Lovelace',
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engine',
    details: [],
    ...overrides,
  };
}

function makeVIP(overrides: Partial<MailVIPResource> = {}): MailVIPResource {
  return {
    id: 'mvp_ada',
    kind: 'contact',
    contact_id: 'cnt_ada',
    display_name: 'Ada Lovelace',
    emails: ['ada@example.test'],
    created_at: '2026-12-01T12:00:00Z',
    ...overrides,
  };
}

function createTestClient({
  accounts,
  vips,
}: {
  accounts?: MailAccount[];
  vips?: MailVIPListResponse;
} = {}): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  if (accounts !== undefined) {
    client.setQueryData(mailAccountsKey(userID), accounts);
  }
  if (vips !== undefined) {
    client.setQueryData(mailVIPsKey(userID), vips);
  }
  return client;
}

function renderWithClient(client: QueryClient, node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TooltipProvider>{node}</TooltipProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('findContactMailVIP', () => {
  it('matches only kind === "contact" entries with the exact contact_id', () => {
    const emailVIP = makeVIP({
      id: 'mvp_email',
      kind: 'email',
      contact_id: undefined,
      email_address: 'ada@example.test',
      emails: ['ada@example.test'],
    });
    const otherContactVIP = makeVIP({
      id: 'mvp_other',
      kind: 'contact',
      contact_id: 'cnt_grace',
      emails: ['grace@example.test'],
    });
    const adaVIP = makeVIP();

    expect(findContactMailVIP([emailVIP, otherContactVIP], 'cnt_ada')).toBeUndefined();
    expect(findContactMailVIP([emailVIP, otherContactVIP, adaVIP], 'cnt_ada')).toEqual(adaVIP);
    expect(findContactMailVIP(undefined, 'cnt_ada')).toBeUndefined();
    expect(findContactMailVIP([adaVIP], '')).toBeUndefined();
  });
});

describe('ContactMailVIPToggle & ContactCard visibility', () => {
  it('is hidden when no Mail Account is connected or while accounts/VIPs are still loading', () => {
    const noAccountsClient = createTestClient({
      accounts: [],
      vips: { items: [], resolved_emails: [] },
    });
    const noAccountsHTML = renderWithClient(
      noAccountsClient,
      <ContactCard
        userID={userID}
        card={makeCard()}
        readOnly={false}
        busy={false}
        edit={() => undefined}
        remove={() => undefined}
      />,
    );
    expect(noAccountsHTML).not.toContain('data-testid="contact-mail-vip-toggle"');

    const loadingAccountsClient = createTestClient();
    const loadingAccountsHTML = renderWithClient(
      loadingAccountsClient,
      <ContactMailVIPToggle userID={userID} contactID="cnt_ada" contactName="Ada Lovelace" />,
    );
    expect(loadingAccountsHTML).toBe('');

    const loadingVIPsClient = createTestClient({ accounts: [makeAccount()] });
    const loadingVIPsHTML = renderWithClient(
      loadingVIPsClient,
      <ContactMailVIPToggle userID={userID} contactID="cnt_ada" contactName="Ada Lovelace" />,
    );
    expect(loadingVIPsHTML).toBe('');
  });

  it('is hidden when the contact is in Trash (ContactCard trashed prop, toggle trashed prop, and ContactsTrashDetailPane)', () => {
    const client = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [makeVIP()], resolved_emails: ['ada@example.test'] },
    });

    const trashedCardHTML = renderWithClient(
      client,
      <ContactCard
        userID={userID}
        card={makeCard()}
        readOnly={false}
        busy={false}
        trashed
        edit={() => undefined}
        remove={() => undefined}
      />,
    );
    expect(trashedCardHTML).not.toContain('data-testid="contact-mail-vip-toggle"');

    const trashedToggleHTML = renderWithClient(
      client,
      <ContactMailVIPToggle userID={userID} contactID="cnt_ada" contactName="Ada Lovelace" trashed />,
    );
    expect(trashedToggleHTML).toBe('');

    const trashPaneHTML = renderWithClient(
      client,
      <ContactsTrashDetailPane
        detail={{
          id: 'cnt_ada',
          address_book_id: 'abk_local',
          address_book_name: 'Personal',
          display_name: 'Ada Lovelace',
          deleted_at: '2026-12-15T12:00:00Z',
          emails: [{ value: 'ada@example.test' }],
        }}
        loading={false}
        error={null}
        phone={false}
        pendingRestore={false}
        pendingPermanentDelete={false}
        onBack={() => undefined}
        onRestore={() => undefined}
        onPermanentDelete={async () => undefined}
      />,
    );
    expect(trashPaneHTML).not.toContain('data-testid="contact-mail-vip-toggle"');
    expect(trashPaneHTML).not.toContain('Mail VIP');
  });

  it('renders clearly labeled Mail VIP toggle with Crown icon on both local and read-only synced Address Books', () => {
    const notVIPClient = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [], resolved_emails: [] },
    });
    const localHTML = renderWithClient(
      notVIPClient,
      <ContactCard
        userID={userID}
        card={makeCard()}
        readOnly={false}
        busy={false}
        edit={() => undefined}
        remove={() => undefined}
      />,
    );
    expect(localHTML).toContain('data-testid="contact-mail-vip-toggle"');
    expect(localHTML).toContain('aria-pressed="false"');
    expect(localHTML).toContain('<span>Mail VIP</span>');
    expect(localHTML).toContain('<svg');
    expect(localHTML).not.toMatch(/data-testid="contact-mail-vip-toggle"[^>]*disabled/);

    const readOnlyVIPClient = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [makeVIP()], resolved_emails: ['ada@example.test'] },
    });
    const readOnlyHTML = renderWithClient(
      readOnlyVIPClient,
      <ContactCard
        userID={userID}
        card={makeCard({ address_book_id: 'abk_synced_ro' })}
        readOnly
        busy={false}
        edit={() => undefined}
        remove={() => undefined}
      />,
    );
    expect(readOnlyHTML).toContain('data-testid="contact-mail-vip-toggle"');
    expect(readOnlyHTML).toContain('aria-pressed="true"');
    expect(readOnlyHTML).toContain('<span>Mail VIP</span>');
    // Read-only Address Books must NOT disable the Mail VIP toggle.
    expect(readOnlyHTML).not.toMatch(/<button[^>]*data-testid="contact-mail-vip-toggle"[^>]*disabled/);
    // Edit button IS omitted on read-only Address Books.
    expect(readOnlyHTML).not.toContain('aria-label="Edit"');
  });

  it('disables the toggle while the card is busy', () => {
    const client = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [], resolved_emails: [] },
    });
    const html = renderWithClient(
      client,
      <ContactCard
        userID={userID}
        card={makeCard()}
        readOnly={false}
        busy
        edit={() => undefined}
        remove={() => undefined}
      />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="contact-mail-vip-toggle"|<button[^>]*data-testid="contact-mail-vip-toggle"[^>]*disabled=""/);
  });
});

describe('toggleContactMailVIP mutations and query sync', () => {
  it('toggles ON via POST /api/v1/mail/vips with { contact_id }, patches cache, and invalidates Mail VIP + VIP View queries', async () => {
    const created = makeVIP();
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: created,
      error: undefined,
      response: new Response(null, { status: 201 }),
    } as never);

    const client = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [], resolved_emails: [] },
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    const result = await toggleContactMailVIP({
      queryClient: client,
      userID,
      contactID: 'cnt_ada',
    });

    expect(result).toEqual({ added: true, vip: created });
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith(mailVIPsPath, {
      body: { contact_id: 'cnt_ada' },
    });

    // Cache updates immediately for live sync across Contacts & Mail.
    expect(client.getQueryData<MailVIPListResponse>(mailVIPsKey(userID))).toEqual({
      items: [created],
      resolved_emails: ['ada@example.test'],
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidatedKeys).toContainEqual(mailVIPsKey(userID));
    expect(invalidatedKeys).toContainEqual(mailViewsKey(userID, false));
    expect(invalidatedKeys).toContainEqual(mailViewsKey(userID, true));
    expect(invalidatedKeys).toContainEqual(mailViewMessagesPrefixKey(userID, 'vip'));
    expect(invalidatedKeys).toContainEqual(mailViewConversationsPrefixKey(userID, 'vip'));
  });

  it('toggles OFF via DELETE /api/v1/mail/vips/{id}, updates cache preserving remaining VIP emails, and invalidates Mail VIP + VIP View queries', async () => {
    const deleteSpy = vi.spyOn(apiClient, 'DELETE').mockResolvedValue({
      data: undefined,
      error: undefined,
      response: new Response(null, { status: 204 }),
    } as never);

    const adaVIP = makeVIP({ id: 'mvp_ada', contact_id: 'cnt_ada', emails: ['ada@example.test', 'shared@example.test'] });
    const otherVIP = makeVIP({ id: 'mvp_other', kind: 'email', contact_id: undefined, email_address: 'shared@example.test', emails: ['shared@example.test'] });
    const client = createTestClient({
      accounts: [makeAccount()],
      vips: {
        items: [adaVIP, otherVIP],
        resolved_emails: ['ada@example.test', 'shared@example.test'],
      },
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    const result = await toggleContactMailVIP({
      queryClient: client,
      userID,
      contactID: 'cnt_ada',
      existingVIPID: 'mvp_ada',
    });

    expect(result).toEqual({ added: false, removedID: 'mvp_ada' });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith('/api/v1/mail/vips/{id}', {
      params: { path: { id: 'mvp_ada' } },
    });

    expect(client.getQueryData<MailVIPListResponse>(mailVIPsKey(userID))).toEqual({
      items: [otherVIP],
      resolved_emails: ['shared@example.test'],
    });

    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidatedKeys).toContainEqual(mailVIPsKey(userID));
    expect(invalidatedKeys).toContainEqual(mailViewsKey(userID, false));
    expect(invalidatedKeys).toContainEqual(mailViewsKey(userID, true));
    expect(invalidatedKeys).toContainEqual(mailViewMessagesPrefixKey(userID, 'vip'));
    expect(invalidatedKeys).toContainEqual(mailViewConversationsPrefixKey(userID, 'vip'));
  });

  it('reconciles gracefully on 409 Conflict (already VIP) and 404 Not Found (already removed)', async () => {
    vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: undefined,
      error: { detail: 'That sender is already a VIP.' },
      response: new Response(null, { status: 409 }),
    } as never);

    const client = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [], resolved_emails: [] },
    });
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await expect(
      toggleContactMailVIP({ queryClient: client, userID, contactID: 'cnt_ada' }),
    ).resolves.toEqual({ added: true });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mailVIPsKey(userID) });

    vi.spyOn(apiClient, 'DELETE').mockResolvedValue({
      data: undefined,
      error: { detail: 'VIP not found.' },
      response: new Response(null, { status: 404 }),
    } as never);
    client.setQueryData<MailVIPListResponse>(mailVIPsKey(userID), {
      items: [makeVIP()],
      resolved_emails: ['ada@example.test'],
    });

    await expect(
      toggleContactMailVIP({ queryClient: client, userID, contactID: 'cnt_ada', existingVIPID: 'mvp_ada' }),
    ).resolves.toEqual({ added: false, removedID: 'mvp_ada' });
    expect(client.getQueryData<MailVIPListResponse>(mailVIPsKey(userID))).toEqual({
      items: [],
      resolved_emails: [],
    });
  });

  it('surfaces backend error detail on unexpected POST or DELETE failure without mutating cache', async () => {
    vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: undefined,
      error: { detail: 'Contact not found.' },
      response: new Response(null, { status: 404 }),
    } as never);

    const client = createTestClient({
      accounts: [makeAccount()],
      vips: { items: [], resolved_emails: [] },
    });

    await expect(
      toggleContactMailVIP({ queryClient: client, userID, contactID: 'cnt_missing' }),
    ).rejects.toThrow('Contact not found.');
    expect(client.getQueryData<MailVIPListResponse>(mailVIPsKey(userID))).toEqual({
      items: [],
      resolved_emails: [],
    });

    vi.spyOn(apiClient, 'DELETE').mockResolvedValue({
      data: undefined,
      error: { detail: 'Internal error.' },
      response: new Response(null, { status: 500 }),
    } as never);
    const existing = makeVIP();
    client.setQueryData<MailVIPListResponse>(mailVIPsKey(userID), {
      items: [existing],
      resolved_emails: ['ada@example.test'],
    });

    await expect(
      toggleContactMailVIP({ queryClient: client, userID, contactID: 'cnt_ada', existingVIPID: 'mvp_ada' }),
    ).rejects.toThrow('Internal error.');
    expect(client.getQueryData<MailVIPListResponse>(mailVIPsKey(userID))?.items).toEqual([existing]);
  });

  it('deduplicates cache patches safely', () => {
    const vip = makeVIP();
    const initial: MailVIPListResponse = { items: [vip], resolved_emails: ['ada@example.test'] };
    expect(patchMailVIPsCacheOnAdd(initial, vip)).toBe(initial);
    expect(patchMailVIPsCacheOnAdd(undefined, vip)).toBeUndefined();
    expect(patchMailVIPsCacheOnRemove(undefined, vip.id)).toBeUndefined();
  });
});
