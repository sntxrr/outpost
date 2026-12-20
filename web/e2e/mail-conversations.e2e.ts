import { admin, connectLocalBridgeMailAccount, connectSendingAccount, expect, hoursAgo, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

// A trip-planning conversation: Samira writes, the User replies from Sent,
// Samira answers. Gmail-style, Samira's first message is also in Archive.
// An unrelated older message sits in the Inbox too.
async function seedTripConversation(fakeMail: FakeMailServer) {
  const me = fakeMail.username;
  const first = {
    from: 'Samira Chen <samira@studio.example>',
    to: [me],
    subject: 'Ridge trip plan',
    body: 'Shall we take the north ridge on Saturday?',
    headers: { 'Message-ID': '<trip-1@studio.example>' },
    date: hoursAgo(3),
    flags: ['\\Seen'],
  };
  await fakeMail.deliverMessage(first);
  await fakeMail.deliverMessage({ ...first, mailbox: 'Archive' });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: me,
    to: ['samira@studio.example'],
    subject: 'Re: Ridge trip plan',
    body: 'Yes, north ridge works. I will bring the rope.',
    headers: {
      'Message-ID': '<trip-2@outpost.example>',
      'In-Reply-To': '<trip-1@studio.example>',
      References: '<trip-1@studio.example>',
    },
    date: hoursAgo(2),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [me],
    subject: 'Re: Ridge trip plan',
    body: 'Great. See you at the trailhead at seven.',
    headers: {
      'Message-ID': '<trip-3@studio.example>',
      'In-Reply-To': '<trip-2@outpost.example>',
      References: '<trip-1@studio.example> <trip-2@outpost.example>',
    },
    date: hoursAgo(1),
  });
  await fakeMail.deliverMessage({
    from: 'Gear Shop <orders@gear.example>',
    to: [me],
    subject: 'Your headlamp shipped',
    body: 'Tracking number inside.',
    headers: { 'Message-ID': '<order-1@gear.example>' },
    date: hoursAgo(4),
  });
}

test('shows mail from the first sync without a reload', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'First sync arrives',
    body: 'This message comes from the very first sync.',
    headers: { 'Message-ID': '<first-sync@studio.example>' },
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  // Opening Mail starts the first sync. Hold that sync until the list has read the empty
  // database, then hold the list's answer until the sync's events have reached the page, so
  // the list's first answer is out of date by the time it arrives.
  let listRead!: () => void;
  const listHasRead = new Promise<void>((resolve) => (listRead = resolve));
  await page.route(
    (url) => /^\/api\/v1\/mail\/accounts\/[^/]+\/sync$/.test(url.pathname),
    async (route) => {
      await listHasRead;
      await route.continue();
    },
  );
  const inbox = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Mail Accounts' }).getByRole('button', { name: /^Inbox\b/ });
  let heldFirstList = false;
  let firstListAnswered!: () => void;
  const firstListHasAnswered = new Promise<void>((resolve) => (firstListAnswered = resolve));
  await page.route(
    (url) => url.pathname === '/api/v1/mail/conversations' || url.pathname === '/api/v1/mail/messages',
    async (route) => {
      if (heldFirstList) return route.continue();
      heldFirstList = true;
      const response = await route.fetch();
      listRead();
      await expect(inbox.locator('.mail-nav-count')).toHaveText('1');
      await route.fulfill({ response });
      firstListAnswered();
    },
  );

  await page.goto('/mail');
  // The message can show from a later list before the held answer lands. Wait for the held
  // answer, so the check below proves the out-of-date answer did not replace the list.
  await firstListHasAnswered;
  await expect(page.getByTestId('mail-list-pane').getByRole('button', { name: /First sync arrives/ })).toBeVisible();
});

