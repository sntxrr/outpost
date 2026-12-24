import { admin, expect, post, searchIn, test } from './instance';

test.use({ preSeedAdmin: true });

test('moves Calendar events and recurring series to Trash, searches in:trash, restores, permanently deletes, and empties Trash', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  const standalone = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Dentist Visit',
    start: '2027-03-16T10:00:00',
    end: '2027-03-16T11:00:00',
    location: 'Downtown Dental',
  });
  const second = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Design Review',
    start: '2027-03-17T14:00:00',
    end: '2027-03-17T15:00:00',
  });
  const seriesIcal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Outpost//Test//EN',
    'BEGIN:VEVENT',
    'UID:weekly-sync-trash@example.test',
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20270315T090000Z',
    'DTEND:20270315T093000Z',
    'RRULE:FREQ=DAILY;COUNT=3',
    'SUMMARY:Daily Sync',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const series = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    icalendar: seriesIcal,
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');

  // Trash standalone event -> disappears from grid and shows Undo toast.
  await page.getByRole('button', { name: 'Dentist Visit', exact: true }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('button', { name: 'Dentist Visit', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('toast').filter({ hasText: 'Moved "Dentist Visit" to Trash' })).toBeVisible();

  // Trash second standalone event.
  await page.getByRole('button', { name: 'Design Review', exact: true }).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('button', { name: 'Design Review', exact: true })).toHaveCount(0);

  // Delete entire recurring series -> moves to Trash.
  await page.getByRole('button', { name: 'Daily Sync', exact: true }).first().click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  const confirmSeries = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await confirmSeries.getByRole('radio', { name: 'Entire series' }).check();
  await confirmSeries.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Daily Sync', exact: true })).toHaveCount(0);

  // Normal search hides trashed events; in:trash search finds them.
  await searchIn(page, 'calendar', 'Dentist');
  await expect(page.locator('#calendar-search-results')).toContainText('No matching events');
  await searchIn(page, 'calendar', 'in:trash Dentist');
  await expect(page.locator('#calendar-search-results')).toContainText('Dentist Visit');
  await expect(page.locator('#calendar-search-results')).toContainText('In Trash');

  // Clicking an in:trash hit navigates to Calendar Trash view.
  await page.locator('#calendar-search-results').getByRole('button', { name: /Dentist Visit/ }).click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await expect(page.getByText('Items in Trash are permanently deleted after 30 days.')).toBeVisible();
  await expect(page.getByTestId(`calendar-trash-row-${standalone.id}`)).toContainText('Dentist Visit');
  await expect(page.getByTestId(`calendar-trash-row-${series.id}`)).toContainText('Daily Sync');
  await expect(page.getByTestId(`calendar-trash-row-${series.id}`)).toContainText('Recurring');

  // Restore Dentist Visit from Trash.
  await page.getByTestId(`calendar-trash-restore-${standalone.id}`).click();
  await expect(page.getByTestId(`calendar-trash-row-${standalone.id}`)).toHaveCount(0);

  // Permanently delete Design Review with confirmation.
  await page.getByTestId(`calendar-trash-delete-${second.id}`).click();
  const delConfirm = page.getByTestId('calendar-trash-delete-confirm');
  await expect(delConfirm).toBeVisible();
  await delConfirm.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByTestId(`calendar-trash-row-${second.id}`)).toHaveCount(0);

  // Empty Trash clears remaining Daily Sync series.
  await page.getByTestId('calendar-empty-trash').click();
  const emptyConfirm = page.getByTestId('calendar-empty-trash-confirm');
  await expect(emptyConfirm).toBeVisible();
  await emptyConfirm.getByRole('button', { name: 'Empty Trash', exact: true }).click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();

  // Switch back to Week view and confirm Dentist Visit is restored!
  await page.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Dentist Visit', exact: true })).toBeVisible();
});

