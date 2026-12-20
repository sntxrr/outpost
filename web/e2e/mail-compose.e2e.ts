import type { Page } from '@playwright/test';
import {
  addRecipient,
  admin,
  connectLocalBridgeMailAccount,
  connectSendingAccount,
  expect,
  setPreferences,
  test,
  type FakeMailServer,
} from './instance';

test.use({ preSeedAdmin: true });

type Draft = { id: string; subject: string; to: { address: string; name?: string }[]; body_html: string };

async function drafts(page: Page): Promise<Draft[]> {
  const response = await page.request.get('/api/v1/mail/drafts');
  await expect(response).toBeOK();
  return (await response.json() as { items: Draft[] }).items;
}

// The one message the fake SMTP server received.
async function onlySent(fakeMail: FakeMailServer) {
  const messages = await fakeMail.smtpMessages();
  expect(messages).toHaveLength(1);
  return messages[0]!;
}

test('writes a rich-text message with the C shortcut and sends it through SMTP', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('compose-from')).toHaveText(/<alice@example\.test>$/u);

  // Cc and Bcc stay hidden until asked for.
  await expect(sheet.getByLabel('Cc', { exact: true })).toHaveCount(0);
  await addRecipient(sheet, 'Samira Chen <samira@studio.example>');
  await sheet.getByRole('button', { name: 'Bcc', exact: true }).click();
  await addRecipient(sheet, 'hidden@example.test', 'Bcc');
  await sheet.getByLabel('Subject', { exact: true }).fill('Cabin checklist');

  // Markdown input rules format as you type; there is no raw mode.
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Bring the **lantern** please');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- rope');
  await expect(body.locator('strong')).toHaveText('lantern');
  await expect(body.locator('ul li')).toHaveText('rope');

  // The sheet stays open, with what was typed, on another pillar.
  await page.getByTestId('nav-drive').click();
  await expect(page.getByRole('heading', { name: 'Drive', level: 1, exact: true })).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Cabin checklist');
  await page.getByTestId('nav-mail').click();

  // Minimize hides the form and stores the draft.
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(sheet.getByLabel('Subject', { exact: true })).toBeHidden();
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject)).toEqual(['Cabin checklist']);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');

  await body.click();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  // What the SMTP server received: both recipients on the envelope, Bcc kept
  // out of the headers, and an HTML part beside a plain-text one.
  const sent = await onlySent(fakeMail);
  expect(sent.from).toBe('alice@example.test');
  expect(sent.to.sort()).toEqual(['hidden@example.test', 'samira@studio.example']);
  expect(sent.data).toContain('Subject: Cabin checklist');
  expect(sent.data).toMatch(/^To: "?Samira Chen"? <samira@studio\.example>/mu);
  expect(sent.data).not.toContain('hidden@example.test');
  expect(sent.data).toContain('multipart/alternative');
  expect(sent.data).toContain('Bring the lantern please');
  expect(sent.data).toMatch(/<strong>lantern<\/strong>/u);
  expect(await drafts(page)).toEqual([]);
});

test('keeps one draft open at a time, discards a draft, and checks recipients before sending', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  const sheet = page.getByTestId('compose-sheet');

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await sheet.getByLabel('Subject', { exact: true }).fill('First idea');

  // Starting another message stores the open one first.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('');
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject)).toEqual(['First idea']);

  // Recipients are checked before anything is sent.
  await sheet.getByLabel('Subject', { exact: true }).fill('Second idea');
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet.locator('.compose-status')).toHaveText('Add at least one recipient.');
  await addRecipient(sheet, 'not-an-address');
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet.locator('.compose-status')).toHaveText('not-an-address is not an email address.');

  // Close stores it; Discard deletes it.
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject).sort()).toEqual(['First idea', 'Second idea']);

  await page.keyboard.press('c');
  await sheet.getByLabel('Subject', { exact: true }).fill('Throwaway');
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect.poll(async () => (await drafts(page)).length).toBe(3);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject).sort()).toEqual(['First idea', 'Second idea']);
  expect(await fakeMail.smtpMessages()).toEqual([]);
});

test('pops a draft out into its own window and sends it from there', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  const sheet = page.getByTestId('compose-sheet');

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await addRecipient(sheet, 'devon@workshop.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Popped out');

  const opened = context.waitForEvent('page');
  await sheet.getByRole('button', { name: 'Pop out', exact: true }).click();
  const popup = await opened;
  await expect(sheet).toHaveCount(0);
  await expect(popup).toHaveURL(/\/compose\/drf_/u);

  const windowSheet = popup.getByTestId('compose-sheet');
  await expect(windowSheet.getByLabel('Subject', { exact: true })).toHaveValue('Popped out');
  await expect(windowSheet.getByRole('list', { name: 'To recipients' })).toContainText('devon@workshop.example');
  await windowSheet.getByTestId('compose-body').click();
  await popup.keyboard.type('Sent from its own window.');

  const closed = popup.waitForEvent('close');
  await windowSheet.getByRole('button', { name: /^Send/ }).click();
  await closed;

  // The tab that opened it hears about the send.
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  const sent = await onlySent(fakeMail);
  expect(sent.to).toEqual(['devon@workshop.example']);
  expect(sent.data).toContain('Sent from its own window.');
  expect(await drafts(page)).toEqual([]);
});

