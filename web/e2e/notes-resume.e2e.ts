import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { admin, expect, post, test } from './instance';

function makeLongNote(
  prefix: string,
  options: { frontmatter?: boolean; leadingTitle?: string; lines?: number; richBlocks?: boolean } = {},
) {
  const parts: string[] = [];
  if (options.frontmatter) {
    parts.push('---', `title: ${prefix}`, 'tags: [resume-test]', '---');
  }
  if (options.leadingTitle) {
    parts.push(`# ${options.leadingTitle}`, '');
  }
  const total = options.lines ?? 110;
  for (let i = 1; i <= total; i++) {
    if (i === 8) {
      parts.push(`## ${prefix} Early Heading`, '');
    } else if (i === 85) {
      parts.push(`## ${prefix} Deep Heading`, '');
    } else if (options.richBlocks && i % 10 === 0) {
      parts.push(
        `# ${prefix} Major Section ${i}`,
        '',
        `> Callout quote in section ${i} that adds variable Styled height above deeper lines.`,
        '',
        '```ts',
        `export const section${i} = ${i};`,
        `console.log("${prefix}", section${i});`,
        '```',
        '',
      );
    }
    parts.push(
      `${prefix} paragraph ${String(i).padStart(3, '0')}: ` +
      'Detailed writing line that keeps the note tall enough to scroll cleanly across desktop panes.',
      '',
    );
  }
  return parts.join('\n');
}

async function scrollEditorTo(scroller: Locator, targetTop: number) {
  await scroller.evaluate((el, top) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  }, targetTop);
}

async function readScrollTop(scroller: Locator): Promise<number> {
  return scroller.evaluate((el) => Math.round(el.scrollTop));
}

async function getLineViewportOffset(scroller: Locator, text: string): Promise<number | null> {
  return scroller.evaluate((el, needle) => {
    const rect = el.getBoundingClientRect();
    for (const line of el.querySelectorAll<HTMLElement>('.cm-line')) {
      if (!(line.textContent ?? '').includes(needle)) continue;
      const lr = line.getBoundingClientRect();
      if (lr.bottom > rect.top + 2 && lr.top < rect.bottom - 2) {
        return Math.round(lr.top - rect.top);
      }
    }
    return null;
  }, text);
}

async function isTextVisibleInScroller(scroller: Locator, text: string): Promise<boolean> {
  return (await getLineViewportOffset(scroller, text)) !== null;
}

/**
 * Waits until CodeMirror renders a paragraph line near the center of the
 * scroller viewport (avoiding offscreen buffer lines) and clicks it without
 * shifting scroll.
 */
async function clickVisibleParagraph(scroller: Locator, editor: Locator, prefix: string): Promise<string> {
  let marker: string | null = null;
  await expect
    .poll(async () => {
      marker = await scroller.evaluate((el, linePrefix) => {
        const rect = el.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        let bestText: string | null = null;
        let bestDist = Infinity;
        for (const line of el.querySelectorAll<HTMLElement>('.cm-line')) {
          const text = line.textContent ?? '';
          if (!text.startsWith(`${linePrefix} paragraph `)) continue;
          const lr = line.getBoundingClientRect();
          if (lr.top < rect.top + 8 || lr.bottom > rect.bottom - 8) continue;
          const dist = Math.abs((lr.top + lr.bottom) / 2 - midY);
          if (dist < bestDist) {
            bestDist = dist;
            bestText = text.slice(0, `${linePrefix} paragraph 000:`.length);
          }
        }
        return bestText;
      }, prefix);
      return marker;
    })
    .toBeTruthy();

  const target = editor.locator('.cm-line', { hasText: marker! }).first();
  await expect(target).toBeVisible();
  await target.click();
  return marker!;
}

async function openEmailPillar(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  await rail.getByRole('link', { name: 'Mail' }).click();
  await expect(page).toHaveURL(/\/mail/);
  await expect(page.locator('[data-testid="pillar-frame"][data-pillar="mail"]')).toBeVisible();
}

async function openNotesPillar(page: Page) {
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  await rail.getByRole('link', { name: 'Notes' }).click();
  await expect(page).toHaveURL(/\/notes/);
  await expect(page.locator('[data-testid="pillar-frame"][data-pillar="notes"]')).toBeVisible();
}

