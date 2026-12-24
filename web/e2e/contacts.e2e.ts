import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admin, connectLocalBridgeMailAccount, expect, post, searchIn, test } from './instance';
import type { BrowserContext, Locator, Page } from '@playwright/test';

test.use({ preSeedAdmin: true });

// Every new Workspace starts with one Address Book, and Contacts opens on it.
// A scenario that calls it something else renames it, as its User may.
async function startingAddressBook(context: BrowserContext, origin: string, name: string) {
  const listed = await context.request.get(origin + '/api/v1/address-books');
  await expect(listed).toBeOK();
  const [book] = (await listed.json() as { items: { id: string; slug: string }[] }).items;
  if (!book) throw new Error('the Workspace has no starting Address Book');
  await expect(await context.request.patch(origin + '/api/v1/address-books/' + book.id, {
    headers: { Origin: origin }, data: { name },
  })).toBeOK();
  return book;
}

test('creates, reads, edits and deletes a local Contact', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'New address book' }).click();
  await page.getByRole('dialog', { name: 'New address book' }).getByLabel('Name').fill('Friends');
  await page.getByRole('button', { name: 'Create address book' }).click();
  await page.getByRole('button', { name: 'New contact' }).first().click();
  await page.getByLabel('First name').fill('Ada');
  await page.getByLabel('Last name').fill('Lovelace');
  await page.getByLabel('Email label').first().fill('Personal');
  await page.getByLabel('Email', { exact: true }).first().fill('ada&friends@example.test');
  await page.getByRole('button', { name: 'Add address' }).click();
  await page.getByLabel('Street address').fill('1 Main St\nSuite 2');
  await page.getByLabel('City').fill('Springfield');
  await page.getByRole('button', { name: 'Add note' }).click();
  await page.getByLabel('Note', { exact: true }).fill('Literal <strong>text</strong>');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  await page.setViewportSize({ width: 640, height: 900 });
  await expect(page.getByRole('button', { name: 'Back to Contacts' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('First name').fill('Augusta Ada');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Augusta Ada Lovelace' })).toBeVisible();
  await expect(page.getByText('Email · Personal')).toBeVisible();
  // The address opens Outpost's composer, not another mail app.
  await page.getByRole('button', { name: 'ada&friends@example.test', exact: true }).click();
  const compose = page.getByTestId('compose-sheet');
  await expect(compose.getByRole('list', { name: 'To recipients' })).toContainText('ada&friends@example.test');
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toHaveCount(0);
  await expect(page.getByText('1 Main St Suite 2 Springfield')).toBeVisible();
  const more = page.getByRole('button', { name: 'Actions for this contact' });
  await more.click();
  await page.getByRole('menuitem', { name: 'View raw vCard' }).click();
  const vCardDialog = page.getByRole('dialog', { name: 'Raw vCard' });
  const source = vCardDialog.getByRole('region', { name: 'vCard source' });
  await expect(source).toContainText('FN:Augusta Ada Lovelace');
  await expect(source).toContainText('item1.X-ABLABEL:Personal');
  await expect(source).toContainText('NOTE:Literal <strong>text</strong>');
  await expect(source.locator('strong')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(vCardDialog).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE');
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  expect((await deleted).ok()).toBe(true);
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
  await page.getByTestId('toast').filter({ hasText: 'Moved "Augusta Ada Lovelace" to Trash' }).getByRole('button', { name: 'Dismiss notice' }).click();
  await page.reload();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
});

test('crops, replaces, and removes a Contact photo', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/address-books', { name: 'Friends' });
  await page.goto('/contacts');
  const list = page.getByRole('region', { name: 'Contact list' });
  const detail = page.getByRole('region', { name: 'Contact details' });
  const crop = page.getByRole('dialog', { name: 'Crop photo' });
  const portrait = detail.getByRole('img', { name: 'Contact photo' });

  const imageFile = async (left: string, right: string, type = 'image/png') => {
    const encoded = await page.evaluate(([first, second, mime]) => {
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 120;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = first;
      ctx.fillRect(0, 0, 120, 120);
      ctx.fillStyle = second;
      ctx.fillRect(120, 0, 120, 120);
      return canvas.toDataURL(mime).split(',')[1]!;
    }, [left, right, type] as const);
    return { name: type === 'image/jpeg' ? 'portrait.jpg' : 'portrait.png', mimeType: type, buffer: Buffer.from(encoded, 'base64') };
  };
  const checkPixel = async (image: typeof portrait, rgb: number[]) => {
    await expect(image).toBeVisible();
    await expect.poll(async () => {
      const pixel = await image.evaluate((node: HTMLImageElement) => {
        if (!node.complete || !node.naturalWidth) return null;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d')!;
        context.drawImage(node, node.naturalWidth / 4, node.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
      });
      return pixel?.every((channel, index) => Math.abs(channel - rgb[index]!) <= 5);
    }).toBe(true);
  };

  await page.getByRole('button', { name: 'New Contact' }).first().click();
  await detail.getByLabel('First name').fill('Ada');
  await detail.getByLabel('Last name').fill('Lovelace');
  await detail.getByLabel('Add photo').setInputFiles(await imageFile('#ff0000', '#0000ff'));
  await expect(crop).toBeVisible();
  await crop.getByLabel('Horizontal position').press('End');
  await crop.getByLabel('Zoom').press('ArrowRight');
  await crop.getByRole('button', { name: 'Use crop' }).click();
  await detail.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(detail.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  const row = list.getByRole('button', { name: 'Ada Lovelace' });
  await checkPixel(portrait, [0, 0, 255]);
  await checkPixel(row.locator('img'), [0, 0, 255]);
  const photoURL = await portrait.getAttribute('src');
  if (!photoURL) throw new Error('Contact photo has no URL');
  expect((await context.request.get(origin + photoURL)).headers()['content-type']).toBe('image/jpeg');

  await page.reload();
  await row.click();
  await checkPixel(portrait, [0, 0, 255]);
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  await detail.getByLabel('Replace photo').setInputFiles({
    name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('invalid image data'),
  });
  await expect(detail.getByRole('alert')).toContainText('Choose a valid JPEG or PNG');
  await checkPixel(portrait, [0, 0, 255]);
  const oversized = await imageFile('#ff0000', '#0000ff');
  oversized.buffer.writeUInt32BE(10_000, 16);
  oversized.buffer.writeUInt32BE(10_000, 20);
  await detail.getByLabel('Replace photo').setInputFiles(oversized);
  await expect(detail.getByRole('alert')).toContainText('40 megapixels');
  await checkPixel(portrait, [0, 0, 255]);
  await detail.getByLabel('Company').fill('Analytical Engine');
  await detail.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(detail.getByText('Analytical Engine')).toBeVisible();
  await checkPixel(portrait, [0, 0, 255]);

  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  const newPhoto = await imageFile('#00ff00', '#ffff00', 'image/jpeg');
  await detail.getByLabel('Replace photo').setInputFiles(newPhoto);
  await expect(crop).toBeVisible();
  await crop.getByLabel('Horizontal position').press('Home');
  await page.keyboard.press('Escape');
  // Picking again at once opens a fresh crop dialog.
  await detail.getByLabel('Replace photo').setInputFiles(newPhoto);
  await expect(crop).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(crop).toBeHidden();
  await checkPixel(portrait, [0, 0, 255]);

  await detail.getByLabel('Replace photo').setInputFiles(newPhoto);
  await crop.getByLabel('Horizontal position').press('Home');
  await crop.getByRole('button', { name: 'Use crop' }).click();
  await detail.getByRole('button', { name: 'Save', exact: true }).click();
  await checkPixel(portrait, [0, 255, 0]);
  await checkPixel(row.locator('img'), [0, 255, 0]);

  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  await detail.getByRole('button', { name: 'Remove photo' }).click();
  await detail.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Discard your changes?' }).getByRole('button', { name: 'Discard changes' }).click();
  await checkPixel(portrait, [0, 255, 0]);
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  await detail.getByRole('button', { name: 'Remove photo' }).click();
  await detail.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(portrait).toHaveCount(0);
  await expect(row.locator('img')).toHaveCount(0);
});

test('reloads a stale Contact before saving or deleting it', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  const contact = await post<{ id: string }>(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Ada', last_name: 'Lovelace',
  });
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  const path = '/api/v1/contacts/' + contact.id;
  const updateElsewhere = async (firstName: string) => {
    const current = await page.request.get(path);
    await expect(current).toBeOK();
    const etag = current.headers().etag;
    if (!etag) throw new Error('Contact GET did not return an ETag');
    const update = await page.request.patch(path, {
      headers: { Origin: origin, 'If-Match': etag },
      data: { first_name: firstName },
    });
    await expect(update).toBeOK();
  };
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('First name').fill('Draft');
  await updateElsewhere('Augusta');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('changed');
  await expect(page.getByLabel('First name')).toHaveValue('Draft');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Reload Contact' }).click();
  await expect(page.getByLabel('First name')).toHaveValue('Augusta');
  await page.getByLabel('Last name').fill('Byron');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Augusta Byron' })).toBeVisible();

  // A stale delete is refused immediately, and the Contact stays visible with the updated name.
  // Hold the card refetch during the concurrent update so the UI still carries the stale ETag when Delete is clicked.
  let holdCardFetch = true;
  await page.route('**' + path, async (route) => {
    if (holdCardFetch && route.request().method() === 'GET') {
      await route.abort();
      return;
    }
    await route.continue();
  });
  await updateElsewhere('Ada Augusta');
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  holdCardFetch = false;
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Augusta Byron was not deleted' })).toContainText('changed');
  await page.unroute('**' + path);
  await page.getByRole('button', { name: 'Ada Augusta Byron' }).click();
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await page.getByTestId('toast').filter({ hasText: 'Moved "Ada Augusta Byron" to Trash' }).getByRole('button', { name: 'Dismiss notice' }).click();
  await expect.poll(async () => (await page.request.get(path)).status()).toBe(404);
});

test('creates nickname-only and company-only Contacts with labeled dates', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await post(context, origin, '/address-books', { name: 'Friends' });
  await page.goto('/contacts');
  const newContact = page.getByRole('button', { name: 'New Contact' }).first();
  const saveContact = page.getByRole('button', { name: 'Save', exact: true });
  const moreFields = page.getByRole('button', { name: 'More fields' });
  await newContact.click();
  await moreFields.click();
  await page.getByRole('menuitem', { name: 'Nickname' }).click();
  await page.getByLabel('Nickname', { exact: true }).fill('Augusta');
  await saveContact.click();
  await expect(page.getByRole('heading', { name: 'Augusta' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Augusta' })).toBeVisible();

  await newContact.click();
  await page.getByLabel('Company').fill('Analytical Engine');
  await moreFields.click();
  await page.getByRole('menuitem', { name: 'Other important date' }).click();
  await page.getByLabel('Other important date label').fill('Founding date');
  await page.getByLabel('Other important date', { exact: true }).fill('2000-01-01');
  await saveContact.click();
  await expect(page.getByRole('heading', { name: 'Analytical Engine' })).toBeVisible();
  await expect(page.getByText('Other important date · Founding date')).toBeVisible();
  await expect(page.getByText('January 1, 2000')).toBeVisible();
});

test('manages Contact Groups from the sidebar and Contact card', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Personal');
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  for (const first_name of ['Ada', 'Lin', 'Grace']) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name });
  }
  await post(context, origin, '/address-books/' + work.id + '/contacts', { first_name: 'Pat' });
  await page.goto('/contacts');
  await expect(page.getByRole('button', { name: 'Personal', exact: true })).toHaveAttribute('aria-current', 'true');

  await page.getByRole('button', { name: 'New Group' }).click();
  await page.getByLabel('Group name').fill('Neighbors');
  await page.getByRole('button', { name: 'Create Group' }).click();
  await page.getByRole('button', { name: 'Neighbors', exact: true }).click();
  await expect(page.getByText('No Contacts in this Group')).toBeVisible();

  await page.getByRole('button', { name: 'More actions for Neighbors' }).click();
  await page.getByRole('menuitem', { name: 'Add members' }).click();
  await expect(page.getByText('Select Contacts to add to the Group.')).toBeVisible();
  await expect(page.getByLabel('Group for selected Contacts').locator('option:checked')).toHaveText('Neighbors');
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Ada', exact: true }).click();
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Lin', exact: true }).click();
  await page.getByRole('button', { name: 'Add selected Contacts' }).click();
  await page.getByRole('button', { name: 'Neighbors', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Ada', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lin', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Grace', exact: true })).toHaveCount(0);

  await expect(page.getByRole('button', { name: 'Neighbors', exact: true })).toHaveAccessibleDescription('2 members');
  await page.getByRole('button', { name: 'More actions for Neighbors' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByLabel('Group name').fill('Friends');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('button', { name: 'Friends', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Ada', exact: true }).click();
  const detail = page.getByRole('region', { name: 'Contact details' });
  await expect(detail.getByText('Friends', { exact: true })).toBeVisible();
  await detail.getByRole('button', { name: 'Remove from Friends' }).click();
  await expect(detail.getByRole('button', { name: 'Remove from Friends' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ada', exact: true })).toHaveCount(0);

  await detail.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Add to group' }).click();
  const groupDialog = page.getByRole('dialog', { name: 'Add to group' });
  await groupDialog.getByLabel('Group for this Contact').selectOption({ label: 'Friends' });
  await groupDialog.getByRole('button', { name: 'Add to Group' }).click();
  await expect(groupDialog).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Remove from Friends' })).toBeVisible();

  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pat', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Friends', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Personal', exact: true }).click();
  await page.getByRole('button', { name: 'Friends', exact: true }).click();
  await page.getByRole('button', { name: 'More actions for Friends' }).click();
  await page.getByRole('menuitem', { name: 'Delete permanently…' }).click();
  await page.getByRole('button', { name: 'Delete group permanently' }).click();
  await expect(page.getByRole('button', { name: 'Friends', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ada', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lin', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Grace', exact: true })).toBeVisible();
});

test('moves and deletes selected Contacts with conditional writes', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const source = await startingAddressBook(context, origin, 'Personal');
  await post(context, origin, '/address-books', { name: 'Work' });
  const cards = '/address-books/' + source.id + '/contacts';
  const ada = await post<{ id: string; etag: string }>(context, origin, cards, { first_name: 'Ada' });
  await post(context, origin, cards, { first_name: 'Lin' });

  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  const rowOf = (name: string) => list.locator('li[data-contact-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });
  await page.getByRole('button', { name: 'Personal', exact: true }).click();
  await list.getByRole('button', { name: 'Ada', exact: true }).click();
  await list.getByRole('button', { name: 'Lin', exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('contacts-bulk-bar')).toContainText('2 selected');
  await page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to address book' }).click();
  const move = page.getByRole('dialog', { name: 'Move 2 Contacts' });
  const destination = move.getByLabel('Destination Address Book');
  await expect(destination.locator('option')).toHaveText(['Choose an Address Book', 'Work']);
  await expect(move.getByRole('button', { name: 'Move Contacts', exact: true })).toBeDisabled();
  await destination.selectOption({ label: 'Work' });
  await move.getByRole('button', { name: 'Move Contacts', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Moved 2 Contacts to Work.' })).toBeVisible();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();

  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await list.getByRole('button', { name: 'Ada', exact: true }).click();
  await list.getByRole('button', { name: 'Lin', exact: true }).click({ modifiers: ['ControlOrMeta'] });
  const deleteSelection = page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to Trash', exact: true });
  await deleteSelection.click();
  const confirm = page.getByRole('dialog', { name: 'Move 2 Contacts from Work to Trash?' });
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(deleteSelection).toBeFocused();

  const contactURL = origin + '/api/v1/contacts/' + ada.id;
  const latest = await context.request.get(contactURL);
  await expect(latest).toBeOK();
  expect(latest.headers().etag).not.toBe(ada.etag);
  await expect(await context.request.patch(contactURL, {
    headers: { Origin: origin, 'If-Match': latest.headers().etag! }, data: { first_name: 'Ada Updated' },
  })).toBeOK();
  await deleteSelection.click();
  await confirm.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'No contacts were deleted' })).toContainText('changed');
  // Both come back unselected, with the list reloaded to pick them again.
  await expect(rowOf('Ada Updated')).not.toHaveAttribute('data-selected', 'true');
  await expect(rowOf('Lin')).not.toHaveAttribute('data-selected', 'true');

  // Opening Ada Updated, adding Lin via Ctrl/Cmd+click, and saving an edit in Outpost keeps both selected with the fresh ETag.
  await list.getByRole('button', { name: 'Ada Updated', exact: true }).click();
  await list.getByRole('button', { name: 'Lin', exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('First name').fill('Ada Lovelace');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(rowOf('Ada Lovelace')).toHaveAttribute('data-selected', 'true');
  await expect(rowOf('Lin')).toHaveAttribute('data-selected', 'true');
  await deleteSelection.click();
  await confirm.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
  await page.getByTestId('toast').filter({ hasText: 'Moved 2 contacts to Trash' }).getByRole('button', { name: 'Dismiss notice' }).click();
  await expect.poll(async () => (await context.request.get(contactURL)).status()).toBe(404);
});

test('previews and imports vCards into a new Address Book and exports Contacts', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'More contact actions' }).click();
  await page.getByRole('menuitem', { name: 'Import vCard' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import vCard' });
  // The Workspace's starting Address Book is offered first; this import makes its own.
  await expect(dialog.getByLabel('Import into Address Book')).toHaveValue(/^abk_/);
  await dialog.getByLabel('Import into Address Book').selectOption({ label: 'Create a new Address Book' });
  await dialog.getByLabel('New Address Book name').fill('Imported Friends');
  const card = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nUID:ada\r\nitem1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Personal\r\nEND:VCARD\r\n';
  const group = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Friends\r\nUID:friends\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:ada\r\nEND:VCARD\r\n';
  await dialog.getByLabel('vCard file').setInputFiles({
    name: 'contacts.vcf',
    mimeType: 'text/vcard',
    buffer: Buffer.from(group + card + 'BEGIN:VCARD\nVERSION:5.0\nEND:VCARD\n'),
  });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(dialog.getByText('1 Contact · 1 Group · 1 malformed · 0 UID collisions')).toBeVisible();
  await expect(dialog.getByText('Expected a single VERSION of 3.0 or 4.0.')).toBeVisible();
  await expect(dialog.getByLabel('Duplicate policy')).toHaveValue('skip');
  await dialog.getByRole('button', { name: 'Import cards' }).click();
  await expect(dialog.getByText('2 imported, 1 skipped · 2 new · 0 updated · 1 unreadable')).toBeVisible();
  await expect(page.getByTestId('toast').filter({ hasText: '2 imported, 1 skipped' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Imported Friends', exact: true })).toHaveAttribute('aria-current', 'true');
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  await expect(page.getByText('Email · Personal')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove from Friends' })).toBeVisible();

  async function download(action: () => Promise<void>, filename: string) {
    const [file] = await Promise.all([page.waitForEvent('download'), action()]);
    expect(file.suggestedFilename()).toBe(filename);
    const stream = await file.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe(card);
  }
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await download(() => page.getByRole('menuitem', { name: 'Export vCard' }).click(), 'contact.vcf');
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Ada Lovelace' }).click({ button: 'right' });
  await download(() => page.getByRole('menuitem', { name: 'Export vCard' }).click(), 'contacts.vcf');

  await page.getByRole('button', { name: 'More contact actions' }).click();
  await page.getByRole('menuitem', { name: 'Import vCard' }).click();
  await expect(dialog.getByLabel('Import into Address Book').locator('option:checked')).toHaveText('Imported Friends');
  await dialog.getByLabel('vCard file').setInputFiles({
    name: 'contacts.vcf', mimeType: 'text/vcard', buffer: Buffer.from(group + card),
  });
  await dialog.getByRole('button', { name: 'Preview import' }).click();
  await expect(dialog.getByText('1 Contact · 1 Group · 0 malformed · 2 UID collisions')).toBeVisible();
  await dialog.getByLabel('Duplicate policy').selectOption('duplicate');
  await dialog.getByRole('button', { name: 'Import cards' }).click();
  await expect(dialog.getByText('2 imported, 0 skipped · 2 new · 0 updated · 0 unreadable')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Ada Lovelace', exact: true })).toHaveCount(2);
});

test('searches Contacts in place and opens a card from the Command Palette', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const home = await startingAddressBook(context, origin, 'Personal');
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  const ada = await post<{ id: string }>(context, origin, '/address-books/' + home.id + '/contacts', {
    first_name: 'Áda', last_name: 'Quartz', organization: 'Analytical Engines',
    details: [
      { line: -1, kind: 'NOTE', label: '', value: 'Literal <strong>ridge</strong> notes' },
      { line: -1, kind: 'TEL', label: '', value: '+1 (415) 555-6327' },
    ],
  });
  await post(context, origin, '/address-books/' + home.id + '/contacts', { first_name: 'Lin Quartz' });
  await post(context, origin, '/address-books/' + work.id + '/contacts', { first_name: 'Grace Quartz' });
  const group = await post<{ id: string; etag: string }>(context, origin, '/address-books/' + home.id + '/groups', { name: 'Neighbors' });
  await expect(await context.request.patch(origin + '/api/v1/contact-groups/' + group.id, {
    headers: { Origin: origin, 'If-Match': group.etag },
    data: { add_contact_ids: [ada.id] },
  })).toBeOK();

  await page.goto('/contacts');
  const search = page.getByTestId('header-search-input');
  await expect(search).toBeVisible();
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await expect(page.getByTestId('header-search-scope')).toContainText('in:contacts');
  await search.fill('quar');
  await search.press('Enter');
  const contactsSearch = page.getByRole('search', { name: 'Search Contacts' });
  // "See all in Contacts" carries the dropdown's all-books scope into full results.
  await expect(contactsSearch.getByLabel('Address Book').locator('option:checked')).toHaveText('All Address Books');
  await expect(contactsSearch.getByRole('status')).toHaveText('3 matching contacts');
  // A hit keeps the list's second line, the company, and names its Address Book only across all of them.
  const quartz = contactsSearch.getByRole('button', { name: /Áda Quartz/ });
  await expect(quartz.locator('.contact-list-detail')).toHaveText(['Analytical Engines', 'Personal']);
  await expect(contactsSearch.getByLabel('Contact Group')).toHaveCount(0);
  await contactsSearch.getByLabel('Address Book').selectOption({ label: 'Personal' });
  // The group filter reads "All groups" and is as wide as its choice.
  await expect(contactsSearch.getByLabel('Contact Group').locator('option:checked')).toHaveText('All groups');
  for (const filter of await contactsSearch.locator('select').all()) {
    expect(await filter.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await expect(contactsSearch.getByRole('status')).toHaveText('2 matching contacts');
  await expect(quartz.locator('.contact-list-detail')).toHaveText(['Analytical Engines']);
  await contactsSearch.getByLabel('Contact Group').selectOption({ label: 'Neighbors' });
  await expect(contactsSearch.getByRole('status')).toHaveText('1 matching contact');
  await search.fill('ridge');
  const hit = contactsSearch.getByRole('button', { name: /Áda Quartz/ });
  // The matched field follows the company.
  await expect(hit.locator('.contact-list-detail')).toHaveText('Analytical Engines · Literal <strong>ridge</strong> notes');
  await expect(hit.locator('mark')).toHaveText('ridge');
  await expect(hit.locator('strong')).toHaveCount(0);
  await hit.click();
  await expect(page.getByRole('heading', { name: 'Áda Quartz' })).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');

  await page.goto('/contacts?q=4155556327');
  await expect(search).toHaveValue('4155556327');
  await expect(contactsSearch.getByRole('button', { name: /Áda Quartz/ })).toBeVisible();

  await page.goto('/settings');
  await expect(page.getByTestId('workspace-shell')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const dropdown = page.getByTestId('header-search-dropdown');
  const command = page.getByTestId('header-search-input');
  const contacts = dropdown.getByRole('group', { name: 'Contacts', exact: true });
  await command.fill('quartz');
  await expect(contacts.getByRole('option', { name: /Áda Quartz/ })).toBeVisible();
  await command.fill('contacts:ridge');
  await expect(contacts.getByRole('option', { name: /Áda Quartz/ })).toBeVisible();
  await expect(dropdown.getByRole('group', { name: /^(Notes|Drive)$/ })).toHaveCount(0);
  await contacts.getByRole('option', { name: 'See all in Contacts' }).click();
  await expect(search).toHaveValue('ridge');
  // "See all" searches every Address Book, as the palette did.
  await expect(contactsSearch.getByLabel('Address Book').locator('option:checked')).toHaveText('All Address Books');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'ridge' && !url.searchParams.has('books'));
  await expect(contactsSearch.getByRole('status')).toHaveText('1 matching contact');
  await hit.click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('First name').fill('Draft name');
  await search.fill('quartz');
  await expect(page).toHaveURL((url) => url.searchParams.get('q') === 'quartz');
  await search.press('Escape');
  await expect(page).toHaveURL((url) => !url.searchParams.has('q') && url.searchParams.get('contact') === ada.id);
  await expect(page.getByLabel('First name')).toHaveValue('Draft name');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Discard your changes?' }).getByRole('button', { name: 'Discard changes' }).click();

  await page.keyboard.press('ControlOrMeta+k');
  await command.fill('contacts:ridge');
  await contacts.getByRole('option', { name: /Áda Quartz/ }).click();
  await expect(page).toHaveURL(new RegExp('/contacts\\?contact=' + ada.id));
  await expect(page.getByRole('heading', { name: 'Áda Quartz' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Áda Quartz' })).toBeVisible();
});

test('merges selected Contacts only after choosing a survivor and confirming', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Personal');
  const path = '/address-books/' + book.id + '/contacts';
  const copy = await post<{ id: string }>(context, origin, path, {
    first_name: 'Ada', last_name: 'Copy',
    details: [{ kind: 'EMAIL', line: -1, label: 'Work', value: 'ada@work.test' }],
  });
  const survivor = await post<{ id: string }>(context, origin, path, {
    first_name: 'Ada', last_name: 'Lovelace',
    details: [{ kind: 'EMAIL', line: -1, label: 'Home', value: 'ada@home.test' }],
  });

  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  const rowOf = (name: string) => list.locator('li[data-contact-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });
  const more = page.getByRole('button', { name: 'More for selected contacts' });
  const merge = page.getByRole('menuitem', { name: 'Merge' });
  // One selected contact shows no bulk bar and no Merge action in its right-click menu.
  await list.getByRole('button', { name: 'Ada Copy', exact: true }).click();
  await expect(page.getByTestId('contacts-bulk-bar')).toHaveCount(0);
  await list.getByRole('button', { name: 'Ada Copy', exact: true }).click({ button: 'right' });
  const singleMenu = page.getByRole('menu', { name: 'Actions for Ada Copy' });
  await expect(singleMenu).toBeVisible();
  await expect(singleMenu.getByRole('menuitem', { name: /^Merge/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(singleMenu).toHaveCount(0);
  await list.getByRole('button', { name: 'Ada Lovelace', exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await more.click();
  await merge.click();
  const dialog = page.getByRole('dialog', { name: 'Merge Contacts' });
  const confirm = dialog.getByRole('button', { name: 'Confirm merge' });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await expect(dialog.getByText('ada@home.test')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
  await expect(page.getByRole('button', { name: 'Ada Copy', exact: true })).toBeVisible();

  async function addDetail(id: string, kind: 'NOTE' | 'TEL', value: string) {
    const path = '/api/v1/contacts/' + id;
    const original = await page.request.get(path);
    await expect(original).toBeOK();
    const etag = original.headers().etag;
    if (!etag) throw new Error('Contact GET did not return an ETag');
    await expect(await page.request.patch(path, {
      headers: { Origin: origin, 'If-Match': etag },
      data: { details: [{ kind, line: -1, label: '', value }] },
    })).toBeOK();
  }
  await addDetail(survivor.id, 'NOTE', 'Updated elsewhere');
  await more.click();
  await merge.click();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await expect(dialog.getByText('This Contact changed.', { exact: false })).toBeVisible();
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(rowOf('Ada Lovelace')).not.toHaveAttribute('data-selected', 'true');
  await list.getByRole('button', { name: 'Ada Copy', exact: true }).click();
  await list.getByRole('button', { name: 'Ada Lovelace', exact: true }).click({ modifiers: ['ControlOrMeta'] });

  await addDetail(copy.id, 'TEL', '+15550100');
  await more.click();
  await merge.click();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await confirm.click();
  await expect(page.getByRole('alert')).toContainText('A selected Contact changed');
  await expect(page.getByRole('button', { name: 'Ada Copy', exact: true })).toBeVisible();
  await list.getByRole('button', { name: 'Ada Copy', exact: true }).click();
  await list.getByRole('button', { name: 'Ada Lovelace', exact: true }).click({ modifiers: ['ControlOrMeta'] });

  await more.click();
  await merge.click();
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
  await confirm.click();
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'ada@home.test', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'ada@work.test', exact: true })).toBeVisible();
  await expect(page.getByText('+15550100')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ada Copy', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('First name').fill('Augusta');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Augusta Lovelace' })).toBeVisible();
  await expect(await page.request.get('/api/v1/contacts/' + survivor.id)).toBeOK();
  expect((await page.request.get('/api/v1/contacts/' + copy.id)).status()).toBe(404);

  // Search finds the survivor by the merged phone and forgets the retired copy.
  const search = await searchIn(page, 'contacts', '15550100');
  const status = page.getByRole('search', { name: 'Search Contacts' }).getByRole('status');
  await expect(status).toHaveText('1 matching contact');
  await expect(page.getByRole('search', { name: 'Search Contacts' }).getByRole('button', { name: /Augusta Lovelace/ })).toBeVisible();
  await search.fill('copy');
  await expect(page.getByRole('search', { name: 'Search Contacts' }).getByText('No contacts match')).toBeVisible();
});

test('keeps Address Book actions in the sidebar menu', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  await post(context, origin, '/address-books', { name: 'Old club' });
  await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Aaron', last_name: 'Long' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const friends = page.getByRole('button', { name: 'Friends', exact: true });
  await expect(friends).toHaveAttribute('aria-current', 'true');
  await expect(friends).toHaveAccessibleDescription('1 contact');
  await expect(page.getByRole('button', { name: 'Old club', exact: true })).toHaveAccessibleDescription('0 contacts');
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveCount(0);

  await page.getByRole('button', { name: 'More actions for Friends' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('dialog', { name: 'Rename address book' }).getByLabel('Name').fill('Close friends');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByRole('button', { name: 'Close friends', exact: true })).toBeVisible();

  // The menu exports the book as a vCard file.
  await page.getByRole('button', { name: 'More actions for Close friends' }).click();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: 'Export as vCard' }).click()]);
  expect(file.suggestedFilename()).toMatch(/\.vcf$/);

  await page.getByRole('button', { name: 'More actions for Old club' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Move Old club to Trash?' });
  await expect(confirm).toContainText('move to Trash for 30 days');
  await confirm.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(page.getByRole('button', { name: 'Old club', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Close friends', exact: true })).toHaveAttribute('aria-current', 'true');
});

test('lists Contacts with a second line, letter headers and shared selection without row checkboxes', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  const add = (body: object) => post(context, origin, '/address-books/' + book.id + '/contacts', body);
  await add({ first_name: 'Sam', last_name: 'Lee', organization: 'Acme' });
  await add({ first_name: 'Sam', last_name: 'Lee', details: [{ line: -1, kind: 'EMAIL', label: '', value: 'sam@example.test' }] });
  await add({ first_name: 'Yuri', last_name: 'Gold' });
  await add({ first_name: '[UI test] Zed' });
  await add({ first_name: 'ada', last_name: 'Byron' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');

  // Two people with the same name show different second lines, with no row checkboxes or Select toggle.
  const sams = list.getByRole('button', { name: 'Sam Lee', exact: true });
  await expect(sams).toHaveCount(2);
  await expect(sams.nth(0)).toHaveAccessibleDescription('Acme');
  await expect(sams.nth(1)).toHaveAccessibleDescription('sam@example.test');
  await expect(list.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Select', exact: true })).toHaveCount(0);

  // "[UI test] Zed" sorts under Z, after Yuri, and letter headers follow the sort.
  const order = async () => list.locator('li').evaluateAll((items) => items
    .sort((a, b) => parseFloat((a as HTMLElement).style.top) - parseFloat((b as HTMLElement).style.top))
    .map((item) => item.classList.contains('contacts-letter') ? '#' + item.textContent : item.querySelector('.contact-list-name')!.textContent));
  await expect.poll(order).toEqual(['#A', 'ada Byron', '#S', 'Sam Lee', 'Sam Lee', '#Y', 'Yuri Gold', '#Z', '[UI test] Zed']);
  await page.getByRole('combobox', { name: 'Sort contacts' }).selectOption('last');
  await expect.poll(order).toEqual(['#B', 'ada Byron', '#G', 'Yuri Gold', '#L', 'Sam Lee', 'Sam Lee', '#Z', '[UI test] Zed']);
  // The 27-slot A–Z + # scrubber rail is visible on desktop too, with empty letters dimmed.
  const desktopIndex = page.getByRole('navigation', { name: 'Jump to letter' });
  await expect(desktopIndex).toBeVisible();
  await expect(desktopIndex.getByRole('button')).toHaveCount(27);
  await expect(desktopIndex.locator('button:not([aria-disabled="true"])')).toHaveText(['B', 'G', 'L', 'Z']);

  // Single click selects and opens the contact with no bulk bar; avatars stay visible.
  const listBarBox = (await page.locator('.contacts-list-bar').boundingBox())!;
  const rowTopBefore = (await list.getByRole('button', { name: 'ada Byron' }).boundingBox())!.y;
  await list.getByRole('button', { name: 'Yuri Gold' }).click();
  await expect(page.getByRole('heading', { name: 'Yuri Gold' })).toBeVisible();
  await expect(list.getByRole('button', { name: 'Yuri Gold' })).toHaveAttribute('aria-current', 'true');
  await expect(list.locator('li', { has: page.getByRole('button', { name: 'Yuri Gold' }) }).locator('.contact-avatar')).toBeVisible();
  await expect(page.getByTestId('contacts-bulk-bar')).toHaveCount(0);

  // Ctrl/Cmd+click adds a second contact without changing the open card and replaces the 44px Pillar bar in place.
  await list.getByRole('button', { name: 'ada Byron' }).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByRole('heading', { name: 'Yuri Gold' })).toBeVisible();
  const bulkBar = page.getByTestId('contacts-bulk-bar');
  await expect(bulkBar).toContainText('2 selected');
  const bulkBox = (await bulkBar.boundingBox())!;
  expect(Math.round(bulkBox.height)).toBe(Math.round(listBarBox.height));
  expect(Math.abs(bulkBox.y - listBarBox.y)).toBeLessThanOrEqual(1);
  expect(Math.abs((await list.getByRole('button', { name: 'ada Byron' }).boundingBox())!.y - rowTopBefore)).toBeLessThanOrEqual(1);
  await bulkBar.getByRole('button', { name: 'More for selected contacts' }).click();
  await page.getByRole('menuitem', { name: 'Select all' }).click();
  await expect(bulkBar).toContainText('5 selected');
  await bulkBar.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await expect(bulkBar).toHaveCount(0);

  // On a phone the letter index jumps to a section.
  for (let i = 0; i < 15; i++) {
    await add({ first_name: 'Bea', last_name: String(i).padStart(2, '0') });
    await add({ first_name: 'Zoe', last_name: String(i).padStart(2, '0') });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/contacts');
  const index = page.getByRole('navigation', { name: 'Jump to letter' });
  await expect(index.getByRole('button')).toHaveCount(27);
  await expect(index.locator('button:not([aria-disabled="true"])')).toHaveText(['A', 'B', 'S', 'Y', 'Z']);
  await index.getByRole('button', { name: 'S', exact: true }).click();
  await expect(page.locator('.contacts-letter-pinned')).toHaveText('S');
  await expect(list.getByRole('button', { name: 'Sam Lee' }).first()).toBeInViewport();
  await expect(list.getByRole('button', { name: 'Sam Lee' }).first()).toBeFocused();
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth)).toBe(true);
});

test('shows a Contact card with quick actions, links and copy buttons', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  // An empty book offers both ways in.
  await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Import vCard…' }).first()).toBeVisible();

  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Grace', last_name: 'Hopper', organization: 'Navy',
    details: [
      { line: -1, kind: 'EMAIL', label: 'Work', value: 'grace@example.test' },
      { line: -1, kind: 'EMAIL', label: 'Home', value: 'hopper@example.test' },
      { line: -1, kind: 'TEL', label: '', value: '+1 555 0100' },
      { line: -1, kind: 'URL', label: '', value: 'example.test/grace' },
      { line: -1, kind: 'BDAY', label: '', value: '1906-12-09' },
      { line: -1, kind: 'NOTE', label: '', value: 'Found the first bug.' },
    ],
  });
  await page.reload();
  await expect(page.getByText('Select a contact')).toBeVisible();
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Grace Hopper' }).click();

  const card = page.getByRole('article', { name: 'Grace Hopper' });
  await expect(card.getByText('Navy', { exact: true })).toBeVisible();
  // One number calls straight away; two addresses ask which.
  await expect(card.getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+15550100');
  await card.getByRole('button', { name: 'Email', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'hopper@example.test · Home' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card.getByRole('link', { name: '+1 555 0100' })).toHaveAttribute('href', 'tel:+15550100');
  await expect(card.getByRole('link', { name: 'example.test/grace' })).toHaveAttribute('href', 'https://example.test/grace');
  await expect(card.getByText('December 9, 1906')).toBeVisible();
  await expect(card.getByRole('region', { name: 'Notes' })).toContainText('Found the first bug.');

  // Copy buttons show on hover, and copy the value.
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const phone = card.locator('.contact-field', { hasText: '+1 555 0100' });
  await page.mouse.move(1, 1);
  await expect(phone.getByRole('button', { name: 'Copy phone' })).toHaveCSS('opacity', '0');
  await phone.hover();
  await expect(phone.getByRole('button', { name: 'Copy phone' })).toHaveCSS('opacity', '1');
  await phone.getByRole('button', { name: 'Copy phone' }).click();
  await expect(page.getByText('Copied phone')).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('+1 555 0100');

  // Move to Trash sits in the menu, away from Edit.
  await expect(card.getByRole('button', { name: 'Move to Trash' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Actions for this contact' }).click();
  await expect(page.getByRole('menuitem', { name: 'Move to Trash', exact: true })).toBeVisible();
});

test('adds a Contact with a short form that grows as you type', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Ada', last_name: 'Lovelace' });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto('/contacts');
    await page.getByRole('button', { name: 'New contact' }).first().click();
    const form = page.getByRole('form', { name: 'New contact' });
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await expect(save).toBeInViewport();
    // Only the common fields show; the rest are one click away.
    await expect(form.getByLabel('Name prefix')).toBeHidden();
    await expect(form.getByLabel('Email', { exact: true })).toHaveCount(1);
    await expect(form.getByLabel('Phone', { exact: true })).toHaveCount(1);
    await expect(form.getByLabel('First name')).toBeFocused();
    await form.getByLabel('First name').fill('Grace' + width);
    await form.getByLabel('Last name').fill('Hopper');
    await form.getByLabel('Email', { exact: true }).fill('grace@example.test');
    // Typing in the last row adds an empty one below it, with the next label not yet used.
    await expect(form.getByLabel('Email', { exact: true })).toHaveCount(2);
    await expect(form.getByLabel('Email label').first()).toHaveValue('Home');
    await expect(form.getByLabel('Email label').nth(1)).toHaveValue('Work');
    // The empty row's label follows a relabel above it.
    await form.getByLabel('Email label').first().fill('Work');
    await expect(form.getByLabel('Email label').nth(1)).toHaveValue('Home');
    // The remove × sits on its field's middle.
    const middle = async (box: { y: number; height: number } | null) => box!.y + box!.height / 2;
    expect(Math.abs(await middle(await form.getByRole('button', { name: 'Remove email' }).boundingBox())
      - await middle(await form.getByLabel('Email', { exact: true }).first().boundingBox()))).toBeLessThanOrEqual(1);
    await form.getByLabel('Phone', { exact: true }).first().fill('+1 555 0100');
    await expect(form.getByLabel('Phone', { exact: true })).toHaveCount(2);
    await form.getByRole('button', { name: 'Add address' }).click();
    await form.getByRole('button', { name: 'Add note' }).click();
    await form.getByLabel('Note', { exact: true }).fill('Admiral');
    await expect(save).toBeInViewport();
    // Ctrl+Enter saves, and empty rows are left out.
    await form.getByLabel('Note', { exact: true }).press('Control+Enter');
    const card = page.getByRole('article', { name: 'Grace' + width + ' Hopper' });
    await expect(card).toBeVisible();
    await expect(card.locator('.contact-field')).toHaveCount(2);
    await expect(card.getByRole('region', { name: 'Notes' })).toContainText('Admiral');
    await expect(card.getByRole('heading', { name: 'Grace' + width + ' Hopper' })).toBeInViewport();
    if (width === 1440) {
      await expect(page.locator('.contacts-list-scroll').getByRole('button', { name: 'Grace1440 Hopper' })).toHaveAttribute('aria-current', 'true');
    }
  }

  // The same form edits: switching to another Contact asks first, while
  // switching to another Pillar preserves the draft across the session.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Grace1440 Hopper' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Edit contact' });
  await expect(form.getByLabel('Email', { exact: true }).first()).toHaveValue('grace@example.test');
  await form.getByLabel('Last name').fill('Murray');
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Ada Lovelace' }).click();
  const discard = page.getByRole('alertdialog', { name: 'Discard your changes?' });
  await discard.getByRole('button', { name: 'Keep editing' }).click();
  await expect(form.getByLabel('Last name')).toHaveValue('Murray');
  await page.getByRole('link', { name: 'Calendar' }).first().click();
  await expect(discard).toHaveCount(0);
  await expect(page).toHaveURL(/\/calendar/);
  await expect(page.getByTestId('nav-contacts-draft-dot')).toBeVisible();
  await page.getByTestId('nav-contacts').click();
  await expect(page.getByRole('form', { name: 'Edit contact' }).getByLabel('Last name')).toHaveValue('Murray');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await discard.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByTestId('nav-contacts-draft-dot')).toHaveCount(0);
});

test('deletes a Contact at once and Undo brings it back untouched', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  const ada = await post<{ id: string }>(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Ada', last_name: 'Lovelace' });
  await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Grace', last_name: 'Hopper' });
  const group = await post<{ id: string; etag: string }>(context, origin, '/address-books/' + book.id + '/groups', { name: 'Neighbors' });
  await expect(await context.request.patch(origin + '/api/v1/contact-groups/' + group.id, {
    headers: { Origin: origin, 'If-Match': group.etag }, data: { add_contact_ids: [ada.id] },
  })).toBeOK();
  const contactURL = origin + '/api/v1/contacts/' + ada.id;
  const deletes: string[] = [];
  const missing: string[] = [];
  page.on('request', (request) => { if (request.method() === 'DELETE' || request.url().endsWith('/contacts/bulk')) deletes.push(request.url()); });
  page.on('response', (response) => { if (response.status() === 404) missing.push(response.url()); });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  const bookCount = page.getByRole('button', { name: 'Friends', exact: true });
  const listCount = page.locator('.contacts-list-meta [role="status"]');
  await expect(bookCount).toHaveAccessibleDescription('2 contacts');
  await expect(listCount).toHaveText('2 contacts');
  await list.getByRole('button', { name: 'Ada Lovelace' }).click();
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  // Moves straight to Trash with no question asked, and the counts drop with it.
  await expect(list.getByRole('button', { name: 'Ada Lovelace' })).toHaveCount(0);
  await expect(page.getByText('Select a contact')).toBeVisible();
  await expect(bookCount).toHaveAccessibleDescription('1 contact');
  await expect(listCount).toHaveText('1 contact');
  const toast = page.getByTestId('toast').filter({ hasText: 'Moved "Ada Lovelace" to Trash' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(list.getByRole('button', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(bookCount).toHaveAccessibleDescription('2 contacts');
  await expect(listCount).toHaveText('2 contacts');

  // Restored from Trash with the same ID and Contact Group memberships intact.
  expect(deletes).toHaveLength(1);
  expect((await context.request.get(contactURL)).status()).toBe(200);
  await list.getByRole('button', { name: 'Ada Lovelace' }).click();
  await expect(page.getByRole('article', { name: 'Ada Lovelace' }).getByRole('list', { name: 'Contact Groups' })).toContainText('Neighbors');

  // Deleting the Contact being edited asks first, and "Keep editing" deletes nothing.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Company').fill('Analytical Engines');
  await list.getByRole('button', { name: 'Grace Hopper' }).click({ modifiers: ['ControlOrMeta'] });
  await page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await page.getByRole('dialog', { name: 'Move 2 Contacts from Friends to Trash?' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
  const discard = page.getByRole('alertdialog', { name: 'Discard your changes?' });
  await discard.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByLabel('Company')).toHaveValue('Analytical Engines');
  await expect(list.getByRole('button', { name: 'Ada Lovelace' })).toBeVisible();
  await expect(page.getByTestId('toast').filter({ hasText: 'Moved' })).toHaveCount(0);
  // Discarding goes ahead, and Undo works for a bulk delete too.
  await page.getByRole('toolbar', { name: 'Selected contacts' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await page.getByRole('dialog', { name: 'Move 2 Contacts from Friends to Trash?' }).getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await discard.getByRole('button', { name: 'Discard changes' }).click();
  await expect(list.getByRole('button', { name: 'Ada Lovelace' })).toHaveCount(0);
  await page.getByTestId('toast').filter({ hasText: 'Moved 2 contacts to Trash' }).getByRole('button', { name: 'Undo' }).click();
  await expect(list.getByRole('button', { name: 'Ada Lovelace' })).toBeVisible();
  await list.getByRole('button', { name: 'Ada Lovelace' }).click();

  // Without Undo the contact stays in Trash and is absent from live API.
  await page.getByRole('button', { name: 'Actions for this contact' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await toast.last().getByRole('button', { name: 'Dismiss notice' }).click();
  await expect.poll(async () => (await context.request.get(contactURL)).status()).toBe(404);
  await expect(page.getByRole('button', { name: 'Neighbors', exact: true })).toHaveAccessibleDescription('0 members');
  await expect(bookCount).toHaveAccessibleDescription('1 contact');
  await expect(listCount).toHaveText('1 contact');
  expect(missing).toEqual([]);
});

test('filters the Contact list in place as you type, without blanking it', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Hedy', last_name: 'Lamarr',
    details: [{ line: -1, kind: 'TEL', label: 'mobile', value: '+1 (212) 555-0147' }],
  });
  await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Ada', last_name: 'Lovelace', organization: 'Analytical Engines' });

  // Each full-results search answer waits until the test lets it through.
  const held: Array<() => Promise<void>> = [];
  await page.route('**/api/v1/contacts/search?*', (route) => {
    if (new URL(route.request().url()).searchParams.has('limit')) {
      void route.continue();
      return;
    }
    held.push(() => route.continue());
  });
  await page.goto('/contacts');
  const list = page.getByRole('region', { name: 'Contact list' });
  const box = list.getByRole('search', { name: 'Search Contacts' });
  await expect(list.getByRole('button', { name: /Hedy Lamarr/ })).toBeVisible();
  // One Address Book: no book filter.
  const search = await searchIn(page, 'contacts', '2125550147');
  await expect(box.getByRole('combobox', { name: 'Address Book' })).toHaveCount(0);

  // The list stays while the answer is on its way, and typing keeps focus.
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await expect(list.getByRole('button', { name: /Ada Lovelace/ })).toBeVisible();
  await expect(search).toBeFocused();
  await held.shift()!();
  const hit = box.getByRole('button', { name: /Hedy Lamarr/ });
  await expect(hit).toBeVisible();
  await expect(hit.locator('mark')).not.toHaveCount(0);
  await expect(box.getByRole('status')).toHaveText('1 matching contact');
  await expect(list.getByRole('button', { name: /Ada Lovelace/ })).toHaveCount(0);

  // The next query keeps the old results up until its own arrive.
  await search.fill('analytical');
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await expect(hit).toBeVisible();
  await held.shift()!();
  await expect(box.getByRole('button', { name: /Ada Lovelace/ })).toBeVisible();
  await expect(hit).toHaveCount(0);

  // One clear button in the header, and Escape clears too.
  await expect(page.getByTestId('header-search-clear')).toHaveCount(1);
  await page.getByTestId('header-search-clear').click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(list.getByRole('button', { name: /Hedy Lamarr/ })).toBeVisible();

  await page.unroute('**/api/v1/contacts/search?*');
  for (const release of held.splice(0)) await release();
  await searchIn(page, 'contacts', 'nobody-here');
  await expect(box.getByText('No contacts match')).toBeVisible();
  await box.getByRole('button', { name: 'Clear search' }).click();
  await expect(search).toHaveValue('');
  await searchIn(page, 'contacts', 'lamarr');
  await expect(box.getByRole('button', { name: /Hedy Lamarr/ })).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(list.getByRole('button', { name: /Ada Lovelace/ })).toBeVisible();
});

test('tidies many Contacts from the selection bar and the keyboard', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  for (const [first_name, last_name] of [['Ada', 'Lovelace'], ['Alan', 'Turing'], ['Grace', 'Hopper'], ['Hedy', 'Lamarr'], ['Katherine', 'Johnson'], ['Linus', 'Torvalds']]) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name, last_name });
  }
  await post(context, origin, '/address-books/' + book.id + '/groups', { name: 'Neighbors' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  await list.getByRole('button', { name: 'Ada Lovelace' }).click();
  await list.getByRole('button', { name: 'Katherine Johnson' }).click({ modifiers: ['Shift'] });
  const bulkBar = page.getByTestId('contacts-bulk-bar');
  const bar = page.getByRole('toolbar', { name: 'Selected contacts' });
  await expect(bulkBar).toContainText('5 selected');
  for (const name of ['Add to group', 'Move to address book', 'Move to Trash', 'More for selected contacts']) {
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expect(bulkBar.getByRole('button', { name: 'Clear selection', exact: true })).toBeVisible();
  // One row: the count, the icons, ⋯ and Clear selection share a line, and Sort is gone while it shows.
  const tops = await bulkBar.locator(':scope > *').evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2)));
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2);
  await expect(page.getByRole('combobox', { name: 'Sort contacts' })).toHaveCount(0);
  // Two clicks put five Contacts in a Group.
  await bar.getByRole('button', { name: 'Add to group' }).click();
  await page.getByRole('menuitem', { name: 'Neighbors' }).click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Added 5 contacts to Neighbors' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Neighbors', exact: true })).toHaveAccessibleDescription('5 members');
  await expect(bulkBar).toHaveCount(0);

  // Select all takes the whole list, not just the page that has loaded.
  for (let i = 0; i < 50; i++) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Zoe', last_name: String(i).padStart(2, '0') });
  }
  await page.goto('/contacts');
  await list.getByRole('button', { name: 'Ada Lovelace' }).click({ modifiers: ['ControlOrMeta'] });
  await list.getByRole('button', { name: 'Alan Turing' }).click({ modifiers: ['ControlOrMeta'] });
  await bar.getByRole('button', { name: 'More for selected contacts' }).click();
  await page.getByRole('menuitem', { name: 'Select all' }).click();
  await expect(bulkBar).toContainText('56 selected');
  await bulkBar.getByRole('button', { name: 'Clear selection', exact: true }).click();

  // The arrow keys walk the list and the card follows.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('heading', { name: 'Alan Turing' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Alan Turing' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
  await page.keyboard.press('e');
  await expect(page.getByRole('form', { name: 'Edit contact' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.keyboard.press('n');
  await expect(page.getByRole('form', { name: 'New contact' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.keyboard.press('/');
  await expect(page.getByTestId('header-search-input')).toBeFocused();
  await expect(page.getByTestId('header-search-scope')).toContainText('in:contacts');
  await page.keyboard.press('Escape');
  await page.locator('body').click({ position: { x: 5, y: 5 } });

  // Every Contacts shortcut is in the guide.
  await page.keyboard.press('?');
  const guide = page.getByTestId('shortcut-guide');
  const contacts = guide.locator('section').filter({ has: page.getByRole('heading', { name: 'Contacts' }) });
  for (const label of ['Next contact', 'Previous contact', 'New contact', 'Edit contact', 'Open the focused contact']) {
    await expect(contacts.getByText(label, { exact: true })).toBeVisible();
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('fills a phone with the Contact list and opens each card full screen', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const book = await startingAddressBook(context, origin, 'Friends');
    await post(context, origin, '/address-books', { name: 'Work' });
    await post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Aaron', last_name: 'Quick', details: [
        { line: -1, kind: 'EMAIL', label: '', value: 'aaron@example.test' },
        { line: -1, kind: 'TEL', label: '', value: '+1 555 0100' },
      ],
    });
    for (let i = 0; i < 40; i++) {
      await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name: 'Person', last_name: String(i).padStart(2, '0') });
    }
    await page.goto('/contacts');
    const list = page.locator('.contacts-list-scroll');
    await expect(list.getByRole('button', { name: 'Aaron Quick' })).toBeVisible();
    await expect(page.getByText('Friends', { exact: true })).toBeVisible();

    // The list starts near the top, so at least eight Contacts show above the tab bar.
    const tabBar = page.locator('.rail-pillars');
    const shown = async () => {
      const edge = (await tabBar.boundingBox())!.y;
      return list.locator('[data-contact-index]').evaluateAll((rows, edge) => rows.filter((row) => {
        const box = row.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= edge;
      }).length, edge);
    };
    expect(await shown()).toBeGreaterThanOrEqual(8);
    // The page scrolls, not a box inside it, and never sideways.
    expect(await list.evaluate((el) => getComputedStyle(el).overflowY)).toBe('visible');
    expect(await page.evaluate(() => document.scrollingElement!.scrollHeight > innerHeight)).toBe(true);
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth)).toBe(true);

    // The letter index spans the list's visible part: from the list's top to the tab bar, with every letter showing.
    const index = page.getByRole('navigation', { name: 'Jump to letter' });
    const fits = async () => {
      const box = (await index.boundingBox())!;
      const frame = (await page.locator('.contacts-list-frame').boundingBox())!;
      const edge = (await tabBar.boundingBox())!.y;
      const letters = await index.getByRole('button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().bottom));
      return Math.abs(box.y - Math.max(0, frame.y)) <= 2 && Math.abs(box.y + box.height - edge) <= 2 && Math.max(...letters) <= edge;
    };
    await expect.poll(fits).toBe(true);
    await page.evaluate(() => window.scrollTo({ top: 600 }));
    await expect.poll(fits).toBe(true);
    await page.evaluate(() => window.scrollTo({ top: 0 }));

    // Long-press enters touch multi-select mode replacing the Pillar bar at the exact same height; Done exits.
    const listBarBox = (await page.locator('.contacts-list-bar').boundingBox())!;
    const cdp = await context.newCDPSession(page);
    const aaronBox = (await list.getByRole('button', { name: 'Aaron Quick' }).boundingBox())!;
    const aaronPoint = { x: aaronBox.x + aaronBox.width / 2, y: aaronBox.y + aaronBox.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [aaronPoint] });
    const bulkBar = page.getByTestId('contacts-bulk-bar');
    await expect(bulkBar.getByRole('status')).toHaveText('1 selected');
    await expect(bulkBar.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const bulkBox = (await bulkBar.boundingBox())!;
    expect(Math.round(bulkBox.height)).toBe(Math.round(listBarBox.height));
    expect(Math.abs(bulkBox.y - listBarBox.y)).toBeLessThanOrEqual(1);
    // Its icons are full 44px touch targets on a coarse pointer.
    for (const button of await bulkBar.locator('.ui-icon-button').all()) {
      const size = (await button.boundingBox())!;
      expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);
    }
    await bulkBar.getByRole('button', { name: 'Done', exact: true }).tap();
    await expect(bulkBar).toHaveCount(0);
    await expect(list.getByRole('checkbox')).toHaveCount(0);

    // The last Contact scrolls clear of the tab bar.
    await page.evaluate(() => window.scrollTo({ top: document.scrollingElement!.scrollHeight }));
    const last = list.getByRole('button', { name: 'Person 39' });
    await expect(last).toBeVisible();
    expect((await last.boundingBox())!.y + (await last.boundingBox())!.height).toBeLessThanOrEqual((await tabBar.boundingBox())!.y);

    // Address Books and Groups open in a sheet, which closes on a choice.
    await page.getByRole('button', { name: 'Lists' }).click();
    const lists = page.getByRole('dialog', { name: 'Lists' });
    await lists.getByRole('button', { name: 'Work', exact: true }).click();
    await expect(lists).toHaveCount(0);
    await expect(page.getByText('No contacts in this Address Book')).toBeVisible();
    await page.getByRole('button', { name: 'Lists' }).click();
    await lists.getByRole('button', { name: 'Friends', exact: true }).click();
    await expect(lists).toHaveCount(0);

    // A card opens full screen, and Back returns to the same place in the list.
    await page.evaluate(() => window.scrollTo({ top: 900 }));
    const row = list.getByRole('button', { name: 'Person 20' });
    await expect(row).toBeInViewport();
    const before = await page.evaluate(() => window.scrollY);
    await row.click();
    await expect(page.getByRole('heading', { name: 'Person 20' })).toBeInViewport();
    await expect(page.getByRole('region', { name: 'Contact list' })).toBeHidden();
    await page.getByRole('button', { name: 'Back to Contacts' }).click();
    await expect(row).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(before);
    // Book and Group rows show their ⋯ on a phone, where there is no hover.
    await page.getByRole('button', { name: 'Lists' }).click();
    await expect(lists.getByRole('button', { name: 'More actions for Friends' })).toHaveCSS('opacity', '1');
    await lists.getByRole('button', { name: 'Close' }).click();
    await expect(lists).toHaveCount(0);

    // Quick actions are big enough to tap.
    await page.evaluate(() => window.scrollTo({ top: 0 }));
    await list.getByRole('button', { name: 'Aaron Quick' }).click();
    const call = page.locator('.contact-quick-action').first();
    await expect(call).toBeVisible();
    expect((await call.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // Back is a full-size tap target, with Edit and ⋯ on its row.
    const backBox = (await page.getByRole('button', { name: 'Back to Contacts' }).boundingBox())!;
    expect(Math.min(backBox.width, backBox.height)).toBeGreaterThanOrEqual(44);
    const editBox = (await page.getByRole('button', { name: 'Edit', exact: true }).boundingBox())!;
    expect(Math.abs(editBox.y + editBox.height / 2 - (backBox.y + backBox.height / 2))).toBeLessThanOrEqual(4);
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: 'Back to Contacts' }).click();

    // Back keeps the search too.
    const search = await searchIn(page, 'contacts', 'Person 3');
    const hit = page.locator('.contacts-hits').getByRole('button', { name: /Person 3/ }).first();
    await hit.click();
    await expect(page.getByRole('heading', { name: /Person 3/ })).toBeVisible();
    await page.getByRole('button', { name: 'Back to Contacts' }).click();
    await expect(search).toHaveValue('Person 3');
    await expect(hit).toBeVisible();
  });

  test('renders flat list & detail, closes bottom-sheet menus and native sheets on Back, and guards dirty sheets against stray taps or swipes', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const friends = await startingAddressBook(context, origin, 'Friends');
    await post(context, origin, '/address-books', { name: 'Work' });
    await post<{ id: string }>(context, origin, '/address-books/' + friends.id + '/contacts', {
      first_name: 'Ada',
      last_name: 'Lovelace',
      details: [
        { line: -1, kind: 'EMAIL', label: 'Work', value: 'ada@example.test' },
      ],
    });
    await post<{ id: string }>(context, origin, '/address-books/' + friends.id + '/contacts', {
      first_name: 'Alan',
      last_name: 'Turing',
      details: [
        { line: -1, kind: 'EMAIL', label: 'Work', value: 'alan@example.test' },
      ],
    });

    const viewport = page.viewportSize()!;
    const cdp = await context.newCDPSession(page);

    // Establish a prior history entry so we prove Back closes overlays without leaving Contacts.
    await page.goto('/settings');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await page.getByTestId('nav-contacts').click();
    await expect(page).toHaveURL(/\/contacts/);

    // 1. Flat list layout: edge-to-edge surface, 16px gutter, >=44px row height, hairline divider, no card shadow/radius.
    const surfaceStyle = await page.locator('.contacts-surface').evaluate((el) => {
      const style = getComputedStyle(el);
      return { boxShadow: style.boxShadow, borderRadius: style.borderRadius, marginLeft: style.marginLeft };
    });
    expect(surfaceStyle.boxShadow).toBe('none');
    expect(surfaceStyle.borderRadius).toBe('0px');
    expect(surfaceStyle.marginLeft).toBe('0px');

    const adaRow = page.locator('.contacts-list-scroll').getByRole('button', { name: /Ada Lovelace/ });
    await expect(adaRow).toBeVisible();
    const rowMetrics = await adaRow.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        height: rect.height,
        paddingLeft: style.paddingLeft,
        borderRadius: style.borderRadius,
        borderBottomWidth: style.borderBottomWidth,
      };
    });
    expect(rowMetrics.height).toBeGreaterThanOrEqual(44);
    expect(rowMetrics.paddingLeft).toBe('16px');
    expect(rowMetrics.borderRadius).toBe('0px');
    expect(parseFloat(rowMetrics.borderBottomWidth)).toBeGreaterThan(0);

    // 2. Bottom-sheet Lists drawer and native Import vCard dialog close on browser Back without leaving Contacts.
    await page.getByRole('button', { name: 'Lists' }).click();
    const listsSheet = page.getByTestId('contacts-lists');
    await expect(listsSheet).toBeVisible();
    await expect(listsSheet).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('contacts-lists-handle')).toBeVisible();
    await page.goBack();
    await expect(listsSheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/contacts/);

    await page.getByRole('button', { name: 'More contact actions' }).click();
    const moreMenu = page.getByRole('menu', { name: 'More contact actions' });
    await expect(moreMenu).toBeVisible();
    await expect(moreMenu).toHaveAttribute('data-phone-form', 'sheet');
    await moreMenu.getByRole('menuitem', { name: /Import vCard/ }).click();
    const importDialog = page.getByRole('dialog', { name: 'Import vCard' });
    await expect(importDialog).toBeVisible();
    await expect(importDialog).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('contact-import-dialog-handle')).toBeVisible();
    await expect.poll(async () => {
      const box = await importDialog.boundingBox();
      return box ? Math.round(box.width) === viewport.width && Math.abs(box.y + box.height - viewport.height) <= 2 : false;
    }).toBe(true);
    await page.goBack();
    await expect(importDialog).toBeHidden();
    await expect(page).toHaveURL(/\/contacts/);

    // 3. Native Merge & Bulk Move sheets: dirty sheet blocks outside tap and downward swipe, while Back closes it cleanly.
    const adaBox = (await adaRow.boundingBox())!;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(adaBox.x + adaBox.width / 2), y: Math.round(adaBox.y + adaBox.height / 2) }],
    });
    const bulkBar = page.getByTestId('contacts-bulk-bar');
    await expect(bulkBar.getByRole('status')).toHaveText('1 selected');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.locator('.contacts-list-scroll').getByRole('button', { name: /Alan Turing/ }).click();
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');

    await bulkBar.getByRole('button', { name: 'Move to address book' }).click();
    const moveSheet = page.getByRole('dialog', { name: 'Move 2 Contacts' });
    await expect(moveSheet).toBeVisible();
    await expect(moveSheet).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('contact-bulk-dialog-handle')).toBeVisible();
    await page.goBack();
    await expect(moveSheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/contacts/);

    await bulkBar.getByRole('button', { name: 'More for selected contacts' }).click();
    const bulkMoreMenu = page.getByRole('menu', { name: 'More for selected contacts' });
    await expect(bulkMoreMenu).toHaveAttribute('data-phone-form', 'sheet');
    await bulkMoreMenu.getByRole('menuitem', { name: 'Merge', exact: true }).click();
    const mergeSheet = page.getByRole('dialog', { name: 'Merge Contacts' });
    await expect(mergeSheet).toBeVisible();
    await expect(mergeSheet).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('contact-merge-dialog-handle')).toBeVisible();
    // Selecting a survivor makes the Merge sheet dirty so stray outside taps and downward swipes do not dismiss it.
    await mergeSheet.getByLabel('Contact to keep').selectOption({ label: 'Ada Lovelace' });
    await expect(mergeSheet.getByRole('status')).toContainText('ada@example.test');
    await page.mouse.click(viewport.width / 2, 24);
    await expect(mergeSheet).toBeVisible();
    const mergeHandle = (await page.getByTestId('contact-merge-dialog-handle').boundingBox())!;
    const swipeX = Math.round(mergeHandle.x + mergeHandle.width / 2);
    const swipeY = Math.round(mergeHandle.y + mergeHandle.height / 2);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: swipeX, y: swipeY }] });
    for (let step = 1; step <= 10; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: swipeX, y: swipeY + step * 24 }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(mergeSheet).toBeVisible();
    await page.goBack();
    await expect(mergeSheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/contacts/);
    await bulkBar.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(bulkBar).toHaveCount(0);

    // 4. Flat detail view, bottom-sheet actions menu, and native Photo Crop sheet closing on Back.
    await adaRow.click();
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
    const fieldsStyle = await page.locator('.contact-fields').evaluate((el) => {
      const style = getComputedStyle(el);
      return { boxShadow: style.boxShadow, borderRadius: style.borderRadius };
    });
    expect(fieldsStyle.boxShadow).toBe('none');
    expect(fieldsStyle.borderRadius).toBe('0px');
    const firstField = page.locator('.contact-field').first();
    const fieldMetrics = await firstField.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return { height: rect.height, paddingLeft: style.paddingLeft, borderBottomWidth: style.borderBottomWidth };
    });
    expect(fieldMetrics.height).toBeGreaterThanOrEqual(44);
    expect(fieldMetrics.paddingLeft).toBe('16px');
    expect(parseFloat(fieldMetrics.borderBottomWidth)).toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Actions for this contact' }).click();
    const cardMenu = page.getByRole('menu', { name: 'Actions for this contact' });
    await expect(cardMenu).toBeVisible();
    await expect(cardMenu).toHaveAttribute('data-phone-form', 'sheet');
    await expect.poll(async () => {
      const box = await cardMenu.boundingBox();
      return box ? Math.round(box.width) === viewport.width && Math.abs(box.y + box.height - viewport.height) <= 2 : false;
    }).toBe(true);
    await page.goBack();
    await expect(cardMenu).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();

    // Photo crop sheet opens as a native bottom sheet over the editor and guards dirty zoom edits against outside taps.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editorSheet = page.getByTestId('contact-form-sheet');
    await expect(editorSheet).toBeVisible();
    const pngBase64 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 120;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#336699';
      ctx.fillRect(0, 0, 160, 120);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    await editorSheet.locator('input[type="file"]').setInputFiles({
      name: 'avatar.png',
      mimeType: 'image/png',
      buffer: Buffer.from(pngBase64, 'base64'),
    });
    const cropSheet = page.getByRole('dialog', { name: 'Crop photo' });
    await expect(cropSheet).toBeVisible();
    await expect(cropSheet).toHaveAttribute('data-phone-form', 'sheet');
    await expect(page.getByTestId('contact-photo-dialog-handle')).toBeVisible();
    await expect(cropSheet.getByRole('button', { name: 'Use crop' })).toBeEnabled();
    await cropSheet.getByLabel('Zoom').fill('2');
    await page.mouse.click(viewport.width / 2, 24);
    await expect(cropSheet).toBeVisible();
    await page.goBack();
    await expect(cropSheet).toHaveCount(0);
    await expect(editorSheet).toBeVisible();
    await page.goBack();
    await expect(editorSheet).toHaveCount(0);
  });

  test('auto-saves full-screen Contact editor on Back without leaking history and confirms discarding valid edits', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const book = await startingAddressBook(context, origin, 'Friends');
    const ada = await post<{ id: string }>(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Ada',
      last_name: 'Lovelace',
      details: [
        { line: -1, kind: 'EMAIL', label: 'Work', value: 'ada@example.test' },
      ],
    });
    const viewport = page.viewportSize()!;

    // Establish a prior history entry before opening Contacts and Ada.
    await page.goto('/settings');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await page.getByTestId('nav-contacts').click();
    await expect(page).toHaveURL(/\/contacts$/);
    await page.locator('.contacts-list-scroll').getByRole('button', { name: /Ada Lovelace/ }).click();
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`contact=${ada.id}`));

    // 1. Clean Edit closes quietly on Back without discard dialog.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editorSheet = page.getByTestId('contact-form-sheet');
    await expect(editorSheet).toBeVisible();
    await expect(editorSheet).toHaveAttribute('data-phone-form', 'page');
    const editorBox = (await editorSheet.boundingBox())!;
    expect(Math.round(editorBox.width)).toBe(viewport.width);
    expect(Math.round(editorBox.height)).toBe(viewport.height);
    await expect(editorSheet.getByRole('button', { name: 'Back', exact: true })).toBeVisible();
    await expect(editorSheet.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
    await expect(editorSheet.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
    await page.goBack();
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByTestId('discard-contact')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();

    // 2. Valid Edit auto-saves on browser Back, and a second Back leaves Contacts cleanly back to /settings (no leaked overlay entry).
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editorSheet).toBeVisible();
    await editorSheet.getByLabel('First name').fill('Augusta');
    const patchPromise = page.waitForResponse((res) => res.url().includes('/api/v1/contacts/' + ada.id) && res.request().method() === 'PATCH');
    await page.goBack();
    expect((await patchPromise).ok()).toBe(true);
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByTestId('discard-contact')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Augusta Lovelace' })).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/settings/);

    // Return to Contacts and verify persistence across reload.
    await page.getByTestId('nav-contacts').click();
    await expect(page).toHaveURL(/\/contacts/);
    await page.reload();
    await expect(page.locator('.contacts-list-scroll').getByRole('button', { name: /Augusta Lovelace/ })).toBeVisible();

    // 3. New contact full-screen page auto-saves valid input on Back without leaking history.
    await page.getByTestId('header-new-primary').click();
    await expect(editorSheet).toBeVisible();
    await editorSheet.getByLabel('First name').fill('Grace');
    await editorSheet.getByLabel('Last name').fill('Hopper');
    const createPromise = page.waitForResponse((res) => res.url().endsWith('/contacts') && res.request().method() === 'POST');
    await page.goBack();
    expect((await createPromise).ok()).toBe(true);
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Grace Hopper' })).toBeVisible();

    // 4. User can intentionally back out of valid edits via Discard changes with confirmation.
    let unexpectedPatch = false;
    page.on('request', (req) => {
      if (req.url().includes('/api/v1/contacts/') && req.method() === 'PATCH') unexpectedPatch = true;
    });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editorSheet).toBeVisible();
    await editorSheet.getByLabel('First name').fill('Accidental');
    const discardBtn = editorSheet.getByRole('button', { name: 'Discard changes' });
    await expect(discardBtn).toBeVisible();
    await discardBtn.click();

    const confirmDiscard = page.getByTestId('discard-contact');
    await expect(confirmDiscard).toBeVisible();
    await confirmDiscard.getByRole('button', { name: 'Keep editing' }).click();
    await expect(confirmDiscard).toHaveCount(0);
    await expect(editorSheet).toBeVisible();
    await expect(editorSheet.getByLabel('First name')).toHaveValue('Accidental');

    await discardBtn.click();
    await expect(confirmDiscard).toBeVisible();
    await confirmDiscard.getByRole('button', { name: 'Discard changes' }).click();
    await expect(confirmDiscard).toHaveCount(0);
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Grace Hopper' })).toBeVisible();
    expect(unexpectedPatch).toBe(false);

    // Next Back after confirmed Discard returns cleanly from Grace's card to /contacts, and one more returns to /settings (no leaked overlay entries).
    await page.goBack();
    await expect(page).toHaveURL(/\/contacts$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/settings/);
  });

  test('keeps phone Contact editor open on Back for invalid edits and server errors (500 and 412) with re-armed Back and confirmed Discard', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const book = await startingAddressBook(context, origin, 'Friends');
    const ada = await post<{ id: string }>(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Ada',
      last_name: 'Lovelace',
      details: [
        { line: -1, kind: 'EMAIL', label: 'Work', value: 'ada@example.test' },
      ],
    });

    await page.goto('/settings');
    await page.getByTestId('nav-contacts').click();
    await page.locator('.contacts-list-scroll').getByRole('button', { name: /Ada Lovelace/ }).click();
    await expect(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();

    const editorSheet = page.getByTestId('contact-form-sheet');

    // 1. Invalid edits keep editor open on Back with validation feedback and re-armed Back history; fixing and tapping top-bar Back auto-saves.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editorSheet).toBeVisible();
    await editorSheet.getByLabel('First name').fill('');
    await editorSheet.getByLabel('Last name').fill('');
    await page.goBack();
    await expect(editorSheet).toBeVisible();
    await expect(page.getByTestId('discard-contact')).toHaveCount(0);
    await expect(editorSheet.getByRole('alert')).toContainText('Enter a name, nickname, or organization.');

    // Next browser Back still hits the editor (re-armed) and keeps it open while invalid.
    await page.goBack();
    await expect(editorSheet).toBeVisible();
    await expect(editorSheet.getByRole('alert')).toContainText('Enter a name, nickname, or organization.');

    // Fixing the name and tapping top-bar Back auto-saves and closes cleanly.
    await editorSheet.getByLabel('First name').fill('Ada');
    await editorSheet.getByLabel('Last name').fill('Byron');
    const topBackSave = page.waitForResponse((res) => res.url().includes('/api/v1/contacts/' + ada.id) && res.request().method() === 'PATCH');
    await editorSheet.getByRole('button', { name: 'Back', exact: true }).click();
    expect((await topBackSave).ok()).toBe(true);
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ada Byron' })).toBeVisible();

    // 2. Server 500 on Back keeps editor open with error alert + Discard button and re-armed Back; Discard asks before throwing edits away.
    let failCount = 0;
    await page.route('**/api/v1/contacts/' + ada.id, async (route) => {
      if (route.request().method() === 'PATCH') {
        failCount += 1;
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"temporary outage"}' });
        return;
      }
      await route.continue();
    });
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editorSheet).toBeVisible();
    await editorSheet.getByLabel('First name').fill('ServerError');
    const failed500 = page.waitForResponse((res) => res.url().includes('/api/v1/contacts/' + ada.id) && res.status() === 500);
    await page.goBack();
    await failed500;
    await expect(editorSheet).toBeVisible();
    await expect(editorSheet.getByRole('alert')).toContainText('temporary outage');
    await expect(editorSheet.getByRole('button', { name: 'Discard changes' })).toBeVisible();

    // Back is re-armed: another Back still targets the editor instead of leaving the page.
    const failed500Again = page.waitForResponse((res) => res.url().includes('/api/v1/contacts/' + ada.id) && res.status() === 500);
    await page.goBack();
    await failed500Again;
    expect(failCount).toBe(2);
    await expect(editorSheet).toBeVisible();
    await page.unroute('**/api/v1/contacts/' + ada.id);

    // Clicking Discard changes opens confirmation before closing.
    await editorSheet.getByRole('button', { name: 'Discard changes' }).click();
    const confirmDiscard = page.getByTestId('discard-contact');
    await expect(confirmDiscard).toBeVisible();
    await confirmDiscard.getByRole('button', { name: 'Discard changes' }).click();
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ada Byron' })).toBeVisible();

    // 3. Server 412 conflict on Back shows stale notice + Discard button, keeps Back re-armed, and confirms Discard.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(editorSheet).toBeVisible();
    const current = await context.request.get(origin + '/api/v1/contacts/' + ada.id);
    await expect(current).toBeOK();
    await expect(await context.request.patch(origin + '/api/v1/contacts/' + ada.id, {
      headers: { Origin: origin, 'If-Match': current.headers().etag! },
      data: { last_name: 'King' },
    })).toBeOK();

    await editorSheet.getByLabel('First name').fill('StaleEdit');
    const conflict412 = page.waitForResponse((res) => res.url().includes('/api/v1/contacts/' + ada.id) && res.status() === 412);
    await page.goBack();
    await conflict412;
    await expect(editorSheet).toBeVisible();
    await expect(editorSheet.getByRole('alert')).toContainText('This Contact changed. Reload it to see the latest version.');
    await expect(editorSheet.getByRole('button', { name: 'Discard changes' })).toBeVisible();

    // Re-armed Back keeps the conflicted editor open instead of navigating away.
    await page.goBack();
    await expect(editorSheet).toBeVisible();
    await editorSheet.getByRole('button', { name: 'Discard changes' }).click();
    await expect(confirmDiscard).toBeVisible();
    await confirmDiscard.getByRole('button', { name: 'Discard changes' }).click();
    await expect(editorSheet).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Ada King' })).toBeVisible();
  });

  test('closes pre-filled AddContactSheet quietly when untouched on phone Back, confirms Discard, and auto-saves when edited', async ({ page, context, origin, fakeMail }) => {
    await post(context, origin, '/auth/setup', admin);
    const friends = await startingAddressBook(context, origin, 'Friends');
    await fakeMail.deliverMessage({
      from: 'Quinn Harper <quinn@harper.example>',
      to: ['Alice <alice@example.test>'],
      subject: 'Trail map',
      body: 'Here is the map.',
      date: '2026-11-20T09:00:00Z',
    });
    await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Personal',
      smtp_host: fakeMail.smtpHost,
      smtp_port: fakeMail.smtpPort,
      smtp_security: 'local_bridge',
    });

    await page.goto('/mail');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await page.getByTestId('mail-list-pane').getByRole('button', { name: /Trail map/ }).click();
    const reading = page.getByTestId('mail-reading-pane');
    await expect(reading).toContainText('Trail map');

    const openAddContactSheet = async () => {
      await reading.getByRole('button', { name: /^to me/ }).click();
      await page.getByTestId('mail-message-details').getByRole('button', { name: 'Quinn Harper <quinn@harper.example>', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Add to Contacts…' }).click();
    };

    // 1. Untouched pre-filled AddContactSheet closes quietly on Back without creating a Contact.
    let postCount = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/contacts') && req.method() === 'POST') postCount += 1;
    });
    await openAddContactSheet();
    const sheet = page.getByTestId('contact-form-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute('data-phone-form', 'page');
    await expect(sheet.getByLabel('First name')).toHaveValue('Quinn');
    await expect(sheet.getByLabel('Last name')).toHaveValue('Harper');
    await expect(sheet.getByRole('button', { name: 'Discard changes' })).toHaveCount(0);
    await page.goBack();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId('discard-contact')).toHaveCount(0);
    await expect(reading).toContainText('Trail map');
    expect(postCount).toBe(0);

    // 2. Editing the pre-filled sheet reveals Discard changes behind a confirmation dialog.
    await openAddContactSheet();
    await expect(sheet).toBeVisible();
    await sheet.getByLabel('Company').fill('Harper Maps');
    await sheet.getByRole('button', { name: 'Discard changes' }).click();
    const confirmDiscard = page.getByTestId('discard-contact');
    await expect(confirmDiscard).toBeVisible();
    await confirmDiscard.getByRole('button', { name: 'Discard changes' }).click();
    await expect(sheet).toHaveCount(0);
    expect(postCount).toBe(0);

    // 3. Editing the pre-filled sheet and pressing Back auto-saves the new Contact.
    await openAddContactSheet();
    await expect(sheet).toBeVisible();
    await sheet.getByLabel('Company').fill('Harper Maps');
    const createResp = page.waitForResponse((res) => res.url().includes(`/address-books/${friends.id}/contacts`) && res.request().method() === 'POST');
    await page.goBack();
    expect((await createResp).ok()).toBe(true);
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Added Quinn Harper to Contacts' }).last()).toBeVisible();
    await expect(reading).toContainText('Trail map');
  });
});

