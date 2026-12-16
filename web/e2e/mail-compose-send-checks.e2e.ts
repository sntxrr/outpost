import {
  addRecipient,
  connectSendingAccount,
  expect,
  test,
  type FakeMailServer,
} from './instance';

test.use({ preSeedAdmin: true });

async function sentMessages(fakeMail: FakeMailServer) {
  return fakeMail.smtpMessages();
}

test('pauses inline on forgotten attachment and empty subject, flips to Send anyway, preserves Undo Send, and resets on edit', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 30 });
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');

  // Fresh blank draft with empty subject must NOT show any live check banner.
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);

  // Typing attachment wording triggers the live debounced check banner (still no empty subject warning).
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Please find attached the Q4 deck.');
  const strip = sheet.getByTestId('compose-send-checks');
  await expect(strip).toBeVisible();
  await expect(strip.getByTestId('compose-send-check-forgotten_attachment')).toBeVisible();
  await expect(strip.getByTestId('compose-send-check-empty_subject')).toHaveCount(0);

  // Pressing Cmd/Ctrl+Enter pauses inline (no modal popup), focuses the strip,
  // adds empty_subject at send time, and flips the primary button to "Send anyway".
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toBeVisible();
  await expect(strip).toBeFocused();
  await expect(strip.getByTestId('compose-send-check-forgotten_attachment')).toBeVisible();
  await expect(strip.getByTestId('compose-send-check-empty_subject')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Send anyway', exact: true })).toBeVisible();

  // Clicking "Add subject" focuses Subject and resets paused state back to "Send".
  await strip.getByRole('button', { name: 'Add subject', exact: true }).click();
  const subjectInput = sheet.getByLabel('Subject', { exact: true });
  await expect(subjectInput).toBeFocused();
  await expect(sheet.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect(strip.getByTestId('compose-send-check-empty_subject')).toHaveCount(0);

  // Fill Subject, pause on forgotten attachment, then press a second Cmd/Ctrl+Enter to Send anyway.
  await subjectInput.fill('Q4 Deck');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(strip).toBeFocused();
  await expect(strip.getByTestId('compose-send-check-forgotten_attachment')).toBeVisible();
  await expect(strip.getByTestId('compose-send-check-empty_subject')).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'Send anyway', exact: true })).toBeVisible();

  // Second Cmd/Ctrl+Enter proceeds cleanly with normal Undo Send preserved.
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(sheet).toHaveCount(0);
  const notice = page.getByTestId('compose-notice');
  await expect(notice).toContainText(/Sending in \d+s/u);
  await notice.getByTestId('send-undo').click();

  // Undo reopens the draft cleanly and nothing left for SMTP.
  await expect(sheet).toBeVisible();
  await expect(subjectInput).toHaveValue('Q4 Deck');
  expect(await sentMessages(fakeMail)).toEqual([]);

  // Attaching a file satisfies the forgotten attachment check immediately and lets Send proceed.
  await expect(strip.getByTestId('compose-send-check-forgotten_attachment')).toBeVisible();
  await sheet.getByTestId('compose-attach-input').setInputFiles({
    name: 'q4-deck.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Q4 numbers\n'),
  });
  await expect(sheet.getByTestId('compose-attachment')).toHaveCount(1);
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);

  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await notice.getByTestId('send-now').click();
  await expect(notice).toContainText('Message sent');
  await expect.poll(async () => (await sentMessages(fakeMail)).length).toBe(1);
});

test('catches named-but-missing recipients (single & multi-match), remembers session dismissals, reveals hidden reply Subject, and fails open', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({
    from: 'David Morales <david@workshop.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Kickoff notes',
    body: 'Let us review the plan.',
    headers: { 'Message-ID': '<kickoff-1@workshop.example>' },
  });
  await fakeMail.deliverMessage({
    from: 'Sarah Chen <sarah@studio.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Design review',
    body: 'Sharing feedback.',
    headers: { 'Message-ID': '<design-1@studio.example>' },
  });
  await fakeMail.deliverMessage({
    from: 'Sarah Jones <sjones@company.example>',
    to: ['Alice <alice@example.test>'],
    subject: 'Budget check',
    body: 'Looks good.',
    headers: { 'Message-ID': '<budget-1@company.example>' },
  });

  await connectSendingAccount(context, origin, fakeMail);
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill('Project kickoff');

  // Greeting ("Hi Sarah") is skipped; explicit "Looping in David" fires with single-match Add David to Cc.
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Hi Sarah! Looping in David for review.');
  const strip = sheet.getByTestId('compose-send-checks');
  await expect(strip).toBeVisible();
  await expect(strip.getByTestId('compose-send-check-missing_recipient')).toHaveCount(1);
  await expect(strip.getByRole('button', { name: 'Add David to Cc', exact: true })).toBeVisible();

  // Clicking "Add David to Cc" adds David to Cc and clears the check immediately.
  await strip.getByRole('button', { name: 'Add David to Cc', exact: true }).click();
  await expect(sheet.getByRole('list', { name: 'Cc recipients' })).toContainText('david@workshop.example');
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);

  // Explicit "Adding Sarah" matches two Sarahs -> opens multi-match picker ("Add Sarah…").
  await body.click();
  await page.keyboard.type(' Adding Sarah too.');
  await expect(strip.getByRole('button', { name: 'Add Sarah…', exact: true })).toBeVisible();
  await strip.getByRole('button', { name: 'Add Sarah…', exact: true }).click();
  const pickerMenu = page.getByRole('menu').filter({ visible: true });
  await expect(pickerMenu.getByRole('menuitem', { name: /sarah@studio\.example/u })).toBeVisible();
  await expect(pickerMenu.getByRole('menuitem', { name: /sjones@company\.example/u })).toBeVisible();
  await pickerMenu.getByRole('menuitem', { name: /sarah@studio\.example/u }).click();
  await expect(sheet.getByRole('list', { name: 'Cc recipients' })).toContainText('sarah@studio.example');
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);

  // Dismissing a check (×) is remembered for the rest of the Compose session and moves focus cleanly.
  await body.click();
  await page.keyboard.type(' Please find attached.');
  await expect(strip.getByTestId('compose-send-check-forgotten_attachment')).toBeVisible();
  await strip.getByRole('button', { name: 'Dismiss forgotten attachment check', exact: true }).click();
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'Send', exact: true })).toBeFocused();

  // Sending succeeds immediately because forgotten_attachment was dismissed in this session.
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  // Inline reply: clearing hidden Subject and clicking Send pauses inline; Add subject reveals & focuses it.
  await page.getByRole('button', { name: /Kickoff notes/u }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading).toContainText('Let us review the plan.');
  await reading.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await sheet.getByRole('button', { name: 'From / Subject', exact: true }).click();
  const inlineSubject = sheet.getByLabel('Subject', { exact: true });
  await inlineSubject.fill('');
  // Open fresh inline reply check via Send -> Add subject focuses Subject cleanly.
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet.getByTestId('compose-send-check-empty_subject')).toBeVisible();
  await sheet.getByRole('button', { name: 'Add subject', exact: true }).click();
  await expect(inlineSubject).toBeFocused();
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // Fail-open: wait for the debounced recipient-suggestions lookup to actually error,
  // confirm no check appears, and verify Send proceeds without blocking.
  await page.route('**/api/v1/mail/recipient-suggestions*', (route) => route.abort('failed'));
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill('Fail open test');
  await sheet.getByTestId('compose-body').click();
  const failedSuggestion = page.waitForEvent(
    'requestfailed',
    (req) => req.url().includes('/api/v1/mail/recipient-suggestions') && req.url().includes('q=Clara'),
  );
  await page.keyboard.type('Looping in Clara on this.');
  await failedSuggestion;
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
});

