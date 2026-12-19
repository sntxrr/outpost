import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ModePref, ShellVariant, ThemeId } from '../../src/appearance/theme';
import {
  DEFAULT_IMAGE_DIFF_OPTIONS,
  formatShotSummary,
  optimizePNGFile,
  resolveOxipngBin,
  writeImageIfChanged,
  type ShotWriteResult,
} from './image-diff';
import { startShowcaseInstance, type DocsInstance } from './instance';
import { resolveShotOutputPath, type OutputDirs, type ShotDestination } from './paths';
import {
  stabilizeAdminOverview,
  stabilizeAdminReadings,
  stabilizeDAVSetup,
  stabilizeShareLinks,
  stableAvatarHue,
  type DAVSetupLike,
  type ShareLinksPayloadLike,
  type SystemOverviewLike,
  type SystemReadingsPayloadLike,
} from './stabilize';

export interface ShotTheme {
  mode: Exclude<ModePref, 'system'>;
  palette: ThemeId;
  surface: ShellVariant;
}

export interface ShotEntry {
  fileName: string;
  destination: ShotDestination;
  route: string;
  theme: ShotTheme;
  setup: (page: Page) => Promise<void>;
  cleanup?: (page: Page) => Promise<void>;
}

export const LIGHT_DEFAULT_THEME: ShotTheme = {
  mode: 'light',
  palette: 'graphite',
  surface: 'inset',
};

export const TOKYO_NIGHT_THEME: ShotTheme = {
  mode: 'dark',
  palette: 'tokyo-night',
  surface: 'inset',
};

// Reusable page setup helpers for screens captured by both README and wiki.

async function setupNotesEditor(page: Page): Promise<void> {
  const sidebar = page.getByRole('complementary', { name: 'Notes sidebar' });
  await expect(sidebar).toBeVisible();
  await sidebar.getByRole('button', { name: 'All notes' }).click();

  const notesList = page.getByRole('navigation', { name: 'Notes list' });
  const kyotoLink = notesList.getByRole('link', { name: /Kyoto Autumn Trip/ }).first();
  await expect(kyotoLink).toBeVisible();
  await kyotoLink.click();

  const editorRegion = page.getByRole('region', { name: 'Kyoto Autumn Trip' });
  await expect(editorRegion).toBeVisible();
  await expect(editorRegion.getByText('Skip the nationwide JR Pass for this loop')).toBeVisible();
  await expect(editorRegion.getByRole('cell', { name: 'Higashiyama' })).toBeVisible();
}

// Mail inbox shots open David Park's meeting invitation so the inline
// Invitation card (When, location, organizer, Save to, RSVP actions) and the
// invite.ics attachment are on screen.
async function setupMailInbox(page: Page): Promise<void> {
  const inviteRow = page.getByText('Invitation: Studio layout review').first();
  await expect(inviteRow).toBeVisible();
  await inviteRow.click();
  await expect(page.getByRole('heading', { name: 'Invitation: Studio layout review' })).toBeVisible();
  const card = page.getByTestId('mail-invite-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Studio layout review');
  await expect(card).toContainText('When');
  await expect(card).toContainText('Harbor Architecture, Studio 3');
  await expect(card).toContainText('David Park');
  await expect(card.getByText('Save to', { exact: true })).toBeVisible();
  const answers = card.getByRole('group', { name: 'Your answer' });
  for (const label of ['Accept', 'Maybe', 'Decline']) {
    await expect(answers.getByRole('button', { name: label, exact: true })).toBeVisible();
  }
  await expect(card.getByRole('button', { name: 'Propose new time' })).toBeVisible();
  await expect(card.getByTestId('mail-invite-untrusted-warning')).toHaveCount(0);
  await expect(page.getByText('invite.ics').first()).toBeVisible();
}

// Workbench and Compose shots sit on top of the Kyoto thread they refer to.
async function openKyotoThread(page: Page): Promise<void> {
  const personalInbox = page.getByText('Kyoto guesthouse confirmation & walking map').first();
  await expect(personalInbox).toBeVisible();
  await personalInbox.click();
  await expect(page.getByRole('heading', { name: 'Kyoto guesthouse confirmation & walking map' })).toBeVisible();
  await expect(page.getByTestId('mail-message-body').first()).toContainText('early luggage drop-off at 10:30 AM is all set!');
  await expect(page.getByText('Kyoto-Walking-Plan.csv').first()).toBeVisible();
}

