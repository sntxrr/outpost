import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  admin,
  connectLocalBridgeMailAccount,
  expect,
  post,
  setPreferences,
  test,
} from './instance';
import type { Locator, Page } from '@playwright/test';

test.use({ preSeedAdmin: true });

async function ruleNames(section: Locator): Promise<string[]> {
  return section.locator('[data-testid="mail-rule-item"] .mail-rule-name').allTextContents();
}

async function openMailRulesSection(page: Page): Promise<Locator> {
  await page.goto('/settings/mail');
  const section = page.getByTestId('mail-rules');
  await expect(section).toBeVisible();
  return section;
}

test('creates, validates, edits, toggles, reorders, detects missing folders, and deletes mail rules', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret', ['Archive', 'Receipts']);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-secret',
  });

  // Trigger a sync so folders (including Receipts, Sent, Drafts) are stored locally.
  const syncRes = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(syncRes.status()).toBe(202);
  let receiptsFolderID = '';
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/folders`);
      const body = (await res.json()) as { items?: { id: string; display_name: string; account_id: string }[] };
      const match = (body.items ?? []).find(
        (f) => f.account_id === account.id && f.display_name === 'Receipts',
      );
      if (match) receiptsFolderID = match.id;
      return Boolean(match);
    })
    .toBe(true);

  const section = await openMailRulesSection(page);
  await expect(section.getByTestId('mail-rules-empty')).toContainText('No mail rules yet');

  // 1. Open Create mail rule dialog and verify action mutual-exclusion & validation UI.
  await section.getByTestId('mail-rule-new').click();
  const dialog = page.getByTestId('mail-rule-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Rule name')).toBeFocused();

  // Checking Archive disables Move to folder, Move to Trash, and Pin to Inbox.
  await dialog.getByTestId('mail-rule-action-archive').check();
  await expect(dialog.getByTestId('mail-rule-action-move_to_folder')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-trash')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-pin')).toBeDisabled();
  await dialog.getByTestId('mail-rule-action-archive').uncheck();

  // Checking Pin to Inbox disables Move to folder, Archive, and Move to Trash.
  await dialog.getByTestId('mail-rule-action-pin').check();
  await expect(dialog.getByTestId('mail-rule-action-move_to_folder')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-archive')).toBeDisabled();
  await expect(dialog.getByTestId('mail-rule-action-trash')).toBeDisabled();
  await dialog.getByTestId('mail-rule-action-pin').uncheck();

  // Move to folder requires a specific account and excludes Sent/Drafts/Snoozed.
  await dialog.getByTestId('mail-rule-action-move_to_folder').check();
  // Single account is auto-selected when Move to folder is checked; switching back to All accounts shows hint.
  await dialog.getByTestId('mail-rule-account-select').selectOption('');
  await expect(dialog.getByTestId('mail-rule-move-needs-account')).toBeVisible();
  await dialog.getByTestId('mail-rule-account-select').selectOption(account.id);
  const folderSelect = dialog.getByTestId('mail-rule-folder-select');
  await expect(folderSelect).toBeVisible();
  const folderOptions = await folderSelect.locator('option').allTextContents();
  expect(folderOptions).toContain('Receipts');
  expect(folderOptions).not.toContain('Sent');
  expect(folderOptions).not.toContain('Drafts');

  // Create Rule 1: File receipts (move_to_folder + mark_read + stop_processing).
  await dialog.getByLabel('Rule name').fill('File receipts');
  await dialog.getByLabel('Condition 1 field').selectOption('subject');
  await dialog.getByLabel('Condition 1 operator').selectOption('contains');
  await dialog.getByLabel('Condition 1 value').fill('receipt');
  await dialog.getByTestId('mail-rule-add-condition').click();
  await dialog.getByLabel('Condition 2 field').selectOption('has_attachment');
  await dialog.getByLabel('Condition 2 operator').selectOption('is_true');
  await folderSelect.selectOption(receiptsFolderID);
  await dialog.getByTestId('mail-rule-action-mark_read').check();
  await dialog.getByTestId('mail-rule-stop-processing').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => ruleNames(section)).toEqual(['File receipts']);
  const firstRow = section.getByTestId('mail-rule-item').first();
  await expect(firstRow).toContainText('Work');
  await expect(firstRow).toContainText('Stops processing');
  await expect(firstRow).toContainText('Move to Receipts');
  await expect(firstRow).toContainText('Mark as read');
  await expect(firstRow.getByTestId('mail-rule-stats')).toContainText('Never matched');

  // 2. Create Rule 2: Mailing list archive (All accounts).
  await section.getByTestId('mail-rule-new').click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Archive newsletters');
  await dialog.getByTestId('mail-rule-match-mode').selectOption('any');
  await dialog.getByLabel('Condition 1 field').selectOption('mailing_list');
  await dialog.getByLabel('Condition 1 operator').selectOption('is_true');
  await dialog.getByTestId('mail-rule-action-archive').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  // 3. Create Rule 3: Pin VIP (All accounts).
  await section.getByTestId('mail-rule-new').click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Pin VIP');
  await dialog.getByLabel('Condition 1 field').selectOption('from');
  await dialog.getByLabel('Condition 1 operator').selectOption('ends_with');
  await dialog.getByLabel('Condition 1 value').fill('@vip.test');
  await dialog.getByTestId('mail-rule-action-pin').check();
  await dialog.getByTestId('mail-rule-action-star').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => ruleNames(section)).toEqual([
    'File receipts',
    'Archive newsletters',
    'Pin VIP',
  ]);

  // 4. Edit Rule 2 and verify changes persist.
  await section.getByRole('button', { name: 'Edit Archive newsletters' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Archive mailing lists');
  await dialog.getByRole('button', { name: 'Save rule' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => ruleNames(section)).toEqual([
    'File receipts',
    'Archive mailing lists',
    'Pin VIP',
  ]);

  // 5. Reorder using Move up button and verify persistence across reload.
  await section.getByRole('button', { name: 'Move Pin VIP up' }).click();
  await expect.poll(() => ruleNames(section)).toEqual([
    'File receipts',
    'Pin VIP',
    'Archive mailing lists',
  ]);

  // Reorder using Move up again to put Pin VIP first, then drag Archive mailing lists before Pin VIP.
  await section.getByRole('button', { name: 'Move Pin VIP up' }).click();
  await expect.poll(() => ruleNames(section)).toEqual([
    'Pin VIP',
    'File receipts',
    'Archive mailing lists',
  ]);

  // Drag Archive mailing lists above Pin VIP using its drag handle.
  const archiveHandle = section.getByRole('button', { name: 'Reorder Archive mailing lists' });
  const pinRow = section.locator('[data-testid="mail-rule-item"]', { hasText: 'Pin VIP' });
  const pinBox = await pinRow.boundingBox();
  expect(pinBox).not.toBeNull();
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await archiveHandle.dispatchEvent('dragstart', { dataTransfer });
    await pinRow.dispatchEvent('dragover', {
      dataTransfer,
      clientX: pinBox!.x + pinBox!.width / 2,
      clientY: pinBox!.y + 4,
    });
    await expect(pinRow).toHaveAttribute('data-drop-position', 'before');
    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().endsWith('/api/v1/mail/rules/order') &&
          res.request().method() === 'PUT' &&
          res.status() === 200,
      ),
      pinRow.dispatchEvent('drop', {
        dataTransfer,
        clientX: pinBox!.x + pinBox!.width / 2,
        clientY: pinBox!.y + 4,
      }),
    ]);
    await archiveHandle.dispatchEvent('dragend', { dataTransfer });
  } finally {
    await dataTransfer.dispose();
  }
  await expect.poll(() => ruleNames(section)).toEqual([
    'Archive mailing lists',
    'Pin VIP',
    'File receipts',
  ]);

  // Reload to verify priority order persisted on server.
  await page.reload();
  await expect.poll(() => ruleNames(page.getByTestId('mail-rules'))).toEqual([
    'Archive mailing lists',
    'Pin VIP',
    'File receipts',
  ]);

  // 6. Toggle enabled switch off and verify persistence across reload.
  const pinSwitch = page.getByRole('switch', { name: 'Enable Pin VIP' });
  await expect(pinSwitch).toBeChecked();
  await pinSwitch.click();
  await expect(pinSwitch).not.toBeChecked();
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Enable Pin VIP' })).not.toBeChecked();

  // 7. Delete the Receipts folder so File receipts surfaces the Missing folder badge.
  const delFolder = await context.request.delete(`${origin}/api/v1/mail/folders/${receiptsFolderID}`, {
    headers: { Origin: origin },
  });
  expect(delFolder.status()).toBe(204);

  await page.reload();
  const receiptsRow = page
    .getByTestId('mail-rules')
    .locator('[data-testid="mail-rule-item"]', { hasText: 'File receipts' });
  await expect(receiptsRow.getByTestId('mail-rule-missing-folder')).toContainText('Missing folder');

  // Disabling a rule with a missing folder still works cleanly.
  const receiptsSwitch = page.getByRole('switch', { name: 'Enable File receipts' });
  await expect(receiptsSwitch).toBeChecked();
  await receiptsSwitch.click();
  await expect(receiptsSwitch).not.toBeChecked();

  // Opening Edit on the missing-folder rule warns inside the dialog.
  await page.getByRole('button', { name: 'Edit File receipts' }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('mail-rule-dialog-missing-folder')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  // 8. Delete a rule via ConfirmDialog and verify removal persists across reload.
  await page.getByRole('button', { name: 'Delete Archive mailing lists permanently' }).click();
  const confirmDialog = page.getByTestId('confirm-dialog');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'Delete rule permanently' }).click();
  await expect(confirmDialog).toBeHidden();
  await expect.poll(() => ruleNames(page.getByTestId('mail-rules'))).toEqual([
    'Pin VIP',
    'File receipts',
  ]);

  await page.reload();
  await expect.poll(() => ruleNames(page.getByTestId('mail-rules'))).toEqual([
    'Pin VIP',
    'File receipts',
  ]);
});

test('creates rules from Mail right-click and reading pane overflow menus and applies them via Run now', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret', ['Archive', 'Receipts']);
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Acme Billing <billing@acme.test>',
    to: ['work@example.test'],
    subject: 'January invoice',
    body: 'Attached is your January invoice.',
  });
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Eng Digest <digest@lists.example.test>',
    to: ['work@example.test'],
    subject: 'Weekly engineering digest',
    body: 'Notes from this week.',
    headers: {
      'List-Id': 'Engineering Updates <eng-updates.lists.example.test>',
      'List-Unsubscribe': '<https://lists.example.test/unsub>',
    },
  });
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Teammate <teammate@example.test>',
    to: ['work@example.test'],
    subject: 'Coffee chat',
    body: 'See you at 3pm!',
  });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-secret',
  });

  const syncRes = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(syncRes.status()).toBe(202);
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/messages?view=all_inboxes`);
      const body = (await res.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).length;
    })
    .toBe(3);

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane).toContainText('January invoice');
  await expect(listPane).toContainText('Weekly engineering digest');

  // 1. Right-click sender message → "Create rule…" pre-fills From + account.
  const invoiceRow = listPane.locator('li.mail-row-item', { hasText: 'January invoice' });
  await invoiceRow.click({ button: 'right' });
  const contextMenu = page.getByRole('menu');
  await expect(contextMenu.getByRole('menuitem', { name: 'Create rule…' })).toBeVisible();
  await contextMenu.getByRole('menuitem', { name: 'Create rule…' }).click();

  const ruleDialog = page.getByTestId('mail-rule-dialog');
  await expect(ruleDialog).toBeVisible();
  await expect(ruleDialog.getByLabel('Rule name')).toHaveValue('Acme Billing');
  await expect(ruleDialog.getByTestId('mail-rule-account-select')).toHaveValue(account.id);
  await expect(ruleDialog.getByLabel('Condition 1 field')).toHaveValue('from');
  await expect(ruleDialog.getByLabel('Condition 1 operator')).toHaveValue('contains');
  await expect(ruleDialog.getByLabel('Condition 1 value')).toHaveValue('billing@acme.test');

  await ruleDialog.getByTestId('mail-rule-action-star').check();
  await ruleDialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(ruleDialog).toBeHidden();

  // 2. Open mailing-list message → reading pane ⋯ overflow → "Create rule…" pre-fills Mailing list + List-Id token.
  const digestRow = listPane.locator('li.mail-row-item', { hasText: 'Weekly engineering digest' });
  await digestRow.locator('button.mail-message-row').click();
  const readerPane = page.getByTestId('mail-reading-pane');
  await expect(readerPane).toContainText('Notes from this week.');

  await readerPane.getByRole('button', { name: 'More actions' }).click();
  const overflowMenu = page.getByRole('menu');
  await expect(overflowMenu.getByRole('menuitem', { name: 'Create rule…' })).toBeVisible();
  await overflowMenu.getByRole('menuitem', { name: 'Create rule…' }).click();

  await expect(ruleDialog).toBeVisible();
  await expect(ruleDialog.getByLabel('Rule name')).toHaveValue('Engineering Updates');
  await expect(ruleDialog.getByTestId('mail-rule-account-select')).toHaveValue(account.id);
  await expect(ruleDialog.getByLabel('Condition 1 field')).toHaveValue('mailing_list');
  await expect(ruleDialog.getByLabel('Condition 1 operator')).toHaveValue('contains');
  await expect(ruleDialog.getByLabel('Condition 1 value')).toHaveValue('eng-updates.lists.example.test');

  await ruleDialog.getByTestId('mail-rule-action-archive').check();
  await ruleDialog.getByTestId('mail-rule-action-mark_read').check();
  await ruleDialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(ruleDialog).toBeHidden();

  // 3. Go to Settings → Mail → Rules and run the mailing-list rule via Run now (dry-run preview → confirm apply).
  const section = await openMailRulesSection(page);
  await expect.poll(() => ruleNames(section)).toEqual(['Acme Billing', 'Engineering Updates']);

  await section.getByRole('button', { name: 'Run Engineering Updates now' }).click();
  const runDialog = page.getByTestId('mail-rule-run-dialog');
  await expect(runDialog).toBeVisible();
  await expect(runDialog.getByTestId('mail-rule-run-match-count')).toContainText(
    'This rule matches 1 message currently in Inbox.',
  );
  await expect(runDialog.getByTestId('mail-rule-run-list-note')).toContainText(
    'Mailing list conditions match newly synced mail and messages whose headers have been hydrated.',
  );

  await runDialog.getByRole('button', { name: 'Apply to 1 message' }).click();
  await expect(runDialog).toBeHidden();

  // Match stats update on the rule row.
  const engRow = section.locator('[data-testid="mail-rule-item"]', { hasText: 'Engineering Updates' });
  await expect(engRow.getByTestId('mail-rule-stats')).toContainText('Matched 1 time');

  // Running again previews 0 matches in Inbox.
  await section.getByRole('button', { name: 'Run Engineering Updates now' }).click();
  await expect(runDialog).toBeVisible();
  await expect(runDialog.getByTestId('mail-rule-run-match-count')).toContainText(
    'No current Inbox messages match this rule.',
  );
  await runDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(runDialog).toBeHidden();

  // Verify in Mail that the digest moved out of Inbox while the other messages remain.
  await page.goto('/mail');
  await expect(listPane).toContainText('January invoice');
  await expect(listPane).toContainText('Coffee chat');
  await expect(listPane).not.toContainText('Weekly engineering digest');
});