test('holds a sent message for the Undo delay, and Undo brings it back as the draft', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  // The longest delay, set in Settings, so Undo is always pressed before the
  // message leaves.
  await page.goto('/settings/mail');
  const delay = page.getByRole('combobox', { name: 'Undo Send', exact: true });
  await expect(delay).toHaveValue('0');
  const saved = page.waitForResponse((response) => response.url().endsWith('/api/v1/me/preferences')
    && response.request().method() === 'PATCH' && response.ok());
  await delay.selectOption('30');
  await saved;
  await page.goto('/mail');
  const sheet = page.getByTestId('compose-sheet');
  const notice = page.getByTestId('compose-notice');

  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await addRecipient(sheet, 'devon@workshop.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Second thoughts');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Maybe not yet.');
  await sheet.getByRole('button', { name: /^Send/ }).click();

  // The composer closes at once; the toast counts down with Undo.
  await expect(sheet).toHaveCount(0);
  await expect(notice).toContainText(/Sending in \d+s/u);
  await expect(page.getByTestId('mail-outbox-nav')).toBeVisible();
  await notice.getByTestId('send-undo').click();

  // Undo reopens the same message, and nothing reached the mail server.
  await expect(notice).toHaveCount(0);
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Second thoughts');
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('devon@workshop.example');
  await expect(sheet.getByTestId('compose-body')).toContainText('Maybe not yet.');
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);
  expect((await drafts(page)).map(({ subject }) => subject)).toEqual(['Second thoughts']);
  expect(await fakeMail.smtpMessages()).toEqual([]);

  // Send now skips the rest of the delay.
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await notice.getByTestId('send-now').click();
  await expect(notice).toContainText('Message sent');
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);
  const sent = await onlySent(fakeMail);
  expect(sent.to).toEqual(['devon@workshop.example']);
  expect(sent.data).toContain('Maybe not yet.');
  expect(await drafts(page)).toEqual([]);
});

