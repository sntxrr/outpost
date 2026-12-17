import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../api/schema';
import {
  computeUndoToastDurationMs,
  isValidHTTPSURL,
  MailUnsubscribeControl,
  MailUnsubscribedBanner,
  openReferrerFreeTab,
  resetUnsubscribeClientState,
} from './unsubscribe';
import {
  mailMessageDetailPrefixKey,
  messageArrivedAfterUnsubscribe,
  syncUnsubscribeIntoCachedMessages,
  type MailMessageUnsubscribe,
  type MailUnsubscribe,
} from './unsubscribe-api';

type MailMessageDetail = components['schemas']['MailMessageDetail'];

function renderWithQuery(node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function makeMessage(
  overrides: Partial<MailMessageDetail> = {},
  unsubOverrides: Partial<MailMessageUnsubscribe> = {},
): MailMessageDetail {
  return {
    id: 'msg_1',
    account_id: 'mac_1',
    folder_id: 'mfd_inbox',
    thread_id: 'thr_1',
    uid: 1,
    subject: 'Weekly Digest',
    from: { name: 'Weekly Digest', address: 'digest@example.com' },
    from_list: [{ name: 'Weekly Digest', address: 'digest@example.com' }],
    to: [{ name: 'Alice', address: 'alice@example.test' }],
    cc: [],
    bcc: [],
    reply_to: [],
    references: [],
    flags: [],
    attachments: [],
    has_attachments: false,
    has_html: false,
    body_fetched: true,
    is_answered: false,
    is_draft: false,
    is_flagged: false,
    is_pinned: false,
    is_read: true,
    size_bytes: 512,
    snippet: 'News from this week',
    text_body: 'Hello subscribers',
    received_at: '2026-12-10T12:00:00Z',
    sort_at: '2026-12-10T12:00:00Z',
    etag: 'W/"msg_1:1"',
    ...overrides,
    unsubscribe: {
      mode: 'one_click_post',
      list_key: 'list_id:weekly.example.com',
      display_label: 'Weekly Digest',
      target: 'example.com',
      previously_unsubscribed: false,
      ...unsubOverrides,
    },
  };
}

function makeUnsubscribeRecord(overrides: Partial<MailUnsubscribe> = {}): MailUnsubscribe {
  return {
    id: 'mun_1',
    account_id: 'mac_1',
    account_name: 'Personal',
    account_email: 'alice@example.test',
    list_key: 'list_id:weekly.example.com',
    display_label: 'Weekly Digest',
    method: 'one_click_post',
    status: 'completed',
    unsubscribed_at: '2026-12-11T12:00:00Z',
    created_at: '2026-12-11T12:00:00Z',
    updated_at: '2026-12-11T12:00:00Z',
    ...overrides,
  };
}

afterEach(() => {
  resetUnsubscribeClientState();
  vi.unstubAllGlobals();
});

describe('unsubscribe helpers', () => {
  it('computes Undo toast duration from hold_until with a 1s floor, 5s default, and 60s cap', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    expect(computeUndoToastDurationMs(undefined, now)).toBe(5000);
    expect(computeUndoToastDurationMs('not-a-date', now)).toBe(5000);
    expect(computeUndoToastDurationMs('2026-12-15T12:00:00.200Z', now)).toBe(1000);
    expect(computeUndoToastDurationMs('2026-12-15T12:00:04.500Z', now)).toBe(4500);
    expect(computeUndoToastDurationMs('2026-12-15T12:00:10Z', now)).toBe(10_000);
    expect(computeUndoToastDurationMs('2026-12-15T12:05:00Z', now)).toBe(60_000);
  });

  it('validates https:// URLs strictly and opens referrer-free tabs', () => {
    expect(isValidHTTPSURL('https://example.com/unsub?t=1')).toBe(true);
    expect(isValidHTTPSURL('http://example.com/unsub')).toBe(false);
    expect(isValidHTTPSURL('javascript:alert(1)')).toBe(false);
    expect(isValidHTTPSURL('mailto:leave@example.com')).toBe(false);
    expect(isValidHTTPSURL('')).toBe(false);

    const anchor = {
      href: '',
      target: '',
      rel: '',
      referrerPolicy: '',
      style: { display: '' },
      click: vi.fn(),
      remove: vi.fn(),
    };
    const appendChild = vi.fn();
    vi.stubGlobal('document', {
      createElement: vi.fn(() => anchor),
      body: { appendChild },
    });

    expect(openReferrerFreeTab('http://insecure.example/unsub')).toBe(false);
    expect(anchor.click).not.toHaveBeenCalled();

    expect(openReferrerFreeTab('https://example.com/unsub?token=abc')).toBe(true);
    expect(anchor.href).toBe('https://example.com/unsub?token=abc');
    expect(anchor.target).toBe('_blank');
    expect(anchor.rel).toBe('noopener noreferrer');
    expect(anchor.referrerPolicy).toBe('no-referrer');
    expect(appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.remove).toHaveBeenCalledOnce();
  });

  it('compares received_at against unsubscribed_at strictly', () => {
    expect(messageArrivedAfterUnsubscribe('2026-12-12T00:00:00Z', '2026-12-11T00:00:00Z')).toBe(true);
    expect(messageArrivedAfterUnsubscribe('2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')).toBe(false);
    expect(messageArrivedAfterUnsubscribe('2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z')).toBe(false);
    expect(messageArrivedAfterUnsubscribe('', '2026-12-11T00:00:00Z')).toBe(false);
  });

  it('syncs unsubscribe state across all cached messages sharing (account_id, list_key) without touching other accounts or lists', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const userID = 'usr_1';
    const olderSameList = makeMessage({ id: 'msg_old', received_at: '2026-12-10T12:00:00Z' });
    const newerSameList = makeMessage({ id: 'msg_new', received_at: '2026-12-12T12:00:00Z' });
    const otherList = makeMessage({ id: 'msg_other_list' }, { list_key: 'list_id:other.example.com' });
    const otherAccount = makeMessage({ id: 'msg_other_acct', account_id: 'mac_2' });

    for (const msg of [olderSameList, newerSameList, otherList, otherAccount]) {
      queryClient.setQueryData([...mailMessageDetailPrefixKey(userID), msg.id], msg);
    }

    syncUnsubscribeIntoCachedMessages(
      queryClient,
      userID,
      'mac_1',
      'list_id:weekly.example.com',
      makeUnsubscribeRecord({ status: 'completed', unsubscribed_at: '2026-12-11T12:00:00Z' }),
    );

    const updatedOld = queryClient.getQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_old']);
    const updatedNew = queryClient.getQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_new']);
    const untouchedList = queryClient.getQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_other_list']);
    const untouchedAcct = queryClient.getQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_other_acct']);

    expect(updatedOld?.unsubscribe.status).toBe('completed');
    expect(updatedOld?.unsubscribe.previously_unsubscribed).toBe(false);
    expect(updatedNew?.unsubscribe.status).toBe('completed');
    expect(updatedNew?.unsubscribe.previously_unsubscribed).toBe(true);
    expect(untouchedList?.unsubscribe.status).toBeUndefined();
    expect(untouchedAcct?.unsubscribe.status).toBeUndefined();

    // Clearing the record resets both messages and drops any failed one_click_post external_url.
    queryClient.setQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_old'], {
      ...updatedOld!,
      unsubscribe: { ...updatedOld!.unsubscribe, external_url: 'https://example.com/fallback' },
    });
    syncUnsubscribeIntoCachedMessages(queryClient, userID, 'mac_1', 'list_id:weekly.example.com', null);

    const clearedOld = queryClient.getQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_old']);
    const clearedNew = queryClient.getQueryData<MailMessageDetail>([...mailMessageDetailPrefixKey(userID), 'msg_new']);
    expect(clearedOld?.unsubscribe.status).toBe('');
    expect(clearedOld?.unsubscribe.unsubscribe_id).toBeUndefined();
    expect(clearedOld?.unsubscribe.external_url).toBeUndefined();
    expect(clearedOld?.unsubscribe.previously_unsubscribed).toBe(false);
    expect(clearedNew?.unsubscribe.status).toBe('');
    expect(clearedNew?.unsubscribe.previously_unsubscribed).toBe(false);
  });
});