test('groups a reply thread with the sent reply, newest on top, older read messages folded', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await seedTripConversation(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const trip = listPane.getByRole('button', { name: /Ridge trip plan/ });

  // One row for the conversation: three messages, not four, though one is in Inbox and Archive.
  await expect(trip).toBeVisible();
  await expect(trip.locator('.mail-row-count')).toHaveText('3');
  await expect(trip).toHaveAttribute('data-unread', 'true');
  await expect(trip.locator('.mail-row-snippet')).toHaveText(/See you at the trailhead/);
  await expect(listPane.locator('.mail-message-row')).toHaveCount(2);
  await expect(listPane.locator('.mail-message-row').first()).toHaveAccessibleName(/Ridge trip plan/);

  await trip.click();
  await expect(readingPane.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();
  const messages = readingPane.getByRole('list', { name: 'Messages, newest first' }).locator('details');
  await expect(messages).toHaveCount(3);
  // Newest on top and open; the two older read messages are folded to one line.
  await expect(messages.nth(0)).toHaveJSProperty('open', true);
  await expect(messages.nth(0).getByTestId('mail-message-body')).toContainText('See you at the trailhead at seven.');
  await expect(messages.nth(1)).toHaveJSProperty('open', false);
  await expect(messages.nth(1)).toContainText('I will bring the rope.');
  await expect(messages.nth(2)).toHaveJSProperty('open', false);
  await expect(messages.nth(2)).toContainText('north ridge on Saturday');

  // Expand all opens every message and loads each body.
  const expandAll = readingPane.getByRole('button', { name: 'Expand all' });
  await expect(expandAll).toHaveAttribute('aria-expanded', 'false');
  await expandAll.click();
  const collapseAll = readingPane.getByRole('button', { name: 'Collapse all' });
  await expect(collapseAll).toHaveAttribute('aria-expanded', 'true');
  await expect(readingPane.getByTestId('mail-message-body')).toHaveCount(3);
  await expect(messages.nth(1).getByTestId('mail-message-body')).toContainText('Yes, north ridge works.');

  // Opening one message by hand leaves the others as they are.
  await collapseAll.click();
  await expect(readingPane.getByTestId('mail-message-body')).toHaveCount(0);
  await messages.nth(2).locator('summary').click();
  await expect(messages.nth(2).getByTestId('mail-message-body')).toContainText('north ridge on Saturday');
  await expect(readingPane.getByTestId('mail-message-body')).toHaveCount(1);

  // Mark read covers the whole conversation.
  await readingPane.getByRole('button', { name: 'Mark read', exact: true }).click();
  await expect(trip).toHaveAttribute('data-unread', 'false');
});

test('lists one row per message when conversation grouping is off', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual', mail_conversation_grouping: false });
  await seedTripConversation(fakeMail);
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(listPane.getByRole('button', { name: /Re: Ridge trip plan/ })).toBeVisible();
  // The Inbox holds three messages: the first, Samira's answer and the order.
  await expect(listPane.locator('.mail-message-row')).toHaveCount(3);
  await expect(listPane.locator('.mail-row-count')).toHaveCount(0);

  await listPane.getByRole('button', { name: /Re: Ridge trip plan/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Re: Ridge trip plan', exact: true })).toBeVisible();
  await expect(readingPane.getByTestId('mail-message-body')).toContainText('See you at the trailhead at seven.');
  await expect(readingPane.locator('details')).toHaveCount(0);
});

test('renders saved reply drafts as cards at the top of the open conversation with resume and discard', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await seedTripConversation(fakeMail);
  // Also deliver an unowned remote IMAP reply draft started on another device.
  await fakeMail.deliverMessage({
    mailbox: 'Drafts',
    from: fakeMail.username,
    to: ['Samira Chen <samira@studio.example>'],
    subject: 'Re: Ridge trip plan',
    body: 'Remote phone draft: bringing extra headlamps.',
    headers: {
      'Message-ID': '<trip-remote-draft@phone.example>',
      'In-Reply-To': '<trip-3@studio.example>',
      References: '<trip-1@studio.example> <trip-2@outpost.example> <trip-3@studio.example>',
    },
    date: hoursAgo(0.5),
    flags: ['\\Draft', '\\Seen'],
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const trip = listPane.getByRole('button', { name: /Ridge trip plan/ });
  await expect(trip).toBeVisible();
  await trip.click();
  await expect(readingPane.getByRole('heading', { name: 'Ridge trip plan', exact: true })).toBeVisible();

  // Draft messages are excluded from the message list and rendered as draft cards above it.
  const messageList = readingPane.getByRole('list', { name: 'Messages, newest first' });
  await expect(messageList.locator('details')).toHaveCount(3);

  const draftCards = readingPane.getByTestId('mail-thread-draft-card');
  await expect(draftCards).toHaveCount(1);
  const remoteCard = draftCards.first();
  await expect(remoteCard).toContainText('Draft');
  await expect(remoteCard).toContainText('Samira Chen');
  await expect(remoteCard).toContainText('Remote phone draft: bringing extra headlamps.');

  // Draft cards render above the newest received message in the conversation.
  const cardBox = await remoteCard.boundingBox();
  const listBox = await messageList.boundingBox();
  expect(cardBox).not.toBeNull();
  expect(listBox).not.toBeNull();
  expect(cardBox!.y).toBeLessThan(listBox!.y);

  // Resume editing the remote IMAP draft promotes it, hides its card, and opens the inline composer.
  await remoteCard.getByRole('button', { name: 'Resume editing', exact: true }).click();
  const inlineSheet = readingPane.getByTestId('compose-sheet');
  await expect(inlineSheet).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Remote phone draft: bringing extra headlamps.');
  await expect(draftCards).toHaveCount(0);

  // Edit the draft and close the inline composer: it saves and reappears as a local draft card.
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.type(' Count me in for seven.');
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);

  await expect(draftCards).toHaveCount(1);
  const localCard = draftCards.first();
  await expect(localCard).toHaveAttribute('data-draft-kind', 'draft');
  await expect(localCard).toContainText('Draft');
  await expect(localCard).toContainText('Count me in for seven.');

  // Resume editing the local drf_ draft hides the card and reopens the inline composer.
  await localCard.getByRole('button', { name: 'Resume editing', exact: true }).click();
  await expect(inlineSheet).toBeVisible();
  await expect(inlineSheet.getByTestId('compose-body')).toContainText('Count me in for seven.');
  await expect(draftCards).toHaveCount(0);

  // Closing restores the card; Discard removes it cleanly.
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);
  await expect(draftCards).toHaveCount(1);
  await draftCards.first().getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(draftCards).toHaveCount(0);
});

test('bumps threads with saved drafts in Inbox with halftone/italic styling and preserves drafts on triage', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const me = fakeMail.username;
  await fakeMail.deliverMessage({
    from: 'Alex Rivera <alex@studio.example>',
    to: [me],
    subject: 'Older bumped conversation',
    body: 'Can we move the rehearsal to Thursday?',
    headers: { 'Message-ID': '<bump-older@studio.example>' },
    date: hoursAgo(6),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Morgan Diaz <morgan@studio.example>',
    to: [me],
    subject: 'Newer quiet conversation',
    body: 'Sending over the updated schedule.',
    headers: { 'Message-ID': '<bump-newer@studio.example>' },
    date: hoursAgo(2),
    flags: ['\\Seen'],
  });
  const acct = await connectSendingAccount(context, origin, fakeMail);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

  // Also create a standalone new-message draft: it must stay strictly in Drafts, never in Inbox.
  const standaloneRes = await page.request.post(`${origin}/api/v1/mail/drafts`, {
    headers: { Origin: origin },
    data: {
      account_id: acct.id,
      subject: 'Standalone draft only',
      body_html: '<p>Not linked to any Inbox thread.</p>',
    },
  });
  await expect(standaloneRes).toBeOK();

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  const olderRow = listPane.getByRole('button', { name: /Older bumped conversation/ });
  const newerRow = listPane.getByRole('button', { name: /Newer quiet conversation/ });
  await expect(olderRow).toBeVisible();
  await expect(newerRow).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Standalone draft only/ })).toHaveCount(0);

  // Initially the newer conversation sits above the older one, and neither has draft styling.
  await expect(olderRow).not.toHaveAttribute('data-has-draft', 'true');
  await expect(newerRow).not.toHaveAttribute('data-has-draft', 'true');
  const initialOlderBox = (await olderRow.boundingBox())!;
  const initialNewerBox = (await newerRow.boundingBox())!;
  expect(initialNewerBox.y).toBeLessThan(initialOlderBox.y);

  // Open the older conversation, write a reply draft, wait for it to save, and close compose.
  await olderRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Older bumped conversation', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: 'Reply', exact: true }).click();
  const inlineSheet = readingPane.getByTestId('compose-sheet');
  await expect(inlineSheet).toBeVisible();
  await inlineSheet.getByTestId('compose-body').click();
  await page.keyboard.type('Draft bump: Thursday evening works great.');
  await inlineSheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(inlineSheet).toHaveCount(0);

  // The older conversation updates live in Inbox as ONE row with data-has-draft="true",
  // italic Draft indicator, italic draft snippet, and bumps above the newer conversation.
  await expect(olderRow).toHaveAttribute('data-has-draft', 'true');
  await expect(listPane.locator('[data-has-draft="true"]')).toHaveCount(1);
  await expect(olderRow.locator('.mail-row-draft-indicator')).toContainText('Draft');
  await expect(olderRow.locator('.mail-row-snippet')).toContainText('Draft bump: Thursday evening works great.');

  const styles = await olderRow.evaluate((btn) => {
    const indicator = btn.querySelector('.mail-row-draft-indicator');
    const snippet = btn.querySelector('.mail-row-snippet');
    const li = btn.closest('li.mail-row-item');
    return {
      indicatorFontStyle: indicator ? getComputedStyle(indicator).fontStyle : '',
      snippetFontStyle: snippet ? getComputedStyle(snippet).fontStyle : '',
      hasRowItem: Boolean(li),
    };
  });
  expect(styles.indicatorFontStyle).toBe('italic');
  expect(styles.snippetFontStyle).toBe('italic');
  expect(styles.hasRowItem).toBe(true);

  await expect(async () => {
    const bumpedOlderBox = await olderRow.boundingBox();
    const bumpedNewerBox = await newerRow.boundingBox();
    expect(bumpedOlderBox).not.toBeNull();
    expect(bumpedNewerBox).not.toBeNull();
    expect(bumpedOlderBox!.y).toBeLessThan(bumpedNewerBox!.y);
  }).toPass();

  // Archiving the conversation removes it from Inbox while leaving the saved draft intact in Drafts.
  await readingPane.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(olderRow).toHaveCount(0);

  await page.getByTestId('mail-sidebar').getByRole('button', { name: /^Drafts\b/u }).first().click();
  const draftsView = page.getByTestId('mail-drafts-view');
  await expect(draftsView.getByText('Draft bump: Thursday evening works great.')).toBeVisible();
  await expect(draftsView.getByText('Standalone draft only')).toBeVisible();
});

