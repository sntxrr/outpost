import type { Page } from '@playwright/test';
import {
  connectSendingAccount,
  expect,
  hoursAgo,
  setPreferences,
  test,
  type FakeMailServer,
} from './instance';

test.use({ preSeedAdmin: true });

interface DraftsViewResponse {
  items: { kind: 'draft' | 'message'; id: string; subject: string }[];
  total_count: number;
}

async function createLocalDraft(page: Page, origin: string, accountID: string, subject: string, body = '<p>Draft body</p>') {
  const response = await page.request.post(`${origin}/api/v1/mail/drafts`, {
    headers: { Origin: origin },
    data: { account_id: accountID, subject, body_html: body },
  });
  await expect(response).toBeOK();
  return (await response.json()) as { id: string; etag: string; subject: string };
}

async function triggerSync(page: Page, origin: string, accountID: string) {
  const response = await page.request.post(`${origin}/api/v1/mail/accounts/${accountID}/sync`, {
    headers: { Origin: origin },
  });
  await expect(response).toBeOK();
}

async function fetchDraftsView(page: Page, origin: string): Promise<DraftsViewResponse> {
  const response = await page.request.get(`${origin}/api/v1/mail/drafts/view`);
  await expect(response).toBeOK();
  return (await response.json()) as DraftsViewResponse;
}

async function deliverRemoteDraftWithAttachment(fakeMail: FakeMailServer, subject: string) {
  const raw = [
    'From: Alice <alice@example.test>',
    'To: Samira <samira@studio.example>',
    `Subject: ${subject}`,
    'Date: Mon, 30 Nov 2026 09:05:00 +0000',
    `Message-ID: <remote-att-${subject.replace(/\W+/gu, '-').toLowerCase()}@example.test>`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="draft-boundary"',
    '',
    '--draft-boundary',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Draft started on phone with an attachment.',
    '--draft-boundary',
    'Content-Type: application/pdf',
    'Content-Disposition: attachment; filename="notes.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQ=',
    '--draft-boundary--',
    '',
  ].join('\r\n');
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    subject,
    body: 'Draft started on phone with an attachment.',
    raw,
    flags: ['\\Draft', '\\Seen'],
  });
}