test('automatically executes enabled rules on newly arrived mail, updates match counts, and suppresses desktop notifications for read/archived/trashed arrivals', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret', ['Archive', 'Trash', 'Receipts']);
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Welcome <welcome@example.test>',
    to: ['work@example.test'],
    subject: 'Initial welcome',
    body: 'Already in Inbox before rules exist.',
    headers: { 'Message-ID': '<e2e-rules-init@example.test>' },
  });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-secret',
  });

  const initSync = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(initSync.status()).toBe(202);
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/messages?view=all_inboxes&sort=newest`);
      const body = (await res.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).some((m) => m.subject === 'Initial welcome');
    })
    .toBe(true);

  await setPreferences(context, origin, { mail_desktop_notifications: true });

  // Capture in-tab desktop notifications deterministically (no Web Push subscribed).
  await page.addInitScript(() => {
    const win = window as unknown as {
      __tabNotifications: Array<{ title: string; body: string; tag: string }>;
    };
    win.__tabNotifications = [];
    const Wrapped = function (this: unknown, title: string, options?: NotificationOptions) {
      win.__tabNotifications.push({
        title,
        body: options?.body ?? '',
        tag: options?.tag ?? '',
      });
      return {
        title,
        body: options?.body ?? '',
        tag: options?.tag ?? '',
        onclick: null,
        close() {},
      };
    } as unknown as typeof Notification;
    Object.defineProperty(Wrapped, 'permission', {
      configurable: true,
      get: () => 'granted' as NotificationPermission,
    });
    Wrapped.requestPermission = async () => 'granted';
    Object.defineProperty(window, 'Notification', {
      configurable: true,
      writable: true,
      value: Wrapped,
    });
  });

  // Load /mail and wait for MailLiveHost's initial newest-mail baseline request.
  const baselineFetch = page.waitForResponse(
    (res) =>
      res.url().includes('/api/v1/mail/messages') &&
      res.url().includes('view=all_inboxes') &&
      res.url().includes('sort=newest') &&
      res.ok(),
  );
  await page.goto('/mail');
  await baselineFetch;
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane).toContainText('Initial welcome');

  // Create enabled rules: archive+mark_read, trash, mark_read, and star-only.
  for (const rule of [
    {
      name: 'Archive invoices',
      match_mode: 'all',
      conditions: [{ field: 'from', operator: 'contains', value: 'billing@acme.test' }],
      actions: [{ type: 'archive' }, { type: 'mark_read' }],
    },
    {
      name: 'Trash promos',
      match_mode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'Flash Promo' }],
      actions: [{ type: 'trash' }],
    },
    {
      name: 'Mark alerts read',
      match_mode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'Quiet alert' }],
      actions: [{ type: 'mark_read' }],
    },
    {
      name: 'Star VIP',
      match_mode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'VIP check-in' }],
      actions: [{ type: 'star' }],
    },
  ]) {
    const res = await context.request.post(`${origin}/api/v1/mail/rules`, {
      headers: { Origin: origin },
      data: rule,
    });
    expect(res.status()).toBe(201);
  }

  // Deliver 5 new arrivals: 3 suppressed (archive+read, trash, mark_read) and 2 notifying (star, unmatched).
  for (const msg of [
    {
      from: 'Acme Billing <billing@acme.test>',
      subject: 'Monthly invoice',
      body: 'Auto-archived and read.',
      id: '<e2e-rules-inv@acme.test>',
    },
    {
      from: 'Shop Ads <ads@shop.test>',
      subject: 'Flash Promo',
      body: 'Auto-trashed.',
      id: '<e2e-rules-promo@shop.test>',
    },
    {
      from: 'Ops Bot <bot@ops.test>',
      subject: 'Quiet alert',
      body: 'Auto-marked read.',
      id: '<e2e-rules-alert@ops.test>',
    },
    {
      from: 'CEO <ceo@company.test>',
      subject: 'VIP check-in',
      body: 'Starred and should notify.',
      id: '<e2e-rules-vip@company.test>',
    },
    {
      from: 'Teammate <teammate@example.test>',
      subject: 'Team lunch',
      body: 'Plain arrival that should notify.',
      id: '<e2e-rules-lunch@example.test>',
    },
  ]) {
    await fakeMail.deliverMessage({
      username: 'work@example.test',
      from: msg.from,
      to: ['work@example.test'],
      subject: msg.subject,
      body: msg.body,
      headers: { 'Message-ID': msg.id },
    });
  }

  const syncRes = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(syncRes.status()).toBe(202);

  // Wait for both notifying messages to appear in Inbox and trigger desktop notifications.
  await expect(listPane).toContainText('VIP check-in');
  await expect(listPane).toContainText('Team lunch');
  await expect(listPane).toContainText('Quiet alert');
  await expect(listPane).not.toContainText('Monthly invoice');
  await expect(listPane).not.toContainText('Flash Promo');

  const getTabNotifications = () =>
    page.evaluate(() => {
      const win = window as unknown as {
        __tabNotifications: Array<{ title: string; body: string; tag: string }>;
      };
      return win.__tabNotifications.map((n) => n.body).sort();
    });
  await expect.poll(getTabNotifications).toEqual(['Team lunch', 'VIP check-in']);

  // Verify folder placement and read/star flags via API.
  const foldersRes = await context.request.get(`${origin}/api/v1/mail/folders`);
  const foldersBody = (await foldersRes.json()) as {
    items?: Array<{ id: string; account_id: string; role: string }>;
  };
  const byRole = new Map(
    (foldersBody.items ?? []).filter((f) => f.account_id === account.id).map((f) => [f.role, f.id]),
  );

  const listFolder = async (folderId: string) => {
    const res = await context.request.get(`${origin}/api/v1/mail/messages?folder_id=${folderId}`);
    const body = (await res.json()) as {
      items?: Array<{ subject: string; is_read: boolean; is_flagged: boolean }>;
    };
    return body.items ?? [];
  };

  await expect
    .poll(async () => {
      const archived = await listFolder(byRole.get('archive')!);
      const inv = archived.find((m) => m.subject === 'Monthly invoice');
      return Boolean(inv && inv.is_read);
    })
    .toBe(true);

  await expect
    .poll(async () => {
      const trashed = await listFolder(byRole.get('trash')!);
      return trashed.some((m) => m.subject === 'Flash Promo');
    })
    .toBe(true);

  const inboxItems = await listFolder(byRole.get('inbox')!);
  const quiet = inboxItems.find((m) => m.subject === 'Quiet alert');
  const vip = inboxItems.find((m) => m.subject === 'VIP check-in');
  expect(quiet?.is_read).toBe(true);
  expect(vip?.is_flagged).toBe(true);
  expect(vip?.is_read).toBe(false);

  // Re-verify no late desktop notifications fired after Archive/Trash moves settled.
  expect(await getTabNotifications()).toEqual(['Team lunch', 'VIP check-in']);

  // Confirm match_count incremented for every rule in Settings → Mail → Rules.
  const section = await openMailRulesSection(page);
  for (const name of ['Archive invoices', 'Trash promos', 'Mark alerts read', 'Star VIP']) {
    const row = section.locator('[data-testid="mail-rule-item"]', { hasText: name });
    await expect(row.getByTestId('mail-rule-stats')).toContainText('Matched 1 time');
  }
});

test('offers "Also apply to existing Inbox messages" on Create and Edit with zero-match toast and shared preview/confirm dialog', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('work@example.test', 'work-secret', ['Archive', 'Receipts']);
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Acme Billing <billing@acme.test>',
    to: ['work@example.test'],
    subject: 'February receipt',
    body: 'Paid in full.',
  });
  await fakeMail.deliverMessage({
    username: 'work@example.test',
    from: 'Teammate <teammate@example.test>',
    to: ['work@example.test'],
    subject: 'Standup notes',
    body: 'See notes inside.',
  });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: 'work@example.test',
    username: 'work@example.test',
    password: 'work-secret',
  });

  const syncRes = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(syncRes.status()).toBe(202);
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/messages?view=all_inboxes`);
      const body = (await res.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).length;
    })
    .toBe(2);

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane).toContainText('February receipt');
  await expect(listPane).toContainText('Standup notes');

  // 1. Create rule from Mail right-click with "Also apply to existing Inbox messages" checked.
  const receiptRow = listPane.locator('li.mail-row-item', { hasText: 'February receipt' });
  await receiptRow.click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: 'Create rule…' }).click();

  const ruleDialog = page.getByTestId('mail-rule-dialog');
  await expect(ruleDialog).toBeVisible();
  const applyCheckbox = ruleDialog.getByTestId('mail-rule-apply-existing');
  await expect(applyCheckbox).toBeHidden();

  await ruleDialog.getByTestId('mail-rule-action-archive').check();
  await expect(applyCheckbox).toBeVisible();
  await expect(applyCheckbox).not.toBeChecked();
  await applyCheckbox.check();
  await ruleDialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(ruleDialog).toBeHidden();

  // Shared preview/confirm dialog opens directly in Mail showing match count, actions, and no-undo note.
  const runDialog = page.getByTestId('mail-rule-run-dialog');
  await expect(runDialog).toBeVisible();
  await expect(runDialog.getByTestId('mail-rule-run-match-count')).toContainText(
    'This rule matches 1 message currently in Inbox.',
  );
  await expect(runDialog.getByTestId('mail-rule-run-actions')).toContainText('Actions: Archive.');
  await expect(runDialog.getByTestId('mail-rule-run-no-undo')).toBeVisible();

  await runDialog.getByRole('button', { name: 'Apply to 1 message' }).click();
  await expect(runDialog).toBeHidden();
  await expect(listPane).not.toContainText('February receipt');
  await expect(listPane).toContainText('Standup notes');

  // 2. Settings Create with "Also apply to existing Inbox messages" checked and 0 matches closes with quiet toast (no confirm dialog).
  const section = await openMailRulesSection(page);
  await section.getByTestId('mail-rule-new').click();
  await expect(ruleDialog).toBeVisible();
  await expect(ruleDialog.getByTestId('mail-rule-apply-existing')).toBeHidden();
  await ruleDialog.getByLabel('Rule name').fill('No matches yet');
  await ruleDialog.getByLabel('Condition 1 value').fill('nobody@never.test');
  await ruleDialog.getByTestId('mail-rule-action-star').check();
  await expect(ruleDialog.getByTestId('mail-rule-apply-existing')).not.toBeChecked();
  await ruleDialog.getByTestId('mail-rule-apply-existing').check();
  await ruleDialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(ruleDialog).toBeHidden();
  await expect(page.getByTestId('mail-rule-run-dialog')).toHaveCount(0);
  await expect(page.locator('.toast-viewport')).toContainText('No existing Inbox messages matched');

  // 3. Edit that rule in Settings to match Standup notes with checkbox checked -> shared preview/confirm dialog -> apply.
  await section.getByRole('button', { name: 'Edit No matches yet' }).click();
  await expect(ruleDialog).toBeVisible();
  await expect(ruleDialog.getByTestId('mail-rule-apply-existing')).not.toBeChecked();
  await ruleDialog.getByLabel('Condition 1 value').fill('teammate@example.test');
  await ruleDialog.getByTestId('mail-rule-apply-existing').check();
  await ruleDialog.getByRole('button', { name: 'Save rule' }).click();
  await expect(ruleDialog).toBeHidden();

  await expect(runDialog).toBeVisible();
  await expect(runDialog.getByTestId('mail-rule-run-match-count')).toContainText(
    'This rule matches 1 message currently in Inbox.',
  );
  await runDialog.getByRole('button', { name: 'Apply to 1 message' }).click();
  await expect(runDialog).toBeHidden();

  const editedRow = section.locator('[data-testid="mail-rule-item"]', { hasText: 'No matches yet' });
  await expect(editedRow.getByTestId('mail-rule-stats')).toContainText('Matched 1 time');
});

