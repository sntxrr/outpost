import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MailAccount } from '../mail/api';
import { getSearchArchiveView, MailSearchAll, patchAccountInCache } from './mail-search-all';

function renderWithQuery(node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function makeAccount(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'mac_1',
    name: 'Personal',
    email: 'alex@example.test',
    color: '#3b82f6',
    provider: 'generic',
    protocol: 'imap',
    auth_kind: 'password',
    state: 'ready',
    imap_host: '127.0.0.1',
    imap_port: 1143,
    imap_security: 'local_bridge',
    imap_username: 'alex@example.test',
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
    search_archive: { status: 'idle', indexed_count: 0, total_count: 0 },
    ...overrides,
  };
}

describe('getSearchArchiveView', () => {
  it('hides progress when search_all_mail is off and status is idle', () => {
    const view = getSearchArchiveView(false, { status: 'idle', indexed_count: 0, total_count: 0 });
    expect(view.visible).toBe(false);
    expect(view.announcement).toBe('');
    expect(view.bar).toEqual({ kind: 'none' });
  });

  it('shows indeterminate progress when enabled and running without a total yet', () => {
    const view = getSearchArchiveView(true, { status: 'running', indexed_count: 0, total_count: 0 });
    expect(view.visible).toBe(true);
    expect(view.tone).toBe('active');
    expect(view.label).toBe('Indexing older mail…');
    expect(view.announcement).toBe('Indexing older mail.');
    expect(view.bar).toEqual({ kind: 'indeterminate' });
  });

  it('shows determinate progress, clamps indexed_count, and keeps polite announcements stable across count ticks', () => {
    const tickA = getSearchArchiveView(true, { status: 'running', indexed_count: 42, total_count: 120 });
    const tickB = getSearchArchiveView(true, { status: 'running', indexed_count: 43, total_count: 120 });
    expect(tickA.visible).toBe(true);
    expect(tickA.tone).toBe('active');
    expect(tickA.label).toBe('Indexing older mail (42 of 120 messages)');
    expect(tickA.bar).toEqual({ kind: 'determinate', value: 42, max: 120 });
    expect(tickA.announcement).toBe('Indexing older mail.');
    expect(tickB.announcement).toBe(tickA.announcement);

    const clamped = getSearchArchiveView(true, { status: 'running', indexed_count: 150, total_count: 120 });
    expect(clamped.bar).toEqual({ kind: 'determinate', value: 120, max: 120 });
  });

  it('shows paused daily-budget state with warning tone and determinate bar when total is known', () => {
    const paused = getSearchArchiveView(true, { status: 'paused', indexed_count: 30, total_count: 100 });
    expect(paused.visible).toBe(true);
    expect(paused.tone).toBe('warn');
    expect(paused.label).toContain('Paused for today');
    expect(paused.label).toContain('30 of 100 messages');
    expect(paused.detail).toContain('Daily download limit reached');
    expect(paused.announcement).toBe('Indexing older mail paused for today.');
    expect(paused.bar).toEqual({ kind: 'determinate', value: 30, max: 100 });

    const pausedZero = getSearchArchiveView(true, { status: 'paused', indexed_count: 0, total_count: 0 });
    expect(pausedZero.tone).toBe('warn');
    expect(pausedZero.bar).toEqual({ kind: 'none' });
  });

  it('shows completed state cleanly without an active progress bar', () => {
    const done = getSearchArchiveView(true, { status: 'completed', indexed_count: 12, total_count: 12 });
    expect(done.visible).toBe(true);
    expect(done.tone).toBe('ok');
    expect(done.label).toBe('All older mail indexed (12 messages)');
    expect(done.announcement).toBe('All older mail is searchable.');
    expect(done.bar).toEqual({ kind: 'none' });

    const emptyDone = getSearchArchiveView(true, { status: 'completed', indexed_count: 0, total_count: 0 });
    expect(emptyDone.visible).toBe(true);
    expect(emptyDone.tone).toBe('ok');
    expect(emptyDone.label).toBe('All older mail is searchable');
  });

  it('distinguishes purging after turn-off from purging with pending re-backfill', () => {
    const purgingOff = getSearchArchiveView(false, { status: 'purging', indexed_count: 0, total_count: 0 });
    expect(purgingOff.visible).toBe(true);
    expect(purgingOff.label).toBe('Removing archived search text…');
    expect(purgingOff.announcement).toBe('Removing archived search text.');
    expect(purgingOff.bar).toEqual({ kind: 'indeterminate' });

    const purgingReenable = getSearchArchiveView(true, { status: 'purging', indexed_count: 0, total_count: 0 });
    expect(purgingReenable.visible).toBe(true);
    expect(purgingReenable.label).toBe('Finishing cleanup before indexing starts…');
    expect(purgingReenable.announcement).toBe('Finishing cleanup before indexing starts.');
    expect(purgingReenable.bar).toEqual({ kind: 'indeterminate' });
  });
});