test('bulk selects, navigates by keyboard, and discards local and remote drafts (including attachments)', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await deliverRemoteDraftWithAttachment(fakeMail, 'Remote draft with file');
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    from: 'Alice <alice@example.test>',
    to: ['Samira <samira@studio.example>'],
    subject: 'Remote plain draft',
    body: 'Started on another device.',
    flags: ['\\Draft', '\\Seen'],
  });

  const account = await connectSendingAccount(context, origin, fakeMail);
  await triggerSync(page, origin, account.id);
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(2);

  await createLocalDraft(page, origin, account.id, 'Local draft Alpha');
  await createLocalDraft(page, origin, account.id, 'Local draft Beta');
  await createLocalDraft(page, origin, account.id, 'Local draft Gamma');

  await page.goto('/mail');
  const unifiedNav = page.getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Drafts\b/u }).click();

  const draftsView = page.getByTestId('mail-drafts-view');
  const rows = draftsView.getByTestId('mail-draft-row');
  await expect(rows).toHaveCount(5);
  await expect(draftsView.getByTestId('mail-drafts-count')).toHaveText('5');

  // 1. Keyboard navigation: j / k and ArrowDown / ArrowUp move selection without opening composer,
  // and Enter opens the focused draft.
  await page.keyboard.press('j');
  await expect(rows.nth(0)).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(0);

  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('k');
  await expect(rows.nth(0)).toHaveAttribute('data-selected', 'true');

  // Enter opens the focused local draft (newest: Local draft Gamma).
  await page.keyboard.press('Enter');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Local draft Gamma');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 2. Shift+Click range selection opens the bulk bar with Discard selected, Select all, Clear.
  await rows.nth(0).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(2).click({ modifiers: ['Shift'] });
  const bulkBar = draftsView.getByTestId('mail-drafts-bulk-bar');
  await expect(bulkBar).toBeVisible();
  await expect(bulkBar).toContainText('3 selected');
  await expect(bulkBar.getByRole('button', { name: 'Discard selected' })).toBeVisible();
  await expect(bulkBar.getByRole('button', { name: 'Select all' })).toBeVisible();
  await expect(bulkBar.getByRole('button', { name: 'Clear selection' })).toBeVisible();

  // Escape clears selection and restores the normal PillarBar.
  await page.keyboard.press('Escape');
  await expect(bulkBar).toHaveCount(0);

  // 3. Ctrl/Cmd+A selects all 5 drafts; Clear button clears.
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulkBar).toBeVisible();
  await expect(bulkBar).toContainText('5 selected');
  await bulkBar.getByRole('button', { name: 'Clear selection' }).click();
  await expect(bulkBar).toHaveCount(0);

  // 4. Right-click single draft shows Open draft & Discard, and discarding removes it.
  const remoteAttRow = rows.filter({ hasText: 'Remote draft with file' });
  await remoteAttRow.click({ button: 'right' });
  const ctxMenu = page.getByRole('menu');
  await expect(ctxMenu.getByRole('menuitem')).toHaveText(['Open draft', 'Discard']);
  await ctxMenu.getByRole('menuitem', { name: 'Discard', exact: true }).click();
  await expect(rows).toHaveCount(4);
  await expect(remoteAttRow).toHaveCount(0);

  // 5. Multi-select right-click shows "Discard 2 drafts" and discards both local + remote together.
  const alphaRow = rows.filter({ hasText: 'Local draft Alpha' });
  const remotePlainRow = rows.filter({ hasText: 'Remote plain draft' });
  await alphaRow.click({ modifiers: ['ControlOrMeta'] });
  await remotePlainRow.click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar).toContainText('2 selected');
  await alphaRow.click({ button: 'right' });
  const batchMenu = page.getByRole('menu');
  await expect(batchMenu.getByRole('menuitem')).toHaveText(['Discard 2 drafts']);
  await batchMenu.getByRole('menuitem', { name: 'Discard 2 drafts' }).click();
  await expect(rows).toHaveCount(2);

  // 6. Delete key discards the selected remaining draft.
  await page.keyboard.press('j');
  await page.keyboard.press('Delete');
  await expect(rows).toHaveCount(1);

  // 7. Unified PillarBar Empty Drafts confirms and empties the last draft.
  await draftsView.getByTestId('mail-empty-drafts-button').click();
  const confirm = page.getByTestId('mail-empty-drafts-confirm');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Empty Drafts', exact: true }).click();
  await expect(draftsView).toContainText('No drafts.');
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(0);
});

