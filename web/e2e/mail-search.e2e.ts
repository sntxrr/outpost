import { randomUUID } from 'node:crypto';
import { admin, connectLocalBridgeMailAccount, connectSendingAccount, expect, post, raceKitMessage, searchIn, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

test('searches Email from the / field with filters and from the Command Palette', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Mail is marked read by hand here, so a message that stays open while the
  // searches run is still unread when is:unread looks for it.
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });

  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Quarterly permit renewal',
    body: 'The hazelnut grove permit is due on Friday.',
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    subject: 'Workshop lunch',
    body: 'Bring the permit forms if you have them.',
    flags: ['\\Flagged'],
  });
  await fakeMail.deliverMessage({
    mailbox: 'Trash',
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Old permit draft',
    body: 'Discarded.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(listPane.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();

  // / focuses Workspace Header search pre-scoped to Mail, and Enter opens full Mail results.
  await page.keyboard.press('/');
  const search = page.getByTestId('header-search-input');
  const headerPills = page.getByTestId('header-search-filter');
  await expect(search).toBeFocused();
  await expect(page.getByTestId('header-search-scope')).toContainText('in:mail');

  // Subject and body both match; Trash stays out by default.
  await search.fill('permit');
  await search.press('Enter');
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByRole('status')).toHaveText('2 matching messages');
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Old permit draft/ })).toHaveCount(0);
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ }).locator('mark').first()).toHaveText(/permit/i);

  // Filters add and remove operators in the query, shown as inline lowercase
  // pills inside the header search bar with no duplicate strip below.
  const filterButton = listPane.getByRole('button', { name: 'Filter', exact: true });
  const chips = page.getByTestId('mail-filter');
  await filterButton.click();
  await chips.getByRole('checkbox', { name: 'Include Trash and Spam' }).check();
  await expect(search).toHaveValue('permit');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'permit in:anywhere');
  await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);
  await expect(headerPills).toHaveText(['in:anywhere']);
  await expect(results.getByRole('status')).toHaveText('3 matching messages');
  await expect(results.getByRole('button', { name: /Old permit draft/ })).toBeVisible();
  await chips.getByRole('checkbox', { name: 'Include Trash and Spam' }).uncheck();
  await chips.getByRole('checkbox', { name: 'Starred' }).check();
  await expect(search).toHaveValue('permit');
  await expect(headerPills).toHaveText(['is:flagged']);
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(chips).toBeHidden();

  // Operators typed by hand convert to inline pills on Space, and a result opens in the reading pane.
  await page.getByRole('button', { name: 'Remove filter: is:flagged' }).click();
  await search.fill('from:samira hazelnut');
  await expect(headerPills).toHaveText(['from:samira']);
  await expect(search).toHaveValue('hazelnut');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await results.getByRole('button', { name: /Quarterly permit renewal/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Quarterly permit renewal', exact: true })).toBeVisible();

  // A filter typed by hand becomes an inline pill on Space. An unread result stays open
  // after reading it takes it out of is:unread.
  await page.getByRole('button', { name: 'Remove filter: from:samira' }).click();
  await search.fill('');
  await search.pressSequentially('is:unread');
  await search.press('Space');
  await expect(search).toHaveValue('');
  await expect(headerPills).toHaveText(['is:unread']);
  await search.press('Enter');
  await results.getByRole('button', { name: /Workshop lunch/ }).click();
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await readingPane.getByRole('button', { name: 'Mark read', exact: true }).click();
  await expect(listPane.getByRole('status')).toHaveText('No messages here match these filters.');
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Remove filter: is:unread' }).click();

  // Filters leave quoted phrases alone.
  await searchIn(page, 'mail', '"is:flagged permit"');
  await filterButton.click();
  await chips.getByRole('checkbox', { name: 'Starred' }).check();
  await expect(search).toHaveValue('"is:flagged permit"');
  await expect(headerPills).toHaveText(['is:flagged']);
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === '"is:flagged permit" is:flagged');
  await chips.getByRole('checkbox', { name: 'Starred' }).uncheck();
  await expect(search).toHaveValue('"is:flagged permit"');
  await page.keyboard.press('Escape');
  await expect(chips).toBeHidden();

  await search.fill('');
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();

  // Workspace Header search shows a Mail group, and mail: limits it to Mail.
  await page.keyboard.press('ControlOrMeta+k');
  const dropdown = page.getByTestId('header-search-dropdown');
  const command = page.getByTestId('header-search-input');
  const mailGroup = dropdown.getByRole('group', { name: 'Mail', exact: true });
  await command.fill('hazelnut');
  await expect(mailGroup.getByRole('option', { name: /Quarterly permit renewal/ })).toBeVisible();
  await command.fill('mail:permit');
  await expect(mailGroup.getByRole('option', { name: /Workshop lunch/ })).toBeVisible();
  await expect(dropdown.getByRole('group', { name: /^(Notes|Drive|Contacts|Calendar)$/ })).toHaveCount(0);
  await mailGroup.getByRole('option', { name: /Workshop lunch/ }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && url.searchParams.get('q') === 'permit');
  await expect(readingPane.getByRole('heading', { name: 'Workshop lunch', exact: true })).toBeVisible();
  await expect(search).toHaveValue('permit');

  // See all in Mail carries the query to Mail search.
  await search.fill('');
  await page.keyboard.press('ControlOrMeta+k');
  await command.fill('mail:hazelnut');
  await mailGroup.getByRole('option', { name: 'See all in Mail' }).click();
  await expect(search).toHaveValue('hazelnut');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
});