test('runs rules in the background for Inboxes over 2,000 messages and surfaces dismissible Notification Bell links across reload', async ({
  page,
  context,
  origin,
  fakeMail,
  dataDir,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('pop@example.test', 'pop-secret', ['INBOX']);

  // Create a POP3 account so local folder moves finish cleanly without remote IMAP write-back.
  const acctRes = await context.request.post(`${origin}/api/v1/mail/accounts`, {
    headers: { Origin: origin },
    data: {
      provider: 'pop3',
      name: 'Bulk POP3',
      email: 'pop@example.test',
      imap_host: fakeMail.pop3Host,
      imap_port: fakeMail.pop3Port,
      imap_security: 'local_bridge',
      imap_username: 'pop@example.test',
      imap_password: 'pop-secret',
    },
  });
  expect(acctRes.status()).toBe(201);
  const account = (await acctRes.json()) as { id: string };

  const folderRes = await context.request.post(`${origin}/api/v1/mail/folders`, {
    headers: { Origin: origin },
    data: { account_id: account.id, name: 'Receipts' },
  });
  expect(folderRes.status()).toBe(201);
  const receiptsFolder = (await folderRes.json()) as { id: string };

  const foldersRes = await context.request.get(`${origin}/api/v1/mail/folders`);
  const foldersBody = (await foldersRes.json()) as {
    items?: Array<{ id: string; account_id: string; role: string }>;
  };
  const inboxID = (foldersBody.items ?? []).find(
    (f) => f.account_id === account.id && f.role === 'inbox',
  )?.id;
  expect(inboxID).toBeTruthy();

  // Seed 2,010 Inbox messages directly in SQLite (2,005 non-matching + 5 matching including 3 older than newest 2,000)
  // so after the move rule moves 5 messages, 2,005 remain in Inbox for the second background run test.
  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const wsRow = db.prepare('SELECT workspace_id FROM mail_accounts WHERE id = ?').get(account.id) as {
      workspace_id: string;
    };
    const insert = db.prepare(`
      INSERT INTO mail_messages (
        id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
        subject, from_name, from_address, from_json, received_at, sort_at,
        is_read, is_flagged, body_fetched, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?)
    `);
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    db.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 2010; i++) {
      const hex = i.toString(16).padStart(12, '0');
      const msgID = `msg_01930000-0000-7000-8000-${hex}`;
      const thrID = `thr_01930000-0000-7000-8000-${hex}`;
      const isReceipt = i <= 3 || i >= 2009;
      const fromAddr = isReceipt ? 'billing@vendor.test' : 'friend@example.test';
      const fromName = isReceipt ? 'Vendor Billing' : 'Friend';
      const subject = isReceipt ? `Bulk Receipt #${i}` : `Regular Mail #${i}`;
      const ts = new Date(baseMs + i * 1000).toISOString().replace('Z', '000Z');
      insert.run(
        msgID,
        wsRow.workspace_id,
        account.id,
        inboxID!,
        i,
        thrID,
        subject,
        fromName,
        fromAddr,
        JSON.stringify([{ name: fromName, address: fromAddr }]),
        ts,
        ts,
        ts,
        ts,
      );
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  // 1. Create a move_to_folder rule in Settings with "Also apply to existing Inbox messages" checked.
  const section = await openMailRulesSection(page);
  await section.getByTestId('mail-rule-new').click();
  const ruleDialog = page.getByTestId('mail-rule-dialog');
  await expect(ruleDialog).toBeVisible();
  await ruleDialog.getByLabel('Rule name').fill('File bulk receipts');
  await ruleDialog.getByTestId('mail-rule-account-select').selectOption(account.id);
  await ruleDialog.getByLabel('Condition 1 value').fill('billing@vendor.test');
  await ruleDialog.getByTestId('mail-rule-action-move_to_folder').check();
  await ruleDialog.getByTestId('mail-rule-folder-select').selectOption(receiptsFolder.id);
  await ruleDialog.getByTestId('mail-rule-apply-existing').check();
  await ruleDialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(ruleDialog).toBeHidden();

  // Preview reports match count out of newest 2,000 (2) and background execution button.
  const runDialog = page.getByTestId('mail-rule-run-dialog');
  await expect(runDialog).toBeVisible();
  await expect(runDialog.getByTestId('mail-rule-run-match-count')).toContainText(
    'Matches 2 of the newest 2,000 Inbox messages.',
  );
  await expect(runDialog.getByTestId('mail-rule-run-truncated')).toContainText('background');
  await runDialog.getByRole('button', { name: 'Run in background' }).click();
  await expect(runDialog).toBeHidden();
  await expect(page.locator('.toast-viewport')).toContainText('Running "File bulk receipts" on Inbox in the background');

  // 2. Notification Bell updates live via SSE with the completed run (all 5 matches, including the 3 older than 2,000).
  const bell = page.getByTestId('notification-bell');
  await expect(bell).toHaveAttribute('data-count', '1');

  // Reload to verify Notification Bell hydrates recent completed runs from GET /api/v1/mail/rules/runs.
  await page.reload();
  await expect(bell).toHaveAttribute('data-count', '1');

  await bell.click();
  const popover = page.getByTestId('notifications-popover');
  const mailGroup = popover.getByTestId('notifications-group-mail');
  await expect(mailGroup).toBeVisible();
  const runItem = mailGroup.locator('[data-testid^="notification-mail-rule-run-"]').first();
  await expect(runItem).toContainText('Rule "File bulk receipts" finished');
  await expect(runItem).toContainText('Applied to 5 messages');
  await expect(runItem).toContainText('Open Receipts');

  // Clicking the move-rule Bell item navigates directly to the destination folder in Mail.
  await runItem.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp('/mail'));
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane).toContainText('Bulk Receipt #1');
  await expect(listPane).toContainText('Bulk Receipt #2010');

  // Dismissing the Bell item persists across reload.
  await bell.click();
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: 'Dismiss Rule "File bulk receipts" finished' }).click();
  await expect(bell).toHaveAttribute('data-count', '0');
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(bell).toHaveAttribute('data-count', '0');

  // 3. A non-move background rule links to User Settings -> Mail -> Rules.
  const starRuleRes = await context.request.post(`${origin}/api/v1/mail/rules`, {
    headers: { Origin: origin },
    data: {
      name: 'Star regular mail',
      mail_account_id: account.id,
      match_mode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'Regular Mail #2000' }],
      actions: [{ type: 'star' }],
    },
  });
  expect(starRuleRes.status()).toBe(201);
  const starRule = (await starRuleRes.json()) as { id: string };

  const starRunRes = await context.request.post(`${origin}/api/v1/mail/rules/${starRule.id}/run`, {
    headers: { Origin: origin },
    data: { dry_run: false },
  });
  expect(starRunRes.status()).toBe(200);
  const starRunBody = (await starRunRes.json()) as { background: boolean; run_id?: string };
  expect(starRunBody.background).toBe(true);
  expect(starRunBody.run_id).toMatch(/^mrr_/);

  // Bell receives the new completed run live via SSE and links to /settings/mail#mail-rules.
  await expect(bell).toHaveAttribute('data-count', '1');
  await bell.click();
  const starRunItem = popover.getByTestId(`notification-mail-rule-run-${starRunBody.run_id}`);
  await expect(starRunItem).toContainText('Rule "Star regular mail" finished');
  await expect(starRunItem).toContainText('Applied to 1 message');
  await expect(starRunItem).toContainText('View rules');
  await starRunItem.getByRole('link').click();
  await expect(page).toHaveURL(`${origin}/settings/mail#mail-rules`);
  await expect(page.getByTestId('mail-rules')).toBeVisible();
});

