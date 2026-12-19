import { admin, expect, newTestContext, pickDate, pickTime, post, test } from './instance';
import type { Page } from '@playwright/test';

test.use({ preSeedAdmin: true });

// The shared primitives in web/src/components/ui, verified in one fast tour through /ui-kit.

const phone = { width: 390, height: 844 };

async function openKit(page: Page, section: string) {
  await page.goto('/ui-kit/' + section);
  await expect(page.getByRole('heading', { name: 'Interface kit' })).toBeVisible();
}

test('shared UI primitives: toasts, popovers, responsive sheet, coarse touch targets, confirm dialog, and phone section layout', async ({ page, browser, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  // Toasts: Undo by button and Z key, and dismissible notice.
  await openKit(page, 'toasts');
  const count = page.getByTestId('kit-count');
  const remove = page.getByRole('button', { name: 'Remove an item' });
  const toast = page.getByTestId('toast');
  await remove.click();
  await expect(count).toHaveText('Items: 2');
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(count).toHaveText('Items: 3');
  await expect(toast).toHaveCount(0);
  await remove.click();
  await expect(count).toHaveText('Items: 2');
  await expect(toast).toHaveCount(1);
  await page.keyboard.press('z');
  await expect(count).toHaveText('Items: 3');
  await expect(toast).toHaveCount(0);
  await page.getByRole('button', { name: 'Show a notice' }).click();
  await expect(toast).toHaveCount(1);
  await toast.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(toast).toHaveCount(0);

  // Popover: opens from keyboard, focuses first option, closes on Escape and returns focus.
  await openKit(page, 'popover');
  const trigger = page.getByRole('button', { name: 'Snooze' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const popover = page.getByTestId('kit-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByRole('button', { name: 'Tomorrow morning' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(trigger).toBeFocused();

  // Sheet: side panel on desktop, bottom sheet on phone.
  await openKit(page, 'sheet');
  const openSheet = page.getByRole('button', { name: 'Edit details' });
  await openSheet.click();
  const sheet = page.getByTestId('kit-sheet');
  await expect(sheet).toBeVisible();
  const viewport = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await sheet.boundingBox();
    return box && Math.round(box.x + box.width) === viewport.width && Math.round(box.height) === viewport.height;
  }).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(openSheet).toBeFocused();

  // Confirm dialog: typed-name confirmation gates destructive action.
  await openKit(page, 'confirm');
  await page.getByRole('button', { name: 'Delete account' }).click();
  const danger = page.getByRole('alertdialog', { name: 'Delete this account?' });
  const confirm = danger.getByRole('button', { name: 'Delete account' });
  const field = danger.getByLabel('Type work to confirm');
  await expect(confirm).toBeDisabled();
  await field.fill('work');
  await page.keyboard.press('Enter');
  await expect(danger).toBeHidden();

  // Compact desktop controls & coarse touch targets.
  await openKit(page, 'buttons');
  const bar = page.getByTestId('kit-pillar-bar');
  const barBefore = (await bar.boundingBox())!;
  await page.getByRole('button', { name: 'Toggle selection', exact: true }).click();
  await expect(page.getByTestId('kit-selection-bar')).toContainText('2 selected');
  expect(Math.round((await bar.boundingBox())!.height)).toBe(Math.round(barBefore.height));

  const touchContext = await newTestContext(browser, {
    baseURL: origin,
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 800 },
    hasTouch: true,
  });
  try {
    await post(touchContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const touchPage = await touchContext.newPage();
    await openKit(touchPage, 'buttons');
    const touchPrimary = (await touchPage.getByTestId('kit-compact-buttons').getByRole('button', { name: 'Primary', exact: true }).boundingBox())!;
    expect(touchPrimary.height).toBeGreaterThanOrEqual(44);
  } finally {
    await touchContext.close();
  }

  // Phone section layout drills in and returns cleanly.
  await page.setViewportSize(phone);
  await page.goto('/ui-kit');
  const nav = page.getByRole('navigation', { name: 'Interface kit sections' });
  await nav.getByRole('link', { name: 'Toasts' }).click();
  await expect(page).toHaveURL(/\/ui-kit\/toasts$/);
  await page.getByTestId('section-back').click();
  await expect(page).toHaveURL(/\/ui-kit$/);
});

test('date & time kit: DatePicker, TimeCombobox, pickDate, pickTime, Light/Dark modes, and Surface styles', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  await openKit(page, 'date-time');

  const datePicker = page.getByTestId('kit-date-picker');
  const startInput = page.getByTestId('kit-time-start');
  const endInput = page.getByTestId('kit-time-end');
  const summary = page.getByTestId('kit-date-time-summary');

  // DatePicker via shared pickDate helper.
  await pickDate(datePicker, '2027-01-20');
  await expect(datePicker).toHaveAttribute('data-value', '2027-01-20');
  await expect(summary).toContainText('2027-01-20 | 14:00 | 15:00');

  // Clicking a pre-filled TimeCombobox opens the full scrollable 48-option list and scrolls to active time.
  await startInput.click();
  const startPopup = page.getByTestId('kit-time-start-popup');
  await expect(startPopup).toBeVisible();
  await expect(startPopup.getByRole('option')).toHaveCount(48);
  await expect.poll(async () => {
    return startPopup.locator('.time-combobox-list').evaluate((el) => el.scrollTop);
  }).toBeGreaterThan(0);

  // Keyboard ArrowDown + Enter selects the next option (14:30) from the open list and closes the popup.
  await startInput.press('ArrowDown');
  await startInput.press('Enter');
  await expect(startPopup).toBeHidden();
  await expect(startInput).toHaveAttribute('data-value', '14:30');

  // Shared pickTime helper handles both interval options and off-interval times cleanly.
  await pickTime(startInput, '14:15');
  await expect(startInput).toHaveAttribute('data-value', '14:15');
  await pickTime(startInput, '14:00');
  await expect(startInput).toHaveAttribute('data-value', '14:00');

  // Context-aware 12h shorthand ("4:30" after 2:00 PM -> 4:30 PM) committed on Enter.
  await endInput.click();
  const endPopup = page.getByTestId('kit-time-end-popup');
  await expect(endPopup).toBeVisible();
  await expect(endPopup.locator('[data-time-value="15:00"]')).toContainText('1 hr');
  await expect(endPopup.locator('[data-time-value="24:00"]')).toContainText('12:00 AM (+1 day)');
  await endInput.fill('4:30');
  await endInput.press('Enter');
  await expect(endPopup).toBeHidden();
  await expect(endInput).toHaveAttribute('data-value', '16:30');
  await expect(endInput).toHaveValue(/^4:30\sPM$/);

  // Shared pickTime helper selects option values and next-day midnight, plus off-interval values.
  await pickTime(startInput, '23:30');
  await pickTime(endInput, '24:00');
  await expect(endInput).toHaveValue('12:00 AM (+1 day)');
  await expect(summary).toContainText('2027-01-20 | 23:30 | 24:00');

  // Switch to 24h mode and confirm next-day midnight label updates cleanly.
  await page.getByTestId('kit-clock-24h').click();
  await expect(startInput).toHaveValue('23:30');
  await expect(endInput).toHaveValue('00:00 (+1 day)');

  // Start rejects 24:00 with aria-invalid="true", var(--status-err) border, and linked error text.
  await startInput.click();
  await startInput.fill('24:00');
  await startInput.press('Enter');
  await expect(startInput).toHaveAttribute('aria-invalid', 'true');
  const startError = page.getByTestId('kit-time-start-error');
  await expect(startError).toBeVisible();
  const describedBy = await startInput.getAttribute('aria-describedby');
  const errorId = await startError.getAttribute('id');
  expect(describedBy).toContain(errorId ?? '');
  await expect.poll(async () => {
    return startInput.evaluate((el) => {
      const field = el.closest('.time-combobox-field') as HTMLElement;
      const probe = document.createElement('span');
      probe.style.color = 'var(--status-err)';
      document.body.append(probe);
      const errColor = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(field).borderTopColor === errColor;
    });
  }).toBe(true);

  // Escape reverts the invalid in-progress edit without closing parent overlays.
  await page.keyboard.press('Escape');
  await expect(startInput).not.toHaveAttribute('aria-invalid', 'true');
  await expect(startInput).toHaveValue('23:30');
  await expect(startError).toBeHidden();

  // TimeCombobox inside a Popover: preserves non-zero seconds, renders in top layer,
  // Escape reverts an edit without closing the parent Popover, and clicking an option keeps the parent open.
  await page.getByTestId('kit-time-popover-trigger').click();
  const parentPopover = page.getByTestId('kit-time-popover');
  await expect(parentPopover).toBeVisible();
  const popoverTime = page.getByTestId('kit-time-popover-input');
  await expect(popoverTime).toHaveAttribute('data-value', '09:30:15');
  await expect(popoverTime).toHaveValue('09:30:15');
  await popoverTime.click();
  const popoverTimePopup = page.getByTestId('kit-time-popover-input-popup');
  await expect(popoverTimePopup).toBeVisible();
  await popoverTime.fill('bad');
  await page.keyboard.press('Escape');
  await expect(popoverTimePopup).toBeHidden();
  await expect(popoverTime).toHaveValue('09:30:15');
  await expect(parentPopover).toBeVisible();
  // Clicking an option inside the Popover commits it while keeping the parent Popover open.
  await popoverTime.click();
  await expect(popoverTimePopup).toBeVisible();
  await popoverTimePopup.locator('[data-time-value="10:30"]').click();
  await expect(popoverTimePopup).toBeHidden();
  await expect(popoverTime).toHaveAttribute('data-value', '10:30');
  await expect(parentPopover).toBeVisible();
  // Escape on the clean closed input closes the parent Popover.
  await page.keyboard.press('Escape');
  await expect(parentPopover).toBeHidden();

  // TimeCombobox inside a native modal <dialog>: popup renders above dialog in top layer,
  // picking an option keeps the dialog open, and Escape reverts edits without closing the dialog.
  await page.getByTestId('kit-time-dialog-trigger').click();
  const modalDialog = page.getByTestId('kit-time-dialog');
  await expect(modalDialog).toBeVisible();
  const dialogTime = page.getByTestId('kit-time-dialog-input');
  await expect(dialogTime).toHaveAttribute('data-value', '11:00');
  await dialogTime.click();
  const dialogTimePopup = page.getByTestId('kit-time-dialog-input-popup');
  await expect(dialogTimePopup).toBeVisible();
  await dialogTimePopup.locator('[data-time-value="12:30"]').click();
  await expect(dialogTimePopup).toBeHidden();
  await expect(dialogTime).toHaveAttribute('data-value', '12:30');
  await expect(modalDialog).toBeVisible();
  await dialogTime.click();
  await expect(dialogTimePopup).toBeVisible();
  await dialogTime.fill('bad');
  await page.keyboard.press('Escape');
  await expect(dialogTimePopup).toBeHidden();
  await expect(dialogTime).toHaveValue('12:30');
  await expect(modalDialog).toBeVisible();
  // Second Escape on the clean closed input closes the native modal <dialog>.
  await page.keyboard.press('Escape');
  await expect(modalDialog).toBeHidden();

  // Verify Light/Dark modes and all three Surface styles (inset, hybrid, flat).
  const modePopupBg: Record<string, string> = {};
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => document.documentElement.setAttribute('data-mode', m), mode);
    await startInput.click();
    await expect(startPopup).toBeVisible();
    modePopupBg[mode] = await startPopup.evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.keyboard.press('Escape');
    await expect(startPopup).toBeHidden();
  }
  expect(modePopupBg.dark).not.toBe('rgb(255, 255, 255)');
  expect(modePopupBg.dark).not.toBe(modePopupBg.light);

  // Move pointer away from the input so resting surface styles are measured (not :hover).
  await page.mouse.move(0, 0);
  const surfaceStyles: Record<'inset' | 'hybrid' | 'flat', { dateRadius: string; timeRadius: string }> = {
    inset: { dateRadius: '', timeRadius: '' },
    hybrid: { dateRadius: '', timeRadius: '' },
    flat: { dateRadius: '', timeRadius: '' },
  };
  const expectedSurfaceTokens: Record<'inset' | 'hybrid' | 'flat', { border: string; bg: string }> = {
    inset: { border: 'var(--border-strong)', bg: 'var(--bg-elevated)' },
    hybrid: { border: 'var(--border-hairline)', bg: 'var(--bg-canvas)' },
    flat: { border: 'var(--border-strong)', bg: 'var(--bg-canvas)' },
  };
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    await page.evaluate((s) => document.documentElement.setAttribute('data-surface', s), surface);
    const expected = expectedSurfaceTokens[surface];
    await expect.poll(async () => {
      return page.evaluate(({ borderVar, bgVar }) => {
        const timeField = document.querySelector('[data-testid="kit-time-start"]')?.closest('.time-combobox-field') as HTMLElement;
        const probe = document.createElement('span');
        probe.style.borderTop = `1px solid ${borderVar}`;
        probe.style.backgroundColor = bgVar;
        document.body.append(probe);
        const probeStyle = getComputedStyle(probe);
        const fieldStyle = getComputedStyle(timeField);
        const matches = fieldStyle.borderTopColor === probeStyle.borderTopColor
          && fieldStyle.backgroundColor === probeStyle.backgroundColor;
        probe.remove();
        return matches;
      }, { borderVar: expected.border, bgVar: expected.bg });
    }).toBe(true);
    surfaceStyles[surface] = await page.evaluate(() => {
      const dateTrigger = document.querySelector('[data-testid="kit-date-picker"]') as HTMLElement;
      const timeField = document.querySelector('[data-testid="kit-time-start"]')?.closest('.time-combobox-field') as HTMLElement;
      return {
        dateRadius: getComputedStyle(dateTrigger).borderTopLeftRadius,
        timeRadius: getComputedStyle(timeField).borderTopLeftRadius,
      };
    });
  }
  expect(surfaceStyles.flat.timeRadius).not.toBe(surfaceStyles.inset.timeRadius);
  expect(surfaceStyles.flat.dateRadius).not.toBe(surfaceStyles.inset.dateRadius);
});