async function setupCalendarWeek(page: Page): Promise<void> {
  const weekButton = page.getByRole('button', { name: 'Week', exact: true });
  if (await weekButton.isVisible().catch(() => false)) {
    const pressed = await weekButton.getAttribute('aria-pressed');
    if (pressed !== 'true') {
      await weekButton.click();
    }
  }
  await expect(page.getByText('December 2026').first()).toBeVisible();
  await expect(page.getByText('Weekly Planning & Design Sync')).toBeVisible();
  await expect(page.getByText(/Elena Rostova['’]s birthday/)).toBeVisible();
  await expect(page.getByText('Dinner with Sam & Elena')).toBeVisible();
  // Lock the time-grid scroll position after all-day strips settle so 8 AM
  // through 7 PM stay cleanly framed and identical across runs.
  const targetScrollTop = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('.calendar-time-scroll');
    const grid = scroller?.querySelector<HTMLElement>('.calendar-timed');
    if (!scroller || !grid || grid.offsetHeight === 0) return -1;
    const target = Math.round((grid.offsetHeight * 8.1) / 24);
    scroller.scrollTop = target;
    return target;
  });
  expect(targetScrollTop).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('.calendar-time-scroll');
    return scroller ? Math.round(scroller.scrollTop) : -1;
  })).toBe(targetScrollTop);
}

async function setupContactsCard(page: Page): Promise<void> {
  const samRow = page.getByText('Sam Lin').first();
  await expect(samRow).toBeVisible();
  await samRow.click();
  await expect(page.getByRole('heading', { name: 'Sam Lin' })).toBeVisible();
  await expect(page.getByText('sam@linhome.example')).toBeVisible();
  await expect(page.getByText('Co-planning the Kyoto autumn trip and backyard cedar shed build.')).toBeVisible();
  await expect(page.getByText('Confirm Kyoto guesthouse luggage drop-off')).toBeVisible();
  // Contact avatar colors hash random per-seed UUIDv7 IDs; stabilize them from
  // each contact's initials so back-to-back runs render identical colors.
  const avatars = page.locator('.contact-avatar[data-initials]');
  const count = await avatars.count();
  for (let i = 0; i < count; i++) {
    const avatar = avatars.nth(i);
    const initials = (await avatar.textContent()) ?? '';
    const hue = stableAvatarHue(initials);
    await avatar.evaluate((el, nextHue) => {
      (el as HTMLElement).style.setProperty('--avatar-hue', String(nextHue));
    }, hue);
  }
}

async function setupTasksBoard(page: Page): Promise<void> {
  await expect(page.getByText('Confirm Kyoto guesthouse luggage drop-off')).toBeVisible();
  await expect(page.getByText('Book Shinkansen tickets for Kyoto–Nara')).toBeVisible();
  await expect(page.getByText('Waiting on Marcus Chen')).toBeVisible();
  await expect(page.getByText('Download offline Kyoto maps')).toBeVisible();
}

async function openDriveFolder(page: Page, folderName: string): Promise<void> {
  const rootTable = page.getByRole('table', { name: 'All files list' });
  await expect(rootTable).toBeVisible();
  await rootTable.getByRole('link', { name: folderName, exact: true }).click();
  await expect(page.getByRole('region', { name: folderName, exact: true })).toBeVisible();
}

async function selectKyotoCSVInTravel(page: Page): Promise<void> {
  await openDriveFolder(page, 'Travel');
  const travelTable = page.getByRole('table', { name: 'Travel list' });
  const row = travelTable.getByRole('row').filter({
    has: page.getByRole('link', { name: 'Kyoto-Walking-Plan.csv', exact: true }),
  });
  await expect(row).toBeVisible();
  // Click a non-link cell to select the row without opening the preview lightbox.
  await row.getByRole('cell').nth(1).click();
  await expect(page.getByText('1 selected')).toBeVisible();
}

async function setupDriveFilesDetails(page: Page): Promise<void> {
  await selectKyotoCSVInTravel(page);
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const details = page.getByRole('complementary', { name: 'Details', exact: true });
  await expect(details).toBeVisible();
  await expect(details.getByText('Kyoto-Walking-Plan.csv')).toBeVisible();
  await expect(details.getByText('Kyoto walking itinerary (Sam & Elena)')).toBeVisible();
}

