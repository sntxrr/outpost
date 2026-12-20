import { admin, connectLocalBridgeMailAccount, expect, post, setPreferences, test } from './instance';

test.use({ preSeedAdmin: true });

test('opens on All Inboxes with two accounts, marks each row with its account, and leaves an account out of All Inboxes', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await setPreferences(context, origin, { mail_mark_read_delay: 'immediate' });

  const work = { username: 'work@example.test', password: 'work-secret-pw' };
  await fakeMail.addAccount(work.username, work.password);
  await fakeMail.createMailbox('Sent', { username: work.username, specialUse: ['\\Sent'] });
  await fakeMail.deliverMessage({
    subject: 'Cabin weekend plan',
    body: 'Personal inbox.',
    flags: ['\\Flagged'],
    date: '2026-11-30T08:00:00Z',
  });
  await fakeMail.deliverMessage({ mailbox: 'Sent', subject: 'Re: Dentist time', body: 'Personal sent.', flags: ['\\Seen'], date: '2026-11-30T08:30:00Z' });
  await fakeMail.deliverMessage({
    username: work.username,
    subject: 'Quarterly numbers',
    body: 'Work inbox.',
    flags: ['\\Flagged'],
    date: '2026-11-30T09:00:00Z',
  });
  await fakeMail.deliverMessage({
    username: work.username,
    mailbox: 'Sent',
    subject: 'Re: Launch checklist',
    body: 'Work sent.',
    flags: ['\\Seen'],
    date: '2026-11-30T09:30:00Z',
  });

  await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal', color: '#3b82f6' });
  const workAccount = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work',
    email: work.username,
    username: work.username,
    password: work.password,
    color: '#f97316',
  });

  // With two accounts, Mail opens on All Inboxes, newest first, each row
  // marked with a 3px account tag at the edge and bold theme-aware unread text (no dot).
  await page.goto('/mail');
  const sidebar = page.getByTestId('mail-sidebar');
  const unified = sidebar.getByRole('navigation', { name: 'Unified views' });
  const listPane = page.getByTestId('mail-list-pane');
  await expect(unified.getByRole('button', { name: /^All Inboxes/ })).toHaveAttribute('aria-current', 'page');
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', level: 2 })).toBeVisible();
  const workRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  const personalRow = listPane.getByRole('button', { name: /Cabin weekend plan/ });

  const workTag = workRow.locator('.mail-account-tag[title="Work"]');
  const personalTag = personalRow.locator('.mail-account-tag[title="Personal"]');
  await expect(workTag).toBeVisible();
  await expect(personalTag).toBeVisible();
  expect(await workTag.evaluate((el) => getComputedStyle(el).inlineSize)).toBe('3px');
  await expect(workRow.locator('.mail-account-dot')).toHaveCount(0);
  await expect(personalRow.locator('.mail-account-dot')).toHaveCount(0);
  await expect(listPane.locator('.mail-message-row').first()).toContainText('Quarterly numbers');

  // Unread rows use bold theme-aware text (--accent-text) with no unread dot and
  // no 0.875rem subject/snippet indent; once read, weight and color return to normal
  // while the account tag stays.
  await expect(listPane.locator('.mail-unread-dot')).toHaveCount(0);
  await expect(workRow).toHaveAttribute('data-unread', 'true');
  const unreadStyles = await workRow.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent-text)';
    el.appendChild(probe);
    const accentText = getComputedStyle(probe).color;
    probe.style.color = 'var(--text-muted)';
    const textMuted = getComputedStyle(probe).color;
    probe.remove();
    const sender = getComputedStyle(el.querySelector('.mail-row-sender')!);
    const subject = getComputedStyle(el.querySelector('.mail-row-subject')!);
    const snippet = getComputedStyle(el.querySelector('.mail-row-snippet')!);
    return {
      accentText,
      textMuted,
      senderWeight: sender.fontWeight,
      senderColor: sender.color,
      subjectWeight: subject.fontWeight,
      subjectColor: subject.color,
      subjectIndent: subject.paddingInlineStart,
      snippetColor: snippet.color,
      snippetIndent: snippet.paddingInlineStart,
    };
  });
  expect(Number(unreadStyles.senderWeight)).toBeGreaterThanOrEqual(650);
  expect(Number(unreadStyles.subjectWeight)).toBeGreaterThanOrEqual(650);
  expect(unreadStyles.senderColor).toBe(unreadStyles.accentText);
  expect(unreadStyles.subjectColor).toBe(unreadStyles.accentText);
  expect(unreadStyles.snippetColor).toBe(unreadStyles.textMuted);
  expect(unreadStyles.subjectIndent).toBe('0px');
  expect(unreadStyles.snippetIndent).toBe('0px');

  await workRow.click();
  await expect(workRow).toHaveAttribute('data-unread', 'false');
  await expect(workRow.locator('.mail-unread-dot')).toHaveCount(0);
  const readStyles = await workRow.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-primary)';
    el.appendChild(probe);
    const textPrimary = getComputedStyle(probe).color;
    probe.remove();
    const sender = getComputedStyle(el.querySelector('.mail-row-sender')!);
    const subject = getComputedStyle(el.querySelector('.mail-row-subject')!);
    return {
      textPrimary,
      senderWeight: sender.fontWeight,
      senderColor: sender.color,
      subjectWeight: subject.fontWeight,
      subjectColor: subject.color,
    };
  });
  expect(Number(readStyles.senderWeight)).toBeLessThan(600);
  expect(Number(readStyles.subjectWeight)).toBeLessThan(600);
  expect(readStyles.senderColor).toBe(readStyles.textPrimary);
  expect(readStyles.subjectColor).toBe(readStyles.textPrimary);
  await expect(workTag).toBeVisible();

  // Starred (mixed view) shows the account tag and filled Star icon for each row.
  await unified.getByRole('button', { name: 'Starred', exact: true }).click();
  await expect(listPane.getByRole('heading', { name: 'Starred', level: 2 })).toBeVisible();
  const quarterlyRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  const cabinRow = listPane.getByRole('button', { name: /Cabin weekend plan/ });
  await expect(quarterlyRow.locator('.mail-account-tag[title="Work"]')).toBeVisible();
  await expect(cabinRow.locator('.mail-account-tag[title="Personal"]')).toBeVisible();
  await expect(quarterlyRow.getByLabel('Starred')).toBeVisible();
  await expect(quarterlyRow.getByLabel('Starred')).not.toHaveCSS('fill', 'none');

  // Sent lists what both accounts sent, without the mixed-view account tag.
  await unified.getByRole('button', { name: 'Sent', exact: true }).click();
  await expect(listPane.getByRole('heading', { name: 'Sent', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Re: Launch checklist/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Re: Dentist time/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toHaveCount(0);
  await expect(listPane.locator('.mail-account-tag')).toHaveCount(0);

  // Single-account folder views never show the account tag or unread dot.
  const accountsNav = sidebar.getByRole('navigation', { name: 'Mail Accounts' });
  const workGroup = accountsNav.locator('.mail-account-group').filter({ hasText: 'Work' });
  await workGroup.locator('> .mail-account-toggle').click();
  await workGroup.getByRole('button', { name: /^Inbox/ }).click();
  const singleWorkRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  await expect(singleWorkRow).toBeVisible();
  await expect(listPane.locator('.mail-account-tag')).toHaveCount(0);
  await expect(singleWorkRow).toHaveAttribute('data-unread', 'false');
  await expect(singleWorkRow.locator('.mail-unread-dot')).toHaveCount(0);

  // Settings → Mail, reached inside the app: take Work out of All Inboxes.
  await unified.getByRole('button', { name: /^All Inboxes/ }).click();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toBeVisible();
  await page.getByTestId('mail-settings-link').click();
  await page.getByRole('list', { name: 'Mail accounts' }).getByRole('link', { name: /^Work/ }).click();
  const workSwitch = page.getByTestId(`mail-account-${workAccount.id}`).getByRole('switch', { name: 'Include in All Inboxes' });
  await expect(workSwitch).toBeChecked();
  const saved = page.waitForResponse((r) => r.url().endsWith(`/mail/accounts/${workAccount.id}`) && r.request().method() === 'PATCH');
  await workSwitch.uncheck();
  expect((await saved).ok()).toBe(true);

  // Back in Mail, All Inboxes leaves Work's mail out (so only Personal remains,
  // with no mixed-view account tag); All Mail still lists both with account tags.
  await page.getByTestId('nav-mail').click();
  await expect(listPane.getByRole('heading', { name: 'All Inboxes', level: 2 })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Cabin weekend plan/ })).toBeVisible();
  await expect(listPane.getByRole('button', { name: /Quarterly numbers/ })).toHaveCount(0);
  await expect(listPane.locator('.mail-account-tag')).toHaveCount(0);
  await unified.getByRole('button', { name: 'All Mail', exact: true }).click();
  const allMailWorkRow = listPane.getByRole('button', { name: /Quarterly numbers/ });
  await expect(allMailWorkRow).toBeVisible();
  await expect(allMailWorkRow.locator('.mail-account-tag[title="Work"]')).toBeVisible();

  // The setting is saved.
  await page.goto(`/settings/mail/${workAccount.id}`);
  await expect(page.getByTestId(`mail-account-${workAccount.id}`).getByRole('switch', { name: 'Include in All Inboxes' })).not.toBeChecked();
});