test('searches older mail on the server and adds what it finds to the results', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  // Older than the 90-day local copy window, so Outpost keeps only its headers.
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Coast walk',
    // The preview Outpost keeps is the first 200 characters; the word comes after.
    body: `${'We walk the cliff path north from the harbour, past the old fishing huts and the dunes. '.repeat(4)}Meet by the lighthouse at noon.`,
    date: '2025-03-01T09:00:00Z',
  });
  // The Mail page opens the newest message, which downloads it; this one.
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    subject: 'Harbour lunch',
    body: 'Fish and chips on Friday.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Coast walk/ })).toBeVisible();

  // The word is only in the part of the body Outpost has not downloaded.
  await page.keyboard.press('/');
  const search = page.getByTestId('header-search-input');
  await expect(search).toBeFocused();
  await search.fill('lighthouse');
  await search.press('Enter');
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByText('No messages match this search.')).toBeVisible();

  const server = results.getByTestId('mail-remote-search');
  await server.getByRole('button', { name: 'Search older mail on server' }).click();
  await expect(server.getByRole('status')).toHaveText('The server found 1 match. Downloaded 1 older message into Outpost.');
  await expect(results.getByRole('button', { name: /Coast walk/ })).toBeVisible();
  await expect(results.getByText('1 matching message', { exact: true })).toBeVisible();

  // A search the server cannot run says why.
  await search.fill('has:attachment');
  await server.getByRole('button', { name: 'Search older mail on server' }).click();
  await expect(server.getByRole('alert')).toHaveText('Add words, a sender, a recipient, a flag or a date to search the server.');

  // A new search starts with a fresh button.
  await searchIn(page, 'mail', 'lighthouse noon');
  await expect(server.getByRole('button', { name: 'Search older mail on server' })).toBeEnabled();
  await expect(server.getByRole('status')).toBeHidden();
  await expect(server.getByRole('alert')).toHaveCount(0);
});

