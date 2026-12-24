import { admin, expect, post, test } from './instance';
import type { components } from '../src/api/schema';

test.use({ preSeedAdmin: true });

test('shows live read-only Birthdays and opens the source Contact', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/address-books', { name: 'Family' });
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  const prefs = await context.request.get(origin + '/api/v1/me/preferences');
  await expect(await context.request.patch(origin + '/api/v1/me/preferences', {
    headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
    data: { calendar_timezone: 'Pacific/Honolulu' },
  })).toBeOK();
  const calendarURL = '/calendar?view=agenda&date=2027-03-13';
  const connected = page.waitForResponse((response) =>
    response.url() === origin + '/api/v1/events' && response.ok());
  await page.goto(calendarURL);
  await connected;
  const fromApps = page.getByTestId('calendar-from-apps');
  await expect(fromApps.getByRole('heading', { name: 'From apps', exact: true })).toBeVisible();
  const visibility = fromApps.getByRole('checkbox', { name: 'Show Birthdays', exact: true });
  await expect(visibility).toBeChecked();
  await expect(fromApps.getByRole('checkbox', { name: 'Show Tasks', exact: true })).toBeChecked();
  const birthdaysRow = fromApps.locator('.calendar-collection-row').filter({ hasText: 'Birthdays' });
  const birthdaysLock = birthdaysRow.getByRole('img', { name: 'Read only', exact: true });
  await expect(birthdaysLock).toBeVisible();
  await expect(fromApps.getByText('Read only', { exact: true })).toHaveCount(0);
  await birthdaysLock.hover();
  await expect(page.locator('.ui-tooltip').filter({ hasText: 'Read only' })).toBeVisible();
  await page.mouse.move(0, 0);
  // New events go to the Workspace's starting Calendar, never to Birthdays.
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'New event' });
  await expect(quick.getByRole('combobox', { name: 'Calendar' }).locator('option')).toHaveText(['Calendar']);
  await quick.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText('No events in this period.')).toBeVisible();

  const contact = await post<{ id: string; details: components['schemas']['Detail'][] }>(context, origin,
    '/address-books/' + book.id + '/contacts', {
      first_name: 'Ada', last_name: 'Lovelace',
      details: [{ kind: 'BDAY', line: -1, label: '', value: '--0314' }],
    });
  const entry = page.getByRole('button', { name: 'Ada Lovelace’s birthday', exact: true });
  await expect(entry).toBeVisible();
  await expect(page.getByText('All day · Birthdays', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sunday, March 14, 2027' })).toBeVisible();

  await visibility.click();
  await expect(visibility).not.toBeChecked();
  await expect(entry).toHaveCount(0);
  await page.reload();
  await expect(visibility).not.toBeChecked();
  await expect(entry).toHaveCount(0);
  await visibility.click();
  await expect(visibility).toBeChecked();
  await expect(entry).toBeVisible();

  // A birthday opens read-only details: the full name and a way to the Contact, nothing to edit.
  await entry.click();
  const details = page.getByTestId('calendar-birthday-popover');
  await expect(details.getByRole('heading', { name: 'Ada Lovelace’s birthday' })).toBeVisible();
  await expect(details.getByText('Birthdays · Read only')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Edit event' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Move to Trash' })).toHaveCount(0);
  await details.getByRole('link', { name: 'View contact' }).click();
  await expect(page).toHaveURL(new RegExp('/contacts\\?contact=' + contact.id + '$'));
  await expect(page.getByRole('heading', { name: 'Ada Lovelace', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Work', exact: true })).toHaveAttribute('aria-current', 'true');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace', exact: true })).toBeVisible();
  await page.goto(calendarURL.replace('2027', '2028'));
  await expect(entry).toBeVisible();

  const path = origin + '/api/v1/contacts/' + contact.id;
  const current = await context.request.get(path);
  const changed = await context.request.patch(path, {
    headers: { Origin: origin, 'If-Match': current.headers().etag! },
    data: { first_name: 'Augusta', details: [{ ...contact.details[0], value: '--0315' }] },
  });
  await expect(changed).toBeOK();
  const updatedEntry = page.getByRole('button', { name: 'Augusta Lovelace’s birthday', exact: true });
  await expect(updatedEntry).toBeVisible();
  await expect(entry).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Wednesday, March 15, 2028' })).toBeVisible();
  await expect(await context.request.delete(path, {
    headers: { Origin: origin, 'If-Match': changed.headers().etag! },
  })).toBeOK();
  await expect(updatedEntry).toHaveCount(0);
});