test('Rule-backed Mail Views: view-only & combined creation, backfill, position order, Cmd+K, l picker, and disable/uncheck lifecycle', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.addAccount('views-rule@example.test', 'vr-secret', ['Archive']);
  await fakeMail.deliverMessage({
    username: 'views-rule@example.test',
    from: 'Acme Billing <billing@acme.test>',
    to: ['views-rule@example.test'],
    subject: 'Acme Receipt #101',
    body: 'Paid in full.',
  });
  await fakeMail.deliverMessage({
    username: 'views-rule@example.test',
    from: 'Ops Team <ops@acme.test>',
    to: ['views-rule@example.test'],
    subject: 'Deploy Status Green',
    body: 'All services healthy.',
  });
  await fakeMail.deliverMessage({
    username: 'views-rule@example.test',
    from: 'Friend <friend@example.test>',
    to: ['views-rule@example.test'],
    subject: 'Coffee Tomorrow',
    body: 'See you at 10.',
  });

  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Primary',
    email: 'views-rule@example.test',
    username: 'views-rule@example.test',
    password: 'vr-secret',
  });
  const syncRes = await context.request.post(`${origin}/api/v1/mail/accounts/${account.id}/sync`, {
    headers: { Origin: origin },
  });
  expect(syncRes.status()).toBe(202);
  await expect
    .poll(async () => {
      const res = await context.request.get(`${origin}/api/v1/mail/messages`);
      const body = (await res.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).length;
    })
    .toBe(3);

  // 1. Create a view-only rule (0 Inbox actions) with a custom View name in Settings.
  const section = await openMailRulesSection(page);
  await section.getByTestId('mail-rule-new').click();
  const dialog = page.getByTestId('mail-rule-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Acme Invoices Rule');
  await dialog.getByLabel('Condition 1 value').fill('billing@acme.test');

  // With 0 Inbox actions, "Also apply to existing Inbox messages" is hidden.
  await expect(dialog.getByTestId('mail-rule-apply-existing')).toBeHidden();
  await dialog.getByTestId('mail-rule-show-as-view').check();
  await expect(dialog.getByTestId('mail-rule-view-name')).toBeVisible();
  await expect(dialog.getByTestId('mail-rule-view-name')).toHaveAttribute('placeholder', 'Acme Invoices Rule');
  await dialog.getByTestId('mail-rule-view-name').fill('Acme Receipts');
  await expect(dialog.getByTestId('mail-rule-apply-existing')).toBeHidden();

  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  const firstItem = section.locator('[data-testid="mail-rule-item"]', { hasText: 'Acme Invoices Rule' });
  await expect(firstItem.getByTestId('mail-rule-view-badge')).toHaveText('View: Acme Receipts');
  await expect(firstItem).toContainText('Show as view "Acme Receipts"');
  // View-only rule hides "Run now" in Settings.
  await expect(firstItem.getByRole('button', { name: 'Run Acme Invoices Rule now' })).toHaveCount(0);

  // 2. Create a combined rule (Star + Show matching mail as a view, blank view_name defaults to rule name)
  //    with "Also apply to existing Inbox messages" checked -> dry_run preview strictly previews Star action.
  await section.getByTestId('mail-rule-new').click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Rule name').fill('Deploy Updates');
  await dialog.getByLabel('Condition 1 value').fill('ops@acme.test');
  await dialog.getByTestId('mail-rule-action-star').check();
  await dialog.getByTestId('mail-rule-show-as-view').check();
  await expect(dialog.getByTestId('mail-rule-apply-existing')).toBeVisible();
  await dialog.getByTestId('mail-rule-apply-existing').check();
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();

  const runDialog = page.getByTestId('mail-rule-run-dialog');
  await expect(runDialog).toBeVisible();
  await expect(runDialog.getByTestId('mail-rule-run-match-count')).toContainText(
    'This rule matches 1 message currently in Inbox.',
  );
  await expect(runDialog.getByTestId('mail-rule-run-actions')).toHaveText('Actions: Star.');
  await runDialog.getByRole('button', { name: 'Apply to 1 message' }).click();
  await expect(runDialog).toBeHidden();

  // 3. Navigate to Mail and verify both Rule-backed Views appear in position ASC beneath Built-in Views.
  await page.goto('/mail');
  const viewsList = page.getByTestId('mail-views-list');
  await expect(viewsList).toBeVisible();
  const ruleNavItems = viewsList.locator('button[data-mail-view-kind="rule"]');
  await expect(ruleNavItems).toHaveCount(2);
  await expect(ruleNavItems.nth(0)).toContainText('Acme Receipts');
  await expect(ruleNavItems.nth(1)).toContainText('Deploy Updates');

  // Verify local backfill populated Acme Receipts without removing it from Inbox.
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane).toContainText('Acme Receipt #101');
  await ruleNavItems.nth(0).click();
  await expect(listPane).toContainText('Acme Receipt #101');
  await expect(listPane).not.toContainText('Coffee Tomorrow');

  // 4. Verify Cmd/Ctrl+K shows the Rule-backed View jump target.
  await page.keyboard.press('ControlOrMeta+k');
  const searchInput = page.getByTestId('header-search-input');
  await expect(searchInput).toBeFocused();
  await searchInput.fill('Deploy Updates');
  const jumpOption = page.getByRole('option', { name: /Deploy Updates/ });
  await expect(jumpOption).toBeVisible();
  await jumpOption.click();
  await expect(listPane).toContainText('Deploy Status Green');

  // 5. Verify `l` picker includes Rule-backed Mail Views and supports manual_add override.
  await page.getByRole('button', { name: /Inbox/ }).first().click();
  await expect(listPane).toContainText('Coffee Tomorrow');
  const coffeeRow = listPane.locator('li.mail-row-item', { hasText: 'Coffee Tomorrow' });
  await coffeeRow.click();
  await page.keyboard.press('l');
  const picker = page.getByTestId('mail-views-picker');
  await expect(picker).toBeVisible();
  const acmeOption = picker.getByRole('option', { name: /Acme Receipts/ });
  await expect(acmeOption).toBeVisible();
  await acmeOption.click();
  await expect(picker).toBeHidden();

  await ruleNavItems.nth(0).click();
  await expect(listPane).toContainText('Coffee Tomorrow');

  // 6. Disable Acme Invoices Rule in Settings -> view hidden in Mail; re-enable -> restored with override intact.
  const rulesSection = await openMailRulesSection(page);
  const toggleSwitch = rulesSection.getByRole('switch', { name: 'Enable Acme Invoices Rule' });
  await expect(toggleSwitch).toBeChecked();
  await toggleSwitch.click();
  await expect(toggleSwitch).not.toBeChecked();

  await page.goto('/mail');
  await expect(viewsList.locator('button[data-mail-view-kind="rule"]')).toHaveCount(1);
  await expect(viewsList).not.toContainText('Acme Receipts');

  await openMailRulesSection(page);
  const reenableSwitch = page.getByRole('switch', { name: 'Enable Acme Invoices Rule' });
  await expect(reenableSwitch).not.toBeChecked();
  await reenableSwitch.click();
  await expect(reenableSwitch).toBeChecked();
  await page.goto('/mail');
  await expect(viewsList.locator('button[data-mail-view-kind="rule"]')).toHaveCount(2);
  await viewsList.locator('button[data-mail-view-kind="rule"]', { hasText: 'Acme Receipts' }).click();
  await expect(listPane).toContainText('Coffee Tomorrow');

  // 7. Unchecking show_as_view removes the rule view completely.
  await openMailRulesSection(page);
  await page.getByRole('button', { name: 'Edit Deploy Updates' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('mail-rule-show-as-view').uncheck();
  await dialog.getByRole('button', { name: 'Save rule' }).click();
  await expect(dialog).toBeHidden();

  await page.goto('/mail');
  await expect(viewsList.locator('button[data-mail-view-kind="rule"]')).toHaveCount(1);
  await expect(viewsList).not.toContainText('Deploy Updates');
});
