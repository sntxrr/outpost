import type { BrowserContext, Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, blockExternalRequests, expect, type FakeMailServer, hoursAgo, newTestContext, post, test, trackCSPViolations } from './instance';

test.use({ preSeedAdmin: true });

async function connectVerifiedAccount(
  context: BrowserContext,
  origin: string,
  fakeMail: FakeMailServer,
  { name = 'Personal', withSMTP = true }: { name?: string; withSMTP?: boolean } = {},
) {
  // Connect via hostname "localhost" so the provider authserv-id matcher trusts
  // "Authentication-Results: localhost; dmarc=pass ...; dkim=pass ..." headers.
  return post<components['schemas']['MailAccountResource']>(context, origin, '/mail/accounts', {
    name,
    email: fakeMail.username,
    color: '#3b82f6',
    provider: 'generic',
    imap_host: 'localhost',
    imap_port: fakeMail.imapPort,
    imap_security: 'local_bridge',
    imap_username: fakeMail.username,
    imap_password: fakeMail.password,
    ...(withSMTP
      ? {
          smtp_host: 'localhost',
          smtp_port: fakeMail.smtpPort,
          smtp_security: 'local_bridge',
          smtp_username: fakeMail.username,
          smtp_password: fakeMail.password,
        }
      : {}),
  });
}