test('supports two-level Settings switches and sidebar visibility toggles for Birthdays and Tasks', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Family' });
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Ada',
    last_name: 'Lovelace',
    details: [{ kind: 'BDAY', line: -1, label: '', value: '--0314' }],
  });

  await page.goto('/calendar?view=agenda&date=2027-03-13');
  const fromApps = page.getByTestId('calendar-from-apps');
  const birthdaysCheckbox = fromApps.getByRole('checkbox', { name: 'Show Birthdays', exact: true });
  const tasksCheckbox = fromApps.getByRole('checkbox', { name: 'Show Tasks', exact: true });
  const birthdayEntry = page.getByRole('button', { name: 'Ada Lovelace’s birthday', exact: true });

  await expect(fromApps.getByRole('heading', { name: 'From apps', exact: true })).toBeVisible();
  await expect(birthdaysCheckbox).toBeChecked();
  await expect(tasksCheckbox).toBeChecked();
  await expect(birthdayEntry).toBeVisible();

  // Sidebar checkboxes save per-account visibility independently of the Settings enable switches.
  await tasksCheckbox.click();
  await expect(tasksCheckbox).not.toBeChecked();
  await page.reload();
  await expect(tasksCheckbox).not.toBeChecked();
  await expect(birthdaysCheckbox).toBeChecked();
  await tasksCheckbox.click();
  await expect(tasksCheckbox).toBeChecked();

  // Turning Birthdays off in Settings -> Calendar removes it from both the grid and sidebar.
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  const birthdaysSwitch = page.getByRole('switch', { name: 'Show Birthdays calendar' });
  const tasksSwitch = page.getByRole('switch', { name: 'Show Tasks calendar' });
  await expect(birthdaysSwitch).toBeChecked();
  await expect(tasksSwitch).toBeChecked();

  const savedBirthdaysOff = page.waitForResponse((r) =>
    r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await birthdaysSwitch.uncheck();
  await savedBirthdaysOff;
  await expect(birthdaysSwitch).not.toBeChecked();

  await page.goto('/calendar?view=agenda&date=2027-03-13');
  await expect(fromApps.getByRole('heading', { name: 'From apps', exact: true })).toBeVisible();
  await expect(birthdaysCheckbox).toHaveCount(0);
  await expect(birthdayEntry).toHaveCount(0);
  await expect(tasksCheckbox).toBeChecked();

  // Turning Tasks off too removes the entire "From apps" section from the sidebar.
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  const savedTasksOff = page.waitForResponse((r) =>
    r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await tasksSwitch.uncheck();
  await savedTasksOff;
  await expect(tasksSwitch).not.toBeChecked();

  await page.goto('/calendar?view=agenda&date=2027-03-13');
  await expect(fromApps).toHaveCount(0);

  // Turning both back on restores the section, checkboxes, and birthday entry.
  await page.getByTestId('calendar-settings-link').click();
  await expect(page).toHaveURL(/\/settings\/calendar$/);
  const savedBirthdaysOn = page.waitForResponse((r) =>
    r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await birthdaysSwitch.check();
  await savedBirthdaysOn;
  const savedTasksOn = page.waitForResponse((r) =>
    r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());
  await tasksSwitch.check();
  await savedTasksOn;

  await page.goto('/calendar?view=agenda&date=2027-03-13');
  await expect(birthdaysCheckbox).toBeChecked();
  await expect(tasksCheckbox).toBeChecked();
  await expect(birthdayEntry).toBeVisible();
});

test('controls Birthdays CalDAV exposure under Show Birthdays calendar and preserves state across parent toggles', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Family' });
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Ada',
    last_name: 'Lovelace',
    details: [{ kind: 'BDAY', line: -1, label: '', value: '--0314' }],
  });

  await page.goto('/settings/calendar');
  const birthdaysSwitch = page.getByRole('switch', { name: 'Show Birthdays calendar', exact: true });
  const birthdaysDavSwitch = page.getByRole('switch', { name: 'Show on other devices: Birthdays', exact: true });
  await expect(birthdaysSwitch).toBeEnabled();
  await expect(birthdaysSwitch).toBeChecked();
  await expect(birthdaysDavSwitch).toBeEnabled();
  await expect(birthdaysDavSwitch).toBeChecked();

  const waitPatch = () =>
    page.waitForResponse((r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok());

  // Turning off Birthdays CalDAV persists and hides the Birthdays DAV URL while keeping Birthdays on the web Calendar.
  let patch = waitPatch();
  await birthdaysDavSwitch.uncheck();
  await patch;
  await expect(page.locator('#calendar-birthdays-dav .saved-mark-text')).toBeVisible();
  await page.reload();
  await expect(birthdaysSwitch).toBeEnabled();
  await expect(birthdaysSwitch).toBeChecked();
  await expect(birthdaysDavSwitch).toBeEnabled();
  await expect(birthdaysDavSwitch).not.toBeChecked();

  await page.goto('/calendar?view=agenda&date=2027-03-13');
  await expect(page.getByRole('button', { name: 'Ada Lovelace’s birthday', exact: true })).toBeVisible();

  await page.goto('/settings/calendar-contacts');
  const devices = page.getByRole('region', { name: 'Use on other devices' });
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Birthdays' })).toHaveCount(0);
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Tasks' })).toBeVisible();

  // Turning off the parent Show Birthdays calendar switch disables the nested switch; turning it back on restores its remembered state.
  await page.goto('/settings/calendar');
  await expect(birthdaysSwitch).toBeEnabled();
  await expect(birthdaysDavSwitch).not.toBeChecked();
  patch = waitPatch();
  await birthdaysSwitch.uncheck();
  await patch;
  await expect(birthdaysDavSwitch).toBeVisible();
  await expect(birthdaysDavSwitch).toBeDisabled();

  patch = waitPatch();
  await birthdaysSwitch.check();
  await patch;
  await expect(birthdaysDavSwitch).toBeEnabled();
  await expect(birthdaysDavSwitch).not.toBeChecked();

  patch = waitPatch();
  await birthdaysDavSwitch.check();
  await patch;
  await page.goto('/settings/calendar-contacts');
  await devices.getByText('Collection URLs for clients that ask for one').click();
  await expect(devices.getByRole('textbox', { name: 'Calendar URL for Birthdays' })).toBeVisible();
});