test('auto-loads Calendar Trash events on scroll without a Load more button and recovers via Try again', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  for (let i = 1; i <= 55; i++) {
    const label = String(i).padStart(3, '0');
    const day = String(1 + ((i - 1) % 28)).padStart(2, '0');
    const month = String(1 + Math.floor((i - 1) / 28)).padStart(2, '0');
    const ev = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
      calendar_id: calendar.id,
      summary: `Trashed item ${label}`,
      start: `2027-${month}-${day}T10:00:00`,
      end: `2027-${month}-${day}T10:30:00`,
      timezone: 'UTC',
    });
    const res = await context.request.delete(`${origin}/api/v1/calendar/events/${ev.id}`, {
      headers: { Origin: origin, 'If-Match': ev.etag },
    });
    expect(res.ok(), `delete trashed event ${label}: ${res.status()}`).toBe(true);
  }

  let failPage2 = true;
  let page2FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/calendar/trash' && url.searchParams.has('cursor'),
    async (route) => {
      if (failPage2) {
        page2FailureCount += 1;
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

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?trash=1');

  const trash = page.getByTestId('calendar-trash');
  const rows = page.getByTestId('calendar-trash-list').locator(':scope > li');
  const listEnd = trash.getByTestId('calendar-trash-list-end');

  await expect(rows).toHaveCount(50);
  await expect(trash.getByTestId('calendar-trash-load-more')).toHaveCount(0);
  await expect(trash.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more trashed events…');

  // Scrolling to the end triggers page 2, which fails: loaded rows remain intact with inline Try again and no retry loop.
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More trashed events could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(50);
  expect(page2FailureCount).toBe(2);

  // Allowing page 2 and clicking Try again loads the remaining 5 trashed events.
  failPage2 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(55);
  await expect(listEnd).toHaveText('No more trashed events');
});

test('exits Calendar Trash on desktop via Back to Calendar, App Drawer toggle, view switcher re-select, Escape with guards, and shortcuts', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Team Standup',
    start: '2027-03-16T10:00:00',
    end: '2027-03-16T11:00:00',
    timezone: 'UTC',
  });
  const trashed = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Cancelled Lunch',
    start: '2027-03-17T12:00:00',
    end: '2027-03-17T13:00:00',
    timezone: 'UTC',
  });
  const delRes = await context.request.delete(`${origin}/api/v1/calendar/events/${trashed.id}`, {
    headers: { Origin: origin, 'If-Match': trashed.etag },
  });
  expect(delRes.ok()).toBe(true);

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');

  const trashNav = page.getByTestId('calendar-trash-nav');
  const viewSwitcher = page.getByRole('group', { name: 'Calendar view' });
  const weekBtn = viewSwitcher.getByRole('button', { name: 'Week', exact: true });
  const standupBtn = page.getByRole('button', { name: 'Team Standup', exact: true });

  await expect(standupBtn).toBeVisible();
  await expect(trashNav).toHaveAttribute('aria-pressed', 'false');
  await expect(weekBtn).toHaveAttribute('aria-pressed', 'true');

  // App Drawer Trash entry acts as a true toggle with aria-pressed.
  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await expect(page.getByTestId(`calendar-trash-row-${trashed.id}`)).toContainText('Cancelled Lunch');
  await expect(trashNav).toHaveAttribute('aria-pressed', 'true');
  await expect(viewSwitcher.locator('button[aria-pressed="true"]')).toHaveCount(0);
  await expect(weekBtn).toHaveAttribute('aria-pressed', 'false');

  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();
  await expect(trashNav).toHaveAttribute('aria-pressed', 'false');
  await expect(weekBtn).toHaveAttribute('aria-pressed', 'true');

  // Re-selecting the previously active desktop view exits Trash.
  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await weekBtn.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();
  await expect(weekBtn).toHaveAttribute('aria-pressed', 'true');

  // Escape respects confirmation dialog, ? shortcut card, and text input guards before exiting Trash.
  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  const backBtn = page.getByTestId('calendar-trash-back');
  await expect(backBtn).toBeVisible();
  await expect(backBtn).toHaveText('Back to Calendar');

  await page.getByTestId('calendar-empty-trash').click();
  const emptyConfirm = page.getByTestId('calendar-empty-trash-confirm');
  await expect(emptyConfirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(emptyConfirm).toHaveCount(0);
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await expect(page.getByTestId(`calendar-trash-row-${trashed.id}`)).toBeVisible();

  await page.keyboard.press('?');
  const shortcutGuide = page.getByTestId('shortcut-guide');
  await expect(shortcutGuide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutGuide).toHaveCount(0);
  await expect(page.getByTestId('calendar-trash')).toBeVisible();

  const headerSearch = page.getByTestId('header-search');
  const headerSearchInput = page.getByTestId('header-search-input');
  await headerSearchInput.click();
  await expect(headerSearchInput).toBeFocused();
  await expect(page.getByTestId('header-search-dropdown')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('header-search-dropdown')).toHaveCount(0);
  await expect(headerSearch).not.toHaveAttribute('data-open', 'true');
  await expect(headerSearchInput).not.toBeFocused();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();

  await backBtn.focus();
  await expect(backBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();

  // Back to Calendar works in non-empty state.
  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await backBtn.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();

  // Preserved keyboard shortcuts (w, t) continue to exit Trash.
  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await page.keyboard.press('w');
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();

  await trashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await page.keyboard.press('t');
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);

  // Back to Calendar works in empty state.
  const purgeRes = await context.request.delete(`${origin}/api/v1/calendar/trash/${trashed.id}`, {
    headers: { Origin: origin },
  });
  expect(purgeRes.ok()).toBe(true);
  await page.goto('/calendar?view=week&date=2027-03-15');
  await expect(standupBtn).toBeVisible();
  await trashNav.click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();
  await expect(backBtn).toBeVisible();
  await backBtn.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();

  // Back to Calendar stays visible across loading and error states.
  let holdTrashRequest = true;
  let sawTrashRequest!: () => void;
  const trashRequested = new Promise<void>((resolve) => { sawTrashRequest = resolve; });
  let releaseTrashRequest!: () => void;
  const trashReleased = new Promise<void>((resolve) => { releaseTrashRequest = resolve; });
  await page.route((url) => url.pathname === '/api/v1/calendar/trash', async (route) => {
    if (holdTrashRequest) {
      holdTrashRequest = false;
      sawTrashRequest();
      await trashReleased;
    }
    await route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      body: '{"title":"Internal Server Error","status":500}',
    });
  });

  await page.goto('/calendar?view=week&date=2027-03-15&trash=1');
  await trashRequested;
  await expect(page.getByText('Loading Trash…')).toBeVisible();
  await expect(backBtn).toBeVisible();

  releaseTrashRequest();
  await expect(page.getByText('Could not load Trash.')).toBeVisible();
  await expect(backBtn).toBeVisible();
  await backBtn.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(standupBtn).toBeVisible();
});

