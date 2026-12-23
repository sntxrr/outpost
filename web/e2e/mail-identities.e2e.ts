import type { BrowserContext } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, connectLocalBridgeMailAccount, connectSendingAccount, expect, post, test } from './instance';

test.use({ preSeedAdmin: true });

type Identity = components['schemas']['MailIdentityResource'];
type Signature = components['schemas']['MailSignatureResource'];

async function identities(context: BrowserContext, origin: string): Promise<Identity[]> {
  const response = await context.request.get(origin + '/api/v1/mail/identities');
  await expect(response).toBeOK();
  return (await response.json() as { items: Identity[] }).items;
}

async function createSignature(context: BrowserContext, origin: string, name: string, bodyHTML: string): Promise<Signature> {
  return post<Signature>(context, origin, '/mail/signatures', { name, body_html: bodyHTML });
}

async function setSignatureDefaults(
  context: BrowserContext,
  origin: string,
  identity: Identity,
  newSignatureID: string,
  replySignatureID: string = newSignatureID,
) {
  await expect(await context.request.patch(origin + '/api/v1/mail/identities/' + identity.id, {
    headers: { Origin: origin, 'If-Match': identity.etag },
    data: { new_signature_id: newSignatureID, reply_signature_id: replySignatureID },
  })).toBeOK();
}

test('adds an address in Settings with New/Reply signature defaults and swaps signature when From changes, unless edited', async ({ page, context, origin, fakeMail }) => {
  const account = await connectSendingAccount(context, origin, fakeMail);
  const personalSig = await createSignature(context, origin, 'Personal', '<p>Alice from Personal</p>');
  const helloNewSig = await createSignature(
    context,
    origin,
    'Hello Formal',
    '<p><a href="https://hello.example.test">Cheers, Hello Team</a></p>',
  );
  const helloReplySig = await createSignature(context, origin, 'Hello Short', '<p>Best, Hello</p>');
  const [primary] = await identities(context, origin);
  await setSignatureDefaults(context, origin, primary!, personalSig.id, personalSig.id);

  // Settings → Mail adds a second address with separate New vs Replies/Forwards defaults.
  await page.goto(`/settings/mail/${account.id}`);
  const section = page.getByTestId('mail-identities');
  await section.getByText('Addresses and signatures').click();
  await section.getByRole('button', { name: 'Add an address' }).click();
  await section.getByLabel('Email address').fill('hello@example.test');
  await section.getByLabel('Name (optional)').fill('Hello Team');
  await section.getByLabel('Reply-To (optional)').fill('support@example.test');
  await section.getByLabel('Default for new messages').selectOption(helloNewSig.id);
  await section.getByLabel('Default for replies & forwards').selectOption(helloReplySig.id);
  await section.getByRole('button', { name: 'Add address' }).click();
  await expect(section.getByTestId('mail-identity')).toHaveCount(2);
  await expect(section.getByTestId('mail-identity').nth(1)).toContainText('hello@example.test');
  await expect(section.getByTestId('mail-identity').nth(1)).toContainText('Replies go to support@example.test');
  await expect(section.getByTestId('mail-identity').nth(1)).toContainText('New: Hello Formal · Replies: Hello Short');
  const hello = (await identities(context, origin)).find(({ email }) => email === 'hello@example.test')!;
  expect(hello.new_signature_id).toBe(helloNewSig.id);
  expect(hello.reply_signature_id).toBe(helloReplySig.id);
  expect(hello.new_signature_html).toContain('Cheers, Hello Team');
  expect(hello.new_signature_html).toContain('href="https://hello.example.test"');
  expect(hello.reply_signature_text).toBe('Best, Hello');

  // A new message starts from the account's own address, with its new-message signature.
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  const from = sheet.getByRole('combobox', { name: 'From' });
  const body = sheet.getByTestId('compose-body');
  const signature = body.locator('[data-signature]');
  await expect(from).toHaveValue(primary!.id);
  await expect(signature).toHaveText('Alice from Personal');

  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('bob@example.test');
  await to.press('Enter');
  await sheet.getByLabel('Subject', { exact: true }).fill('Opening hours');
  await body.locator('p').first().click();
  await page.keyboard.type('We open at nine.');

  // Switching From keeps what was typed and swaps the untouched signature to hello's new-message default.
  await from.selectOption(hello.id);
  await expect(signature).toHaveText('Cheers, Hello Team');
  await expect(body).toContainText('We open at nine.');
  await expect(body).not.toContainText('Alice from Personal');
  await expect(sheet.getByRole('list', { name: 'To recipients' })).toContainText('bob@example.test');

  // A signature the User edited is theirs: switching back leaves it alone.
  await signature.locator('p').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await from.selectOption(primary!.id);
  await expect(signature).toHaveText('Cheers, Hello Team!');
  await expect(body).not.toContainText('Alice from Personal');
  await from.selectOption(hello.id);
  await expect(signature).toHaveText('Cheers, Hello Team!');

  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.from).toBe('hello@example.test');
  expect(sent!.data).toMatch(/^From: "?Hello Team"? <hello@example\.test>/mu);
  expect(sent!.data).toMatch(/^Reply-To: <?support@example\.test>?/mu);
  expect(sent!.data).toContain('We open at nine.');
  // Each part carries the signature once, below what was typed.
  const raw = sent!.data.replace(/=\r?\n/gu, '');
  expect(raw).toMatch(/We open at nine\.\r?\n\r?\nCheers, Hello Team!/u);
  expect(raw.match(/Cheers, Hello Team!/gu)).toHaveLength(2);
  expect(sent!.data).not.toContain('data-signature');
  expect(sent!.data).not.toContain('Alice from Personal');
});

