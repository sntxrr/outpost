import { addRecipient, connectSendingAccount, expect, pickDate, pickTime, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

/** A civil YYYY-MM-DD date N days from now in local time. */
function dateDaysFromNow(days: number): string {
  const at = new Date(Date.now() + days * 24 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

test('schedules a send, lists it in Scheduled with a count, reschedules, turns back into a draft and sends now', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: null });
  await page.goto('/mail');

  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const scheduledNav = unified.getByRole('button', { name: /^Scheduled/ });
  const sheet = page.getByTestId('compose-sheet');

  // 1) Compose a message and schedule it for Tomorrow.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'samira@studio.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Tomorrow brief');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Sending this in the morning.');

  await sheet.getByTestId('compose-schedule-send').click();
  const menu = page.getByRole('menu').filter({ visible: true });
  for (const choice of ['Later today', 'Tomorrow', 'Next week', 'Pick a date and time…']) {
    await expect(menu.getByRole('menuitem', { name: new RegExp(`^${choice}`) })).toBeAttached();
  }
  await menu.getByRole('menuitem', { name: /^Tomorrow/ }).click();

  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('compose-notice')).toContainText('Message scheduled for');
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);
  await expect(page.getByTestId('mail-outbox-nav')).toHaveCount(0);
  expect(await fakeMail.smtpMessages()).toHaveLength(0);

  // 2) Open Scheduled view and verify the row and count.
  await scheduledNav.click();
  const scheduledView = page.getByTestId('mail-scheduled-view');
  await expect(scheduledView).toBeVisible();
  await expect(scheduledView.getByTestId('mail-scheduled-count')).toHaveText('1');
  const firstRow = scheduledView.getByTestId('mail-scheduled-row').filter({ hasText: 'Tomorrow brief' });
  await expect(firstRow).toContainText('To samira@studio.example');
  const firstTime = firstRow.locator('.scheduled-row-when time');
  await expect(firstTime).toContainText('Scheduled for');
  const initialDeliverAt = await firstTime.getAttribute('datetime');

  // 3) Reschedule to a custom date and time.
  await firstRow.getByTestId('mail-scheduled-reschedule').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Pick a date and time/ }).click();
  const rescheduleDialog = page.getByRole('dialog', { name: 'Reschedule send' });
  await expect(rescheduleDialog.locator('input[type="datetime-local"]')).toHaveCount(0);
  await pickDate(rescheduleDialog.getByTestId('mail-schedule-custom-date'), dateDaysFromNow(4));
  await pickTime(rescheduleDialog.getByTestId('mail-schedule-custom-time'), '10:30');
  await rescheduleDialog.getByRole('button', { name: 'Reschedule', exact: true }).click();
  await expect(rescheduleDialog).toBeHidden();
  await expect(firstTime).not.toHaveAttribute('datetime', initialDeliverAt ?? '');
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);

  // 4) Schedule a second message using the custom picker from the composer.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await addRecipient(sheet, 'rowan@grove.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Next week note');
  await sheet.getByTestId('compose-body').click();
  await page.keyboard.type('Custom scheduled body.');

  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Pick a date and time/ }).click();
  const scheduleDialog = page.getByRole('dialog', { name: 'Schedule send' });
  await expect(scheduleDialog.locator('input[type="datetime-local"]')).toHaveCount(0);
  const scheduleTimeInput = scheduleDialog.getByTestId('mail-schedule-custom-time');
  await scheduleTimeInput.click();
  await expect(scheduleTimeInput).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(scheduleTimeInput).toHaveAttribute('aria-expanded', 'false');
  await expect(scheduleDialog).toBeVisible();
  await pickDate(scheduleDialog.getByTestId('mail-schedule-custom-date'), dateDaysFromNow(3));
  await pickTime(scheduleTimeInput, '10:30');
  await scheduleDialog.getByRole('button', { name: 'Schedule send', exact: true }).click();
  await expect(scheduleDialog).toBeHidden();
  await expect(sheet).toHaveCount(0);

  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*2$/);
  await expect(scheduledView.getByTestId('mail-scheduled-count')).toHaveText('2');

  // 5) Turn "Tomorrow brief" back into a draft and verify its fields come back.
  await firstRow.getByRole('button', { name: 'Back to draft' }).click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByLabel('Subject', { exact: true })).toHaveValue('Tomorrow brief');
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('samira@studio.example');
  await expect(sheet.getByTestId('compose-body')).toContainText('Sending this in the morning.');
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  // 6) Send the remaining scheduled message now and confirm SMTP receives only it.
  const secondRow = scheduledView.getByTestId('mail-scheduled-row').filter({ hasText: 'Next week note' });
  await secondRow.getByRole('button', { name: 'Send now' }).click();
  await expect(secondRow).toHaveCount(0);
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled$/);
  await expect(scheduledView).toContainText('No scheduled messages.');

  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.to).toEqual(['rowan@grove.example']);
  expect(sent!.data).toContain('Subject: Next week note');
  expect(sent!.data).toContain('Custom scheduled body.');
});