function buildListMessage(opts: {
  from?: string;
  fromDomain?: string;
  to?: string;
  subject: string;
  body: string;
  messageID: string;
  inReplyTo?: string;
  references?: string;
  listID?: string;
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
  verified?: boolean;
  dkimCoversUnsub?: boolean;
  rfcDate?: string;
}): string {
  const from = opts.from ?? 'Weekly Digest <digest@example.com>';
  const fromDomain = opts.fromDomain ?? 'example.com';
  const to = opts.to ?? 'alice@example.test';
  const lines: string[] = [];

  if (opts.verified !== false) {
    lines.push(
      `Authentication-Results: localhost; dmarc=pass header.from=${fromDomain}; dkim=pass header.d=${fromDomain} header.s=sel1`,
    );
    if (opts.dkimCoversUnsub) {
      lines.push(
        `DKIM-Signature: v=1; a=rsa-sha256; d=${fromDomain}; s=sel1; h=from:to:subject:list-unsubscribe:list-unsubscribe-post; bh=abc=; b=def=`,
      );
    } else {
      lines.push(
        `DKIM-Signature: v=1; a=rsa-sha256; d=${fromDomain}; s=sel1; h=from:to:subject; bh=abc=; b=def=`,
      );
    }
  }

  lines.push(`From: ${from}`);
  lines.push(`To: ${to}`);
  lines.push(`Subject: ${opts.subject}`);
  lines.push(`Date: ${opts.rfcDate ?? 'Mon, 30 Nov 2026 12:00:00 +0000'}`);
  lines.push(`Message-ID: <${opts.messageID}>`);
  if (opts.inReplyTo) lines.push(`In-Reply-To: <${opts.inReplyTo}>`);
  if (opts.references) lines.push(`References: ${opts.references}`);
  if (opts.listID) lines.push(`List-Id: ${opts.listID}`);
  if (opts.listUnsubscribe) lines.push(`List-Unsubscribe: ${opts.listUnsubscribe}`);
  if (opts.listUnsubscribePost) lines.push(`List-Unsubscribe-Post: ${opts.listUnsubscribePost}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('');
  lines.push(opts.body);
  lines.push('');
  return lines.join('\r\n');
}

async function syncAndWaitForSubjects(
  context: BrowserContext,
  origin: string,
  accountID: string,
  subjects: string[],
) {
  await post(context, origin, `/mail/accounts/${accountID}/sync`);
  let items: { id: string; subject: string }[] = [];
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await response.json()) as { items?: { id: string; subject: string }[] };
      items = body.items ?? [];
      return subjects.every((subject) => items.some((m) => m.subject === subject));
    })
    .toBe(true);
  return items;
}

async function patchPreferences(
  context: BrowserContext,
  origin: string,
  patch: Record<string, unknown>,
) {
  const getResp = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(getResp).toBeOK();
  const prefs = (await getResp.json()) as { etag: string };
  const patchResp = await context.request.patch(origin + '/api/v1/me/preferences', {
    data: patch,
    headers: { Origin: origin, 'If-Match': prefs.etag },
  });
  await expect(patchResp).toBeOK();
}

async function listUnsubscribesAPI(context: BrowserContext, origin: string) {
  const resp = await context.request.get(origin + '/api/v1/mail/unsubscribes');
  await expect(resp).toBeOK();
  const body = (await resp.json()) as { items?: components['schemas']['MailUnsubscribeResource'][] };
  return body.items ?? [];
}

async function openMailRow(page: Page, subjectPattern: RegExp) {
  await page.getByTestId('mail-list-pane').getByRole('button', { name: subjectPattern }).first().click();
}

test('one-click POST unsubscribe syncs across expanded conversation messages, supports Undo, and never archives', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const cspViolations = trackCSPViolations(page);

  // Two verified messages in one conversation sharing List-Id + RFC 8058 one-click headers
  // (older message marked \Seen so it starts collapsed), plus one unverified message whose
  // Unsubscribe control must stay hidden.
  await fakeMail.deliverMessage({
    subject: 'Digest Issue 1',
    body: 'First issue body',
    date: hoursAgo(4),
    flags: ['\\Seen'],
    raw: buildListMessage({
      subject: 'Digest Issue 1',
      body: 'First issue body',
      messageID: 'digest-1@example.com',
      listID: 'Weekly Digest <weekly.example.com>',
      listUnsubscribe: '<https://unsub.example.invalid/one-click?i=1>',
      listUnsubscribePost: 'List-Unsubscribe=One-Click',
      dkimCoversUnsub: true,
    }),
  });
  await fakeMail.deliverMessage({
    subject: 'Re: Digest Issue 1',
    body: 'Second issue body',
    date: hoursAgo(2),
    raw: buildListMessage({
      subject: 'Re: Digest Issue 1',
      body: 'Second issue body',
      messageID: 'digest-2@example.com',
      inReplyTo: 'digest-1@example.com',
      references: '<digest-1@example.com>',
      listID: 'Weekly Digest <weekly.example.com>',
      listUnsubscribe: '<https://unsub.example.invalid/one-click?i=2>',
      listUnsubscribePost: 'List-Unsubscribe=One-Click',
      dkimCoversUnsub: true,
    }),
  });
  await fakeMail.deliverMessage({
    subject: 'Unverified Promo',
    body: 'Spoofed sender promo',
    date: hoursAgo(1),
    raw: buildListMessage({
      from: 'Spoof <promo@spoof.example>',
      subject: 'Unverified Promo',
      body: 'Spoofed sender promo',
      messageID: 'unverified-1@spoof.example',
      listID: 'Spoof Promo <promo.spoof.example>',
      listUnsubscribe: '<https://spoof.example/unsub>',
      listUnsubscribePost: 'List-Unsubscribe=One-Click',
      verified: false,
    }),
  });

  const account = await connectVerifiedAccount(context, origin, fakeMail);
  await syncAndWaitForSubjects(context, origin, account.id, [
    'Digest Issue 1',
    'Re: Digest Issue 1',
    'Unverified Promo',
  ]);

  await page.goto('/mail');
  const readingPane = page.getByTestId('mail-reading-pane');

  // Unverified message hides Unsubscribe completely.
  await openMailRow(page, /Unverified Promo/);
  await expect(readingPane.getByText('Spoofed sender promo')).toBeVisible();
  await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toHaveCount(0);

  // Open the 2-message conversation and expand the collapsed older message.
  await openMailRow(page, /Digest Issue 1/);
  await expect(readingPane.getByText('Second issue body')).toBeVisible();
  const expandAll = readingPane.getByRole('button', { name: 'Expand all' });
  await expect(expandAll).toBeVisible();
  await expandAll.click();
  await expect(readingPane.getByText('First issue body')).toBeVisible();

  const unsubButtons = readingPane.getByTestId('mail-unsubscribe-btn');
  await expect(unsubButtons).toHaveCount(2);
  await expect(unsubButtons.first()).toHaveAttribute('data-unsubscribe-mode', 'one_click_post');

  // Clicking Unsubscribe acts immediately (no confirmation dialog), never archives,
  // preserves focus on the header control, updates both expanded messages sharing
  // (account_id, list_key), and shows an Undo toast.
  await unsubButtons.first().focus();
  await unsubButtons.first().click();
  await expect(page.locator('.dialog[data-open], dialog[open]')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveCount(2);
  await expect(readingPane.getByTestId('mail-unsubscribed-status').first()).toHaveText('Unsubscribing…');
  await expect(readingPane.getByTestId('mail-unsubscribed-status').first()).toBeFocused();

  // Conversation remains in Inbox (never auto-archived).
  await expect(page.getByTestId('mail-list-pane').getByRole('button', { name: /Digest Issue 1/ })).toBeVisible();

  const toast = page.getByTestId('toast').filter({ hasText: /Unsubscribing from Weekly Digest/ });
  await expect(toast).toBeVisible();
  const undoBtn = toast.getByRole('button', { name: 'Undo', exact: true });
  await expect(undoBtn).toBeVisible();

  // Clicking Undo cancels the pending unsubscribe cleanly across both messages.
  await undoBtn.click();
  await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toHaveCount(2);
  await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveCount(0);
  await expect.poll(() => listUnsubscribesAPI(context, origin)).toHaveLength(0);
  expect(cspViolations).toEqual([]);
});

test('async one-click POST failure re-enables Unsubscribe and surfaces manual-only fallback toast without auto-sending email', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const cspViolations = trackCSPViolations(page);

  await fakeMail.deliverMessage({
    subject: 'Failing One-Click List',
    body: 'Newsletter with failing HTTPS endpoint and mailto fallback',
    date: hoursAgo(2),
    raw: buildListMessage({
      subject: 'Failing One-Click List',
      body: 'Newsletter with failing HTTPS endpoint and mailto fallback',
      messageID: 'fail-post-1@example.com',
      listID: 'Failing Digest <failing.example.com>',
      listUnsubscribe: '<mailto:leave@example.com?subject=unsubscribe>, <https://unsub.example.invalid/fail>',
      listUnsubscribePost: 'List-Unsubscribe=One-Click',
      dkimCoversUnsub: true,
    }),
  });

  const account = await connectVerifiedAccount(context, origin, fakeMail, { withSMTP: true });
  const msgs = await syncAndWaitForSubjects(context, origin, account.id, ['Failing One-Click List']);
  const msgID = msgs.find((m) => m.subject === 'Failing One-Click List')!.id;

  await page.goto('/mail');
  const readingPane = page.getByTestId('mail-reading-pane');
  await openMailRow(page, /Failing One-Click List/);

  const unsubBtn = readingPane.getByTestId('mail-unsubscribe-btn');
  await expect(unsubBtn).toBeVisible();
  await expect(unsubBtn).toHaveAttribute('data-unsubscribe-mode', 'one_click_post');

  // Start one-click POST, then release the 5s hold immediately via /unsubscribe/now.
  const started = page.waitForResponse(
    (resp) => resp.url().endsWith(`/api/v1/mail/messages/${msgID}/unsubscribe`) && resp.request().method() === 'POST',
  );
  await unsubBtn.click();
  expect((await started).ok()).toBe(true);
  await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveText('Unsubscribing…');

  await post(context, origin, `/mail/messages/${msgID}/unsubscribe/now`, {});

  // Async POST fails (.invalid NXDOMAIN): SSE re-enables Unsubscribe and surfaces
  // the manual-only fallback toast without ever auto-sending an SMTP email.
  await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toBeVisible();
  const failureToast = page.getByTestId('toast').filter({ hasText: /Couldn't unsubscribe from Failing Digest/ });
  await expect(failureToast).toBeVisible();
  const sendEmailBtn = failureToast.getByRole('button', { name: 'Send unsubscribe email', exact: true });
  await expect(sendEmailBtn).toBeVisible();
  expect(await fakeMail.smtpMessages()).toHaveLength(0);

  // User explicitly clicks "Send unsubscribe email": queues mailto Outbox send with Undo toast.
  const mailtoQueued = page.waitForResponse(
    (resp) => resp.url().endsWith(`/api/v1/mail/messages/${msgID}/unsubscribe`) && resp.request().method() === 'POST',
  );
  await sendEmailBtn.click();
  expect((await mailtoQueued).ok()).toBe(true);
  await expect(page.getByTestId('toast').filter({ hasText: /Sending unsubscribe email to leave@example\.com/ })).toBeVisible();

  // Release the mailto hold immediately and verify the SMTP email is sent and header marks Unsubscribed.
  await post(context, origin, `/mail/messages/${msgID}/unsubscribe/now`, {});
  await expect.poll(async () => (await fakeMail.smtpMessages()).map((m) => m.to)).toEqual([['leave@example.com']]);
  await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveText('Unsubscribed');

  // Second list has no mailto fallback: async POST failure offers "Open unsubscribe page".
  await fakeMail.deliverMessage({
    subject: 'Failing Web Fallback List',
    body: 'Newsletter with failing HTTPS endpoint and no mailto',
    date: hoursAgo(1),
    raw: buildListMessage({
      from: 'Web Fallback <news@web-fallback.example>',
      fromDomain: 'web-fallback.example',
      subject: 'Failing Web Fallback List',
      body: 'Newsletter with failing HTTPS endpoint and no mailto',
      messageID: 'fail-web-1@web-fallback.example',
      listID: 'Web Fallback <fallback.web-fallback.example>',
      listUnsubscribe: '<https://unsub.example.invalid/web-fallback>',
      listUnsubscribePost: 'List-Unsubscribe=One-Click',
      dkimCoversUnsub: true,
    }),
  });
  const updatedMsgs = await syncAndWaitForSubjects(context, origin, account.id, ['Failing Web Fallback List']);
  const webMsgID = updatedMsgs.find((m) => m.subject === 'Failing Web Fallback List')!.id;

  await openMailRow(page, /Failing Web Fallback List/);
  const webUnsubBtn = readingPane.getByTestId('mail-unsubscribe-btn');
  await expect(webUnsubBtn).toBeVisible();
  const webStarted = page.waitForResponse(
    (resp) => resp.url().endsWith(`/api/v1/mail/messages/${webMsgID}/unsubscribe`) && resp.request().method() === 'POST',
  );
  await webUnsubBtn.click();
  expect((await webStarted).ok()).toBe(true);
  await post(context, origin, `/mail/messages/${webMsgID}/unsubscribe/now`, {});

  await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toBeVisible();
  const webFailureToast = page.getByTestId('toast').filter({ hasText: /Couldn't unsubscribe from Web Fallback/ });
  await expect(webFailureToast).toBeVisible();
  await expect(webFailureToast.getByRole('button', { name: 'Open unsubscribe page', exact: true })).toBeVisible();
  expect(cspViolations).toEqual([]);
});

// Opening an external https:// unsubscribe tab leaves the Outpost origin by
// design, so this scenario runs in its own browser context while still aborting
// any unexpected external requests.
test('handles flat single-message mailto Undo and external https referrer-free tab with opt-in Mark as unsubscribed', async ({
  browser,
  origin,
  fakeMail,
}) => {
  const context = await newTestContext(browser, { baseURL: origin });
  try {
    const blockedOrigins = await blockExternalRequests(context, origin);
    const externalRequests: { url: string; referer?: string }[] = [];
    await context.route('https://web-list.example/**', async (route) => {
      const headers = await route.request().allHeaders();
      externalRequests.push({ url: route.request().url(), referer: headers['referer'] });
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><title>Unsubscribe</title><p>External unsubscribe page</p>',
      });
    });

    const page = await context.newPage();
    await post(context, origin, '/auth/setup', admin);
    await patchPreferences(context, origin, { mail_conversation_grouping: false });
    const cspViolations = trackCSPViolations(page);

    await fakeMail.deliverMessage({
      subject: 'Mailto Only List',
      body: 'Plain mailto unsubscribe list',
      date: hoursAgo(3),
      raw: buildListMessage({
        from: 'Mailto List <news@mailto-list.example>',
        fromDomain: 'mailto-list.example',
        subject: 'Mailto Only List',
        body: 'Plain mailto unsubscribe list',
        messageID: 'mailto-only-1@mailto-list.example',
        listID: 'Mailto News <news.mailto-list.example>',
        listUnsubscribe: '<mailto:leave@mailto-list.example?subject=Leave>',
        dkimCoversUnsub: false,
      }),
    });
    await fakeMail.deliverMessage({
      subject: 'Web Only List',
      body: 'External web unsubscribe list',
      date: hoursAgo(2),
      raw: buildListMessage({
        from: 'Web List <news@web-list.example>',
        fromDomain: 'web-list.example',
        subject: 'Web Only List',
        body: 'External web unsubscribe list',
        messageID: 'web-only-1@web-list.example',
        listID: 'Web News <news.web-list.example>',
        listUnsubscribe: '<https://web-list.example/unsubscribe/preferences>',
        dkimCoversUnsub: false,
      }),
    });

    const account = await connectVerifiedAccount(context, origin, fakeMail, { withSMTP: true });
    await syncAndWaitForSubjects(context, origin, account.id, ['Mailto Only List', 'Web Only List']);

    await page.goto('/mail');
    const readingPane = page.getByTestId('mail-reading-pane');

    // 1. Flat single-message view: mailto: mode + Undo.
    await openMailRow(page, /Mailto Only List/);
    const mailtoBtn = readingPane.getByTestId('mail-unsubscribe-btn');
    await expect(mailtoBtn).toBeVisible();
    await expect(mailtoBtn).toHaveAttribute('data-unsubscribe-mode', 'mailto');
    await mailtoBtn.click();

    const mailtoToast = page.getByTestId('toast').filter({ hasText: /Sending unsubscribe email to leave@mailto-list\.example/ });
    await expect(mailtoToast).toBeVisible();
    await mailtoToast.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toBeVisible();
    expect(await fakeMail.smtpMessages()).toHaveLength(0);

    // 2. External https:// mode: opens referrer-free new tab with opt-in "Mark as unsubscribed" toast.
    await openMailRow(page, /Web Only List/);
    const externalBtn = readingPane.getByTestId('mail-unsubscribe-btn');
    await expect(externalBtn).toBeVisible();
    await expect(externalBtn).toHaveAttribute('data-unsubscribe-mode', 'external_https');

    const popupPromise = context.waitForEvent('page');
    await externalBtn.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    expect(popup.url()).toBe('https://web-list.example/unsubscribe/preferences');
    expect(await popup.evaluate(() => window.opener === null)).toBe(true);
    expect(externalRequests).toHaveLength(1);
    expect(externalRequests[0]?.referer).toBeUndefined();
    await popup.close();

    // Not marked unsubscribed until the user explicitly opts in via the toast.
    await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toBeVisible();
    const optInToast = page.getByTestId('toast').filter({ hasText: /Opened unsubscribe page for Web News/ });
    await expect(optInToast).toBeVisible();
    await optInToast.getByRole('button', { name: 'Mark as unsubscribed', exact: true }).click();

    await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveText('Unsubscribed');
    await expect.poll(async () => (await listUnsubscribesAPI(context, origin)).map((u) => u.display_label)).toEqual([
      'Web News',
    ]);
    expect(new Set(blockedOrigins)).toEqual(new Set(['https://web-list.example']));
    expect(cspViolations).toEqual([]);
  } finally {
    await context.close();
  }
});

test('post-unsubscribe banner renders only on later arrivals with session-only Dismiss and I resubscribed', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const cspViolations = trackCSPViolations(page);

  await fakeMail.deliverMessage({
    subject: 'Newsletter Before Unsub',
    body: 'Arrived before unsubscribing',
    date: hoursAgo(24),
    raw: buildListMessage({
      subject: 'Newsletter Before Unsub',
      body: 'Arrived before unsubscribing',
      messageID: 'before-unsub@example.com',
      listID: 'Daily Notes <daily.example.com>',
      listUnsubscribe: '<https://daily.example.com/unsubscribe>',
    }),
  });

  const account = await connectVerifiedAccount(context, origin, fakeMail, { withSMTP: false });
  const initialMsgs = await syncAndWaitForSubjects(context, origin, account.id, ['Newsletter Before Unsub']);
  const oldMsgID = initialMsgs.find((m) => m.subject === 'Newsletter Before Unsub')!.id;

  // Record a completed unsubscribe via the real API.
  await post(context, origin, '/mail/unsubscribes', { message_id: oldMsgID });

  // Deliver a later message from the same list (received_at > unsubscribed_at).
  const futureISO = new Date(Date.now() + 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  await fakeMail.deliverMessage({
    subject: 'Newsletter After Unsub',
    body: 'Arrived after unsubscribing',
    date: futureISO,
    raw: buildListMessage({
      subject: 'Newsletter After Unsub',
      body: 'Arrived after unsubscribing',
      messageID: 'after-unsub@example.com',
      listID: 'Daily Notes <daily.example.com>',
      listUnsubscribe: '<https://daily.example.com/unsubscribe>',
    }),
  });
  await syncAndWaitForSubjects(context, origin, account.id, ['Newsletter Before Unsub', 'Newsletter After Unsub']);

  await page.goto('/mail');
  const readingPane = page.getByTestId('mail-reading-pane');

  // Older message shows only the muted Unsubscribed header state and NO banner.
  await openMailRow(page, /Newsletter Before Unsub/);
  await expect(readingPane.getByText('Arrived before unsubscribing')).toBeVisible();
  await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveText('Unsubscribed');
  await expect(readingPane.getByTestId('mail-unsubscribed-banner')).toHaveCount(0);

  // Newer message shows the lean banner above the body.
  await openMailRow(page, /Newsletter After Unsub/);
  await expect(readingPane.getByText('Arrived after unsubscribing')).toBeVisible();
  const banner = readingPane.getByTestId('mail-unsubscribed-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/You unsubscribed from this list on /);

  // Session-only Dismiss hides the banner without deleting the record.
  await banner.getByTestId('mail-unsubscribed-dismiss-btn').click();
  await expect(readingPane.getByTestId('mail-unsubscribed-banner')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-unsubscribed-status')).toHaveText('Unsubscribed');
  expect(await listUnsubscribesAPI(context, origin)).toHaveLength(1);

  // Reloading starts a new session and brings the banner back.
  await page.reload();
  await openMailRow(page, /Newsletter After Unsub/);
  await expect(readingPane.getByTestId('mail-unsubscribed-banner')).toBeVisible();

  // Clicking "I resubscribed" deletes the record and restores the Unsubscribe control.
  await readingPane.getByTestId('mail-resubscribed-btn').click();
  await expect(readingPane.getByTestId('mail-unsubscribed-banner')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-unsubscribe-btn')).toBeVisible();
  await expect.poll(() => listUnsubscribesAPI(context, origin)).toHaveLength(0);
  expect(cspViolations).toEqual([]);
});

test('User Settings -> Mail -> Senders & lists disclosures start closed, auto-open on hash and Ctrl+K, and remove records', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const cspViolations = trackCSPViolations(page);

  await fakeMail.deliverMessage({
    subject: 'Settings List Seed',
    body: 'Seed message for Settings disclosure',
    date: hoursAgo(2),
    raw: buildListMessage({
      subject: 'Settings List Seed',
      body: 'Seed message for Settings disclosure',
      messageID: 'settings-seed@example.com',
      listID: 'Design Weekly <design.example.com>',
      listUnsubscribe: '<https://design.example.com/unsubscribe>',
    }),
  });

  const account = await connectVerifiedAccount(context, origin, fakeMail, { name: 'Work Mail', withSMTP: false });
  const msgs = await syncAndWaitForSubjects(context, origin, account.id, ['Settings List Seed']);
  const msgID = msgs.find((m) => m.subject === 'Settings List Seed')!.id;

  // Seed one remote-image allowed sender and one unsubscribed list.
  await post(context, origin, '/mail/remote-image-senders', { address: 'photos@studio.example' });
  await post(context, origin, '/mail/unsubscribes', { message_id: msgID });

  // Visiting /settings/mail shows Senders & lists with both disclosures closed by default + counts.
  await page.goto('/settings/mail');
  const readingSending = page.getByTestId('mail-reading-sending');
  const sendersLists = page.getByTestId('mail-senders-lists');
  await expect(sendersLists).toBeVisible();
  await expect(readingSending.getByTestId('mail-remote-senders')).toHaveCount(0);

  const remoteDisclosure = sendersLists.getByTestId('mail-remote-senders');
  const unsubDisclosure = sendersLists.getByTestId('mail-unsubscribed-lists');
  await expect(remoteDisclosure).not.toHaveAttribute('open', /.*/);
  await expect(unsubDisclosure).not.toHaveAttribute('open', /.*/);
  await expect(remoteDisclosure.getByTestId('mail-remote-senders-count')).toHaveText('1');
  await expect(unsubDisclosure.getByTestId('mail-unsubscribed-lists-count')).toHaveText('1');

  // Direct URL hash #unsubscribed-lists auto-opens Unsubscribed lists only.
  await page.goto('/settings/mail#unsubscribed-lists');
  await expect(unsubDisclosure).toHaveAttribute('open', '');
  await expect(remoteDisclosure).not.toHaveAttribute('open', /.*/);
  const unsubRow = unsubDisclosure.getByTestId('mail-unsubscribed-list');
  await expect(unsubRow).toContainText('Design Weekly');
  await expect(unsubRow).toContainText('Work Mail');
  await expect(unsubRow).toContainText(/Unsubscribed /);

  // Ctrl+K Settings search auto-opens #remote-images.
  await page.keyboard.press('Control+k');
  const dropdown = page.getByTestId('header-search-dropdown');
  const searchInput = page.getByTestId('header-search-input');
  await searchInput.fill('images always load');
  await dropdown.getByRole('option', { name: /Senders whose images always load/ }).click();
  await expect(page).toHaveURL(origin + '/settings/mail#remote-images');
  await expect(remoteDisclosure).toHaveAttribute('open', '');
  await expect(remoteDisclosure.getByTestId('mail-remote-sender')).toContainText('photos@studio.example');

  // Close Unsubscribed lists manually, then re-target via Ctrl+K to prove it re-opens.
  await unsubDisclosure.locator('summary').click();
  await expect(unsubDisclosure).not.toHaveAttribute('open', /.*/);

  await page.keyboard.press('Control+k');
  await searchInput.fill('unsubscribed lists');
  await dropdown.getByRole('option', { name: /Unsubscribed lists/ }).click();
  await expect(page).toHaveURL(origin + '/settings/mail#unsubscribed-lists');
  await expect(unsubDisclosure).toHaveAttribute('open', '');

  // Remove the unsubscribed list from Settings and confirm count drops to 0.
  await unsubDisclosure.getByRole('button', { name: 'Remove Design Weekly from unsubscribed lists' }).click();
  await expect(unsubDisclosure.getByTestId('mail-unsubscribed-lists-count')).toHaveText('0');
  await expect(unsubDisclosure.getByText('No unsubscribed lists yet.')).toBeVisible();
  await expect.poll(() => listUnsubscribesAPI(context, origin)).toHaveLength(0);
  expect(cspViolations).toEqual([]);
});
