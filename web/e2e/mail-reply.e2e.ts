import type { BrowserContext, Page } from '@playwright/test';
import { admin, composeRecipients, connectLocalBridgeMailAccount, connectSendingAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

// Samira writes to the User and Carol, copying Dave.
async function seedPlans(fakeMail: FakeMailServer) {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username, 'carol@example.test'],
    subject: 'Ridge trip plan',
    body: 'Shall we take the north ridge on Saturday?',
    headers: {
      Cc: 'dave@example.test',
      'Message-ID': '<ridge-2@studio.example>',
      'In-Reply-To': '<ridge-1@studio.example>',
      References: '<ridge-1@studio.example>',
    },
  });
}

async function openPlans(page: Page) {
  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  return reading;
}

async function groupConversations(context: BrowserContext, origin: string, on: boolean) {
  await setPreferences(context, origin, { mail_conversation_grouping: on });
}

test('replies to everyone inline with A, quoting the original collapsed, and threads the reply', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);

  await page.keyboard.press('a');
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  // Inline directly above the message it answers, from the account that received it.
  await expect(reading.locator('ol.mail-conversation > li > .compose-sheet[data-view="inline"] + details.mail-conversation-message[open]')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-from')).toHaveText(/<alice@example\.test>$/u);
  await expect(composeRecipients(page, 'To')).toContainText('samira@studio.example');
  await expect(composeRecipients(page, 'Cc')).toContainText('carol@example.test');
  await expect(composeRecipients(page, 'Cc')).toContainText('dave@example.test');
  await expect(composeRecipients(page, 'Cc')).not.toContainText(fakeMail.username);
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Re: Ridge trip plan');
  // The cursor starts in the body.
  await expect(sheet.getByTestId('compose-body')).toBeFocused();

  // The quote is folded below the reply until asked for.
  const quote = sheet.locator('details.compose-quote');
  await expect(quote).toHaveJSProperty('open', false);
  await quote.getByText('Show quoted text').click();
  await expect(sheet.getByTestId('compose-quote')).toContainText('Shall we take the north ridge on Saturday?');
  await expect(sheet.getByTestId('compose-quote')).toContainText('Samira Chen <samira@studio.example> wrote:');

  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Saturday works for me.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to.sort()).toEqual(['carol@example.test', 'dave@example.test', 'samira@studio.example']);
  expect(sent!.data).toContain('Subject: Re: Ridge trip plan');
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-2@studio\.example>/mu);
  expect(sent!.data).toMatch(/^References: <ridge-1@studio\.example> <ridge-2@studio\.example>/mu);
  expect(sent!.data).toContain('Saturday works for me.');
  expect(sent!.data).toContain('> Shall we take the north ridge on Saturday?');

  // Once Sent syncs, the reply joins the conversation.
  await expect(reading.getByRole('list', { name: 'Messages, newest first' }).locator('details')).toHaveCount(2);
});

test('forwards with F, quotes inline, and keeps the reply when leaving the conversation', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);

  await page.keyboard.press('f');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Ridge trip plan');
  // A forward starts with nobody, the cursor in To.
  await expect(composeRecipients(page, 'To')).not.toContainText('@');
  await expect(sheet.getByLabel('To', { exact: true })).toBeFocused();
  // A forward shows what it carries.
  await expect(sheet.locator('details.compose-quote')).toHaveJSProperty('open', true);
  await expect(sheet.getByTestId('compose-quote')).toContainText('Forwarded message');

  // Quote inline moves the original into the body to answer point by point.
  await sheet.getByRole('button', { name: 'Quote inline', exact: true }).click();
  await expect(sheet.locator('details.compose-quote')).toHaveCount(0);
  await expect(sheet.getByTestId('compose-body')).toContainText('Shall we take the north ridge on Saturday?');
  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('frank@example.test');
  await to.press('Enter');

  // Leaving the conversation keeps the forward, docked.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();
  await expect(sheet).not.toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Ridge trip plan');
  await expect(composeRecipients(page, 'To')).toContainText('frank@example.test');

  // Coming back puts it inline again, as it was.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Fwd: Ridge trip plan');
  await expect(composeRecipients(page, 'To')).toContainText('frank@example.test');
  await expect(sheet.getByTestId('compose-body')).toContainText('Shall we take the north ridge on Saturday?');

  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['frank@example.test']);
  expect(sent!.data).toContain('Subject: Fwd: Ridge trip plan');
  expect(sent!.data).toContain('Forwarded message');
  expect(sent!.data).toContain('Shall we take the north ridge on Saturday?');
  expect(sent!.data).not.toMatch(/^In-Reply-To:/mu);
});