test('keeps search and filters in one row above the list, with Trash and Spam only while searching', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    subject: 'Your November invoice',
    body: 'The invoice is ready.',
  });
  await fakeMail.deliverMessage({
    from: 'Northwind Billing <billing@northwind.example>',
    subject: 'Your October invoice',
    body: 'Paid, thank you.',
    flags: ['\\Seen'],
  });
  await fakeMail.deliverMessage({
    mailbox: 'Trash',
    from: 'Northwind Billing <billing@northwind.example>',
    subject: 'Old invoice draft',
    body: 'Discarded.',
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Your November invoice/ })).toBeVisible();

  // With no filter set, the folder's name, Filter, the layouts and
  // Sync share one row, and nothing sits left of the name.
  const header = listPane.locator('.mail-list-header');
  const search = page.getByTestId('header-search-input');
  await expect(listPane.getByRole('searchbox')).toHaveCount(0);
  const heading = listPane.getByRole('heading', { name: 'Inbox', exact: true });
  await expect(heading).toBeVisible();
  await expect(header.locator('.mail-list-count')).toHaveText('1 unread');
  // No checkboxes appear in the list header or rows.
  await expect(listPane.getByRole('checkbox')).toHaveCount(0);
  await expect(listPane.getByRole('button', { name: 'Unread only' })).toHaveCount(0);
  const filter = listPane.getByRole('button', { name: 'Filter', exact: true });
  const layout = listPane.getByRole('button', { name: 'Reading layout' });
  const sync = listPane.getByRole('button', { name: 'Sync now' });
  const middle = async (locator: typeof heading) => {
    const box = await locator.boundingBox();
    expect(box).not.toBeNull();
    return Math.round(box!.y + box!.height / 2);
  };
  const row = await middle(heading);
  for (const control of [filter, layout, sync]) {
    expect(Math.abs(await middle(control) - row)).toBeLessThanOrEqual(2);
  }
  // The name lines up with the senders below it.
  const sender = listPane.locator('.mail-row-sender').first();
  expect(Math.abs((await heading.boundingBox())!.x - (await sender.boundingBox())!.x)).toBeLessThanOrEqual(2);
  await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);

  // The layout button names itself on hover.
  await layout.hover();
  await expect(page.locator('.ui-tooltip')).toHaveText('Reading layout');

  // Outside a search, Filter offers Unread, Starred and Has attachment, but no Trash and Spam.
  await filter.click();
  const filters = page.getByTestId('mail-filter');
  await expect(filters.getByRole('checkbox')).toHaveCount(3);
  await expect(filters.getByRole('checkbox', { name: 'Unread' })).toBeVisible();
  await expect(filters.getByRole('checkbox', { name: 'Starred' })).toBeVisible();
  await expect(filters.getByRole('checkbox', { name: 'Has attachment' })).toBeVisible();
  await expect(filters.getByRole('checkbox', { name: 'Include Trash and Spam' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(filters).toBeHidden();

  // Unread from Filter shows as a removable inline lowercase pill in the header
  // search bar (with no duplicate strip below), the Filter button shows it is on,
  // and the result count stays in view. The list stays the Inbox: its name and
  // count stay, rows leave out their folder, and today's mail keeps its time.
  await expect(filter).not.toHaveAttribute('data-active');
  await filter.click();
  await filters.getByRole('checkbox', { name: 'Unread' }).check();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(filter).toHaveAttribute('data-active');
  const headerPills = page.getByTestId('header-search-filter');
  await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);
  await expect(headerPills).toHaveText(['is:unread']);
  const results = page.getByTestId('mail-search-results');
  await expect(results.getByRole('status')).toHaveText('1 matching message');
  await expect(heading).toBeVisible();
  await expect(header.locator('.mail-list-count')).toHaveText('1 unread');
  await expect(results.locator('.mail-search-folder')).toHaveCount(0);
  await expect(results.locator('.mail-message-row time').first()).toHaveText(/\d:\d\d/);
  await expect(results.getByRole('status')).toBeInViewport();
  await expect(results.getByRole('button', { name: /Your November invoice/ })).toBeVisible();
  await page.getByRole('button', { name: 'Remove filter: is:unread' }).click();
  await expect(search).toHaveValue('');
  await expect(headerPills).toHaveCount(0);
  await expect(filter).not.toHaveAttribute('data-active');
  await expect(results).toHaveCount(0);

  // The search has exactly one clear button (in the Workspace Header).
  await searchIn(page, 'mail', 'invoice');
  await expect(results.getByRole('status')).toHaveText('2 matching messages');
  await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(1);

  // While searching, Trash and Spam are a choice, and a set filter shows as an inline header pill.
  await filter.click();
  await filters.getByRole('checkbox', { name: 'Include Trash and Spam' }).check();
  await expect(results.getByRole('status')).toHaveText('3 matching messages');
  await page.keyboard.press('Escape');
  await expect(headerPills).toHaveText(['in:anywhere']);
  await expect(search).toHaveValue('invoice');
  await page.getByRole('button', { name: 'Remove filter: in:anywhere' }).click();
  await expect(search).toHaveValue('invoice');
  await expect(headerPills).toHaveCount(0);
  await expect(results.getByRole('status')).toHaveText('2 matching messages');

  // Each hit's folder lines up with the subject above it.
  const hit = results.locator('.mail-message-row').first();
  const subjectX = (await hit.locator('.mail-row-subject').boundingBox())!.x;
  expect(Math.abs((await hit.locator('.mail-search-folder').boundingBox())!.x - subjectX)).toBeLessThanOrEqual(1);

  // One clear button empties the search and brings the list back.
  await page.getByTestId('header-search-clear').click();
  await expect(search).toHaveValue('');
  await expect(results).toHaveCount(0);

  // Ctrl+K from Mail focuses the persistent header search unscoped with Mail hits pinned first.
  await page.keyboard.press('ControlOrMeta+k');
  const dropdown = page.getByTestId('header-search-dropdown');
  const command = page.getByTestId('header-search-input');
  await expect(command).toBeFocused();
  await expect(command).toHaveAttribute('placeholder', 'Search or type > for commands');
  await command.fill('october');
  await expect(dropdown.getByRole('group', { name: 'Mail', exact: true }).getByRole('option', { name: /Your October invoice/ })).toBeVisible();
  await command.press('Escape');
  await expect(command).toHaveValue('');
  await expect(command).toBeFocused();
  await command.press('Escape');
  await expect(dropdown).toHaveCount(0);
});