test('coalesces Contact changes and refreshes Birthdays during the initial read', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const connected = page.waitForResponse((response) =>
    response.url() === origin + '/api/v1/events' && response.ok());
  await page.goto('/contacts');
  await connected;

  let read: () => void = () => {};
  const readSnapshot = new Promise<void>((resolve) => { read = resolve; });
  let release: () => void = () => {};
  const releaseSnapshot = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  await page.route('**/api/v1/calendar/birthdays?*', async (route) => {
    reads++;
    if (reads !== 1) {
      await route.continue();
      return;
    }
    const snapshot = await route.fetch();
    read();
    await releaseSnapshot;
    // A fresh request can cancel this stale response.
    await route.fulfill({ response: snapshot }).catch(() => {});
  });

  try {
    await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    await readSnapshot;
    const today = await page.evaluate(() => {
      const date = new Date();
      return String(date.getMonth() + 1).padStart(2, '0') + String(date.getDate()).padStart(2, '0');
    });
    const names = ['Grace', 'Ada', 'Mary'];
    await Promise.all(names.map((first_name) => post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name,
      details: [{ kind: 'BDAY', line: -1, label: '', value: '--' + today }],
    })));
    for (const name of names) await expect(page.getByRole('button', { name: name + '’s birthday' })).toBeVisible();
    expect(reads).toBe(2);
  } finally {
    release();
  }
});
