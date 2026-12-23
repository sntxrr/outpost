import { readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import { admin, connectLocalBridgeMailAccount, expect, openUserMenu, pickTime, post, regularUser, searchableMultiPagePDF, setPreferences, test, type FakeMailServer } from './instance';
import {
  phoneLandmarksForRow, phoneRowProblems, surfaceRowProblems, surfaceStyles, surfaceWalks,
  type LandmarkReadings, type PhoneLandmarkReading, type PhoneLandmarkReadings, type SurfaceRow, type SurfaceSeed, type SurfaceStyle,
} from './surface-manifest';

test.use({ preSeedAdmin: true });

const sections = (page: Page) => page.getByRole('navigation', { name: 'User Settings sections' });

/*
 * Surface walk helpers. The Surface scenarios below use them, and a scenario
 * for another kind of landmark can too: turn motion off once, open a screen,
 * then read any selector in all three Surface styles.
 */

/** Stops transitions and animations for every page load, so a style read right after a switch is the final one. */
async function turnMotionOff(page: Page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*, *::before, *::after { transition: none !important; animation: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
}

/** Switches the Surface style in the open page, without saving it. */
async function setSurfaceInPage(page: Page, style: SurfaceStyle) {
  await page.evaluate((next) => { document.documentElement.dataset.surface = next; }, style);
}

/**
 * Reads how the first element matching each selector is drawn in each Surface
 * style: its margins, corners, shadow, borders and background. It switches the
 * style and reads in one step, then puts the page's own style back.
 */
async function readInEverySurfaceStyle<Key extends string>(page: Page, selectors: Record<Key, string>): Promise<Record<Key, LandmarkReadings>> {
  for (const selector of Object.values<string>(selectors)) {
    await expect(page.locator(selector).first(), `${selector} on ${new URL(page.url()).pathname}`).toBeVisible();
  }
  return page.evaluate(([wanted, styles]) => {
    const root = document.documentElement;
    const saved = root.dataset.surface;
    const read = (selector: string) => {
      const style = getComputedStyle(document.querySelector(selector)!);
      const sides = ['top', 'right', 'bottom', 'left'].map((side) => {
        const width = style.getPropertyValue(`border-${side}-width`);
        const line = style.getPropertyValue(`border-${side}-style`);
        // A border that is not drawn has no colour worth comparing.
        const drawn = parseFloat(width) > 0 && line !== 'none' && line !== 'hidden';
        return drawn ? [width, line, style.getPropertyValue(`border-${side}-color`)].join(' ') : 'none';
      });
      return JSON.stringify({
        margin: style.margin, radius: style.borderRadius, shadow: style.boxShadow, border: sides,
        background: style.backgroundColor, image: style.backgroundImage,
      });
    };
    const readings: Record<string, Record<string, string>> = {};
    for (const key of Object.keys(wanted)) readings[key] = {};
    for (const next of styles) {
      root.dataset.surface = next;
      for (const [key, selector] of Object.entries(wanted)) readings[key]![next] = read(selector);
    }
    if (saved === undefined) delete root.dataset.surface;
    else root.dataset.surface = saved;
    return readings;
  }, [selectors as Record<string, string>, [...surfaceStyles]] as [Record<string, string>, string[]]) as Promise<Record<Key, LandmarkReadings>>;
}

/** Creates the records the rows ask for and returns each one's ID. */
async function seedSurfaceRecords(rows: SurfaceRow[], { context, origin, fakeMail, dataDir }: {
  context: BrowserContext; origin: string; fakeMail: FakeMailServer; dataDir: string;
}) {
  const create: Record<SurfaceSeed, () => Promise<string>> = {
    mailAccount: async () => (await connectLocalBridgeMailAccount(context, origin, fakeMail)).id,
    adminUser: async () => (await post<{ id: string }>(context, origin, '/admin/users', regularUser)).id,
    task: async () => (await post<{ ref: string }>(context, origin, '/tasks', { title: 'Surface walk Task' })).ref,
    note: async () => (await post<{ id: string }>(context, origin, '/notes', { name: 'Surface walk.md', content: 'Surface walk' })).id,
    driveFolder: async () => (await post<{ id: string }>(context, origin, '/drive/items/folders', { name: 'Surface walk' })).id,
    trashedDriveFolder: async () => {
      const folder = await post<{ id: string }>(context, origin, '/drive/items/folders', { name: 'Surface walk trash' });
      // Trashing answers with no body, which `post` cannot read.
      const trashed = await context.request.post(origin + '/api/v1/drive/trash', { headers: { Origin: origin }, data: { item_ids: [folder.id] } });
      await expect(trashed).toBeOK();
      return folder.id;
    },
    // A calendar subscription, written straight to the database: the API only makes one by fetching a real feed.
    syncConnection: async () => {
      const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Surface walk feed' });
      const id = 'syn_01ab7736-a7a2-7000-8000-000000000003';
      const database = new DatabaseSync(join(dataDir, 'outpost.db'));
      try {
        database.exec('PRAGMA busy_timeout = 5000');
        database.exec('BEGIN IMMEDIATE');
        database.prepare(`INSERT INTO sync_connections (id, workspace_id, kind, state)
          SELECT ?, workspace_id, 'ical_feed', 'ready' FROM calendars WHERE id = ?`).run(id, calendar.id);
        database.prepare(`INSERT INTO calendar_subscriptions (connection_id, origin, source_cipher)
          VALUES (?, 'https://calendar.example.test', '')`).run(id);
        database.prepare('UPDATE calendars SET sync_connection_id = ?, read_only = TRUE, dav_exposed = FALSE WHERE id = ?').run(id, calendar.id);
        database.exec('COMMIT');
      } finally {
        database.close();
      }
      return id;
    },
  };
  const ids: Partial<Record<SurfaceSeed, string>> = {};
  for (const row of rows) {
    if (row.seed && !ids[row.seed]) ids[row.seed] = await create[row.seed]();
  }
  return ids;
}

/**
 * Opens every row at desktop width and checks that its landmarks tell the
 * three Surface styles apart.
 */
async function walkSurfaceRows(page: Page, rows: SurfaceRow[], ids: Partial<Record<SurfaceSeed, string>>) {
  await turnMotionOff(page);
  const problems: string[] = [];
  for (const row of rows) {
    const path = row.route.replace(/\$\w+/, () => {
      const id = row.seed && ids[row.seed];
      if (!id) throw new Error(`${row.route} takes an ID but no record was seeded for it`);
      return id;
    });
    await page.goto(path + (row.search ? '?' + row.search : ''));
    if (row.ready) await expect(page.locator(row.ready).first(), `${row.ready} on ${row.route}`).toBeVisible();
    const readings = await readInEverySurfaceStyle(page, { frame: row.frame.selector, container: row.container.selector });
    problems.push(...surfaceRowProblems(row, readings));
  }
  expect(problems).toEqual([]);
}

/** Reads the computed style snapshot for one visible landmark selector on phone. */
async function readPhoneLandmark(page: Page, selector: string): Promise<PhoneLandmarkReading> {
  await expect(page.locator(selector).first(), `${selector} on ${new URL(page.url()).pathname}`).toBeVisible();
  return page.evaluate((wanted) => {
    const style = getComputedStyle(document.querySelector(wanted)!);
    const sides = ['top', 'right', 'bottom', 'left'].map((side) => {
      const width = style.getPropertyValue(`border-${side}-width`);
      const line = style.getPropertyValue(`border-${side}-style`);
      const drawn = parseFloat(width) > 0 && line !== 'none' && line !== 'hidden';
      return drawn ? [width, line, style.getPropertyValue(`border-${side}-color`)].join(' ') : 'none';
    });
    return {
      margin: style.margin,
      radius: style.borderRadius,
      shadow: style.boxShadow,
      border: sides,
      background: style.backgroundColor,
      image: style.backgroundImage,
    };
  }, selector);
}

/**
 * Saves each of the three desktop Surface styles via API, reloads, confirms
 * `data-surface="phone"`, and walks every row in the group to assert identical
 * computed landmark styles across all three saved styles and phone-look
 * invariants (no card shadow, no inset margin, no frame radius).
 */
async function walkPhoneSurfaceParity(
  page: Page,
  context: BrowserContext,
  origin: string,
  rows: SurfaceRow[],
  ids: Partial<Record<SurfaceSeed, string>>,
) {
  await turnMotionOff(page);
  const resolvedPath = (row: SurfaceRow) => {
    const path = row.route.replace(/\$\w+/, () => {
      const id = row.seed && ids[row.seed];
      if (!id) throw new Error(`${row.route} takes an ID but no record was seeded for it`);
      return id;
    });
    return path + (row.search ? '?' + row.search : '');
  };

  const collected = new Map<string, { frame: Partial<PhoneLandmarkReadings>; container: Partial<PhoneLandmarkReadings> }>();
  for (const row of rows) {
    const key = row.route + (row.search ? '?' + row.search : '');
    collected.set(key, { frame: {}, container: {} });
  }

  const html = page.locator('html');
  for (const style of surfaceStyles) {
    await setPreferences(context, origin, { surface: style });
    if (page.url() !== 'about:blank') {
      await page.reload();
      await expect(html).toHaveAttribute('data-surface', 'phone');
    }
    for (const row of rows) {
      const key = row.route + (row.search ? '?' + row.search : '');
      const landmarks = phoneLandmarksForRow(row);
      await page.goto(resolvedPath(row));
      if (row.ready) await expect(page.locator(row.ready).first(), `${row.ready} on ${row.route}`).toBeVisible();
      await expect(html, `${key} under saved ${style}`).toHaveAttribute('data-surface', 'phone');
      const entry = collected.get(key)!;
      entry.frame[style] = await readPhoneLandmark(page, landmarks.frame.selector);
      entry.container[style] = await readPhoneLandmark(page, landmarks.container.selector);
    }
  }

  const problems: string[] = [];
  for (const row of rows) {
    const key = row.route + (row.search ? '?' + row.search : '');
    const entry = collected.get(key)!;
    problems.push(
      ...phoneRowProblems(row, {
        frame: entry.frame as PhoneLandmarkReadings,
        container: entry.container as PhoneLandmarkReadings,
      }),
    );
  }
  expect(problems).toEqual([]);
}

test.describe('Settings at desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('groups sections in a list, gives each a URL and keeps old URLs working', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings');
    const nav = sections(page);
    for (const group of ['Account', 'Apps', 'General']) {
      await expect(nav.getByRole('heading', { name: group, exact: true })).toBeVisible();
    }
    await expect(nav.getByRole('link')).toHaveText([
      'Profile & Appearance', 'Security', 'Connected apps', 'Mail', 'Calendar', 'Calendar & Contacts', 'Tasks', 'Notes', 'Date & time', 'Notifications', 'Storage', 'Keyboard shortcuts',
    ]);
    // The list route shows Profile beside the list on desktop.
    await expect(page.getByTestId('profile-settings')).toBeVisible();

    await nav.getByRole('link', { name: 'Calendar & Contacts' }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts');
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar & contacts accounts' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Calendar & Contacts' })).toHaveAttribute('aria-current', 'page');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar & contacts accounts' })).toBeVisible();

    // The App passwords link in Calendar & Contacts opens Connected apps at #app-passwords.
    await page.getByRole('link', { name: 'See your app passwords' }).click();
    await expect(page).toHaveURL(origin + '/settings/connected-apps#app-passwords');
    await expect(page.getByRole('heading', { level: 1, name: 'Connected apps', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Connected apps' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: 'Create app password' })).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts');

    await nav.getByRole('link', { name: 'Notes' }).click();
    await expect(page).toHaveURL(origin + '/settings/notes');
    await page.goBack();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts');

    // Old addresses still open the right page.
    await page.goto('/settings/sync-dav?provider=google');
    await expect(page).toHaveURL((url) => url.pathname === '/settings/calendar-contacts' && url.searchParams.get('provider') === 'google');
    await page.goto('/settings/security#app-passwords');
    await expect(page).toHaveURL(origin + '/settings/connected-apps#app-passwords');
    await expect(page.getByRole('heading', { level: 1, name: 'Connected apps', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create app password' })).toBeFocused();
    await page.goto('/settings/security/activity');
    await expect(page.getByTestId('security-activity')).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Security' })).toHaveAttribute('aria-current', 'page');
    for (const [path, heading] of [
      ['/settings/storage', 'Storage'], ['/settings/mail', 'Mail'], ['/settings/calendar', 'Calendar'], ['/settings/tasks', 'Tasks'], ['/settings/notes', 'Notes'],
      ['/settings/date-time', 'Date & time'], ['/settings/notifications', 'Notifications'], ['/settings/security', 'Security'], ['/settings/connected-apps', 'Connected apps'], ['/settings/shortcuts', 'Keyboard shortcuts'],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
    }

    // Connected apps renders cleanly across desktop (all 3 Surface styles) and phone (single phone look), in Light/Dark modes.
    await page.goto('/settings/connected-apps');
    await expect(page.getByRole('region', { name: 'App passwords' })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await page.evaluate(([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        }, [surface, mode] as const);
        await expect(page.getByRole('region', { name: 'App passwords' })).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `1440px ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate((m) => {
        document.documentElement.dataset.mode = m;
      }, mode);
      await expect(page.getByRole('region', { name: 'App passwords' })).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `390px phone/${mode} overflow`).toBeLessThanOrEqual(1);
    }
  });

  test('Ctrl+K finds a setting and lands on its control', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();
    await page.keyboard.press('Control+k');
    const dropdown = page.getByTestId('header-search-dropdown');
    const searchInput = page.getByTestId('header-search-input');
    // Settings stay out of the empty search dropdown.
    await expect(dropdown.getByRole('option', { name: /Undo send/ })).toHaveCount(0);
    await searchInput.fill('undo send');
    await dropdown.getByRole('option', { name: /Undo send/ }).click();
    await expect(page).toHaveURL(origin + '/settings/mail#undo-send');
    await expect(page.getByTestId('mail-undo-send-seconds')).toBeFocused();
    await expect(page.getByTestId('mail-undo-send-seconds')).toBeInViewport();

    await page.keyboard.press('Control+k');
    await searchInput.fill('caldav');
    await dropdown.getByRole('option', { name: /Use on other devices/ }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar-contacts#dav-address');
    await expect(page.locator('#dav-address')).toBeVisible();

    await page.keyboard.press('Control+k');
    await searchInput.fill('week starts');
    await dropdown.getByRole('option', { name: /Week starts on/ }).click();
    await expect(page).toHaveURL(origin + '/settings/date-time#date-time-week-start');
    const weekStart = page.getByRole('combobox', { name: 'Week starts on', exact: true });
    await expect(weekStart).toBeFocused();
    await expect(weekStart).toBeInViewport();

    await page.keyboard.press('Control+k');
    await searchInput.fill('date format');
    await dropdown.getByRole('option', { name: /Date format/ }).click();
    await expect(page).toHaveURL(origin + '/settings/date-time#date-time-date-format');
    const dateFormat = page.getByRole('combobox', { name: 'Date format', exact: true });
    await expect(dateFormat).toBeFocused();
    await expect(dateFormat).toBeInViewport();

    await page.keyboard.press('Control+k');
    await searchInput.fill('settings: calendar');
    await dropdown.getByRole('option', { name: 'Settings: Calendar', exact: true }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar');
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();

    await page.keyboard.press('Control+k');
    await searchInput.fill('show tasks calendar');
    await dropdown.getByRole('option', { name: /Show Tasks calendar/ }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar#calendar-tasks');
    await expect(page.getByRole('switch', { name: 'Show Tasks calendar', exact: true })).toBeFocused();

    await page.keyboard.press('Control+k');
    await searchInput.fill('app passwords');
    await dropdown.getByRole('option', { name: /App passwords/ }).click();
    await expect(page).toHaveURL(origin + '/settings/connected-apps#app-passwords');
    await expect(page.getByRole('heading', { level: 1, name: 'Connected apps', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create app password' })).toBeFocused();

    await page.keyboard.press('Control+k');
    await searchInput.fill('settings: connected apps');
    await dropdown.getByRole('option', { name: 'Settings: Connected apps', exact: true }).click();
    await expect(page).toHaveURL(origin + '/settings/connected-apps');
    await expect(page.getByRole('heading', { level: 1, name: 'Connected apps', exact: true })).toBeVisible();
  });

  test('themes work across Light, Dark, System modes, keep saved nordic as Nord, and persist after reload', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    // Simulate a User who previously saved "nordic" before the rename to "Nord".
    const saveNordic = await context.request.patch(origin + '/api/v1/me/preferences', {
      headers: { Origin: origin },
      data: { theme: 'nordic', mode: 'dark' },
    });
    expect(saveNordic.ok()).toBe(true);

    await page.goto('/settings/profile');
    const html = page.locator('html');
    const modeGroup = page.getByRole('group', { name: 'Color mode' });
    const paletteGroup = page.getByRole('group', { name: 'Palette' });

    const expectedLabels = [
      'Graphite', 'Cobalt', 'Crimson Studio', 'Stone', 'Evergreen', 'Tokyo Night', 'Catppuccin', 'Nord',
      'Starship', 'Retro 82', 'Lumon', 'Jade Horse', 'Hackerman', 'Ethereal',
    ];
    await expect(paletteGroup.locator('.swatch-label')).toHaveText(expectedLabels);
    await expect(paletteGroup.getByRole('radio', { name: 'Nord', exact: true })).toBeChecked();
    await expect(html).toHaveAttribute('data-theme', 'nordic');
    await expect(html).toHaveAttribute('data-mode', 'dark');

    const readColors = () => page.evaluate(() => {
      const checked = document.querySelector<HTMLElement>('[data-testid="appearance-theme"] .swatch:has(:checked)');
      const preview = checked?.querySelector<HTMLElement>('.palette-preview');
      const canvasEl = preview?.children.item(1) as HTMLElement | null;
      const accentEl = preview?.children.item(2) as HTMLElement | null;
      return {
        chrome: getComputedStyle(document.body).backgroundColor,
        canvas: canvasEl ? getComputedStyle(canvasEl).backgroundColor : '',
        accent: accentEl ? getComputedStyle(accentEl).backgroundColor : '',
      };
    });

    // Each new Omarchy-inspired theme applies its own Dark accent and distinct Light and Dark colours.
    for (const [id, label, darkAccent] of [
      ['starship', 'Starship', 'rgb(255, 159, 10)'],
      ['retro-82', 'Retro 82', 'rgb(250, 169, 104)'],
      ['lumon', 'Lumon', 'rgb(139, 201, 235)'],
      ['jade-horse', 'Jade Horse', 'rgb(139, 203, 177)'],
      ['hackerman', 'Hackerman', 'rgb(130, 251, 156)'],
      ['ethereal', 'Ethereal', 'rgb(125, 130, 217)'],
    ] as const) {
      await paletteGroup.getByRole('radio', { name: label, exact: true }).click();
      await expect(html).toHaveAttribute('data-theme', id);

      await modeGroup.getByRole('radio', { name: 'Light', exact: true }).click();
      await expect(html).toHaveAttribute('data-mode', 'light');
      const lightColors = await readColors();

      await modeGroup.getByRole('radio', { name: 'Dark', exact: true }).click();
      await expect(html).toHaveAttribute('data-mode', 'dark');
      const darkColors = await readColors();

      expect(darkColors.accent).toBe(darkAccent);
      expect(lightColors.chrome).not.toBe(darkColors.chrome);
      expect(lightColors.canvas).not.toBe(darkColors.canvas);
      expect(lightColors.accent).not.toBe(darkColors.accent);
    }

    // Switch to Retro 82 in System mode and verify it follows the OS colour scheme and survives reload.
    await paletteGroup.getByRole('radio', { name: 'Retro 82', exact: true }).click();
    await modeGroup.getByRole('radio', { name: 'System', exact: true }).click();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(html).toHaveAttribute('data-theme', 'retro-82');
    await expect(html).toHaveAttribute('data-mode', 'dark');
    const systemDark = await readColors();

    await page.emulateMedia({ colorScheme: 'light' });
    await expect(html).toHaveAttribute('data-mode', 'light');
    const systemLight = await readColors();
    expect(systemLight.chrome).not.toBe(systemDark.chrome);
    expect(systemLight.canvas).not.toBe(systemDark.canvas);
    expect(systemLight.accent).not.toBe(systemDark.accent);

    await expect.poll(async () => {
      const saved = await (await page.request.get('/api/v1/me/preferences')).json();
      return [saved.theme, saved.mode];
    }).toEqual(['retro-82', 'system']);

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await expect(html).toHaveAttribute('data-theme', 'retro-82');
    await expect(html).toHaveAttribute('data-mode', 'dark');
    await expect(paletteGroup.getByRole('radio', { name: 'Retro 82', exact: true })).toBeChecked();
    await expect(modeGroup.getByRole('radio', { name: 'System', exact: true })).toBeChecked();
    await expect.poll(readColors).toEqual(systemDark);
  });

  test('User menu appearance switcher stays in sync with Appearance Settings without 412 races', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');
    const html = page.locator('html');
    const modeGroup = page.getByRole('group', { name: 'Color mode' });
    const paletteGroup = page.getByRole('group', { name: 'Palette' });
    await expect(modeGroup.getByRole('radio', { name: 'System', exact: true })).toBeChecked();

    const waitPrefPatch = () =>
      page.waitForResponse((response) =>
        response.url().endsWith('/api/v1/me/preferences')
        && response.request().method() === 'PATCH',
      );

    // Switching mode in the User menu updates Appearance Settings immediately.
    let menu = await openUserMenu(page);
    let patchResp = waitPrefPatch();
    await menu.getByRole('menuitemradio', { name: 'Dark', exact: true }).click();
    expect((await patchResp).status()).toBe(200);
    await expect(html).toHaveAttribute('data-mode', 'dark');
    await expect(modeGroup.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();

    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);

    // Switching mode in Appearance Settings reflects in the User menu.
    patchResp = waitPrefPatch();
    await modeGroup.getByRole('radio', { name: 'Light', exact: true }).click();
    expect((await patchResp).status()).toBe(200);
    menu = await openUserMenu(page);
    await expect(menu.getByRole('menuitemradio', { name: 'Light', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    // Overlapping palette change in Settings + mode change in User menu serialize cleanly with zero 412 responses.
    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => { releaseFirstPatch = resolve; });
    let sawFirstPatch!: () => void;
    const firstPatchStarted = new Promise<void>((resolve) => { sawFirstPatch = resolve; });
    const patchStatuses: number[] = [];
    let heldFirst = false;

    const onResponse = (response: import('@playwright/test').Response) => {
      if (response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH') {
        patchStatuses.push(response.status());
      }
    };
    page.on('response', onResponse);
    await page.route('**/api/v1/me/preferences', async (route) => {
      if (route.request().method() === 'PATCH' && !heldFirst) {
        heldFirst = true;
        sawFirstPatch();
        await firstPatchGate;
      }
      await route.continue();
    });

    try {
      await paletteGroup.getByRole('radio', { name: 'Cobalt', exact: true }).click();
      await firstPatchStarted;

      // While PATCH #1 is in flight, open User menu and switch to Dark.
      menu = await openUserMenu(page);
      await menu.getByRole('menuitemradio', { name: 'Dark', exact: true }).click();
      await expect(html).toHaveAttribute('data-theme', 'cobalt');
      await expect(html).toHaveAttribute('data-mode', 'dark');
      await expect(modeGroup.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();

      releaseFirstPatch();
      await expect.poll(() => patchStatuses.length).toBe(2);
      expect(patchStatuses).toEqual([200, 200]);
    } finally {
      releaseFirstPatch();
      page.off('response', onResponse);
      await page.unroute('**/api/v1/me/preferences');
    }

    await expect(page.getByTestId('appearance-settings').getByRole('alert')).toHaveCount(0);
    await expect(page.getByTestId('toast')).toHaveCount(0);

    await page.reload();
    await expect(html).toHaveAttribute('data-theme', 'cobalt');
    await expect(html).toHaveAttribute('data-mode', 'dark');
    await expect(paletteGroup.getByRole('radio', { name: 'Cobalt', exact: true })).toBeChecked();
    await expect(modeGroup.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();
    menu = await openUserMenu(page);
    await expect(menu.getByRole('menuitemradio', { name: 'Dark', exact: true })).toHaveAttribute('aria-checked', 'true');
  });

  test('Mail default email handler registers mailto:, shows status and undo guidance, and handles blocked and unsupported browsers', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.addInitScript(() => {
      const mode = window.sessionStorage.getItem('e2e-mailto-handler-mode') ?? 'ok';
      const calls: { action: string; scheme: string; url: string }[] = [];
      (window as unknown as { __mailtoHandlerCalls: typeof calls }).__mailtoHandlerCalls = calls;
      if (mode === 'unsupported') {
        Object.defineProperty(navigator, 'registerProtocolHandler', { value: undefined, configurable: true });
        return;
      }
      Object.defineProperty(navigator, 'registerProtocolHandler', {
        configurable: true,
        value: (scheme: string, url: string) => {
          calls.push({ action: 'register', scheme, url: String(url) });
          if (mode === 'blocked') {
            throw new DOMException('Blocked by browser', 'SecurityError');
          }
        },
      });
      Object.defineProperty(navigator, 'unregisterProtocolHandler', {
        configurable: true,
        value: (scheme: string, url: string) => {
          calls.push({ action: 'unregister', scheme, url: String(url) });
        },
      });
    });

    await page.goto('/settings/mail');
    const section = page.getByTestId('mail-handler-setting');
    const registerBtn = page.getByTestId('mail-handler-register');
    const status = page.getByTestId('mail-handler-status');
    const undo = page.getByTestId('mail-handler-undo');

    await expect(section.getByRole('heading', { name: 'Default email handler', exact: true })).toBeVisible();
    await expect(registerBtn).toBeEnabled();
    await expect(status).toContainText('do not tell websites whether Outpost is already');
    await expect(undo).toContainText('Protocol handlers');
    await expect(undo).toContainText('chrome://settings/handlers');

    // Register invokes navigator.registerProtocolHandler with the compose mailto template.
    await registerBtn.click();
    const expectedTemplate = `${origin}/mail/compose?mailto=%s`;
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __mailtoHandlerCalls: { action: string; scheme: string; url: string }[] }).__mailtoHandlerCalls),
    ).toEqual([{ action: 'register', scheme: 'mailto', url: expectedTemplate }]);
    await expect(status).toContainText('Browser confirmation requested');

    // Reloading remembers the local request honestly and offers Remove handler.
    await page.reload();
    await expect(status).toContainText('You requested this in this browser');
    const unregisterBtn = page.getByTestId('mail-handler-unregister');
    await expect(unregisterBtn).toBeVisible();
    await unregisterBtn.click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __mailtoHandlerCalls: { action: string; scheme: string; url: string }[] }).__mailtoHandlerCalls),
    ).toEqual([{ action: 'unregister', scheme: 'mailto', url: expectedTemplate }]);
    await expect(status).toContainText('Removed Outpost');
    await expect(unregisterBtn).toHaveCount(0);

    // Blocked registration shows an alert pointing to browser handler settings.
    await page.evaluate(() => window.sessionStorage.setItem('e2e-mailto-handler-mode', 'blocked'));
    await page.reload();
    await registerBtn.click();
    await expect(status).toHaveAttribute('role', 'alert');
    await expect(status).toContainText('Protocol handlers');

    // Unsupported browser disables the button and points to browser settings.
    await page.evaluate(() => window.sessionStorage.setItem('e2e-mailto-handler-mode', 'unsupported'));
    await page.reload();
    await expect(registerBtn).toBeDisabled();
    await expect(status).toContainText('browser’s or system’s settings');
  });

  test('Mail startup inbox lists accounts in chosen order, persists, is searchable via Ctrl+K, and falls back when removed', async ({ page, context, origin, fakeMail }) => {
    await post(context, origin, '/auth/setup', admin);
    await fakeMail.addAccount('work@example.test', 'work-pw', ['INBOX']);
    const personal = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
    const work = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Work',
      email: 'work@example.test',
      username: 'work@example.test',
      password: 'work-pw',
    });

    // Reorder accounts so Work precedes Personal (#553).
    const reorderResp = await context.request.put(`${origin}/api/v1/mail/accounts/order`, {
      headers: { Origin: origin },
      data: { account_ids: [work.id, personal.id] },
    });
    expect(reorderResp.ok()).toBe(true);

    await page.goto('/settings/mail');
    const startupSelect = page.getByTestId('mail-startup-inbox-select');
    await expect(startupSelect).toBeEnabled();
    await expect(startupSelect).toHaveValue('');
    // Row density and Default email handler remain cleanly visible alongside Startup inbox.
    await expect(page.getByTestId('mail-density-select')).toBeVisible();
    await expect(page.getByTestId('mail-handler-setting')).toBeVisible();

    // Options start with All Inboxes followed by accounts in the user's chosen order.
    await expect(startupSelect.locator('option')).toHaveText([
      'All Inboxes',
      'Work (work@example.test)',
      `Personal (${fakeMail.username})`,
    ]);

    // Selecting an account persists via preferences and survives reload.
    const savedWork = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
    );
    await startupSelect.selectOption(work.id);
    await savedWork;
    await page.reload();
    await expect(startupSelect).toHaveValue(work.id);

    // Ctrl+K locates Startup inbox and focuses the select control.
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();
    await page.keyboard.press('Control+k');
    const dropdown = page.getByTestId('header-search-dropdown');
    await page.getByTestId('header-search-input').fill('startup inbox');
    await dropdown.getByRole('option', { name: /Startup inbox/ }).click();
    await expect(page).toHaveURL(origin + '/settings/mail#startup-inbox');
    await expect(startupSelect).toBeFocused();
    await expect(startupSelect).toHaveValue(work.id);

    // Removing the saved startup account makes the setting fall back quietly to All Inboxes.
    const workResp = await context.request.get(`${origin}/api/v1/mail/accounts/${work.id}`);
    expect(workResp.ok()).toBe(true);
    const workData = (await workResp.json()) as { etag: string };
    const delResp = await context.request.delete(`${origin}/api/v1/mail/accounts/${work.id}`, {
      headers: { Origin: origin, 'If-Match': workData.etag },
    });
    expect(delResp.ok()).toBe(true);

    await page.reload();
    await expect(startupSelect).toBeEnabled();
    await expect(startupSelect).toHaveValue('');
    await expect(startupSelect.locator('option')).toHaveText([
      'All Inboxes',
      `Personal (${fakeMail.username})`,
    ]);
  });

  test('Calendar default calendar link handler registers webcal:, shows status and undo guidance, and handles blocked and unsupported browsers', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.addInitScript(() => {
      const mode = window.sessionStorage.getItem('e2e-webcal-handler-mode') ?? 'ok';
      const calls: { action: string; scheme: string; url: string }[] = [];
      (window as unknown as { __webcalHandlerCalls: typeof calls }).__webcalHandlerCalls = calls;
      if (mode === 'unsupported') {
        Object.defineProperty(navigator, 'registerProtocolHandler', { value: undefined, configurable: true });
        return;
      }
      Object.defineProperty(navigator, 'registerProtocolHandler', {
        configurable: true,
        value: (scheme: string, url: string) => {
          calls.push({ action: 'register', scheme, url: String(url) });
          if (mode === 'blocked') {
            throw new DOMException('Blocked by browser', 'SecurityError');
          }
        },
      });
      Object.defineProperty(navigator, 'unregisterProtocolHandler', {
        configurable: true,
        value: (scheme: string, url: string) => {
          calls.push({ action: 'unregister', scheme, url: String(url) });
        },
      });
    });

    await page.goto('/settings/calendar');
    const section = page.getByTestId('calendar-handler-setting');
    const registerBtn = page.getByTestId('calendar-handler-register');
    const status = page.getByTestId('calendar-handler-status');
    const undo = page.getByTestId('calendar-handler-undo');

    await expect(section.getByRole('heading', { name: 'Default calendar link handler', exact: true })).toBeVisible();
    await expect(registerBtn).toBeEnabled();
    await expect(status).toContainText('do not tell websites whether Outpost is already');
    await expect(undo).toContainText('Protocol handlers');
    await expect(undo).toContainText('chrome://settings/handlers');

    // Register invokes navigator.registerProtocolHandler with the calendar subscribe webcal template.
    await registerBtn.click();
    const expectedTemplate = `${origin}/calendar/subscribe?url=%s`;
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __webcalHandlerCalls: { action: string; scheme: string; url: string }[] }).__webcalHandlerCalls),
    ).toEqual([{ action: 'register', scheme: 'webcal', url: expectedTemplate }]);
    await expect(status).toContainText('Browser confirmation requested');

    // Reloading remembers the local request honestly and offers Remove handler.
    await page.reload();
    await expect(status).toContainText('You requested this in this browser');
    const unregisterBtn = page.getByTestId('calendar-handler-unregister');
    await expect(unregisterBtn).toBeVisible();
    await unregisterBtn.click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __webcalHandlerCalls: { action: string; scheme: string; url: string }[] }).__webcalHandlerCalls),
    ).toEqual([{ action: 'unregister', scheme: 'webcal', url: expectedTemplate }]);
    await expect(status).toContainText('Removed Outpost');
    await expect(unregisterBtn).toHaveCount(0);

    // Blocked registration shows an alert pointing to browser handler settings.
    await page.evaluate(() => window.sessionStorage.setItem('e2e-webcal-handler-mode', 'blocked'));
    await page.reload();
    await registerBtn.click();
    await expect(status).toHaveAttribute('role', 'alert');
    await expect(status).toContainText('Protocol handlers');

    // Unsupported browser disables the button and points to browser settings.
    await page.evaluate(() => window.sessionStorage.setItem('e2e-webcal-handler-mode', 'unsupported'));
    await page.reload();
    await expect(registerBtn).toBeDisabled();
    await expect(status).toContainText('browser’s or system’s settings');
  });

  test('Calendar default calendar lists writable calendars, persists, is searchable via Ctrl+K, and falls back when removed or read-only', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const work = await post<{ id: string; etag: string }>(context, origin, '/calendars', { name: 'Work' });
    const team = await post<{ id: string; etag: string }>(context, origin, '/calendars', { name: 'Team' });
    const roFeed = await post<{ id: string; etag: string }>(context, origin, '/calendars', { name: 'Holidays' });

    const setReadOnly = (id: string) => {
      const database = new DatabaseSync(join(dataDir, 'outpost.db'));
      try {
        database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
        database.prepare('UPDATE calendars SET read_only = 1 WHERE id = ?').run(id);
        database.exec('COMMIT');
      } finally {
        database.close();
      }
    };
    setReadOnly(roFeed.id);

    await page.goto('/settings/calendar');
    const select = page.getByTestId('calendar-default-select');
    await expect(select).toBeEnabled();
    await expect(select).toHaveValue('');
    // Read-only calendars are omitted; automatic option is offered first and help text names the current fallback.
    await expect(select.locator('option')).toHaveText([
      'Automatic',
      'Calendar',
      'Work',
      'Team',
    ]);
    await expect(page.locator('#calendar-default')).toContainText('currently Calendar when Automatic');

    // Selecting Work persists across reload and shows the saved mark.
    const savedWork = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
    );
    await select.selectOption(work.id);
    await savedWork;
    await expect(page.locator('#calendar-default .saved-mark-text')).toBeVisible();
    await page.reload();
    await expect(select).toHaveValue(work.id);

    // Ctrl+K locates Default calendar and focuses the select control.
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();
    await page.keyboard.press('Control+k');
    const dropdown = page.getByTestId('header-search-dropdown');
    await page.getByTestId('header-search-input').fill('default calendar');
    await dropdown.getByRole('option', { name: /Default calendar/ }).click();
    await expect(page).toHaveURL(origin + '/settings/calendar#calendar-default');
    await expect(select).toBeFocused();
    await expect(select).toHaveValue(work.id);

    // Removing the saved default calendar falls back quietly to Automatic.
    const database = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
      database.prepare('DELETE FROM calendars WHERE id = ?').run(work.id);
      database.exec('COMMIT');
    } finally {
      database.close();
    }
    await page.reload();
    await expect(select).toBeEnabled();
    await expect(select).toHaveValue('');
    await expect(select.locator('option')).toHaveText([
      'Automatic',
      'Calendar',
      'Team',
    ]);

    // Marking the saved default calendar read-only also falls back quietly to Automatic.
    const savedTeam = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
    );
    await select.selectOption(team.id);
    await savedTeam;
    setReadOnly(team.id);
    await page.reload();
    await expect(select).toBeEnabled();
    await expect(select).toHaveValue('');
    await expect(select.locator('option')).toHaveText([
      'Automatic',
      'Calendar',
    ]);
  });

  test('Calendar auto-apply trusted invite updates switch defaults Off, persists across reload, and explains scope', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/calendar');

    const section = page.getByTestId('calendar-invitations-section');
    await expect(section.getByRole('heading', { name: 'Email invitations', exact: true })).toBeVisible();
    const toggle = section.getByRole('switch', { name: 'Automatically apply trusted invite updates', exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(section).toContainText('verified email updates, cancellations, and guest replies');
    await expect(section).toContainText('Brand-new invites and time proposals wait for your review.');

    const waitPrefPatch = () =>
      page.waitForResponse((response) =>
        response.url().endsWith('/api/v1/me/preferences')
        && response.request().method() === 'PATCH'
        && response.ok(),
      );

    let patch = waitPrefPatch();
    await toggle.click();
    await patch;
    await expect(toggle).toBeChecked();
    await expect(page.locator('#calendar-auto-apply-trusted-mail-updates .saved-mark-text')).toBeVisible();

    await page.reload();
    await expect(toggle).toBeChecked();
    const savedOn = (await (await context.request.get(origin + '/api/v1/me/preferences')).json()) as {
      calendar_auto_apply_trusted_mail_updates: boolean;
    };
    expect(savedOn.calendar_auto_apply_trusted_mail_updates).toBe(true);

    patch = waitPrefPatch();
    await toggle.click();
    await patch;
    await expect(toggle).not.toBeChecked();

    await page.reload();
    await expect(toggle).not.toBeChecked();
  });

  test('Tasks settings configures auto-archive and default reminders with persistence, Ctrl+K, and sidebar link', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    // Tasks sidebar "Tasks settings" link lands directly on /settings/tasks.
    await page.goto('/tasks');
    await page.getByTestId('tasks-settings-link').click();
    await expect(page).toHaveURL(origin + '/settings/tasks');
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks', exact: true })).toBeVisible();
    await expect(sections(page).getByRole('link', { name: 'Tasks', exact: true })).toHaveAttribute('aria-current', 'page');

    const autoArchive = page.getByTestId('tasks-auto-archive-select');
    const timedReminder = page.getByTestId('tasks-default-timed-reminder-select');
    const dateReminder = page.getByTestId('tasks-default-date-reminder-select');
    const dateReminderTime = page.getByTestId('tasks-date-reminder-time-input');

    // Obsolete floating Task List controls are retired.
    await expect(page.getByTestId('tasks-settings-float')).toHaveCount(0);

    // Defaults match Spec #575 Story 83.
    await expect(autoArchive).toHaveValue('2w');
    await expect(autoArchive.locator('option')).toHaveText(['After 1 week', 'After 2 weeks', 'After 1 month', 'Never']);
    await expect(timedReminder).toHaveValue('at_time');
    await expect(timedReminder.locator('option')).toHaveText([
      'At the due time',
      '5 minutes before',
      '15 minutes before',
      '30 minutes before',
      '60 minutes before',
      '1 day before',
      'No reminder',
    ]);
    await expect(dateReminder).toHaveValue('none');
    await expect(dateReminder.locator('option')).toHaveText(['No reminder', 'On the day', 'The day before']);
    await expect(dateReminderTime).toHaveAttribute('data-value', '09:00');
    await expect(dateReminderTime).toHaveValue('9:00 AM');

    const waitPrefPatch = () => page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
    );

    // Update each setting and verify Saved mark and persistence across reload.
    let patch = waitPrefPatch();
    await autoArchive.selectOption('1m');
    await patch;
    await expect(page.locator('#tasks-auto-archive .saved-mark-text')).toBeVisible();

    patch = waitPrefPatch();
    await timedReminder.selectOption('15m');
    await patch;

    patch = waitPrefPatch();
    await dateReminder.selectOption('day_before');
    await patch;

    patch = waitPrefPatch();
    await pickTime(dateReminderTime, '08:30');
    await patch;
    await expect(dateReminderTime).toHaveValue('8:30 AM');

    await page.reload();
    await expect(autoArchive).toHaveValue('1m');
    await expect(timedReminder).toHaveValue('15m');
    await expect(dateReminder).toHaveValue('day_before');
    await expect(dateReminderTime).toHaveAttribute('data-value', '08:30');
    await expect(dateReminderTime).toHaveValue('8:30 AM');

    // Switching time format to 24h updates the reminder TimeCombobox display value and persists picks in 24h format.
    await setPreferences(context, origin, { calendar_time_format: '24h' });
    await page.reload();
    await expect(dateReminderTime).toHaveAttribute('data-value', '08:30');
    await expect(dateReminderTime).toHaveValue('08:30');
    patch = waitPrefPatch();
    await pickTime(dateReminderTime, '14:30');
    await patch;
    await expect(dateReminderTime).toHaveValue('14:30');
    await page.reload();
    await expect(dateReminderTime).toHaveAttribute('data-value', '14:30');
    await expect(dateReminderTime).toHaveValue('14:30');

    // Ctrl+K locates Auto-archive finished tasks and focuses the select.
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();
    await page.keyboard.press('Control+k');
    const dropdown = page.getByTestId('header-search-dropdown');
    await page.getByTestId('header-search-input').fill('auto-archive');
    await dropdown.getByRole('option', { name: /Auto-archive finished tasks/ }).click();
    await expect(page).toHaveURL(origin + '/settings/tasks#tasks-auto-archive');
    await expect(autoArchive).toBeFocused();
  });

  test('Date & time settings configures time zone, date format, time format, and week start, redirects legacy anchors, and persists', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.clock.setFixedTime(new Date('2026-12-09T14:30:00Z'));

    // Legacy Calendar anchors redirect cleanly to /settings/date-time and focus their controls.
    await page.goto('/settings/calendar#calendar-time-zone');
    await expect(page).toHaveURL(origin + '/settings/date-time#date-time-zone');
    await expect(page.getByRole('heading', { level: 1, name: 'Date & time', exact: true })).toBeVisible();
    await expect(page.getByTestId('date-time-zone-input')).toBeFocused();

    await page.goto('/settings/calendar#calendar-time-format');
    await expect(page).toHaveURL(origin + '/settings/date-time#date-time-time-format');
    await expect(page.getByTestId('date-time-time-format-select')).toBeFocused();

    await page.goto('/settings/calendar#calendar-week-start');
    await expect(page).toHaveURL(origin + '/settings/date-time#date-time-week-start');
    await expect(page.getByTestId('date-time-week-start-select')).toBeFocused();

    // Calendar settings keeps Calendar-specific options and no longer renders moved Date & time controls.
    await page.goto('/settings/calendar');
    await expect(page.getByTestId('calendar-default-select')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Time zone', exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Time format', exact: true })).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Week starts on', exact: true })).toHaveCount(0);
    await page.getByRole('link', { name: 'Date & time', exact: true }).first().click();
    await expect(page).toHaveURL(origin + '/settings/date-time');

    const zoneInput = page.getByTestId('date-time-zone-input');
    const dateFormatSelect = page.getByTestId('date-time-date-format-select');
    const timeFormatSelect = page.getByTestId('date-time-time-format-select');
    const weekStartSelect = page.getByTestId('date-time-week-start-select');
    const previewShort = page.getByTestId('date-time-preview-short');
    const previewNumeric = page.getByTestId('date-time-preview-numeric');
    const previewTime = page.getByTestId('date-time-preview-time');
    const previewDateTime = page.getByTestId('date-time-preview-datetime');

    await expect(zoneInput).toBeEnabled();
    await expect(zoneInput).toHaveValue(/Browser auto-detect/);
    await expect(dateFormatSelect).toHaveValue('auto');
    await expect(timeFormatSelect).toHaveValue('12h');
    await expect(weekStartSelect).toHaveValue('sunday');

    const waitPrefPatch = () => page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
    );

    // Pick UTC via the searchable combobox so live preview values are deterministic.
    let patch = waitPrefPatch();
    await zoneInput.fill('UTC');
    await page.getByRole('option', { name: /^Coordinated Universal Time — UTC/ }).click();
    await patch;
    await expect(zoneInput).toHaveValue('Coordinated Universal Time — UTC');
    await expect(page.locator('#date-time-zone .saved-mark-text')).toBeVisible();
    await expect(previewTime).toHaveText('2:30 PM');

    // Switch Date format to DD/MM/YYYY and Time format to 24h; live preview updates immediately.
    patch = waitPrefPatch();
    await dateFormatSelect.selectOption('dmy');
    await patch;
    await expect(previewShort).toHaveText('9 Dec');
    await expect(previewNumeric).toHaveText('09/12/2026');

    patch = waitPrefPatch();
    await timeFormatSelect.selectOption('24h');
    await patch;
    await expect(previewTime).toHaveText('14:30');
    await expect(previewDateTime).toHaveText('9 Dec 2026, 14:30');

    // Switch Date format to YYYY-MM-DD and Week starts on to Monday.
    patch = waitPrefPatch();
    await dateFormatSelect.selectOption('ymd');
    await patch;
    await expect(previewShort).toHaveText('2026-12-09');
    await expect(previewNumeric).toHaveText('2026-12-09');
    await expect(previewDateTime).toHaveText('2026-12-09, 14:30');

    patch = waitPrefPatch();
    await weekStartSelect.selectOption('monday');
    await patch;

    // Reload and verify all preferences persist.
    await page.reload();
    await expect(zoneInput).toHaveValue('Coordinated Universal Time — UTC');
    await expect(dateFormatSelect).toHaveValue('ymd');
    await expect(timeFormatSelect).toHaveValue('24h');
    await expect(weekStartSelect).toHaveValue('monday');
    await expect(previewDateTime).toHaveText('2026-12-09, 14:30');

    // Resetting to browser auto-detect clears calendar_timezone cleanly.
    patch = waitPrefPatch();
    await page.getByTestId('date-time-zone-reset').click();
    await patch;
    await expect(zoneInput).toHaveValue(/Browser auto-detect/);
    await expect(page.getByTestId('date-time-zone-reset')).toHaveCount(0);

    // Renders cleanly without horizontal overflow across all 3 Surface styles and Light/Dark modes.
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        const res = await context.request.patch(origin + '/api/v1/me/preferences', {
          headers: { Origin: origin },
          data: { surface, mode },
        });
        expect(res.ok()).toBe(true);
        await page.reload();
        await expect(page.getByTestId('date-time-preview')).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow).toBeLessThanOrEqual(1);
      }
    }
  });

  test('Date & time preferences propagate across Calendar, Tasks, Drive, and Notes including RelativeTime tooltips', async ({ page, context, origin, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);

    // Seed one timed Calendar event, one timed Task, one Note, and two Drive files with deterministic timestamps.
    const calendar = await post<{ id: string }>(context, origin, '/calendars', { name: 'Work' });
    const icalendar = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'BEGIN:VEVENT',
      'UID:design-review-dt@example.test',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20261209T100000Z',
      'DTEND:20261209T113000Z',
      'SUMMARY:Design Review',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    await post(context, origin, '/calendar/events', { calendar_id: calendar.id, icalendar });

    const colsRes = await context.request.get(origin + '/api/v1/tasks/columns');
    await expect(colsRes).toBeOK();
    const cols = ((await colsRes.json()) as { items: { id: string; name: string }[] }).items;
    const todoCol = cols.find((c) => c.name === 'To Do')!;
    const createdTask = await post<{ ref: string }>(context, origin, '/tasks', {
      title: 'Ship release',
      column_id: todoCol.id,
      due_date: '2026-12-18',
      due_time: '14:30',
    });

    await post(context, origin, '/notes', {
      name: 'Launch Plan.md',
      content: '# Launch Plan\n\nDate format propagation check.\n',
    });

    const usersDir = join(dataDir, 'storage', 'users');
    const [userSlug] = await readdir(usersDir);
    expect(userSlug).toBeTruthy();
    const userRoot = join(usersDir, userSlug!);
    const olderStamp = new Date('2026-01-15T14:30:00Z');
    const todayStamp = new Date('2026-12-09T13:15:00Z');
    await utimes(join(userRoot, 'Notes', 'Launch Plan.md'), olderStamp, olderStamp);
    await writeFile(join(userRoot, 'Brief.txt'), 'Quarterly brief.\n');
    await utimes(join(userRoot, 'Brief.txt'), olderStamp, olderStamp);
    await writeFile(join(userRoot, 'Today Report.txt'), 'Daily summary.\n');
    await utimes(join(userRoot, 'Today Report.txt'), todayStamp, todayStamp);
    await post(context, origin, '/drive/rescan');

    // Fix browser clock to 2026-12-09T14:30:00Z (same calendar day in both UTC and Asia/Tokyo).
    await page.clock.setFixedTime(new Date('2026-12-09T14:30:00Z'));

    const waitPrefPatch = () => page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok(),
    );

    // Load the SPA once and stay inside client-side navigation for every subsequent preference change
    // and Pillar check, proving live snapshot reactivity without full-page reloads.
    await page.goto('/settings/date-time');
    await expect(page.getByTestId('date-time-settings')).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __spaSession?: boolean }).__spaSession = true;
    });

    const openDateTimeSettingsClientSide = async () => {
      if (new URL(page.url()).pathname !== '/settings/date-time') {
        const menu = await openUserMenu(page);
        await menu.getByRole('menuitem', { name: 'User Settings' }).click();
        await sections(page).getByRole('link', { name: 'Date & time', exact: true }).click();
      }
      await expect(page.getByTestId('date-time-settings')).toBeVisible();
    };

    const setDateTimePrefsInUI = async (opts: {
      zoneQuery?: string;
      zoneOption?: RegExp;
      dateFormat?: 'mdy' | 'dmy' | 'ymd';
      timeFormat?: '12h' | '24h';
    }) => {
      await openDateTimeSettingsClientSide();
      if (opts.zoneQuery && opts.zoneOption) {
        const zoneInput = page.getByTestId('date-time-zone-input');
        await expect(zoneInput).toBeEnabled();
        const patch = waitPrefPatch();
        await zoneInput.fill(opts.zoneQuery);
        await page.getByRole('option', { name: opts.zoneOption }).click();
        await patch;
      }
      if (opts.dateFormat) {
        const patch = waitPrefPatch();
        await page.getByTestId('date-time-date-format-select').selectOption(opts.dateFormat);
        await patch;
      }
      if (opts.timeFormat) {
        const patch = waitPrefPatch();
        await page.getByTestId('date-time-time-format-select').selectOption(opts.timeFormat);
        await patch;
      }
    };

    const openCalendarDay = async () => {
      await page.getByTestId('nav-calendar').click();
      const dayBtn = page.getByRole('button', { name: 'Day', exact: true });
      await expect(dayBtn).toBeVisible();
      if ((await dayBtn.getAttribute('aria-pressed')) !== 'true') {
        await dayBtn.click();
      }
      await expect(page.getByRole('button', { name: /Design Review/ }).first()).toBeVisible();
    };

    // 1. UTC + MM/DD/YYYY (mdy) + 12-hour clock.
    await setDateTimePrefsInUI({
      zoneQuery: 'UTC',
      zoneOption: /^Coordinated Universal Time — UTC/,
      dateFormat: 'mdy',
      timeFormat: '12h',
    });

    // Calendar: 10:00Z..11:30Z renders as 10:00 – 11:30 AM and Wednesday, December 9.
    await openCalendarDay();
    await page.getByRole('button', { name: /Design Review/ }).first().click();
    const calDialog = page.getByRole('dialog');
    await expect(calDialog).toContainText('Wednesday, December 9');
    await expect(calDialog).toContainText('10:00 – 11:30 AM');

    // Tasks: due chip shows Dec 18 2:30 PM.
    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId(`task-card-${createdTask.ref}`).locator('.task-due')).toHaveText('Dec 18 2:30 PM');

    // Drive: list RelativeTime (format="day") + tooltip + Details modifiedTime.
    await page.getByTestId('nav-drive').click();
    const driveTable = page.getByRole('table', { name: 'All files list' });
    const todayRow = driveTable.getByRole('row', { name: /Today Report\.txt/ });
    const todayRel = todayRow.getByTestId('relative-time');
    await expect(todayRel).toHaveText('Today, 1:15 PM');
    await expect(todayRel).toHaveAttribute('title', 'Wednesday, December 9, 2026, 1:15 PM');

    const briefRow = driveTable.getByRole('row', { name: /Brief\.txt/ });
    const briefRel = briefRow.getByTestId('relative-time');
    await expect(briefRel).toHaveText('Jan 15');
    await expect(briefRel).toHaveAttribute('title', 'Thursday, January 15, 2026, 2:30 PM');

    await briefRow.click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    const detailsPanel = page.getByRole('complementary', { name: 'Details' });
    await expect(detailsPanel).toContainText('Jan 15, 2026, 2:30 PM');

    // Notes: RelativeTime label and tooltip reflect mdy + 12h + UTC.
    await page.getByTestId('nav-notes').click();
    const notesList = page.getByRole('navigation', { name: 'Notes list' });
    const planItem = notesList.getByRole('listitem').filter({ hasText: 'Launch Plan' });
    const planRel = planItem.getByTestId('relative-time');
    await expect(planRel).toHaveText('Jan 15');
    await expect(planRel).toHaveAttribute('title', 'Thursday, January 15, 2026, 2:30 PM');

    // 2. Switch to Asia/Tokyo (+9) + DD/MM/YYYY (dmy) + 24-hour clock without reloading the page.
    await setDateTimePrefsInUI({
      zoneQuery: 'Asia/Tokyo',
      zoneOption: /Tokyo/,
      dateFormat: 'dmy',
      timeFormat: '24h',
    });

    // Calendar: 10:00Z..11:30Z shifts to 19:00 – 20:30 in Tokyo, and date becomes Wednesday, 9 December.
    await openCalendarDay();
    await page.getByRole('button', { name: /Design Review/ }).first().click();
    await expect(page.getByRole('dialog')).toContainText('Wednesday, 9 December');
    await expect(page.getByRole('dialog')).toContainText('19:00 – 20:30');

    // Tasks: due chip updates to 18 Dec 14:30.
    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId(`task-card-${createdTask.ref}`).locator('.task-due')).toHaveText('18 Dec 14:30');

    // Drive: times shift +9h (13:15Z -> 22:15, 14:30Z -> 23:30) and dates switch to dmy + 24h.
    await page.getByTestId('nav-drive').click();
    await expect(todayRel).toHaveText('Today, 22:15');
    await expect(todayRel).toHaveAttribute('title', 'Wednesday, 9 December 2026, 22:15');
    await expect(briefRel).toHaveText('15 Jan');
    await expect(briefRel).toHaveAttribute('title', 'Thursday, 15 January 2026, 23:30');
    await briefRow.click();
    await page.getByRole('button', { name: 'Details', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Details' })).toContainText('15 Jan 2026, 23:30');

    // Notes: RelativeTime switches to 15 Jan and tooltip shifts to Tokyo 24h.
    await page.getByTestId('nav-notes').click();
    await expect(planRel).toHaveText('15 Jan');
    await expect(planRel).toHaveAttribute('title', 'Thursday, 15 January 2026, 23:30');

    // 3. Switch Date format to YYYY-MM-DD (ymd) and verify Tasks + Notes.
    await setDateTimePrefsInUI({ dateFormat: 'ymd' });
    await page.getByTestId('nav-tasks').click();
    await expect(page.getByTestId(`task-card-${createdTask.ref}`).locator('.task-due')).toHaveText('2026-12-18 14:30');
    await page.getByTestId('nav-notes').click();
    await expect(planRel).toHaveText('2026-01-15');
    await expect(planRel).toHaveAttribute('title', 'Thursday, 2026-01-15, 23:30');

    // Confirm the entire sequence ran inside the same SPA session with zero reloads.
    expect(await page.evaluate(() => (window as unknown as { __spaSession?: boolean }).__spaSession)).toBe(true);
  });

  test('a saved Surface style reaches the page: Contacts is inset in Inset & Cards and Inset & Flat, and edge to edge in Flat Architectural', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);

    const readContactsSurfaceMetrics = async () =>
      page.evaluate(() => {
        const ws = document.querySelector<HTMLElement>('.contacts-surface')!;
        const wsStyle = getComputedStyle(ws);
        return {
          wsMarginTop: parseFloat(wsStyle.marginTop),
          wsRadius: parseFloat(wsStyle.borderTopLeftRadius),
          wsShadow: wsStyle.boxShadow,
          overflowY: document.documentElement.scrollHeight - window.innerHeight,
        };
      });
    // This is the one Surface check that saves the style through the API and
    // reloads. The walks below switch the style in the page.
    const saveAndRead = async (surface: SurfaceStyle) => {
      await setPreferences(context, origin, { surface });
      await (page.url() === 'about:blank' ? page.goto('/contacts') : page.reload());
      await expect(page.getByRole('region', { name: 'Contact list' })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
      return readContactsSurfaceMetrics();
    };

    const inset = await saveAndRead('inset');
    expect(inset.wsMarginTop).toBeGreaterThanOrEqual(10);
    expect(inset.overflowY).toBeLessThanOrEqual(1);

    const hybrid = await saveAndRead('hybrid');
    expect(hybrid.wsMarginTop).toBeGreaterThanOrEqual(10);
    expect(hybrid.wsRadius).toBeGreaterThanOrEqual(8);
    expect(hybrid.wsShadow).not.toBe('none');
    expect(hybrid.overflowY).toBeLessThanOrEqual(1);

    const flat = await saveAndRead('flat');
    expect(flat.wsMarginTop).toBe(0);
    expect(flat.wsRadius).toBe(0);
    expect(flat.wsShadow).toBe('none');
    expect(flat.overflowY).toBeLessThanOrEqual(1);
    const sidebarBar = (await page.locator('.pillar-sidebar-bar').boundingBox())!;
    const listBar = (await page.locator('.contacts-list-bar').boundingBox())!;
    expect(Math.abs(listBar.y - sidebarBar.y)).toBeLessThanOrEqual(1);
  });

  test('every App looks different in each Surface style', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.apps, { context, origin, fakeMail, dataDir });
    await walkSurfaceRows(page, surfaceWalks.apps, ids);

    // Contacts panes: separate raised cards in Inset & Cards, one sheet split by a hairline in the other two.
    await page.goto('/contacts');
    await expect(page.getByRole('region', { name: 'Contact list' })).toBeVisible();
    const readPanes = async (style: SurfaceStyle) => {
      await setSurfaceInPage(page, style);
      return page.evaluate(() => {
        const primary = document.querySelector<HTMLElement>('.contacts-panes > .split-pane-primary')!;
        const secondary = document.querySelector<HTMLElement>('.contacts-panes > .split-pane-secondary')!;
        const primaryStyle = getComputedStyle(primary);
        return {
          primaryRadius: parseFloat(primaryStyle.borderTopLeftRadius),
          primaryShadow: primaryStyle.boxShadow,
          paneGap: Math.round(secondary.getBoundingClientRect().left - primary.getBoundingClientRect().right),
        };
      });
    };
    const cards = await readPanes('inset');
    expect(cards.primaryRadius).toBeGreaterThanOrEqual(8);
    expect(cards.primaryShadow).not.toBe('none');
    expect(cards.paneGap).toBeGreaterThan(2);
    for (const style of ['hybrid', 'flat'] as const) {
      const panes = await readPanes(style);
      expect(panes.primaryRadius, style).toBe(0);
      expect(panes.primaryShadow, style).toBe('none');
      expect(panes.paneGap, style).toBeLessThanOrEqual(2);
    }
  });

  test('every User Settings section and subpage looks different in each Surface style', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.settings, { context, origin, fakeMail, dataDir });
    await walkSurfaceRows(page, surfaceWalks.settings, ids);
  });

  test('every Admin page looks different in each Surface style', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.admin, { context, origin, fakeMail, dataDir });
    await walkSurfaceRows(page, surfaceWalks.admin, ids);
  });

  test('a dialog, a menu, a popover and a toast are tight in Flat Architectural and soft in the two inset styles', async ({ page, context, origin }) => {
    await post(context, origin, '/auth/setup', admin);
    await turnMotionOff(page);

    // What each look is made of, resolved by the page so the colours follow the theme.
    const resolveLook = (radius: string, border: string, shadow: string) => page.evaluate(([r, b, s]) => {
      const probe = document.createElement('span');
      probe.style.cssText = `border-radius: ${r}; border: 1px solid var(${b}); box-shadow: var(${s})`;
      document.body.append(probe);
      const style = getComputedStyle(probe);
      const look = { radius: style.borderTopLeftRadius, border: style.borderTopColor, shadow: style.boxShadow };
      probe.remove();
      return look;
    }, [radius, border, shadow]);

    const readOverlay = async (selector: string) => {
      await expect(page.locator(selector)).toBeVisible();
      const readings = {} as Record<SurfaceStyle, { radius: string; border: string; shadow: string }>;
      for (const style of surfaceStyles) {
        await setSurfaceInPage(page, style);
        readings[style] = await page.locator(selector).evaluate((element) => {
          const computed = getComputedStyle(element);
          return { radius: computed.borderTopLeftRadius, border: computed.borderTopColor, shadow: computed.boxShadow };
        });
      }
      return readings;
    };

    // Each overlay keeps its own soft corner; the tight look is the same for all four.
    const expectLooks = async (selector: string, softRadius: string) => {
      const soft = await resolveLook(softRadius, '--border-hairline', '--shadow-overlay');
      const tight = await resolveLook('0.25rem', '--border-strong', '--shadow-sheet');
      expect(tight, 'the tight and soft looks differ').not.toEqual(soft);
      expect(await readOverlay(selector), selector).toEqual({ inset: soft, hybrid: soft, flat: tight });
    };

    await page.goto('/ui-kit/confirm');
    await page.getByRole('button', { name: 'Delete account' }).click();
    await expectLooks('.dialog.confirm-dialog', '0.75rem');

    await page.goto('/ui-kit/popover');
    await openUserMenu(page);
    await expectLooks('.menu-popup:has(> .menu-account)', '0.5rem');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Snooze' }).click();
    await expectLooks('[data-testid="kit-popover"]', '0.5rem');

    await page.goto('/ui-kit/toasts');
    await page.getByRole('button', { name: 'Show a notice' }).click();
    await expectLooks('[data-testid="toast"]', '0.625rem');
  });

  test('Mail Senders & lists disclosures render cleanly across Light/Dark modes and all three Surface styles', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await post(context, origin, '/mail/remote-image-senders', { address: 'photos@studio.example' });

    const setAppearance = async (surface: 'inset' | 'hybrid' | 'flat', mode: 'light' | 'dark') => {
      const res = await context.request.patch(origin + '/api/v1/me/preferences', {
        headers: { Origin: origin },
        data: { surface, mode },
      });
      expect(res.ok()).toBe(true);
    };

    const readDisclosureMetrics = () =>
      page.evaluate(() => {
        const disclosure = document.getElementById('unsubscribed-lists') as HTMLElement;
        const group = document.getElementById('senders-and-lists') as HTMLElement;
        const dStyle = getComputedStyle(disclosure);
        const gStyle = getComputedStyle(group);
        return {
          surface: document.documentElement.dataset.surface,
          mode: document.documentElement.dataset.mode,
          disclosureRadius: parseFloat(dStyle.borderTopLeftRadius),
          disclosureBg: dStyle.backgroundColor,
          groupBg: gStyle.backgroundColor,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });

    await setAppearance('inset', 'light');
    await page.goto('/settings/mail#unsubscribed-lists');
    const html = page.locator('html');
    const unsubDisclosure = page.getByTestId('mail-unsubscribed-lists');
    const remoteDisclosure = page.getByTestId('mail-remote-senders');
    await expect(html).toHaveAttribute('data-surface', 'inset');
    await expect(html).toHaveAttribute('data-mode', 'light');
    await expect(unsubDisclosure).toHaveAttribute('open', '');
    await expect(remoteDisclosure).not.toHaveAttribute('open', /.*/);
    const insetLight = await readDisclosureMetrics();
    expect(insetLight.surface).toBe('inset');
    expect(insetLight.mode).toBe('light');
    expect(insetLight.disclosureRadius).toBeGreaterThanOrEqual(8);
    expect(insetLight.overflowX).toBeLessThanOrEqual(1);

    await setAppearance('hybrid', 'dark');
    await page.reload();
    await expect(html).toHaveAttribute('data-surface', 'hybrid');
    await expect(html).toHaveAttribute('data-mode', 'dark');
    await expect(unsubDisclosure).toHaveAttribute('open', '');
    const hybridDark = await readDisclosureMetrics();
    expect(hybridDark.surface).toBe('hybrid');
    expect(hybridDark.mode).toBe('dark');
    expect(hybridDark.disclosureRadius).toBeGreaterThanOrEqual(8);
    expect(hybridDark.disclosureBg).not.toBe(insetLight.disclosureBg);
    expect(hybridDark.overflowX).toBeLessThanOrEqual(1);

    await setAppearance('flat', 'light');
    await page.reload();
    await expect(html).toHaveAttribute('data-surface', 'flat');
    await expect(html).toHaveAttribute('data-mode', 'light');
    await expect(unsubDisclosure).toHaveAttribute('open', '');
    const flatLight = await readDisclosureMetrics();
    expect(flatLight.surface).toBe('flat');
    expect(flatLight.mode).toBe('light');
    expect(flatLight.disclosureRadius).toBeLessThan(insetLight.disclosureRadius);
    expect(flatLight.disclosureBg).not.toBe(insetLight.disclosureBg);
    expect(flatLight.overflowX).toBeLessThanOrEqual(1);
  });

  test('User Settings -> Mail renders exact 6-section order + Default email handler, persists Mail views toggles via mail_hidden_views, and renders cleanly across Light/Dark and all 3 Surface styles', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/mail');

    // Exact final 6-section order + Default email handler.
    const mailSectionHeadings = page.locator('.settings-content > section.settings-group > h2, .settings-content > section.settings-group > .settings-group-header > h2');
    await expect(mailSectionHeadings).toHaveText([
      'Accounts',
      'Reading & sending',
      'Mail views',
      'Signatures',
      'Rules',
      'Senders & lists',
      'Default email handler',
    ]);

    // Ctrl+K Settings search finds Mail views and lands on #mail-views with focus on the first switch (VIP).
    await page.goto('/settings/profile');
    await expect(page.getByTestId('profile-settings')).toBeVisible();
    await page.keyboard.press('Control+k');
    const dropdown = page.getByTestId('header-search-dropdown');
    const searchInput = page.getByTestId('header-search-input');
    await searchInput.fill('mail views');
    await dropdown.getByRole('option', { name: /Mail views/ }).click();
    await expect(page).toHaveURL(`${origin}/settings/mail#mail-views`);
    const mailViewsSection = page.getByTestId('mail-views-settings');
    await expect(mailViewsSection).toBeVisible();
    const vipSwitch = mailViewsSection.getByRole('switch', { name: 'VIP' });
    const invitesSwitch = mailViewsSection.getByRole('switch', { name: 'Invites' });
    const notificationsSwitch = mailViewsSection.getByRole('switch', { name: 'Notifications' });
    const newslettersSwitch = mailViewsSection.getByRole('switch', { name: 'Newsletters' });
    await expect(vipSwitch).toBeFocused();
    await expect(vipSwitch).toBeChecked();
    await expect(invitesSwitch).toBeChecked();
    await expect(notificationsSwitch).toBeChecked();
    await expect(newslettersSwitch).toBeChecked();

    // Ctrl+K Settings search also finds Manage VIPs (#mail-vips) and opens the shared Manage VIPs dialog.
    await page.keyboard.press('Control+k');
    await searchInput.fill('manage vips');
    await dropdown.getByRole('option', { name: /Manage VIPs/ }).click();
    await expect(page).toHaveURL(`${origin}/settings/mail#mail-vips`);
    const manageVIPsBtn = mailViewsSection.getByTestId('settings-manage-vips-button');
    await expect(manageVIPsBtn).toBeFocused();
    await manageVIPsBtn.click();
    const vipDialog = page.getByTestId('mail-vips-dialog');
    await expect(vipDialog).toBeVisible();
    await vipDialog.getByTestId('mail-vips-input').fill('mentor@example.org');
    await vipDialog.getByTestId('mail-vips-add-button').click();
    await expect(vipDialog.getByTestId('mail-vip-row')).toHaveCount(1);
    await expect(vipDialog.getByTestId('mail-vip-row')).toContainText('mentor@example.org');
    await vipDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(vipDialog).toBeHidden();
    await expect(mailViewsSection.locator('#mail-vips')).toContainText('1 VIP sender');

    // Toggling Newsletters off persists to mail_hidden_views and survives reload.
    const patchHide = page.waitForResponse(
      (res) => res.url().endsWith('/api/v1/me/preferences') && res.request().method() === 'PATCH',
    );
    await newslettersSwitch.click();
    expect((await patchHide).status()).toBe(200);
    await expect(newslettersSwitch).not.toBeChecked();

    await page.reload();
    await expect(mailViewsSection.getByRole('switch', { name: 'Newsletters' })).not.toBeChecked();
    await expect(mailViewsSection.getByRole('switch', { name: 'Invites' })).toBeChecked();

    const savedPrefs = await (await page.request.get('/api/v1/me/preferences')).json();
    expect(savedPrefs.mail_hidden_views).toEqual(['newsletters']);

    // Re-enable Newsletters -> clears mail_hidden_views.
    const patchShow = page.waitForResponse(
      (res) => res.url().endsWith('/api/v1/me/preferences') && res.request().method() === 'PATCH',
    );
    await mailViewsSection.getByRole('switch', { name: 'Newsletters' }).click();
    expect((await patchShow).status()).toBe(200);
    await expect(mailViewsSection.getByRole('switch', { name: 'Newsletters' })).toBeChecked();

    // Verify #mail-views renders cleanly across desktop (all 3 Surface styles) and phone (single phone look), in Light/Dark modes.
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        await page.evaluate(
          ([s, m]) => {
            document.documentElement.dataset.surface = s;
            document.documentElement.dataset.mode = m;
          },
          [surface, mode] as const,
        );
        await expect(mailViewsSection).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `mail-views 1440px ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate((m) => {
        document.documentElement.dataset.mode = m;
      }, mode);
      await expect(mailViewsSection).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `mail-views 390px phone/${mode} overflow`).toBeLessThanOrEqual(1);
    }
  });
});

test.describe('Settings at phone size', () => {
  test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

  test('renders flat full-width sections with hairline dividers, fixes Settings -> Mail Startup inbox overflow at 390px, and opens native Settings prompts as bottom sheets', async ({
    page,
    context,
    origin,
    fakeMail,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const longEmail = 'operations-notifications-archive@enterprise-subdomain.example.test';
    await fakeMail.addAccount(longEmail, 'long-pw', ['INBOX']);
    const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
      name: 'Enterprise Architecture & Operations Mailbox',
      email: longEmail,
      username: longEmail,
      password: 'long-pw',
    });

    await page.goto('/settings');
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');

    // Drill-down navigation: list comes first with 44px+ rows and content stays hidden.
    const nav = sections(page);
    const mailLink = nav.getByRole('link', { name: 'Mail', exact: true });
    await expect(mailLink).toBeVisible();
    await expect(page.getByTestId('profile-settings')).toBeHidden();
    const linkBox = (await mailLink.boundingBox())!;
    expect(linkBox.height).toBeGreaterThanOrEqual(44);

    await mailLink.tap();
    await expect(page).toHaveURL(origin + '/settings/mail');
    await expect(nav).toBeHidden();
    await expect(page.getByTestId('section-back')).toHaveText('User Settings');

    // Flat full-width layout with 16px side gutter, hairline dividers, and no cards or nested card frames.
    const startupSelect = page.getByTestId('mail-startup-inbox-select');
    await expect(startupSelect).toBeVisible();
    await expect(startupSelect.locator('option')).toContainText([
      `Enterprise Architecture & Operations Mailbox (${longEmail})`,
    ]);

    const metrics = await page.evaluate(() => {
      const content = document.querySelector<HTMLElement>('[data-testid="settings-layout"] > .section-layout-content')!;
      const readingGroup = document.querySelector<HTMLElement>('[data-testid="mail-reading-sending"]')!;
      const accountCard = document.querySelector<HTMLElement>('.mail-account-card')!;
      const disclosure = document.querySelector<HTMLElement>('.mail-settings-disclosure')!;
      const select = document.querySelector<HTMLElement>('[data-testid="mail-startup-inbox-select"]')!;
      const cStyle = getComputedStyle(content);
      const gStyle = getComputedStyle(readingGroup);
      const aStyle = getComputedStyle(accountCard);
      const dStyle = getComputedStyle(disclosure);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        selectRight: Math.round(select.getBoundingClientRect().right),
        contentMargin: cStyle.margin,
        contentRadius: cStyle.borderTopLeftRadius,
        contentShadow: cStyle.boxShadow,
        contentPadLeft: cStyle.paddingLeft,
        contentPadRight: cStyle.paddingRight,
        groupRadius: gStyle.borderTopLeftRadius,
        groupShadow: gStyle.boxShadow,
        groupBg: gStyle.backgroundColor,
        groupBorderTopWidth: gStyle.borderTopWidth,
        cardRadius: aStyle.borderTopLeftRadius,
        cardShadow: aStyle.boxShadow,
        disclosureRadius: dStyle.borderTopLeftRadius,
        disclosureShadow: dStyle.boxShadow,
      };
    });

    expect(metrics.scrollWidth, 'Settings -> Mail must not overflow 390px horizontally').toBeLessThanOrEqual(metrics.innerWidth);
    expect(metrics.selectRight).toBeLessThanOrEqual(metrics.innerWidth);
    expect(metrics.contentMargin).toBe('0px');
    expect(metrics.contentRadius).toBe('0px');
    expect(metrics.contentShadow).toBe('none');
    expect(metrics.contentPadLeft).toBe('16px');
    expect(metrics.contentPadRight).toBe('16px');
    expect(metrics.groupRadius).toBe('0px');
    expect(metrics.groupShadow).toBe('none');
    expect(metrics.groupBg).toBe('rgba(0, 0, 0, 0)');
    expect(metrics.groupBorderTopWidth).toBe('1px');
    expect(metrics.cardRadius).toBe('0px');
    expect(metrics.cardShadow).toBe('none');
    expect(metrics.disclosureRadius).toBe('0px');
    expect(metrics.disclosureShadow).toBe('none');

    // Sideways touch phone (844x390) keeps data-surface="phone", drill-down nav, and zero horizontal overflow.
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(nav).toBeHidden();
    await expect(page.getByTestId('section-back')).toBeVisible();
    const landscapeOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(landscapeOverflow).toBeLessThanOrEqual(0);

    // Return upright and verify Settings native <dialog> prompt opens as a bottom sheet and closes on Back.
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`/settings/mail/${account.id}`);
    const removeButton = page.getByRole('button', { name: 'Remove account' });
    await expect(removeButton).toBeVisible();
    await removeButton.tap();

    const removeDialog = page.getByTestId(`mail-remove-${account.id}`);
    await expect(removeDialog).toBeVisible();
    const sheetGeometry = await removeDialog.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        width: Math.round(rect.width),
        bottom: Math.round(rect.bottom),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        hasHandle: Boolean(el.querySelector('.phone-sheet-handle')),
      };
    });
    expect(sheetGeometry.width).toBe(sheetGeometry.innerWidth);
    expect(Math.abs(sheetGeometry.bottom - sheetGeometry.innerHeight)).toBeLessThanOrEqual(2);
    expect(sheetGeometry.hasHandle).toBe(true);

    await page.goBack();
    await expect(removeDialog).toBeHidden();
    await expect(page).toHaveURL(origin + `/settings/mail/${account.id}`);
  });

  test('Surface picker shows phone helper note on phone, saves Surface preference while keeping phone look, and hides note on desktop', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    await page.goto('/settings/profile');

    const html = page.locator('html');
    const surfaceFieldset = page.getByTestId('appearance-surface');
    const phoneNote = page.getByTestId('appearance-surface-phone-note');

    await expect(html).toHaveAttribute('data-surface', 'phone');
    await expect(surfaceFieldset).toBeVisible();
    await expect(phoneNote).toBeVisible();
    await expect(phoneNote).toHaveText('Applies to web app viewed on tablet and desktop.');

    // Choosing Flat Architectural on a phone saves the preference while keeping data-surface="phone".
    const flatRadio = surfaceFieldset.getByRole('radio', { name: /Flat Architectural/ });
    const saved = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/me/preferences')
      && response.request().method() === 'PATCH'
      && response.ok(),
    );
    await flatRadio.click();
    await saved;
    await expect(flatRadio).toBeChecked();
    await expect(html).toHaveAttribute('data-surface', 'phone');

    // Reloading on phone keeps Flat Architectural selected, note visible, and data-surface="phone".
    await page.reload();
    await expect(html).toHaveAttribute('data-surface', 'phone');
    await expect(surfaceFieldset.getByRole('radio', { name: /Flat Architectural/ })).toBeChecked();
    await expect(phoneNote).toBeVisible();

    // Moving to desktop applies the saved Surface preference and hides the phone helper note.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(html).toHaveAttribute('data-surface', 'flat');
    await expect(phoneNote).toHaveCount(0);
    await expect(surfaceFieldset.getByRole('radio', { name: /Flat Architectural/ })).toBeChecked();
  });

  test('every App ignores saved Surface style and obeys phone-look invariants upright (390×800)', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.apps, { context, origin, fakeMail, dataDir });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.apps, ids);
  });

  test('every User Settings section ignores saved Surface style and obeys phone-look invariants upright (390×800)', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.settings, { context, origin, fakeMail, dataDir });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.settings, ids);
  });

  test('every Admin page ignores saved Surface style and obeys phone-look invariants upright (390×800)', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.admin, { context, origin, fakeMail, dataDir });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.admin, ids);
  });
});

test.describe('Phone Surface parity sideways (844×390 touch)', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true });

  test('every App ignores saved Surface style and obeys phone-look invariants sideways (844×390)', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.apps, { context, origin, fakeMail, dataDir });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.apps, ids);
  });

  test('every User Settings section ignores saved Surface style and obeys phone-look invariants sideways (844×390)', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.settings, { context, origin, fakeMail, dataDir });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.settings, ids);
  });

  test('every Admin page ignores saved Surface style and obeys phone-look invariants sideways (844×390)', async ({ page, context, origin, fakeMail, dataDir }) => {
    await post(context, origin, '/auth/setup', admin);
    const ids = await seedSurfaceRecords(surfaceWalks.admin, { context, origin, fakeMail, dataDir });
    await walkPhoneSurfaceParity(page, context, origin, surfaceWalks.admin, ids);
  });
});

test('User Settings external_lookups_enabled and Admin -> General Privacy opt-out work end-to-end across all 3 Surface styles, Light/Dark, and Phone look', async ({
  page,
  context,
  origin,
}) => {
  await turnMotionOff(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  // Ctrl+K jumps straight to User Settings -> Security #external-lookups.
  await page.goto('/settings/profile');
  await expect(page.getByTestId('profile-settings')).toBeVisible();
  await page.keyboard.press('Control+k');
  const searchInput = page.getByTestId('header-search-input');
  await searchInput.fill('external lookups');
  await page.getByTestId('header-search-dropdown').getByRole('option', { name: /Allow optional external lookups/ }).click();
  await expect(page).toHaveURL(`${origin}/settings/security#external-lookups`);

  const privacySection = page.getByTestId('privacy-settings');
  const userSwitch = privacySection.getByRole('switch', { name: 'Allow optional external lookups' });
  await expect(userSwitch).toBeVisible();
  await expect(userSwitch).toBeChecked();
  await expect(userSwitch).toBeEnabled();

  // Turning off persists in /api/v1/me/preferences across reload.
  const saveOff = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await userSwitch.click();
  await saveOff;
  await expect(userSwitch).not.toBeChecked();
  await expect.poll(async () => {
    const res = await context.request.get(`${origin}/api/v1/me/preferences`);
    const body = (await res.json()) as { external_lookups_enabled: boolean };
    return body.external_lookups_enabled;
  }).toBe(false);

  await page.reload();
  await expect(userSwitch).not.toBeChecked();

  // Turn back ON.
  const saveOn = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/preferences') && r.request().method() === 'PATCH' && r.ok(),
  );
  await userSwitch.click();
  await saveOn;
  await expect(userSwitch).toBeChecked();

  // Verify User Settings Privacy section across all 3 Surface styles (Light & Dark) and Phone look.
  const userSurfaceReadings = await readInEverySurfaceStyle(page, { privacy: '[data-testid="privacy-settings"]' });
  expect(userSurfaceReadings.privacy.inset).not.toBe(userSurfaceReadings.privacy.hybrid);
  for (const surface of surfaceStyles) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(([s, m]) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, [surface, mode] as const);
      await expect(privacySection).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `/settings/security ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
    }
  }
  await page.evaluate(() => { delete document.documentElement.dataset.mode; });

  // Admin -> General: toggle external_lookups.enabled OFF and confirm User Settings shows Admin-disabled state.
  await page.goto('/admin/general');
  const adminPrivacy = page.getByTestId('admin-general-privacy');
  await expect(adminPrivacy).toBeVisible();
  const adminSwitch = adminPrivacy.getByTestId('external-lookups-switch');
  const oneClickBtn = adminPrivacy.getByTestId('disable-optional-external-calls-button');
  await expect(adminSwitch).toBeChecked();
  await expect(oneClickBtn).toBeEnabled();

  // Verify Admin -> General Privacy section across all 3 Surface styles (Light & Dark).
  const adminSurfaceReadings = await readInEverySurfaceStyle(page, { privacy: '[data-testid="admin-general-privacy"]' });
  expect(adminSurfaceReadings.privacy.inset).not.toBe(adminSurfaceReadings.privacy.hybrid);
  for (const surface of surfaceStyles) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(([s, m]) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, [surface, mode] as const);
      await expect(adminPrivacy).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `/admin/general ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
    }
  }
  await page.evaluate(() => { delete document.documentElement.dataset.mode; });

  // Turn off Instance-level external lookups -> User Settings reflects Admin-disabled state clearly.
  await adminSwitch.click();
  await expect(page.getByText('Optional external lookups are off')).toBeVisible();
  await expect(adminSwitch).not.toBeChecked();

  await page.goto('/settings/security');
  await expect(privacySection).toHaveAttribute('data-admin-disabled', 'true');
  await expect(privacySection).toContainText('Disabled by your Admin for this Instance.');
  await expect(userSwitch).toBeDisabled();
  await expect(userSwitch).not.toBeChecked();

  // Re-enable external lookups, then exercise the one-click "Disable optional external calls" action.
  await page.goto('/admin/general');
  await adminSwitch.click();
  await expect(page.getByText('Optional external lookups are on')).toBeVisible();
  await expect(adminSwitch).toBeChecked();

  await oneClickBtn.click();
  await expect(page.getByText('Optional external calls disabled')).toBeVisible();
  await expect(oneClickBtn).toBeDisabled();
  await expect(adminPrivacy).toContainText('All optional external calls are off.');

  const adminSettingsRes = await context.request.get(`${origin}/api/v1/admin/settings`);
  await expect(adminSettingsRes).toBeOK();
  const settingsList = ((await adminSettingsRes.json()) as { settings: { key: string; value: unknown }[] }).settings;
  const byKey = new Map(settingsList.map((s) => [s.key, s.value]));
  expect(byKey.get('external_lookups.enabled')).toBe(false);
  expect(byKey.get('mail.dkim_dns_verification')).toBe(false);
  expect(byKey.get('web_push.enabled')).toBe(false);
  expect(byKey.get('mail.remote_image_proxy')).toBe(true);
  expect(byKey.get('shares.enabled')).toBe(true);

  // Re-enable external lookups and verify 409 managed_by_config is surfaced cleanly on one-click disable.
  await adminSwitch.click();
  await expect(adminSwitch).toBeChecked();
  await expect(oneClickBtn).toBeEnabled();

  const patchSettingsURL = (url: URL) => url.pathname === '/api/v1/admin/settings';
  await page.route(patchSettingsURL, async (route) => {
    if (route.request().method() === 'PATCH') {
      await route.fulfill({
        status: 409,
        contentType: 'application/problem+json',
        body: JSON.stringify({ code: 'managed_by_config', detail: 'setting is managed by config: external_lookups.enabled' }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await oneClickBtn.click();
    await expect(adminPrivacy.getByTestId('disable-optional-external-calls-error')).toContainText('managed by config');
  } finally {
    await page.unroute(patchSettingsURL);
  }

  // Phone look check for both User Settings Privacy and Admin -> General Privacy in Light & Dark modes.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => { document.documentElement.dataset.mode = m; }, mode);
    await expect(adminPrivacy).toBeVisible();
    const adminOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(adminOverflow, `/admin/general phone/${mode} overflow`).toBeLessThanOrEqual(1);
  }

  await page.goto('/settings/security');
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => { document.documentElement.dataset.mode = m; }, mode);
    await expect(privacySection).toBeVisible();
    const userOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(userOverflow, `/settings/security phone/${mode} overflow`).toBeLessThanOrEqual(1);
  }
});

test('Shared full-screen Web File Previewer renders distinctly across inset, hybrid, and flat Surface styles in Light and Dark modes and uses the edge-to-edge phone look', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  await turnMotionOff(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);
  const uploadRes = await context.request.post(`${origin}/api/v1/drive/items/folders`, {
    headers: { Origin: origin },
    data: { name: 'PreviewSurface' },
  });
  expect(uploadRes.ok()).toBe(true);
  const usersDir = join(dataDir, 'storage', 'users');
  const [userFolder] = await readdir(usersDir);
  await writeFile(
    join(usersDir, userFolder!, 'PreviewSurface', 'surface.pdf'),
    searchableMultiPagePDF(['Surface PDF Check Page One', 'Surface PDF Check Page Two']),
  );
  await post(context, origin, '/drive/rescan');

  await page.goto('/drive');
  await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'PreviewSurface', exact: true }).click();
  await page.getByRole('table', { name: 'PreviewSurface list' }).getByRole('link', { name: 'surface.pdf', exact: true }).click();

  const lightbox = page.getByTestId('drive-lightbox');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
  await lightbox.getByRole('button', { name: 'Details', exact: true }).click();
  await expect(lightbox.getByRole('complementary', { name: 'File details', exact: true })).toBeVisible();
  await page.keyboard.press('Control+f');
  await expect(lightbox.getByTestId('preview-pdf-find-bar')).toBeVisible();

  const readPreviewMetrics = () =>
    page.evaluate(() => {
      const dialog = document.querySelector<HTMLElement>('[data-testid="drive-lightbox"]')!;
      const header = dialog.querySelector<HTMLElement>('.drive-lightbox-header')!;
      const body = dialog.querySelector<HTMLElement>('.drive-lightbox-body')!;
      const footer = dialog.querySelector<HTMLElement>('.drive-lightbox-footer')!;
      const stage = dialog.querySelector<HTMLElement>('.drive-lightbox-stage')!;
      const meta = dialog.querySelector<HTMLElement>('.drive-lightbox-meta')!;
      const findBar = dialog.querySelector<HTMLElement>('.preview-pdf-find')!;
      const zoomControls = dialog.querySelector<HTMLElement>('.preview-zoom-controls')!;
      const rect = dialog.getBoundingClientRect();
      const bodyRect = body.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const h = getComputedStyle(header);
      const s = getComputedStyle(stage);
      const m = getComputedStyle(meta);
      const f = getComputedStyle(findBar);
      const z = getComputedStyle(zoomControls);
      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
        bodyBottom: Math.round(bodyRect.bottom),
        footerTop: Math.round(footerRect.top),
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        headerBg: h.backgroundColor,
        headerBorderBottom: `${h.borderBottomWidth} ${h.borderBottomColor}`,
        stageMargin: s.margin,
        stageRadius: s.borderTopLeftRadius,
        stageShadow: s.boxShadow,
        stageBg: s.backgroundColor,
        metaMargin: m.margin,
        metaRadius: m.borderTopLeftRadius,
        metaShadow: m.boxShadow,
        metaBorderLeft: `${m.borderLeftWidth} ${m.borderLeftColor}`,
        findRadius: f.borderTopLeftRadius,
        zoomRadius: z.borderTopLeftRadius,
      };
    });

  for (const mode of ['light', 'dark'] as const) {
    const bySurface: Record<SurfaceStyle, Awaited<ReturnType<typeof readPreviewMetrics>>> = {} as never;
    for (const surface of surfaceStyles) {
      await page.evaluate(
        ([s, m]) => {
          document.documentElement.dataset.surface = s;
          document.documentElement.dataset.mode = m;
        },
        [surface, mode] as const,
      );
      const metrics = await readPreviewMetrics();
      expect(Math.abs(metrics.width - metrics.vw), `${surface}/${mode} full-width`).toBeLessThanOrEqual(1);
      expect(Math.abs(metrics.height - metrics.vh), `${surface}/${mode} full-height`).toBeLessThanOrEqual(1);
      expect(metrics.footerTop, `${surface}/${mode} footer below body`).toBeGreaterThanOrEqual(metrics.bodyBottom - 1);
      expect(metrics.overflowX, `${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
      bySurface[surface] = metrics;
    }

    // Inset vs Hybrid: Details card framing & header differ while both keep inset stage.
    expect(bySurface.inset.metaRadius, `${mode}: inset Details card differs from hybrid`).not.toBe(bySurface.hybrid.metaRadius);
    expect(bySurface.inset.metaShadow, `${mode}: inset Details shadow differs from hybrid`).not.toBe(bySurface.hybrid.metaShadow);

    // Hybrid vs Flat: Stage framing, Find bar radius, and zoom group radius differ.
    expect(bySurface.hybrid.stageMargin, `${mode}: hybrid stage margin differs from flat`).not.toBe(bySurface.flat.stageMargin);
    expect(bySurface.hybrid.stageRadius, `${mode}: hybrid stage radius differs from flat`).not.toBe(bySurface.flat.stageRadius);
    expect(bySurface.hybrid.stageShadow, `${mode}: hybrid stage shadow differs from flat`).not.toBe(bySurface.flat.stageShadow);
    expect(bySurface.hybrid.findRadius, `${mode}: hybrid Find bar radius differs from flat`).not.toBe(bySurface.flat.findRadius);
    expect(bySurface.hybrid.zoomRadius, `${mode}: hybrid zoom controls radius differs from flat`).not.toBe(bySurface.flat.zoomRadius);

    // Flat invariants: edge-to-edge zero margin/radius/shadow.
    expect(bySurface.flat.stageMargin).toBe('0px');
    expect(bySurface.flat.stageRadius).toBe('0px');
    expect(bySurface.flat.stageShadow).toBe('none');
  }

  // Verify Light vs Dark background contrast in Flat mode.
  await page.evaluate(() => {
    document.documentElement.dataset.surface = 'flat';
    document.documentElement.dataset.mode = 'light';
  });
  const lightBg = (await readPreviewMetrics()).stageBg;
  await page.evaluate(() => {
    document.documentElement.dataset.mode = 'dark';
  });
  const darkBg = (await readPreviewMetrics()).stageBg;
  expect(lightBg).not.toBe(darkBg);

  // Verify Phone look (390×844) in Light & Dark modes.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  for (const mode of ['light', 'dark'] as const) {
    await page.evaluate((m) => { document.documentElement.dataset.mode = m; }, mode);
    const phoneMetrics = await readPreviewMetrics();
    expect(Math.abs(phoneMetrics.width - phoneMetrics.vw), `phone/${mode} width`).toBeLessThanOrEqual(1);
    expect(Math.abs(phoneMetrics.height - phoneMetrics.vh), `phone/${mode} height`).toBeLessThanOrEqual(1);
    expect(phoneMetrics.stageMargin, `phone/${mode} margin`).toBe('0px');
    expect(phoneMetrics.stageRadius, `phone/${mode} radius`).toBe('0px');
    expect(phoneMetrics.stageShadow, `phone/${mode} shadow`).toBe('none');
    expect(phoneMetrics.overflowX, `phone/${mode} overflow`).toBeLessThanOrEqual(1);
  }
});

test('Settings -> Notifications device-list attention pills render distinctly across inset, hybrid, and flat Surface styles in Light and Dark modes, Phone look, and forced-colors borders', async ({
  page,
  context,
  origin,
}) => {
  await turnMotionOff(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/setup', admin);

  const devicesURL = (url: URL) => url.pathname === '/api/v1/push/devices';
  await page.route(devicesURL, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      json: {
        web_push_enabled: true,
        mobile_push_enabled: true,
        mobile_push_revoked: false,
        items: [
          {
            id: 'psb_current',
            kind: 'browser',
            device_label: 'Chrome on macOS',
            current: true,
            enabled: true,
            created_at: '2026-12-01T10:00:00Z',
            last_seen_at: '2026-12-20T18:00:00Z',
            last_push_at: '2026-12-20T18:00:00Z',
          },
          {
            id: 'mpd_pending',
            kind: 'android',
            device_label: 'Pixel 9 Pro',
            current: false,
            enabled: true,
            registration_state: 'pending',
            os_notifications_enabled: true,
            created_at: '2026-12-01T10:00:00Z',
            last_seen_at: '2026-12-20T17:00:00Z',
            last_push_at: '2026-12-20T17:00:00Z',
          },
          {
            id: 'mpd_reregister_osoff_paused',
            kind: 'ios',
            device_label: 'Studio iPad Air',
            current: false,
            enabled: false,
            registration_state: 'needs_reregister',
            os_notifications_enabled: false,
            created_at: '2026-12-01T10:00:00Z',
            last_seen_at: '2026-12-20T16:00:00Z',
            last_push_at: '2026-12-20T16:00:00Z',
          },
          {
            id: 'mpd_paused_only',
            kind: 'ios',
            device_label: 'Work iPhone 16',
            current: false,
            enabled: false,
            registration_state: 'active',
            os_notifications_enabled: true,
            created_at: '2026-12-01T10:00:00Z',
            last_seen_at: '2026-12-20T15:00:00Z',
            last_push_at: '2026-12-20T15:00:00Z',
          },
        ],
      },
    });
  });

  try {
    await page.goto('/settings/notifications');
    const section = page.getByTestId('push-devices-section');
    await expect(section).toBeVisible();

    // All 4 attention pills render independently next to device names with plain-English helper sentences preserved.
    const pendingRow = section.locator('[data-device-id="mpd_pending"]');
    await expect(pendingRow.locator('[data-pill="pending"][data-tone="warn"]')).toHaveText('Pending');
    await expect(pendingRow.getByTestId('push-device-status')).toHaveText('Finishing push setup…');

    const combinedRow = section.locator('[data-device-id="mpd_reregister_osoff_paused"]');
    await expect(combinedRow.locator('[data-pill="needs_reregister"][data-tone="err"]')).toHaveText('Needs re-register');
    await expect(combinedRow.locator('[data-pill="system_alerts_off"][data-tone="warn"]')).toHaveText('System alerts off');
    await expect(combinedRow.locator('[data-pill="paused"][data-tone="muted"]')).toHaveText('Paused');
    await expect(combinedRow.getByTestId('push-device-status')).toHaveText('Reconnects next time app opens');

    const pausedRow = section.locator('[data-device-id="mpd_paused_only"]');
    await expect(pausedRow.locator('[data-pill="paused"][data-tone="muted"]')).toHaveText('Paused');
    await expect(pausedRow.getByTestId('push-device-status')).toHaveText('Notifications paused');

    const readPillMetrics = () =>
      page.evaluate(() => {
        const read = (selector: string) => {
          const el = document.querySelector<HTMLElement>(selector)!;
          const style = getComputedStyle(el);
          return {
            color: style.color,
            background: style.backgroundColor,
            borderWidth: style.borderTopWidth,
            borderStyle: style.borderTopStyle,
            borderColor: style.borderTopColor,
            radius: style.borderTopLeftRadius,
            opacity: style.opacity,
          };
        };
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          pending: read('[data-pill="pending"]'),
          reregister: read('[data-pill="needs_reregister"]'),
          systemOff: read('[data-pill="system_alerts_off"]'),
          paused: read('[data-pill="paused"]'),
        };
      });

    const lightAndDarkBySurface: Record<'light' | 'dark', Record<SurfaceStyle, Awaited<ReturnType<typeof readPillMetrics>>>> = {
      light: {} as never,
      dark: {} as never,
    };

    for (const mode of ['light', 'dark'] as const) {
      for (const surface of surfaceStyles) {
        await page.evaluate(
          ([s, m]) => {
            document.documentElement.dataset.surface = s;
            document.documentElement.dataset.mode = m;
          },
          [surface, mode] as const,
        );
        const metrics = await readPillMetrics();
        expect(metrics.overflowX, `${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
        for (const [key, pill] of Object.entries({
          pending: metrics.pending,
          reregister: metrics.reregister,
          systemOff: metrics.systemOff,
          paused: metrics.paused,
        })) {
          expect(pill.borderWidth, `${surface}/${mode} ${key} borderWidth`).toBe('1px');
          expect(pill.borderStyle, `${surface}/${mode} ${key} borderStyle`).toBe('solid');
          expect(pill.opacity, `${surface}/${mode} ${key} full opacity`).toBe('1');
        }
        // Yellow warning, red error, and muted pills are visually distinct.
        expect(metrics.pending.color).toBe(metrics.systemOff.color);
        expect(metrics.reregister.color).not.toBe(metrics.pending.color);
        expect(metrics.paused.color).not.toBe(metrics.pending.color);
        expect(metrics.paused.color).not.toBe(metrics.reregister.color);

        lightAndDarkBySurface[mode][surface] = metrics;
      }

      // Inset vs Hybrid: pill backgrounds differ (--bg-elevated vs --bg-subtle).
      expect(
        lightAndDarkBySurface[mode].inset.paused.background,
        `${mode}: inset vs hybrid muted pill background`,
      ).not.toBe(lightAndDarkBySurface[mode].hybrid.paused.background);
      expect(
        lightAndDarkBySurface[mode].inset.pending.background,
        `${mode}: inset vs hybrid warn pill background`,
      ).not.toBe(lightAndDarkBySurface[mode].hybrid.pending.background);

      // Hybrid vs Flat: pill corner radius and border/background differ.
      expect(
        lightAndDarkBySurface[mode].hybrid.pending.radius,
        `${mode}: hybrid vs flat pill radius`,
      ).not.toBe(lightAndDarkBySurface[mode].flat.pending.radius);
      expect(
        lightAndDarkBySurface[mode].flat.pending.radius,
        `${mode}: flat pill uses crisp 4px corners`,
      ).toBe('4px');
      expect(
        lightAndDarkBySurface[mode].hybrid.paused.borderColor,
        `${mode}: hybrid vs flat muted pill border`,
      ).not.toBe(lightAndDarkBySurface[mode].flat.paused.borderColor);
    }

    // Light vs Dark contrast across tones.
    expect(lightAndDarkBySurface.light.flat.pending.color).not.toBe(lightAndDarkBySurface.dark.flat.pending.color);
    expect(lightAndDarkBySurface.light.flat.reregister.color).not.toBe(lightAndDarkBySurface.dark.flat.reregister.color);
    expect(lightAndDarkBySurface.light.flat.paused.background).not.toBe(lightAndDarkBySurface.dark.flat.paused.background);

    // Forced Colors Mode: every attention pill renders a visible 1px solid system border.
    await page.emulateMedia({ forcedColors: 'active' });
    const forcedMetrics = await readPillMetrics();
    for (const [key, pill] of Object.entries({
      pending: forcedMetrics.pending,
      reregister: forcedMetrics.reregister,
      systemOff: forcedMetrics.systemOff,
      paused: forcedMetrics.paused,
    })) {
      expect(pill.borderWidth, `forced-colors ${key} borderWidth`).toBe('1px');
      expect(pill.borderStyle, `forced-colors ${key} borderStyle`).toBe('solid');
    }
    await page.emulateMedia({ forcedColors: 'none' });

    // Phone look (390×844) in Light & Dark modes with zero overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate((m) => { document.documentElement.dataset.mode = m; }, mode);
      const phoneMetrics = await readPillMetrics();
      expect(phoneMetrics.overflowX, `phone/${mode} overflow`).toBeLessThanOrEqual(1);
    }
  } finally {
    await page.unroute(devicesURL);
  }
});
