import { expect, openAddCalendarAccount, openCalendarConnection, openProviderCard, pickCalendarProvider, post, setUpProvider, test } from './instance';

// The smoke Instance and the browser must never reach Google. The real
// backend starts each sign-in; a page route reads the Google address it chose
// and sends the browser where Google would. The cancelled sign-in returns
// through the real callback. Calls that need a real Google token are routed.
test('sets up Google sign-in, handles a cancelled sign-in, and connects Google Calendars and Contacts', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-connect@example.test',
    password: 'outpost Google connect password',
  });
  const authorizations: URL[] = [];
  let signIn: 'deny' | 'grant' = 'deny';
  await page.route('**/api/v1/sync/oauth/authorizations', async (route) => {
    const response = await route.fetch();
    const asked = new URL((await response.json()).authorization_url);
    authorizations.push(asked);
    const back = signIn === 'deny' ?
      `${origin}/api/v1/sync/oauth/callback?state=${encodeURIComponent(asked.searchParams.get('state') ?? '')}&error=access_denied` :
      `${origin}/settings/sync-dav?oauth_grant=grant-from-google&provider=google`;
    await route.fulfill({ response, json: { authorization_url: back } });
  });
  await page.goto('/settings/sync-dav');

  // Without an OAuth application, Google explains who can set it up.
  const dialog = await openAddCalendarAccount(page);
  const accounts = dialog.getByRole('form', { name: 'Connect an account' });
  await pickCalendarProvider(page, 'Google');
  await expect(accounts.getByText('Google sign-in is not set up yet. Ask an admin to set it up under Admin → Connected accounts.')).toBeVisible();
  await expect(accounts.getByRole('button', { name: 'Continue to sign-in' })).toBeDisabled();
  await expect(accounts.getByLabel('App password')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();

  // Admin: Google's endpoints, the Calendar scope and the Contacts scope are filled in.
  const scopes = 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts';
  const { card, dialog: setup } = await setUpProvider(page, 'Google');
  // Only the client ID and secret are needed; the rest waits under More options.
  await expect(setup.getByLabel('Scopes')).toBeHidden();
  await setup.getByText('More options').click();
  await expect(setup.getByLabel('Name people see')).toHaveValue('Google');
  await expect(setup.getByLabel('Authorization URL')).toHaveValue('https://accounts.google.com/o/oauth2/v2/auth');
  await expect(setup.getByLabel('Token URL')).toHaveValue('https://oauth2.googleapis.com/token');
  await expect(setup.getByLabel('Scopes')).toHaveValue(scopes);
  await expect(setup.getByText('Keep contacts to offer Google Contacts', { exact: false })).toBeVisible();
  await setup.getByLabel('Client ID').fill('outpost-google.apps.googleusercontent.com');
  await setup.getByLabel('Client secret').fill('google smoke secret');
  await setup.getByRole('button', { name: 'Save and turn on' }).click();
  await expect(setup).toHaveCount(0);
  await expect(card.getByTestId('provider-status')).toContainText('Sign in with Google is on');
  await expect(card.getByTestId('provider-status')).toContainText('Client ID outpost-google.apps.googleusercontent.com');
  await expect(page.getByText('google smoke secret')).toHaveCount(0);
  await page.goto('/settings/calendar-contacts');

  // A cancelled sign-in comes back through the real callback.
  await openAddCalendarAccount(page);
  await pickCalendarProvider(page, 'Google');
  await expect(accounts.getByRole('radio', { name: 'Sign in with Google' })).toBeChecked();
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  await expect(page.getByText('The provider sign-in was cancelled.')).toBeVisible();
  const asked = authorizations[0]!;
  expect(asked.origin + asked.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(Object.fromEntries(asked.searchParams)).toMatchObject({
    client_id: 'outpost-google.apps.googleusercontent.com', scope: scopes,
    access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256', response_type: 'code',
  });
  expect(asked.searchParams.has('client_secret')).toBe(false);

  // A completed sign-in lists the account's calendars, and its contacts once
  // the User allows Outpost to see them.
  const api = 'https://www.googleapis.com/calendar/v3/calendars/';
  const contacts = { href: 'https://people.googleapis.com/v1/people/me/connections', name: 'Google Contacts' };
  let discoveries = 0;
  await page.route('**/api/v1/sync/connections/google/discover', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ oauth_grant_id: 'grant-from-google' });
    const allowed = ++discoveries > 1;
    await route.fulfill({ json: {
      calendars: [
        { href: api + 'jane%40example.test', name: 'Jane', color: '#9fe1e7', writable: true },
        { href: api + 'en.usa%23holiday%40group.v.calendar.google.com', name: 'Holidays in United States', color: '#16a765' },
      ],
      ...(allowed ? { address_books: [contacts], contacts_access: 'available' } : { contacts_access: 'sign_in_again' }),
    } });
  });
  // A connection made before contacts were allowed says how to add them.
  await page.route('**/api/v1/sync/connections', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await route.fulfill({ json: { items: [{
      id: 'conn_old', kind: 'google', name: 'Old Google', origin: 'https://www.googleapis.com', state: 'ready',
      refreshable: true, provider: 'google', auth_kind: 'oauth', read_only: true, contacts_access: 'sign_in_again', collections: [],
    }] } });
  });
  let connected: unknown;
  await page.route('**/api/v1/sync/connections/google', async (route) => {
    connected = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { id: 'conn_google', kind: 'google', name: 'Google' } });
  });
  signIn = 'grant';
  await page.reload();
  // Cards name the account and how it syncs, never the provider's API host.
  await expect(page.getByTestId('sync-card-conn_old')).toContainText('Read only');
  await expect(page.getByTestId('sync-card-conn_old')).not.toContainText('googleapis');
  await expect(await openCalendarConnection(page, 'Old Google'))
    .toContainText('Choose Reauthorize, sign in, and allow Outpost to see your contacts.');
  await page.getByTestId('sync-back').click();
  await openAddCalendarAccount(page);
  await pickCalendarProvider(page, 'Google');
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  // The User unticked contacts on Google's screen: Calendars only, and how to
  // add contacts.
  const calendarsOnly = page.getByRole('form', { name: 'Found 2 calendars' });
  await expect(calendarsOnly.getByRole('heading', { name: 'Found 2 calendars' })).toBeFocused();
  await expect(calendarsOnly.getByText('Google did not let Outpost see your contacts.')).toBeVisible();
  await expect(calendarsOnly.getByRole('group', { name: 'Address Books to follow' })).toHaveCount(0);
  await calendarsOnly.getByRole('button', { name: 'Back' }).click();
  await page.goto('/settings/sync-dav');
  await openAddCalendarAccount(page);
  await pickCalendarProvider(page, 'Google');
  await accounts.getByRole('button', { name: 'Continue to sign-in' }).click();
  const picker = page.getByRole('form', { name: 'Found 2 calendars and 1 address book' });
  await expect(picker.getByRole('heading', { name: 'Found 2 calendars and 1 address book' })).toBeFocused();
  await expect(picker.getByText('read only on the provider')).toBeVisible();
  await expect(picker.getByRole('checkbox', { name: 'Google Contacts' })).toBeChecked();
  await expect(picker.getByText('Google did not let Outpost see your contacts.')).toHaveCount(0);
  await picker.getByRole('checkbox', { name: /Holidays/ }).uncheck();
  await picker.getByRole('button', { name: 'Connect account' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Connected Google' })).toBeVisible();
  expect(connected).toEqual({
    oauth_grant_id: 'grant-from-google',
    calendars: [{ href: api + 'jane%40example.test', name: 'Jane', color: '#9fe1e7', writable: true }],
    address_books: [contacts],
  });
  expect(authorizations).toHaveLength(3);
});