test('schedules a Mail-first meeting invite, restores invite on Back to draft, and creates the Calendar event on delivery', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: null });
  await setPreferences(context, origin, { calendar_timezone: 'America/New_York' });
  await page.goto('/mail');

  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const scheduledNav = unified.getByRole('button', { name: /^Scheduled/ });
  const sheet = page.getByTestId('compose-sheet');
  const strip = sheet.getByTestId('compose-invite-strip');

  // 1) Compose a meeting invite and schedule it for Tomorrow.
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await expect(sheet).toBeVisible();
  await sheet.getByTestId('compose-invite-toggle').click();
  await expect(strip).toBeVisible();

  await addRecipient(sheet, 'samira@studio.example');
  await sheet.getByLabel('Subject', { exact: true }).fill('Scheduled roadmap review');
  await pickDate(strip.getByTestId('compose-invite-start-date'), '2027-05-14');
  await pickTime(strip.getByTestId('compose-invite-start-time'), '13:00');
  await pickDate(strip.getByTestId('compose-invite-end-date'), '2027-05-14');
  await pickTime(strip.getByTestId('compose-invite-end-time'), '14:00');
  await strip.getByLabel('Location', { exact: true }).fill('North Hall');
  await strip.getByLabel('Video meeting link', { exact: true }).fill('https://meet.google.com/sch-edul-edd');

  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(scheduledNav).toHaveAccessibleName(/^Scheduled\s*1$/);

  // Neither SMTP nor Calendar event should exist yet while scheduled.
  expect(await fakeMail.smtpMessages()).toHaveLength(0);
  const beforeRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-05-13&end=2027-05-16&timezone=America/New_York`,
  );
  await expect(beforeRes).toBeOK();
  const beforeBody = (await beforeRes.json()) as { items: { summary: string }[] };
  expect(beforeBody.items.find((item) => item.summary === 'Scheduled roadmap review')).toBeUndefined();

  // 2) Turn back to draft and confirm invite fields come back intact.
  await scheduledNav.click();
  const scheduledView = page.getByTestId('mail-scheduled-view');
  const row = scheduledView.getByTestId('mail-scheduled-row').filter({ hasText: 'Scheduled roadmap review' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Back to draft' }).click();

  await expect(sheet).toBeVisible();
  await expect(strip).toBeVisible();
  await expect(strip.getByTestId('compose-invite-start-date')).toHaveAttribute('data-value', '2027-05-14');
  await expect(strip.getByTestId('compose-invite-start-time')).toHaveAttribute('data-value', '13:00');
  await expect(strip.getByTestId('compose-invite-end-date')).toHaveAttribute('data-value', '2027-05-14');
  await expect(strip.getByTestId('compose-invite-end-time')).toHaveAttribute('data-value', '14:00');
  await expect(strip.getByLabel('Location', { exact: true })).toHaveValue('North Hall');
  await expect(strip.getByLabel('Video meeting link', { exact: true })).toHaveValue('https://meet.google.com/sch-edul-edd');

  // 3) Re-schedule and click Send now -> email sends AND Calendar event is created on delivery.
  await sheet.getByTestId('compose-schedule-send').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(sheet).toHaveCount(0);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Send now' }).click();

  await expect(page.getByTestId('compose-notice')).toContainText('Message sent and added to your Calendar');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.data).toContain('text/calendar');
  expect(sent!.data).toContain('invite.ics');

  const afterRes = await context.request.get(
    `${origin}/api/v1/calendar/occurrences?start=2027-05-13&end=2027-05-16&timezone=America/New_York`,
  );
  await expect(afterRes).toBeOK();
  const afterBody = (await afterRes.json()) as { items: { id: string; summary: string }[] };
  const created = afterBody.items.find((item) => item.summary === 'Scheduled roadmap review');
  expect(created).toBeDefined();
});

test('auto-loads more scheduled messages on scroll without a Show more button, and recovers from a page failure via Try again', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  const account = await connectSendingAccount(context, origin, fakeMail, { undoSendSeconds: null });
  const baseDeliverMs = Date.now() + 48 * 3_600_000;

  // Seed 102 future scheduled messages via API (3 pages at limit=50).
  const total = 102;
  const batchSize = 10;
  for (let start = 1; start <= total; start += batchSize) {
    const end = Math.min(total, start + batchSize - 1);
    const jobs: Promise<void>[] = [];
    for (let i = start; i <= end; i++) {
      const label = String(i).padStart(3, '0');
      const deliverAt = new Date(baseDeliverMs + i * 60_000).toISOString();
      jobs.push(
        (async () => {
          const createRes = await context.request.post(`${origin}/api/v1/mail/drafts`, {
            headers: { Origin: origin },
            data: {
              account_id: account.id,
              to: [{ address: 'samira@studio.example' }],
              subject: `Paged scheduled ${label}`,
              body_html: `<p>Scheduled body ${label}</p>`,
            },
          });
          await expect(createRes).toBeOK();
          const draft = (await createRes.json()) as { id: string };
          const sendRes = await context.request.post(`${origin}/api/v1/mail/drafts/${draft.id}/send`, {
            headers: { Origin: origin },
            data: { deliver_at: deliverAt },
          });
          await expect(sendRes).toBeOK();
        })(),
      );
    }
    await Promise.all(jobs);
  }

  await page.goto('/mail');
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  await unified.getByRole('button', { name: /^Scheduled\b/u }).click();

  const scheduledView = page.getByTestId('mail-scheduled-view');
  const rows = scheduledView.getByTestId('mail-scheduled-row');
  const listEnd = scheduledView.getByTestId('mail-scheduled-list-end');

  await expect(scheduledView.getByTestId('mail-scheduled-count')).toHaveText('102');
  await expect(rows).toHaveCount(50);
  await expect(scheduledView.getByRole('button', { name: 'Show more' })).toHaveCount(0);
  await expect(listEnd).toHaveText('Loading more scheduled messages…');

  let page3Cursor: string | null = null;
  let failPage3 = true;
  let page3FailureCount = 0;

  await page.route(
    (url) => url.pathname === '/api/v1/mail/scheduled' && url.searchParams.has('cursor'),
    async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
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
  await expect(listEnd).toHaveText('Loading more scheduled messages…');
  expect(page3Cursor).toBeTruthy();
  expect(page3FailureCount).toBe(0);

  // Scrolling to the end of page 2 triggers page 3, which fails: loaded rows stay intact (no full-pane error) and no retry loop occurs
  // (QueryClient's default retry: 1 performs 1 initial attempt + 1 retry = 2 failed requests, then stops).
  await listEnd.scrollIntoViewIfNeeded();
  await expect(listEnd).toContainText('More scheduled messages could not be loaded.');
  await expect(listEnd.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(rows).toHaveCount(100);
  expect(page3FailureCount).toBe(2);

  // Allowing page 3 and clicking Try again loads the remaining 2 scheduled messages and shows end-of-list status.
  failPage3 = false;
  await listEnd.getByRole('button', { name: 'Try again' }).click();
  await expect(rows).toHaveCount(102);
  await expect(listEnd).toHaveText('No more scheduled messages');
  await expect(rows.filter({ hasText: 'Paged scheduled 102' })).toBeVisible();
});