async function setupWorkbench(page: Page): Promise<void> {
  await openKyotoThread(page);
  const toggle = page.getByTestId('workbench-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();
  const drawer = page.getByTestId('workbench-drawer');
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId('workbench-mini-calendar')).toBeVisible();
  await page.getByTestId('workbench-tab-scratchpad').click();
  await expect(page.getByTestId('workbench-panel-scratchpad')).toBeVisible();
  await expect(drawer.getByText('Quick notes')).toBeVisible();
  await expect(drawer.getByText("Philosopher's Path guesthouse")).toBeVisible();
}

async function setupAppearancePage(
  page: Page,
  expectedTheme: ShotTheme,
  options?: { scrollToAppearance?: boolean },
): Promise<void> {
  const appearanceHeading = page.getByRole('heading', { name: 'Appearance', exact: true });
  await expect(appearanceHeading).toBeVisible();
  const modeLabel = expectedTheme.mode === 'dark' ? 'Dark' : 'Light';
  await expect(page.getByRole('group', { name: 'Color mode' }).getByRole('radio', { name: modeLabel, exact: true }))
    .toBeChecked();
  const paletteLabel = expectedTheme.palette === 'tokyo-night' ? 'Tokyo Night' : 'Graphite';
  await expect(page.getByRole('group', { name: 'Palette' }).getByRole('radio', { name: paletteLabel, exact: true }))
    .toBeChecked();
  await expect.poll(() => page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    mode: document.documentElement.dataset.mode,
    surface: document.documentElement.dataset.surface,
  }))).toEqual({
    theme: expectedTheme.palette,
    mode: expectedTheme.mode,
    surface: expectedTheme.surface,
  });
  if (options?.scrollToAppearance) {
    await appearanceHeading.evaluate((el) => {
      const card = el.closest('section, article, [class*="card"]') ?? el;
      card.scrollIntoView({ block: 'start', behavior: 'instant' });
    });
    await expect(appearanceHeading).toBeInViewport();
    await expect(page.getByRole('group', { name: 'Palette' })).toBeInViewport();
    await expect(page.getByRole('group', { name: 'Surface' })).toBeInViewport();
  }
}

async function setupAdminOverview(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'System overview' })).toBeVisible();
  await expect(page.getByText('Healthy').first()).toBeVisible();
  await expect(page.getByText('Local default')).toBeVisible();
  await expect(page.getByText('Start-up reading', { exact: true })).toBeVisible();
}

async function setupDriveLightbox(page: Page): Promise<void> {
  await openDriveFolder(page, 'Photos');
  const photosRegion = page.getByRole('region', { name: 'Photos', exact: true });
  await photosRegion.getByRole('link', { name: 'Higashiyama-Sunset.svg', exact: true }).click();
  const lightbox = page.getByTestId('drive-lightbox');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByRole('heading', { name: 'Higashiyama-Sunset.svg', exact: true })).toBeVisible();
  const img = lightbox.locator('img').first();
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
}

