import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../api/client';
import { APIError } from '../../api/result';
import * as composeStore from '../compose/store';
import { validateMailSearch } from '../search-query';
import {
  approveOutbox,
  describeOutboxError,
  discardOutboxEntry,
  formatOutboxAddress,
  formatOutboxAddressList,
  formatOutboxBodyPreview,
  formatOutboxBytes,
  formatOutboxSource,
  getFirstTimeRecipients,
  outboxKey,
  undoAndReopen,
  type OutboxEntry,
} from './outbox';
import { OutboxNavItem, summarizeOutboxBadge } from './outbox-nav';
import { OutboxView } from './outbox-view';

function makeOutboxEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    id: 'obx_01',
    account_id: 'acc_1',
    draft_id: '',
    message_id: 'msg-01@example.test',
    subject: 'Q3 Roadmap Follow-up',
    recipients: ['alice@example.test'],
    status: 'pending_approval',
    attempts: 0,
    sent_copy: 'pending',
    calendar_event_state: 'none',
    deliver_at: '2026-12-14T00:00:00Z',
    created_at: '2026-12-13T23:55:00Z',
    updated_at: '2026-12-13T23:55:00Z',
    etag: '"obx_01-1"',
    ...overrides,
  };
}

function renderWithOutbox(userID: string, entries: OutboxEntry[], node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(outboxKey(userID), entries);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Mail Outbox pending_approval helpers and rendering', () => {
  it('renders pending_approval rows with badge, source attribution, full headers, body, attachments, and first-time warning', () => {
    const entry = makeOutboxEntry({
      id: 'obx_approval_1',
      status: 'pending_approval',
      subject: 'Contract review',
      mcp_source_kind: 'connection',
      mcp_source_label: 'Claude Desktop',
      mcp_source_revoked: false,
      from: { name: 'Maya Lin', address: 'maya@example.test' },
      reply_to: [{ name: 'Maya Work', address: 'reply@example.test' }],
      to: [{ name: 'Alice Chen', address: 'alice@example.test' }],
      cc: [{ name: 'Bob', address: 'bob@example.test' }],
      bcc: [{ address: 'audit@example.test' }],
      recipients: ['alice@example.test', 'bob@example.test', 'audit@example.test'],
      body_text: 'Hi Alice,\n\nAttached is the updated contract for review.',
      attachments: [
        { filename: 'contract.pdf', content_type: 'application/pdf', size_bytes: 24576, inline: false },
        { filename: 'chart.png', content_type: 'image/png', size_bytes: 512, inline: true },
      ],
      first_time_recipients: ['audit@example.test'],
      has_first_time_recipients: true,
    });

    const html = renderWithOutbox('usr_1', [entry], <OutboxView userID="usr_1" />);
    expect(html).toContain('data-status="pending_approval"');
    expect(html).toContain('data-testid="mail-outbox-approval-badge"');
    expect(html).toContain('Waiting for approval');
    expect(html).toContain('Queued by Claude Desktop');
    expect(html).not.toContain('(revoked)');
    expect(html).toContain('Contract review');
    expect(html).toContain('Maya Lin &lt;maya@example.test&gt;');
    expect(html).toContain('Maya Work &lt;reply@example.test&gt;');
    expect(html).toContain('Alice Chen &lt;alice@example.test&gt;');
    expect(html).toContain('Bob &lt;bob@example.test&gt;');
    expect(html).toContain('audit@example.test');
    expect(html).toContain('Attached is the updated contract for review.');
    expect(html).toContain('2 attachments');
    expect(html).toContain('contract.pdf');
    expect(html).toContain('24 KB');
    expect(html).toContain('application/pdf');
    expect(html).toContain('chart.png');
    expect(html).toContain('512 B');
    expect(html).toContain('inline');
    expect(html).toContain('data-testid="mail-outbox-first-time-warning"');
    expect(html).toContain('First-time recipient');
    expect(html).toContain('Approve &amp; Send');
    expect(html).toContain('Edit as draft');
    expect(html).toContain('Discard');
  });

  it('shows (revoked) when the staging MCP credential has been revoked and omits warning when all recipients are known', () => {
    const entry = makeOutboxEntry({
      id: 'obx_revoked',
      mcp_source_kind: 'token',
      mcp_source_label: 'Nightly Agent',
      mcp_source_revoked: true,
      has_first_time_recipients: false,
      first_time_recipients: [],
      body_text: 'Checking in.',
    });

    const html = renderWithOutbox('usr_1', [entry], <OutboxView userID="usr_1" />);
    expect(html).toContain('Queued by Nightly Agent');
    expect(html).toContain('data-revoked=""');
    expect(html).toContain('(revoked)');
    expect(html).not.toContain('data-testid="mail-outbox-first-time-warning"');
  });

  it('pluralizes first-time-recipient warnings and deduplicates repeated addresses', () => {
    const summary = getFirstTimeRecipients({
      has_first_time_recipients: true,
      first_time_recipients: ['new1@example.test', 'NEW1@example.test', 'new2@example.test', '  '],
    });
    expect(summary).toEqual({
      hasWarning: true,
      addresses: ['new1@example.test', 'new2@example.test'],
    });

    const entry = makeOutboxEntry({
      has_first_time_recipients: true,
      first_time_recipients: ['new1@example.test', 'new2@example.test'],
    });
    const html = renderWithOutbox('usr_1', [entry], <OutboxView userID="usr_1" />);
    expect(html).toContain('First-time recipients (2)');
    expect(html).toContain('new1@example.test, new2@example.test');
  });

  it('uses snippet or explicit fallback note instead of squashing raw body_html', () => {
    expect(formatOutboxBodyPreview({
      body_text: '',
      body_html: '<p>Click <a href="https://evil.test">here</a></p>',
      snippet: 'Click here (https://evil.test)',
    })).toEqual({
      text: 'Click here (https://evil.test)',
      htmlOnlyFallback: true,
    });

    const htmlOnly = makeOutboxEntry({
      body_text: '',
      body_html: '<p>Hello</p><p>World</p>',
      snippet: '',
    });
    const html = renderWithOutbox('usr_1', [htmlOnly], <OutboxView userID="usr_1" />);
    expect(html).toContain('Plain-text preview unavailable. Choose Edit as draft to inspect the full message before sending.');
    expect(html).not.toContain('HelloWorld');
  });

  it('formats addresses, source fallbacks, and byte sizes cleanly', () => {
    expect(formatOutboxAddress({ name: 'Ada', address: 'ada@example.test' })).toBe('Ada <ada@example.test>');
    expect(formatOutboxAddress({ address: 'plain@example.test' })).toBe('plain@example.test');
    expect(formatOutboxAddressList([{ name: 'A', address: 'a@x.test' }, { address: 'b@x.test' }])).toBe(
      'A <a@x.test>, b@x.test',
    );
    expect(formatOutboxSource({ mcp_source_kind: 'token', mcp_source_label: '', mcp_source_revoked: true })).toEqual({
      text: 'Queued by MCP Access Token',
      revoked: true,
    });
    expect(formatOutboxSource({ mcp_source_kind: '', mcp_source_label: '', mcp_source_revoked: false })).toBeNull();
    expect(formatOutboxBytes(0)).toBe('0 B');
    expect(formatOutboxBytes(512)).toBe('512 B');
    expect(formatOutboxBytes(1536)).toBe('1.5 KB');
    expect(formatOutboxBytes(24576)).toBe('24 KB');
    expect(formatOutboxBytes(2 * 1024 * 1024)).toBe('2.0 MB');
  });

  it('sends both If-Match header and etag body when calling approveOutbox', async () => {
    const approved = makeOutboxEntry({ id: 'obx_99', status: 'queued', etag: '"obx_99-2"' });
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: approved,
      response: new Response(JSON.stringify(approved), { status: 200 }),
    } as Awaited<ReturnType<typeof apiClient.POST>>);

    const result = await approveOutbox('obx_99', '"obx_99-1"');
    expect(result).toEqual(approved);
    expect(postSpy).toHaveBeenCalledWith('/api/v1/mail/outbox/{id}/approve', {
      params: { path: { id: 'obx_99' }, header: { 'If-Match': '"obx_99-1"' } },
      body: { etag: '"obx_99-1"' },
    });
  });

  it('wires Edit as draft (undoAndReopen) and Discard (discardOutboxEntry) including 404 idempotency and error propagation', async () => {
    const draft = { id: 'drf_42', account_id: 'acc_1', subject: 'Edited' } as Parameters<typeof composeStore.reopenDraft>[0];
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: draft,
      response: new Response(JSON.stringify(draft), { status: 200 }),
    } as Awaited<ReturnType<typeof apiClient.POST>>);
    const reopenSpy = vi.spyOn(composeStore, 'reopenDraft').mockResolvedValue(true);

    await undoAndReopen('obx_edit_1');
    expect(postSpy).toHaveBeenCalledWith('/api/v1/mail/outbox/{id}/undo', {
      params: { path: { id: 'obx_edit_1' } },
    });
    expect(reopenSpy).toHaveBeenCalledWith(draft, undefined);

    const deleteSpy = vi.spyOn(apiClient, 'DELETE')
      .mockResolvedValueOnce({
        response: new Response(null, { status: 404 }),
      } as Awaited<ReturnType<typeof apiClient.DELETE>>)
      .mockResolvedValueOnce({
        response: new Response(null, { status: 409 }),
        error: { code: 'outbox_busy', detail: 'Message is currently sending.' },
      } as Awaited<ReturnType<typeof apiClient.DELETE>>);

    await expect(discardOutboxEntry('obx_gone')).resolves.toBeUndefined();
    await expect(discardOutboxEntry('obx_busy')).rejects.toMatchObject({
      status: 409,
      code: 'outbox_busy',
    });
    expect(deleteSpy).toHaveBeenCalledTimes(2);
  });

  it('classifies stale-version (412/428) and state-change errors for refresh + clear feedback', () => {
    expect(describeOutboxError(new APIError(412, 'version_conflict', 'stale'))).toEqual({
      message: 'This message changed before you approved it. The preview has been refreshed—review it and try again.',
      stale: true,
    });
    expect(describeOutboxError(new APIError(428, 'if_match_required', 'missing'))).toMatchObject({ stale: true });
    expect(describeOutboxError(new APIError(409, 'outbox_not_pending_approval', 'already approved'))).toMatchObject({
      stale: true,
    });
    expect(describeOutboxError(new APIError(404, 'not_found', 'gone'))).toMatchObject({ stale: true });
    expect(describeOutboxError(new APIError(422, 'identity_removed', 'Sending identity was removed.'))).toEqual({
      message: 'Sending identity was removed.',
      stale: false,
    });
  });

  it('highlights pending approvals in OutboxNavItem and prioritizes failed entries when mixed', () => {
    expect(summarizeOutboxBadge([])).toEqual({
      visible: false,
      failed: 0,
      pendingApproval: 0,
      count: 0,
      ariaLabel: '',
    });

    const approvalOnly = summarizeOutboxBadge([
      { status: 'pending_approval' },
      { status: 'pending_approval' },
      { status: 'queued' },
    ]);
    expect(approvalOnly).toEqual({
      visible: true,
      failed: 0,
      pendingApproval: 2,
      count: 2,
      ariaLabel: '2 waiting for approval',
    });

    const mixedWithFailed = summarizeOutboxBadge([
      { status: 'failed' },
      { status: 'pending_approval' },
      { status: 'pending_approval' },
    ]);
    expect(mixedWithFailed).toEqual({
      visible: true,
      failed: 1,
      pendingApproval: 2,
      count: 1,
      ariaLabel: '1 failed, 2 waiting for approval',
    });

    const approvalNavHTML = renderWithOutbox(
      'usr_1',
      [makeOutboxEntry({ status: 'pending_approval' })],
      <OutboxNavItem userID="usr_1" active={false} onSelect={() => undefined} />,
    );
    expect(approvalNavHTML).toContain('data-testid="mail-outbox-nav"');
    expect(approvalNavHTML).toContain('data-pending-approval=""');
    expect(approvalNavHTML).not.toContain('data-failed');
    expect(approvalNavHTML).toContain('aria-label="1 waiting for approval"');
  });

  it('validates /mail?view=outbox deep-link parameter alongside phone screens', () => {
    expect(validateMailSearch({ view: 'outbox' })).toEqual({ q: undefined, message: undefined, view: 'outbox' });
    expect(validateMailSearch({ view: 'mailboxes' })).toEqual({ q: undefined, message: undefined, view: 'mailboxes' });
    expect(validateMailSearch({ view: 'message' })).toEqual({ q: undefined, message: undefined, view: 'message' });
    expect(validateMailSearch({ view: 'unknown' })).toEqual({ q: undefined, message: undefined, view: undefined });
  });
});
