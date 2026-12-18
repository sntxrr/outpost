import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import {
  connectSendingAccount,
  expect,
  hoursAgo,
  test,
} from './instance';

test.use({ preSeedAdmin: true });
test.describe.configure({ mode: 'parallel' });

type StageEmailResult = {
  outbox_id: string;
  status: string;
  created: boolean;
  has_first_time_recipients: boolean;
  first_time_recipients: string[];
  guidance: string;
  etag: string;
};

function trackPageErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  return { consoleErrors, pageErrors };
}

async function enableMCPAndCreateSendToken(
  context: BrowserContext,
  origin: string,
  label: string,
): Promise<{ token: string; publicHost: string }> {
  const adminRes = await context.request.patch(`${origin}/api/v1/admin/ai/mcp`, {
    headers: { Origin: origin },
    data: {
      enabled: true,
      ceiling: {
        mail: { read: true, write: true, delete: true, send: true },
        drive: { read: false, write: false, delete: false },
        notes: { read: false, write: false, delete: false },
        calendar: { read: false, write: false, delete: false },
        contacts: { read: false, write: false, delete: false },
        tasks: { read: false, write: false, delete: false },
      },
    },
  });
  expect(adminRes.ok(), `PATCH /api/v1/admin/ai/mcp failed: ${adminRes.status()} ${await adminRes.text()}`).toBe(true);

  const userRes = await context.request.patch(`${origin}/api/v1/me/mcp`, {
    headers: { Origin: origin },
    data: { enabled: true },
  });
  expect(userRes.ok(), `PATCH /api/v1/me/mcp failed: ${userRes.status()} ${await userRes.text()}`).toBe(true);
  const userMCP = (await userRes.json()) as { endpoint_url: string };
  const publicHost = new URL(userMCP.endpoint_url).host;

  const tokRes = await context.request.post(`${origin}/api/v1/me/mcp/tokens`, {
    headers: { Origin: origin },
    data: {
      label,
      expiry: '90d',
      permissions: {
        mail: { read: true, write: true, delete: false, send: true },
        drive: { read: false, write: false, delete: false },
        notes: { read: false, write: false, delete: false },
        calendar: { read: false, write: false, delete: false },
        contacts: { read: false, write: false, delete: false },
        tasks: { read: false, write: false, delete: false },
      },
    },
  });
  expect(tokRes.status(), `POST /api/v1/me/mcp/tokens failed: ${tokRes.status()} ${await tokRes.text()}`).toBe(201);
  const created = (await tokRes.json()) as { token: string };
  expect(created.token).toMatch(/^op_mcp_/);
  return { token: created.token, publicHost };
}

function postMCPJSONRPC(
  origin: string,
  publicHost: string,
  bearerToken: string,
  body: string,
): Promise<{ status: number; body: string }> {
  const target = new URL('/mcp', origin);
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = requestFn(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: {
          Host: publicHost,
          Authorization: `Bearer ${bearerToken}`,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'MCP-Protocol-Version': '2025-11-25',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function callMCPSendEmail(
  origin: string,
  publicHost: string,
  bearerToken: string,
  args: Record<string, unknown>,
): Promise<StageEmailResult> {
  const res = await postMCPJSONRPC(
    origin,
    publicHost,
    bearerToken,
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'send_email',
        arguments: args,
      },
    }),
  );
  expect(res.status, `POST /mcp send_email failed: ${res.status} ${res.body}`).toBe(200);
  const payload = JSON.parse(res.body) as {
    error?: { code: number; message: string };
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: StageEmailResult;
    };
  };
  expect(payload.error, `unexpected JSON-RPC error: ${JSON.stringify(payload.error)}`).toBeUndefined();
  expect(payload.result?.isError, `send_email returned tool error: ${JSON.stringify(payload.result)}`).toBeFalsy();
  expect(payload.result?.structuredContent).toBeTruthy();
  return payload.result!.structuredContent!;
}

/**
 * MCP send_email does not accept binary attachments in v1 (StageMCPOutbox always
 * initializes Attachments to []). Adding attachment metadata into the staged
 * mail_outbox row's draft_json lets us verify the real server preview path
 * (populateOutboxPreview -> GET /api/v1/mail/outbox -> Outbox attachment chips)
 * end-to-end without mocking any HTTP route.
 */