test('phone overlays: Back closes sheet and page without leaving screen, dirty sheet survives outside tap and swipe, and nested sheet promotes to native dialog top layer', async ({ browser, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  const phoneContext = await newTestContext(browser, {
    baseURL: origin,
    serviceWorkers: 'block',
    viewport: phone,
    hasTouch: true,
  });
  try {
    await post(phoneContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const page = await phoneContext.newPage();

    // Visit /ui-kit first so there is a real previous route in history, then navigate to /ui-kit/sheet.
    await page.goto('/ui-kit');
    await expect(page.getByRole('heading', { name: 'Interface kit' })).toBeVisible();
    await page.getByRole('navigation', { name: 'Interface kit sections' }).getByRole('link', { name: 'Sheet' }).click();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

    // Place a spacer above and below the demo content so the "Edit details" button
    // stays inside the viewport while scrolled down, letting us verify opening and
    // Back-closing an overlay does not jump scroll position.
    await page.evaluate(() => {
      const section = document.querySelector('.section-layout-content');
      if (!section) return;
      const topSpacer = document.createElement('div');
      topSpacer.style.height = '320px';
      topSpacer.dataset.testScrollSpacer = 'top';
      const bottomSpacer = document.createElement('div');
      bottomSpacer.style.height = '900px';
      bottomSpacer.dataset.testScrollSpacer = 'bottom';
      section.prepend(topSpacer);
      section.append(bottomSpacer);
      window.scrollTo(0, 320);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200);
    const scrollBefore = await page.evaluate(() => window.scrollY);

    // 1. Phone bottom sheet: full width, bottom-anchored, grab handle, Back closes without leaving /ui-kit/sheet.
    const openSheet = page.getByRole('button', { name: 'Edit details' });
    await openSheet.click();
    const sheet = page.getByTestId('kit-sheet');
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId('kit-sheet-handle')).toBeVisible();
    await expect.poll(async () => {
      const box = await sheet.boundingBox();
      return Boolean(
        box &&
        Math.round(box.x) === 0 &&
        Math.round(box.width) === phone.width &&
        Math.abs(Math.round(box.y + box.height) - phone.height) <= 2,
      );
    }).toBe(true);

    await page.goBack();
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);

    // 2. Clean sheet closes on outside backdrop tap and on downward swipe.
    await openSheet.click();
    await expect(sheet).toBeVisible();
    await page.mouse.click(phone.width / 2, 24);
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);

    await openSheet.click();
    await expect(sheet).toBeVisible();
    // Drive a real touch swipe downward on the sheet heading (verifying touch-action: none works on real touch input).
    const cdp = await phoneContext.newCDPSession(page);
    const headingBox = (await sheet.locator('.dialog-heading').boundingBox())!;
    const swipeX = Math.round(headingBox.x + headingBox.width / 2);
    const swipeStartY = Math.round(headingBox.y + headingBox.height / 2);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: swipeX, y: swipeStartY }],
    });
    for (let step = 1; step <= 8; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: swipeX, y: swipeStartY + step * 24 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);

    // 3. Dirty guard: typing into the sheet blocks outside backdrop tap and downward swipe,
    // while explicit Cancel still closes it cleanly.
    await openSheet.click();
    await expect(sheet).toBeVisible();
    const notesField = sheet.getByLabel('Notes');
    await notesField.fill('Unsaved phone draft');
    await expect(notesField).toHaveValue('Unsaved phone draft');

    // Stray outside tap does NOT close the dirty sheet.
    await page.mouse.click(phone.width / 2, 24);
    await expect(sheet).toBeVisible();
    await expect(notesField).toHaveValue('Unsaved phone draft');

    // Real touch downward swipe from the sheet heading does NOT close the dirty sheet.
    const dirtyHeading = (await sheet.locator('.dialog-heading').boundingBox())!;
    const dirtySwipeX = Math.round(dirtyHeading.x + dirtyHeading.width / 2);
    const dirtySwipeY = Math.round(dirtyHeading.y + dirtyHeading.height / 2);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: dirtySwipeX, y: dirtySwipeY }],
    });
    for (let step = 1; step <= 10; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: dirtySwipeX, y: dirtySwipeY + step * 24 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
    await expect(sheet).toBeVisible();
    await expect(notesField).toHaveValue('Unsaved phone draft');

    // Explicit Cancel closes the dirty sheet and cleans up its history entry.
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toBeHidden();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);

    // 4. Phone full-screen page: fills viewport with back arrow, title, primary action, and Back closes it.
    await page.getByRole('button', { name: 'Open full-screen page' }).click();
    const phonePage = page.getByTestId('kit-phone-page');
    await expect(phonePage).toBeVisible();
    await expect(phonePage.getByRole('button', { name: 'Back' })).toBeVisible();
    await expect(phonePage.getByRole('button', { name: 'Save' })).toBeVisible();
    await expect.poll(async () => {
      const box = await phonePage.boundingBox();
      const styles = await phonePage.evaluate((el) => {
        const s = getComputedStyle(el);
        return { radius: s.borderTopLeftRadius, shadow: s.boxShadow };
      });
      return Boolean(
        box &&
        Math.round(box.x) === 0 &&
        Math.round(box.y) === 0 &&
        Math.round(box.width) === phone.width &&
        Math.round(box.height) === phone.height &&
        styles.radius === '0px' &&
        styles.shadow === 'none',
      );
    }).toBe(true);

    await page.goBack();
    await expect(phonePage).toBeHidden();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);

    // 5. Phone sheet opened inside an open native modal <dialog> promotes to the
    // dialog's top layer (interactive focus/typing) and stacked Back pops LIFO.
    await page.getByRole('button', { name: 'Open modal dialog' }).click();
    const nativeModal = page.getByTestId('kit-native-modal');
    await expect(nativeModal).toBeVisible();
    await nativeModal.getByRole('button', { name: 'Open nested sheet' }).click();
    const nestedSheet = page.getByTestId('kit-nested-sheet');
    await expect(nestedSheet).toBeVisible();

    const nestedInput = nestedSheet.getByLabel('Nested note');
    await nestedInput.click();
    await nestedInput.fill('Top-layer works');
    await expect(nestedInput).toHaveValue('Top-layer works');

    // First Back closes the nested sheet while keeping the native modal open.
    await page.goBack();
    await expect(nestedSheet).toBeHidden();
    await expect(nativeModal).toBeVisible();
    await expect(nativeModal.getByTestId('kit-nested-note')).toHaveText('Saved: Top-layer works');

    // Second Back closes the native modal while staying on /ui-kit/sheet.
    await page.goBack();
    await expect(nativeModal).toBeHidden();
    await expect(page).toHaveURL(/\/ui-kit\/sheet$/);

    // Third Back returns cleanly to /ui-kit (proving no stale overlay entries were left behind).
    await page.goBack();
    await expect(page).toHaveURL(/\/ui-kit$/);
  } finally {
    await phoneContext.close();
  }
});