test('groups card fields by type and keeps matching addresses apart in search', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Friends');
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Ada', last_name: 'Lovelace', details: [
      { line: -1, kind: 'EMAIL', label: 'Home', value: 'ada@home.test' },
      { line: -1, kind: 'TEL', label: 'Mobile', value: '+1 555 0100' },
      { line: -1, kind: 'EMAIL', label: 'Work', value: 'ada@engines.test' },
      { line: -1, kind: 'URL', label: '', value: 'https://example.test/ada' },
      { line: -1, kind: 'TEL', label: 'Work', value: '+1 555 0199' },
    ],
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Ada Lovelace' }).click();
  // Every email, then every phone, then the website.
  await expect(page.locator('.contact-field dt')).toHaveText(['Email · Home', 'Email · Work', 'Phone · Mobile', 'Phone · Work', 'Website']);

  // Two matching addresses each get their own place on the second line.
  const search = await searchIn(page, 'contacts', 'ada');
  const hit = page.locator('.contacts-hits').getByRole('button', { name: /Ada Lovelace/ });
  await expect(hit).toBeVisible();
  await search.fill('test');
  await expect(hit.locator('.contacts-hit-separator')).toHaveCount(1);
  await expect(hit.locator('.contact-list-detail').first()).toHaveText('ada@home.test · ada@engines.test');
});