test('a reply to an alias on another account starts from that alias, using its reply signature above the quote', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  await fakeMail.addAccount('work@example.test', 'work-password', ['INBOX', 'Sent', 'Drafts']);
  const work = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Work', email: 'work@example.test', username: 'work@example.test', password: 'work-password',
    smtp_host: fakeMail.smtpHost, smtp_port: fakeMail.smtpPort, smtp_security: 'local_bridge',
  });
  const teamNewSig = await createSignature(context, origin, 'Team New', '<p>Welcome from The Team</p>');
  const teamReplySig = await createSignature(context, origin, 'Team Reply', '<p>Thanks,<br>The Team</p>');
  const team = await post<Identity>(context, origin, '/mail/identities', {
    account_id: work.id, email: 'team@example.test', display_name: 'The Team',
    new_signature_id: teamNewSig.id, reply_signature_id: teamReplySig.id,
  });
  // Bob writes to the team alias, and the message reaches Alice's inbox.
  await fakeMail.deliverMessage({
    from: 'Bob <bob@example.test>',
    to: ['team@example.test'],
    subject: 'Group booking',
    body: 'Can we book for twelve people?',
    headers: { 'Message-ID': '<booking-1@example.test>' },
  });

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Group booking/ }).click();
  const reading = page.getByTestId('mail-reading-pane');
  await expect(reading.getByRole('heading', { name: 'Group booking', exact: true })).toBeVisible();
  await page.keyboard.press('r');
  const sheet = reading.getByTestId('compose-sheet');
  const from = sheet.getByRole('combobox', { name: 'From' });
  const body = sheet.getByTestId('compose-body');
  const signature = body.locator('[data-signature]');
  // An inline reply keeps From and Subject behind a toggle.
  await expect(sheet.getByTestId('compose-body')).toBeVisible();
  await expect(from).toBeHidden();
  await expect(sheet.getByRole('textbox', { name: 'Subject' })).toBeHidden();
  await sheet.getByRole('button', { name: 'From / Subject' }).click();
  await expect(sheet.getByRole('textbox', { name: 'Subject' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'From / Subject' })).toHaveCount(0);
  await expect(from).toHaveValue(team.id);
  // Uses reply_signature_id, NOT new_signature_id.
  await expect(signature).toHaveText(/Thanks,\s*The Team/u);
  await expect(body).not.toContainText('Welcome from The Team');
  await expect(sheet.getByTestId('compose-quote')).not.toContainText('The Team');

  // Alice's own address has no reply signature: it goes, and comes back with the alias.
  const [alice] = (await identities(context, origin)).filter(({ email }) => email === fakeMail.username);
  await from.selectOption(alice!.id);
  await expect(signature).toHaveCount(0);
  await from.selectOption(team.id);
  await expect(signature).toHaveText(/Thanks,\s*The Team/u);

  await body.locator('p').first().click();
  await page.keyboard.type('Yes, twelve is fine.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.username).toBe('work@example.test');
  expect(sent!.from).toBe('team@example.test');
  expect(sent!.to).toEqual(['bob@example.test']);
  const text = sent!.data.replace(/=\r?\n/gu, '');
  // In both parts the signature sits between the answer and the quote.
  const answer = text.indexOf('Yes, twelve is fine.');
  const signed = text.indexOf('The Team', answer);
  const quoted = text.indexOf('> Can we book for twelve people?');
  expect(answer).toBeGreaterThan(-1);
  expect(signed).toBeGreaterThan(answer);
  expect(quoted).toBeGreaterThan(signed);
  const html = text.indexOf('<blockquote');
  expect(text.lastIndexOf('The Team', html)).toBeGreaterThan(text.indexOf('Yes, twelve is fine.', text.indexOf('text/html')));
});