test('closes open composer without saving when its draft is discarded or Drafts folder is emptied', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    from: 'Alice <alice@example.test>',
    to: ['Samira <samira@studio.example>'],
    subject: 'Promoted remote draft',
    body: 'Remote text to edit.',
    flags: ['\\Draft', '\\Seen'],
  });
  const account = await connectSendingAccount(context, origin, fakeMail);
  await triggerSync(page, origin, account.id);
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(1);

  await createLocalDraft(page, origin, account.id, 'Open local draft');
  await createLocalDraft(page, origin, account.id, 'Second local draft');

  await page.goto('/mail');

  // Track any unexpected 404 PUT /api/v1/mail/drafts/* from stale autosave after discard.
  const staleSaves: number[] = [];
  page.on('response', (res) => {
    if (res.request().method() === 'PUT' && res.url().includes('/api/v1/mail/drafts/') && res.status() === 404) {
      staleSaves.push(res.status());
    }
  });

  // Navigate to the account's Drafts folder (mailbox-scoped: shows Sync + Empty Drafts).
  const accountGroup = page.locator(`.mail-account-group[data-account-id="${account.id}"]`);
  const draftsFolderBtn = accountGroup.getByRole('button', { name: /^Drafts\b/u });
  await draftsFolderBtn.click();

  const draftsView = page.getByTestId('mail-drafts-view');
  const rows = draftsView.getByTestId('mail-draft-row');
  await expect(rows).toHaveCount(3);
  await expect(draftsView.getByRole('button', { name: 'Sync now', exact: true })).toBeVisible();
  await expect(draftsView.getByTestId('mail-empty-drafts-button')).toBeVisible();

  // 1. Open local draft in composer, make an unsaved edit, then right-click Discard it in DraftsView.
  const openLocalRow = rows.filter({ hasText: 'Open local draft' });
  await openLocalRow.getByRole('button').click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByLabel('Subject', { exact: true }).fill('Open local draft edited');

  await openLocalRow.click({ button: 'right', position: { x: 40, y: 12 } });
  await page.getByRole('menu').getByRole('menuitem', { name: 'Discard', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  // 2. Open remote synced draft (promoting msg_* -> drf_*), then Empty Drafts from sidebar context menu.
  const promotedRow = rows.filter({ hasText: 'Promoted remote draft' });
  await promotedRow.getByRole('button').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Promoted remote draft');

  await draftsFolderBtn.click({ button: 'right' });
  const folderMenu = page.getByRole('menu');
  const emptyItem = folderMenu.getByRole('menuitem', { name: 'Empty Drafts' });
  await expect(emptyItem).not.toHaveAttribute('aria-disabled', 'true');
  await emptyItem.click();

  const folderDialog = page.getByTestId('mail-folder-dialog');
  await expect(folderDialog.getByRole('heading', { name: 'Empty Drafts?' })).toBeVisible();
  await folderDialog.getByRole('button', { name: 'Empty Drafts', exact: true }).click();

  await expect(sheet).toHaveCount(0);
  await expect(draftsView).toContainText('No drafts.');
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(0);

  // Empty Drafts in sidebar context menu is now disabled.
  await draftsFolderBtn.click({ button: 'right' });
  await expect(page.getByRole('menu').getByRole('menuitem', { name: 'Empty Drafts' })).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');

  expect(staleSaves).toEqual([]);
});

test.describe('touch multi-select on phone', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('enters multi-select mode on long-press, cancels on scroll, toggles on tap, and discards or exits via Done', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    const account = await connectSendingAccount(context, origin, fakeMail);
    await createLocalDraft(page, origin, account.id, 'Touch draft one', '<p>One</p>');
    await createLocalDraft(page, origin, account.id, 'Touch draft two', '<p>Two</p>');
    await createLocalDraft(page, origin, account.id, 'Touch draft three', '<p>Three</p>');

    await page.goto('/mail');
    await page.getByTestId('mail-list-pane').getByRole('button', { name: 'Mailboxes' }).tap();
    await page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' }).getByRole('button', { name: /^Drafts\b/u }).tap();

    const draftsView = page.getByTestId('mail-drafts-view');
    const rows = draftsView.getByTestId('mail-draft-row');
    await expect(rows).toHaveCount(3);

    const rowOf = (subject: string) => rows.filter({ hasText: subject });
    const bulkBar = page.getByTestId('mail-drafts-bulk-bar');
    const sheet = page.getByTestId('mail-compose-sheet');
    const cdp = await context.newCDPSession(page);

    // Dragging cancels long-press and selects nothing.
    const oneBox = (await rowOf('Touch draft one').getByRole('button').boundingBox())!;
    const onePoint = { x: oneBox.x + oneBox.width / 2, y: oneBox.y + oneBox.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [onePoint] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: onePoint.x, y: onePoint.y - 40 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(bulkBar).toHaveCount(0);
    await expect(rowOf('Touch draft one')).not.toHaveAttribute('data-selected', 'true');

    // Long-press enters touch multi-select mode with "1 selected" and Done without opening Compose.
    const holdBox = (await rowOf('Touch draft one').getByRole('button').boundingBox())!;
    const holdPoint = { x: holdBox.x + holdBox.width / 2, y: holdBox.y + holdBox.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [holdPoint] });
    await expect(bulkBar.getByRole('status')).toHaveText('1 selected');
    await expect(bulkBar.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(rowOf('Touch draft one')).toHaveAttribute('data-selected', 'true');
    await expect(sheet).toHaveCount(0);

    // Tapping another row toggles it instead of opening Compose.
    await rowOf('Touch draft two').getByRole('button').tap();
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    await expect(rowOf('Touch draft two')).toHaveAttribute('data-selected', 'true');
    await expect(sheet).toHaveCount(0);

    // Done exits touch multi-select mode and clears selection.
    await bulkBar.getByRole('button', { name: 'Done', exact: true }).tap();
    await expect(bulkBar).toHaveCount(0);
    await expect(rowOf('Touch draft one')).not.toHaveAttribute('data-selected', 'true');
    await expect(rowOf('Touch draft two')).not.toHaveAttribute('data-selected', 'true');

    // Re-enter via long-press, add a second draft, and discard both from the bulk bar.
    const hold2Box = (await rowOf('Touch draft one').getByRole('button').boundingBox())!;
    const hold2Point = { x: hold2Box.x + hold2Box.width / 2, y: hold2Box.y + hold2Box.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [hold2Point] });
    await expect(bulkBar.getByRole('status')).toHaveText('1 selected');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await rowOf('Touch draft two').getByRole('button').tap();
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    await bulkBar.getByRole('button', { name: 'Discard selected' }).tap();

    await expect(rows).toHaveCount(1);
    await expect(rowOf('Touch draft three')).toBeVisible();
    await expect(bulkBar).toHaveCount(0);
  });
});

