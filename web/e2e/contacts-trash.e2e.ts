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
    await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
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

test('moves a local Address Book to recoverable bundle Trash, keeps pre-trashed contacts independent, searches in:trash into the bundle, and restores atomically across Surface styles', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const book = await post<{ id: string }>(context, origin, '/address-books', { name: 'Club' });
  const ada = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: 'Analytical Engines',
  });
  const grace = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Grace',
    last_name: 'Hopper',
    organization: 'US Navy',
  });
  const solo = await post<{ id: string }>(context, origin, `/address-books/${book.id}/contacts`, {
    first_name: 'Alan',
    last_name: 'Turing',
  });
  const group = await post<{ id: string }>(context, origin, `/address-books/${book.id}/groups`, {
    name: 'Founders',
  });
  const groupResp = await context.request.get(`${origin}/api/v1/contact-groups/${group.id}`);
  await expect(groupResp).toBeOK();
  await expect(await context.request.patch(`${origin}/api/v1/contact-groups/${group.id}`, {
    headers: { Origin: origin, 'If-Match': groupResp.headers().etag! },
    data: { add_contact_ids: [ada.id, grace.id] },
  })).toBeOK();

  // Individually trash Alan BEFORE moving the Club Address Book to Trash.
  const soloResp = await context.request.get(`${origin}/api/v1/contacts/${solo.id}`);
  await expect(soloResp).toBeOK();
  await expect(await context.request.delete(`${origin}/api/v1/contacts/${solo.id}`, {
    headers: { Origin: origin, 'If-Match': soloResp.headers().etag! },
  })).toBeOK();

  const clientErrors: string[] = [];
  page.on('response', (response) => {
    if (response.status() >= 400 && response.status() < 500) {
      clientErrors.push(`${response.status()} ${response.url()}`);
    }
  });

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/contacts');

  // Move local Address Book "Club" to Trash, then click Undo in the toast to bring it right back.
  await page.getByRole('button', { name: 'More actions for Club', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  const confirmUndo = page.getByTestId('delete-address-book');
  await expect(confirmUndo).toBeVisible();
  await confirmUndo.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Club', exact: true })).toHaveCount(0);
  const undoToast = page.getByTestId('toast').filter({ hasText: 'Moved "Club" to Trash' });
  await expect(undoToast).toBeVisible();
  await undoToast.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Club', exact: true })).toBeVisible();

  // Move local Address Book "Club" to Trash again so we can inspect & restore it from Contacts Trash.
  await page.getByRole('button', { name: 'More actions for Club', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  const confirm = page.getByTestId('delete-address-book');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('move to Trash for 30 days');
  await confirm.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Club', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('toast').filter({ hasText: 'Moved "Club" to Trash' })).toBeVisible();

  // in:trash search finds bundled Ada and clicking the hit opens the trashed Address Book bundle.
  await searchIn(page, 'contacts', 'in:trash Ada');
  await expect(page.locator('.contacts-hits')).toContainText('Ada Lovelace');
  await expect(page.locator('.contacts-hits')).toContainText('In Trash · Club');
  await page.locator('.contacts-hits').getByRole('button', { name: /Ada Lovelace/ }).click();

  await expect(page.getByTestId('contacts-trash-list')).toBeVisible();
  const clubTrashRow = page.getByTestId('contacts-trash-list').locator('[data-testid^="contacts-trash-book-row-"]');
  await expect(clubTrashRow).toHaveCount(1);
  await expect(clubTrashRow).toContainText('Club');
  await expect(page.getByTestId(`contacts-trash-row-${solo.id}`)).toBeVisible();
  // Bundled contacts are NOT duplicated as loose rows in the Trash list.
  await expect(page.getByTestId(`contacts-trash-row-${ada.id}`)).toHaveCount(0);

  const detail = page.getByTestId('contacts-trash-detail');
  await expect(detail).toContainText('Club');
  await expect(detail).toContainText('2 contacts');
  await expect(detail).toContainText('Founders (2)');
  await expect(detail.getByTestId('contacts-trash-book-contacts')).toContainText('Ada Lovelace');
  await expect(detail.getByTestId('contacts-trash-book-contacts')).toContainText('Grace Hopper');

  // Verify the trashed bundle detail renders distinctly across all three Surface styles (Light & Dark).
  for (const theme of ['light', 'dark'] as const) {
    const stylesBySurface: Record<string, { radius: string; borderLeft: string; bg: string }> = {};
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      await page.evaluate(({ nextTheme, nextSurface }) => {
        document.documentElement.dataset.theme = nextTheme;
        document.documentElement.dataset.surface = nextSurface;
      }, { nextTheme: theme, nextSurface: surface });
      stylesBySurface[surface] = await detail.getByTestId('contacts-trash-book-contacts').evaluate((el) => {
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

  // While Club is still in Trash, independent Alan shows "Formerly in Club (deleted)".
  await page.getByTestId(`contacts-trash-row-${solo.id}`).getByRole('button').click();
  await expect(detail).toContainText('Alan Turing');
  await expect(detail).toContainText('Formerly in Club (deleted)');

  // Restore the Address Book bundle atomically -> Club, Ada, Grace, and Founders return; Alan stays independent in Trash AND reconnects to restored Club!
  await clubTrashRow.getByRole('button').click();
  await page.getByTestId('contacts-trash-restore').click();
  await expect(clubTrashRow).toHaveCount(0);
  await expect(page.getByTestId(`contacts-trash-row-${solo.id}`)).toBeVisible();

  await page.getByTestId(`contacts-trash-row-${solo.id}`).getByRole('button').click();
  await expect(detail).toContainText('Alan Turing');
  await expect(detail).toContainText('From Club');
  await page.getByTestId('contacts-trash-restore').click();
  await expect(page.getByTestId('contacts-trash-empty')).toBeVisible();

  // Verify Club, Ada, Grace, Alan, and Founders group membership are all live again!
  await page.getByRole('button', { name: 'Club', exact: true }).click();
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Alan Turing' }).click();
  await expect(page.getByRole('article', { name: 'Alan Turing' })).toBeVisible();
  await page.locator('.contacts-list-scroll').getByRole('button', { name: 'Ada Lovelace' }).click();
  await expect(page.getByRole('article', { name: 'Ada Lovelace' }).getByRole('list', { name: 'Contact Groups' })).toContainText('Founders');

  // Move Club to Trash again and permanently delete it from Trash.
  await page.getByRole('button', { name: 'More actions for Club', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash…', exact: true }).click();
  await page.getByTestId('delete-address-book').getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await page.getByTestId('contacts-trash-nav').click();
  const secondClubTrashRow = page.getByTestId('contacts-trash-list').locator('[data-testid^="contacts-trash-book-row-"]');
  await expect(secondClubTrashRow).toHaveCount(1);
  await secondClubTrashRow.getByRole('button').click();
  await page.getByTestId('contacts-trash-delete-permanent').click();
  const delConfirm = page.getByTestId('contacts-trash-delete-confirm');
  await expect(delConfirm).toBeVisible();
  await delConfirm.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByTestId('contacts-trash-empty')).toBeVisible();

  expect(clientErrors).toEqual([]);
});