test('supports has:attachments and in:<accountname> autocomplete, filtering, and inline lowercase pills', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-pw', ['INBOX', 'Sent', 'Drafts']);
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Personal plain dispatch',
    body: 'Dispatch without files.',
  });
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    subject: 'Work attached packet',
    body: '',
    raw: raceKitMessage(
      [{ name: 'packet.txt', type: 'text/plain', data: Buffer.from('Attached packet details.') }],
      'ops@company.example',
    ).replace('Subject: Race kit', 'Subject: Work attached packet'),
  });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work Mail',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-pw',
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Personal plain dispatch/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Work attached packet/ })).toBeVisible();

  const search = page.getByTestId('header-search-input');
  const dropdown = page.getByTestId('header-search-dropdown');
  const results = page.getByTestId('mail-search-results');
  const headerPills = page.getByTestId('header-search-filter');

  // 1. Autocomplete and run `has:attachments` -> converts directly to inline lowercase `has:attachments` pill and matches attached mail.
  await page.keyboard.press('/');
  await expect(page.getByTestId('header-search-scope')).toHaveText('in:mail');
  await search.fill('has:');
  const filtersGroup = dropdown.getByRole('group', { name: 'Filters', exact: true });
  await expect(filtersGroup.locator('[data-operator="has:attachments"]')).toBeVisible();
  await filtersGroup.locator('[data-operator="has:attachments"]').click();
  await expect(search).toHaveValue('');
  await expect(headerPills).toHaveText(['has:attachments']);
  await search.press('Enter');
  await expect(results.getByRole('button', { name: /Work attached packet/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Personal plain dispatch/ })).toHaveCount(0);
  await expect(headerPills).toHaveText(['has:attachments']);
  await expect(listPane.getByRole('list', { name: 'Filters in use' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove filter: has:attachments' }).click();
  await expect(results).toHaveCount(0);

  // 2. Autocomplete `in:personal`, swap via Backspace, and type `in:"work mail"` + Space -> filters per account with inline pills.
  await page.keyboard.press('/');
  await search.fill('in:per');
  await expect(filtersGroup.locator('[data-operator="in:personal"]')).toBeVisible();
  await filtersGroup.locator('[data-operator="in:personal"]').click();
  await expect(search).toHaveValue('');
  await expect(headerPills).toHaveText(['in:personal']);
  await search.press('Enter');
  await expect(results.getByRole('button', { name: /Personal plain dispatch/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Work attached packet/ })).toHaveCount(0);
  await expect(headerPills).toHaveText(['in:personal']);

  // One-press Backspace removes `in:personal` while keeping focus, then typing `in:"work mail"` + Space converts cleanly to inline pill.
  await search.focus();
  await search.press('Backspace');
  await expect(headerPills).toHaveCount(0);
  await expect(results).toHaveCount(0);

  await search.pressSequentially('in:"work mail"');
  await search.press('Space');
  await expect(headerPills).toHaveText(['in:"work mail"']);
  await search.press('Enter');
  await expect(results.getByRole('button', { name: /Work attached packet/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Personal plain dispatch/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove filter: in:"work mail"' }).click();
  await expect(results).toHaveCount(0);
});

test('clears active search and resets header search bar when clicking Inbox, another folder, a unified view, or Outbox', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    subject: 'Quarterly permit renewal',
    body: 'The hazelnut grove permit is due on Friday.',
  });
  await fakeMail.deliverMessage({
    from: 'Devon Ortiz <devon@workshop.example>',
    subject: 'Workshop lunch',
    body: 'Tacos at noon.',
  });
  await fakeMail.deliverMessage({
    mailbox: 'Sent',
    from: fakeMail.username,
    to: ['samira@studio.example'],
    subject: 'Sent confirmation',
    body: 'Confirmed for Friday.',
  });

  const account = await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: 0 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();

  // Seed one permanently failed Outbox entry so Outbox is reachable without timer races.
  await fakeMail.setPassword(fakeMail.username, 'rotated-outbox-pw');
  const draft = await post<{ id: string; etag: string }>(context, origin, '/mail/drafts', {
    account_id: account.id,
    to: [{ address: 'samira@studio.example' }],
    subject: 'Outbox queued note',
    body_text: 'Waiting in outbox.',
  });
  const sendRes = await context.request.post(`${origin}/api/v1/mail/drafts/${draft.id}/send`, {
    headers: {
      Origin: origin,
      'If-Match': draft.etag,
      'Idempotency-Key': randomUUID(),
    },
  });
  await expect(sendRes).toBeOK();

  const sidebar = page.getByTestId('mail-sidebar');
  const accountNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const unifiedNav = sidebar.getByRole('navigation', { name: 'Unified views' });
  const outboxNav = page.getByTestId('mail-outbox-nav');
  await expect(outboxNav).toBeVisible();

  const search = page.getByTestId('header-search-input');
  const results = page.getByTestId('mail-search-results');

  // 1. Clicking the already-selected Inbox clears ?q=, resets the header search bar, and shows all Inbox mail.
  await searchIn(page, 'mail', 'permit');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'permit');
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();
  await expect(results.getByRole('button', { name: /Workshop lunch/ })).toHaveCount(0);

  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && !url.searchParams.has('q'));
  await expect(search).toHaveValue('');
  await expect(page.getByTestId('header-search-filter')).toHaveCount(0);
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();

  // 2. Clicking another folder (Sent) clears an active search with filter pills too.
  await searchIn(page, 'mail', 'from:samira permit');
  await expect(page.getByTestId('header-search-filter')).toHaveText(['from:samira']);
  await expect(results).toBeVisible();

  await accountNav.getByRole('button', { name: /^Sent\b/ }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && !url.searchParams.has('q'));
  await expect(search).toHaveValue('');
  await expect(page.getByTestId('header-search-filter')).toHaveCount(0);
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('heading', { name: 'Sent', exact: true })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Sent confirmation/ })).toBeVisible();

  // 3. Clicking a unified view (All Inboxes) clears active search.
  await searchIn(page, 'mail', 'permit');
  await expect(results).toBeVisible();
  await unifiedNav.getByRole('button', { name: /^All Inboxes\b/ }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && !url.searchParams.has('q'));
  await expect(search).toHaveValue('');
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', exact: true })).toBeVisible();

  // 4. Clicking Outbox while search is active clears search and opens OutboxView.
  await searchIn(page, 'mail', 'permit');
  await expect(results).toBeVisible();
  await outboxNav.click();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && !url.searchParams.has('q'));
  await expect(search).toHaveValue('');
  await expect(results).toHaveCount(0);
  await expect(page.getByTestId('mail-outbox')).toBeVisible();
  await expect(page.getByTestId('mail-outbox-row').filter({ hasText: 'Outbox queued note' })).toBeVisible();

  // 5. At phone width, opening Mailboxes from an active search and tapping Inbox clears ?q= after history.back().
  const collapsed = accountNav.locator('.mail-account-toggle[aria-expanded="false"]').first();
  if ((await collapsed.count()) > 0) await collapsed.click();
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(search).toBeHidden();
  await searchIn(page, 'mail', 'permit');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'permit');
  await expect(results.getByRole('button', { name: /Quarterly permit renewal/ })).toBeVisible();

  await listPane.getByRole('button', { name: 'Mailboxes' }).click();
  await expect(page.getByTestId('pillar-sidebar')).toBeVisible();
  await accountNav.getByRole('button', { name: /^Inbox\b/ }).click();
  await expect(page.getByTestId('pillar-sidebar')).toBeHidden();
  await expect(page).toHaveURL((url) => url.pathname === '/mail' && !url.searchParams.has('q') && !url.searchParams.has('view'));
  await expect(search).toBeHidden();
  await expect(results).toHaveCount(0);
  await expect(listPane.getByRole('button', { name: /Workshop lunch/ })).toBeVisible();
});