test('renders halftone/italic draft row and top-of-reader draft card with Resume editing and Discard in flat mode', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const account = await connectSendingAccount(context, origin, fakeMail);
  await setPreferences(context, origin, {
    mail_conversation_grouping: false,
    mail_mark_read_delay: 'manual',
  });

  const me = fakeMail.username;
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [me],
    subject: 'Flat bumped thread',
    body: 'Original flat message body.',
    headers: { 'Message-ID': '<flat-bump-1@studio.example>' },
    date: hoursAgo(6),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Jordan Lee <jordan@studio.example>',
    to: [me],
    subject: 'Flat newer message',
    body: 'Newer flat message without draft.',
    headers: { 'Message-ID': '<flat-bump-2@studio.example>' },
    date: hoursAgo(2),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    from: me,
    to: ['Samira Chen <samira@studio.example>'],
    subject: 'Re: Flat bumped thread',
    body: 'Flat mode phone draft reply.',
    headers: {
      'Message-ID': '<flat-remote-draft@phone.example>',
      'In-Reply-To': '<flat-bump-1@studio.example>',
      References: '<flat-bump-1@studio.example>',
    },
    date: hoursAgo(0.5),
    flags: ['\\Draft', '\\Seen'],
  });

  await triggerSync(page, origin, account.id);

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  const bumpedRow = listPane.getByRole('button', { name: /Flat bumped thread/ });
  const newerRow = listPane.getByRole('button', { name: /Flat newer message/ });
  await expect(bumpedRow).toBeVisible();
  await expect(newerRow).toBeVisible();

  // Flat Inbox shows ONE bumped row with halftone/italic draft styling above the newer message.
  await expect(bumpedRow).toHaveAttribute('data-has-draft', 'true');
  await expect(listPane.locator('[data-has-draft="true"]')).toHaveCount(1);
  await expect(bumpedRow.locator('.mail-row-draft-indicator')).toContainText('Draft');
  await expect(bumpedRow.locator('.mail-row-snippet')).toContainText('Flat mode phone draft reply.');
  await expect(async () => {
    const a = await bumpedRow.boundingBox();
    const b = await newerRow.boundingBox();
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.y).toBeLessThan(b!.y);
  }).toPass();

  // Opening the message in flat mode renders the in-thread draft card at the top of the reading pane.
  await bumpedRow.click();
  const draftCards = readingPane.getByTestId('mail-thread-draft-card');
  await expect(draftCards).toHaveCount(1);
  const card = draftCards.first();
  await expect(card).toContainText('Draft');
  await expect(card).toContainText('Flat mode phone draft reply.');

  const cardBox = (await card.boundingBox())!;
  const headerBox = (await readingPane.locator('.mail-message-header').boundingBox())!;
  expect(cardBox.y).toBeLessThan(headerBox.y);

  // Resume editing promotes/reopens the draft inline and hides the card while editing.
  await card.getByRole('button', { name: 'Resume editing', exact: true }).click();
  const inlineSheet = readingPane.getByTestId('compose-sheet');
  await expect(inlineSheet).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Flat mode phone draft reply.');
  await expect(draftCards).toHaveCount(0);

  // Editing and closing updates both the card and the flat Inbox row snippet live.
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.type(' Updated in flat mode.');
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);

  await expect(draftCards).toHaveCount(1);
  await expect(draftCards.first()).toContainText('Updated in flat mode.');
  await expect(bumpedRow.locator('.mail-row-snippet')).toContainText('Updated in flat mode.');

  // Discarding removes the draft card, clears data-has-draft, and un-bumps the row below the newer message.
  await draftCards.first().getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(draftCards).toHaveCount(0);
  await expect(bumpedRow).not.toHaveAttribute('data-has-draft', 'true');
  await expect(async () => {
    const a = await bumpedRow.boundingBox();
    const b = await newerRow.boundingBox();
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(b!.y).toBeLessThan(a!.y);
  }).toPass();
});