// The Google side is covered by TestGoogleCalendarWriteAccessHTTP; routes
// stand in for an account Google has not linked to this smoke Instance.
test('asks read-only Google accounts to reauthorize and creates Calendars on writable ones', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-write@example.test',
    password: 'outpost Google write password',
  });
  const google = (needsWriteAccess: boolean) => ({
    id: 'syc_google', kind: 'google', provider: 'google', auth_kind: 'oauth', name: 'Google', origin: 'jane@example.test',
    calendar_id: '', refreshable: true, state: 'ready', read_only: needsWriteAccess, needs_write_access: needsWriteAccess,
    conflict_policy: 'review',
    collections: [{
      id: 'syl_jane', pillar: 'calendar', name: 'Jane', followed: true, available: true,
      remote_writable: true, read_only: false, writable: !needsWriteAccess,
    }],
  });
  let needsWriteAccess = true;
  await page.route('**/api/v1/sync/connections?*', (route) => route.fulfill({ json: { items: [google(needsWriteAccess)] } }));
  await page.route('**/api/v1/sync/connections', (route) => route.fulfill({ json: { items: [google(needsWriteAccess)] } }));
  await page.goto('/settings/sync-dav');
  const card = await openCalendarConnection(page, 'Google');
  await expect(card.getByRole('list', { name: 'Calendars in Google' }).getByRole('listitem').filter({ hasText: 'Jane' })).toContainText('Following · Read only until you reauthorize');
  await expect(card.getByRole('button', { name: 'Reauthorize' })).toHaveAccessibleDescription(/reauthorize and allow Outpost to see, edit/);
  await expect(card.getByRole('switch', { name: /^Read only/ })).toHaveCount(0);
  // A read-only Calendar can still be shown to DAV clients, read only there too.
  await expect(card.getByRole('switch', { name: 'Show Jane on other devices' })).not.toBeChecked();
  await expect(card.getByRole('button', { name: 'New calendar' })).toHaveCount(0);

  needsWriteAccess = false;
  await page.reload();
  await expect(card.getByRole('list', { name: 'Calendars in Google' }).getByRole('listitem').filter({ hasText: 'Jane' })
    .getByText('Following', { exact: true })).toBeVisible();
  await expect(card.getByRole('switch', { name: 'Read only: Jane' })).toBeVisible();
  await expect(card.getByText('was signed in with read-only access')).toHaveCount(0);
  // With nothing to fix, Reauthorize waits in the account's More menu.
  await expect(card.getByRole('button', { name: 'Reauthorize' })).toHaveCount(0);
  await card.getByRole('button', { name: 'More for Google' }).click();
  await page.getByRole('menuitem', { name: 'Reauthorize' }).click();
  await expect(card.getByRole('form', { name: 'Reauthorize Google' })).toBeVisible();
  await card.getByRole('form', { name: 'Reauthorize Google' }).getByRole('button', { name: 'Cancel' }).click();
  let created: unknown;
  await page.route('**/api/v1/sync/connections/syc_google/calendars', async (route) => {
    created = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: {
      id: 'syl_trips', pillar: 'calendar', name: 'Trips', followed: true, available: true, remote_writable: true, read_only: false, writable: true,
    } });
  });
  const form = card.getByRole('form', { name: 'New Calendar in Google' });
  await expect(form).toHaveCount(0);
  await card.getByRole('button', { name: 'New calendar' }).click();
  await form.getByLabel('Calendar name').fill('Trips');
  await form.getByRole('button', { name: 'Create on Google' }).click();
  await expect(form).toHaveCount(0);
  expect(created).toEqual({ name: 'Trips' });
});

