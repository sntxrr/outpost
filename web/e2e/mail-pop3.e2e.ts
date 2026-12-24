import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { components } from '../src/api/schema';
import { admin, expect, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

test('downloads POP3 mail into local folders, keeps it on the server by default, and deletes it there once the User chooses', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverPOP3({
    from: 'Samira Chen <samira@studio.example>',
    to: ['alice@example.test'],
    subject: 'Cabin keys',
    body: 'The keys are under the blue flowerpot.',
    headers: { 'Message-ID': '<cabin-keys@studio.example>' },
  });
  await fakeMail.deliverPOP3({
    from: 'Northwind Billing <billing@northwind.example>',
    to: ['alice@example.test'],
    subject: 'Invoice ready',
    body: 'Your November invoice is ready.',
  });

  const account = await post<components['schemas']['MailAccountResource']>(context, origin, '/mail/accounts', {
    name: 'Home POP',
    email: fakeMail.username,
    color: '#3b82f6',
    provider: 'pop3',
    imap_host: fakeMail.pop3Host,
    imap_port: fakeMail.pop3Port,
    imap_security: 'local_bridge',
    imap_username: fakeMail.username,
    imap_password: fakeMail.password,
  });

  // Both messages land in Outpost's own Inbox, beside its own Sent, Drafts, Archive and Trash.
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Cabin keys/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Invoice ready/ })).toBeVisible();
  const accountFolders = page.getByRole('navigation', { name: 'Mail Accounts' });
  await expect(accountFolders.getByRole('button', { name: 'Inbox 2', exact: true })).toBeVisible();
  for (const folder of ['Drafts', 'Sent', 'Archive', 'Trash']) {
    await expect(accountFolders.getByRole('button', { name: folder, exact: true })).toBeVisible();
  }

  // Leaving mail on the server is the default.
  expect((await fakeMail.pop3Messages()).map((m) => m.subject).sort()).toEqual(['Cabin keys', 'Invoice ready']);

  // Settings → Mail: choose to delete mail from the server once Outpost has it.
  await page.goto(`/settings/mail/${account.id}`);
  const card = page.getByRole('article', { name: 'Home POP' });
  await expect(card).toContainText('Incoming (POP3)');
  const retention = card.locator('details.mail-pop3-retention');
  await retention.locator('summary').click();
  await expect(retention.getByRole('radio', { name: 'Leave it on the server' })).toBeChecked();
  await expect(retention.getByRole('checkbox', { name: /when I empty Trash/ })).not.toBeChecked();
  // Typing a day count picks that choice, and Enter saves it.
  await retention.getByLabel('Days to keep mail on the server').fill('7');
  await retention.getByLabel('Days to keep mail on the server').press('Enter');
  await expect(retention.getByRole('status')).toHaveText('Saved');
  await expect(retention.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await page.reload();
  const reloaded = page
    .getByRole('article', { name: 'Home POP' })
    .locator('details.mail-pop3-retention');
  await reloaded.locator('summary').click();
  await expect(reloaded.getByRole('radio', { name: 'Delete it from the server after' })).toBeChecked();
  await expect(reloaded.getByLabel('Days to keep mail on the server')).toHaveValue('7');

  // A choice saves the moment it is picked.
  await reloaded.getByRole('radio', { name: 'Delete it from the server once downloaded' }).check();
  await expect(reloaded.getByRole('status')).toHaveText('Saved');
  await page.reload();
  await reloaded.locator('summary').click();
  await expect(reloaded.getByRole('radio', { name: 'Delete it from the server once downloaded' })).toBeChecked();

  // The next sync deletes both from the server; Outpost keeps its copies.
  // A sync that was already running when the User saved still has the old
  // setting, and a sync request while it runs joins it, so sync until a run
  // that started after the save has finished.
  await expect(async () => {
    const { job_id: jobID } = await post<{ job_id: string }>(context, origin, `/mail/accounts/${account.id}/sync`);
    await expect
      .poll(async () => {
        const response = await context.request.get(`${origin}/api/v1/jobs/${jobID}`);
        await expect(response).toBeOK();
        return ((await response.json()) as { status: string }).status;
      })
      .toMatch(/^(succeeded|failed|cancelled)$/);
    expect(await fakeMail.pop3Messages()).toEqual([]);
  }).toPass();
  await page.goto('/mail');
  await expect(listPane.getByRole('button', { name: /Cabin keys/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Invoice ready/ })).toBeVisible();
});

