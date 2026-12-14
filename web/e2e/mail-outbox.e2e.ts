import { admin, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

const mockAccount = {
  id: 'acc_outbox_e2e',
  name: 'Work',
  email: 'maya@example.test',
  color: '#2563eb',
  provider: 'custom',
  auth_kind: 'password',
  imap_host: '127.0.0.1',
  imap_port: 993,
  imap_security: 'tls',
  imap_username: 'maya@example.test',
  has_smtp: true,
  state: 'ready',
  include_in_all_inboxes: true,
  created_at: '2026-12-13T00:00:00Z',
  updated_at: '2026-12-13T00:00:00Z',
};

function makePendingEntry(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    account_id: mockAccount.id,
    draft_id: '',
    message_id: `${id}@example.test`,
    subject: 'Q4 Partner Proposal',
    from: { name: 'Maya Lin', address: 'maya@example.test' },
    to: [{ name: 'Jordan Lee', address: 'jordan@partner.test' }],
    cc: [{ name: 'Alex', address: 'alex@example.test' }],
    bcc: [{ address: 'archive@example.test' }],
    recipients: ['jordan@partner.test', 'alex@example.test', 'archive@example.test'],
    body_text: 'Hi Jordan,\n\nSharing the Q4 proposal for your review.',
    attachments: [
      { filename: 'q4-proposal.pdf', content_type: 'application/pdf', size_bytes: 32768, inline: false },
    ],
    first_time_recipients: ['jordan@partner.test'],
    has_first_time_recipients: true,
    mcp_source_kind: 'connection',
    mcp_source_label: 'Claude Desktop',
    mcp_source_revoked: true,
    status: 'pending_approval',
    attempts: 0,
    sent_copy: 'pending',
    calendar_event_state: 'none',
    deliver_at: '2026-12-14T00:00:00Z',
    created_at: '2026-12-13T23:50:00Z',
    updated_at: '2026-12-13T23:50:00Z',
    etag: `"${id}-1"`,
    ...overrides,
  };
}

