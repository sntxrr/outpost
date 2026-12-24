import { expect, openAddCalendarAccount, openCalendarConnection, pickCalendarProvider, post, setUpProvider, test } from './instance';

// The smoke Instance cannot reach a real CalDAV provider, so discovery is
// answered by a page route. Connecting, listing, the sidebar and Safe
// Disconnect run against the real backend.
test('connects a CalDAV account from Settings, shows its calendars, and disconnects safely', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'caldav-connect@example.test',
    password: 'outpost CalDAV connect password',
  });
  await page.goto('/settings/sync-dav');
  await expect(page).toHaveURL(/\/settings\/calendar-contacts$/);

  // Admin: a provider app keeps its client secret server-side.
  const { card: fastmail, dialog: setup } = await setUpProvider(page, 'Fastmail');
  await setup.getByLabel('Authorization URL').fill('https://login.fastmail.example/authorize');
  await setup.getByLabel('Token URL').fill('https://login.fastmail.example/token');
  await setup.getByLabel('Client ID').fill('outpost-smoke');
  await setup.getByLabel('Client secret').fill('smoke client secret');
  await setup.getByLabel('Scopes').fill('caldav');
  await setup.getByRole('button', { name: 'Save and turn on' }).click();
  await expect(setup).toHaveCount(0);
  await expect(fastmail.getByTestId('provider-status')).toContainText('Sign in with Fastmail is on');
  await expect(fastmail.getByTestId('provider-status')).toContainText('Client secret saved');
  await expect(page.getByText('smoke client secret')).toHaveCount(0);
  await page.goto('/settings/calendar-contacts');

  const dialog = await openAddCalendarAccount(page);
  const accounts = dialog.getByRole('form', { name: 'Connect an account' });
  await expect(dialog.getByText(/app-specific password/)).toBeVisible();
  await pickCalendarProvider(page, 'Fastmail');
  await expect(accounts.getByRole('radio', { name: 'Sign in with Fastmail' })).toBeVisible();
  await pickCalendarProvider(page, 'Other CalDAV server');

  // The real outbound policy refuses loopback addresses.
  await accounts.getByLabel('Server URL').fill('http://127.0.0.1:9/dav/');
  await accounts.getByLabel('Username').fill('jane@example.test');
  await accounts.getByLabel('App password').fill('provider app password');
  await accounts.getByRole('button', { name: 'Find calendars and address books' }).click();
  await expect(accounts.getByRole('alert')).toContainText('outbound policy');

  const server = 'https://caldav.example.invalid/';
  await page.route('**/api/v1/sync/connections/caldav/discover', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ provider: 'generic', server_url: server, username: 'jane@example.test' });
    await route.fulfill({ json: { calendars: [
      { href: server + 'calendars/jane/home/', name: 'Home', color: '#aa3300', writable: true },
      { href: server + 'calendars/jane/holidays/', name: 'Holidays', color: '#118833' },
    ] } });
  });
  await accounts.getByLabel('Server URL').fill(server);
  await accounts.getByRole('button', { name: 'Find calendars and address books' }).click();
  const picker = page.getByRole('form', { name: 'Found 2 calendars' });
  await expect(picker.getByRole('heading', { name: 'Found 2 calendars' })).toBeFocused();
  await expect(picker.getByText('read only on the provider')).toBeVisible();
  await picker.getByRole('checkbox', { name: /Holidays/ }).uncheck();
  await picker.getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Connected jane@example.test' })).toBeVisible();
  await expect(dialog).toHaveCount(0);

  const card = await openCalendarConnection(page, 'caldav.example.invalid · jane@example.test');
  await expect(card.getByRole('list', { name: /Calendars in/ }).getByRole('listitem').filter({ hasText: 'Home' })).toContainText('Following');
  // The fixture host does not exist, so the first sync reports an error.
  await expect(card.getByRole('status').first()).toContainText('Sync failed');

  // Writability waits for a server-side discovery, which cannot reach the
  // fixture host, so a route reports what the provider would grant. The
  // read-only switches still change the real backend.
  const listed: Record<string, number> = {};
  await page.route((url) => url.pathname === '/api/v1/sync/connections', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const item of body.items) {
      Object.assign(item, listed);
      for (const collection of item.collections ?? []) collection.remote_writable = true;
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();

  // A writable provider Calendar syncs both ways until the User makes it read
  // only. The row says only that it is followed: its switch shows the rest.
  const calendarsList = card.getByRole('list', { name: /Calendars in/ });
  const homeRow = calendarsList.getByRole('listitem').filter({ hasText: 'Home' });
  await expect(card).toContainText('jane@example.test · Two-way sync');
  await expect(homeRow.getByText('Following', { exact: true })).toBeVisible();
  const homeSwitch = card.getByRole('switch', { name: 'Read only: Home' });
  await homeSwitch.check();
  await expect(homeSwitch).toBeChecked();
  await expect(homeRow.getByText('Following', { exact: true })).toBeVisible();
  // A switch ignores clicks until its last change is saved.
  await expect(homeSwitch).not.toHaveAttribute('aria-busy', 'true');
  await homeSwitch.uncheck();
  await expect(homeSwitch).not.toBeChecked();
  const accountSwitch = card.getByRole('switch', { name: 'Make the whole account read only' });
  await expect(accountSwitch).not.toHaveAttribute('aria-busy', 'true');
  await accountSwitch.check();
  await expect(card).toContainText('jane@example.test · Read only');
  await expect(homeRow).toContainText('Following · Read only for this account');
  await expect(homeSwitch).toBeDisabled();
  await expect(accountSwitch).not.toHaveAttribute('aria-busy', 'true');
  await accountSwitch.uncheck();
  await expect(homeRow.getByText('Following', { exact: true })).toBeVisible();
  await expect(homeSwitch).toBeEnabled();

  // The conflict policy is one collapsed row that names the current choice,
  // stored by the real backend.
  const conflictRow = card.getByTestId('sync-conflict-policy');
  const policy = card.getByRole('group', { name: /When your edit and a provider change collide/ });
  await expect(conflictRow.locator('summary')).toHaveText('When edits conflictAsk me to review it');
  await expect(policy).toBeHidden();
  await conflictRow.locator('summary').click();
  await expect(policy.getByRole('radio', { name: 'Ask me to review it' })).toBeChecked();
  await policy.getByRole('radio', { name: 'Send my edit again' }).check();
  await expect(conflictRow.locator('summary')).toContainText('Send my edit again');
  await page.reload();
  await expect(conflictRow.locator('summary')).toContainText('Send my edit again');
  await conflictRow.locator('summary').click();
  await expect(policy.getByRole('radio', { name: 'Send my edit again' })).toBeChecked();
  await policy.getByRole('radio', { name: 'Ask me to review it' }).check();
  await expect(conflictRow.locator('summary')).toContainText('Ask me to review it');
  await page.reload();
  await expect(conflictRow.locator('summary')).toContainText('Ask me to review it');

  // Stop following sits in the row's menu and asks first.
  await calendarsList.getByRole('button', { name: 'More for Home' }).click();
  await page.getByRole('menuitem', { name: 'Stop following' }).click();
  const stop = page.getByRole('dialog', { name: 'Stop following Home?' });
  await stop.getByRole('button', { name: 'Cancel' }).click();
  await expect(stop).toHaveCount(0);

  // On a phone the switches drop under the name and line up on the right.
  await page.setViewportSize({ width: 390, height: 844 });
  const name = (await homeRow.getByText('Home', { exact: true }).boundingBox())!;
  const readOnly = (await homeRow.getByRole('switch', { name: 'Read only: Home' }).boundingBox())!;
  const shown = (await homeRow.getByRole('switch', { name: 'Show Home on other devices' }).boundingBox())!;
  expect(readOnly.y).toBeGreaterThan(name.y + name.height);
  expect(shown.y).toBeGreaterThan(readOnly.y);
  expect(Math.abs(shown.x - readOnly.x)).toBeLessThan(2);
  // The account's status sits right under its address; its buttons come after.
  const address = (await card.getByText('jane@example.test · Two-way sync').boundingBox())!;
  const status = (await card.getByRole('status').filter({ hasText: 'Sync failed' }).boundingBox())!;
  const more = (await card.getByRole('button', { name: /^More for caldav/ }).boundingBox())!;
  expect(status.y).toBeGreaterThanOrEqual(address.y + address.height);
  expect(more.y).toBeGreaterThanOrEqual(status.y + status.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1440, height: 900 });

  // The change counts and the conflicts come from routes. The backend's side
  // is covered by TestSyncConflictOverwriteHTTP and its siblings.
  // A copy is offered the first writable Calendar: the Workspace's starting one.
  const calendars = await (await context.request.get(origin + '/api/v1/calendars')).json() as { items: { id: string; name: string }[] };
  const starting = calendars.items.find(({ name }) => name === 'Calendar')!;
  const remote = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:garden\r\nSUMMARY:Garden club (provider)\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const local = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:garden\r\nSUMMARY:Garden club (mine)\r\nLOCATION:Allotment\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const conflictFixture = (id: string, summary: string, reason = 'changed_remotely') => ({
    id, connection_id: 'syc_x', collection_id: 'syl_x', kind: 'event', item_id: 'evt_' + id, event_id: 'evt_' + id, summary, reason,
    local_op: 'put', created_at: '2027-03-01T10:00:00Z', etag: `"${id}-1"`,
  });
  // A Contact and a Contact Group conflict from a provider Address Book.
  const friends = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const cards = {
    sco_ada: {
      id: 'sco_ada', connection_id: 'syc_x', collection_id: 'syl_book', kind: 'contact', item_id: 'cnt_ada', event_id: '', summary: 'Ada by phone',
      reason: 'changed_remotely', local_op: 'put', created_at: '2027-03-01T10:00:00Z', etag: '"sco_ada-1"',
      calendar_id: '', address_book_id: friends.id, writable: true,
      remote_icalendar: 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ada\r\nFN:Ada by phone\r\nEND:VCARD\r\n',
      local_icalendar: 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ada\r\nFN:Ada Local\r\nEND:VCARD\r\n',
      changes: [{ field: 'name', label: 'Name', remote: 'Ada by phone', local: 'Ada Local' }],
    },
    sco_pals: {
      id: 'sco_pals', connection_id: 'syc_x', collection_id: 'syl_book', kind: 'group', item_id: '', event_id: '', summary: 'Pals',
      reason: 'deleted_remotely', local_op: 'put', created_at: '2027-03-01T10:00:00Z', etag: '"sco_pals-1"',
      calendar_id: '', address_book_id: friends.id, writable: false, remote_icalendar: '',
      local_icalendar: 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:pals\r\nFN:Pals\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n',
      changes: [{ field: 'name', label: 'Name', remote: '', local: 'Pals' }],
    },
  };
  const all = [
    conflictFixture('sco_garden', 'Garden club'), conflictFixture('sco_book', 'Book club', 'rejected'),
    conflictFixture('sco_lunch', 'Team lunch'), conflictFixture('sco_choir', 'Choir'), conflictFixture('sco_picnic', 'Picnic'),
  ];
  let remaining = [...all];
  const resolutions: { action: string; id: string; headers: Record<string, string>; body: unknown }[] = [];
  Object.assign(listed, { pending_changes: 2, failed_changes: 1, conflicts: remaining.length });
  await page.route('**/api/v1/sync/connections/*/conflicts*', (route) => route.fulfill({ json: { items: remaining } }));
  await page.route('**/api/v1/sync/connections/*/conflicts/keep-remote', async (route) => {
    resolutions.push({ action: 'keep-remote-all', id: '', headers: route.request().headers(), body: route.request().postDataJSON() });
    const resolved = remaining.length;
    remaining = [];
    listed.conflicts = 0;
    await route.fulfill({ json: { resolved } });
  });
  await page.route('**/api/v1/sync/conflicts/*', (route) => {
    const card = Object.values(cards).find(({ id }) => route.request().url().endsWith('/' + id));
    if (card) return route.fulfill({ json: card });
    const conflict = all.find(({ id }) => route.request().url().endsWith('/' + id))!;
    return route.fulfill({ json: {
      ...conflict, calendar_id: 'cal_home', writable: conflict.reason !== 'rejected', local_icalendar: local, remote_icalendar: remote,
      changes: [
        { field: 'summary', label: 'Title', remote: 'Garden club (provider)', local: 'Garden club (mine)' },
        { field: 'location', label: 'Location', remote: '', local: 'Allotment' },
      ],
    } });
  });
  await page.route('**/api/v1/sync/conflicts/*/*', async (route) => {
    const request = route.request();
    const [, id, action] = new URL(request.url()).pathname.match(/conflicts\/([^/]+)\/([^/]+)$/)!;
    resolutions.push({ action: action!, id: id!, headers: request.headers(), body: request.postDataJSON() });
    remaining = remaining.filter((conflict) => conflict.id !== id);
    listed.conflicts = remaining.length;
    await route.fulfill(action?.startsWith('duplicate') ? { status: 201, json: { id: 'copy' } } : { status: 204 });
  });
  await page.reload();
  await expect(card).toContainText('2 changes waiting to send (1 retrying) · 5 conflicts to review');

  // The live count opens the drawer.
  await card.getByRole('button', { name: '5 conflicts to review' }).click();
  const drawer = page.getByRole('dialog', { name: /^Conflicts in / });
  await expect(drawer.getByRole('button', { name: 'Close' })).toBeFocused();
  const item = (summary: string) => drawer.locator('details.sync-conflict').filter({ hasText: summary });
  await expect(item('Garden club')).toContainText('Garden club · Changed on the provider first');
  await expect(item('Book club')).toContainText('Book club · The provider refused the change');

  // Changed fields, then the raw comparison, then overwrite with If-Match.
  const garden = item('Garden club');
  await garden.locator('summary').first().click();
  const fields = garden.getByRole('table', { name: 'What changed' });
  await expect(fields.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Title' }) }))
    .toContainText('Garden club (provider)Garden club (mine)');
  await expect(fields.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Location' }) }))
    .toContainText('Not setAllotment');
  await garden.getByText('Raw iCalendar').click();
  await expect(garden.getByLabel('Provider version')).toContainText('Garden club (provider)');
  await expect(garden.getByLabel('Your version')).toContainText('Garden club (mine)');
  await garden.getByRole('button', { name: 'Overwrite remote with my edit' }).click();
  await expect(drawer.getByText('Sending your edit of Garden club to the provider.')).toBeVisible();
  await expect(item('Garden club')).toHaveCount(0);
  expect(resolutions.at(-1)).toMatchObject({ action: 'overwrite', id: 'sco_garden', headers: { 'if-match': '"sco_garden-1"' } });

  // A refused edit cannot overwrite, but it can be kept as a separate event.
  const book = item('Book club');
  await book.locator('summary').first().click();
  await expect(book.getByRole('button', { name: 'Overwrite remote with my edit' })).toBeDisabled();
  await expect(book.getByRole('combobox', { name: 'Calendar for the copy' })).toHaveValue(starting.id);
  await book.getByRole('button', { name: 'Duplicate as a separate item' }).click();
  await expect(drawer.getByText('Saved your edit of Book club as a separate event.')).toBeVisible();
  const copied = resolutions.at(-1)!;
  expect(copied).toMatchObject({ action: 'duplicate', id: 'sco_book', body: { target_id: starting.id } });
  expect(copied.headers['idempotency-key']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  // One Keep remote, then Keep remote for the rest up to the last one listed.
  const lunch = item('Team lunch');
  await lunch.locator('summary').first().click();
  await lunch.getByRole('button', { name: 'Keep remote' }).click();
  await expect(item('Team lunch')).toHaveCount(0);
  expect(resolutions.at(-1)).toMatchObject({ action: 'keep-remote', id: 'sco_lunch' });
  await drawer.getByRole('button', { name: 'Keep remote for all' }).click();
  await drawer.getByRole('button', { name: 'Keep remote for all 2' }).click();
  await expect(drawer.getByText('Kept the provider\'s version of 2 events.')).toBeVisible();
  await expect(drawer.getByText('Nothing left to review.')).toBeVisible();
  expect(resolutions.at(-1)).toMatchObject({ action: 'keep-remote-all', body: { through_id: 'sco_picnic' } });
  await drawer.getByRole('button', { name: 'Close' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(card).toContainText('2 changes waiting to send (1 retrying)');
  await expect(card.getByRole('button', { name: /conflicts? to review/ })).toHaveCount(0);

  // The calendar sidebar's count opens the same drawer.
  // Contact conflicts compare vCards, copy into a writable Address Book, and
  // a Contact Group cannot be copied.
  remaining = [cards.sco_ada, cards.sco_pals] as unknown as typeof remaining;
  listed.conflicts = 2;
  await page.reload();
  await card.getByRole('button', { name: '2 conflicts to review' }).click();
  const ada = item('Ada by phone');
  await ada.locator('summary').first().click();
  await expect(ada.getByRole('table', { name: 'What changed' })).toContainText('Ada by phoneAda Local');
  await ada.getByText('Raw vCard').click();
  await expect(ada.getByLabel('Your version')).toContainText('FN:Ada Local');
  await expect(ada.getByRole('combobox', { name: 'Address Book for the copy' })).toHaveValue(friends.id);
  await ada.getByRole('button', { name: 'Duplicate as a separate item' }).click();
  await expect(drawer.getByText('Saved your edit of Ada by phone as a separate Contact.')).toBeVisible();
  expect(resolutions.at(-1)).toMatchObject({ action: 'duplicate-contact', id: 'sco_ada', body: { target_id: friends.id } });
  const pals = item('Pals');
  await pals.locator('summary').first().click();
  await pals.getByText('Raw vCard').click();
  await expect(pals.getByText('The provider deleted this Contact Group.')).toBeVisible();
  await expect(pals.getByText(/may not change this provider Address Book/)).toBeVisible();
  await expect(pals.getByRole('button', { name: 'Duplicate as a separate item' })).toHaveCount(0);
  await expect(pals.getByRole('button', { name: 'Overwrite remote with my edit' })).toBeDisabled();
  await drawer.getByRole('button', { name: 'Close' }).click();

  // The calendar sidebar stays uncluttered: no inline Sync now, status lines, or
  // conflict links — only a warning icon on the account heading that opens its Settings page.
  remaining = [all[0]!];
  listed.conflicts = 1;
  await page.goto('/calendar');
  const calendarSidebar = page.getByTestId('pillar-sidebar');
  await expect(calendarSidebar.getByRole('button', { name: /Sync now/ })).toHaveCount(0);
  await expect(calendarSidebar.getByRole('button', { name: '1 conflict to review' })).toHaveCount(0);
  await expect(calendarSidebar.getByText(/Following|Sync failed|Two-way sync/)).toHaveCount(0);
  const warning = calendarSidebar.getByRole('link', { name: 'Sync needs attention for caldav.example.invalid · jane@example.test' });
  await expect(warning).toBeVisible();
  await warning.click();
  await expect(page).toHaveURL(/\/settings\/calendar-contacts\/.+$/);
  await card.getByRole('button', { name: '1 conflict to review' }).click();
  await expect(page.getByRole('dialog', { name: /^Conflicts in / }).locator('details.sync-conflict')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'wait' });

  await page.goto('/calendar');
  const sidebar = page.getByRole('heading', { name: 'caldav.example.invalid · jane@example.test' });
  await expect(sidebar).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Show Home' })).toBeChecked();
  // The real backend has not seen the provider grant write access yet, so Home shows a read-only lock icon.
  const homeSidebarRow = calendarSidebar.locator('.calendar-collection-row').filter({ hasText: 'Home' });
  await expect(homeSidebarRow.getByRole('img', { name: 'Read only', exact: true })).toBeVisible();
  await expect(calendarSidebar.getByText('Read only · Following')).toHaveCount(0);

  await openCalendarConnection(page, 'caldav.example.invalid · jane@example.test');
  // A background refresh of the count (the event stream reconnecting, the
  // window regaining focus) leaves the choice open; the backend still checks
  // the count it is sent. The route lets the first count through and holds
  // every later one until the end.
  let counts = 0;
  let releaseRecounts = () => {};
  const recountsReleased = new Promise<void>((release) => { releaseRecounts = release; });
  let recountArrived = () => {};
  const recountHeld = new Promise<void>((arrived) => { recountArrived = arrived; });
  await page.route('**/api/v1/sync/connections/*/disconnect', async (route) => {
    if (route.request().method() !== 'GET' || ++counts === 1) return route.fallback();
    recountArrived();
    await recountsReleased;
    await route.fallback();
  });
  try {
    await card.getByRole('button', { name: 'Disconnect' }).click();
    const dialog = page.getByRole('dialog', { name: /Disconnect/ });
    await expect(dialog).toContainText('0 events affected');
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await recountHeld;
    await dialog.getByRole('radio', { name: 'Keep as local Calendars' }).check();
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByTestId('toast').filter({ hasText: 'Kept 0 events as local Calendars.' })).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(page).toHaveURL(/\/settings\/calendar-contacts$/);
    await expect(page.getByTestId('sync-empty')).toBeVisible();
  } finally {
    releaseRecounts();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

// Discovery and the provider's cards are page routes; connecting, the
// read-only Address Book, and Safe Disconnect run against the real backend.
test('follows a provider Address Book as a read-only copy that Contacts can be copied out of', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'carddav-connect@example.test',
    password: 'outpost CardDAV connect password',
  });
  const mine = await post<{ id: string }>(context, origin, '/address-books', { name: 'Mine' });
  await page.goto('/settings/sync-dav');
  const server = 'https://dav.example.invalid/';
  await page.route('**/api/v1/sync/connections/caldav/discover', (route) => route.fulfill({ json: {
    calendars: [{ href: server + 'calendars/jane/home/', name: 'Home', color: '#aa3300', writable: true }],
    address_books: [
      { href: server + 'addressbooks/jane/people/', name: 'People' },
      { href: server + 'addressbooks/jane/old/', name: 'Old friends' },
    ],
  } }));
  const accounts = (await openAddCalendarAccount(page)).getByRole('form', { name: 'Connect an account' });
  await pickCalendarProvider(page, 'Other CalDAV server');
  await accounts.getByLabel('Server URL').fill(server);
  await accounts.getByLabel('Username').fill('jane@example.test');
  await accounts.getByLabel('App password').fill('provider app password');
  await accounts.getByRole('button', { name: 'Find calendars and address books' }).click();
  const picker = page.getByRole('form', { name: 'Found 1 calendar and 2 address books' });
  await expect(picker.getByRole('heading', { name: 'Found 1 calendar and 2 address books' })).toBeFocused();
  await picker.getByRole('group', { name: 'Calendars to follow' }).getByRole('checkbox', { name: /Home/ }).uncheck();
  await picker.getByRole('group', { name: 'Address Books to follow' }).getByRole('checkbox', { name: /Old friends/ }).uncheck();
  await picker.getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Connected jane@example.test' })).toBeVisible();

  const card = await openCalendarConnection(page, 'dav.example.invalid · jane@example.test');
  await expect(card.getByRole('list', { name: /Address Books in/ }).getByRole('listitem').filter({ hasText: 'People' })).toContainText('Following');
  // Unchecked collections are listed again after the first successful sync.
  await expect(card.getByRole('list', { name: /Calendars in/ })).toHaveCount(0);

  // The mirror is a real, read-only Address Book; the provider's cards are routed in.
  const books = await (await context.request.get('/api/v1/address-books')).json() as { items: { id: string; name: string; writable: boolean }[] };
  const people = books.items.find(({ name }) => name === 'People');
  expect(people).toMatchObject({ writable: false });
  const ada = { id: 'cnt_ada', etag: '"ada-1"', first_name: 'Ada', last_name: 'Lovelace', display_name: 'Ada Lovelace', organization: '' };
  await page.route((url) => url.pathname === `/api/v1/address-books/${people!.id}/contacts`, (route) =>
    route.fulfill({ json: { items: [ada] } }));
  await page.route((url) => url.pathname === `/api/v1/address-books/${people!.id}/contacts/bulk`, async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      action: 'copy', destination_book_id: mine.id, contacts: [{ id: ada.id, if_match: ada.etag }],
    });
    await route.fulfill({ json: { count: 1 } });
  });
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'People · Read only' }).click();
  await expect(page.getByText('This Address Book is read only.')).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'New Contact' })).toHaveCount(0);
  await expect(page.getByTestId('header-new-primary')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'New Group' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Ada Lovelace' }).click({ button: 'right' });
  const readOnlyMenu = page.getByRole('menu');
  await expect(readOnlyMenu.getByRole('menuitem', { name: 'Move to address book…' })).toHaveCount(0);
  await expect(readOnlyMenu.getByRole('menuitem', { name: 'Move to Trash', exact: true })).toHaveCount(0);
  await readOnlyMenu.getByRole('menuitem', { name: 'Copy to address book…' }).click();
  const copy = page.getByRole('dialog', { name: 'Copy 1 Contact' });
  await copy.getByLabel('Destination Address Book').selectOption({ label: 'Mine' });
  await copy.getByRole('button', { name: 'Copy Contacts' }).click();
  await expect(page.getByText('Copied 1 Contact to Mine.')).toBeVisible();

  await openCalendarConnection(page, 'dav.example.invalid · jane@example.test');
  await card.getByRole('button', { name: 'Disconnect' }).click();
  const dialog = page.getByRole('dialog', { name: /Disconnect/ });
  await expect(dialog).toContainText('0 contacts affected');
  await dialog.getByRole('radio', { name: 'Keep as local Address Books' }).check();
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Kept 0 contacts as local Address Books.' })).toBeVisible();
  const kept = await (await context.request.get('/api/v1/address-books')).json() as { items: { name: string; writable: boolean }[] };
  expect(kept.items.find(({ name }) => name === 'People')).toMatchObject({ writable: true });
});