test('supports shared multi-selection, keyboard controls, stale-ETag bulk conflict, and reset rules', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const friends = await startingAddressBook(context, origin, 'Friends');
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  const ada = await post<{ id: string }>(context, origin, '/address-books/' + friends.id + '/contacts', { first_name: 'Ada', last_name: 'Lovelace' });
  await post(context, origin, '/address-books/' + friends.id + '/contacts', { first_name: 'Alan', last_name: 'Turing' });
  await post(context, origin, '/address-books/' + friends.id + '/contacts', { first_name: 'Grace', last_name: 'Hopper' });
  await post(context, origin, '/address-books/' + friends.id + '/contacts', { first_name: 'Hedy', last_name: 'Lamarr' });
  const group = await post<{ id: string; etag: string }>(context, origin, '/address-books/' + friends.id + '/groups', { name: 'Team' });
  await expect(await context.request.patch(origin + '/api/v1/contact-groups/' + group.id, {
    headers: { Origin: origin, 'If-Match': group.etag },
    data: { add_contact_ids: [ada.id] },
  })).toBeOK();
  // Add enough contacts so the list spans multiple pages and auto-loads on scroll.
  for (let i = 0; i < 52; i++) {
    await post(context, origin, '/address-books/' + friends.id + '/contacts', {
      first_name: 'Zoe', last_name: String(i).padStart(2, '0'),
    });
  }
  await post(context, origin, '/address-books/' + work.id + '/contacts', { first_name: 'Pat', last_name: 'Work' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  const rowOf = (name: string) => list.locator('li[data-contact-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });
  const btnOf = (name: string) => list.getByRole('button', { name, exact: true });
  const bulkBar = page.getByTestId('contacts-bulk-bar');
  const detailHeading = (name: string) => page.getByRole('region', { name: 'Contact details' }).getByRole('heading', { name, exact: true });

  await expect(btnOf('Ada Lovelace')).toBeVisible();
  await expect(list.getByRole('checkbox')).toHaveCount(0);

  // Single click selects and opens Ada; bulk bar stays hidden for 1 selected contact.
  await btnOf('Ada Lovelace').click();
  await expect(detailHeading('Ada Lovelace')).toBeVisible();
  await expect(rowOf('Ada Lovelace')).toHaveAttribute('data-selected', 'true');
  await expect(bulkBar).toHaveCount(0);

  // Ctrl/Cmd+click adds Grace without changing the open card; bulk bar appears at 2+.
  await btnOf('Grace Hopper').click({ modifiers: ['ControlOrMeta'] });
  await expect(detailHeading('Ada Lovelace')).toBeVisible();
  await expect(rowOf('Ada Lovelace')).toHaveAttribute('data-selected', 'true');
  await expect(rowOf('Grace Hopper')).toHaveAttribute('data-selected', 'true');
  await expect(bulkBar.getByRole('status')).toHaveText('2 selected');

  // Ctrl/Cmd+click again removes Grace and hides the bulk bar.
  await btnOf('Grace Hopper').click({ modifiers: ['ControlOrMeta'] });
  await expect(rowOf('Grace Hopper')).not.toHaveAttribute('data-selected', 'true');
  await expect(bulkBar).toHaveCount(0);

  // Shift+click selects contiguous range from anchor without changing the open card.
  await btnOf('Ada Lovelace').click();
  await btnOf('Hedy Lamarr').click({ modifiers: ['Shift'] });
  await expect(detailHeading('Ada Lovelace')).toBeVisible();
  await expect(bulkBar.getByRole('status')).toHaveText('4 selected');
  for (const name of ['Ada Lovelace', 'Alan Turing', 'Grace Hopper', 'Hedy Lamarr']) {
    await expect(rowOf(name)).toHaveAttribute('data-selected', 'true');
  }

  // Scrolling near the bottom auto-loads the next page without a manual button and keeps the selection intact.
  await expect(page.getByRole('button', { name: 'Load more Contacts' })).toHaveCount(0);
  // First simulate a transient failure on the next-page fetch to verify inline Try again without infinite retries.
  let failNextPage = true;
  let failedFetches = 0;
  await page.route('**/api/v1/address-books/' + friends.id + '/contacts?*', async (route) => {
    const url = route.request().url();
    if (failNextPage && url.includes('cursor=') && url.includes('direction=after')) {
      failedFetches++;
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"detail":"transient error"}' });
      return;
    }
    await route.continue();
  });
  const failedPageResp = page.waitForResponse((res) =>
    res.url().includes('/api/v1/address-books/' + friends.id + '/contacts?') &&
    res.url().includes('cursor=') &&
    res.status() === 500,
  );
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await failedPageResp;
  const tryAgain = list.getByRole('button', { name: 'Try again' });
  await expect(tryAgain).toBeVisible();
  expect(failedFetches).toBeLessThanOrEqual(2);
  failNextPage = false;
  const nextPageLoaded = page.waitForResponse((res) =>
    res.url().includes('/api/v1/address-books/' + friends.id + '/contacts?') &&
    res.url().includes('cursor=') &&
    res.status() === 200,
  );
  await tryAgain.click();
  await nextPageLoaded;
  await page.unroute('**/api/v1/address-books/' + friends.id + '/contacts?*');
  await expect(btnOf('Zoe 51')).toBeVisible();
  await expect(bulkBar.getByRole('status')).toHaveText('4 selected');
  // Scroll back to the top for the keyboard assertions below.
  await list.evaluate((el) => { el.scrollTop = 0; });
  await expect(btnOf('Ada Lovelace')).toBeVisible();

  // Keyboard: Escape closes an open menu first without clearing selection, then clears selection when no overlay is open.
  await bulkBar.getByRole('button', { name: 'More for selected contacts' }).click();
  await expect(page.getByRole('menuitem', { name: 'Select all' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitem', { name: 'Select all' })).toHaveCount(0);
  await expect(bulkBar.getByRole('status')).toHaveText('4 selected');
  await btnOf('Ada Lovelace').focus();
  await page.keyboard.press('Escape');
  await expect(bulkBar).toHaveCount(0);

  // Keyboard: Shift+ArrowDown extends range, x toggles focused row, Ctrl/Cmd+A selects all without browser text selection, Home/End jump.
  await btnOf('Ada Lovelace').click();
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(bulkBar.getByRole('status')).toHaveText('3 selected');
  await expect(detailHeading('Ada Lovelace')).toBeVisible();
  await page.keyboard.press('x');
  await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
  await expect(rowOf('Grace Hopper')).not.toHaveAttribute('data-selected', 'true');
  await page.keyboard.press('ControlOrMeta+a');
  await expect(bulkBar.getByRole('status')).toHaveText('56 selected');
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');
  await page.keyboard.press('Escape');
  await expect(bulkBar).toHaveCount(0);
  await btnOf('Ada Lovelace').focus();
  await page.keyboard.press('End');
  await expect(detailHeading('Zoe 51')).toBeVisible();
  await page.keyboard.press('Home');
  await expect(detailHeading('Ada Lovelace')).toBeVisible();

  // Selection clears on changing Contact Group, Address Book, sort, and search.
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await expect(bulkBar).toHaveCount(0);
  await page.getByRole('button', { name: 'Friends', exact: true }).click();
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
  await page.getByRole('button', { name: 'Work', exact: true }).click();
  await expect(bulkBar).toHaveCount(0);
  await page.getByRole('button', { name: 'Friends', exact: true }).click();
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
  const search = await searchIn(page, 'contacts', 'Ada');
  await expect(bulkBar).toHaveCount(0);
  await search.press('Escape');
  await expect(btnOf('Ada Lovelace')).toBeVisible();

  // Stale-contact ETag preservation on bulk Move: select Ada + Alan, update Ada via API, then run bulk Move.
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
  const adaURL = origin + '/api/v1/contacts/' + ada.id;
  const current = await context.request.get(adaURL);
  await expect(current).toBeOK();
  await expect(await context.request.patch(adaURL, {
    headers: { Origin: origin, 'If-Match': current.headers().etag! },
    data: { first_name: 'Ada Stale' },
  })).toBeOK();
  await bulkBar.getByRole('button', { name: 'Move to address book' }).click();
  const moveDialog = page.getByRole('dialog', { name: 'Move 2 Contacts' });
  await moveDialog.getByLabel('Destination Address Book').selectOption({ label: 'Work' });
  await moveDialog.getByRole('button', { name: 'Move Contacts', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('No Contacts were moved. Ada Lovelace:');
  await expect(page.getByRole('alert')).toContainText('Clear the selection and choose the current Contacts before trying again.');
});

test('opens selection-aware right-click menus on contacts and sidebar collections, with native escape hatch', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const friends = await startingAddressBook(context, origin, 'Friends');
  await post(context, origin, '/address-books', { name: 'Work' });
  await post(context, origin, '/address-books/' + friends.id + '/contacts', {
    first_name: 'Ada', last_name: 'Lovelace',
    details: [{ line: -1, kind: 'EMAIL', label: 'Work', value: 'ada@example.test' }],
  });
  await post(context, origin, '/address-books/' + friends.id + '/contacts', { first_name: 'Alan', last_name: 'Turing' });
  await post(context, origin, '/address-books/' + friends.id + '/contacts', { first_name: 'Grace', last_name: 'Hopper' });
  await post(context, origin, '/address-books/' + friends.id + '/groups', { name: 'Neighbors' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  const rowOf = (name: string) => list.locator('li[data-contact-id]', {
    has: page.locator('.contact-list-name', { hasText: new RegExp(`^${name}$`) }),
  });
  const btnOf = (name: string) => list.getByRole('button', { name, exact: true });
  const sidebar = page.getByTestId('pillar-sidebar');

  // Right-clicking an unselected contact selects only that contact (without opening it) and shows single-contact actions.
  await btnOf('Ada Lovelace').click({ button: 'right' });
  const singleMenu = page.getByRole('menu', { name: 'Actions for Ada Lovelace' });
  await expect(singleMenu).toBeVisible();
  await expect(rowOf('Ada Lovelace')).toHaveAttribute('data-selected', 'true');
  await expect(page.getByText('Select a contact')).toBeVisible();
  await expect(singleMenu.getByRole('menuitem')).toHaveText([
    'Edit',
    'Email',
    'Add to Tasks: New task',
    'Add to a task…',
    'Add to group…',
    'Move to address book…',
    'Copy to address book…',
    'Export vCard',
    'View raw vCard',
    'Move to Trash',
  ]);
  await singleMenu.getByRole('menuitem', { name: 'Edit' }).click();
  await expect(page.getByRole('form', { name: 'Edit contact' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Right-clicking an already-selected contact in a multi-selection keeps selection and shows batch actions.
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('contacts-bulk-bar').getByRole('status')).toHaveText('2 selected');
  await btnOf('Alan Turing').click({ button: 'right' });
  const batchMenu = page.getByRole('menu', { name: 'Actions for 2 selected contacts' });
  await expect(batchMenu).toBeVisible();
  await expect(batchMenu.getByRole('menuitem')).toHaveText([
    'Add to group…',
    'Move to address book…',
    'Copy to address book…',
    'Export vCard',
    'Merge…',
    'Move to Trash',
  ]);
  await batchMenu.getByRole('menuitem', { name: 'Copy to address book…' }).click();
  const copyDialog = page.getByRole('dialog', { name: 'Copy 2 Contacts' });
  await copyDialog.getByLabel('Destination Address Book').selectOption({ label: 'Work' });
  await copyDialog.getByRole('button', { name: 'Copy Contacts', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Copied 2 Contacts to Work.' })).toBeVisible();

  // Right-clicking an unselected contact replaces any existing multi-selection with that single contact.
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('contacts-bulk-bar').getByRole('status')).toHaveText('2 selected');
  await btnOf('Grace Hopper').click({ button: 'right' });
  await expect(page.getByRole('menu', { name: 'Actions for Grace Hopper' })).toBeVisible();
  await expect(rowOf('Grace Hopper')).toHaveAttribute('data-selected', 'true');
  await expect(rowOf('Ada Lovelace')).not.toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('contacts-bulk-bar')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Right-clicking a sidebar Address Book opens the same actions as its ⋯ menu.
  await sidebar.getByRole('button', { name: 'Friends', exact: true }).click({ button: 'right' });
  const bookMenu = page.getByRole('menu', { name: 'More actions for Friends' });
  await expect(bookMenu).toBeVisible();
  await expect(bookMenu.getByRole('menuitem', { name: 'Rename…' })).toBeVisible();
  await expect(bookMenu.getByRole('menuitemcheckbox', { name: 'Show Friends to DAV clients' })).toBeVisible();
  await expect(bookMenu.getByRole('menuitem', { name: 'Export as vCard' })).toBeVisible();
  await expect(bookMenu.getByRole('menuitem', { name: 'Move to Trash…' })).toBeVisible();
  await bookMenu.getByRole('menuitem', { name: 'Rename…' }).click();
  const renameBook = page.getByRole('dialog', { name: 'Rename address book' });
  await renameBook.getByLabel('Name').fill('Close Friends');
  await renameBook.getByRole('button', { name: 'Save name' }).click();
  await expect(sidebar.getByRole('button', { name: 'Close Friends', exact: true })).toBeVisible();

  // Right-clicking a sidebar Contact Group opens the same actions as its ⋯ menu.
  await sidebar.getByRole('button', { name: 'Neighbors', exact: true }).click({ button: 'right' });
  const groupMenu = page.getByRole('menu', { name: 'More actions for Neighbors' });
  await expect(groupMenu).toBeVisible();
  await expect(groupMenu.getByRole('menuitem')).toHaveText(['Email group', 'Add members…', 'Rename…', 'Delete permanently…']);
  await groupMenu.getByRole('menuitem', { name: 'Rename…' }).click();
  const renameGroup = page.getByRole('dialog', { name: 'Rename group' });
  await renameGroup.getByLabel('Group name').fill('Local Team');
  await renameGroup.getByRole('button', { name: 'Save name' }).click();
  await expect(sidebar.getByRole('button', { name: 'Local Team', exact: true })).toBeVisible();

  // Shift+right-click keeps the browser's native menu on rows, Address Books, and Contact Groups.
  for (const target of [
    btnOf('Ada Lovelace'),
    sidebar.getByRole('button', { name: 'Close Friends', exact: true }),
    sidebar.getByRole('button', { name: 'Local Team', exact: true }),
  ]) {
    const prevented = await target.evaluate((el) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true, button: 2 });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(prevented).toBe(false);
    await expect(page.getByRole('menu')).toHaveCount(0);
  }

  // Right-clicking an editable text input keeps the browser's native menu.
  const searchInput = page.getByTestId('header-search-input');
  const inputPrevented = await searchInput.evaluate((el) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(inputPrevented).toBe(false);
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test.describe('touch multi-select on phone', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('enters multi-select mode on long-press, cancels on scroll, toggles on tap, and exits via Done', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    const book = await startingAddressBook(context, origin, 'Friends');
    for (const first_name of ['Ada', 'Bravo', 'Charlie']) {
      await post(context, origin, '/address-books/' + book.id + '/contacts', { first_name });
    }

    await page.goto('/contacts');
    const list = page.locator('.contacts-list-scroll');
    const rowOf = (name: string) => list.locator('li[data-contact-id]', {
      has: page.getByRole('button', { name, exact: true }),
    });
    const bulkBar = page.getByTestId('contacts-bulk-bar');
    const cdp = await context.newCDPSession(page);

    await expect(list.getByRole('button', { name: 'Ada', exact: true })).toBeVisible();

    // Dragging cancels long-press and selects nothing.
    const adaBox = (await rowOf('Ada').getByRole('button').boundingBox())!;
    const adaPoint = { x: adaBox.x + adaBox.width / 2, y: adaBox.y + adaBox.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [adaPoint] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: adaPoint.x, y: adaPoint.y - 40 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(bulkBar).toHaveCount(0);
    await expect(rowOf('Ada')).not.toHaveAttribute('data-selected', 'true');

    // Long-press enters touch multi-select mode with "1 selected · Done" without opening the card.
    const freshBox = (await rowOf('Ada').getByRole('button').boundingBox())!;
    const freshPoint = { x: freshBox.x + freshBox.width / 2, y: freshBox.y + freshBox.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [freshPoint] });
    await expect(bulkBar.getByRole('status')).toHaveText('1 selected');
    await expect(bulkBar.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(rowOf('Ada')).toHaveAttribute('data-selected', 'true');
    await expect(page.getByRole('region', { name: 'Contact details' })).toBeHidden();

    // Tapping another contact toggles it on/off without opening it.
    await rowOf('Bravo').getByRole('button').tap();
    await expect(bulkBar.getByRole('status')).toHaveText('2 selected');
    await expect(rowOf('Bravo')).toHaveAttribute('data-selected', 'true');
    await expect(page.getByRole('region', { name: 'Contact details' })).toBeHidden();

    await rowOf('Bravo').getByRole('button').tap();
    await expect(bulkBar.getByRole('status')).toHaveText('1 selected');
    await expect(rowOf('Bravo')).not.toHaveAttribute('data-selected', 'true');

    // Done leaves multi-select mode and clears selection.
    await bulkBar.getByRole('button', { name: 'Done', exact: true }).tap();
    await expect(bulkBar).toHaveCount(0);
    await expect(rowOf('Ada')).not.toHaveAttribute('data-selected', 'true');
  });
});

async function expectContactDropState(page: Page, source: Locator, target: Locator, expected: 'true' | 'invalid' | null) {
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  try {
    await source.dispatchEvent('dragstart', { dataTransfer: transfer });
    await expect(source).toHaveAttribute('data-dragging', 'true');
    await target.dispatchEvent('dragover', { dataTransfer: transfer });
    if (expected === null) {
      await expect(target).not.toHaveAttribute('data-drop');
    } else {
      await expect(target).toHaveAttribute('data-drop', expected);
    }
    await target.dispatchEvent('dragleave', { dataTransfer: transfer });
    await source.dispatchEvent('dragend', { dataTransfer: transfer });
    await expect(source).not.toHaveAttribute('data-dragging');
    await expect(target).not.toHaveAttribute('data-drop');
  } finally {
    await transfer.dispose();
  }
}

test('drags single and multi-selected contacts onto Contact Groups and refuses cross-book drops', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const personal = await startingAddressBook(context, origin, 'Personal');
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  for (const [first_name, last_name] of [
    ['Ada', 'Lovelace'],
    ['Alan', 'Turing'],
    ['Grace', 'Hopper'],
    ['Hedy', 'Lamarr'],
  ]) {
    await post(context, origin, '/address-books/' + personal.id + '/contacts', { first_name, last_name });
  }
  await post(context, origin, '/address-books/' + work.id + '/contacts', { first_name: 'Pat', last_name: 'Smith' });
  await post(context, origin, '/address-books/' + personal.id + '/groups', { name: 'Neighbors' });
  await post(context, origin, '/address-books/' + personal.id + '/groups', { name: 'VIPs' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');

  const list = page.locator('.contacts-list-scroll');
  const sidebar = page.getByTestId('pillar-sidebar');
  const rowOf = (name: string) => list.locator('li[data-contact-id]', {
    has: page.locator('.contact-list-name', { hasText: new RegExp(`^${name}$`) }),
  });
  const btnOf = (name: string) => list.getByRole('button', { name, exact: true });
  const bookRow = (name: string) => sidebar.locator('.contacts-nav-row[data-book-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });
  const groupRow = (name: string) => sidebar.locator('.contacts-nav-row[data-group-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });

  await expect(btnOf('Ada Lovelace')).toBeVisible();
  await expect(groupRow('Neighbors')).toBeVisible();

  // Valid same-book group lights up as valid; own Address Book stays non-droppable.
  await expectContactDropState(page, rowOf('Ada Lovelace'), groupRow('Neighbors'), 'true');
  await expectContactDropState(page, rowOf('Ada Lovelace'), bookRow('Personal'), null);

  // Dragging a single unselected contact onto a Contact Group adds it.
  await rowOf('Ada Lovelace').dragTo(groupRow('Neighbors'));
  await expect(page.getByTestId('toast').filter({ hasText: 'Added 1 contact to Neighbors' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Neighbors', exact: true })).toHaveAccessibleDescription('1 member');

  // Viewing that group shows the added contact, and dropping onto the active group is a no-op.
  await sidebar.getByRole('button', { name: 'Neighbors', exact: true }).click();
  await expect(btnOf('Ada Lovelace')).toBeVisible();
  await expect(btnOf('Alan Turing')).toHaveCount(0);
  await expectContactDropState(page, rowOf('Ada Lovelace'), groupRow('Neighbors'), null);

  // Dragging a selected contact from a multi-selection adds all selected contacts to the group.
  await sidebar.getByRole('button', { name: 'Personal', exact: true }).click();
  await btnOf('Alan Turing').click();
  await btnOf('Grace Hopper').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('contacts-bulk-bar').getByRole('status')).toHaveText('2 selected');
  await rowOf('Alan Turing').dragTo(groupRow('Neighbors'));
  await expect(page.getByTestId('toast').filter({ hasText: 'Added 2 contacts to Neighbors' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Neighbors', exact: true })).toHaveAccessibleDescription('3 members');
  await expect(page.getByTestId('contacts-bulk-bar')).toHaveCount(0);

  // Dragging an unselected row while other rows are selected drags only that unselected contact.
  await btnOf('Ada Lovelace').click();
  await btnOf('Alan Turing').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('contacts-bulk-bar').getByRole('status')).toHaveText('2 selected');
  await rowOf('Hedy Lamarr').dragTo(groupRow('VIPs'));
  await expect(page.getByTestId('toast').filter({ hasText: 'Added 1 contact to VIPs' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'VIPs', exact: true })).toHaveAccessibleDescription('1 member');
  await sidebar.getByRole('button', { name: 'VIPs', exact: true }).click();
  await expect(btnOf('Hedy Lamarr')).toBeVisible();
  await expect(btnOf('Ada Lovelace')).toHaveCount(0);
  await expect(btnOf('Alan Turing')).toHaveCount(0);

  // Dragging a contact from another Address Book (via All Address Books search) onto a Contact Group is refused with a short explanation.
  await sidebar.getByRole('button', { name: 'Personal', exact: true }).click();
  const search = await searchIn(page, 'contacts', 'Pat');
  const contactsSearch = page.getByRole('search', { name: 'Search Contacts' });
  await contactsSearch.getByLabel('Address Book').selectOption({ label: 'All Address Books' });
  const patHit = contactsSearch.locator('li[data-contact-id]', {
    has: page.getByRole('button', { name: /Pat Smith/ }),
  });
  await expect(patHit).toBeVisible();
  await expectContactDropState(page, patHit, groupRow('Neighbors'), 'invalid');
  await patHit.dragTo(groupRow('Neighbors'));
  await expect(page.getByTestId('toast').filter({ hasText: "Can't add to Neighbors" })).toContainText('Groups only hold contacts from Personal.');
  await expect(sidebar.getByRole('button', { name: 'Neighbors', exact: true })).toHaveAccessibleDescription('3 members');

  // Dragging that same search hit from Work onto Personal opens Copy/Move and fetches its ETag cleanly.
  await expectContactDropState(page, patHit, bookRow('Personal'), 'true');
  await patHit.dragTo(bookRow('Personal'));
  const searchTransfer = page.getByTestId('contact-drop-transfer-dialog');
  await expect(searchTransfer).toBeVisible();
  await expect(searchTransfer).toContainText('Copy or move to Personal?');
  await expect(searchTransfer.getByRole('button', { name: 'Copy', exact: true })).toBeEnabled();
  await searchTransfer.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Copied 1 Contact to Personal.' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Personal', exact: true })).toHaveAccessibleDescription('5 contacts');
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAccessibleDescription('1 contact');
  await search.press('Escape');
});

test('drags contacts onto another writable Address Book for Copy or Move with version checks and read-only guards', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const personal = await startingAddressBook(context, origin, 'Personal');
  await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });
  const directory = await post<{ id: string }>(context, origin, '/address-books', { name: 'Directory' });

  const personalCards = '/address-books/' + personal.id + '/contacts';
  await post(context, origin, personalCards, { first_name: 'Ada', last_name: 'Lovelace' });
  const alan = await post<{ id: string }>(context, origin, personalCards, { first_name: 'Alan', last_name: 'Turing' });
  await post(context, origin, personalCards, { first_name: 'Grace', last_name: 'Hopper' });
  await post(context, origin, '/address-books/' + directory.id + '/contacts', { first_name: 'Sam', last_name: 'Reader' });
  await post(context, origin, '/address-books/' + directory.id + '/groups', { name: 'Staff' });

  // Mark Directory as read-only directly in SQLite so both UI and server enforce read-only rules.
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    database.prepare('UPDATE address_books SET read_only = TRUE WHERE id = ?').run(directory.id);
    database.exec('COMMIT');
  } finally {
    database.close();
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');

  const list = page.locator('.contacts-list-scroll');
  const sidebar = page.getByTestId('pillar-sidebar');
  const rowOf = (name: string) => list.locator('li[data-contact-id]', {
    has: page.locator('.contact-list-name', { hasText: new RegExp(`^${name}$`) }),
  });
  const btnOf = (name: string) => list.getByRole('button', { name, exact: true });
  const bookRow = (name: string) => sidebar.locator('.contacts-nav-row[data-book-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });
  const groupRow = (name: string) => sidebar.locator('.contacts-nav-row[data-group-id]', {
    has: page.getByRole('button', { name, exact: true }),
  });

  await expect(btnOf('Ada Lovelace')).toBeVisible();
  await expect(bookRow('Directory · Read only')).toBeVisible();

  // Dropping onto the contacts' own Address Book is ignored (no highlight, no dialog).
  await expectContactDropState(page, rowOf('Ada Lovelace'), bookRow('Personal'), null);
  await rowOf('Ada Lovelace').dragTo(bookRow('Personal'));
  await expect(page.getByTestId('contact-drop-transfer-dialog')).toHaveCount(0);

  // Dropping onto a read-only Address Book shows invalid state and refuses with an explanation.
  await expectContactDropState(page, rowOf('Ada Lovelace'), bookRow('Directory · Read only'), 'invalid');
  await rowOf('Ada Lovelace').dragTo(bookRow('Directory · Read only'));
  await expect(page.getByTestId('contact-drop-transfer-dialog')).toHaveCount(0);
  await expect(page.getByTestId('toast').filter({ hasText: 'Directory is read only' })).toContainText("can't be copied or moved into a read-only address book");
  await expect(sidebar.getByRole('button', { name: 'Directory · Read only', exact: true })).toHaveAccessibleDescription('1 contact');

  // Dropping onto another writable Address Book opens Copy or Move (focusing the safer Copy button); Escape cancels without changing anything.
  await expectContactDropState(page, rowOf('Ada Lovelace'), bookRow('Work'), 'true');
  await rowOf('Ada Lovelace').dragTo(bookRow('Work'));
  const dialog = page.getByTestId('contact-drop-transfer-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Copy or move to Work?');
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Move', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAccessibleDescription('0 contacts');

  // Choosing Copy keeps the original in Personal and creates a copy in Work.
  await rowOf('Ada Lovelace').dragTo(bookRow('Work'));
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Copied 1 Contact to Work.' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Personal', exact: true })).toHaveAccessibleDescription('3 contacts');
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAccessibleDescription('1 contact');

  // Version check (412): select Alan + Grace, modify Alan via API, drag onto Work and choose Move.
  await btnOf('Alan Turing').click();
  await btnOf('Grace Hopper').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('contacts-bulk-bar').getByRole('status')).toHaveText('2 selected');
  const alanURL = origin + '/api/v1/contacts/' + alan.id;
  const current = await context.request.get(alanURL);
  await expect(current).toBeOK();
  await expect(await context.request.patch(alanURL, {
    headers: { Origin: origin, 'If-Match': current.headers().etag! },
    data: { first_name: 'Alan Updated' },
  })).toBeOK();

  const listRegion = page.getByRole('region', { name: 'Contact list' });
  const alanRow = list.locator(`li[data-contact-id="${alan.id}"]`);
  await expect(alanRow).toContainText('Alan Updated Turing');
  await expect(alanRow).toHaveAttribute('draggable', 'true');
  await alanRow.dragTo(bookRow('Work'));
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('2 Contacts');
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(listRegion.getByRole('alert')).toContainText('No Contacts were moved. Alan Turing:');
  await expect(listRegion.getByRole('alert')).toContainText('Clear the selection and choose the current Contacts before trying again.');
  await expect(sidebar.getByRole('button', { name: 'Personal', exact: true })).toHaveAccessibleDescription('3 contacts');
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAccessibleDescription('1 contact');

  // Re-selecting the refreshed rows and dragging onto Work -> Move succeeds.
  await page.getByTestId('contacts-bulk-bar').getByRole('button', { name: 'Clear selection' }).click();
  await expect(btnOf('Alan Updated Turing')).toBeVisible();
  await btnOf('Alan Updated Turing').click();
  await btnOf('Grace Hopper').click({ modifiers: ['ControlOrMeta'] });
  await rowOf('Alan Updated Turing').dragTo(bookRow('Work'));
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Moved 2 Contacts to Work.' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Personal', exact: true })).toHaveAccessibleDescription('1 contact');
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAccessibleDescription('3 contacts');

  // Read-only source Address Book: dropping onto its own group is refused, while dropping onto a writable book offers Copy only.
  await sidebar.getByRole('button', { name: 'Directory · Read only', exact: true }).click();
  await expect(btnOf('Sam Reader')).toBeVisible();
  await expect(groupRow('Staff')).toBeVisible();
  await expectContactDropState(page, rowOf('Sam Reader'), groupRow('Staff'), 'invalid');
  await rowOf('Sam Reader').dragTo(groupRow('Staff'));
  await expect(page.getByTestId('toast').filter({ hasText: "can't change groups in a read-only address book" })).toContainText('Directory is read only');
  await expect(sidebar.getByRole('button', { name: 'Staff', exact: true })).toHaveAccessibleDescription('0 members');

  await expectContactDropState(page, rowOf('Sam Reader'), bookRow('Work'), 'true');
  await rowOf('Sam Reader').dragTo(bookRow('Work'));
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Copy to Work?');
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Move', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Copied 1 Contact to Work.' })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Directory · Read only', exact: true })).toHaveAccessibleDescription('1 contact');
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAccessibleDescription('4 contacts');
});
test('scrubs A–Z + # rail on desktop and phone past page 1, loads bidirectionally, and works across Surface styles', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Directory');
  // Seed 65 contacts so M, N, and O live past page 1 (50 rows).
  for (let i = 0; i < 48; i++) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Alice', last_name: String(i).padStart(2, '0'),
    });
  }
  for (let i = 0; i < 5; i++) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Mia', last_name: String(i).padStart(2, '0'),
    });
  }
  for (let i = 0; i < 5; i++) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Noah', last_name: String(i).padStart(2, '0'),
    });
  }
  for (let i = 0; i < 5; i++) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Owen', last_name: String(i).padStart(2, '0'),
    });
  }
  await post(context, origin, '/address-books/' + book.id + '/contacts', {
    first_name: 'Zara', last_name: 'Last',
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const list = page.locator('.contacts-list-scroll');
  const rail = page.getByRole('navigation', { name: 'Jump to letter' });
  await expect(rail).toBeVisible();
  await expect(rail.getByRole('button')).toHaveCount(27);
  await expect(rail.locator('button[tabindex="0"]')).toHaveCount(1);
  // Desktop hides native vertical scrollbar on the list container while keeping wheel/trackpad scrolling.
  expect(await list.evaluate((el) => getComputedStyle(el).scrollbarWidth)).toBe('none');

  // Press and drag from A down to N: floating callout appears and jumps straight to Noah past page 1.
  const aBox = (await rail.getByRole('button', { name: 'A', exact: true }).boundingBox())!;
  const nBox = (await rail.getByRole('button', { name: 'N', exact: true }).boundingBox())!;
  const callout = page.getByTestId('contacts-letter-callout');
  await page.mouse.move(aBox.x + aBox.width / 2, aBox.y + aBox.height / 2);
  await page.mouse.down();
  await expect(callout).toHaveText('A');
  const jumpResp = page.waitForResponse((res) =>
    res.url().includes('/api/v1/address-books/' + book.id + '/contacts?') &&
    res.url().includes('direction=after') &&
    res.url().includes('cursor=') &&
    res.status() === 200,
  );
  await page.mouse.move(nBox.x + nBox.width / 2, nBox.y + nBox.height / 2, { steps: 6 });
  await expect(callout).toHaveText('N');
  await page.mouse.up();
  await expect(callout).toHaveCount(0);
  await jumpResp;
  await expect(list.getByRole('button', { name: 'Noah 00', exact: true })).toBeVisible();

  // After landing on N, scrolling up auto-loads M (direction=before) and scrolling down reaches O seamlessly.
  const beforeResp = page.waitForResponse((res) =>
    res.url().includes('/api/v1/address-books/' + book.id + '/contacts?') &&
    res.url().includes('direction=before') &&
    res.status() === 200,
  ).catch(() => null);
  await list.evaluate((el) => { el.scrollTop = Math.max(0, el.scrollTop - 280); });
  await beforeResp;
  await expect(list.getByRole('button', { name: 'Mia 04', exact: true })).toBeVisible();
  await list.evaluate((el) => { el.scrollTop = el.scrollTop + 620; });
  await expect(list.getByRole('button', { name: 'Owen 00', exact: true })).toBeVisible();

  // Keyboard roving tabindex steps across populated letters only (A -> M -> N -> O -> Z).
  const firstTabStop = rail.locator('button[tabindex="0"]');
  await firstTabStop.focus();
  await page.keyboard.press('Home');
  await expect(rail.getByRole('button', { name: 'A', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(rail.getByRole('button', { name: 'M', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(rail.getByRole('button', { name: 'N', exact: true })).toBeFocused();
  await page.keyboard.press('End');
  await expect(rail.getByRole('button', { name: 'Z', exact: true })).toBeFocused();

  // Verify the rail and callout style cleanly across all 3 Surface styles in Light and Dark modes.
  for (const theme of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(({ theme, surface }) => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.dataset.surface = surface;
      }, { theme, surface });
      await expect(rail).toBeVisible();
      const box = (await rail.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(18);
      expect(box.height).toBeGreaterThan(200);
    }
  }

  // Phone viewport: compact dots on short screen, zero horizontal overflow, scrub to N works.
  await page.setViewportSize({ width: 390, height: 520 });
  await page.goto('/contacts');
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute('data-compact', 'true');
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth)).toBe(true);
  const phoneNBox = (await rail.getByRole('button', { name: 'N', exact: true }).boundingBox())!;
  await page.mouse.move(phoneNBox.x + phoneNBox.width / 2, phoneNBox.y + phoneNBox.height / 2);
  await page.mouse.down();
  await expect(callout).toHaveText('N');
  await page.mouse.up();
  await expect(list.getByRole('button', { name: 'Noah 00', exact: true })).toBeVisible();
});

test('auto-loads Contact search results on scroll with no Load more matches button', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await startingAddressBook(context, origin, 'Team');
  // Seed 60 contacts sharing a search term so search results span multiple pages (default limit 50).
  for (let i = 0; i < 60; i++) {
    await post(context, origin, '/address-books/' + book.id + '/contacts', {
      first_name: 'Match', last_name: String(i).padStart(2, '0'),
    });
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts?q=Match');
  const search = page.getByRole('search', { name: 'Search Contacts' });
  await expect(search.getByRole('status').first()).toHaveText('60 matching contacts');
  await expect(page.getByRole('button', { name: 'Load more matches' })).toHaveCount(0);

  const hits = search.locator('.contacts-hits');
  const nextPage = page.waitForResponse((res) =>
    res.url().includes('/api/v1/contacts/search?') &&
    res.url().includes('cursor=') &&
    res.status() === 200,
  );
  await hits.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await nextPage;
  await expect(hits.locator('li[data-contact-id]')).toHaveCount(60);
  await expect(page.getByRole('button', { name: 'Load more matches' })).toHaveCount(0);
});

test('follows selected contact from universal search and cold deep links across books, groups, and pages', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const personal = await startingAddressBook(context, origin, 'Personal');
  const work = await post<{ id: string }>(context, origin, '/address-books', { name: 'Work' });

  const ada = await post<{ id: string }>(context, origin, '/address-books/' + personal.id + '/contacts', {
    first_name: 'Ada', last_name: 'Lovelace',
  });
  await post(context, origin, '/address-books/' + personal.id + '/contacts', {
    first_name: 'Grace', last_name: 'Hopper',
  });
  const group = await post<{ id: string; etag: string }>(context, origin, '/address-books/' + personal.id + '/groups', { name: 'Team' });
  await expect(await context.request.patch(origin + '/api/v1/contact-groups/' + group.id, {
    headers: { Origin: origin, 'If-Match': group.etag },
    data: { add_contact_ids: [ada.id] },
  })).toBeOK();

  // Seed Work with >50 contacts so Target Zebra lives past page 1.
  const alphaFirst = await post<{ id: string }>(context, origin, '/address-books/' + work.id + '/contacts', {
    first_name: 'Aaron', last_name: 'First',
  });
  for (let i = 0; i < 54; i++) {
    await post(context, origin, '/address-books/' + work.id + '/contacts', {
      first_name: 'Alpha', last_name: String(i).padStart(2, '0'),
    });
  }
  const targetZebra = await post<{ id: string }>(context, origin, '/address-books/' + work.id + '/contacts', {
    first_name: 'Target', last_name: 'Zebra',
  });
  const ghostContact = await post<{ id: string }>(context, origin, '/address-books/' + work.id + '/contacts', {
    first_name: 'Ghost', last_name: 'Vanished',
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');
  const sidebar = page.getByRole('complementary', { name: 'Contacts sidebar' });
  const list = page.locator('.contacts-list-scroll');
  const detailRegion = page.getByRole('region', { name: 'Contact details' });

  // Open Team group in Personal; normal row click inside the group must NOT clear the group filter.
  await sidebar.getByRole('button', { name: 'Team', exact: true }).click();
  await expect(sidebar.getByRole('button', { name: 'Team', exact: true })).toHaveAttribute('aria-current', 'true');
  await list.getByRole('button', { name: 'Ada Lovelace', exact: true }).click();
  await expect(detailRegion.getByRole('heading', { name: 'Ada Lovelace', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Team', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(list.locator('li[data-contact-id="' + ada.id + '"]')).toHaveAttribute('data-selected', 'true');

  // Open Workspace Header universal search and select Target Zebra (in Work, past page 1).
  const headerSearch = page.getByRole('search', { name: 'Workspace search' }).getByRole('combobox', { name: 'Search' });
  await headerSearch.click();
  await headerSearch.fill('Target Zebra');
  const searchOption = page.getByRole('option', { name: /Target Zebra/ });
  await expect(searchOption).toBeVisible();
  await searchOption.click();

  // Detail opens, App Drawer switches to Work and clears Team, list jumps past page 1, row is visible below pinned header, selected, and URL strips reveal & q.
  await expect(detailRegion.getByRole('heading', { name: 'Target Zebra', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(sidebar.getByRole('button', { name: 'Team', exact: true })).toHaveCount(0);
  const zebraBtn = list.getByRole('button', { name: 'Target Zebra', exact: true });
  await expect(zebraBtn).toBeVisible();
  await expect(zebraBtn).toHaveAttribute('aria-current', 'true');
  const zebraRow = list.locator('li[data-contact-id="' + targetZebra.id + '"]');
  await expect(zebraRow).toHaveAttribute('data-selected', 'true');
  await expect(zebraRow).toHaveAttribute('data-revealed', 'true');
  await expect.poll(() => new URL(page.url()).search).toBe('?contact=' + targetZebra.id);

  // Confirm Target Zebra is cleanly inside the scroll viewport and clear of the 28px pinned letter header.
  const listBox = (await list.boundingBox())!;
  const zebraBox = (await zebraBtn.boundingBox())!;
  expect(zebraBox.y).toBeGreaterThanOrEqual(listBox.y + 28 - 1);
  expect(zebraBox.y + zebraBox.height).toBeLessThanOrEqual(listBox.y + listBox.height + 1);
  // Temporary arrival highlight clears cleanly after settling.
  await expect(zebraRow).not.toHaveAttribute('data-revealed', 'true');

  // Universal search to another contact in the SAME book overrides the previous selection cleanly.
  await headerSearch.click();
  await headerSearch.fill('Aaron First');
  await page.getByRole('option', { name: /Aaron First/ }).click();
  await expect(detailRegion.getByRole('heading', { name: 'Aaron First', exact: true })).toBeVisible();
  await expect(list.locator('li[data-contact-id="' + alphaFirst.id + '"]')).toHaveAttribute('data-selected', 'true');
  await expect(list.locator('li[data-selected="true"]')).toHaveCount(1);
  await expect(page.getByTestId('contacts-bulk-bar')).toHaveCount(0);

  // An in-app universal search whose contact GET returns 404 strips reveal and leaves Personal -> Team untouched.
  await sidebar.getByRole('button', { name: 'Personal', exact: true }).click();
  await sidebar.getByRole('button', { name: 'Team', exact: true }).click();
  await expect(sidebar.getByRole('button', { name: 'Team', exact: true })).toHaveAttribute('aria-current', 'true');
  await page.route('**/api/v1/contacts/' + ghostContact.id, async (route) => {
    await route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"Contact not found","code":"not_found"}' });
  });
  await headerSearch.click();
  await headerSearch.fill('Ghost Vanished');
  await page.getByRole('option', { name: /Ghost Vanished/ }).click();
  await expect.poll(() => new URL(page.url()).searchParams.has('reveal')).toBe(false);
  await expect(sidebar.getByRole('button', { name: 'Team', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('alert')).toBeVisible();
  await page.unroute('**/api/v1/contacts/' + ghostContact.id);

  // Cold deep link directly to /contacts?contact=<id> (without reveal=1) jumps past page 1 and selects the contact.
  await page.goto('/contacts?contact=' + targetZebra.id);
  await expect(detailRegion.getByRole('heading', { name: 'Target Zebra', exact: true })).toBeVisible();
  await expect(sidebar.getByRole('button', { name: 'Work', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(list.getByRole('button', { name: 'Target Zebra', exact: true })).toBeVisible();
  await expect(list.locator('li[data-contact-id="' + targetZebra.id + '"]')).toHaveAttribute('data-selected', 'true');

  // On a phone viewport, opening a contact past page 1 via deep link keeps the full-screen card at scrollY=0,
  // and tapping Back reveals the contact scrolled into view in the list.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/contacts?contact=' + targetZebra.id + '&reveal=1');
  await expect(detailRegion.getByRole('heading', { name: 'Target Zebra', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.getByRole('button', { name: 'Back to Contacts', exact: true }).click();
  await expect(list.getByRole('button', { name: 'Target Zebra', exact: true })).toBeInViewport();
});

test('returns keyboard focus to the Address Book menu trigger after dismissing Rename and Delete dialogs', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/contacts');

  // Menu-opened Dialog and ConfirmDialog (whose triggering menu item unmounts as the menu closes) return focus to the menu trigger.
  const bookMenuBtn = page.getByRole('button', { name: 'More actions for Contacts', exact: true });
  await expect(bookMenuBtn).toBeVisible();
  await bookMenuBtn.click();
  await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
  const renameDialog = page.getByTestId('address-book-dialog');
  await expect(renameDialog).toBeVisible();
  await expect(renameDialog.getByLabel('Name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(renameDialog).toHaveCount(0);
  await expect(bookMenuBtn).toBeFocused();

  await bookMenuBtn.click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  const deleteBookDialog = page.getByTestId('delete-address-book');
  await expect(deleteBookDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(deleteBookDialog).toHaveCount(0);
  await expect(bookMenuBtn).toBeFocused();
});
