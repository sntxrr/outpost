import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { admin, expect, post, setPreferences, test } from './instance';

const LONG_MARKDOWN = [
  '# Drive Markdown Guide',
  '',
  'Standalone Markdown files opened in Drive should scroll inside CodeMirror alone.',
  '',
  ...Array.from({ length: 80 }, (_, index) => `Line ${index + 1}: Sample documentation content for viewport-bounded scrolling.`),
  '',
].join('\n');

async function measureEditorBounds(page: Page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const surface = document.querySelector<HTMLElement>('[data-pillar="drive"] .notes-editor-surface');
    const scroller = surface?.querySelector<HTMLElement>('.cm-scroller');
    const surfaceStyle = surface ? getComputedStyle(surface) : null;
    const surfaceRect = surface?.getBoundingClientRect() ?? null;
    const railPillars = document.querySelector<HTMLElement>('.rail-pillars');
    const railRect = railPillars && railPillars.offsetParent !== null ? railPillars.getBoundingClientRect() : null;
    return {
      docScrollHeight: doc.scrollHeight,
      docClientHeight: doc.clientHeight,
      docScrollWidth: doc.scrollWidth,
      docClientWidth: doc.clientWidth,
      docScrollTop: doc.scrollTop,
      cmScrollHeight: scroller?.scrollHeight ?? 0,
      cmClientHeight: scroller?.clientHeight ?? 0,
      cmScrollTop: scroller?.scrollTop ?? 0,
      surfaceMarginTop: surfaceStyle ? parseFloat(surfaceStyle.marginTop) : -1,
      surfaceMarginBottom: surfaceStyle ? parseFloat(surfaceStyle.marginBottom) : -1,
      surfaceBottom: surfaceRect?.bottom ?? 0,
      railTop: railRect?.top ?? null,
    };
  });
}

async function seedLongDriveMarkdown(dataDir: string, context: Parameters<typeof post>[0], origin: string) {
  const filesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
  await writeFile(join(filesDir, 'LongGuide.md'), LONG_MARKDOWN);
  await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
  await post(context, origin, '/drive/rescan');
}