test('styles sent messages distinctly in multi-message threads and outside Sent while keeping standalone Sent and spoofed Spam plain', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await fakeMail.createMailbox('Junk', { specialUse: ['\\Junk'] });

  const me = fakeMail.username;
  const aliasEmail = 'maya.work@studio.example';

  // 1. Multi-message thread: Samira starts -> User replies in Sent (read/collapsed)
  //    -> mailing-list echo from Sending Identity arrives in INBOX (unread/expanded).
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [me],
    subject: 'Studio remodel timeline',
    body: 'Can we finalize the cabinetry drawings this week?',
    headers: { 'Message-ID': '<remodel-1@studio.example>' },
    date: hoursAgo(6),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: `Maya Lin <${me}>`,
    to: ['Samira Chen <samira@studio.example>'],
    subject: 'Re: Studio remodel timeline',
    body: 'I sent the revised measurements to the carpenter.',
    headers: {
      'Message-ID': '<remodel-2@studio.example>',
      'In-Reply-To': '<remodel-1@studio.example>',
      References: '<remodel-1@studio.example>',
    },
    date: hoursAgo(5),
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: `Maya Work <${aliasEmail}>`,
    to: ['studio-list@studio.example'],
    subject: 'Re: Studio remodel timeline',
    body: 'List echo: contractor confirmed delivery for Friday morning.',
    headers: {
      'Message-ID': '<remodel-3@list.example>',
      'In-Reply-To': '<remodel-2@studio.example>',
      References: '<remodel-1@studio.example> <remodel-2@studio.example>',
    },
    date: hoursAgo(4),
  });

  // 2. Single-message self-sent thread sitting in INBOX (outside Sent): must style as Sent.
  await fakeMail.deliverMessage({
    from: `Maya Lin <${me}>`,
    to: [me],
    subject: 'Packing checklist note to self',
    body: 'Bring tripod, gaffer tape, and spare batteries.',
    headers: { 'Message-ID': '<self-note-1@studio.example>' },
    date: hoursAgo(3),
    flags: ['\\Seen'],
  });

  // 3. Standalone sent message in Sent only (1 message): plain inside Sent, distinct in All Mail.
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: `Maya Lin <${me}>`,
    to: ['vendor@printshop.example'],
    subject: 'Print proof approval',
    body: 'Approved for press run of 250 copies.',
    headers: { 'Message-ID': '<standalone-sent-1@studio.example>' },
    date: hoursAgo(2),
    flags: ['\\Seen'],
  });

  // 4. Spoofed-From phishing email living exclusively in Spam: must never style as Sent.
  await fakeMail.deliverMessage({
    mailbox: 'Junk',
    from: `Maya Lin <${me}>`,
    to: [me],
    subject: 'Spoofed urgent transfer',
    body: 'Please wire funds immediately.',
    headers: { 'Message-ID': '<spoofed-spam-1@bad.example>' },
    date: hoursAgo(1),
    flags: ['\\Seen'],
  });

  const acct = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  const createIdentityRes = await context.request.post(`${origin}/api/v1/mail/identities`, {
    headers: { Origin: origin },
    data: {
      account_id: acct.id,
      email: aliasEmail,
      display_name: 'Maya Work',
    },
  });
  await expect(createIdentityRes).toBeOK();

  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');

  // Open the multi-message thread from Inbox.
  const remodelRow = listPane.getByRole('button', { name: /Studio remodel timeline/ });
  await expect(remodelRow).toBeVisible();
  await remodelRow.click();
  await expect(readingPane.getByRole('heading', { name: 'Studio remodel timeline', exact: true })).toBeVisible();

  const cards = readingPane.locator('details.mail-conversation-message');
  await expect(cards).toHaveCount(3);

  // Index 0: expanded mailing-list echo from Sending Identity (is_sent=true).
  const expandedSent = cards.nth(0);
  await expect(expandedSent).toHaveJSProperty('open', true);
  await expect(expandedSent).toHaveAttribute('data-sent', 'true');
  await expect(expandedSent.locator('> summary .mail-conversation-from')).toContainText('Maya Work');
  await expect(expandedSent.locator('> summary .mail-conversation-from')).toContainText(aliasEmail);
  await expect(expandedSent.getByTestId('mail-sent-pill')).toHaveText('Sent');

  // Index 1: collapsed Sent-folder reply (is_sent=true).
  const collapsedSent = cards.nth(1);
  await expect(collapsedSent).toHaveJSProperty('open', false);
  await expect(collapsedSent).toHaveAttribute('data-sent', 'true');
  await expect(collapsedSent.locator('> summary .mail-conversation-from')).toContainText('Maya Lin');
  await expect(collapsedSent.locator('> summary .mail-conversation-from')).toContainText(me);
  await expect(collapsedSent.getByTestId('mail-sent-pill')).toHaveText('Sent');

  // Index 2: incoming message from Samira (is_sent=false).
  const incoming = cards.nth(2);
  await expect(incoming).not.toHaveAttribute('data-sent', 'true');
  await expect(incoming.getByTestId('mail-sent-pill')).toHaveCount(0);

  // Verify visual card contract: full width, solid border (never dashed), slim 3px leading edge, distinct tint.
  const geometry = await readingPane.evaluate(() => {
    const sentEl = document.querySelector<HTMLElement>('details.mail-conversation-message[data-sent="true"]');
    const incomingEl = document.querySelector<HTMLElement>('details.mail-conversation-message:not([data-sent="true"])');
    if (!sentEl || !incomingEl) return null;
    const sentCS = getComputedStyle(sentEl);
    const incomingCS = getComputedStyle(incomingEl);
    return {
      sentWidth: Math.round(sentEl.getBoundingClientRect().width),
      incomingWidth: Math.round(incomingEl.getBoundingClientRect().width),
      borderTopStyle: sentCS.borderTopStyle,
      borderLeftStyle: sentCS.borderLeftStyle,
      borderLeftWidth: sentCS.borderLeftWidth,
      sentBg: sentCS.backgroundColor,
      incomingBg: incomingCS.backgroundColor,
    };
  });
  expect(geometry).not.toBeNull();
  expect(Math.abs(geometry!.sentWidth - geometry!.incomingWidth)).toBeLessThanOrEqual(1);
  expect(geometry!.borderTopStyle).toBe('solid');
  expect(geometry!.borderLeftStyle).toBe('solid');
  expect(geometry!.borderLeftWidth).toBe('3px');
  expect(geometry!.sentBg).not.toBe(geometry!.incomingBg);

  // Expanding the collapsed sent reply keeps sent card styling and pill intact.
  await collapsedSent.locator('> summary').click();
  await expect(collapsedSent).toHaveJSProperty('open', true);
  await expect(collapsedSent).toHaveAttribute('data-sent', 'true');
  await expect(collapsedSent.getByTestId('mail-sent-pill')).toHaveText('Sent');

  // Single-message self-sent thread viewed outside Sent (Inbox) gets distinct Sent styling.
  await listPane.getByRole('button', { name: /Packing checklist note to self/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Packing checklist note to self', exact: true })).toBeVisible();
  const selfNoteCard = readingPane.locator('details.mail-conversation-message');
  await expect(selfNoteCard).toHaveCount(1);
  await expect(selfNoteCard).toHaveAttribute('data-sent', 'true');
  await expect(selfNoteCard.getByTestId('mail-sent-pill')).toHaveText('Sent');

  // Account Sent folder: standalone message renders plainly, while multi-message thread keeps Sent styling.
  const accountNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  await accountNav.getByRole('button', { name: /^Sent\b/u }).click();
  await listPane.getByRole('button', { name: /Print proof approval/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Print proof approval', exact: true })).toBeVisible();
  const standaloneInSent = readingPane.locator('details.mail-conversation-message');
  await expect(standaloneInSent).toHaveCount(1);
  await expect(standaloneInSent).not.toHaveAttribute('data-sent', 'true');
  await expect(standaloneInSent.getByTestId('mail-sent-pill')).toHaveCount(0);

  await listPane.getByRole('button', { name: /Studio remodel timeline/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Studio remodel timeline', exact: true })).toBeVisible();
  await expect(readingPane.locator('details.mail-conversation-message[data-sent="true"]')).toHaveCount(2);

  // Unified Sent view: standalone message also renders plainly.
  const unifiedNav = sidebar.getByRole('navigation', { name: 'Unified views' });
  await unifiedNav.getByRole('button', { name: /^Sent\b/u }).click();
  await listPane.getByRole('button', { name: /Print proof approval/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Print proof approval', exact: true })).toBeVisible();
  await expect(readingPane.locator('details.mail-conversation-message')).toHaveCount(1);
  await expect(readingPane.locator('details.mail-conversation-message[data-sent="true"]')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-sent-pill')).toHaveCount(0);

  // All Mail (outside Sent): the same standalone sent message renders with Sent styling.
  await unifiedNav.getByRole('button', { name: /^All Mail\b/u }).click();
  await listPane.getByRole('button', { name: /Print proof approval/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Print proof approval', exact: true })).toBeVisible();
  const standaloneInAllMail = readingPane.locator('details.mail-conversation-message');
  await expect(standaloneInAllMail).toHaveCount(1);
  await expect(standaloneInAllMail).toHaveAttribute('data-sent', 'true');
  await expect(standaloneInAllMail.getByTestId('mail-sent-pill')).toHaveText('Sent');

  // Spam folder: spoofed-From message exclusively in Spam renders plainly (never as Sent).
  await accountNav.locator('.mail-account-toggle[aria-expanded="false"]').click();
  await accountNav.getByRole('button', { name: /^Spam\b/u }).click();
  await listPane.getByRole('button', { name: /Spoofed urgent transfer/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Spoofed urgent transfer', exact: true })).toBeVisible();
  await expect(readingPane.locator('details.mail-conversation-message')).toHaveCount(1);
  await expect(readingPane.locator('details.mail-conversation-message[data-sent="true"]')).toHaveCount(0);
  await expect(readingPane.getByTestId('mail-sent-pill')).toHaveCount(0);

  // Narrow phone viewport (<768px) + forced-colors: sent card keeps solid 3px edge and visible Sent pill without overflow.
  await accountNav.getByRole('button', { name: /^Inbox\b/u }).click();
  await listPane.getByRole('button', { name: /Studio remodel timeline/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Studio remodel timeline', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ forcedColors: 'active' });
  const phoneSent = readingPane.locator('details.mail-conversation-message[data-sent="true"]').first();
  await expect(phoneSent).toBeVisible();
  await expect(phoneSent.getByTestId('mail-sent-pill')).toBeVisible();
  const phoneCheck = await phoneSent.evaluate((el) => {
    const cs = getComputedStyle(el);
    const pill = el.querySelector<HTMLElement>('[data-testid="mail-sent-pill"]');
    const elRect = el.getBoundingClientRect();
    const pillRect = pill?.getBoundingClientRect();
    return {
      borderLeftWidth: cs.borderLeftWidth,
      borderLeftStyle: cs.borderLeftStyle,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      pillInsideCard: Boolean(pillRect && pillRect.right <= elRect.right + 1 && pillRect.width > 0),
    };
  });
  expect(phoneCheck.borderLeftWidth).toBe('3px');
  expect(phoneCheck.borderLeftStyle).toBe('solid');
  expect(phoneCheck.overflowX).toBe(false);
  expect(phoneCheck.pillInsideCard).toBe(true);
});