test('exits Calendar Trash on phone via Back to Calendar, view menu re-select, and Calendars sheet Trash toggle', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Personal' });

  await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Morning Run',
    start: '2027-03-16T08:00:00',
    end: '2027-03-16T09:00:00',
    timezone: 'UTC',
  });
  const trashed = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Old Errand',
    start: '2027-03-17T15:00:00',
    end: '2027-03-17T16:00:00',
    timezone: 'UTC',
  });
  const delRes = await context.request.delete(`${origin}/api/v1/calendar/events/${trashed.id}`, {
    headers: { Origin: origin, 'If-Match': trashed.etag },
  });
  expect(delRes.ok()).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/calendar?view=agenda&date=2027-03-15');

  const morningRun = page.getByRole('button', { name: /Morning Run/ });
  await expect(morningRun).toBeVisible();

  const openCalendarsSheet = async () => {
    await page.locator('.calendar-month-button').click();
    await expect(page.getByTestId('calendar-sheet')).toBeVisible();
  };

  // Enter Trash via the phone Calendars sheet.
  await openCalendarsSheet();
  const sheetTrashNav = page.getByTestId('calendar-sheet').getByTestId('calendar-trash-nav');
  await expect(sheetTrashNav).toHaveAttribute('aria-pressed', 'false');
  await sheetTrashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  await expect(page.getByTestId(`calendar-trash-row-${trashed.id}`)).toContainText('Old Errand');

  // Escape closes the Calendars sheet without leaving Trash; clicking Trash again toggles back to Calendar.
  await openCalendarsSheet();
  await expect(sheetTrashNav).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('calendar-sheet')).toHaveCount(0);
  await expect(page.getByTestId('calendar-trash')).toBeVisible();

  await openCalendarsSheet();
  await sheetTrashNav.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(morningRun).toBeVisible();

  // Re-selecting the previously active view (Agenda) from the phone view menu exits Trash.
  await openCalendarsSheet();
  await sheetTrashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();

  await page.getByRole('button', { name: 'View: Agenda', exact: true }).click();
  const agendaOption = page.getByRole('menuitemradio', { name: 'Agenda', exact: true });
  await expect(agendaOption).toBeVisible();
  await expect(agendaOption).not.toBeChecked();
  await agendaOption.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(morningRun).toBeVisible();

  // Back to Calendar works on phone in non-empty and empty states.
  await openCalendarsSheet();
  await sheetTrashNav.click();
  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  const backBtn = page.getByTestId('calendar-trash-back');
  await expect(backBtn).toBeVisible();
  await backBtn.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(morningRun).toBeVisible();

  const purgeRes = await context.request.delete(`${origin}/api/v1/calendar/trash/${trashed.id}`, {
    headers: { Origin: origin },
  });
  expect(purgeRes.ok()).toBe(true);
  await openCalendarsSheet();
  await sheetTrashNav.click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();
  await expect(backBtn).toBeVisible();
  await backBtn.click();
  await expect(page.getByTestId('calendar-trash')).toHaveCount(0);
  await expect(morningRun).toBeVisible();
});