test('focuses To from every compose entry point, styles Send like + New, and blurs behind expanded compose', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  const sheet = page.getByTestId('compose-sheet');
  const toInput = sheet.getByRole('combobox', { name: 'To', exact: true });

  // 1) Keyboard shortcut `c` focuses To.
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await expect(toInput).toBeFocused();

  // Send button has no inline shortcut hint, carries the shortcut in its tooltip,
  // and rounds all four outer corners of the split control like + New.
  const sendButton = sheet.getByRole('button', { name: 'Send', exact: true });
  const scheduleToggle = sheet.getByTestId('compose-schedule-send');
  await expect(sendButton).toHaveText('Send');
  await expect(sendButton.locator('kbd')).toHaveCount(0);
  await expect(sendButton).toHaveAttribute('title', /^Send \((?:⌘↵|Ctrl\+Enter)\)$/u);

  const headerNewRadii = await page.getByTestId('header-new-primary').evaluate((el) => {
    const s = getComputedStyle(el);
    return { tl: s.borderTopLeftRadius, bl: s.borderBottomLeftRadius };
  });
  const sendRadii = await sendButton.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      tl: s.borderTopLeftRadius,
      bl: s.borderBottomLeftRadius,
      tr: s.borderTopRightRadius,
      br: s.borderBottomRightRadius,
    };
  });
  const toggleRadii = await scheduleToggle.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      tl: s.borderTopLeftRadius,
      bl: s.borderBottomLeftRadius,
      tr: s.borderTopRightRadius,
      br: s.borderBottomRightRadius,
    };
  });
  expect(parseFloat(sendRadii.tl)).toBeGreaterThan(0);
  expect(sendRadii.tl).toBe(headerNewRadii.tl);
  expect(sendRadii.bl).toBe(headerNewRadii.bl);
  expect(sendRadii.tr).toBe('0px');
  expect(sendRadii.br).toBe('0px');
  expect(toggleRadii.tl).toBe('0px');
  expect(toggleRadii.bl).toBe('0px');
  expect(toggleRadii.tr).toBe(sendRadii.tl);
  expect(toggleRadii.br).toBe(sendRadii.bl);

  // Backdrop is transparent and unblurred while docked, dimmed and blurred while expanded.
  const backdropStyle = () => sheet.evaluate((el) => {
    const s = getComputedStyle(el, '::backdrop');
    return { bg: s.backgroundColor, filter: s.backdropFilter };
  });
  const dockedBackdrop = await backdropStyle();
  expect(dockedBackdrop.bg).toBe('rgba(0, 0, 0, 0)');
  expect(dockedBackdrop.filter).toBe('none');

  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  const expandedBackdrop = await backdropStyle();
  expect(expandedBackdrop.bg).not.toBe('rgba(0, 0, 0, 0)');
  expect(expandedBackdrop.filter).toContain('blur(');

  await sheet.getByRole('button', { name: 'Shrink', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  const shrunkBackdrop = await backdropStyle();
  expect(shrunkBackdrop.bg).toBe('rgba(0, 0, 0, 0)');
  expect(shrunkBackdrop.filter).toBe('none');

  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // 2) Workspace header Compose button focuses To, and Escape on untouched returns focus to it.
  const composeBtn = page.getByTestId('header-new-primary');
  await composeBtn.click();
  await expect(sheet).toBeVisible();
  await expect(toInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(composeBtn).toBeFocused();

  // 3) + New dropdown menu -> Compose from Mail focuses To.
  await page.getByTestId('header-new-chevron').click();
  await page.getByTestId('header-new-item-mail.compose').click();
  await expect(sheet).toBeVisible();
  await expect(toInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // 4) + New dropdown menu -> Compose from another pillar (Drive) focuses To.
  await page.getByTestId('nav-drive').click();
  await expect(page.getByRole('heading', { name: 'Drive', level: 1, exact: true })).toBeVisible();
  await page.getByTestId('header-new-chevron').click();
  await page.getByTestId('header-new-item-mail.compose').click();
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(/\/mail/u);
  await expect(toInput).toBeFocused();

  // 5) Opening a new Compose while one is already open focuses To on the new sheet.
  await sheet.getByLabel('Subject', { exact: true }).fill('Save first');
  await page.getByTestId('header-new-primary').click();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('');
  await expect(toInput).toBeFocused();
});

test('Escape closes untouched drafts without saving, minimises edited/reopened/reply/forward, and closes pickers first', async ({ page, context, origin, fakeMail }) => {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Trailhead plan',
    body: 'Meet at 7am.',
    headers: { 'Message-ID': '<trail-1@studio.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  const sheet = page.getByTestId('compose-sheet');
  const toInput = sheet.getByRole('combobox', { name: 'To', exact: true });

  // Track draft creation calls to confirm untouched Escape saves nothing.
  let draftPosts = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/v1/mail/drafts')) draftPosts += 1;
  });

  // 1) Untouched new message (docked) closes without saving anything.
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await expect(toInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  expect(draftPosts).toBe(0);
  expect(await drafts(page)).toEqual([]);

  // 2) Untouched new message (expanded) also closes without saving anything.
  await page.keyboard.press('c');
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  expect(draftPosts).toBe(0);
  expect(await drafts(page)).toEqual([]);

  // 3) Escape inside the recipient suggestion list closes ONLY the list;
  //    a second Escape minimises because text was typed in To.
  await page.keyboard.press('c');
  await expect(toInput).toBeFocused();
  await toInput.fill('sam');
  const suggestions = page.getByRole('listbox', { name: 'To suggestions' });
  await expect(suggestions).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(suggestions).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(toInput).toHaveValue('sam');

  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('sam');
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 4) Escape inside the Schedule send menu and Drive picker closes ONLY that picker.
  await page.keyboard.press('c');
  await sheet.getByTestId('compose-schedule-send').click();
  const scheduleMenu = page.getByRole('menu', { name: 'Schedule send' });
  await expect(scheduleMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(scheduleMenu).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');

  await sheet.getByTestId('compose-attach-drive').click();
  const driveDialog = page.getByTestId('compose-drive-dialog');
  await expect(driveDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(driveDialog).toBeHidden();
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');

  // 5) Edited new message (typed in body) minimises on Escape and saves the draft.
  await sheet.getByLabel('Subject', { exact: true }).fill('Packing list');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Headlamp and map.');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await expect.poll(async () => (await drafts(page)).map(({ subject }) => subject)).toEqual(['Packing list']);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 6) Reopened draft ALWAYS minimises on Escape even when untouched after reopening.
  const unifiedNav = page.getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Drafts/u }).click();
  await page.getByTestId('mail-drafts-view').getByRole('button', { name: /Packing list/ }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await sheet.getByLabel('Subject', { exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 7) Reply and Forward ALWAYS minimise on Escape even when untouched.
  await unifiedNav.getByRole('button', { name: /^All Inboxes/u }).click();
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Trailhead plan/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading).toContainText('Meet at 7am.');

  await reading.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  // Restoring while the conversation is still on screen puts the reply back inline.
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await reading.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(toInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 8) Entry point with a prefilled recipient ("Write email") still focuses To.
  await reading.getByRole('button', { name: /^to me/ }).click();
  await page.getByTestId('mail-message-details').getByRole('button', { name: 'Samira Chen <samira@studio.example>', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Write email' }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('samira@studio.example');
  await expect(toInput).toBeFocused();
});

test('opens Compose pre-filled from a mailto: link, drops unsafe fields, clears the URL, and preserves it across sign-in', async ({ page, context, origin, fakeMail }) => {
  const account = await connectSendingAccount(context, origin, fakeMail);
  const sheet = page.getByTestId('compose-sheet');
  const toInput = sheet.getByRole('combobox', { name: 'To', exact: true });

  // 1) Signed-in mailto: with To, Cc, Bcc, Subject, Body, literal +, HTML text, and unsafe fields.
  const mailtoURI =
    'mailto:samira+notes@studio.example,injected@evil.example%0d%0aBcc:leak@evil.example' +
    '?cc=carol@studio.example&bcc=hidden@example.test' +
    '&subject=Trail%20plan%20C%2B%2B' +
    '&body=Bring%20%3Cb%3Ewater%3C%2Fb%3E%0ASee%20you%20at%207.' +
    '&from=spoof@evil.example&attach=/etc/passwd&reply-to=evil@evil.example';
  await page.goto(`/mail/compose?mailto=${encodeURIComponent(mailtoURI)}`);

  // Handler query parameter is cleared from the address bar.
  await expect(page).toHaveURL(origin + '/mail');
  await expect(sheet).toBeVisible();
  await expect(toInput).toBeFocused();
  await expect(sheet.getByTestId('compose-from')).toHaveText(/<alice@example\.test>$/u);

  const toList = sheet.getByRole('list', { name: 'To recipients', exact: true });
  await expect(toList).toContainText('samira+notes@studio.example');
  await expect(toList).not.toContainText('injected@evil.example');
  await expect(toList).not.toContainText('leak@evil.example');
  await expect(sheet.getByRole('list', { name: 'Cc recipients', exact: true })).toContainText('carol@studio.example');
  await expect(sheet.getByRole('list', { name: 'Bcc recipients', exact: true })).toContainText('hidden@example.test');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Trail plan C++');

  const body = sheet.getByTestId('compose-body');
  await expect(body).toContainText('Bring <b>water</b>');
  await expect(body).toContainText('See you at 7.');
  await expect(body.locator('b, strong')).toHaveCount(0);

  // Sending works with the pre-filled recipients and drops unsafe fields.
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  const sent = await onlySent(fakeMail);
  expect(sent.from).toBe('alice@example.test');
  expect(sent.to.sort()).toEqual(['carol@studio.example', 'hidden@example.test', 'samira+notes@studio.example']);
  expect(sent.data).toContain('Subject: Trail plan C++');
  expect(sent.data).not.toContain('spoof@evil.example');
  expect(sent.data).not.toContain('/etc/passwd');

  // 2) Reloading /mail does not re-open the composer.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await expect(sheet).toHaveCount(0);

  // 3) Non-mailto scheme is rejected cleanly and clears the URL.
  await page.goto(`/mail/compose?mailto=${encodeURIComponent('javascript:alert(1)')}`);
  await expect(page).toHaveURL(origin + '/mail');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByText('That link is not a valid email link.')).toBeVisible();

  // 4) Signed-out mailto: link preserves the URL through login and opens Compose after sign-in.
  await context.clearCookies();
  const signedOutMailto = 'mailto:devon+trip@workshop.example?subject=After%20login&body=Preserved%20body';
  await page.goto(`/mail/compose?mailto=${encodeURIComponent(signedOutMailto)}`);
  await expect(page).toHaveURL(/\/login\?next=/u);

  await page.getByLabel('Email or username').fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page).toHaveURL(origin + '/mail');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('devon+trip@workshop.example');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('After login');
  await expect(sheet.getByTestId('compose-body')).toContainText('Preserved body');

  // Reloading after sign-in does not re-open Compose either.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await expect(sheet).toHaveCount(0);

  // 5) Plain-text-default account receives the mailto: body in the plain-text textarea,
  //    and clearing it leaves the draft blank so Escape closes without saving.
  const plainPatch = await context.request.patch(`${origin}/api/v1/mail/accounts/${account.id}`, {
    headers: { Origin: origin },
    data: { plain_text_default: true },
  });
  expect(plainPatch.ok()).toBe(true);

  await page.goto(`/mail/compose?mailto=${encodeURIComponent('mailto:?body=Plain%20line%201%0APlain%20line%202')}`);
  await expect(page).toHaveURL(origin + '/mail');
  await expect(sheet).toBeVisible();
  const plainBody = sheet.getByTestId('compose-plain-body');
  await expect(plainBody).toHaveValue('Plain line 1\nPlain line 2');
  await plainBody.fill('');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test('opens on the startup inbox, preserves session views, and resolves default From for new mail, mailto:, replies and drafts', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.addAccount('work@example.test', 'work-pw', ['INBOX', 'Sent', 'Drafts']);
  await fakeMail.addAccount('archive@example.test', 'archive-pw', ['INBOX']);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Personal weekend hike',
    body: 'See you Saturday.',
    headers: { 'Message-ID': '<personal-hike@studio.example>' },
  });
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Ops <ops@company.example>',
    to: ['Work <work@example.test>'],
    subject: 'Work deploy window',
    body: 'Deploying at noon.',
    headers: { 'Message-ID': '<work-deploy@company.example>' },
  });
  await fakeMail.deliverMessage({
    username: 'archive@example.test',
    from: 'News <news@archive.example>',
    to: ['Archive <archive@example.test>'],
    subject: 'Archive monthly digest',
    body: 'Monthly summary.',
    headers: { 'Message-ID': '<archive-digest@archive.example>' },
  });

  const personal = await connectSendingAccount(context, origin, fakeMail);
  const work = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-pw',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  // Receive-only account (no SMTP).
  const archive = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Archive',
    email: 'archive@example.test',
    username: 'archive@example.test',
    password: 'archive-pw',
  });

  const identitiesResp = await context.request.get(`${origin}/api/v1/mail/identities`);
  expect(identitiesResp.ok()).toBe(true);
  const allIdentities = ((await identitiesResp.json()) as { items: { id: string; account_id: string; email: string }[] }).items;
  const personalIdentity = allIdentities.find((i) => i.account_id === personal.id)!;
  const workIdentity = allIdentities.find((i) => i.account_id === work.id)!;

  // 1) Set Startup inbox to Work.
  await setPreferences(context, origin, { mail_startup_account_id: work.id });

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const accountsNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const unifiedNav = sidebar.getByRole('navigation', { name: 'Unified views' });
  const listPane = page.getByTestId('mail-list-pane');
  const workGroup = accountsNav.locator(`.mail-account-group[data-account-id="${work.id}"]`);
  const personalGroup = accountsNav.locator(`.mail-account-group[data-account-id="${personal.id}"]`);
  const archiveGroup = accountsNav.locator(`.mail-account-group[data-account-id="${archive.id}"]`);

  // Fresh arrival opens on Work's Inbox.
  await expect(workGroup.getByRole('button', { name: /^Inbox\b/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('button', { name: /Work deploy window/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Personal weekend hike/ })).toHaveCount(0);

  // Picking another view in Mail is preserved across Mail -> Drive -> Mail within the session.
  await personalGroup.locator('> .mail-account-toggle').click();
  await personalGroup.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(personalGroup.getByRole('button', { name: /^Inbox\b/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('button', { name: /Personal weekend hike/ })).toBeVisible();

  await page.getByTestId('nav-drive').click();
  await expect(page.getByRole('heading', { name: 'Drive', level: 1, exact: true })).toBeVisible();
  await page.getByTestId('nav-mail').click();
  await expect(personalGroup.getByRole('button', { name: /^Inbox\b/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('button', { name: /Personal weekend hike/ })).toBeVisible();

  // New messages default From to the startup account (Work), even while viewing Personal's Inbox.
  const sheet = page.getByTestId('compose-sheet');
  const fromSelect = sheet.getByTestId('compose-from');
  await page.getByTestId('header-new-primary').click();
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // Keyboard shortcut `c` also defaults From to Work.
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);

  // Save a draft explicitly under Personal, close it, and verify reopening keeps Personal as From.
  await fromSelect.selectOption(personalIdentity.id);
  await sheet.getByLabel('Subject', { exact: true }).fill('Personal draft subject');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).map((d) => d.subject)).toEqual(['Personal draft subject']);

  await unifiedNav.getByRole('button', { name: /^Drafts\b/ }).click();
  await page.getByTestId('mail-drafts-view').getByRole('button', { name: /Personal draft subject/ }).click();
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(personalIdentity.id);
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // Replies keep the account that received the message (Personal), not the startup account (Work).
  const personalCollapsed = personalGroup.locator('> .mail-account-toggle[aria-expanded="false"]');
  if ((await personalCollapsed.count()) > 0) await personalCollapsed.click();
  await personalGroup.getByRole('button', { name: /^Inbox\b/ }).click();
  await listPane.getByRole('button', { name: /Personal weekend hike/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading).toContainText('See you Saturday.');
  await reading.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'From / Subject' }).click();
  await expect(fromSelect).toHaveValue(personalIdentity.id);
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // Fresh reload returns to the configured startup inbox (Work).
  await page.reload();
  await expect(workGroup.getByRole('button', { name: /^Inbox\b/ })).toHaveAttribute('aria-current', 'page');

  // 2) mailto: links honor the startup account as default From and send through it.
  await page.goto(`/mail/compose?mailto=${encodeURIComponent('mailto:devon@workshop.example?subject=Mailto%20startup%20from')}`);
  await expect(page).toHaveURL(origin + '/mail');
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);
  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sentMailto] = await fakeMail.smtpMessages();
  expect(sentMailto!.from).toBe('work@example.test');

  // 3) Startup inbox set to receive-only Archive:
  //    Reorder accounts to [Archive, Work, Personal] so Work is the first sendable account.
  const reorderResp = await context.request.put(`${origin}/api/v1/mail/accounts/order`, {
    headers: { Origin: origin },
    data: { account_ids: [archive.id, work.id, personal.id] },
  });
  expect(reorderResp.ok()).toBe(true);
  await setPreferences(context, origin, { mail_startup_account_id: archive.id });

  await page.goto('/mail');
  await expect(archiveGroup.getByRole('button', { name: /^Inbox\b/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('button', { name: /Archive monthly digest/ })).toBeVisible();

  // Compose falls back quietly to the first sendable account in the chosen order (Work).
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // mailto: also falls back to Work when startup account cannot send.
  await page.goto(`/mail/compose?mailto=${encodeURIComponent('mailto:devon@workshop.example?subject=Fallback%20order')}`);
  await expect(page).toHaveURL(origin + '/mail');
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 4) Startup inbox cleared to All Inboxes (""): opens All Inboxes and picks first sendable account in order (Work).
  await setPreferences(context, origin, { mail_startup_account_id: '' });
  await page.goto('/mail');
  await expect(unifiedNav.getByRole('button', { name: /^All Inboxes\b/ })).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);

  // Reordering accounts while Compose is open does not silently switch From on the open draft.
  const orderUpdated = page.waitForResponse((r) =>
    r.url().includes('/api/v1/mail/accounts/order') && r.request().method() === 'PUT' && r.ok(),
  );
  const workToggle = workGroup.locator('> .mail-account-toggle');
  await workToggle.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await orderUpdated;
  await expect(accountsNav.locator('.mail-account-label > span')).toHaveText(['Archive', 'Personal', 'Work']);
  await expect(fromSelect).toHaveValue(workIdentity.id);
  await sheet.getByRole('combobox', { name: 'To', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // Restoring [Archive, Work, Personal] order for the next step.
  const restoreOrder = await context.request.put(`${origin}/api/v1/mail/accounts/order`, {
    headers: { Origin: origin },
    data: { account_ids: [archive.id, work.id, personal.id] },
  });
  expect(restoreOrder.ok()).toBe(true);

  // 5) Saved startup account deleted: Mail falls back quietly to All Inboxes without error.
  await setPreferences(context, origin, { mail_startup_account_id: archive.id });
  const archiveResp = await context.request.get(`${origin}/api/v1/mail/accounts/${archive.id}`);
  expect(archiveResp.ok()).toBe(true);
  const archiveData = (await archiveResp.json()) as { etag: string };
  const deleteArchive = await context.request.delete(`${origin}/api/v1/mail/accounts/${archive.id}`, {
    headers: { Origin: origin, 'If-Match': archiveData.etag },
  });
  expect(deleteArchive.ok()).toBe(true);

  await page.goto('/mail');
  await expect(unifiedNav.getByRole('button', { name: /^All Inboxes\b/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('button', { name: /Work deploy window/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Personal weekend hike/ })).toBeVisible();
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await expect(fromSelect).toHaveValue(workIdentity.id);
});

test('discards blank signature-only new drafts on Escape, Close, flush, and pop-out close while preserving edited, reopened, and reply/forward drafts', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Signature check',
    body: 'Checking signature drafts.',
    headers: { 'Message-ID': '<sig-check-1@studio.example>' },
  });
  const account = await connectSendingAccount(context, origin, fakeMail);

  const sigResp = await context.request.post(`${origin}/api/v1/mail/signatures`, {
    headers: { Origin: origin },
    data: { name: 'Alice Default', body_html: '<p>Best,<br>Alice</p>' },
  });
  await expect(sigResp).toBeOK();
  const createdSig = (await sigResp.json()) as { id: string };

  const identitiesResp = await context.request.get(`${origin}/api/v1/mail/identities`);
  await expect(identitiesResp).toBeOK();
  const primary = ((await identitiesResp.json()) as { items: { id: string; account_id: string; etag: string }[] }).items
    .find((item) => item.account_id === account.id)!;
  const sigPatch = await context.request.patch(`${origin}/api/v1/mail/identities/${primary.id}`, {
    headers: { Origin: origin, 'If-Match': primary.etag },
    data: {
      new_signature_id: createdSig.id,
      reply_signature_id: createdSig.id,
    },
  });
  await expect(sigPatch).toBeOK();

  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  const sheet = page.getByTestId('compose-sheet');
  const toInput = sheet.getByRole('combobox', { name: 'To', exact: true });
  const body = sheet.getByTestId('compose-body');
  const signature = body.locator('[data-signature]');
  const subjectInput = sheet.getByLabel('Subject', { exact: true });
  const status = sheet.locator('.compose-status');

  // 1) Brand new signature-only draft closes cleanly on Escape and Close without saving.
  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  await expect(toInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  expect(await drafts(page)).toEqual([]);

  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect(await drafts(page)).toEqual([]);

  // 2) Autosaved-then-cleared signature-only new draft is discarded on Escape.
  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  await subjectInput.fill('Temporary autosaved subject');
  await expect(status).toHaveText('Saved');
  await expect.poll(async () => (await drafts(page)).length).toBe(1);
  await subjectInput.fill('');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).length).toBe(0);

  // 3) Autosaved-then-cleared signature-only new draft (body typed then deleted) is discarded on Close (X).
  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  await body.locator('p').first().click();
  await page.keyboard.type('Short note');
  await expect(status).toHaveText('Saved');
  await expect.poll(async () => (await drafts(page)).length).toBe(1);
  for (let i = 0; i < 'Short note'.length; i += 1) {
    await page.keyboard.press('Backspace');
  }
  await expect(signature).toContainText('Alice');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).length).toBe(0);

  // 4) Stored-then-cleared signature-only new draft is discarded on outgoing composer flush.
  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  await subjectInput.fill('Flush target');
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect.poll(async () => (await drafts(page)).map((d) => d.subject)).toEqual(['Flush target']);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await subjectInput.fill('');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet).toBeVisible();
  await expect(signature).toContainText('Alice');
  await expect.poll(async () => (await drafts(page)).length).toBe(0);

  // 5) Pop-out window close (both in-page Close and browser window close) discards a blank signature-only new draft,
  //    and strips ?new=1 from the URL after first read.
  const popupPromise = context.waitForEvent('page');
  await sheet.getByRole('button', { name: 'Pop out', exact: true }).click();
  const popup = await popupPromise;
  await expect(sheet).toHaveCount(0);
  const popupSheet = popup.getByTestId('compose-sheet');
  await expect(popupSheet.getByTestId('compose-body').locator('[data-signature]')).toContainText('Alice');
  await expect(popup).toHaveURL(/\/compose\/drf_[^?]+$/u);
  await expect.poll(async () => (await drafts(page)).length).toBe(1);
  const popupClosed = popup.waitForEvent('close');
  await popupSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await popupClosed;
  await expect.poll(async () => (await drafts(page)).length).toBe(0);

  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  const popup2Promise = context.waitForEvent('page');
  await sheet.getByRole('button', { name: 'Pop out', exact: true }).click();
  const popup2 = await popup2Promise;
  await expect(sheet).toHaveCount(0);
  await expect(popup2.getByTestId('compose-sheet').getByTestId('compose-body').locator('[data-signature]')).toContainText('Alice');
  await expect.poll(async () => (await drafts(page)).length).toBe(1);
  await popup2.close();
  await expect.poll(async () => (await drafts(page)).length).toBe(0);

  // 6) Editing the signature itself counts as content: Escape minimizes and preserves it.
  await page.keyboard.press('c');
  await expect(signature).toContainText('Alice');
  await signature.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await expect.poll(async () => (await drafts(page)).length).toBe(1);
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => (await drafts(page)).length).toBe(1);

  // 7) Reopened draft (even when cleared to untouched signature) is never silently discarded on Escape, Close, or pop-out close.
  const unifiedNav = page.getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Drafts/u }).click();
  await page.getByTestId('mail-drafts-view').getByTestId('mail-draft-row').first().getByRole('button').click();
  await expect(sheet).toBeVisible();
  await signature.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();

  const reopenedPopupPromise = context.waitForEvent('page');
  await sheet.getByRole('button', { name: 'Pop out', exact: true }).click();
  const reopenedPopup = await reopenedPopupPromise;
  await expect(sheet).toHaveCount(0);
  const reopenedPopupSheet = reopenedPopup.getByTestId('compose-sheet');
  await expect(reopenedPopupSheet.getByTestId('compose-body').locator('[data-signature]')).toContainText('Alice');
  const reopenedPopupClosed = reopenedPopup.waitForEvent('close');
  await reopenedPopupSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await reopenedPopupClosed;
  await expect.poll(async () => (await drafts(page)).length).toBe(1);

  // 8) Replies and forwards with auto-inserted signature still minimize on Escape.
  await unifiedNav.getByRole('button', { name: /^All Inboxes/u }).click();
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Signature check/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading).toContainText('Checking signature drafts.');

  await reading.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(signature).toContainText('Alice');
  await expect(body).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await reading.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(signature).toContainText('Alice');
  await expect(toInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);
});