test('a plain-text message keeps its signature under a "-- " line and swaps it when From changes', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  const [primary] = await identities(context, origin);
  // Two paragraphs: the editor spaces them with one line break, the server with two.
  const personalSig = await createSignature(context, origin, 'Personal Multi', '<p>Alice</p><p>from Personal</p>');
  const helloSig = await createSignature(context, origin, 'Hello Plain', '<p>Cheers, Hello Team</p>');
  await setSignatureDefaults(context, origin, primary!, personalSig.id, personalSig.id);
  const hello = await post<Identity>(context, origin, '/mail/identities', {
    account_id: primary!.account_id, email: 'hello@example.test', display_name: 'Hello Team',
    new_signature_id: helloSig.id, reply_signature_id: helloSig.id,
  });

  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  const from = sheet.getByRole('combobox', { name: 'From' });
  await expect(sheet.getByTestId('compose-body').locator('[data-signature]')).toContainText('from Personal');
  await sheet.getByRole('switch', { name: 'Plain text' }).click();
  const text = sheet.getByTestId('compose-plain-body');
  await expect(text).toHaveValue(/\n-- \nAlice\n+from Personal$/u);

  const to = sheet.getByLabel('To', { exact: true });
  await to.fill('bob@example.test');
  await to.press('Enter');
  await sheet.getByLabel('Subject', { exact: true }).fill('Plain hours');
  await text.evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(0, 0));
  await text.focus();
  await page.keyboard.type('Open at nine.');

  await from.selectOption(hello.id);
  await expect(sheet.getByRole('switch', { name: 'Plain text' })).toBeChecked();
  await expect(text).toHaveValue(/^Open at nine\.[\s\S]*\n-- \nCheers, Hello Team$/u);
  await expect(text).not.toHaveValue(/Alice|from Personal/u);

  // A line added under the signature makes it the User's: it stays put.
  await text.evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(area.value.length, area.value.length));
  await text.focus();
  await page.keyboard.type('\nRing first.');
  await from.selectOption(primary!.id);
  await expect(text).toHaveValue(/\n-- \nCheers, Hello Team\nRing first\.$/u);
  await expect(text).not.toHaveValue(/from Personal/u);
  await from.selectOption(hello.id);

  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('compose-notice')).toContainText('Message sent');
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  const [sent] = await fakeMail.smtpMessages();
  expect(sent!.from).toBe('hello@example.test');
  expect(sent!.data).not.toContain('text/html');
  // Quoted-printable writes the separator's trailing space as =20.
  const decoded = sent!.data.replace(/=\r?\n/gu, '').replace(/=([0-9A-F]{2})/gu, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  expect(decoded).toMatch(/Open at nine\.\r?\n(\r?\n)+-- \r?\nCheers, Hello Team\r?\nRing first\./u);
  expect(sent!.data).not.toContain('from Personal');
});