async function setupMailCompose(page: Page): Promise<void> {
  await openKyotoThread(page);
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  const toInput = sheet.getByLabel('To', { exact: true });
  await toInput.fill('elena@northwind.example');
  // Wait for contact autocomplete and pick the suggestion deterministically so
  // Enter never races between raw address text and the formatted contact chip.
  const suggestion = sheet.getByRole('option', { name: /elena@northwind\.example/i }).first();
  await expect(suggestion).toBeVisible();
  await suggestion.click();
  await expect(sheet.getByRole('list', { name: 'To recipients', exact: true }))
    .toContainText('Elena Rostova <elena@northwind.example>');
  const editor = sheet.locator('[contenteditable="true"], textarea').first();
  await expect(editor).toBeVisible();
  await editor.click();
  const bodyText =
    'Hi Elena — Sam just sent over the updated four-day Kyoto walking map. Are we still on for coffee tomorrow morning?';
  // Wait on the draft save response carrying this body so an earlier
  // recipient-only autosave cannot let the "Saved" check pass prematurely.
  const draftSave = page.waitForResponse((response) => {
    const req = response.request();
    const method = req.method();
    if (method !== 'POST' && method !== 'PUT') return false;
    if (!new URL(response.url()).pathname.startsWith('/api/v1/mail/drafts')) return false;
    const postData = req.postData() ?? '';
    return response.ok() && postData.includes('four-day Kyoto walking map');
  });
  await editor.fill(bodyText);
  await draftSave;
  await expect(sheet.locator('.compose-status')).toHaveText('Saved');
  // Blur editor so there is no blinking text caret in the screenshot.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

async function cleanupMailCompose(page: Page): Promise<void> {
  const sheet = page.getByTestId('compose-sheet');
  if (!(await sheet.isVisible().catch(() => false))) return;
  const discardButton = sheet.getByRole('button', { name: 'Discard draft' });
  if (await discardButton.isVisible().catch(() => false)) {
    await discardButton.click();
    const confirm = page.getByRole('alertdialog', { name: 'Discard your changes?' })
      .getByRole('button', { name: 'Discard changes' });
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.click();
    }
    await expect(sheet).toHaveCount(0);
  }
}

async function setupSearchPalette(page: Page): Promise<void> {
  await setupTasksBoard(page);
  const input = page.getByTestId('header-search-input');
  await input.click();
  await input.fill('Kyoto');
  const dropdown = page.getByTestId('header-search-dropdown');
  await expect(dropdown).toBeVisible();
  await expect(dropdown.getByText('Download offline Kyoto maps')).toBeVisible();
  await expect(dropdown.getByText('Kyoto guesthouse confirmation & walking map').first()).toBeVisible();
  await expect(dropdown.getByTestId('header-search-scopes')).toBeVisible();
}

async function setupSettingsSync(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Use on other devices' })).toBeVisible();
  await expect(page.getByText('No calendar or contacts accounts yet')).toBeVisible();
  await expect(page.locator('input[readonly]').first()).toHaveValue(/\/dav\/maya-fe92b639f7de\//);
}

async function setupShareDialog(page: Page): Promise<void> {
  await selectKyotoCSVInTravel(page);
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByTestId('drive-share-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Kyoto walking itinerary (Sam & Elena)')).toBeVisible();
  await expect(dialog.locator('code').first()).toContainText('/s/nsTcJKFVs0JEgIkV8feNsA');
}

async function setupShortcutsCard(page: Page): Promise<void> {
  await setupTasksBoard(page);
  await page.keyboard.press('?');
  const card = page.getByTestId('shortcut-guide');
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();
  await expect(card.getByTestId('shortcut-card-settings-link')).toBeVisible();
}

/**
 * Checked-in shot list covering every README (`docs/images/`) and GitHub Wiki
 * (`<WIKI_DIR>/images/`) screenshot.
 */