test('opens a reply right above the message it answers, both in view, and keeps it when the User leaves and comes back', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const paragraphs = Array.from({ length: 12 }, (_, i) => `Day ${i + 1}: we walk the ridge and camp by the lake.`).join('\n\n');
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Ridge trip plan',
    body: `Here is the whole route.\n\n${paragraphs}\n\nWhich day suits you?`,
    headers: { 'Message-ID': '<ridge-1@studio.example>' },
    date: hoursAgo(5),
  });
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Re: Ridge trip plan',
    body: 'Also: the north ridge needs crampons.',
    headers: { 'Message-ID': '<ridge-2@studio.example>', 'In-Reply-To': '<ridge-1@studio.example>', References: '<ridge-1@studio.example>' },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);
  const olderItem = reading.locator('ol.mail-conversation > li').nth(1);
  const older = olderItem.locator('details.mail-conversation-message');
  // Both are unread, so both start open.
  await expect(older.getByText('Here is the whole route.')).toBeVisible();

  // Reply on the older message opens directly above it, with the start of that
  // message still on screen below it.
  await older.getByRole('button', { name: 'Reply', exact: true }).click();
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(olderItem.locator('> .compose-sheet[data-view="inline"] + details.mail-conversation-message')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await expect(sheet.getByTestId('compose-body')).toBeInViewport();
  await expect(older.getByText('Here is the whole route.')).toBeInViewport();
  const sheetBox = (await sheet.boundingBox())!;
  const olderBox = (await older.boundingBox())!;
  expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(olderBox.y + 1);
  await page.keyboard.type('Day 3 suits me.');

  // Leaving docks it with what was typed.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();
  const docked = page.getByTestId('compose-sheet');
  await expect(docked).not.toHaveAttribute('data-view', 'inline');
  await expect(docked.getByTestId('compose-body')).toContainText('Day 3 suits me.');
  await docked.getByTestId('compose-body').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Bring tea.');

  // Coming back puts it inline above the same message, with everything typed.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(olderItem.locator('> .compose-sheet[data-view="inline"] + details.mail-conversation-message')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-body')).toContainText('Day 3 suits me. Bring tea.');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(1);

  await sheet.getByRole('button', { name: /^Send/ }).click();
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-1@studio\.example>/mu);
  expect(sent!.data).toContain('Day 3 suits me. Bring tea.');
});

test('replies inline with R when conversation grouping is off', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  await groupConversations(context, origin, false);
  const reading = await openPlans(page);

  await page.keyboard.press('r');
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(reading.locator('.mail-reader-body > .compose-sheet[data-view="inline"] + header.mail-message-header')).toHaveCount(1);
  const sheetBox = (await sheet.boundingBox())!;
  const headerBox = (await reading.locator('header.mail-message-header').boundingBox())!;
  expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(headerBox.y + 1);
  await expect(composeRecipients(page, 'To')).toContainText('samira@studio.example');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('See you there.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['samira@studio.example']);
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-2@studio\.example>/mu);
});