test.describe('Notes editor cursor and scroll resume', () => {
  test.use({ driveSeed: admin });

  test('restores scroll and cursor across Pillar switches, Note switches, Cmd/Ctrl+E, rich headings/code, and Drive Markdown', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const userRoot = join(dataDir, 'storage', 'users', 'drive-smoke');
    await mkdir(join(userRoot, 'Notes'), { recursive: true });
    await mkdir(join(userRoot, 'Documents'), { recursive: true });
    await writeFile(
      join(userRoot, 'Notes', 'Alpha.md'),
      makeLongNote('Alpha', { frontmatter: true, lines: 120, richBlocks: true }),
    );
    await writeFile(
      join(userRoot, 'Notes', 'Beta.md'),
      makeLongNote('Beta', { lines: 120 }),
    );
    await writeFile(
      join(userRoot, 'Documents', 'StandaloneLong.md'),
      makeLongNote('DriveDoc', { lines: 120, richBlocks: true }),
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^Alpha/ }).click();

    const editorHost = page.getByTestId('markdown-editor');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');
    await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect(editor).toBeVisible();
    // YAML frontmatter starts concealed in Styled mode.
    await expect(editor).not.toContainText('tags: [resume-test]');

    // Scroll deep past multiple H1 headings, blockquotes, and code blocks, then place cursor.
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(2000);
    await scrollEditorTo(scroller, 2200);
    const alphaMarker = await clickVisibleParagraph(scroller, editor, 'Alpha');
    const savedAlphaOffset = await getLineViewportOffset(scroller, alphaMarker);
    expect(savedAlphaOffset).not.toBeNull();
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    // Switch to Mail (another Pillar) immediately — unmount flushes synchronously.
    await openEmailPillar(page);

    // Watch the DOM while returning to Notes to ensure the warm in-memory note never flashes "Opening note…".
    await page.evaluate(() => {
      const w = window as unknown as { __sawOpeningNote?: boolean; __openingObserver?: MutationObserver };
      w.__sawOpeningNote = false;
      const check = () => {
        if (document.body.textContent?.includes('Opening note')) {
          w.__sawOpeningNote = true;
        }
      };
      w.__openingObserver?.disconnect();
      w.__openingObserver = new MutationObserver(check);
      w.__openingObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    });

    // Return to Notes: Alpha auto-resumes with the exact paragraph at the same viewport offset and cursor intact.
    await openNotesPillar(page);
    await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
    const sawOpeningNote = await page.evaluate(() => {
      const w = window as unknown as { __sawOpeningNote?: boolean; __openingObserver?: MutationObserver };
      w.__openingObserver?.disconnect();
      return Boolean(w.__sawOpeningNote);
    });
    expect(sawOpeningNote).toBe(false);
    await expect
      .poll(async () => {
        const offset = await getLineViewportOffset(scroller, alphaMarker);
        return offset === null ? Infinity : Math.abs(offset - savedAlphaOffset!);
      })
      .toBeLessThanOrEqual(24);
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(1000);
    // Frontmatter remains concealed after restore.
    await expect(editor).not.toContainText('tags: [resume-test]');

    // Focus the editor without clicking (preserves restored selection) and type to prove exact caret placement.
    await editor.focus();
    await page.keyboard.type(' [PILLAR-RESUME]');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText('[PILLAR-RESUME]');

    // Switching between Styled and Raw mode (Cmd/Ctrl+E) preserves cursor and keeps the active line visible.
    const styledTopBeforeToggle = await readScrollTop(scroller);
    await editor.press('ControlOrMeta+e');
    await expect(editorHost).toHaveAttribute('data-mode', 'raw');
    await expect(editor.locator('.cm-activeLine')).toContainText('[PILLAR-RESUME]');
    await expect.poll(() => isTextVisibleInScroller(scroller, '[PILLAR-RESUME]')).toBe(true);

    await editor.press('ControlOrMeta+e');
    await expect(editorHost).toHaveAttribute('data-mode', 'styled');
    await expect.poll(() => isTextVisibleInScroller(scroller, alphaMarker)).toBe(true);
    expect(Math.abs((await readScrollTop(scroller)) - styledTopBeforeToggle)).toBeLessThanOrEqual(150);
    await editor.focus();
    await page.keyboard.type(' [AFTER-TOGGLE]');
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText('[AFTER-TOGGLE]');
    await expect(page.getByTestId('note-save-status')).toContainText('Saved');
    const alphaOffsetAfterEdit = await getLineViewportOffset(scroller, alphaMarker);
    expect(alphaOffsetAfterEdit).not.toBeNull();

    // Switch to Beta, scroll to a distinct deep spot, and place cursor there.
    await list.getByRole('link', { name: /^Beta/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Beta');
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 2000);
    const betaMarker = await clickVisibleParagraph(scroller, editor, 'Beta');
    const savedBetaOffset = await getLineViewportOffset(scroller, betaMarker);
    expect(savedBetaOffset).not.toBeNull();
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    // Switch back to Alpha -> restores Alpha's exact paragraph at the same viewport offset.
    await list.getByRole('link', { name: /^Alpha/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect
      .poll(async () => {
        const offset = await getLineViewportOffset(scroller, alphaMarker);
        return offset === null ? Infinity : Math.abs(offset - alphaOffsetAfterEdit!);
      })
      .toBeLessThanOrEqual(24);
    await expect(editor.locator('.cm-line', { hasText: alphaMarker })).toContainText('[AFTER-TOGGLE]');

    // Switch back to Beta -> restores Beta's exact paragraph at the same viewport offset and caret.
    await list.getByRole('link', { name: /^Beta/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Beta');
    await expect
      .poll(async () => {
        const offset = await getLineViewportOffset(scroller, betaMarker);
        return offset === null ? Infinity : Math.abs(offset - savedBetaOffset!);
      })
      .toBeLessThanOrEqual(24);
    await editor.focus();
    await page.keyboard.type(' [BETA-OK]');
    await expect(editor.locator('.cm-line', { hasText: betaMarker })).toContainText('[BETA-OK]');
    await expect(page.getByTestId('note-save-status')).toContainText('Saved');

    // Standalone Drive Markdown also remembers its document-anchored scroll and cursor.
    await page.goto('/drive');
    await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Documents' }).click();
    await page.getByRole('link', { name: 'StandaloneLong.md' }).click();
    await expect(editor).toBeVisible();
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1500);
    await scrollEditorTo(scroller, 1600);
    const driveMarker = await clickVisibleParagraph(scroller, editor, 'DriveDoc');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1200);

    await page.getByRole('link', { name: 'Back to folder' }).click();
    await expect(page.getByRole('link', { name: 'StandaloneLong.md' })).toBeVisible();
    await page.getByRole('link', { name: 'StandaloneLong.md' }).click();
    await expect(editor).toBeVisible();
    await expect.poll(() => isTextVisibleInScroller(scroller, driveMarker)).toBe(true);
    await editor.focus();
    await page.keyboard.type(' [DRIVE-OK]');
    await expect(editor.locator('.cm-line', { hasText: driveMarker })).toContainText('[DRIVE-OK]');
  });

  test('enforces precedence: autoFocusTitle > explicit Outline/wikilink jump > remembered position, and skips concealed frontmatter', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'Target.md'),
      makeLongNote('Target', { frontmatter: true, lines: 120 }),
    );
    await writeFile(
      join(notesDir, 'Hub.md'),
      'Jump to [[Target#Target Early Heading|Early section]].\n',
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const list = page.getByRole('navigation', { name: 'Notes list' });
    const editorHost = page.getByTestId('markdown-editor');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');

    // Open Target and save a deep position.
    await list.getByRole('link', { name: /^Target/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Target');
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);
    await scrollEditorTo(scroller, 2000);
    await clickVisibleParagraph(scroller, editor, 'Target');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    // 1. Outline click overrides the deep spot and jumps near the top.
    await page.getByRole('button', { name: 'Note info' }).click();
    await page.getByText('Outline & links', { exact: true }).click();
    await page.locator('.notes-outline-list').getByRole('button', { name: 'Target Early Heading' }).click();
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(700);
    await expect(editor.locator('.cm-activeLine')).toContainText('Target Early Heading');

    // Scroll deep again, then switch to Hub so Target has a saved deep position in localStorage.
    await scrollEditorTo(scroller, 2000);
    await clickVisibleParagraph(scroller, editor, 'Target');
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Hub');

    // 2. Explicit wikilink ?line=N jump beats the remembered deep position.
    await editor.getByRole('link', { name: 'Early section' }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Target');
    await expect(page).toHaveURL(/[?&]line=\d+/);
    await expect.poll(() => readScrollTop(scroller)).toBeLessThan(700);
    await expect(editor.locator('.cm-activeLine')).toContainText('Target Early Heading');

    // Scroll deep again and switch back to Hub.
    await scrollEditorTo(scroller, 2000);
    await clickVisibleParagraph(scroller, editor, 'Target');
    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Hub');

    // 3. autoFocusTitle (Rename from list row menu) beats the remembered deep position.
    const targetRow = list.locator('.notes-list-row', { hasText: 'Target' });
    await targetRow.hover();
    await targetRow.locator('.notes-row-menu').click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const titleInput = page.getByTestId('note-title-input');
    await expect(titleInput).toHaveValue('Target');
    await expect(titleInput).toBeFocused();
    await expect.poll(() => readScrollTop(scroller)).toBe(0);

    // 4. Stored caret inside frontmatter is clamped past concealed frontmatter in Styled mode.
    await list.getByRole('link', { name: /^Hub/ }).click();
    await expect(titleInput).toHaveValue('Hub');
    await page.evaluate(() => {
      const posKey = Object.keys(localStorage).find((k) => k.startsWith('outpost.notes.positions.'));
      if (!posKey) throw new Error('Expected outpost.notes.positions.* entry in localStorage');
      const payload = JSON.parse(localStorage.getItem(posKey) ?? '{}') as {
        v: number;
        entries: Array<{ key: string; anchor: number; head: number; scrollTop: number; scrollLeft: number; topPos?: number }>;
      };
      for (const entry of payload.entries) {
        entry.anchor = 4;
        entry.head = 4;
        entry.scrollTop = 500;
        delete entry.topPos;
      }
      localStorage.setItem(posKey, JSON.stringify(payload));
    });
    await list.getByRole('link', { name: /^Target/ }).click();
    await expect(titleInput).toHaveValue('Target');
    await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(400);
    // Frontmatter stays hidden (not revealed by anchor: 4) and caret was clamped to the first body line.
    await expect(editor).not.toContainText('tags: [resume-test]');
    await editor.focus();
    await page.keyboard.type('[AFTER-FM] ');
    await expect(editor).toContainText('[AFTER-FM] Target paragraph 001:');
    await expect(editor).not.toContainText('tags: [resume-test]');
  });

  test('keeps full-pane Scratchpad and Workbench Scratchpad scroll and cursor positions independent', async ({
    page,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });

    const longScratchpad = makeLongNote('Scratch', { lines: 110 });
    const getRes = await context.request.get(`${origin}/api/v1/notes/scratchpad`);
    await expect(getRes).toBeOK();
    const initial = (await getRes.json()) as { etag: string };
    const putRes = await context.request.put(`${origin}/api/v1/notes/scratchpad`, {
      headers: {
        Origin: origin,
        'If-Match': initial.etag,
      },
      data: { content: longScratchpad },
    });
    await expect(putRes).toBeOK();

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes?view=scratchpad');

    const fullHost = page.getByTestId('notes-scratchpad-editor');
    const fullScroller = fullHost.locator('.cm-scroller');
    const fullEditor = fullHost.locator('.cm-content');
    await expect(fullEditor).toBeVisible();
    await expect.poll(() => fullScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);

    // Scroll full-pane Scratchpad deep down and place cursor there.
    await scrollEditorTo(fullScroller, 1300);
    const fullMarker = await clickVisibleParagraph(fullScroller, fullEditor, 'Scratch');
    const savedFullTop = await readScrollTop(fullScroller);
    expect(savedFullTop).toBeGreaterThan(1000);

    // Open Workbench Scratchpad alongside full-pane Scratchpad.
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    const wbHost = page.getByTestId('workbench-scratchpad-editor');
    const wbScroller = wbHost.locator('.cm-scroller');
    const wbEditor = wbHost.locator('.cm-content');
    await expect(wbEditor).toBeVisible();
    await expect.poll(() => wbScroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000);

    // Workbench Scratchpad starts at top (does NOT inherit full-pane Scratchpad's scroll).
    expect(await readScrollTop(wbScroller)).toBe(0);

    // Scroll Workbench Scratchpad to a distinct mid-level offset and place cursor there.
    await scrollEditorTo(wbScroller, 360);
    const wbMarker = await clickVisibleParagraph(wbScroller, wbEditor, 'Scratch');
    const savedWbTop = await readScrollTop(wbScroller);
    expect(savedWbTop).toBeGreaterThan(250);
    expect(savedWbTop).toBeLessThan(savedFullTop - 400);

    // Full-pane Scratchpad was NOT jumped by scrolling Workbench Scratchpad.
    expect(Math.abs((await readScrollTop(fullScroller)) - savedFullTop)).toBeLessThanOrEqual(40);

    // Close Workbench drawer, switch to Mail, then return to full-pane Scratchpad via the Pillar rail.
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeHidden();
    await openEmailPillar(page);

    await openNotesPillar(page);
    await page.getByRole('navigation', { name: 'Note Folders' }).getByRole('button', { name: 'Scratchpad' }).click();
    await expect(fullEditor).toBeVisible();
    await expect.poll(() => isTextVisibleInScroller(fullScroller, fullMarker)).toBe(true);
    await expect.poll(async () => Math.abs((await readScrollTop(fullScroller)) - savedFullTop)).toBeLessThanOrEqual(80);
    await fullEditor.focus();
    await page.keyboard.type(' [FULL-SP]');
    await expect(fullEditor.locator('.cm-line', { hasText: fullMarker })).toContainText('[FULL-SP]');

    // Reopen Workbench Scratchpad -> restores its own independent scroll & cursor!
    await page.getByTestId('workbench-toggle').click();
    await expect(page.getByTestId('workbench-drawer')).toBeVisible();
    await page.getByTestId('workbench-tab-scratchpad').click();
    await expect(wbEditor).toBeVisible();
    await expect.poll(() => isTextVisibleInScroller(wbScroller, wbMarker)).toBe(true);
    await expect.poll(() => readScrollTop(wbScroller)).toBeGreaterThan(savedWbTop - 80);
    await expect.poll(() => isTextVisibleInScroller(fullScroller, fullMarker)).toBe(true);
    await wbEditor.focus();
    await page.keyboard.type(' [WB-SP]');
    await expect(wbEditor.locator('.cm-line', { hasText: wbMarker })).toContainText('[WB-SP]');
  });

  test('restores window scroll position on a phone viewport when returning to a long note', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'PhoneLong.md'),
      makeLongNote('Phone', { lines: 110, richBlocks: true }),
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/notes');

    const list = page.getByRole('navigation', { name: 'Notes list' });
    await list.getByRole('link', { name: /^PhoneLong/ }).click();

    const editor = page.getByRole('textbox', { name: 'Note editor' });
    await expect(editor).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeGreaterThan(1500);

    // Scroll the page itself on phone and pick a visible paragraph near the center of the window.
    await page.evaluate(() => {
      window.scrollTo(0, 1800);
      window.dispatchEvent(new Event('scroll'));
    });
    let phoneMarker: string | null = null;
    await expect
      .poll(async () => {
        phoneMarker = await page.evaluate(() => {
          const midY = window.innerHeight / 2;
          let bestText: string | null = null;
          let bestDist = Infinity;
          for (const line of document.querySelectorAll<HTMLElement>('.cm-line')) {
            const text = line.textContent ?? '';
            if (!text.startsWith('Phone paragraph ')) continue;
            const lr = line.getBoundingClientRect();
            if (lr.top < 100 || lr.bottom > window.innerHeight - 20) continue;
            const dist = Math.abs((lr.top + lr.bottom) / 2 - midY);
            if (dist < bestDist) {
              bestDist = dist;
              bestText = text.slice(0, 'Phone paragraph 000:'.length);
            }
          }
          return bestText;
        });
        return phoneMarker;
      })
      .toBeTruthy();
    await editor.locator('.cm-line', { hasText: phoneMarker! }).first().click();
    const savedWindowY = await page.evaluate(() => Math.round(window.scrollY));
    expect(savedWindowY).toBeGreaterThan(1200);

    // Navigate back to the notes list and reopen PhoneLong -> restores the page scroll and visible paragraph.
    await page.getByRole('button', { name: 'Back to Notes' }).click();
    await expect(list).toBeVisible();
    await list.getByRole('link', { name: /^PhoneLong/ }).click();
    await expect(editor).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate((needle) => {
          for (const line of document.querySelectorAll<HTMLElement>('.cm-line')) {
            if (!(line.textContent ?? '').includes(needle)) continue;
            const lr = line.getBoundingClientRect();
            if (lr.bottom > 80 && lr.top < window.innerHeight - 10) return true;
          }
          return false;
        }, phoneMarker!),
      )
      .toBe(true);
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThan(1000);
  });

  test('resumes the last note when returning to Notes while a sibling Pillar chunk is still suspended', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(
      join(notesDir, 'Alpha.md'),
      makeLongNote('Alpha', { frontmatter: true, lines: 120, richBlocks: true }),
    );
    await post(context, origin, '/auth/login', { identifier: admin.email, password: admin.password });
    await post(context, origin, '/drive/rescan');

    await page.setViewportSize({ width: 1440, height: 860 });
    await page.goto('/notes');

    const editorHost = page.getByTestId('markdown-editor');
    const editor = page.getByRole('textbox', { name: 'Note editor' });
    const scroller = editorHost.locator('.cm-scroller');
    await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
    await expect(editor).toBeVisible();

    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(2000);
    await scrollEditorTo(scroller, 2200);
    const alphaMarker = await clickVisibleParagraph(scroller, editor, 'Alpha');
    const savedAlphaOffset = await getLineViewportOffset(scroller, alphaMarker);
    expect(savedAlphaOffset).not.toBeNull();
    expect(await readScrollTop(scroller)).toBeGreaterThan(1500);

    let releaseChunk!: () => void;
    const released = new Promise<void>((resolve) => { releaseChunk = resolve; });
    let onChunkRequested!: () => void;
    const chunkRequested = new Promise<void>((resolve) => { onChunkRequested = resolve; });
    let onChunkContinued!: () => void;
    const chunkContinued = new Promise<void>((resolve) => { onChunkContinued = resolve; });
    const mailChunkPattern = /\/assets\/mail-page-[^/]+\.js$/;
    let intercepted = false;

    await page.route(mailChunkPattern, async (route) => {
      intercepted = true;
      onChunkRequested();
      await released;
      try {
        await route.continue();
      } finally {
        onChunkContinued();
      }
    });

    try {
      const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
      await rail.getByRole('link', { name: 'Mail' }).click();
      await chunkRequested;
      await expect(page.getByTestId('workspace-pending')).toBeVisible();
      // Confirm React <Suspense> kept NotesPage mounted-but-hidden instead of unmounting it.
      const hiddenNotesFrame = page.locator('[data-testid="pillar-frame"][data-pillar="notes"]');
      await expect(hiddenNotesFrame).toHaveCount(1);
      await expect(hiddenNotesFrame).toBeHidden();

      // Return to Notes before Mail finishes loading: React unhides the existing
      // NotesPage instance instead of remounting it, and Alpha must still resume.
      await openNotesPillar(page);
      await expect(page.getByTestId('note-title-input')).toHaveValue('Alpha');
      await expect(page).toHaveURL(/\/notes\/[^/]+/);
      await expect
        .poll(async () => {
          const offset = await getLineViewportOffset(scroller, alphaMarker);
          return offset === null ? Infinity : Math.abs(offset - savedAlphaOffset!);
        })
        .toBeLessThanOrEqual(24);
      await expect.poll(() => readScrollTop(scroller)).toBeGreaterThan(1000);
    } finally {
      releaseChunk();
      if (intercepted) await chunkContinued;
      await page.unroute(mailChunkPattern);
    }
  });
});