test('warns on relative-day scheduled send, respects plain-text signature/quote stripping, and honors Settings toggle via Ctrl+K', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();

  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill('Daily update');
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Let us wrap this up today.');

  // Schedule for Tomorrow -> pauses inline with relative-day check and flips primary button to "Schedule anyway".
  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/u }).click();

  const strip = sheet.getByTestId('compose-send-checks');
  await expect(strip).toBeVisible();
  await expect(strip).toBeFocused();
  const relCheck = strip.getByTestId('compose-send-check-relative_day_schedule');
  await expect(relCheck).toContainText('"today"');
  await expect(sheet.getByRole('button', { name: 'Schedule anyway', exact: true })).toBeVisible();

  // "Edit message" exits pause and returns focus to body.
  await relCheck.getByRole('button', { name: 'Edit message', exact: true }).click();
  await expect(sheet.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect(sheet.getByTestId('compose-send-checks')).toHaveCount(0);

  // Re-trigger Schedule Send -> Tomorrow -> "Pick another time" reopens Schedule Send menu.
  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/u }).click();
  await expect(relCheck).toBeVisible();
  await relCheck.getByRole('button', { name: 'Pick another time', exact: true }).click();
  const reopenedMenu = page.getByRole('menu').filter({ visible: true });
  await expect(reopenedMenu.getByRole('menuitem', { name: /^Tomorrow/u })).toBeVisible();

  // Pick Tomorrow again and click "Schedule anyway" -> schedules cleanly.
  await reopenedMenu.getByRole('menuitem', { name: /^Tomorrow/u }).click();
  await expect(sheet.getByRole('button', { name: 'Schedule anyway', exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Schedule anyway', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message scheduled for');

  // Plain-text mode: signature ("-- ") and quoted lines ("> ") are ignored,
  // and switching back to rich-text (&gt; quoted paragraphs) also strips them cleanly.
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill('Plain text reply');
  const plainSwitch = sheet.getByRole('switch', { name: 'Plain text', exact: true });
  await plainSwitch.click();
  await sheet.getByLabel('Message', { exact: true }).fill(
    'Looks good to me!\n\n-- \nSee attached disclaimer\n\nOn Mon, Bob wrote:\n> Please find attached the old file.',
  );
  // Switch back to rich-text to verify real Chromium DOMParser strips entity-encoded "&gt;" quote paragraphs too.
  await plainSwitch.click();
  await expect(sheet.getByTestId('compose-body')).toBeVisible();
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');

  // Jump to User Settings -> Mail -> #mail-send-checks via Ctrl+K and turn Send checks off.
  await page.keyboard.press('ControlOrMeta+k');
  const searchBox = page.getByTestId('header-search-input');
  await expect(searchBox).toBeFocused();
  await searchBox.fill('Send checks');
  const resultOption = page.getByRole('option', { name: /Send checks/u }).first();
  await expect(resultOption).toBeVisible();
  await resultOption.click();

  await expect(page).toHaveURL(/\/settings\/mail#mail-send-checks$/u);
  const sendChecksToggle = page.locator('#mail-send-checks').getByRole('switch', { name: 'Send checks', exact: true });
  await expect(sendChecksToggle).toBeChecked();
  const patchDone = page.waitForResponse(
    (res) => res.url().endsWith('/api/v1/me/preferences') && res.request().method() === 'PATCH' && res.ok(),
  );
  await sendChecksToggle.click();
  const patchRes = await patchDone;
  expect((await patchRes.json() as { mail_send_checks_enabled: boolean }).mail_send_checks_enabled).toBe(false);
  await expect(sendChecksToggle).not.toBeChecked();

  // With mail_send_checks_enabled = false, empty subject + "See attached" sends immediately with zero pause.
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('See attached file.');
  await sheet.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
});