test('auto-loads older drafts on scroll without a Show more button, and recovers from a page failure via Try again', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  for (let i = 1; i <= 102; i++) {
    const label = String(i).padStart(3, '0');
    await fakeMail.deliverMessage({
      mailbox: 'Drafts',
      from: 'Alice <alice@example.test>',
      to: ['Samira <samira@studio.example>'],
      subject: `Paged draft ${label}`,
      body: `Draft body ${label}`,
      date: hoursAgo((103 - i) / 60),
      flags: ['\\Draft', '\\Seen'],
    });
  }

  const account = await connectSendingAccount(context, origin, fakeMail);
  await triggerSync(page, origin, account.id);
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(102);

  await page.goto('/mail');
  const unifiedNav = page.getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Drafts\b/u }).click();

  const draftsView = page.getByTestId('mail-drafts-view');
  const rows = draftsView.getByTestId('mail-draft-row');
  const listEnd = draftsView.getByTestId('mail-drafts-list-end');

  await expect(draftsView.getByTestId('mail-drafts-count')).toHaveText('102');
  await expect(rows).toHaveCount(50);
  await expect(draftsView.getByRole('button', { name: 'Show more' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more drafts…');

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/mail/drafts/view' && url.searchParams.has('cursor'),
    async (route) => {
      const cursor = route.request().url() ? new URL(route.request().url()).searchParams.get('cursor') : null;
      if (page3Cursor === null) {
        const response = await route.fetch();
        const json = (await response.json()) as { next_cursor?: string | null };
        page3Cursor = json.next_cursor ?? null;
        await route.fulfill({ response });
        return;
      }
      if (cursor === page3Cursor && failPage3) {
        page3FailureCount += 1;
        await route.fulfill({
          status: 500,
          contentType: 'application/problem+json',
          body: '{"title":"Internal Server Error","status":500}',
        });
        return;
      }
      await route.continue().catch(() => {});
    },
  );

  // Scrolling to the end auto-loads page 2 (50 -> 100 rows) with no manual click.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(rows).toHaveCount(100);
  await expect(listEnd).toHaveText('Loading more drafts…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to the end of page 2 triggers page 3, which fails: loaded rows stay intact and no retry loop occurs
  // (QueryClient's default retry: 1 performs 1 initial attempt + 1 retry = 2 failed requests, then stops).
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More drafts could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(100);
  expect(page3FailureCount).toBe(2);

  // Allowing page 3 and clicking Try again loads the remaining 2 drafts and shows end-of-list status.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(102);
  await expect(listEnd).toHaveText('No more drafts');

  const ids = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-row-id')));
  expect(new Set(ids).size).toBe(102);
  await expect(draftsView.getByRole('button', { name: /Paged draft 001/ })).toBeVisible();
});

test('Delete and Backspace in Mail Drafts discard once without double-firing or trashing Inbox mail', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({
    from: 'Rowan Park <rowan@grove.example>',
    to: [fakeMail.username],
    subject: 'Inbox message stays safe',
    body: 'Draft discard keys must never trash this.',
    headers: { 'Message-ID': '<drafts-safe-inbox@grove.example>' },
    date: hoursAgo(1),
  });
  const account = await connectSendingAccount(context, origin, fakeMail);
  await triggerSync(page, origin, account.id);

  await createLocalDraft(page, origin, account.id, 'Draft key one');
  await createLocalDraft(page, origin, account.id, 'Draft key two');
  await createLocalDraft(page, origin, account.id, 'Draft key three');

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.locator('.mail-message-row', { hasText: 'Inbox message stays safe' })).toBeVisible();
  await listPane.locator('.mail-message-row', { hasText: 'Inbox message stays safe' }).click();

  const unifiedNav = page.getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Drafts\b/u }).click();

  const draftsView = page.getByTestId('mail-drafts-view');
  const rows = draftsView.getByTestId('mail-draft-row');
  await expect(rows).toHaveCount(3);

  let discardRequests = 0;
  let mailActionRequests = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/v1/mail/drafts/discard')) {
      discardRequests += 1;
    }
    if (req.method() === 'POST' && req.url().includes('/api/v1/mail/messages/actions')) {
      mailActionRequests += 1;
    }
  });

  // One Delete keypress discards exactly one draft and never triggers mail.trash.
  await page.keyboard.press('j');
  await expect(rows.nth(0)).toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('Delete');
  await expect(rows).toHaveCount(2);
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(2);
  expect(discardRequests).toBe(1);
  expect(mailActionRequests).toBe(0);

  // One Backspace keypress on the newly focused next draft discards exactly once and never triggers mail.trash.
  await expect(rows.nth(0).getByRole('button')).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(rows).toHaveCount(1);
  await expect.poll(async () => (await fetchDraftsView(page, origin)).total_count).toBe(1);
  expect(discardRequests).toBe(2);
  expect(mailActionRequests).toBe(0);

  // Held/repeated Delete and Backspace key events are ignored.
  await page.evaluate(() => {
    for (const key of ['Delete', 'Backspace']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, repeat: true, bubbles: true, cancelable: true }));
    }
  });
  await expect(rows).toHaveCount(1);
  expect(discardRequests).toBe(2);
  expect(mailActionRequests).toBe(0);

  // Inbox message remains completely untouched.
  await unifiedNav.getByRole('button', { name: /^All Inboxes\b/u }).click();
  await expect(listPane.locator('.mail-message-row', { hasText: 'Inbox message stays safe' })).toBeVisible();
});