test('shows POP3 Trash/Spam warning at >=75%, escalates at >=100% without blocking moves, empties inline, and stays distinct across Surface styles in Light & Dark modes', async ({
  page,
  context,
  origin,
  dataDir,
  fakeMail,
}) => {
  const MIB = 1024 * 1024;
  await post(context, origin, '/auth/setup', admin);
  for (const subject of ['Trash chunk', 'Spam chunk', 'Over cap move']) {
    await fakeMail.deliverPOP3({
      from: 'Samira Chen <samira@studio.example>',
      to: ['alice@example.test'],
      subject,
      body: `Body for ${subject}`,
    });
  }

  const account = await post<components['schemas']['MailAccountResource']>(context, origin, '/mail/accounts', {
    name: 'Home POP',
    email: fakeMail.username,
    color: '#3b82f6',
    provider: 'pop3',
    imap_host: fakeMail.pop3Host,
    imap_port: fakeMail.pop3Port,
    imap_security: 'local_bridge',
    imap_username: fakeMail.username,
    imap_password: fakeMail.password,
  });

  // Wait for initial POP3 sync so all 3 messages land in Inbox.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Trash chunk/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Spam chunk/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Over cap move/ })).toBeVisible();

  // Create a local Spam folder and assign it the spam role.
  const spamFolder = await post<components['schemas']['MailFolderResource']>(context, origin, '/mail/folders', {
    account_id: account.id,
    name: 'Spam',
  });
  const rolesRes = await context.request.put(`${origin}/api/v1/mail/accounts/${account.id}/folder-roles`, {
    headers: { 'Content-Type': 'application/json', Origin: origin },
    data: { overrides: [{ role: 'spam', folder_id: spamFolder.id }] },
  });
  await expect(rolesRes).toBeOK();

  const foldersRes = await context.request.get(`${origin}/api/v1/mail/folders?account_id=${account.id}`);
  await expect(foldersRes).toBeOK();
  const folders = ((await foldersRes.json()) as { items: components['schemas']['MailFolderResource'][] }).items;
  const inbox = folders.find((f) => f.role === 'inbox')!;
  const msgsRes = await context.request.get(`${origin}/api/v1/mail/messages?folder_id=${inbox.id}`);
  await expect(msgsRes).toBeOK();
  const inboxMsgs = ((await msgsRes.json()) as { items: components['schemas']['MailMessageSummary'][] }).items;
  const bySubject = new Map(inboxMsgs.map((m) => [m.subject, m]));

  // Seed message sizes directly in SQLite so combined Trash + Spam crosses 75% (400 MiB) then 100% (520 MiB).
  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    const updateSize = db.prepare('UPDATE mail_messages SET size_bytes = ? WHERE id = ?');
    updateSize.run(250 * MIB, bySubject.get('Trash chunk')!.id);
    updateSize.run(150 * MIB, bySubject.get('Spam chunk')!.id);
    updateSize.run(120 * MIB, bySubject.get('Over cap move')!.id);
  } finally {
    db.close();
  }

  // Move Trash chunk (250 MiB) to Trash and Spam chunk (150 MiB) to Spam -> 400 MiB (80%, warning).
  await post(context, origin, '/mail/messages/actions', {
    action: 'trash',
    message_ids: [bySubject.get('Trash chunk')!.id],
  });
  await post(context, origin, '/mail/messages/actions', {
    action: 'spam',
    message_ids: [bySubject.get('Spam chunk')!.id],
  });

  await page.reload();
  const banner = page.getByTestId('mail-pop3-trash-usage-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute('data-severity', 'warning');
  await expect(banner).toContainText('400 MiB of 500 MiB (80%)');
  await expect(banner.getByTestId('mail-pop3-empty-trash')).toBeVisible();
  await expect(banner.getByTestId('mail-pop3-empty-spam')).toBeVisible();

  // Moving Over cap move (120 MiB) to Trash pushes combined usage to 520 MiB (104%, exceeded) and is NEVER blocked.
  await post(context, origin, '/mail/messages/actions', {
    action: 'trash',
    message_ids: [bySubject.get('Over cap move')!.id],
  });

  await expect(banner).toHaveAttribute('data-severity', 'exceeded');
  await expect(banner).toContainText('520 MiB, 104%');
  await expect(banner).toContainText('never auto-deletes POP3 mail');

  // Verify the exceeded banner renders distinctly across all three Surface styles in Light and Dark modes.
  const html = page.locator('html');
  const bgByMode = new Map<string, string>();
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await setPreferences(context, origin, { surface, mode });
      await page.reload();
      await expect(html).toHaveAttribute('data-surface', surface);
      await expect(html).toHaveAttribute('data-mode', mode);
      await expect(banner).toBeVisible();
      await expect(banner).toHaveAttribute('data-severity', 'exceeded');

      const metrics = await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('[data-testid="mail-pop3-trash-usage-banner"]')!;
        const cs = getComputedStyle(el);
        return {
          marginLeft: parseFloat(cs.marginLeft),
          radius: parseFloat(cs.borderTopLeftRadius),
          shadow: cs.boxShadow,
          bg: cs.backgroundColor,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(metrics.overflowX).toBeLessThanOrEqual(0);
      if (surface === 'inset') {
        expect(metrics.marginLeft).toBeGreaterThan(0);
        expect(metrics.radius).toBeGreaterThan(0);
        expect(metrics.shadow).not.toBe('none');
      } else if (surface === 'hybrid') {
        expect(metrics.marginLeft).toBeGreaterThan(0);
        expect(metrics.radius).toBeGreaterThan(0);
        expect(metrics.shadow).toBe('none');
      } else {
        expect(metrics.marginLeft).toBe(0);
        expect(metrics.radius).toBe(0);
        expect(metrics.shadow).toBe('none');
      }
      bgByMode.set(`${surface}:${mode}`, metrics.bg);
    }
    expect(bgByMode.get(`${surface}:light`)).not.toBe(bgByMode.get(`${surface}:dark`));
  }

  // Verify single Phone look (<768px): edge-to-edge, actions stacked cleanly below copy, zero overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(html).toHaveAttribute('data-surface', 'phone');
  await expect(banner).toBeVisible();
  const phoneMetrics = await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="mail-pop3-trash-usage-banner"]')!;
    const copy = el.querySelector<HTMLElement>('.mail-pop3-usage-copy')!;
    const actions = el.querySelector<HTMLElement>('.mail-pop3-usage-actions')!;
    const cs = getComputedStyle(el);
    return {
      marginLeft: parseFloat(cs.marginLeft),
      radius: parseFloat(cs.borderTopLeftRadius),
      copyBottom: copy.getBoundingClientRect().bottom,
      actionsTop: actions.getBoundingClientRect().top,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(phoneMetrics.overflowX).toBeLessThanOrEqual(0);
  expect(phoneMetrics.marginLeft).toBe(0);
  expect(phoneMetrics.radius).toBe(0);
  expect(phoneMetrics.actionsTop).toBeGreaterThanOrEqual(phoneMetrics.copyBottom - 1);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Click inline Empty Trash from the banner -> confirm -> Trash empties, usage drops to 150 MiB (<75%), warning clears.
  await banner.getByTestId('mail-pop3-empty-trash').click();
  const dialog = page.getByTestId('mail-folder-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Empty Trash', exact: true }).click();
  await expect(banner).toHaveCount(0);

  // Open Spam folder -> neutral empty-folder bar shows 150 MiB of 500 MiB and inline Empty Spam works cleanly.
  const nav = page.getByRole('navigation', { name: 'Mail Accounts' });
  await nav.getByRole('button', { name: /^Spam/ }).click();
  const emptyBar = page.getByTestId('mail-empty-folder-bar');
  await expect(emptyBar).toBeVisible();
  await expect(emptyBar).toContainText('1 message in Spam');
  await expect(emptyBar).toContainText('150 MiB of 500 MiB');
  await emptyBar.getByRole('button', { name: 'Empty Spam', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Empty Spam', exact: true }).click();
  await expect(emptyBar).toHaveCount(0);
});