test.describe('Drive embedded Markdown editor', () => {
  test.use({ driveSeed: admin });

  test('bounds editor to remaining viewport height on desktop across sizes and surfaces without affecting folder browsing', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await seedLongDriveMarkdown(dataDir, context, origin);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list', exact: true }).getByRole('link', { name: 'LongGuide.md', exact: true }).click();

    const editorPane = page.getByTestId('note-editor-pane');
    await expect(editorPane).toBeVisible();
    await expect(editorPane.locator('.cm-content')).toContainText('Line 1:');
    await expect(page.locator('.pillar-bar-top')).toBeVisible();

    // Desktop 1440x900: zero document overflow; CodeMirror owns vertical scrolling alone.
    await expect.poll(async () => {
      const m = await measureEditorBounds(page);
      return m.cmScrollHeight > m.cmClientHeight + 200;
    }).toBe(true);

    const desktop1440 = await measureEditorBounds(page);
    expect(desktop1440.docScrollHeight).toBeLessThanOrEqual(desktop1440.docClientHeight + 1);
    expect(desktop1440.docScrollWidth).toBeLessThanOrEqual(desktop1440.docClientWidth);
    expect(desktop1440.cmScrollHeight).toBeGreaterThan(desktop1440.cmClientHeight + 200);

    // Scrolling CodeMirror moves only the inner scroller, never documentElement.
    await editorPane.locator('.cm-scroller').evaluate((el) => { el.scrollTop = 400; });
    const afterScroll = await measureEditorBounds(page);
    expect(afterScroll.cmScrollTop).toBeGreaterThan(100);
    expect(afterScroll.docScrollTop).toBe(0);

    // Sidebar closed keeps the same single-scroll bounds.
    await page.getByTestId('sidebar-toggle').click();
    await expect(page.getByTestId('pillar-sidebar')).toBeHidden();
    const sidebarClosed = await measureEditorBounds(page);
    expect(sidebarClosed.docScrollHeight).toBeLessThanOrEqual(sidebarClosed.docClientHeight + 1);
    expect(sidebarClosed.docScrollWidth).toBeLessThanOrEqual(sidebarClosed.docClientWidth);
    await page.getByTestId('sidebar-toggle').click();
    await expect(page.getByTestId('pillar-sidebar')).toBeVisible();

    // Desktop 1280x800: zero document overflow and CodeMirror still owns scrolling.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(async () => (await measureEditorBounds(page)).docClientHeight).toBe(800);
    const desktop1280 = await measureEditorBounds(page);
    expect(desktop1280.docScrollHeight).toBeLessThanOrEqual(desktop1280.docClientHeight + 1);
    expect(desktop1280.docScrollWidth).toBeLessThanOrEqual(desktop1280.docClientWidth);
    expect(desktop1280.cmScrollHeight).toBeGreaterThan(desktop1280.cmClientHeight + 200);

    // Surface styles (inset, hybrid, flat) in Light and Dark modes stay viewport-bounded and visually distinct.
    for (const [surface, mode] of [
      ['inset', 'light'],
      ['hybrid', 'dark'],
      ['flat', 'dark'],
    ] as const) {
      await setPreferences(context, origin, { surface, mode });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-surface', surface);
      await expect(editorPane.locator('.cm-content')).toContainText('Line 1:');
      const m = await measureEditorBounds(page);
      expect(m.docScrollHeight).toBeLessThanOrEqual(m.docClientHeight + 1);
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.docClientWidth);
      expect(m.cmScrollHeight).toBeGreaterThan(m.cmClientHeight + 200);
      if (surface === 'flat') {
        expect(m.surfaceMarginTop).toBe(0);
        expect(m.surfaceMarginBottom).toBe(0);
      } else {
        expect(m.surfaceMarginTop).toBeGreaterThan(0);
        expect(m.surfaceMarginBottom).toBeGreaterThan(0);
      }
    }

    // Returning to the folder restores normal Drive browsing cleanly.
    await editorPane.getByRole('link', { name: 'Back to folder', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Files list', exact: true })).toBeVisible();
    await expect(editorPane).toHaveCount(0);
    await expect(page.locator('.pillar-bar-top')).toBeVisible();
  });

  test.describe('on a phone', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test('omits empty top bar above editor toolbar and keeps single-scroll bounds', async ({
      page,
      context,
      origin,
      dataDir,
    }) => {
      await seedLongDriveMarkdown(dataDir, context, origin);

      await page.goto('/drive');
      await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).tap();
      await page.getByRole('table', { name: 'Files list', exact: true }).getByRole('link', { name: 'LongGuide.md', exact: true }).tap();

      const editorPane = page.getByTestId('note-editor-pane');
      await expect(editorPane).toBeVisible();
      await expect(editorPane.locator('.cm-content')).toContainText('Line 1:');
      await expect(editorPane.getByRole('link', { name: 'Back to folder', exact: true })).toBeVisible();
      await expect(editorPane.getByRole('button', { name: 'Styled', exact: true })).toBeVisible();
      await expect(editorPane.getByRole('button', { name: 'Raw', exact: true })).toBeVisible();

      // No empty 44px .pillar-bar-top strip stacks above the editor toolbar on phone.
      await expect(page.locator('.pillar-bar-top')).toHaveCount(0);
      const headerGap = await page.evaluate(() => {
        const editorHeader = document.querySelector<HTMLElement>('.notes-editor-header')!;
        const notices = [...document.querySelectorAll<HTMLElement>('.workspace-main > .shell-notice')].filter(
          (el) => el.getBoundingClientRect().height > 0,
        );
        const anchorAbove = notices.at(-1) ?? document.querySelector<HTMLElement>('.workspace-header')!;
        return editorHeader.getBoundingClientRect().top - anchorAbove.getBoundingClientRect().bottom;
      });
      expect(headerGap).toBeLessThanOrEqual(2);
      expect(headerGap).toBeGreaterThanOrEqual(-1);

      // Zero outer document overflow; CodeMirror scrolls alone above the bottom nav bar.
      await expect.poll(async () => {
        const m = await measureEditorBounds(page);
        return m.cmScrollHeight > m.cmClientHeight + 200;
      }).toBe(true);

      const phoneBounds = await measureEditorBounds(page);
      expect(phoneBounds.docScrollHeight).toBeLessThanOrEqual(phoneBounds.docClientHeight + 1);
      expect(phoneBounds.docScrollWidth).toBeLessThanOrEqual(phoneBounds.docClientWidth);
      expect(phoneBounds.cmScrollHeight).toBeGreaterThan(phoneBounds.cmClientHeight + 200);
      expect(phoneBounds.railTop).not.toBeNull();
      expect(phoneBounds.surfaceBottom).toBeLessThanOrEqual(phoneBounds.railTop! + 1);

      await editorPane.locator('.cm-scroller').evaluate((el) => { el.scrollTop = 400; });
      const afterScroll = await measureEditorBounds(page);
      expect(afterScroll.cmScrollTop).toBeGreaterThan(100);
      expect(afterScroll.docScrollTop).toBe(0);

      // Going back to the folder restores Drive's phone header bar normally.
      await editorPane.getByRole('link', { name: 'Back to folder', exact: true }).tap();
      await expect(page.getByRole('table', { name: 'Files list', exact: true })).toBeVisible();
      await expect(page.locator('.pillar-bar-top')).toBeVisible();
      await expect(page.locator('.drive-phone-header')).toBeVisible();
    });
  });

  test('renders inline #tag pills in Drive Styled Markdown that unfold on cursor entry and stay plain in Raw mode', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const filesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files');
    const docPath = join(filesDir, 'TaggedGuide.md');
    const source = '# TaggedGuide\n\nReview #design/system alongside `#code` and #123.\n\nFooter line.\n';
    await writeFile(docPath, source);
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list', exact: true }).getByRole('link', { name: 'TaggedGuide.md', exact: true }).click();

    const editorPane = page.getByTestId('note-editor-pane');
    const editorHost = editorPane.getByTestId('markdown-editor');
    const content = editorHost.locator('.cm-content');
    await expect(editorHost).toHaveAttribute('data-mode', 'styled');
    await expect(content).toContainText('Review #design/system');

    const pill = content.locator('.cm-styled-tag.tag-pill[data-tag="design/system"]');
    await expect(pill).toHaveText('#design/system');
    await expect(content.locator('.cm-styled-tag[data-tag="code"]')).toHaveCount(0);
    await expect(content.locator('.cm-styled-tag[data-tag="123"]')).toHaveCount(0);

    // Normal click places cursor inside the tag and unfolds it; moving cursor away folds it back.
    await pill.click();
    await expect(content).toBeFocused();
    await expect(pill).toHaveCount(0);
    await content.press('ControlOrMeta+End');
    await expect(pill).toHaveText('#design/system');

    // Raw mode keeps literal text with zero pills; bytes on disk remain lossless.
    await editorPane.getByRole('button', { name: 'Raw', exact: true }).click();
    await expect(editorHost).toHaveAttribute('data-mode', 'raw');
    await expect(content.locator('.cm-styled-tag')).toHaveCount(0);
    await editorPane.getByRole('button', { name: 'Styled', exact: true }).click();
    await expect(pill).toHaveText('#design/system');
    expect(await readFile(docPath, 'utf8')).toBe(source);

    // Cmd/Ctrl+Click on a styled #tag pill in Drive Markdown navigates to Notes filtered by that Tag.
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await pill.click({ modifiers: [modKey] });
    await expect(page).toHaveURL(/\/notes\?.*tags=.*design%2Fsystem/);
    await expect(page.getByRole('button', { name: 'Remove tag #design/system' })).toBeVisible();
  });

  test('Escape blurs Drive Markdown editor to non-text pane so Backspace and Delete never trash the file and ? opens shortcuts', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    await seedLongDriveMarkdown(dataDir, context, origin);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/drive');
    await page.getByRole('table', { name: 'All files list' }).getByRole('link', { name: 'Files', exact: true }).click();
    await page.getByRole('table', { name: 'Files list', exact: true }).getByRole('link', { name: 'LongGuide.md', exact: true }).click();

    const editorPane = page.getByTestId('note-editor-pane');
    const content = editorPane.getByTestId('markdown-editor').locator('.cm-content');
    const shortcutGuide = page.getByTestId('shortcut-guide');
    await expect(content).toBeVisible();

    const trashRequests: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && /\/api\/v1\/drive\/trash(\/impact)?$/.test(new URL(req.url()).pathname)) {
        trashRequests.push(req.url());
      }
    });

    await content.click();
    await expect(content).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(editorPane).toBeFocused();
    await expect(content).not.toBeFocused();

    // Backspace and Delete after Escape blur must never trash the open Drive Markdown file,
    // and global ? opens the shortcut guide immediately from the blurred editor pane.
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await page.keyboard.press('?');
    await expect(shortcutGuide).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(shortcutGuide).toHaveCount(0);
    expect(trashRequests).toEqual([]);
    await expect(page.getByTestId('toast')).toHaveCount(0);
    await expect(editorPane).toBeVisible();

    // Returning to the folder confirms the file is still present and untrashed.
    await editorPane.getByRole('link', { name: 'Back to folder', exact: true }).click();
    await expect(page.getByRole('table', { name: 'Files list', exact: true }).getByRole('link', { name: 'LongGuide.md', exact: true })).toBeVisible();
  });
});