function attachPreviewMetadataInOutbox(
  dataDir: string,
  outboxID: string,
  attachment: { id: string; filename: string; content_type: string; size_bytes: number; inline: boolean },
) {
  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const row = db.prepare(`SELECT draft_json FROM mail_outbox WHERE id = ?`).get(outboxID) as { draft_json: string } | undefined;
    if (!row) {
      throw new Error(`mail_outbox row ${outboxID} not found`);
    }
    const draft = JSON.parse(row.draft_json) as { attachments?: unknown[] };
    draft.attachments = [...(draft.attachments ?? []), attachment];
    db.prepare(`UPDATE mail_outbox SET draft_json = ? WHERE id = ?`).run(JSON.stringify(draft), outboxID);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

test('live /mcp send_email alerts Notification Bell & Mail Outbox badge via SSE, previews recipients & first-time warnings, and Approve & Send delivers via SMTP', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = trackPageErrors(page);

  // Seed one inbound message from known@partner.test so mail_correspondents records them.
  await fakeMail.deliverMessage({
    from: 'Known Partner <known@partner.test>',
    to: [fakeMail.username],
    subject: 'Existing Partnership Thread',
    body: 'Thanks for keeping in touch!',
    headers: { 'Message-ID': '<mcp-e2e-known-1@partner.test>' },
    date: hoursAgo(2),
  });

  const account = await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  const mcp = await enableMCPAndCreateSendToken(context, origin, 'Claude Assistant');

  // Open Mail first so we verify live SSE delivery into an already-open tab.
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane).toContainText('Existing Partnership Thread');
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);

  // Stage an outbound email over live /mcp JSON-RPC send_email.
  const staged = await callMCPSendEmail(origin, mcp.publicHost, mcp.token, {
    account_id: account.id,
    to: [{ name: 'Jordan External', address: 'jordan@external.test' }],
    cc: [{ name: 'Known Partner', address: 'known@partner.test' }],
    bcc: [{ address: 'audit@external.test' }],
    subject: 'Q4 Launch Plan via MCP',
    body_text: 'Hi Jordan,\n\nPlease review the Q4 launch plan before Friday.',
    idempotency_key: 'e2e-mcp-approve-1',
  });
  expect(staged.status).toBe('pending_approval');
  expect(staged.created).toBe(true);
  expect(staged.has_first_time_recipients).toBe(true);
  expect(staged.first_time_recipients).toEqual(['jordan@external.test', 'audit@external.test']);
  expect(staged.guidance.toLowerCase()).toContain('do not poll');

  // Zero SMTP delivery before explicit browser approval.
  expect(await fakeMail.smtpMessages()).toHaveLength(0);

  // Live SSE updates both the Workspace Header Notification Bell and Mail sidebar Outbox badge without reload.
  const bellIndicator = page.getByTestId('notification-bell-indicator');
  await expect(bellIndicator).toBeVisible();
  await expect(bellIndicator).toHaveAttribute('data-tone', 'warn');

  const outboxNav = page.getByTestId('mail-outbox-nav');
  await expect(outboxNav).toBeVisible();
  await expect(outboxNav).toHaveAttribute('data-pending-approval', '');
  await expect(page.getByTestId('mail-outbox-nav-count')).toHaveText('1');

  // Open the Notification Bell popover and follow the Outbox deep-link.
  await page.getByTestId('notification-bell').click();
  const notifItem = page.getByTestId(`notification-mail-approval-${staged.outbox_id}`);
  await expect(notifItem).toBeVisible();
  await expect(notifItem).toContainText('Q4 Launch Plan via MCP');
  await expect(notifItem).toContainText('Queued by Claude Assistant');
  await expect(notifItem).toContainText('2 first-time recipients');
  await notifItem.click();

  // Verify the full Outbox pending_approval card preview.
  const outbox = page.getByTestId('mail-outbox');
  await expect(outbox).toBeVisible();
  const row = outbox.getByTestId('mail-outbox-row').filter({ hasText: 'Q4 Launch Plan via MCP' });
  await expect(row).toHaveAttribute('data-status', 'pending_approval');
  await expect(row.getByTestId('mail-outbox-approval-badge')).toHaveText('Waiting for approval');
  await expect(row.getByTestId('mail-outbox-source')).toHaveText('Queued by Claude Assistant');

  const warning = row.getByTestId('mail-outbox-first-time-warning');
  await expect(warning).toContainText('First-time recipients (2)');
  await expect(warning).toContainText('jordan@external.test');
  await expect(warning).toContainText('audit@external.test');
  await expect(warning).not.toContainText('known@partner.test');

  const envelope = row.getByTestId('mail-outbox-envelope');
  await expect(envelope).toContainText(fakeMail.username);
  await expect(envelope).toContainText('Jordan External <jordan@external.test>');
  await expect(envelope).toContainText('Known Partner <known@partner.test>');
  await expect(envelope).toContainText('audit@external.test');
  await expect(row.getByTestId('mail-outbox-body')).toContainText('Please review the Q4 launch plan before Friday.');

  // Click Approve & Send -> real SMTP delivery to fakemail, Outbox empties, bell indicator clears.
  await row.getByTestId('mail-outbox-approve').click();

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [delivered] = await fakeMail.smtpMessages();
  expect([...delivered!.to].sort()).toEqual([
    'audit@external.test',
    'jordan@external.test',
    'known@partner.test',
  ]);
  expect(delivered!.data).toContain('Subject: Q4 Launch Plan via MCP');
  expect(delivered!.data).toContain('Please review the Q4 launch plan before Friday.');

  await expect(outbox).toContainText('Nothing is waiting to send.');
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  expect(errors.consoleErrors).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});