test('composer Insert signature menu switches and removes signatures in rich-text and plain-text modes', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  const workSig = await createSignature(context, origin, 'Work Formal', '<p>Regards,<br><strong>Alice Work</strong></p>');
  const casualSig = await createSignature(context, origin, 'Casual', '<p>Cheers, Alice</p>');
  const [primary] = await identities(context, origin);
  await setSignatureDefaults(context, origin, primary!, workSig.id, '');

  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  const body = sheet.getByTestId('compose-body');
  const signature = body.locator('[data-signature]');
  const trigger = sheet.getByTestId('compose-insert-signature');
  const menu = sheet.getByTestId('compose-signature-menu');

  // Rich-text mode: default Work Formal is inserted and marked active in the menu.
  await expect(signature).toContainText('Alice Work');
  await body.locator('p').first().click();
  await page.keyboard.type('Quick note.');

  await trigger.click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: 'Work Formal' })).toHaveAttribute('aria-checked', 'true');
  await expect(menu.getByRole('menuitemradio', { name: 'Casual' })).toHaveAttribute('aria-checked', 'false');
  await expect(menu.getByRole('menuitemradio', { name: 'No signature' })).toHaveAttribute('aria-checked', 'false');

  // Pick Casual: replaces the signature block in place while keeping the message body and keyboard focus.
  await menu.getByRole('menuitemradio', { name: 'Casual' }).click();
  await expect(menu).toBeHidden();
  await expect(signature).toHaveText('Cheers, Alice');
  await expect(body).toContainText('Quick note.');
  await expect(body).not.toContainText('Alice Work');
  await expect(trigger).toBeFocused();

  // Reopen menu: Casual is now active; pick No signature to remove it.
  await trigger.click();
  await expect(menu.getByRole('menuitemradio', { name: 'Casual' })).toHaveAttribute('aria-checked', 'true');
  await menu.getByRole('menuitemradio', { name: 'No signature' }).click();
  await expect(signature).toHaveCount(0);
  await expect(body).toContainText('Quick note.');
  await expect(trigger).toBeFocused();

  // Reopen menu: No signature is checked; pick Work Formal to insert it back.
  await trigger.click();
  await expect(menu.getByRole('menuitemradio', { name: 'No signature' })).toHaveAttribute('aria-checked', 'true');
  await menu.getByRole('menuitemradio', { name: 'Work Formal' }).click();
  await expect(signature).toContainText('Alice Work');

  // Switch to plain-text mode (confirm formatting drop from <strong>): Insert signature works in the footer too.
  await sheet.getByRole('switch', { name: 'Plain text' }).click();
  await sheet.getByRole('button', { name: 'Switch to plain text' }).click();
  const plainBody = sheet.getByTestId('compose-plain-body');
  await expect(plainBody).toHaveValue(/^Quick note\.\n\n-- \nRegards,\nAlice Work$/u);

  const footerTrigger = sheet.getByTestId('compose-insert-signature');
  await footerTrigger.click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: 'Work Formal' })).toHaveAttribute('aria-checked', 'true');
  await menu.getByRole('menuitemradio', { name: 'Casual' }).click();
  await expect(plainBody).toHaveValue(/^Quick note\.\n\n-- \nCheers, Alice$/u);

  // Remove signature in plain-text mode.
  await footerTrigger.click();
  await menu.getByRole('menuitemradio', { name: 'No signature' }).click();
  await expect(plainBody).toHaveValue('Quick note.');
  await footerTrigger.click();
  await expect(menu.getByRole('menuitemradio', { name: 'No signature' })).toHaveAttribute('aria-checked', 'true');
  // Escape closes the signature menu without closing or minimizing the composer.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(sheet).toBeVisible();
});

test('a new message holding only its signature is not kept, but one typed into the signature is', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  const personalSig = await createSignature(context, origin, 'Personal', '<p>Alice from Personal</p>');
  const [primary] = await identities(context, origin);
  await setSignatureDefaults(context, origin, primary!, personalSig.id, personalSig.id);
  const drafts = async () => {
    const response = await context.request.get(origin + '/api/v1/mail/drafts');
    await expect(response).toBeOK();
    return (await response.json() as { items: { body_html: string }[] }).items;
  };

  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  const sheet = page.getByTestId('compose-sheet');
  const signature = sheet.getByTestId('compose-body').locator('[data-signature]');
  await page.keyboard.press('c');
  await expect(signature).toHaveText('Alice from Personal');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.keyboard.press('c');
  await expect(signature).toHaveText('Alice from Personal');
  await signature.getByText('Alice from Personal').click();
  await page.keyboard.press('End');
  await page.keyboard.type(', at home');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  // Only the second message was kept.
  await expect.poll(async () => (await drafts()).map(({ body_html }) => body_html.includes('Alice from Personal, at home'))).toEqual([true]);
});