test('Outbox pending_approval renders full preview, handles stale 412 approve, Edit as draft, and Discard', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  let outboxEntries = [
    makePendingEntry('obx_approve'),
    makePendingEntry('obx_edit', {
      subject: 'Draft edit candidate',
      mcp_source_revoked: false,
      has_first_time_recipients: false,
      first_time_recipients: [],
    }),
    makePendingEntry('obx_discard', {
      subject: 'Discard candidate',
      mcp_source_revoked: false,
      has_first_time_recipients: false,
      first_time_recipients: [],
    }),
  ];

  const approveRequests: Array<{ ifMatch: string | null; bodyEtag: string | undefined }> = [];
  const undoIDs: string[] = [];
  const discardIDs: string[] = [];
  let failFirstApproveWithStale = true;

  await page.route(origin + '/api/v1/mail/accounts*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ status: 200, json: { items: [mockAccount], next_cursor: null } });
  });
  await page.route(origin + '/api/v1/mail/folders*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ status: 200, json: { items: [] } });
  });
  await page.route(origin + '/api/v1/mail/outbox', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ status: 200, json: { items: outboxEntries } });
  });
  await page.route(origin + '/api/v1/mail/outbox/obx_approve/approve', async (route) => {
    const req = route.request();
    const body = req.postDataJSON() as { etag?: string } | null;
    approveRequests.push({ ifMatch: req.headers()['if-match'] ?? null, bodyEtag: body?.etag });

    if (failFirstApproveWithStale) {
      failFirstApproveWithStale = false;
      outboxEntries = outboxEntries.map((item) =>
        item.id === 'obx_approve'
          ? {
              ...item,
              body_text: 'Hi Jordan,\n\nUpdated Q4 proposal figures attached.',
              etag: '"obx_approve-2"',
              updated_at: '2026-12-13T23:55:00Z',
            }
          : item,
      );
      await route.fulfill({
        status: 412,
        contentType: 'application/problem+json',
        json: {
          title: 'Precondition Failed',
          status: 412,
          code: 'version_conflict',
          detail: 'This Outbox message changed. Reload it and try again.',
        },
      });
      return;
    }

    const approved = { ...outboxEntries[0]!, status: 'queued', etag: '"obx_approve-3"' };
    outboxEntries = outboxEntries.filter((item) => item.id !== 'obx_approve');
    await route.fulfill({ status: 200, json: approved });
  });
  await page.route(origin + '/api/v1/mail/outbox/obx_edit/undo', async (route) => {
    undoIDs.push('obx_edit');
    outboxEntries = outboxEntries.filter((item) => item.id !== 'obx_edit');
    await route.fulfill({
      status: 200,
      json: {
        id: 'drf_reopened_1',
        account_id: mockAccount.id,
        to: [{ name: 'Jordan Lee', address: 'jordan@partner.test' }],
        cc: [],
        bcc: [],
        subject: 'Draft edit candidate',
        body_html: '<p>Hi Jordan</p>',
        body_text: 'Hi Jordan',
        plain_text: true,
        attachments: [],
        inline_images: [],
        created_at: '2026-12-13T23:50:00Z',
        updated_at: '2026-12-13T23:56:00Z',
        etag: '"drf_reopened_1-1"',
      },
    });
  });
  await page.route(origin + '/api/v1/mail/outbox/obx_discard', async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    discardIDs.push('obx_discard');
    outboxEntries = outboxEntries.filter((item) => item.id !== 'obx_discard');
    await route.fulfill({ status: 204 });
  });

  try {
    await page.goto('/mail?view=outbox');

    const outbox = page.getByTestId('mail-outbox');
    await expect(outbox).toBeVisible();
    const outboxNav = page.getByTestId('mail-outbox-nav');
    await expect(outboxNav).toHaveAttribute('data-pending-approval', '');
    await expect(outboxNav).toHaveAttribute('aria-current', 'page');

    const approveRow = outbox.getByTestId('mail-outbox-row').filter({ hasText: 'Q4 Partner Proposal' });
    await expect(approveRow).toHaveAttribute('data-status', 'pending_approval');
    await expect(approveRow.getByTestId('mail-outbox-approval-badge')).toHaveText('Waiting for approval');
    await expect(approveRow.getByTestId('mail-outbox-source')).toHaveText('Queued by Claude Desktop (revoked)');
    await expect(approveRow.getByTestId('mail-outbox-first-time-warning')).toContainText('jordan@partner.test');
    await expect(approveRow.getByTestId('mail-outbox-envelope')).toContainText('Maya Lin <maya@example.test>');
    await expect(approveRow.getByTestId('mail-outbox-envelope')).toContainText('Jordan Lee <jordan@partner.test>');
    await expect(approveRow.getByTestId('mail-outbox-envelope')).toContainText('Alex <alex@example.test>');
    await expect(approveRow.getByTestId('mail-outbox-envelope')).toContainText('archive@example.test');
    await expect(approveRow.getByTestId('mail-outbox-body')).toContainText('Sharing the Q4 proposal for your review.');
    await expect(approveRow.getByTestId('mail-outbox-attachments')).toContainText('q4-proposal.pdf');

    // First Approve & Send hits 412 stale version, refreshes the preview, and shows a clear error.
    await approveRow.getByTestId('mail-outbox-approve').click();
    await expect(approveRow.getByTestId('mail-outbox-state')).toContainText('This message changed before you approved it');
    await expect(approveRow.getByTestId('mail-outbox-body')).toContainText('Updated Q4 proposal figures attached.');
    expect(approveRequests[0]).toEqual({ ifMatch: '"obx_approve-1"', bodyEtag: '"obx_approve-1"' });

    // Approving the refreshed version sends the new ETag and removes the approved row.
    await approveRow.getByTestId('mail-outbox-approve').click();
    await expect(approveRow).toHaveCount(0);
    expect(approveRequests[1]).toEqual({ ifMatch: '"obx_approve-2"', bodyEtag: '"obx_approve-2"' });

    // Edit as draft calls undo and removes the row from Outbox.
    const editRow = outbox.getByTestId('mail-outbox-row').filter({ hasText: 'Draft edit candidate' });
    await editRow.getByTestId('mail-outbox-edit-draft').click();
    await expect(editRow).toHaveCount(0);
    expect(undoIDs).toEqual(['obx_edit']);

    // Discard deletes the row and empties Outbox + Bell indicator.
    const discardRow = outbox.getByTestId('mail-outbox-row').filter({ hasText: 'Discard candidate' });
    await discardRow.getByTestId('mail-outbox-discard').click();
    await expect(outbox).toContainText('Nothing is waiting to send.');
    await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
    expect(discardIDs).toEqual(['obx_discard']);
  } finally {
    await page.unroute(origin + '/api/v1/mail/accounts*');
    await page.unroute(origin + '/api/v1/mail/folders*');
    await page.unroute(origin + '/api/v1/mail/outbox');
    await page.unroute(origin + '/api/v1/mail/outbox/obx_approve/approve');
    await page.unroute(origin + '/api/v1/mail/outbox/obx_edit/undo');
    await page.unroute(origin + '/api/v1/mail/outbox/obx_discard');
  }
});