test('phone menus, popovers, context menus, and confirmations render as bottom sheets with Back and dirty-guard protection', async ({ page, browser, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);

  // Desktop non-regression: controlled Menu stays a compact floating menu, not a full-width bottom sheet.
  await openKit(page, 'menu');
  await page.getByRole('button', { name: 'Open controlled programmatically' }).click();
  const desktopMenu = page.getByTestId('kit-controlled-menu');
  await expect(desktopMenu).toBeVisible();
  const desktopMenuBox = (await desktopMenu.boundingBox())!;
  const desktopViewport = page.viewportSize()!;
  expect(desktopMenuBox.width).toBeLessThan(desktopViewport.width / 2);
  await desktopMenu.getByRole('menuitem', { name: 'Pin' }).click();
  await expect(desktopMenu).toBeHidden();
  await expect(page.getByTestId('kit-menu-status')).toContainText('Pin');

  const phoneContext = await newTestContext(browser, {
    baseURL: origin,
    serviceWorkers: 'block',
    viewport: phone,
    hasTouch: true,
  });
  try {
    await post(phoneContext, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    const phonePage = await phoneContext.newPage();
    const cdp = await phoneContext.newCDPSession(phonePage);

    const expectBottomSheetBox = async (locator: ReturnType<Page['getByTestId']>) => {
      await expect.poll(async () => {
        const box = await locator.boundingBox();
        return Boolean(
          box &&
          Math.round(box.x) === 0 &&
          Math.round(box.width) === phone.width &&
          Math.abs(Math.round(box.y + box.height) - phone.height) <= 2,
        );
      }).toBe(true);
    };

    const touchSwipeDown = async (box: { x: number; y: number; width: number; height: number }, steps = 8) => {
      const x = Math.round(box.x + box.width / 2);
      const startY = Math.round(box.y + box.height / 2);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: startY }] });
      for (let step = 1; step <= steps; step += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: startY + step * 24 }],
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };

    // 1. Menu on phone: full-width bottom sheet, grab handle, 44px items, Cancel, swipe, and Back-to-close.
    await phonePage.goto('/ui-kit');
    await expect(phonePage.getByRole('heading', { name: 'Interface kit' })).toBeVisible();
    await phonePage.getByRole('navigation', { name: 'Interface kit sections' }).getByRole('link', { name: 'Menu' }).click();
    await expect(phonePage).toHaveURL(/\/ui-kit\/menu$/);
    await expect.poll(() => phonePage.evaluate(() => document.documentElement.dataset.surface)).toBe('phone');

    await phonePage.getByRole('button', { name: 'Open menu' }).click();
    const phoneMenu = phonePage.getByTestId('kit-menu');
    await expect(phoneMenu).toBeVisible();
    await expect(phonePage.getByTestId('kit-menu-handle')).toBeVisible();
    await expectBottomSheetBox(phoneMenu);
    const renameItem = phonePage.getByRole('menu', { name: 'Item actions' }).getByRole('menuitem', { name: 'Rename' });
    await expect(renameItem).toBeVisible();
    expect((await renameItem.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // Back closes Menu without leaving /ui-kit/menu.
    await phonePage.goBack();
    await expect(phoneMenu).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/menu$/);

    // Cancel button closes Menu cleanly.
    await phonePage.getByRole('button', { name: 'Open menu' }).click();
    await expect(phoneMenu).toBeVisible();
    await phoneMenu.getByRole('button', { name: 'Cancel' }).click();
    await expect(phoneMenu).toBeHidden();

    // Downward touch swipe on handle closes Menu cleanly.
    await phonePage.getByRole('button', { name: 'Open controlled programmatically' }).click();
    const controlledPhoneMenu = phonePage.getByTestId('kit-controlled-menu');
    await expect(controlledPhoneMenu).toBeVisible();
    await expectBottomSheetBox(controlledPhoneMenu);
    await touchSwipeDown((await phonePage.getByTestId('kit-controlled-menu-handle').boundingBox())!);
    await expect(controlledPhoneMenu).toBeHidden();

    // ContextMenu on phone opens as a full-width bottom sheet and closes on Back.
    await phonePage.getByTestId('kit-context-target').click({ button: 'right' });
    const ctxMenu = phonePage.getByRole('menu', { name: 'Context actions' });
    await expect(ctxMenu).toBeVisible();
    await expectBottomSheetBox(ctxMenu);
    await phonePage.goBack();
    await expect(ctxMenu).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/menu$/);

    // Next Back returns cleanly to /ui-kit (no stale menu entries).
    await phonePage.goBack();
    await expect(phonePage).toHaveURL(/\/ui-kit$/);

    // 2. Popover on phone: bottom sheet, Back-to-close, and dirty-guard protection after typing.
    await phonePage.getByRole('navigation', { name: 'Interface kit sections' }).getByRole('link', { name: 'Popover' }).click();
    await expect(phonePage).toHaveURL(/\/ui-kit\/popover$/);

    await phonePage.getByRole('button', { name: 'Snooze' }).click();
    const phonePopover = phonePage.getByTestId('kit-popover');
    await expect(phonePopover).toBeVisible();
    await expect(phonePage.getByTestId('kit-popover-handle')).toBeVisible();
    await expectBottomSheetBox(phonePopover);
    await phonePage.goBack();
    await expect(phonePopover).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/popover$/);

    // Clean slot popover closes on outside backdrop tap.
    await phonePage.getByTestId('kit-slot').click();
    const slotPopover = phonePage.getByTestId('kit-slot-popover');
    await expect(slotPopover).toBeVisible();
    await expectBottomSheetBox(slotPopover);
    await phonePage.mouse.click(phone.width / 2, 24);
    await expect(slotPopover).toBeHidden();

    // Typing into slot popover engages dirty guard: survives outside tap and downward swipe, closes on Back.
    await phonePage.getByTestId('kit-slot').click();
    await expect(slotPopover).toBeVisible();
    const titleInput = slotPopover.getByLabel('Title');
    await titleInput.fill('Team standup');
    await phonePage.mouse.click(phone.width / 2, 24);
    await expect(slotPopover).toBeVisible();
    await touchSwipeDown((await phonePage.getByTestId('kit-slot-popover-handle').boundingBox())!, 10);
    await expect(slotPopover).toBeVisible();
    await expect(titleInput).toHaveValue('Team standup');
    await phonePage.goBack();
    await expect(slotPopover).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/popover$/);

    // Return to /ui-kit cleanly.
    await phonePage.goBack();
    await expect(phonePage).toHaveURL(/\/ui-kit$/);

    // 3. ConfirmDialog on phone: bottom sheet, Back-to-close, typeToConfirm dirty guard, and busy Back refusal + re-arm.
    await phonePage.getByRole('navigation', { name: 'Interface kit sections' }).getByRole('link', { name: 'Confirm dialog' }).click();
    await expect(phonePage).toHaveURL(/\/ui-kit\/confirm$/);

    // Plain confirm opens as bottom sheet and closes on Back without leaving /ui-kit/confirm.
    await phonePage.getByRole('button', { name: 'Archive all' }).click();
    const confirmSheet = phonePage.getByTestId('confirm-dialog');
    await expect(confirmSheet).toBeVisible();
    await expect(phonePage.getByTestId('confirm-dialog-handle')).toBeVisible();
    await expectBottomSheetBox(confirmSheet);
    await phonePage.goBack();
    await expect(confirmSheet).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/confirm$/);

    // Typed confirm: typing into typeToConfirm blocks outside tap & downward swipe; Back still closes cleanly.
    await phonePage.getByRole('button', { name: 'Delete account' }).click();
    await expect(confirmSheet).toBeVisible();
    await expectBottomSheetBox(confirmSheet);
    const confirmInput = confirmSheet.getByLabel('Type work to confirm');
    await confirmInput.fill('wo');
    await phonePage.mouse.click(phone.width / 2, 24);
    await expect(confirmSheet).toBeVisible();
    await touchSwipeDown((await phonePage.getByTestId('confirm-dialog-handle').boundingBox())!, 10);
    await expect(confirmSheet).toBeVisible();
    await expect(confirmInput).toHaveValue('wo');
    await phonePage.goBack();
    await expect(confirmSheet).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/confirm$/);

    // Busy confirm: refuses outside tap, swipe, AND Back (re-arming history so Back works once busy clears).
    await phonePage.getByRole('button', { name: 'Busy delete' }).click();
    await expect(confirmSheet).toBeVisible();
    await expect(confirmSheet.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await phonePage.mouse.click(phone.width / 2, 24);
    await expect(confirmSheet).toBeVisible();
    await touchSwipeDown((await phonePage.getByTestId('confirm-dialog-handle').boundingBox())!, 10);
    await expect(confirmSheet).toBeVisible();
    await phonePage.goBack();
    await expect(confirmSheet).toBeVisible();
    await expect(phonePage).toHaveURL(/\/ui-kit\/confirm$/);

    // Clearing busy re-enables Back to close the sheet cleanly, and the next Back returns to /ui-kit.
    await confirmSheet.getByRole('button', { name: 'Finish busy' }).click();
    await expect(confirmSheet.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await phonePage.goBack();
    await expect(confirmSheet).toBeHidden();
    await expect(phonePage).toHaveURL(/\/ui-kit\/confirm$/);
    await phonePage.goBack();
    await expect(phonePage).toHaveURL(/\/ui-kit$/);
  } finally {
    await phoneContext.close();
  }
});