describe('MailUnsubscribeControl and MailUnsubscribedBanner rendering', () => {
  it('hides the header control when mode is none, empty, or unknown and no unsubscribe record exists', () => {
    const noneMsg = makeMessage({}, { mode: 'none', status: '' });
    expect(renderWithQuery(<MailUnsubscribeControl userID="usr_1" message={noneMsg} />)).toBe('');

    const emptyModeMsg = makeMessage({}, { mode: '' as MailMessageUnsubscribe['mode'], status: '' });
    expect(renderWithQuery(<MailUnsubscribeControl userID="usr_1" message={emptyModeMsg} />)).toBe('');
  });

  it('renders quiet Unsubscribe button when eligible or failed, and muted status when pending or completed', () => {
    const eligibleHTML = renderWithQuery(
      <MailUnsubscribeControl userID="usr_1" message={makeMessage({}, { mode: 'one_click_post', status: '' })} />,
    );
    expect(eligibleHTML).toContain('data-testid="mail-unsubscribe-btn"');
    expect(eligibleHTML).toContain('data-unsubscribe-mode="one_click_post"');
    expect(eligibleHTML).toContain('>Unsubscribe</button>');

    const failedHTML = renderWithQuery(
      <MailUnsubscribeControl
        userID="usr_1"
        message={makeMessage({}, { mode: 'one_click_post', status: 'failed', last_error: 'HTTP 500' })}
      />,
    );
    expect(failedHTML).toContain('data-testid="mail-unsubscribe-btn"');
    expect(failedHTML).toContain('Last attempt failed (HTTP 500)');

    const pendingHTML = renderWithQuery(
      <MailUnsubscribeControl
        userID="usr_1"
        message={makeMessage({}, { mode: 'one_click_post', status: 'pending', unsubscribe_id: 'mun_1' })}
      />,
    );
    expect(pendingHTML).toContain('data-testid="mail-unsubscribed-status"');
    expect(pendingHTML).toContain('data-status="pending"');
    expect(pendingHTML).toContain('aria-disabled="true"');
    expect(pendingHTML).toContain('Unsubscribing…');

    const completedHTML = renderWithQuery(
      <MailUnsubscribeControl
        userID="usr_1"
        message={makeMessage({}, {
          mode: 'none',
          status: 'completed',
          unsubscribe_id: 'mun_1',
          unsubscribed_at: '2026-12-11T12:00:00Z',
        })}
      />,
    );
    expect(completedHTML).toContain('data-testid="mail-unsubscribed-status"');
    expect(completedHTML).toContain('data-status="completed"');
    expect(completedHTML).toContain('aria-disabled="true"');
    expect(completedHTML).toContain('aria-label="Unsubscribed on ');
    expect(completedHTML).toContain('>Unsubscribed</button>');
  });

  it('renders post-unsubscribe banner only when completed and previously_unsubscribed is true', () => {
    const olderMsg = makeMessage({}, {
      status: 'completed',
      unsubscribe_id: 'mun_1',
      unsubscribed_at: '2026-12-11T12:00:00Z',
      previously_unsubscribed: false,
    });
    expect(renderWithQuery(<MailUnsubscribedBanner userID="usr_1" message={olderMsg} />)).toBe('');

    const pendingMsg = makeMessage({}, {
      status: 'pending',
      unsubscribe_id: 'mun_1',
      previously_unsubscribed: true,
    });
    expect(renderWithQuery(<MailUnsubscribedBanner userID="usr_1" message={pendingMsg} />)).toBe('');

    const newerMsg = makeMessage({ received_at: '2026-12-12T12:00:00Z' }, {
      status: 'completed',
      unsubscribe_id: 'mun_1',
      unsubscribed_at: '2026-12-11T12:00:00Z',
      previously_unsubscribed: true,
    });
    const bannerHTML = renderWithQuery(<MailUnsubscribedBanner userID="usr_1" message={newerMsg} />);
    expect(bannerHTML).toContain('data-testid="mail-unsubscribed-banner"');
    expect(bannerHTML).toContain('You unsubscribed from this list on');
    expect(bannerHTML).toContain('data-testid="mail-resubscribed-btn"');
    expect(bannerHTML).toContain('I resubscribed');
    expect(bannerHTML).toContain('data-testid="mail-unsubscribed-dismiss-btn"');
  });
});