describe('patchAccountInCache', () => {
  it('replaces the matching account ETag and search_archive without altering sibling accounts', () => {
    const first = makeAccount({ id: 'mac_1', etag: 'W/"mac_1:1"' });
    const second = makeAccount({ id: 'mac_2', name: 'Work', etag: 'W/"mac_2:3"' });
    const updated = makeAccount({
      id: 'mac_1',
      etag: 'W/"mac_1:2"',
      search_all_mail: true,
      search_archive: { status: 'running', indexed_count: 5, total_count: 20 },
    });

    const next = patchAccountInCache([first, second], updated);
    expect(next).toEqual([updated, second]);
    expect(patchAccountInCache(undefined, updated)).toBeUndefined();
  });
});

describe('MailSearchAll markup', () => {
  it('renders nothing for POP3 accounts', () => {
    const pop3 = makeAccount({ protocol: 'pop3', provider: 'pop3', search_archive: undefined });
    expect(renderWithQuery(<MailSearchAll userID="usr_1" account={pop3} />)).toBe('');
  });

  it('renders the switch, plain-English copy, state-only live region, and native turn-off confirmation dialog for IMAP accounts', () => {
    const html = renderWithQuery(<MailSearchAll userID="usr_1" account={makeAccount()} />);

    expect(html).toContain('Make all mail searchable');
    expect(html).toContain('role="switch"');
    expect(html).toContain('indexes plain text for older messages so full-text and semantic search find them without storing full messages on disk');
    expect(html).toContain('class="sr-only" role="status" aria-live="polite" data-testid="mail-search-all-live-mac_1"');
    expect(html).not.toContain('data-testid="mail-search-all-progress-mac_1"');

    // Native modal <dialog> without redundant role="dialog" or aria-modal.
    expect(html).toContain('<dialog class="mail-search-all-dialog"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
    expect(html).toContain('Turn off Make all mail searchable?');
    expect(html).toContain('remove archived plain text and semantic search entries for older messages');
    expect(html).toContain('Message headers, folders, and recent local copies stay intact');
    expect(html).toContain('class="primary-button" data-tone="danger">Turn off</button>');
    expect(html).toContain('>Cancel</button>');
  });

  it('renders a determinate native <progress> bar outside the live region while running with counts', () => {
    const account = makeAccount({
      search_all_mail: true,
      search_archive: { status: 'running', indexed_count: 14, total_count: 50 },
    });
    const html = renderWithQuery(<MailSearchAll userID="usr_1" account={account} />);

    expect(html).toContain('data-testid="mail-search-all-live-mac_1">Indexing older mail.</p>');
    expect(html).toContain('<div class="mail-search-all-progress" data-testid="mail-search-all-progress-mac_1" data-status="running" data-tone="active">');
    expect(html).toContain('Indexing older mail (14 of 50 messages)');
    expect(html).toContain('<progress class="mail-search-all-bar" value="14" max="50"');
  });

  it('renders an indeterminate native <progress> bar (no value attribute) while purging', () => {
    const account = makeAccount({
      search_all_mail: false,
      search_archive: { status: 'purging', indexed_count: 0, total_count: 0 },
    });
    const html = renderWithQuery(<MailSearchAll userID="usr_1" account={account} />);

    expect(html).toContain('data-testid="mail-search-all-live-mac_1">Removing archived search text.</p>');
    expect(html).toContain('data-status="purging"');
    expect(html).toContain('Removing archived search text…');
    expect(html).toMatch(/<progress class="mail-search-all-bar" aria-labelledby="[^"]+"><\/progress>/);
  });
});