test('keeps an inline reply in place when Mail moves from All Inboxes to the Inbox by itself', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  // Until the first sync has listed the folders, Mail opens on All Inboxes.
  let showFolders = false;
  await page.route((url) => url.pathname === '/api/v1/mail/folders', async (route) => {
    if (showFolders) return route.continue();
    return route.fulfill({ json: { items: [] } });
  });
  const reading = await openPlans(page);
  const inbox = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' }).getByRole('button', { name: /^Inbox\b/ });
  await expect(inbox).toHaveCount(0);

  await page.keyboard.press('r');
  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('Count me in.');

  // The folders arrive and Mail switches to the account's Inbox on its own.
  showFolders = true;
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(inbox).toHaveAttribute('aria-current', 'page');

  // The conversation and the reply being written stay where they were.
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toContainText('Count me in.');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(1);
});

test('turns reply off, saying why, when no account can send', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await // An account with no outgoing server: nothing can send.
  await post(context, origin, '/auth/setup', admin);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  const reading = await openPlans(page);

  for (const name of ['Reply', 'Reply all', 'Forward']) {
    const button = reading.getByRole('button', { name, exact: true }).first();
    await expect(button).toBeDisabled();
    await expect(button).toHaveAccessibleDescription('No account can send mail');
  }
  await page.keyboard.press('r');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(0);
});

test('undoes an inline reply back into its conversation, and docks it if the user moved on', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  const reading = await openPlans(page);
  const notice = page.getByTestId('compose-notice');

  await page.keyboard.press('r');
  const inlineSheet = reading.getByTestId('compose-sheet');
  await expect(inlineSheet).toHaveAttribute('data-view', 'inline');
  await expect(inlineSheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('Wait, check the map first.');
  await page.keyboard.press('ControlOrMeta+Enter');

  // Sending closes the inline reply and shows the Undo countdown.
  await expect(inlineSheet).toHaveCount(0);
  await expect(notice).toContainText(/Sending in \d+s/u);
  await notice.getByTestId('send-undo').click();

  // Still on the same conversation: Undo reopens it inline with quote and body.
  await expect(notice).toHaveCount(0);
  await expect(inlineSheet).toHaveAttribute('data-view', 'inline');
  await expect(inlineSheet.getByRole('heading', { name: 'Reply', exact: true })).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Wait, check the map first.');
  await expect(inlineSheet.locator('details.compose-quote')).toHaveJSProperty('open', false);
  expect(await fakeMail.smtpMessages()).toEqual([]);

  // Send again, move to another conversation, then Undo: it reopens docked.
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(inlineSheet).toHaveCount(0);
  await expect(notice).toContainText(/Sending in \d+s/u);
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();

  await notice.getByTestId('send-undo').click();
  await expect(notice).toHaveCount(0);
  const dockedSheet = page.getByTestId('compose-sheet');
  await expect(dockedSheet).toHaveAttribute('data-view', 'docked');
  await expect(dockedSheet.getByTestId('compose-body')).toContainText('Wait, check the map first.');
  await expect(dockedSheet.locator('details.compose-quote')).toHaveCount(1);

  // Sending the undone reply still threads with the original conversation.
  await dockedSheet.getByRole('button', { name: /^Send/ }).click();
  await notice.getByTestId('send-now').click();
  await expect(notice).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['samira@studio.example']);
  expect(sent!.data).toMatch(/^In-Reply-To: <ridge-2@studio\.example>/mu);
  expect(sent!.data).toMatch(/^References: <ridge-1@studio\.example> <ridge-2@studio\.example>/mu);
  expect(sent!.data).toContain('Wait, check the map first.');
  expect(sent!.data).toContain('> Shall we take the north ridge on Saturday?');
});