test('creates, edits, and deletes named Workspace signatures in Settings -> Mail', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  type Signature = components['schemas']['MailSignatureResource'];
  const listSignatures = async (): Promise<Signature[]> => {
    const response = await context.request.get(origin + '/api/v1/mail/signatures');
    await expect(response).toBeOK();
    return (await response.json() as { items: Signature[] }).items;
  };

  await page.goto('/settings/mail');
  const section = page.getByTestId('mail-signatures');
  await expect(section.getByTestId('mail-signatures-empty')).toBeVisible();

  // Create the first signature with formatting and a link.
  await section.getByTestId('mail-signature-new').click();
  const form = section.getByTestId('mail-signature-form');
  await form.getByRole('button', { name: 'Create signature' }).click();
  await expect(form.getByRole('alert')).toContainText('Enter a name');

  await form.getByLabel('Name').fill('Work');
  await form.getByTestId('identity-signature').click();
  await page.keyboard.type('Best, Alice');
  await page.keyboard.press('ControlOrMeta+a');
  await form.getByRole('button', { name: 'Link', exact: true }).click();
  await form.getByLabel('Link address').fill('https://work.example.test');
  await form.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(form.getByTestId('identity-signature').locator('a[href="https://work.example.test"]')).toHaveText('Best, Alice');
  await form.getByRole('button', { name: 'Create signature' }).click();

  await expect(section.getByTestId('mail-signature-item')).toHaveCount(1);
  await expect(section.getByTestId('mail-signature-item').first()).toContainText('Work');
  await expect(section.getByTestId('mail-signature-item').first()).toContainText('Best, Alice');

  // Create a second signature.
  await section.getByTestId('mail-signature-new').click();
  await section.getByTestId('mail-signature-form').getByLabel('Name').fill('Personal');
  await section.getByTestId('mail-signature-form').getByTestId('identity-signature').click();
  await page.keyboard.type('Cheers, Alice');
  await section.getByTestId('mail-signature-form').getByRole('button', { name: 'Create signature' }).click();
  await expect(section.getByTestId('mail-signature-item')).toHaveCount(2);

  // Reload to verify persistence.
  await page.reload();
  await expect(section.getByTestId('mail-signature-item')).toHaveCount(2);
  await expect(section.getByTestId('mail-signature-item').nth(0)).toContainText('Work');
  await expect(section.getByTestId('mail-signature-item').nth(1)).toContainText('Personal');

  // Edit the first signature.
  await section.getByRole('button', { name: 'Edit Work' }).click();
  const editForm = section.getByTestId('mail-signature-form');
  await editForm.getByLabel('Name').fill('Work Formal');
  await editForm.getByTestId('identity-signature').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' (Team)');
  await editForm.getByRole('button', { name: 'Save changes' }).click();
  await expect(section.getByTestId('mail-signature-item').nth(0)).toContainText('Work Formal');
  await expect(section.getByTestId('mail-signature-item').nth(0)).toContainText('Best, Alice <https://work.example.test> (Team)');

  // Delete the second signature via ConfirmDialog.
  await section.getByRole('button', { name: 'Delete Personal permanently' }).click();
  const confirmDialog = page.getByTestId('confirm-dialog');
  await expect(confirmDialog).toContainText('Delete "Personal" permanently?');
  await confirmDialog.getByRole('button', { name: 'Delete signature permanently' }).click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(section.getByTestId('mail-signature-item')).toHaveCount(1);

  const remaining = await listSignatures();
  expect(remaining).toHaveLength(1);
  expect(remaining[0]!.name).toBe('Work Formal');
  expect(remaining[0]!.body_html).toContain('href="https://work.example.test"');
  expect(remaining[0]!.body_text).toBe('Best, Alice <https://work.example.test> (Team)');
});