test('on a phone, Outbox approval cards do not overflow and picking a mailbox after the bell link leaves Outbox', async ({ page, context, origin }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/setup', admin);

  await page.route(origin + '/api/v1/mail/accounts*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ status: 200, json: { items: [mockAccount], next_cursor: null } });
  });
  await page.route(origin + '/api/v1/mail/folders*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      json: {
        items: [
          {
            id: 'fld_inbox',
            account_id: mockAccount.id,
            display_name: 'Inbox',
            imap_name: 'INBOX',
            delimiter: '/',
            role: 'inbox',
            unread_count: 0,
            total_count: 0,
            selectable: true,
          },
        ],
      },
    });
  });
  await page.route(origin + '/api/v1/mail/outbox', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({
      status: 200,
      json: {
        items: [
          makePendingEntry('obx_phone_1', {
            subject: 'VeryLongSubjectWithoutSpacesToVerifyPhoneWrappingBehaviorInOutboxApprovalCard',
            to: [{ name: 'Recipient', address: 'very.long.recipient.address.for.wrapping@subdomain.example.test' }],
          }),
        ],
      },
    });
  });

  try {
    await page.goto('/calendar');
    const bell = page.getByTestId('notification-bell');
    await expect(page.getByTestId('notification-bell-indicator')).toBeVisible();
    await bell.click();
    await page.getByTestId('notification-mail-approval-obx_phone_1').getByRole('link').click();

    await expect(page).toHaveURL(origin + '/mail?view=outbox');
    const outbox = page.getByTestId('mail-outbox');
    await expect(outbox).toBeVisible();
    await expect(outbox.getByTestId('mail-outbox-row')).toBeVisible();

    // Check document, scroll pane, and approval card itself for horizontal overflow on phone.
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const scroll = document.querySelector('.outbox-scroll');
      const card = document.querySelector('.outbox-approval-card');
      return {
        doc,
        scroll: scroll ? scroll.scrollWidth - scroll.clientWidth : -1,
        card: card ? card.scrollWidth - card.clientWidth : -1,
      };
    });
    expect(overflow).toEqual({ doc: 0, scroll: 0, card: 0 });

    // Tap Mailboxes, then pick All Inboxes: should land in Inbox, not bounce back to Outbox.
    await outbox.getByRole('button', { name: 'Mailboxes' }).click();
    await expect(page).toHaveURL(origin + '/mail?view=mailboxes');
    await page.getByTestId('mail-sidebar').getByRole('button', { name: /All Inboxes/ }).click();
    await expect(page.getByTestId('mail-outbox')).toHaveCount(0);
    await expect(page).toHaveURL(origin + '/mail');
  } finally {
    await page.unroute(origin + '/api/v1/mail/accounts*');
    await page.unroute(origin + '/api/v1/mail/folders*');
    await page.unroute(origin + '/api/v1/mail/outbox');
  }
});