test('moves a local Calendar to recoverable bundle Trash, keeps pre-trashed events independent, searches in:trash into the bundle, and restores atomically across Surface styles', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const projectCal = await post<{ id: string }>(context, origin, '/calendars', { name: 'Projects' });

  const kickoff = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: projectCal.id,
    summary: 'Project Kickoff',
    start: '2027-03-16T10:00:00',
    end: '2027-03-16T11:00:00',
  });
  const milestone = await post<{ id: string }>(context, origin, '/calendar/events', {
    calendar_id: projectCal.id,
    summary: 'Milestone Review',
    start: '2027-03-17T14:00:00',
    end: '2027-03-17T15:00:00',
  });
  const solo = await post<{ id: string; etag: string }>(context, origin, '/calendar/events', {
    calendar_id: projectCal.id,
    summary: 'Solo Pre-Trashed Event',
    start: '2027-03-18T09:00:00',
    end: '2027-03-18T10:00:00',
  });

  // Individually trash solo BEFORE moving the Projects Calendar to Trash.
  const delSoloRes = await context.request.delete(`${origin}/api/v1/calendar/events/${solo.id}`, {
    headers: { Origin: origin, 'If-Match': solo.etag },
  });
  expect(delSoloRes.ok()).toBe(true);

  const clientErrors: string[] = [];
  page.on('response', (response) => {
    if (response.status() >= 400 && response.status() < 500) {
      clientErrors.push(`${response.status()} ${response.url()}`);
    }
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');
  await expect(page.getByRole('button', { name: 'Project Kickoff', exact: true })).toBeVisible();

  // Move local Calendar "Projects" to Trash, then click Undo in the toast to bring it right back.
  await page.getByRole('button', { name: 'Options for Projects', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  const confirmUndo = page.getByTestId('delete-calendar');
  await expect(confirmUndo).toBeVisible();
  await expect(confirmUndo).toContainText('move to Trash for 30 days');
  await confirmUndo.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project Kickoff', exact: true })).toHaveCount(0);
  const undoToast = page.getByTestId('toast').filter({ hasText: 'Moved "Projects" to Trash' });
  await expect(undoToast).toBeVisible();
  await undoToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project Kickoff', exact: true })).toBeVisible();

  // Move local Calendar "Projects" to Trash again to inspect & restore from Calendar Trash.
  await page.getByRole('button', { name: 'Options for Projects', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  const confirm = page.getByTestId('delete-calendar');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project Kickoff', exact: true })).toHaveCount(0);

  // in:trash search finds bundled Project Kickoff and clicking opens Calendar Trash with the bundle expanded.
  await searchIn(page, 'calendar', 'in:trash Kickoff');
  await expect(page.locator('#calendar-search-results')).toContainText('Project Kickoff');
  await expect(page.locator('#calendar-search-results')).toContainText('In Trash');
  await page.locator('#calendar-search-results').getByRole('button', { name: /Project Kickoff/ }).click();

  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  const calTrashRow = page.getByTestId('calendar-trash-list').locator('[data-testid^="calendar-trash-calendar-row-"]');
  await expect(calTrashRow).toHaveCount(1);
  await expect(calTrashRow).toContainText('Projects');
  await expect(calTrashRow).toContainText('2 events');

  // Pre-trashed solo event stays independent with "Formerly in Projects"; bundled events are NOT duplicated as loose rows.
  await expect(page.getByTestId(`calendar-trash-row-${solo.id}`)).toContainText('Solo Pre-Trashed Event');
  await expect(page.getByTestId(`calendar-trash-row-${solo.id}`)).toContainText('Formerly in Projects');
  await expect(page.getByTestId(`calendar-trash-row-${kickoff.id}`)).toHaveCount(0);
  await expect(page.getByTestId(`calendar-trash-row-${milestone.id}`)).toHaveCount(0);

  // Expanded bundle preview shows both bundled events.
  const bundleEvents = calTrashRow.locator('[data-testid^="calendar-trash-calendar-events-"]');
  await expect(bundleEvents).toBeVisible();
  await expect(bundleEvents).toContainText('Project Kickoff');
  await expect(bundleEvents).toContainText('Milestone Review');

  // Verify the trashed bundle preview renders distinctly across all three Surface styles in Light & Dark modes.
  for (const theme of ['light', 'dark'] as const) {
    const stylesBySurface: Record<string, { radius: string; borderLeft: string; bg: string }> = {};
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(({ nextTheme, nextSurface }) => {
        document.documentElement.dataset.theme = nextTheme;
        document.documentElement.dataset.surface = nextSurface;
      }, { nextTheme: theme, nextSurface: surface });
      stylesBySurface[surface] = await bundleEvents.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { radius: cs.borderRadius, borderLeft: cs.borderLeftWidth, bg: cs.backgroundColor };
      });
    }
    expect(stylesBySurface.inset!.borderLeft).toBe('1px');
    expect(stylesBySurface.inset!.radius).not.toBe('0px');
    expect(stylesBySurface.hybrid!.borderLeft).toBe('0px');
    expect(stylesBySurface.hybrid!.radius).not.toBe('0px');
    expect(stylesBySurface.hybrid!.radius).not.toBe(stylesBySurface.inset!.radius);
    expect(stylesBySurface.flat!.borderLeft).toBe('0px');
    expect(stylesBySurface.flat!.radius).toBe('0px');
    expect(stylesBySurface.flat!.bg).not.toBe(stylesBySurface.hybrid!.bg);
  }

  // Restore the Calendar bundle atomically -> Projects, Kickoff, and Milestone return; solo stays independent in Trash AND relinks to Projects.
  await calTrashRow.getByRole('button', { name: 'Restore Projects', exact: true }).click();
  await expect(calTrashRow).toHaveCount(0);
  await expect(page.getByTestId(`calendar-trash-row-${solo.id}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-trash-row-${solo.id}`)).not.toContainText('Formerly in');

  // Restore solo event too, then switch back to Week view and confirm all 3 events are live!
  await page.getByTestId(`calendar-trash-restore-${solo.id}`).click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();
  await page.getByTestId('calendar-trash-back').click();
  await expect(page.getByRole('button', { name: 'Project Kickoff', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Milestone Review', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Solo Pre-Trashed Event', exact: true })).toBeVisible();

  // Move Projects to Trash again and permanently delete it from Trash.
  await page.getByRole('button', { name: 'Options for Projects', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  await page.getByTestId('delete-calendar').getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await page.getByTestId('calendar-trash-nav').click();
  const secondCalTrashRow = page.getByTestId('calendar-trash-list').locator('[data-testid^="calendar-trash-calendar-row-"]');
  await expect(secondCalTrashRow).toHaveCount(1);
  await secondCalTrashRow.getByRole('button', { name: 'Delete Projects permanently', exact: true }).click();
  const delConfirm = page.getByTestId('calendar-trash-delete-confirm');
  await expect(delConfirm).toBeVisible();
  await delConfirm.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();

  expect(clientErrors).toEqual([]);
});

test('moves recurring occurrence and following deletes to Calendar Trash, searches in:trash, re-attaches when parent intact, and falls back when parent edited', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Daily Standup',
    start: '2027-03-15T09:00:00',
    end: '2027-03-15T09:30:00',
    timezone: 'UTC',
    recurrence: { frequency: 'daily', count: 5 },
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');
  const standup = page.getByRole('button', { name: 'Daily Standup', exact: true });
  await expect(standup).toHaveCount(5);

  // 1. Delete "This occurrence" (Tue Mar 16) -> dialog says Move to Trash with zero permanent caveats, Undo restores it.
  await standup.nth(1).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  const dialog = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('calendar-delete-trash-note')).toHaveText('This moves this occurrence to Trash for 30 days.');
  await expect(dialog).not.toContainText(/permanent/i);
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(standup).toHaveCount(4);
  const occToast = page.getByTestId('toast').filter({ hasText: 'Moved "Daily Standup" to Trash' });
  await expect(occToast).toBeVisible();
  await occToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(standup).toHaveCount(5);

  // 2. Delete "This and following occurrences" (Thu Mar 18..Fri Mar 19) -> verify in Trash & in:trash search -> restore re-attaches.
  await standup.nth(3).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('radio', { name: 'This and following occurrences' }).check();
  await expect(dialog.getByTestId('calendar-delete-trash-note')).toHaveText('This moves this and all following occurrences to Trash for 30 days.');
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(standup).toHaveCount(3);

  // Search in:trash finds the deleted following tail.
  await searchIn(page, 'calendar', 'in:trash Standup');
  await expect(page.locator('#calendar-search-results')).toContainText('Daily Standup');
  await expect(page.locator('#calendar-search-results')).toContainText('In Trash');
  await page.locator('#calendar-search-results').getByRole('button', { name: /Daily Standup/ }).click();

  await expect(page.getByTestId('calendar-trash')).toBeVisible();
  const followRow = page.getByTestId('calendar-trash-list').locator('[data-testid^="calendar-trash-row-"]');
  await expect(followRow).toHaveCount(1);
  await expect(followRow).toContainText('Daily Standup');
  await expect(followRow).toContainText('Recurring');
  await followRow.getByRole('button', { name: 'Restore Daily Standup', exact: true }).click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();

  await page.getByTestId('calendar-trash-back').click();
  await expect(standup).toHaveCount(5);

  // 3. Delete "This occurrence", edit parent series title, then restore -> falls back to standalone Event alongside renamed series!
  await standup.nth(1).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  const occDeleteDone = page.waitForResponse(
    (res) => res.request().method() === 'DELETE' && res.url().includes('/api/v1/calendar/events/'),
  );
  const eventsRefetched = page.waitForResponse(
    (res) => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/v1/calendar/occurrences',
  );
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  expect((await occDeleteDone).ok()).toBe(true);
  expect((await eventsRefetched).ok()).toBe(true);
  await expect(standup).toHaveCount(4);

  await standup.nth(0).click();
  await expect(page.getByRole('button', { name: 'Edit event' })).toBeEnabled();
  await page.getByRole('button', { name: 'Edit event' }).click();
  const editScope = page.getByRole('dialog', { name: 'Edit recurring event' });
  await editScope.getByRole('radio', { name: 'Entire series' }).check();
  await editScope.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit series' });
  await editor.getByLabel('Event title').fill('Renamed Standup');
  await editor.getByRole('button', { name: 'Save series', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Renamed Standup', exact: true })).toHaveCount(4);

  await page.getByTestId('calendar-trash-nav').click();
  const occRow = page.getByTestId('calendar-trash-list').locator('[data-testid^="calendar-trash-row-"]');
  await expect(occRow).toHaveCount(1);
  await expect(occRow).toContainText('Daily Standup');
  await occRow.getByRole('button', { name: 'Restore Daily Standup', exact: true }).click();
  await expect(page.getByTestId('calendar-trash-empty')).toBeVisible();

  await page.getByTestId('calendar-trash-back').click();
  await expect(page.getByRole('button', { name: 'Renamed Standup', exact: true })).toHaveCount(4);
  await expect(page.getByRole('button', { name: 'Daily Standup', exact: true })).toHaveCount(1);
});

test('chains ETags when two occurrences of one recurring series are deleted back-to-back while the first DELETE is in flight', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
  await post(context, origin, '/calendar/events', {
    calendar_id: calendar.id,
    summary: 'Rapid Standup',
    start: '2027-03-15T09:00:00',
    end: '2027-03-15T09:30:00',
    timezone: 'UTC',
    recurrence: { frequency: 'daily', count: 4 },
  });

  let holdFirstDelete = true;
  let firstDeleteSaw!: () => void;
  const firstDeleteStarted = new Promise<void>((resolve) => { firstDeleteSaw = resolve; });
  let releaseFirstDelete!: () => void;
  const firstDeleteReleased = new Promise<void>((resolve) => { releaseFirstDelete = resolve; });
  const deleteStatuses: number[] = [];

  await page.route('**/api/v1/calendar/events/*', async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue();
      return;
    }
    if (holdFirstDelete) {
      holdFirstDelete = false;
      firstDeleteSaw();
      await firstDeleteReleased;
    }
    const response = await route.fetch();
    deleteStatuses.push(response.status());
    await route.fulfill({ response });
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/calendar?view=week&date=2027-03-15');
  const standup = page.getByRole('button', { name: 'Rapid Standup', exact: true });
  await expect(standup).toHaveCount(4);

  // Delete Tuesday's occurrence (first DELETE is held in flight; Tuesday hides optimistically immediately!).
  await standup.nth(1).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  const dialog = page.getByRole('dialog', { name: 'Move recurring event to Trash?' });
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await firstDeleteStarted;
  await expect(standup).toHaveCount(3);

  // Immediately delete Wednesday's occurrence while Tuesday's DELETE is still in flight.
  await standup.nth(1).click();
  await page.getByRole('button', { name: 'Move to Trash' }).click();
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(standup).toHaveCount(2);

  // Release the first DELETE -> queue refreshes ETag before sending second DELETE; both return 204!
  releaseFirstDelete();
  await expect.poll(() => deleteStatuses).toEqual([204, 204]);
  await expect(standup).toHaveCount(2);

  // Both occurrences coexist in Calendar Trash with the "One occurrence" badge.
  await page.getByTestId('calendar-trash-nav').click();
  const rows = page.getByTestId('calendar-trash-list').locator('[data-testid^="calendar-trash-row-"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('One occurrence');
  await expect(rows.nth(1)).toContainText('One occurrence');
});