// The provider side of a response is covered by TestGoogleCalendarWritesHTTP;
// a route marks this local event as an invitation to a synced account.
test('answers an invitation from the event details', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-rsvp@example.test',
    password: 'outpost Google RSVP password',
  });
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const event = await post<{ id: string; etag: string; summary: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id, summary: 'Garden club', start: '2027-03-09T10:00:00', timezone: 'UTC',
    attendees: ['organizer@example.test'],
  });
  let participation = 'needs_action';
  const answers: { status: unknown; ifMatch?: string }[] = [];
  await page.route('**/api/v1/calendar/events/' + event.id, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), participation } });
  });
  await page.route('**/api/v1/calendar/events/' + event.id + '/response', async (route) => {
    const { status } = route.request().postDataJSON();
    answers.push({ status, ifMatch: route.request().headers()['if-match'] });
    participation = status;
    const current = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
    await route.fulfill({ json: { ...await current.json(), participation }, headers: { ETag: event.etag } });
  });
  try {
    await page.goto('/calendar?view=agenda&date=2027-03-09');
    await page.getByRole('button', { name: event.summary, exact: true }).first().click();
    const details = page.getByRole('dialog', { name: event.summary });
    const answer = details.getByRole('group', { name: 'You have not answered this invitation.' });
    for (const name of ['Accept', 'Maybe', 'Decline']) {
      await expect(answer.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'false');
    }
    await answer.getByRole('button', { name: 'Maybe' }).click();
    const answered = details.getByRole('group', { name: 'Your answer' });
    await expect(answered.getByRole('button', { name: 'Maybe' })).toHaveAttribute('aria-pressed', 'true');
    await expect(details).toBeVisible();
    await answered.getByRole('button', { name: 'Decline' }).click();
    await expect(answered.getByRole('button', { name: 'Decline' })).toHaveAttribute('aria-pressed', 'true');
    await expect(answered.getByRole('button', { name: 'Maybe' })).toHaveAttribute('aria-pressed', 'false');
    expect(answers).toEqual([{ status: 'tentative', ifMatch: event.etag }, { status: 'declined', ifMatch: expect.any(String) }]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('answers a recurring synced invitation for this event only or all events with occurrence badges', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-recurring-rsvp@example.test',
    password: 'outpost Google recurring RSVP password',
  });
  const prefsURL = origin + '/api/v1/me/preferences';
  const curPrefs = await context.request.get(prefsURL);
  await expect(curPrefs).toBeOK();
  await expect(await context.request.patch(prefsURL, {
    headers: { Origin: origin, 'If-Match': curPrefs.headers().etag ?? '*' },
    data: { calendar_timezone: 'UTC' },
  })).toBeOK();

  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });
  const event = await post<{ id: string; etag: string; summary: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Team sync',
    start: '2027-03-09T10:00:00',
    end: '2027-03-09T11:00:00',
    timezone: 'UTC',
    recurrence: { frequency: 'weekly', interval: 1, count: 3 },
    attendees: ['organizer@example.test', 'jane@example.test'],
  });

  const occ1 = '2027-03-09T10:00:00Z';
  const occStatus: Record<string, 'accepted' | 'tentative' | 'declined' | 'needs_action'> = {
    [occ1]: 'needs_action',
  };
  let seriesStatus: 'accepted' | 'tentative' | 'declined' | 'needs_action' = 'needs_action';
  let version = 1;
  let currentETag = event.etag;
  const getRecurrenceIDs: (string | null)[] = [];
  const posted: { body: unknown; ifMatch?: string }[] = [];

  const statusFor = (rid: string | null) => (rid && occStatus[rid]) || seriesStatus;
  const attendeesFor = (status: 'accepted' | 'tentative' | 'declined' | 'needs_action') => [
    { email: 'organizer@example.test', name: 'Organizer', role: 'chair', status: 'accepted' as const },
    { email: 'jane@example.test', name: 'Jane', role: 'required', status },
  ];

  await page.route((url) => url.pathname === `/api/v1/calendar/events/${event.id}`, async (route) => {
    const rid = new URL(route.request().url()).searchParams.get('recurrence_id');
    getRecurrenceIDs.push(rid);
    const response = await route.fetch();
    const status = statusFor(rid);
    await route.fulfill({
      response,
      headers: { ...response.headers(), ETag: currentETag },
      json: {
        ...await response.json(),
        etag: currentETag,
        participation: status,
        attendee_statuses: attendeesFor(status),
      },
    });
  });

  await page.route(`**/api/v1/calendar/events/${event.id}/response`, async (route) => {
    const body = route.request().postDataJSON() as {
      status: 'accepted' | 'tentative' | 'declined';
      scope?: 'occurrence' | 'series';
      recurrence_id?: string;
    };
    posted.push({ body, ifMatch: route.request().headers()['if-match'] });
    version += 1;
    currentETag = `"rsvp-v${version}"`;
    if (body.scope === 'occurrence' && body.recurrence_id) {
      occStatus[body.recurrence_id] = body.status;
    } else {
      seriesStatus = body.status;
      occStatus[occ1] = body.status;
    }
    const current = await context.request.get(origin + '/api/v1/calendar/events/' + event.id);
    const status = body.scope === 'occurrence' ? statusFor(body.recurrence_id ?? null) : seriesStatus;
    await route.fulfill({
      headers: { ETag: currentETag },
      json: {
        ...await current.json(),
        etag: currentETag,
        participation: status,
        attendee_statuses: attendeesFor(status),
      },
    });
  });

  try {
    await page.goto('/calendar?view=agenda&date=2027-03-09');
    await page.getByRole('button', { name: event.summary, exact: true }).first().click();

    const details = page.getByRole('dialog', { name: event.summary });
    await expect(details.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: 'organizer@example.test' }))
      .toContainText('Accepted');
    await expect(details.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: 'jane@example.test' }))
      .toContainText('Pending');
    expect(getRecurrenceIDs).toContain(occ1);

    const unanswered = details.getByRole('group', { name: 'You have not answered this invitation.' });
    await unanswered.getByRole('button', { name: 'Decline' }).click();
    const declinePrompt = page.getByRole('dialog', { name: 'Decline recurring event' });
    await expect(declinePrompt.getByRole('button', { name: 'This event only' })).toBeVisible();
    await expect(declinePrompt.getByRole('button', { name: 'All events' })).toBeVisible();
    await expect(declinePrompt.getByText(/This and following/i)).toHaveCount(0);
    await declinePrompt.getByRole('button', { name: 'This event only' }).click();
    await expect(declinePrompt).toBeHidden();

    // Details stay open with updated ETag (no stale-selection warning) and Declined badge.
    await expect(details.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Decline' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(details.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: 'jane@example.test' }))
      .toContainText('Declined');
    await expect(details.getByText('This series changed.')).toHaveCount(0);

    // Follow up immediately with Accept -> All events using the updated ETag.
    await details.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Accept' }).click();
    const acceptPrompt = page.getByRole('dialog', { name: 'Accept recurring event' });
    await acceptPrompt.getByRole('button', { name: 'All events' }).click();
    await expect(acceptPrompt).toBeHidden();
    await expect(details.getByRole('group', { name: 'Your answer' }).getByRole('button', { name: 'Accept' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(details.getByTestId('calendar-attendee-statuses').getByRole('listitem').filter({ hasText: 'jane@example.test' }))
      .toContainText('Accepted');

    expect(posted).toEqual([
      {
        body: { status: 'declined', scope: 'occurrence', recurrence_id: occ1 },
        ifMatch: event.etag,
      },
      {
        body: { status: 'accepted', scope: 'series' },
        ifMatch: '"rsvp-v2"',
      },
    ]);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

// Opt into plain HTTP so the real backend reports why webhooks are unavailable
// on non-HTTPS public URLs. A routed reply stands in for an Instance Google can
// reach, and for an account whose webhooks Google refused.
test.describe('plain HTTP webhook refusal', () => {
  test.use({ httpsProxy: false });

  test('explains when Google webhooks are unavailable and shows their status on the account', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', {
      email: 'google-webhooks@example.test',
      password: 'outpost Google webhooks password',
    });
    // The switch waits until Google sign-in is on.
    const google = await openProviderCard(page, 'Google');
    await expect(google.getByRole('switch', { name: 'Instant updates from Google Calendar' })).toHaveCount(0);
    await post(context, origin, '/auth/step-up', { password: 'outpost Google webhooks password' });
    await post(context, origin, '/admin/sync/oauth-applications', {
      provider: 'google', name: 'Google', client_id: 'outpost-google.apps.googleusercontent.com', client_secret: 'webhooks secret',
      authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth', token_url: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/calendar',
    });
    const toggle = (await openProviderCard(page, 'Google')).getByRole('switch', { name: 'Instant updates from Google Calendar' });
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toBeChecked();
    // The reason names the server's public address, not its config variable.
    await expect(toggle).toHaveAccessibleDescription(/Can't be turned on: The server’s public address must use HTTPS\./);

    const address = 'https://outpost.example.com/api/v1/sync/google/notifications';
    await page.route('**/api/v1/admin/settings/sync', async (route) => {
      if (route.request().method() === 'PUT') {
        // The real Instance refuses webhooks over HTTP, so it saves everything
        // else and the routed reply reports the switch as on.
        const { google_webhooks: requested, ...rest } = route.request().postDataJSON();
        expect(requested).toBe(true);
        const response = await route.fetch({ postData: rest });
        expect(response.status()).toBe(200);
        await route.fulfill({ response, json: { ...await response.json(), google_webhooks: true,
          google_webhooks_available: true, google_webhook_url: address, google_webhooks_unavailable_reason: undefined } });
        return;
      }
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, google_webhooks_available: true, google_webhook_url: address,
        google_webhooks_unavailable_reason: undefined } });
    });
    await page.route((url) => url.pathname === '/api/v1/sync/connections', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, items: [...(body.items ?? []), {
        id: 'syn_google', kind: 'google', name: 'Google · jane@example.test', provider: 'google', auth_kind: 'oauth',
        account_label: 'jane@example.test', origin: 'https://www.googleapis.com', state: 'ready', refreshable: true, read_only: true,
        collections: [], pending_changes: 0, failed_changes: 0, conflicts: 0, webhooks: 'failed',
        webhooks_detail: 'Google Calendar did not accept the webhook address: Unauthorized WebHook callback channel.',
      }] } });
    });
    await page.reload();
    await expect(toggle).toBeEnabled();
    await expect(toggle).toHaveAccessibleDescription(`Google tells Outpost when a calendar changes, at ${address}. Outpost still checks on its regular schedule too.`);
    // The switch saves at once.
    await toggle.check();
    await expect(page.getByTestId('toast').filter({ hasText: 'Instant updates are on' })).toBeVisible();
    await expect(toggle).toBeChecked();

    const card = await openCalendarConnection(page, 'Google · jane@example.test');
    await expect(card.getByText('Instant updates are not working, so Outpost checks on its regular schedule. ' +
      'Google Calendar did not accept the webhook address: Unauthorized WebHook callback channel.')).toBeVisible();
  });
});