test.describe('phone full-screen Compose with auto-save draft on Back', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });

  test('renders full-screen page, opens pickers as bottom sheets above Compose, discards blank drafts, and auto-saves on Back with Draft saved Open toast', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await connectSendingAccount(context, origin, fakeMail);
    await page.goto('/mail');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');

    // Open Compose via + New.
    await page.getByTestId('header-new-primary').click();
    const sheet = page.getByTestId('compose-sheet');
    await expect(sheet).toBeVisible();

    // Full-screen phone page: edge to edge, no floating shadow or corner radius.
    const box = (await sheet.boundingBox())!;
    expect(box.x).toBe(0);
    expect(box.y).toBe(0);
    expect(Math.round(box.width)).toBe(390);
    expect(Math.round(box.height)).toBe(800);
    const styles = await sheet.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { boxShadow: cs.boxShadow, borderRadius: cs.borderRadius };
    });
    expect(styles.boxShadow).toBe('none');
    expect(styles.borderRadius).toBe('0px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Top bar holds Back arrow, title, and primary Send; desktop window controls are omitted; Discard stays available.
    const header = sheet.locator('.compose-header');
    await expect(header.getByTestId('compose-back')).toBeVisible();
    await expect(header.getByRole('heading', { name: 'New message' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Minimize' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Expand' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Pop out' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Discard draft', exact: true })).toBeVisible();

    // Blank new draft discards cleanly on Back arrow with no Draft saved toast.
    await header.getByTestId('compose-back').click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Draft saved' })).toHaveCount(0);
    expect((await fetchDraftsView(page, origin)).total_count).toBe(0);

    // Reopen Compose and verify sub-menus & pickers open as full-width bottom sheets above Compose's top layer.
    await page.getByTestId('header-new-primary').click();
    await expect(sheet).toBeVisible();

    // 1. Schedule send / Follow-up bottom sheet
    await sheet.getByTestId('compose-schedule-send').click();
    const scheduleSheet = sheet.locator('dialog.mail-schedule-sheet');
    await expect(scheduleSheet).toBeVisible();
    await expect(scheduleSheet.getByTestId('mail-schedule-sheet-handle')).toBeVisible();
    const scheduleBox = (await scheduleSheet.boundingBox())!;
    expect(Math.round(scheduleBox.width)).toBeGreaterThanOrEqual(388);
    expect(Math.round(scheduleBox.y + scheduleBox.height)).toBeGreaterThanOrEqual(796);
    await page.goBack();
    await expect(scheduleSheet).toBeHidden();
    await expect(sheet).toBeVisible();

    // 2. Insert signature bottom sheet
    await sheet.getByTestId('compose-insert-signature').click();
    const sigMenu = sheet.getByTestId('compose-signature-menu');
    await expect(sigMenu).toBeVisible();
    await expect(sigMenu.getByTestId('compose-signature-menu-handle')).toBeVisible();
    const sigBox = (await sigMenu.boundingBox())!;
    expect(Math.round(sigBox.width)).toBeGreaterThanOrEqual(388);
    expect(Math.round(sigBox.y + sigBox.height)).toBeGreaterThanOrEqual(796);
    await page.goBack();
    await expect(sigMenu).toBeHidden();
    await expect(sheet).toBeVisible();

    // 3. Drive attach bottom sheet
    await sheet.getByTestId('compose-attach-drive').click();
    const driveSheet = page.getByTestId('compose-drive-dialog');
    await expect(driveSheet).toBeVisible();
    await expect(driveSheet.getByTestId('compose-drive-dialog-handle')).toBeVisible();
    const driveBox = (await driveSheet.boundingBox())!;
    expect(Math.round(driveBox.width)).toBeGreaterThanOrEqual(388);
    expect(Math.round(driveBox.y + driveBox.height)).toBeGreaterThanOrEqual(796);
    await page.goBack();
    await expect(driveSheet).toBeHidden();
    await expect(sheet).toBeVisible();

    // 4. Emoji picker bottom sheet
    await sheet.getByTestId('compose-insert-emoji').click();
    const emojiSheet = page.locator('.emoji-picker-popover');
    await expect(emojiSheet).toBeVisible();
    const emojiBox = (await emojiSheet.boundingBox())!;
    expect(Math.round(emojiBox.width)).toBeGreaterThanOrEqual(388);
    expect(Math.round(emojiBox.y + emojiBox.height)).toBeGreaterThanOrEqual(796);
    await page.goBack();
    await expect(emojiSheet).toBeHidden();
    await expect(sheet).toBeVisible();

    // Type a non-blank draft and tap the top-bar Back arrow -> auto-saves without prompting and shows Draft saved + Open toast.
    await sheet.getByLabel('Subject', { exact: true }).fill('Phone back-arrow draft');
    await sheet.getByTestId('compose-body').click();
    await page.keyboard.type('First phone draft line.');
    await sheet.getByTestId('compose-back').click();

    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/mail/);
    const savedToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(savedToast).toBeVisible();
    await expect(savedToast.getByRole('button', { name: 'Open', exact: true })).toBeVisible();

    // Tapping Open reopens that exact saved draft.
    await savedToast.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Phone back-arrow draft');
    await expect(sheet.getByTestId('compose-body')).toContainText('First phone draft line.');

    // Edit and leave an uncommitted recipient in To, then trigger browser/Android Back (page.goBack()).
    await sheet.getByLabel('Subject', { exact: true }).fill('Phone history-back draft');
    await sheet.getByLabel('To', { exact: true }).fill('samira@studio.example');
    await page.goBack();

    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/mail/);
    const historyToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(historyToast).toBeVisible();
    await historyToast.getByRole('button', { name: 'Open', exact: true }).click();

    await expect(sheet).toBeVisible();
    await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Phone history-back draft');
    await expect(sheet.locator('.compose-chip')).toContainText('samira@studio.example');
  });

  test('handles direct /compose/$draftId and /mail/compose?mailto=... visits on phone cleanly without Back loops', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    const account = await connectSendingAccount(context, origin, fakeMail);
    const directDraft = await createLocalDraft(page, origin, account.id, 'Direct phone draft', '<p>Started elsewhere</p>');
    const directDraft2 = await createLocalDraft(page, origin, account.id, 'Direct back-arrow draft', '<p>Second draft</p>');

    // 1a. Visit /drive first, then direct /compose/$draftId on phone: Back saves & replaces /compose/$draftId with /mail,
    // and pressing Back a second time returns to /drive instead of looping back into /compose/$draftId.
    await page.goto('/drive');
    await expect(page).toHaveURL(/\/drive/);
    await page.goto(`/compose/${directDraft.id}`);
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    const sheet = page.getByTestId('compose-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Direct phone draft');
    await expect(sheet.getByRole('button', { name: 'Minimize' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Expand' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Pop out' })).toHaveCount(0);

    await sheet.getByLabel('Subject', { exact: true }).fill('Direct phone draft updated');
    await page.goBack();

    await expect(page).toHaveURL(/\/mail/);
    await expect(sheet).toHaveCount(0);
    const directToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(directToast).toBeVisible();

    // Pressing Back again must leave /mail to /drive and NEVER reopen /compose/$draftId.
    await page.goBack();
    await expect(page).toHaveURL(/\/drive/);
    await expect(sheet).toHaveCount(0);

    // 1b. Same guarantee when leaving /compose/$draftId via the top-bar Back arrow:
    // saves draft, replaces /compose/$draftId with /mail, shows Draft saved + Open toast, and second Back returns to /drive.
    await page.goto(`/compose/${directDraft2.id}`);
    await expect(sheet).toBeVisible();
    await sheet.getByLabel('Subject', { exact: true }).fill('Direct back-arrow updated');
    await sheet.getByTestId('compose-back').click();

    await expect(page).toHaveURL(/\/mail/);
    await expect(sheet).toHaveCount(0);
    const arrowToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(arrowToast).toBeVisible();
    await arrowToast.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Direct back-arrow updated');
    await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
    await expect(sheet).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(/\/drive/);
    await expect(sheet).toHaveCount(0);

    // 2. Direct /mail/compose?mailto=... visit on phone redirects to /mail with full-screen Compose and working Back auto-save.
    const mailto = encodeURIComponent('mailto:samira@studio.example?subject=Phone%20Mailto');
    await page.goto(`/mail/compose?mailto=${mailto}`);
    await expect(page).toHaveURL(/\/mail$/);
    await expect(sheet).toBeVisible();
    await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Phone Mailto');
    await expect(sheet.locator('.compose-chip')).toContainText('samira@studio.example');

    await page.goBack();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/mail$/);
    const mailtoToast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(mailtoToast).toBeVisible();
    await mailtoToast.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Phone Mailto');
  });
});