test('live /mcp staged Outbox previews attachment metadata and supports Edit as draft and Discard without sending', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors = trackPageErrors(page);

  const account = await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  const mcp = await enableMCPAndCreateSendToken(context, origin, 'Cursor Agent');

  const editStaged = await callMCPSendEmail(origin, mcp.publicHost, mcp.token, {
    account_id: account.id,
    to: [{ name: 'Editor Person', address: 'editor@external.test' }],
    subject: 'Edit as Draft via MCP',
    body_text: 'Draft body to refine in composer.',
    idempotency_key: 'e2e-mcp-edit-1',
  });
  const discardStaged = await callMCPSendEmail(origin, mcp.publicHost, mcp.token, {
    account_id: account.id,
    to: [{ name: 'Discard Person', address: 'discard@external.test' }],
    cc: [{ address: 'review@external.test' }],
    subject: 'Discard via MCP',
    body_text: 'Discard this staged message.',
    idempotency_key: 'e2e-mcp-discard-1',
  });

  attachPreviewMetadataInOutbox(dataDir, discardStaged.outbox_id, {
    id: 'att_e2e_preview_1',
    filename: 'q4-brief.pdf',
    content_type: 'application/pdf',
    size_bytes: 24576,
    inline: false,
  });

  await page.goto('/mail?view=outbox');

  const outbox = page.getByTestId('mail-outbox');
  await expect(outbox).toBeVisible();
  await expect(page.getByTestId('mail-outbox-nav')).toHaveAttribute('data-pending-approval', '');
  await expect(page.getByTestId('mail-outbox-nav-count')).toHaveText('2');

  // Verify full recipient + attachment + first-time-recipient preview on Discard row.
  const discardRow = outbox.getByTestId('mail-outbox-row').filter({ hasText: 'Discard via MCP' });
  await expect(discardRow).toHaveAttribute('data-status', 'pending_approval');
  await expect(discardRow.getByTestId('mail-outbox-source')).toHaveText('Queued by Cursor Agent');
  await expect(discardRow.getByTestId('mail-outbox-attachments')).toContainText('1 attachment');
  await expect(discardRow.getByTestId('mail-outbox-attachments')).toContainText('q4-brief.pdf');
  await expect(discardRow.getByTestId('mail-outbox-attachments')).toContainText('24 KB');
  await expect(discardRow.getByTestId('mail-outbox-attachments')).toContainText('application/pdf');
  await expect(discardRow.getByTestId('mail-outbox-first-time-warning')).toContainText('discard@external.test');

  // 1. Edit as draft moves the pending_approval row back into a live composer draft without sending.
  const editRow = outbox.getByTestId('mail-outbox-row').filter({ hasText: 'Edit as Draft via MCP' });
  await expect(editRow.getByTestId('mail-outbox-body')).toContainText('Draft body to refine in composer.');
  await editRow.getByTestId('mail-outbox-edit-draft').click();
  await expect(editRow).toHaveCount(0);
  await expect(page.getByTestId('mail-outbox-nav-count')).toHaveText('1');

  const subjectInput = page.locator('.compose-subject');
  await expect(subjectInput).toHaveValue('Edit as Draft via MCP');
  await expect(page.getByTestId('compose-plain-body')).toHaveValue('Draft body to refine in composer.');

  // 2. Discard deletes the second staged row and clears both the Outbox badge and Notification Bell.
  await discardRow.getByTestId('mail-outbox-discard').click();
  await expect(discardRow).toHaveCount(0);
  await expect(outbox).toContainText('Nothing is waiting to send.');
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);
  await expect(page.getByTestId('notification-bell-indicator')).toHaveCount(0);

  // Neither Edit as draft nor Discard ever submits SMTP mail.
  expect(editStaged.outbox_id).not.toBe(discardStaged.outbox_id);
  expect(await fakeMail.smtpMessages()).toHaveLength(0);

  expect(errors.consoleErrors).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});
