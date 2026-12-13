import { admin, connectLocalBridgeMailAccount, expect, hoursAgo, pickDate, pickTime, post, setPreferences, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

/** Whether the fake server holds a message at uid in mailbox. */
async function serverHas(fakeMail: FakeMailServer, mailbox: string, uid: number): Promise<boolean> {
  try {
    await fakeMail.messageFlags(uid, { mailbox });
    return true;
  } catch {
    return false;
  }
}

/** A civil YYYY-MM-DD date N days from now in local time. */
function dateDaysFromNow(days: number): string {
  const at = new Date(Date.now() + days * 24 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

test('snoozes with B, lists it in Snoozed with a count, changes the time and unsnoozes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'manual' });
  for (const [index, subject] of ['Lunch plans', 'Quarterly report'].entries()) {
    await fakeMail.deliverMessage({
      from: 'Rowan Park <rowan@grove.example>',
      to: [fakeMail.username],
      subject,
      body: `About ${subject.toLowerCase()}.`,
      headers: { 'Message-ID': `<snooze-${index}@grove.example>` },
      date: hoursAgo(index + 1),
    });
  }
  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  const readingPane = page.getByTestId('mail-reading-pane');
  const unified = page.getByTestId('mail-sidebar').getByRole('navigation', { name: 'Unified views' });
  const snoozedNav = unified.getByRole('button', { name: /^Snoozed/ });
  const row = (subject: string) => listPane.locator('.mail-message-row', { hasText: subject });

  await row('Lunch plans').click();
  await expect(readingPane.getByRole('heading', { name: 'Lunch plans' })).toBeVisible();

  // B opens the menu with every choice, the first one it offers focused
  // (Later today is not offered after 6 PM).
  await page.keyboard.press('b');
  const menu = page.getByRole('menu').filter({ visible: true });
  for (const choice of ['Later today', 'Tomorrow', 'Next week', 'Pick a date and time…']) {
    await expect(menu.getByRole('menuitem', { name: new RegExp(`^${choice}`) })).toBeAttached();
  }
  await expect(menu.locator('[role="menuitem"]:not(:disabled)').first()).toBeFocused();

  // Tomorrow takes it out of the Inbox and into a new Snoozed folder on the server.
  await menu.getByRole('menuitem', { name: /^Tomorrow/ }).click();
  await expect(row('Lunch plans')).toHaveCount(0);
  await expect(row('Quarterly report')).toBeVisible();
  await expect.poll(() => serverHas(fakeMail, 'Snoozed', 1)).toBe(true);
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed\s*1$/);

  // The Snoozed view lists it with when it comes back.
  await snoozedNav.click();
  await expect(row('Lunch plans')).toBeVisible();
  await expect(listPane.locator('.mail-message-row')).toHaveCount(1);
  const until = row('Lunch plans').locator('.mail-row-snoozed time');
  await expect(until).toContainText('Until');
  const firstWake = await until.getAttribute('datetime');

  // A custom time changes when it comes back; it stays snoozed.
  await row('Lunch plans').click();
  await readingPane.getByTestId('mail-snooze-toolbar').click();
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /^Pick a date and time/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Snooze until' });
  await expect(dialog.locator('input[type="datetime-local"]')).toHaveCount(0);
  // Pressing Escape inside the DatePicker popover closes only the popover, keeping the Snooze dialog open.
  const dateTrigger = dialog.getByTestId('mail-snooze-custom-date');
  await dateTrigger.click();
  await expect(dateTrigger).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(dateTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(dialog).toBeVisible();
  await pickDate(dateTrigger, dateDaysFromNow(3));
  await pickTime(dialog.getByTestId('mail-snooze-custom-time'), '10:30');
  await dialog.getByRole('button', { name: 'Snooze', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(until).not.toHaveAttribute('datetime', firstWake ?? '');
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed\s*1$/);

  // Unsnooze now brings it back to the Inbox at once.
  await row('Lunch plans').click();
  await page.keyboard.press('b');
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: /Unsnooze now/ }).click();
  await expect(row('Lunch plans')).toHaveCount(0);
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed$/);
  await expect.poll(() => serverHas(fakeMail, 'Snoozed', 1)).toBe(false);
  await unified.getByRole('button', { name: /^All Inboxes/ }).click();
  await expect(row('Lunch plans')).toBeVisible();
  await expect(row('Quarterly report')).toBeVisible();

  // Context-menu SnoozePickerDialog also uses shared DatePicker & TimeCombobox and honors date_format, 24h, and weekStart.
  await setPreferences(context, origin, {
    date_format: 'ymd',
    calendar_time_format: '24h',
    calendar_week_start: 'monday',
  });
  await page.reload();
  await expect(row('Quarterly report')).toBeVisible();
  await row('Quarterly report').click({ button: 'right' });
  await page.getByRole('menu').filter({ visible: true }).getByRole('menuitem', { name: 'Snooze', exact: true }).click();
  const pickerDialog = page.getByTestId('mail-snooze-dialog');
  await expect(pickerDialog).toBeVisible();
  await pickerDialog.getByRole('button', { name: /^Pick a date and time/ }).click();
  await expect(pickerDialog.locator('input[type="datetime-local"]')).toHaveCount(0);
  const targetDate = dateDaysFromNow(4);
  const pickerDate = pickerDialog.getByTestId('mail-snooze-custom-date');
  const pickerTime = pickerDialog.getByTestId('mail-snooze-custom-time');
  await expect(pickerTime).toHaveAttribute('data-time-format', '24h');
  await pickerDate.click();
  const pickerId = await pickerDate.getAttribute('data-date-picker-id');
  const datePopover = page.locator(`[data-date-picker-popover="true"][data-date-picker-id=${JSON.stringify(pickerId)}]`);
  await expect(datePopover.getByRole('columnheader').first()).toHaveAccessibleName('Monday');
  await page.keyboard.press('Escape');
  await expect(datePopover).toBeHidden();
  await expect(pickerDialog).toBeVisible();
  await pickDate(pickerDate, targetDate);
  await expect(pickerDate).toContainText(targetDate);
  await pickTime(pickerTime, '14:30');
  await expect(pickerTime).toHaveValue('14:30');
  await pickerDialog.getByRole('button', { name: 'Snooze', exact: true }).click();
  await expect(pickerDialog).toBeHidden();
  await expect(row('Quarterly report')).toHaveCount(0);
  await expect(snoozedNav).toHaveAccessibleName(/^Snoozed\s*1$/);
});