test.describe('landscape touch phone full-screen Compose', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 844, height: 390 } });

  test('keeps the editor spacious and typable in a scrollable form and auto-saves on Back', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await connectSendingAccount(context, origin, fakeMail);
    await page.goto('/mail');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');

    await page.getByTestId('header-new-primary').click();
    const sheet = page.getByTestId('compose-sheet');
    await expect(sheet).toBeVisible();

    const box = (await sheet.boundingBox())!;
    expect(Math.round(box.width)).toBe(844);
    expect(Math.round(box.height)).toBe(390);
    await expect(sheet.getByRole('button', { name: 'Minimize' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Expand' })).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Pop out' })).toHaveCount(0);

    // Editor stays generous (>= 120px tall) and typable inside the scrollable form column.
    const body = sheet.getByTestId('compose-body');
    await body.scrollIntoViewIfNeeded();
    const bodyBox = (await body.boundingBox())!;
    expect(bodyBox.height).toBeGreaterThanOrEqual(120);
    await body.click();
    await page.keyboard.type('Written comfortably on a sideways phone.');
    await expect(body).toContainText('Written comfortably on a sideways phone.');

    await page.goBack();
    await expect(sheet).toHaveCount(0);
    const toast = page.locator('[data-testid="toast"]:not([data-ending-style])').filter({ hasText: 'Draft saved' });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('compose-body')).toContainText('Written comfortably on a sideways phone.');
  });
});