export const SHOTS: readonly ShotEntry[] = [
  // --- README shots (8) ---
  {
    fileName: 'outpost-workspace.png',
    destination: 'readme',
    route: '/notes',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupNotesEditor,
  },
  {
    fileName: 'outpost-mail.png',
    destination: 'readme',
    route: '/mail',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupMailInbox,
  },
  {
    fileName: 'outpost-calendar.png',
    destination: 'readme',
    route: '/calendar',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupCalendarWeek,
  },
  {
    fileName: 'outpost-contacts.png',
    destination: 'readme',
    route: '/contacts',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupContactsCard,
  },
  {
    fileName: 'outpost-tasks.png',
    destination: 'readme',
    route: '/tasks',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupTasksBoard,
  },
  {
    fileName: 'outpost-drive.png',
    destination: 'readme',
    route: '/drive',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupDriveFilesDetails,
  },
  {
    fileName: 'outpost-workbench.png',
    destination: 'readme',
    route: '/mail',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupWorkbench,
  },
  {
    fileName: 'outpost-themes.png',
    destination: 'readme',
    route: '/settings/profile',
    theme: TOKYO_NIGHT_THEME,
    setup: (page) => setupAppearancePage(page, TOKYO_NIGHT_THEME, { scrollToAppearance: true }),
  },

  // --- Wiki shots (14) ---
  {
    fileName: 'admin-overview.png',
    destination: 'wiki',
    route: '/admin/system',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupAdminOverview,
  },
  {
    fileName: 'calendar-week.png',
    destination: 'wiki',
    route: '/calendar',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupCalendarWeek,
  },
  {
    fileName: 'contacts-card.png',
    destination: 'wiki',
    route: '/contacts',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupContactsCard,
  },
  {
    fileName: 'drive-files.png',
    destination: 'wiki',
    route: '/drive',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupDriveFilesDetails,
  },
  {
    fileName: 'drive-lightbox.png',
    destination: 'wiki',
    route: '/drive',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupDriveLightbox,
  },
  {
    fileName: 'mail-inbox.png',
    destination: 'wiki',
    route: '/mail',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupMailInbox,
  },
  {
    fileName: 'mail-compose.png',
    destination: 'wiki',
    route: '/mail',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupMailCompose,
    cleanup: cleanupMailCompose,
  },
  {
    fileName: 'notes-editor.png',
    destination: 'wiki',
    route: '/notes',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupNotesEditor,
  },
  {
    fileName: 'search-palette.png',
    destination: 'wiki',
    route: '/tasks',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupSearchPalette,
  },
  {
    fileName: 'settings-appearance.png',
    destination: 'wiki',
    route: '/settings/profile',
    theme: LIGHT_DEFAULT_THEME,
    setup: (page) => setupAppearancePage(page, LIGHT_DEFAULT_THEME),
  },
  {
    fileName: 'settings-sync.png',
    destination: 'wiki',
    route: '/settings/calendar-contacts',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupSettingsSync,
  },
  {
    fileName: 'share-dialog.png',
    destination: 'wiki',
    route: '/drive',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupShareDialog,
  },
  {
    fileName: 'shortcuts-card.png',
    destination: 'wiki',
    route: '/tasks',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupShortcutsCard,
  },
  {
    fileName: 'tasks-board.png',
    destination: 'wiki',
    route: '/tasks',
    theme: LIGHT_DEFAULT_THEME,
    setup: setupTasksBoard,
  },
];

const defaultReadmeDir = fileURLToPath(new URL('../../../docs/images', import.meta.url));

function getOutputDirs(): OutputDirs {
  return {
    readmeDir: process.env.OUTPOST_DOCS_README_DIR?.trim() || defaultReadmeDir,
    wikiDir: process.env.OUTPOST_DOCS_WIKI_DIR?.trim() || undefined,
  };
}

type SessionCookie = { name: string; value: string };

async function loginSessionCookie(origin: string, email: string, password: string): Promise<SessionCookie> {
  const response = await fetch(origin + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ identifier: email, password }),
  });
  if (!response.ok) {
    throw new Error(`Showcase login failed (${response.status}): ${await response.text()}`);
  }
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const header of setCookies) {
    const match = /^((?:__Host-)?outpost_session)=([^;]+)/.exec(header);
    if (match?.[1] && match[2]) return { name: match[1], value: match[2] };
  }
  throw new Error('Showcase login returned no session cookie');
}

async function patchPreferences(origin: string, sessionCookie: SessionCookie, prefs: Record<string, unknown>): Promise<void> {
  const response = await fetch(origin + '/api/v1/me/preferences', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Cookie: `${sessionCookie.name}=${sessionCookie.value}`,
    },
    body: JSON.stringify(prefs),
  });
  if (!response.ok) {
    throw new Error(`Updating showcase preferences failed (${response.status}): ${await response.text()}`);
  }
}

async function installStabilizers(context: BrowserContext, instance: DocsInstance): Promise<void> {
  await context.route('**/api/v1/admin/system/overview', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const data = await response.json() as SystemOverviewLike;
    await route.fulfill({
      response,
      json: stabilizeAdminOverview(data, instance.dataDir, instance.seed.anchor),
    });
  });

  await context.route('**/api/v1/admin/system/readings', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const data = await response.json() as SystemReadingsPayloadLike;
    await route.fulfill({
      response,
      json: stabilizeAdminReadings(data, instance.seed.anchor),
    });
  });

  await context.route('**/api/v1/me/dav', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const data = await response.json() as DAVSetupLike;
    await route.fulfill({
      response,
      json: stabilizeDAVSetup(data),
    });
  });

  await context.route('**/api/v1/shares**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const data = await response.json() as ShareLinksPayloadLike;
    if (!Array.isArray(data.items)) {
      await route.fulfill({ response });
      return;
    }
    await route.fulfill({
      response,
      json: stabilizeShareLinks(data),
    });
  });
}