test('replies to an older message in a conversation from that message’s own Reply button', async ({ page, context, origin, fakeMail }) => {
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    to: [fakeMail.username],
    subject: 'Ridge trip plan',
    body: 'I can drive on Saturday.',
    headers: { 'Message-ID': '<ridge-1@studio.example>' },
    date: hoursAgo(2),
  });
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);
  const messages = reading.getByRole('list', { name: 'Messages, newest first' }).locator('details');
  await expect(messages).toHaveCount(2);

  // Both are unread, so both are open, each with its own Reply.
  const older = messages.nth(1);
  await expect(older.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  await older.getByRole('button', { name: 'Reply', exact: true }).click();

  const sheet = reading.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(composeRecipients(page, 'To')).toContainText('devon@workshop.example');
  await expect(composeRecipients(page, 'To')).not.toContainText('samira@studio.example');
});

test('expands and minimizes an inline reply without snap-back, re-attaching inline or docking when navigated away', async ({ page, context, origin, fakeMail }) => {
  await seedPlans(fakeMail);
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [fakeMail.username],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);
  const reading = await openPlans(page);

  await page.keyboard.press('r');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByRole('button', { name: 'Minimize', exact: true })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Expand', exact: true })).toBeVisible();
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('Expanded draft note.');

  // Expand from inline docks into view="expanded" without snapping back inline,
  // preserving cursor selection so continued typing appends after existing text.
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await expect(page.getByTestId('compose-sheet')).toHaveCount(1);
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Re: Ridge trip plan');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note.');
  await page.keyboard.type(' More detail.');
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note. More detail.');

  // Shrink while still on the same conversation re-attaches inline above the target message
  // and keeps cursor position so typing continues at the end.
  await sheet.getByRole('button', { name: 'Shrink', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(reading.locator('ol.mail-conversation > li > .compose-sheet[data-view="inline"] + details.mail-conversation-message[open]')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type(' Ready.');
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note. More detail. Ready.');

  // Minimize from inline saves the draft and docks into view="minimized" without snap-back.
  const draftSaved = page.waitForResponse((res) =>
    res.url().includes('/api/v1/mail/drafts') && (res.request().method() === 'POST' || res.request().method() === 'PUT') && res.ok(),
  );
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await draftSaved;
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await expect(sheet.getByTestId('compose-body')).toBeHidden();

  // Restore while still on the conversation re-attaches inline.
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note. More detail. Ready.');

  // Minimize from inline, navigate away, then Expand and Shrink -> falls back to bottom-right docked card.
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await sheet.getByRole('button', { name: 'Shrink', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note. More detail. Ready.');

  // Returning to the original conversation while docked re-attaches inline automatically.
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note. More detail. Ready.');

  // Minimize from inline, navigate away, then Restore -> falls back to bottom-right docked card.
  await sheet.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'minimized');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Your headlamp shipped/ }).click();
  await expect(reading.getByRole('heading', { name: 'Your headlamp shipped', exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'docked');
  await expect(sheet.getByTestId('compose-body')).toContainText('Expanded draft note. More detail. Ready.');
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // Expanding an inline forward with empty To focuses To (never the top resize handle).
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge trip plan/ }).click();
  await expect(reading.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  await page.keyboard.press('f');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await expect(sheet.getByLabel('To', { exact: true })).toBeFocused();
});

test('resizes expanded composer symmetrically via top/bottom handles with pointer and keyboard, resets on double-click, and hides on phone', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  await openPlans(page);

  await page.keyboard.press('r');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await expect(sheet.getByTestId('compose-body')).toBeFocused();

  const topHandle = sheet.getByTestId('compose-resize-top');
  const bottomHandle = sheet.getByTestId('compose-resize-bottom');
  await expect(topHandle).toBeVisible();
  await expect(bottomHandle).toBeVisible();
  await expect(topHandle).toHaveAttribute('role', 'separator');
  await expect(topHandle).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(bottomHandle).toHaveAttribute('role', 'separator');
  await expect(bottomHandle).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(topHandle).toHaveCSS('cursor', 'ns-resize');
  await expect(bottomHandle).toHaveCSS('cursor', 'ns-resize');

  const sheetHeight = async () => (await sheet.boundingBox())?.height ?? 0;
  const sheetTop = async () => (await sheet.boundingBox())?.y ?? 0;
  const initialBox = (await sheet.boundingBox())!;
  expect(initialBox.height).toBeCloseTo(768, -1); // 48rem = 768px on 1440x900

  // Drag bottom handle UP by 80px -> shrinks symmetrically by ~160px (top moves down ~80px)
  // and returns focus to the body so continued typing still works.
  const bottomBox = (await bottomHandle.boundingBox())!;
  const bx = bottomBox.x + bottomBox.width / 2;
  const by = bottomBox.y + bottomBox.height / 2;
  await page.mouse.move(bx, by);
  await page.mouse.down();
  await page.mouse.move(bx, by - 80, { steps: 5 });
  await page.mouse.up();

  await expect.poll(sheetHeight).toBeCloseTo(initialBox.height - 160, -1);
  await expect.poll(sheetTop).toBeCloseTo(initialBox.y + 80, -1);
  await expect(sheet.getByTestId('compose-body')).toBeFocused();
  await page.keyboard.type('After drag');
  await expect(sheet.getByTestId('compose-body')).toContainText('After drag');

  const shrunkHeight = await sheetHeight();

  // Drag top handle UP by 60px -> grows symmetrically by ~120px, clamped <= 100dvh - 4rem (836px).
  const topBox = (await topHandle.boundingBox())!;
  const tx = topBox.x + topBox.width / 2;
  const ty = topBox.y + topBox.height / 2;
  await page.mouse.move(tx, ty);
  await page.mouse.down();
  await page.mouse.move(tx, ty - 60, { steps: 5 });
  await page.mouse.up();

  await expect.poll(sheetHeight).toBeCloseTo(shrunkHeight + 120, -1);
  const grownHeight = await sheetHeight();
  expect(grownHeight).toBeLessThanOrEqual(836 + 1);

  // Custom height survives Shrink back inline -> Expand again within the same session.
  await sheet.getByRole('button', { name: 'Shrink', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await expect.poll(sheetHeight).toBeCloseTo(grownHeight, -1);

  // Keyboard resize on bottom & top separators, plus Enter reset.
  await bottomHandle.focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(sheetHeight).toBeCloseTo(grownHeight - 32, -1);
  const afterArrowUpHeight = await sheetHeight();

  await topHandle.focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(sheetHeight).toBeCloseTo(afterArrowUpHeight + 32, -1);

  await page.keyboard.press('Enter');
  await expect.poll(sheetHeight).toBeCloseTo(initialBox.height, -1);

  // Drag past minimum to verify clamping, then double-click handle to reset.
  const bottomBox2 = (await bottomHandle.boundingBox())!;
  await page.mouse.move(bottomBox2.x + bottomBox2.width / 2, bottomBox2.y + bottomBox2.height / 2);
  await page.mouse.down();
  await page.mouse.move(bottomBox2.x + bottomBox2.width / 2, bottomBox2.y - 400, { steps: 5 });
  await page.mouse.up();
  await expect.poll(sheetHeight).toBeCloseTo(352, -1); // 22rem = 352px

  await bottomHandle.dblclick();
  await expect.poll(sheetHeight).toBeCloseTo(initialBox.height, -1);

  // Cmd/Ctrl+Enter while focused on a resize handle sends rather than resetting height.
  await bottomHandle.focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(sheetHeight).toBeCloseTo(initialBox.height - 32, -1);
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  // Wait for the sent reply to sync into the conversation and finish loading so
  // reopening an inline reply and clicking Expand does not race an incoming layout shift.
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.locator('details.mail-conversation-message')).toHaveCount(2);
  await expect(
    reading.locator('details.mail-conversation-message').first().frameLocator('iframe').locator('body'),
  ).toContainText('After drag');

  // Reopen expanded on phone viewport (data-surface="phone"): resize handles are hidden/absent.
  await page.keyboard.press('r');
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(sheet.getByTestId('compose-resize-top')).toHaveCount(0);
  await expect(sheet.getByTestId('compose-resize-bottom')).toHaveCount(0);
});

test('renders inline reply, expanded composer, resize handles, and toolbar distinctly across all three Surface styles in Light and Dark modes', async ({ page, context, origin, fakeMail }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await seedPlans(fakeMail);
  await connectSendingAccount(context, origin, fakeMail);
  const html = page.locator('html');

  const recordedColors: Record<string, { inlineBg: string; expandedBg: string; textColor: string }> = {};

  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await setPreferences(context, origin, { surface, mode });
      const reading = await openPlans(page);
      await expect(html).toHaveAttribute('data-surface', surface);
      await expect(html).toHaveAttribute('data-mode', mode);

      await page.keyboard.press('r');
      const sheet = page.getByTestId('compose-sheet');
      await expect(sheet).toHaveAttribute('data-view', 'inline');
      await expect(reading.locator('ol.mail-conversation > li > .compose-sheet[data-view="inline"] + details.mail-conversation-message[open]')).toHaveCount(1);
      await expect(sheet.getByRole('button', { name: 'Minimize', exact: true })).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Expand', exact: true })).toBeVisible();
      await expect(sheet.getByTestId('compose-insert-image')).toBeVisible();

      const inlineMetrics = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('.compose-sheet[data-view="inline"]')!;
        const cs = getComputedStyle(el);
        return {
          radius: parseFloat(cs.borderTopLeftRadius),
          shadow: cs.boxShadow,
          bg: cs.backgroundColor,
          color: cs.color,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(inlineMetrics.overflowX).toBeLessThanOrEqual(0);
      if (surface === 'inset') {
        expect(inlineMetrics.radius).toBeCloseTo(8, 0);
        expect(inlineMetrics.shadow).not.toBe('none');
      } else if (surface === 'hybrid') {
        expect(inlineMetrics.radius).toBeCloseTo(6, 0);
        expect(inlineMetrics.shadow).toBe('none');
      } else {
        expect(inlineMetrics.radius).toBeCloseTo(4, 0);
        expect(inlineMetrics.shadow).toBe('none');
      }

      await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
      await expect(sheet).toHaveAttribute('data-view', 'expanded');
      await expect(sheet.getByTestId('compose-resize-top')).toBeVisible();
      await expect(sheet.getByTestId('compose-resize-bottom')).toBeVisible();
      await expect(sheet.getByTestId('compose-insert-image')).toBeVisible();

      const expandedMetrics = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('.compose-sheet[data-view="expanded"]')!;
        const cs = getComputedStyle(el);
        return {
          radius: parseFloat(cs.borderTopLeftRadius),
          bg: cs.backgroundColor,
          color: cs.color,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(expandedMetrics.overflowX).toBeLessThanOrEqual(0);
      if (surface === 'flat') {
        expect(expandedMetrics.radius).toBeCloseTo(4, 0);
      } else {
        expect(expandedMetrics.radius).toBeCloseTo(12, 0);
      }

      recordedColors[`${surface}:${mode}`] = {
        inlineBg: inlineMetrics.bg,
        expandedBg: expandedMetrics.bg,
        textColor: expandedMetrics.color,
      };

      await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
      await expect(sheet).toHaveCount(0);
    }

    // Light and Dark modes must produce genuinely distinct surfaces and text colors.
    expect(recordedColors[`${surface}:light`]!.inlineBg).not.toBe(recordedColors[`${surface}:dark`]!.inlineBg);
    expect(recordedColors[`${surface}:light`]!.expandedBg).not.toBe(recordedColors[`${surface}:dark`]!.expandedBg);
    expect(recordedColors[`${surface}:light`]!.textColor).not.toBe(recordedColors[`${surface}:dark`]!.textColor);
  }
});