test('inserts emojis via picker and :shortcode: autocomplete in rich-text, plain-text, and Settings signature editor with Escape priority and code exclusion', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();

  const body = sheet.getByTestId('compose-body');
  const pickerButton = sheet.getByTestId('compose-insert-emoji');
  const pickerPopover = page.getByTestId('emoji-picker-popover');
  const shortcodeMenu = page.getByTestId('emoji-shortcode-menu');

  // 1) Rich-text toolbar emoji picker opens above docked compose sheet and inserts UTF-8 emoji at caret.
  await body.click();
  await page.keyboard.type('Hello ');
  await pickerButton.click();
  await expect(pickerPopover).toBeVisible();
  const pickerSearch = pickerPopover.getByRole('searchbox', { name: 'Search emojis' });
  await expect(pickerSearch).toBeFocused();
  await pickerSearch.fill('rocket');
  const rocketCell = pickerPopover.locator('[data-emoji="🚀"]').first();
  await expect(rocketCell).toBeVisible();
  await rocketCell.click();
  await expect(pickerPopover).toHaveCount(0);
  await expect(body).toContainText('Hello 🚀');
  await expect(body).toBeFocused();

  // Escape closes ONLY the emoji popover (never the compose sheet) and returns focus to the editor.
  await pickerButton.click();
  await expect(pickerPopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pickerPopover).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(body).toBeFocused();

  // Clicking another uncovered field (right side of Subject) while the emoji picker is open
  // closes it without stealing focus back to the body.
  const subjectInput = sheet.getByLabel('Subject', { exact: true });
  await pickerButton.click();
  await expect(pickerPopover).toBeVisible();
  const subjectBox = await subjectInput.boundingBox();
  expect(subjectBox).not.toBeNull();
  await subjectInput.click({ position: { x: Math.max(4, subjectBox!.width - 12), y: subjectBox!.height / 2 } });
  await expect(pickerPopover).toHaveCount(0);
  await expect(subjectInput).toBeFocused();
  await body.click();

  // 2) Rich-text :shortcode: autocomplete: ARIA attributes, Arrow navigation, Enter/Tab accept, Escape priority.
  await page.keyboard.type(' :rocke');
  await expect(shortcodeMenu).toBeVisible();
  await expect(body).toHaveAttribute('aria-expanded', 'true');
  const richMenuId = await body.getAttribute('aria-controls');
  expect(richMenuId).toBeTruthy();
  const initialActive = await body.getAttribute('aria-activedescendant');
  expect(initialActive).toBe(`${richMenuId}-option-0`);
  await page.keyboard.press('Enter');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(body).not.toHaveAttribute('aria-expanded');
  await expect(body).toContainText('Hello 🚀 🚀');

  // ArrowDown / ArrowUp cycles candidates and Tab accepts.
  await page.keyboard.type(' :smi');
  await expect(shortcodeMenu).toBeVisible();
  const firstOpt = await body.getAttribute('aria-activedescendant');
  expect(firstOpt).toBeTruthy();
  await page.keyboard.press('ArrowDown');
  await expect(body).not.toHaveAttribute('aria-activedescendant', firstOpt!);
  await page.keyboard.press('ArrowUp');
  await expect(body).toHaveAttribute('aria-activedescendant', firstOpt!);
  await page.keyboard.press('Tab');
  await expect(shortcodeMenu).toHaveCount(0);

  // Escape dismisses ONLY the shortcode menu without minimizing or closing the compose sheet.
  await page.keyboard.type(' :roc');
  await expect(shortcodeMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(body).toContainText(':roc');

  // Non-triggers (time, URL) never open the shortcode menu.
  await page.keyboard.type(' 10:30 https://example.com');
  await expect(shortcodeMenu).toHaveCount(0);

  // Code mark and codeBlock strictly disable :shortcode: autocomplete.
  await page.keyboard.press('Enter');
  await sheet.getByRole('button', { name: 'Code', exact: true }).click();
  await page.keyboard.type(':rocket');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(body.locator('code')).toContainText(':rocket');

  await page.keyboard.press('Enter');
  await sheet.getByRole('button', { name: 'Code', exact: true }).click();
  await page.keyboard.type('``` ');
  await page.keyboard.type(':rocket');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(body.locator('pre code')).toContainText(':rocket');

  // 3) Plain-text composer: footer smiley picker + :shortcode: autocomplete + Escape priority.
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await sheet.getByRole('switch', { name: 'Plain text', exact: true }).click();
  const plainBody = sheet.getByTestId('compose-plain-body');
  await expect(plainBody).toBeVisible();

  await plainBody.click();
  await page.keyboard.type('Hi there');
  // Place caret between "Hi" and " there" and insert from footer emoji picker.
  await plainBody.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 2));
  await pickerButton.click();
  await expect(pickerPopover).toBeVisible();
  await pickerPopover.getByRole('searchbox', { name: 'Search emojis' }).fill('rocket');
  await pickerPopover.locator('[data-emoji="🚀"]').first().click();
  await expect(pickerPopover).toHaveCount(0);
  await expect(plainBody).toHaveValue('Hi🚀 there');
  await expect(plainBody).toBeFocused();

  // Escape closes ONLY the plain-text emoji popover and returns focus to textarea.
  await pickerButton.click();
  await expect(pickerPopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pickerPopover).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(plainBody).toBeFocused();

  // Plain-text :shortcode: autocomplete inserts at caret and places caret after emoji.
  await plainBody.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.type(' :rocke');
  await expect(shortcodeMenu).toBeVisible();
  await expect(plainBody).toHaveAttribute('aria-expanded', 'true');
  const plainMenuId = await plainBody.getAttribute('aria-controls');
  expect(plainMenuId).toBeTruthy();
  await expect(plainBody).toHaveAttribute('aria-activedescendant', `${plainMenuId}-option-0`);
  await page.keyboard.press('Enter');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(plainBody).not.toHaveAttribute('aria-expanded');
  await page.keyboard.type(' ok');
  await expect(plainBody).toHaveValue('Hi🚀 there 🚀 ok');

  // Escape in plain-text dismisses ONLY shortcode menu; second Escape minimizes compose sheet.
  await page.keyboard.type(' :smi');
  await expect(shortcodeMenu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'docked');

  await page.keyboard.press('Escape');
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 4) Settings SignatureEditor: toolbar smiley picker + :shortcode: autocomplete without submitting form.
  await page.goto('/settings/mail');
  await page.getByRole('button', { name: 'New signature', exact: true }).click();
  const sigForm = page.getByTestId('mail-signature-form');
  await expect(sigForm).toBeVisible();
  const sigBody = sigForm.getByTestId('identity-signature');
  const sigEmojiButton = sigForm.getByTestId('compose-insert-emoji');

  await sigBody.click();
  await page.keyboard.type('Cheers ');
  await sigEmojiButton.click();
  await expect(pickerPopover).toBeVisible();
  await pickerPopover.getByRole('searchbox', { name: 'Search emojis' }).fill('rocket');
  await pickerPopover.locator('[data-emoji="🚀"]').first().click();
  await expect(pickerPopover).toHaveCount(0);
  await expect(sigBody).toContainText('Cheers 🚀');
  await expect(sigBody).toBeFocused();

  // Escape closes only the emoji popover in Settings signature form.
  await sigEmojiButton.click();
  await expect(pickerPopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pickerPopover).toHaveCount(0);
  await expect(sigForm).toBeVisible();
  await expect(sigBody).toBeFocused();

  // :shortcode: autocomplete in SignatureEditor inserts on Enter without submitting the form.
  await page.keyboard.type(' :rocke');
  await expect(shortcodeMenu).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(shortcodeMenu).toHaveCount(0);
  await expect(sigForm).toBeVisible();
  await expect(sigBody).toContainText('Cheers 🚀 🚀');
});