async function waitForVisualSettle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
}

// Guard test registration so Vitest can import SHOTS for unit tests without running Playwright.
if (!process.env.VITEST) {
  test.describe.serial('docs screenshots', () => {
    let instance: DocsInstance;
    let sessionCookie: SessionCookie;
    let optimizeFile: ((filePath: string) => Promise<void>) | undefined;
    const results: ShotWriteResult[] = [];
    let skippedWikiCount = 0;

    test.beforeAll(async () => {
      const oxipngBin = resolveOxipngBin();
      optimizeFile = oxipngBin ? (filePath) => optimizePNGFile(filePath, oxipngBin) : undefined;
      instance = await startShowcaseInstance();
      sessionCookie = await loginSessionCookie(instance.origin, instance.seed.email, instance.seed.password);
      // Confirm Master Key backup so the setup banner does not appear over workspace shots.
      const backupConfirm = await fetch(instance.origin + '/api/v1/admin/master-key/backup-notice/confirm', {
        method: 'POST',
        headers: {
          Origin: instance.origin,
          Cookie: `${sessionCookie.name}=${sessionCookie.value}`,
        },
      });
      if (!backupConfirm.ok) {
        throw new Error(`Confirming Master Key backup failed (${backupConfirm.status}): ${await backupConfirm.text()}`);
      }
      // Keep opening the Kyoto thread from racing with short_pause auto-mark-read.
      await patchPreferences(instance.origin, sessionCookie, {
        mail_mark_read_delay: 'manual',
      });
    });

    test.afterAll(async () => {
      if (results.length > 0 || skippedWikiCount > 0) {
        console.log(formatShotSummary(results, skippedWikiCount));
      }
      if (instance) {
        await instance.stop();
      }
    });

    for (const shot of SHOTS) {
      test(`[${shot.destination}] ${shot.fileName}`, async ({ browser }) => {
        const dirs = getOutputDirs();
        const outputPath = resolveShotOutputPath(shot.destination, shot.fileName, dirs);
        if (outputPath === null) {
          skippedWikiCount += 1;
          test.skip(true, 'WIKI_DIR is not set');
          return;
        }

        await patchPreferences(instance.origin, sessionCookie, {
          theme: shot.theme.palette,
          mode: shot.theme.mode,
          surface: shot.theme.surface,
        });

        const context = await browser.newContext({
          baseURL: instance.origin,
          ignoreHTTPSErrors: true,
          viewport: { width: 1440, height: 900 },
          deviceScaleFactor: 2,
          colorScheme: shot.theme.mode,
          reducedMotion: 'reduce',
          serviceWorkers: 'block',
        });

        try {
          await context.addCookies([{
            name: sessionCookie.name,
            value: sessionCookie.value,
            url: instance.origin,
            httpOnly: true,
            sameSite: 'Lax',
            secure: instance.origin.startsWith('https:'),
          }]);
          await installStabilizers(context, instance);

          const page = await context.newPage();
          await page.clock.setFixedTime(new Date(instance.seed.anchor));
          await page.goto(shot.route);
          await expect.poll(() => page.evaluate(() => ({
            theme: document.documentElement.dataset.theme,
            mode: document.documentElement.dataset.mode,
            surface: document.documentElement.dataset.surface,
          }))).toEqual({
            theme: shot.theme.palette,
            mode: shot.theme.mode,
            surface: shot.theme.surface,
          });
          await shot.setup(page);
          // Park the cursor in the bottom-right gutter so no button keeps a hover style.
          await page.mouse.move(1439, 899);
          await waitForVisualSettle(page);

          const png = await page.screenshot({
            type: 'png',
            animations: 'disabled',
          });
          const written = await writeImageIfChanged(outputPath, png, {
            ...DEFAULT_IMAGE_DIFF_OPTIONS,
            optimizeFile,
          });
          results.push({
            ...written,
            fileName: shot.fileName,
            destination: shot.destination,
          });

          if (shot.cleanup) {
            await shot.cleanup(page);
          }
        } finally {
          await context.close();
        }
      });
    }
  });
}