// A writable synced Address Book is answered by page routes, because the smoke
// Instance cannot reach a provider; the local Address Book is real.
test('warns before a change that also deletes or adds Contacts at the provider', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'carddav-warning@example.test',
    password: 'outpost CardDAV warning password',
  });
  const mine = await post<{ id: string }>(context, origin, '/address-books', { name: 'Mine' });
  await post(context, origin, `/address-books/${mine.id}/contacts`, { first_name: 'Local', last_name: 'Person' });
  await post(context, origin, `/address-books/${mine.id}/contacts`, { first_name: 'Second', last_name: 'Person' });
  const phone = 'abk_00000000-0000-7000-8000-0000000000aa';
  await page.route((url) => url.pathname === '/api/v1/address-books', async (route) => {
    const real = await route.fetch();
    const body = await real.json() as { items: Record<string, unknown>[] };
    const local = body.items.find(({ id }) => id === mine.id)!;
    body.items.push({ ...local, id: phone, name: 'Phone', slug: 'phone', writable: true,
      sync_connection_id: 'syc_00000000-0000-7000-8000-0000000000aa' });
    await route.fulfill({ response: real, json: body });
  });
  const ada = { id: 'cnt_ada', etag: '"ada-1"', first_name: 'Ada', last_name: 'Lovelace', display_name: 'Ada Lovelace', organization: '' };
  const grace = { id: 'cnt_grace', etag: '"grace-1"', first_name: 'Grace', last_name: 'Hopper', display_name: 'Grace Hopper', organization: '' };
  await page.route((url) => url.pathname.startsWith(`/api/v1/address-books/${phone}/`), (route) =>
    route.fulfill({ json: { items: new URL(route.request().url()).pathname.endsWith('/contacts') ? [ada, grace] : [] } }));
  const warning = 'They will also be deleted from the provider account this Address Book syncs with.';

  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Phone', exact: true }).click();
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  await page.getByRole('button', { name: 'Grace Hopper' }).click({ modifiers: ['Shift'] });
  await page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
  const remove = page.getByRole('dialog', { name: /^Move 2 Contacts/ });
  await expect(remove).toContainText(warning);
  await remove.getByRole('button', { name: 'Cancel' }).click();
  await expect(remove).toHaveCount(0);

  await page.getByRole('button', { name: 'Mine', exact: true }).click();
  await page.getByRole('button', { name: 'Local Person' }).click();
  await page.getByRole('button', { name: 'Second Person' }).click({ modifiers: ['Shift'] });
  await page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(remove).toBeVisible();
  await expect(remove).not.toContainText('provider');
  await remove.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to address book' }).click();
  const move = page.getByRole('dialog', { name: 'Move 2 Contacts' });
  await expect(move).not.toContainText('provider');
  await move.getByLabel('Destination Address Book').selectOption({ label: 'Phone' });
  await expect(move).toContainText('They will be added to the provider account Phone syncs with.');
});

