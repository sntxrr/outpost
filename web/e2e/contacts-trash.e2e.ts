import { admin, expect, post, searchIn, test } from './instance';

test.use({ preSeedAdmin: true });

test('moves Contacts to Trash, previews details and former groups in two-pane Trash, searches in:trash, restores with groups, permanently deletes, and empties Trash', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Friends' });
  const ada = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engines',
    details: [
      { line: -1, kind: 'EMAIL', label: 'work', value: 'ada@example.test' },
      { line: -1, kind: 'TEL', label: 'mobile', value: '+1-555-0101' },
      { line: -1, kind: 'NOTE', label: '', value: 'Restorable trash test note' },
    ],
  });
  const grace = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Grace',
    last_name: 'Hopper',
    organization: 'US Navy',
  });
  const alan = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Alan',
    last_name: 'Turing',
  });
  const group = await post<{ id: string }>(context, origin, `/address-books/${book.id}/groups`, {
    name: 'Pioneers',
  });
  const groupResp = await context.request.get(`${origin}/api/v1/contact-groups/${group.id}`);
  await expect(groupResp).toBeOK();
  await expect(await context.request.patch(`${origin}/api/v1/contact-groups/${group.id}`, {
    headers: { Origin: origin, 'If-Match': groupResp.headers().etag! },
    data: { add_contact_ids: [ada.id] },
  })).toBeOK();

  const clientErrors: string[] = [];
  page.on('response', (response) => {
    if (response.status() >= 400 && response.status() < 500) {
      clientErrors.push(`${response.status()} ${response.url()}`);
    }
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/contacts');
  await page.getByRole('button', { name: 'Friends', exact: true }).click();

  // Delete Ada, Grace, and Alan -> all move immediately to Trash.
  for (const fullName of ['Ada Lovelace', 'Grace Hopper', 'Alan Turing']) {
    await page.locator('.contacts-list-scroll').getByRole('button', { name: fullName }).click();
    await page.getByRole('button', { name: 'Actions for this contact' }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await expect(page.getByTestId('toast').filter({ hasText: `Moved "${fullName}" to Trash` })).toBeVisible();
  }

  // Normal search hides trashed contacts; in:trash search finds Ada.
  await searchIn(page, 'contacts', 'Ada');
  await expect(page.getByText('No contacts match')).toBeVisible();
  await searchIn(page, 'contacts', 'in:trash Ada');
  await expect(page.locator('.contacts-hits')).toContainText('Ada Lovelace');
  await expect(page.locator('.contacts-hits')).toContainText('In Trash');

  // Clicking the in:trash hit opens two-pane Contacts Trash with Ada's read-only preview.
  await page.locator('.contacts-hits').getByRole('button', { name: /Ada Lovelace/ }).click();
  await expect(page.getByTestId('contacts-trash-list')).toBeVisible();
  const detail = page.getByTestId('contacts-trash-detail');
  await expect(detail).toContainText('Ada Lovelace');
  await expect(detail).toContainText('ada@example.test');
  await expect(detail).toContainText('Restorable trash test note');
  await expect(detail).toContainText('Pioneers');

  // Restore Ada -> returns to Friends AND regains Pioneers group membership!
  await page.getByTestId('contacts-trash-restore').click();
  await expect(page.getByTestId(`contacts-trash-row-${ada.id}`)).toHaveCount(0);

  // Select Grace and permanently delete with confirmation.
  await page.getByTestId(`contacts-trash-row-${grace.id}`).getByRole('button').click();
  await expect(detail).toContainText('Grace Hopper');
  await page.getByTestId('contacts-trash-delete-permanent').click();
  const delConfirm = page.getByTestId('contacts-trash-delete-confirm');
  await expect(delConfirm).toBeVisible();
  await delConfirm.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByTestId(`contacts-trash-row-${grace.id}`)).toHaveCount(0);

  // Empty Trash clears Alan Turing.
  await page.getByTestId('contacts-empty-trash').click();
  const emptyConfirm = page.getByTestId('contacts-empty-trash-confirm');
  await expect(emptyConfirm).toBeVisible();
  await emptyConfirm.getByRole('button', { name: 'Empty Trash', exact: true }).click();
  await expect(page.getByTestId('contacts-trash-empty')).toBeVisible();

  // Go back to Friends and verify Ada Lovelace + Pioneers group membership were restored!
  await page.getByRole('button', { name: 'Friends', exact: true }).click();
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Ada Lovelace' }).click();
  await expect(page.getByRole('article', { name: 'Ada Lovelace' }).getByRole('list', { name: 'Contact Groups' })).toContainText('Pioneers');
  expect(clientErrors).toEqual([]);
});