test('shows a warning icon on a Google Calendar account heading only when sync needs attention', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', {
    email: 'google-sidebar@example.test',
    password: 'outpost Google sidebar password',
  });
  let state: 'ready' | 'reauthorization_required' = 'ready';
  await page.route((url) => url.pathname === '/api/v1/calendars', async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { items: Record<string, unknown>[] };
    body.items.push({
      id: 'cal_google_jane',
      slug: 'google-jane',
      name: 'Jane Google',
      color: '#16a34a',
      hidden: false,
      order: 1,
      read_only: false,
      dav_exposed: false,
      sync_connection_id: 'syc_google',
      etag: '"cal-google-1"',
    });
    await route.fulfill({ response, json: body });
  });
  await page.route((url) => url.pathname === '/api/v1/sync/connections', (route) => route.fulfill({
    json: {
      items: [{
        id: 'syc_google',
        calendar_id: '',
        kind: 'google',
        provider: 'google',
        auth_kind: 'oauth',
        name: 'Google · jane@example.test',
        account_label: 'jane@example.test',
        origin: 'https://www.googleapis.com',
        state,
        refreshable: true,
        read_only: false,
        collections: [{
          id: 'syl_jane',
          calendar_id: 'cal_google_jane',
          pillar: 'calendar',
          name: 'Jane Google',
          followed: true,
          available: true,
          remote_writable: true,
          read_only: false,
          writable: true,
          dav_exposed: false,
        }],
      }],
    },
  }));

  await page.goto('/calendar?view=week&date=2027-03-14');
  const sidebar = page.getByTestId('pillar-sidebar');
  await expect(sidebar.getByRole('heading', { name: 'Google · jane@example.test' })).toBeVisible();
  await expect(sidebar.getByRole('checkbox', { name: 'Show Jane Google' })).toBeChecked();
  await expect(sidebar.getByText(/Two-way sync|Up to date|Following/)).toHaveCount(0);
  await expect(sidebar.getByRole('button', { name: /Sync now/ })).toHaveCount(0);
  await expect(sidebar.getByRole('link', { name: /Sync needs attention/ })).toHaveCount(0);

  state = 'reauthorization_required';
  await page.reload();
  const warning = sidebar.getByRole('link', { name: 'Sync needs attention for Google · jane@example.test' });
  await expect(warning).toBeVisible();
  await warning.hover();
  await expect(page.locator('.ui-tooltip').filter({ hasText: 'Reauthorize to resume sync' })).toBeVisible();
  await warning.click();
  await expect(page).toHaveURL(/\/settings\/calendar-contacts\/syc_google$/);
});