// Discovery is a page route; connecting, the DAV switches and the native
// CardDAV requests run against the real backend.
test('shows a followed Address Book to native DAV clients only after the User turns it on', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'dav-exposure@example.test',
    password: 'outpost DAV exposure password',
  });
  const credential = await post<{ password: string }>(context, origin, '/me/app-passwords', { label: 'Phone' });
  const { username, contacts_home_url } = await (await context.request.get('/api/v1/me/dav')).json() as
    { username: string; contacts_home_url: string };
  const auth = { Authorization: 'Basic ' + Buffer.from(username + ':' + credential.password).toString('base64') };
  const home = new URL(contacts_home_url).pathname;
  const native = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, headers: { ...auth, ...init.headers } });
  const listed = async () => {
    const response = await native(home, { method: 'PROPFIND', headers: { Depth: '1' } });
    expect(response.status).toBe(207);
    return response.text();
  };

  await page.goto('/settings/sync-dav');
  const server = 'https://dav.example.invalid/';
  await page.route('**/api/v1/sync/connections/caldav/discover', (route) => route.fulfill({ json: {
    address_books: [{ href: server + 'addressbooks/jane/people/', name: 'People' }],
  } }));
  const accounts = (await openAddCalendarAccount(page)).getByRole('form', { name: 'Connect an account' });
  await pickCalendarProvider(page, 'Other CalDAV server');
  await accounts.getByLabel('Server URL').fill(server);
  await accounts.getByLabel('Username').fill('jane@example.test');
  await accounts.getByLabel('App password').fill('provider app password');
  await accounts.getByRole('button', { name: 'Find calendars and address books' }).click();
  await page.getByRole('form', { name: 'Found 0 calendars and 1 address book' }).getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Connected jane@example.test' })).toBeVisible();

  const books = await (await context.request.get('/api/v1/address-books')).json() as { items: { name: string; slug: string }[] };
  const slug = books.items.find(({ name }) => name === 'People')!.slug;
  const people = home + slug + '/';
  // Off by default: not discoverable and not reachable directly.
  expect(await listed()).not.toContain(people);
  expect((await native(people, { method: 'PROPFIND', headers: { Depth: '0' } })).status).toBe(404);

  const setup = page.getByRole('region', { name: 'Use on other devices' });
  await setup.getByText('Collection URLs for clients that ask for one').click();
  await expect(setup.getByRole('textbox', { name: 'Address Book URL for People' })).toHaveCount(0);
  const card = await openCalendarConnection(page, 'dav.example.invalid · jane@example.test');
  const settingsSwitch = card.getByRole('switch', { name: 'Show People on other devices' });
  await expect(settingsSwitch).not.toBeChecked();
  await settingsSwitch.check();
  await expect(settingsSwitch).toBeChecked();
  await page.getByTestId('sync-back').click();
  await setup.getByText('Collection URLs for clients that ask for one').click();
  await expect(setup.getByRole('textbox', { name: 'Address Book URL for People' })).toHaveValue(contacts_home_url + slug + '/');
  expect(await listed()).toContain(people);
  // The provider offered no writes, so native clients get a read-only book.
  const put = await native(people + 'ada.vcf', {
    method: 'PUT', body: 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ada@example.test\r\nFN:Ada\r\nN:Ada;;;;\r\nEND:VCARD\r\n',
    headers: { 'Content-Type': 'text/vcard', 'If-None-Match': '*' },
  });
  expect(put.status).toBe(403);

  // The book's menu in the Contacts sidebar holds the same switch.
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'People · Read only' }).click();
  await page.getByRole('button', { name: 'More actions for People' }).click();
  const sidebarSwitch = page.getByRole('menuitemcheckbox', { name: 'Show People to DAV clients' });
  await expect(sidebarSwitch).toBeChecked();
  // Wait for the server to save the change.
  const saved = page.waitForResponse((r) => r.url().endsWith('/dav-exposure') && r.request().method() === 'POST');
  await sidebarSwitch.click();
  expect((await saved).status()).toBe(200);
  await expect(page.getByTestId('toast').filter({ hasText: 'People is hidden from DAV clients' })).toBeVisible();
  await expect(sidebarSwitch).not.toBeChecked();
  await page.keyboard.press('Escape');
  expect(await listed()).not.toContain(people);
  expect((await native(people, { method: 'PROPFIND', headers: { Depth: '0' } })).status).toBe(404);
  await openCalendarConnection(page, 'dav.example.invalid · jane@example.test');
  await expect(card.getByRole('switch', { name: 'Show People on other devices' })).not.toBeChecked();
});
