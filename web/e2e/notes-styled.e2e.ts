import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Locator } from '@playwright/test';
import { expect, post, test } from './instance';

const account = { email: 'admin@example.test', password: 'outpost smoke admin password' };
test.use({ driveSeed: account });

// POST /drive/rescan schedules an asynchronous reconcile; poll the notes list
// before navigating so opening /notes never races the background index under load.
async function rescanAndWaitForNote(context: BrowserContext, origin: string, title: string) {
  await post(context, origin, '/drive/rescan');
  await expect.poll(async () => {
    const response = await context.request.get(`${origin}/api/v1/notes`);
    if (!response.ok()) return false;
    const body = (await response.json()) as { items?: { title: string }[] | null };
    return body.items?.some((item) => item.title === title) ?? false;
  }, { message: `note ${title} indexed after rescan`, timeout: 30_000, intervals: [50, 100, 200] }).toBe(true);
}

async function waitForDriveFile(context: BrowserContext, origin: string, folderName: string, fileName: string) {
  await expect.poll(async () => {
    const rootRes = await context.request.get(`${origin}/api/v1/drive/items`);
    if (!rootRes.ok()) return false;
    const root = (await rootRes.json()) as { items?: { id: string; name: string }[] | null };
    const folder = root.items?.find((item) => item.name === folderName);
    if (!folder) return false;
    const folderRes = await context.request.get(`${origin}/api/v1/drive/items`, { params: { parent_id: folder.id } });
    if (!folderRes.ok()) return false;
    const listing = (await folderRes.json()) as { items?: { name: string }[] | null };
    return listing.items?.some((item) => item.name === fileName) ?? false;
  }, { message: `Drive file ${folderName}/${fileName} indexed after rescan`, timeout: 30_000, intervals: [50, 100, 200] }).toBe(true);
}

test('reads and edits Styled Markdown widgets without rewriting the source', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Styled.md');
  const corpus = await readFile(new URL('../../testdata/obsidian/02-crlf-windows-obsidian.md', import.meta.url), 'utf8');
  const source = corpus + '\r\n%%\r\n# A hidden heading\r\n\r\n- [ ] Hidden task\r\n%% Visible after the comment.\r\n';
  await writeFile(path, source);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Styled');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Styled', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const table = editor.getByRole('table');
  await expect(table.getByRole('columnheader', { name: 'Key' })).toBeVisible();
  await expect(table.getByRole('cell', { name: 'crlf' })).toBeVisible();
  await expect(editor).toContainText('Line Endings');
  await expect(editor).not.toContainText('[!warning]');
  await expect(editor.locator('.cm-styled-highlight')).toHaveText('highlights');
  await expect(editor).not.toContainText('inline comment');
  await expect(editor).not.toContainText('A hidden heading');
  await expect(editor.getByRole('checkbox', { name: 'Hidden task' })).toHaveCount(0);
  await expect(editor).toContainText('Visible after the comment.');

  const crlfCell = table.getByRole('cell', { name: 'crlf' });
  await crlfCell.click();
  await expect(table).toBeVisible();
  await expect(crlfCell.locator('.cm-table-cell-editor')).toBeFocused();
  await expect(editor).not.toContainText('| eol   | crlf  |');
  await page.keyboard.press('Escape');
  await expect(editor).toBeFocused();
  await expect(table).toBeVisible();

  await editor.getByRole('button', { name: 'Edit hidden comment' }).first().click();
  await expect(editor).toContainText('%%inline comment%%');
  await expect(editor).not.toContainText('==highlights==');
  await editor.press('ControlOrMeta+Home');
  await expect(editor).not.toContainText('inline comment');

  await editor.getByRole('checkbox', { name: /Sync with/ }).check();
  await expect.poll(() => readFile(path, 'utf8')).toBe(source.replace('* [ ] Sync', '* [x] Sync'));
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(table).toHaveCount(0);
  await editor.press('ControlOrMeta+z');
  await expect.poll(() => readFile(path, 'utf8')).toBe(source);
});

test('formats a selection and inserts a slash action in the same editor history', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Formatting.md');
  await writeFile(path, 'Alpha beta\r\n\r\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Formatting');
  await page.goto('/notes');
  await page.getByRole('link', { name: 'Formatting', exact: true }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await editor.press('ControlOrMeta+Home');
  for (let count = 0; count < 5; count++) await editor.press('Shift+ArrowRight');
  const formats = page.getByRole('toolbar', { name: 'Text formatting' });
  await expect(formats).toBeVisible();
  await editor.press('Alt+F10');
  await expect(formats.getByRole('button', { name: 'Bold' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(formats.getByRole('button', { name: 'Italic' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(editor).toBeFocused();
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n');
  // Ctrl+I on italic text turns it off, and on again.
  await editor.press('ControlOrMeta+i');
  await expect.poll(() => readFile(path, 'utf8')).toBe('Alpha beta\r\n\r\n');
  await editor.press('ControlOrMeta+i');
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n');

  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('/tip');
  await expect(page.getByRole('option', { name: /Tip callout/i })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n> [!tip] Tip\r\n> ');

  await editor.press('ControlOrMeta+e');
  await expect(formats).toHaveCount(0);
  await editor.press('ControlOrMeta+z');
  await expect(editor).toContainText('/tip');

  // A divider inserted immediately after prose must stay a divider.
  await editor.press('ControlOrMeta+e');
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await editor.press('Enter');
  await page.keyboard.type('/divider');
  await expect(page.getByRole('option', { name: 'Divider' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect.poll(() => readFile(path, 'utf8')).toBe('*Alpha* beta\r\n\r\n---\r\n\r\n/tip');
});

test('the formatting bar writes plain Markdown in Styled and Raw modes, and Ctrl+B toggles cleanly', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Bar Styled.md');
  await writeFile(path, 'Plan\n\nMilk\n');
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Bar Styled');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Bar Styled/ }).click();
  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await expect(editor).toContainText('Milk');
  await page.getByRole('button', { name: 'Styled', exact: true }).click();
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');

  // Aa → Heading on the first line.
  await editor.press('ControlOrMeta+Home');
  await bar.getByRole('button', { name: 'Text style' }).click();
  await page.getByRole('menuitemradio', { name: 'Heading', exact: true }).click();
  await expect.poll(saved).toBe('## Plan\n\nMilk\n');
  await expect(editor).toBeFocused();

  // Checklist on the last line, shown as pressed at the caret.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await bar.getByRole('button', { name: 'Checklist' }).click();
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk\n');
  await expect(bar.getByRole('button', { name: 'Checklist' })).toHaveAttribute('aria-pressed', 'true');

  // Ctrl+B, type, Ctrl+B leaves **text** and nothing else.
  await editor.press('End');
  await page.keyboard.type(' ');
  await editor.press('ControlOrMeta+b');
  await page.keyboard.type('fresh');
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+b');
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.type(' and');
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and\n');

  // Italic and Link buttons on a selection.
  await page.keyboard.type(' cheap');
  for (let count = 0; count < 5; count++) await editor.press('Shift+ArrowLeft');
  await bar.getByRole('button', { name: 'Italic' }).click();
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n');
  await expect(bar.getByRole('button', { name: 'Italic' })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('Shop');
  for (let count = 0; count < 4; count++) await editor.press('Shift+ArrowLeft');
  await bar.getByRole('button', { name: 'Link', exact: true }).click();
  await page.keyboard.type('https://shop.example');
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)');

  // The Bold button on a selection, then Aa → Quote and Aa → Code block.
  await editor.press('End');
  await editor.press('Enter');
  await page.keyboard.type('Wise');
  for (let count = 0; count < 4; count++) await editor.press('Shift+ArrowLeft');
  await bar.getByRole('button', { name: 'Bold' }).click();
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)\n**Wise**');
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  await bar.getByRole('button', { name: 'Text style' }).click();
  await page.getByRole('menuitemradio', { name: 'Quote', exact: true }).click();
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)\n> **Wise**');
  await bar.getByRole('button', { name: 'Text style' }).click();
  await page.getByRole('menuitemradio', { name: 'Code block', exact: true }).click();
  await expect.poll(saved).toBe('## Plan\n\n- [ ] Milk **fresh** and *cheap*\n[Shop](https://shop.example)\n```\n> **Wise**\n```');
  await bar.getByRole('button', { name: 'Text style' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Code block', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  // The tooltip names the shortcut.
  await bar.getByRole('button', { name: 'Bold' }).hover();
  await expect(page.locator('.ui-tooltip').filter({ hasText: 'Bold' })).toContainText(/Ctrl|⌘/);

  // Switching to Raw mode exposes the formatting bar and writes literal Markdown too.
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  await editor.press('ControlOrMeta+End');
  await editor.press('Enter');
  await editor.press('ControlOrMeta+b');
  await page.keyboard.type('raw');
  await editor.press('ControlOrMeta+b');
  await expect.poll(saved).toContain('\n**raw**');
});

test('Styled mode hides Markdown markers beside the caret and draws list bullets, on a phone', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Markers.md');
  await writeFile(path, '- Ship the new **onboarding** flow\n1. Draft\n\nPlain\n');
  await page.setViewportSize({ width: 390, height: 844 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Markers');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Markers/ }).click();
  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('onboarding');

  // A bullet glyph and the item's number stand in for `- ` and `1. `.
  await expect(editor.locator('.cm-styled-bullet')).toHaveText('•');
  await expect(editor.locator('.cm-styled-number')).toHaveText('1.');
  await expect(editor).not.toContainText('- Ship');
  await expect(editor).not.toContainText('**');

  // The caret right after the bold word keeps the markers hidden.
  const bold = editor.locator('.cm-styled-bold');
  const box = (await bold.boundingBox())!;
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).not.toContainText('**');

  // Ctrl+B on, type, Ctrl+B off: no markers show at any step, and the file gets **text**.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await editor.press('End');
  await page.keyboard.type(' ');
  await editor.press('ControlOrMeta+b');
  await expect(bar.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
  await expect(editor).not.toContainText('**');
  await page.keyboard.type('bold');
  await expect(editor).not.toContainText('**');
  await editor.press('ControlOrMeta+b');
  await page.keyboard.type(' after');
  await expect.poll(saved).toBe('- Ship the new **onboarding** flow\n1. Draft\n\nPlain **bold** after\n');
  await expect(editor).not.toContainText('**');
  await expect(editor.locator('.cm-styled-bold').last()).toHaveText('bold');

  // Backspace beside the hidden closing marks deletes the last visible letter.
  for (let count = 0; count < 7; count++) await editor.press('Backspace');
  await expect.poll(saved).toBe('- Ship the new **onboarding** flow\n1. Draft\n\nPlain **bol**\n');

  // Strikethrough is in the Aa menu.
  await editor.press('Home');
  for (let count = 0; count < 5; count++) await editor.press('Shift+ArrowRight');
  await bar.getByRole('button', { name: 'Text style' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Strikethrough' }).click();
  await expect.poll(saved).toBe('- Ship the new **onboarding** flow\n1. Draft\n\n~~Plain~~ **bol**\n');
  await expect(editor).not.toContainText('~~');

  // On a phone, secondary toolbar actions collapse into the Insert menu.
  await expect(bar).toHaveAttribute('data-overflow', 'compact');
  const insertBtn = bar.getByRole('button', { name: 'Insert', exact: true });
  await expect(insertBtn).toBeVisible();
  await editor.press('ControlOrMeta+End');
  await insertBtn.click();
  await page.getByRole('menuitem', { name: 'Horizontal rule' }).click();
  await expect(editor).toBeFocused();
  await expect(editor.locator('.cm-styled-divider')).toHaveCount(1);

  // On a phone, Raw is in the note's ⋯ menu, and shows every marker.
  await page.getByRole('button', { name: 'Actions for Markers' }).click();
  await page.getByRole('menuitemradio', { name: 'Raw Markdown' }).click();
  await expect(editor).toContainText('~~Plain~~ **bol**');
  await expect(editor).toContainText('- Ship the new **onboarding** flow');
});

test('keeps checklist items rendered as checkboxes when the cursor sits at the start of the line', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Checklist.md');
  await writeFile(path, '- [ ] First item\n- [ ] Second item\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Checklist');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Checklist/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.getByRole('checkbox', { name: 'First item' })).toBeVisible();
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toBeVisible();

  // Cursor at the very start of the first checklist line keeps the checkbox rendered.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await expect(editor.getByRole('checkbox', { name: 'First item' })).toBeVisible();
  await expect(editor).not.toContainText('- [ ]');

  // Typing at the start inserts into the item's text without breaking the checkbox.
  await page.keyboard.type('Urgent: ');
  await expect.poll(saved).toBe('- [ ] Urgent: First item\n- [ ] Second item\n');
  await expect(editor.getByRole('checkbox', { name: 'Urgent: First item' })).toBeVisible();
  await expect(editor).not.toContainText('- [ ]');

  // Moving to the start of the second checklist line keeps its checkbox rendered too.
  await editor.press('ArrowDown');
  await editor.press('Home');
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toBeVisible();
  await expect(editor).not.toContainText('- [ ]');

  // Checking works while the cursor is at the start of the line.
  await editor.getByRole('checkbox', { name: 'Second item' }).check();
  await expect.poll(saved).toBe('- [ ] Urgent: First item\n- [x] Second item\n');
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toBeChecked();
  await expect(editor).not.toContainText('- [x]');

  // Backspace at the start of the item text turns the checklist line back into plain text.
  await editor.press('Home');
  await editor.press('Backspace');
  await expect.poll(saved).toBe('- [ ] Urgent: First item\nSecond item\n');
  await expect(editor.getByRole('checkbox', { name: 'Second item' })).toHaveCount(0);
});

async function dispatchPlainPaste(editor: Locator, text: string) {
  await editor.evaluate((el, pasted) => {
    const data = new DataTransfer();
    data.setData('text/plain', pasted);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

async function dispatchClipboard(editor: Locator, type: 'copy' | 'cut'): Promise<string> {
  return editor.evaluate((el, eventType) => {
    const data = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent(eventType, { clipboardData: data, bubbles: true, cancelable: true }));
    return data.getData('text/plain');
  }, type);
}

test('pastes bullets without duplicating markers in Styled mode while keeping Raw mode literal', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'ListPaste.md');
  await writeFile(path, '- \r\n- [ ] \r\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'ListPaste');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^ListPaste/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-bullet')).toHaveCount(1);
  await expect(editor.getByRole('checkbox')).toHaveCount(1);

  // Paste a multi-line Markdown list onto the empty `- ` line: single bullet + relative nesting + CRLF preserved.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await dispatchPlainPaste(editor, '- First pasted\n  - Nested child\n- Second pasted');
  await expect.poll(saved).toBe('- First pasted\r\n  - Nested child\r\n- Second pasted\r\n- [ ] \r\n');

  // Paste an external Unicode bullet onto the empty `- [ ] ` task line.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await editor.press('End');
  await dispatchPlainPaste(editor, '• External checklist item');
  await expect.poll(saved).toBe('- First pasted\r\n  - Nested child\r\n- Second pasted\r\n- [ ] External checklist item\r\n');
  await expect(editor.getByRole('checkbox', { name: 'External checklist item' })).toBeVisible();

  // Switch to Raw mode and paste a bullet onto `- `: Raw mode stays literal per ADR-0012.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('- ');
  await dispatchPlainPaste(editor, '- Literal raw');
  await expect.poll(saved).toBe('- First pasted\r\n  - Nested child\r\n- Second pasted\r\n- [ ] External checklist item\r\n- - Literal raw');
});

test('preserves heading and line-marker formatting on full-line copy/cut in Styled mode while keeping partial copies plain', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'StyledCopy.md');
  await writeFile(path, '### Project Roadmap\n\n> Quoted line\n- Bullet item\n- [ ] Task item\n\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'StyledCopy');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^StyledCopy/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-h3')).toHaveText('Project Roadmap');

  // Partial word selection inside heading copies plain text without `### `.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  for (let i = 0; i < 'Project'.length; i++) await editor.press('Shift+ArrowRight');
  expect(await dispatchClipboard(editor, 'copy')).toBe('Project');

  // Full visible heading line selection copies `### Project Roadmap`, and pasting reproduces an H3.
  await editor.press('Home');
  await editor.press('Shift+End');
  const copiedHeading = await dispatchClipboard(editor, 'copy');
  expect(copiedHeading).toBe('### Project Roadmap');

  await editor.press('ControlOrMeta+End');
  await dispatchPlainPaste(editor, copiedHeading);
  await expect.poll(saved).toBe('### Project Roadmap\n\n> Quoted line\n- Bullet item\n- [ ] Task item\n\n### Project Roadmap');
  await expect(editor.locator('.cm-styled-h3')).toHaveCount(2);

  // Cutting a full visible heading line copies `### Project Roadmap` and leaves no orphaned `### `.
  await editor.press('ControlOrMeta+Home');
  await editor.press('Shift+End');
  expect(await dispatchClipboard(editor, 'cut')).toBe('### Project Roadmap');
  await expect.poll(saved).toBe('\n\n> Quoted line\n- Bullet item\n- [ ] Task item\n\n### Project Roadmap');
  await expect(editor.locator('.cm-styled-h3')).toHaveCount(1);

  // Raw mode stays literal: selecting just `Project Roadmap` after `### ` copies plain text.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await editor.press('Home');
  for (let i = 0; i < 4; i++) await editor.press('ArrowRight');
  await editor.press('Shift+End');
  expect(await dispatchClipboard(editor, 'copy')).toBe('Project Roadmap');
});

test('hides blockquote > markers in Notes and Scratchpad with nested quotes, callouts, Backspace unwrap, and Return exit', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Quotes.md');
  const source = [
    '> Plain quote',
    '',
    '> > Nested quote',
    '',
    '> First lazy line',
    'lazy continuation line',
    '',
    '- List parent',
    '  > Quoted in list',
    '',
    '> [!tip] Custom tip',
    '> Callout body line',
    '',
  ].join('\n');
  await writeFile(path, source);
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Quotes');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Quotes/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('Callout body line');

  // No literal `>` markers show in Styled mode across regular quotes, nested quotes, list quotes, or callouts.
  await expect(editor).not.toContainText('>');
  await expect(editor).not.toContainText('[!tip]');

  // Regular quotes match Email Compose's border-only muted style, and nested quotes step further inward.
  const depth1 = editor.locator('.cm-styled-quote-line[data-quote-depth="1"]').first();
  const depth2 = editor.locator('.cm-styled-quote-line[data-quote-depth="2"]').first();
  await expect(depth1).toBeVisible();
  await expect(depth2).toBeVisible();

  const quoteMetrics = await page.evaluate(() => {
    const d1 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="1"]')!;
    const d2 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="2"]')!;
    const probe = document.createElement('div');
    probe.style.color = 'var(--text-secondary)';
    document.body.append(probe);
    const expectedColor = getComputedStyle(probe).color;
    probe.remove();
    const s1 = getComputedStyle(d1);
    const s2 = getComputedStyle(d2);
    return {
      borderLeftWidth: s1.borderLeftWidth,
      color: s1.color,
      expectedColor,
      backgroundColor: s1.backgroundColor,
      pad1: parseFloat(s1.paddingLeft),
      pad2: parseFloat(s2.paddingLeft),
    };
  });
  expect(quoteMetrics.borderLeftWidth).toBe('3px');
  expect(quoteMetrics.color).toBe(quoteMetrics.expectedColor);
  expect(quoteMetrics.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(quoteMetrics.pad2).toBeGreaterThan(quoteMetrics.pad1 + 8);

  // Obsidian callout retains its accent callout styling.
  await expect(editor.locator('.cm-styled-callout[data-kind="tip"]').first()).toBeVisible();

  // Verify blockquote border, muted color, transparent background, and nested indent across all three Surface styles in light and dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const m = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const d1 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="1"]')!;
        const d2 = document.querySelector<HTMLElement>('.cm-styled-quote-line[data-quote-depth="2"]')!;
        const probe = document.createElement('div');
        probe.style.color = 'var(--text-secondary)';
        document.body.append(probe);
        const expectedColor = getComputedStyle(probe).color;
        probe.remove();
        const s1 = getComputedStyle(d1);
        const s2 = getComputedStyle(d2);
        return {
          borderLeftWidth: s1.borderLeftWidth,
          color: s1.color,
          expectedColor,
          backgroundColor: s1.backgroundColor,
          pad1: parseFloat(s1.paddingLeft),
          pad2: parseFloat(s2.paddingLeft),
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(m.borderLeftWidth, `${mode}/${surface} quote border`).toBe('3px');
      expect(m.color, `${mode}/${surface} quote color`).toBe(m.expectedColor);
      expect(m.backgroundColor, `${mode}/${surface} quote bg`).toBe('rgba(0, 0, 0, 0)');
      expect(m.pad2, `${mode}/${surface} nested indent`).toBeGreaterThan(m.pad1 + 8);
    }
  }

  // Pressing Return on `> Plain quote` continues the quote; a second Return exits cleanly without lazy continuation.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await editor.press('Enter');
  await editor.press('Enter');
  await page.keyboard.type('Outside text');
  await expect.poll(saved).toContain('> Plain quote\n\nOutside text\n');
  await expect(editor.locator('.cm-line', { hasText: 'Outside text' })).not.toHaveClass(/cm-styled-quote-line/);

  // Backspace at the start of `> > Nested quote` unwraps one quote level at a time.
  const nestedLine = editor.locator('.cm-line', { hasText: 'Nested quote' });
  await nestedLine.click();
  await editor.press('Home');
  await editor.press('Backspace');
  await expect.poll(saved).toContain('\n> Nested quote\n');
  await expect(editor.locator('.cm-line', { hasText: 'Nested quote' })).toHaveAttribute('data-quote-depth', '1');
  await editor.press('Backspace');
  await expect.poll(saved).toContain('\nNested quote\n');
  await expect(editor.locator('.cm-line', { hasText: 'Nested quote' })).not.toHaveClass(/cm-styled-quote-line/);

  // Scratchpad (standalone editor with explicit surface="scratchpad") hides `> ` identically and exits on empty Return.
  await page.getByTestId('notes-nav-scratchpad').click();
  const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
  await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
  const scratchpad = scratchpadHost.locator('.cm-content');
  await scratchpad.click();
  await page.keyboard.type('> Scratchpad quote');
  await expect(scratchpadHost.locator('.cm-styled-quote-line')).toContainText('Scratchpad quote');
  await expect(scratchpad).not.toContainText('>');
  await scratchpad.press('Enter');
  await scratchpad.press('Enter');
  await page.keyboard.type('Plain scratchpad');
  await expect(scratchpadHost.locator('.cm-line', { hasText: 'Plain scratchpad' })).not.toHaveClass(/cm-styled-quote-line/);

  // Workbench Scratchpad (explicit surface="workbench") also renders the quote without `>`.
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const workbenchHost = page.getByTestId('workbench-scratchpad-editor');
  await expect(workbenchHost).toHaveAttribute('data-editor-surface', 'workbench');
  await expect(workbenchHost.locator('.cm-styled-quote-line')).toContainText('Scratchpad quote');
  await expect(workbenchHost.locator('.cm-content')).not.toContainText('>');
});

test('standardizes list Return and list Tab/Shift+Tab indentation with ordered renumbering and clear visual nesting', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'Lists.md');
  await writeFile(path, '1. Alpha\n2. Beta\n3. Gamma\n');
  await page.setViewportSize({ width: 1280, height: 800 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'Lists');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^Lists/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const saved = () => readFile(path, 'utf8');
  await expect(editor.locator('.cm-styled-number')).toHaveCount(3);

  // Tab on `2. Beta` indents to CommonMark 3-space depth, restarts at `1.`, and renumbers `3. Gamma` -> `2. Gamma`.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowDown');
  await editor.press('End');
  await editor.press('Tab');
  await expect.poll(saved).toBe('1. Alpha\n   1. Beta\n2. Gamma\n');
  await expect(editor.locator('.cm-styled-number')).toHaveText(['1.', '1.', '2.']);

  // Verify nested `1. Beta` steps clearly inward beneath `1. Alpha` text across all three Surface styles in light & dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const m = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const lines = Array.from(document.querySelectorAll<HTMLElement>('.notes-editor-host .cm-line.cm-styled-list-line'));
        const parent = lines[0]!;
        const child = lines[1]!;
        const parentMark = parent.querySelector<HTMLElement>('.cm-styled-list-mark')!;
        const childMark = child.querySelector<HTMLElement>('.cm-styled-list-mark')!;
        const firstTextLeft = (el: HTMLElement) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            if (!node.parentElement?.closest('.cm-styled-list-mark') && node.data.trim().length > 0) {
              const range = document.createRange();
              range.setStart(node, 0);
              range.setEnd(node, 1);
              return range.getBoundingClientRect().left;
            }
          }
          return -1;
        };
        return {
          parentMarkLeft: parentMark.getBoundingClientRect().left,
          parentTextLeft: firstTextLeft(parent),
          childMarkLeft: childMark.getBoundingClientRect().left,
          childTextLeft: firstTextLeft(child),
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(m.childMarkLeft, `${mode}/${surface} nested marker past parent text`).toBeGreaterThan(m.parentTextLeft + 2);
      expect(m.childTextLeft, `${mode}/${surface} nested text indented clearly`).toBeGreaterThan(m.parentTextLeft + 20);
      expect(m.childMarkLeft, `${mode}/${surface} nested marker past parent marker`).toBeGreaterThan(m.parentMarkLeft + 20);
    }
  }

  // Single atomic Undo reverts both indentation and sibling renumbering in one step.
  await editor.press('ControlOrMeta+z');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n');
  await expect(editor.locator('.cm-styled-number')).toHaveText(['1.', '2.', '3.']);

  // Tab then Shift+Tab round-trips cleanly.
  await editor.press('Tab');
  await expect.poll(saved).toBe('1. Alpha\n   1. Beta\n2. Gamma\n');
  await editor.press('Shift+Tab');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n');

  // Numbered list Return in Styled mode: Return continues `4.`, second Return clears `4.` on the same line (no blank line before 4.), third Return inserts a blank line.
  await editor.press('ControlOrMeta+End');
  await editor.press('ArrowUp');
  await editor.press('End');
  await editor.press('Enter');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n4. \n');
  await editor.press('Enter');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n\n');
  await editor.press('Enter');
  await page.keyboard.type('After styled');
  await expect.poll(saved).toBe('1. Alpha\n2. Beta\n3. Gamma\n\nAfter styled\n');

  // Raw mode uses the exact same Return handler (no tight-to-loose blank line between `1.` and `2.`).
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+End');
  await page.keyboard.type('1. Raw item');
  await editor.press('Enter');
  await expect.poll(saved).toContain('1. Raw item\n2. ');
  await editor.press('Enter');
  await page.keyboard.type('Plain after raw');
  await expect.poll(saved).toContain('1. Raw item\nPlain after raw');
  await expect.poll(saved).not.toContain('1. Raw item\n\n2.');

  // Full-pane Scratchpad enables list-aware Tab/Shift+Tab, while compact Workbench Scratchpad keeps Tab disabled.
  await page.getByTestId('notes-nav-scratchpad').click();
  const scratchpadHost = page.getByTestId('notes-scratchpad-editor');
  await expect(scratchpadHost).toHaveAttribute('data-editor-surface', 'scratchpad');
  const scratchpad = scratchpadHost.locator('.cm-content');
  await scratchpad.click();
  await page.keyboard.type('1. First');
  await scratchpad.press('Enter');
  await page.keyboard.type('Second');
  await expect(scratchpadHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);
  await scratchpad.press('Tab');
  await expect(scratchpadHost.locator('.cm-styled-number')).toHaveText(['1.', '1.']);
  await scratchpad.press('Shift+Tab');
  await expect(scratchpadHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);

  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const workbenchHost = page.getByTestId('workbench-scratchpad-editor');
  await expect(workbenchHost).toHaveAttribute('data-editor-surface', 'workbench');
  await expect(workbenchHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);
  const workbenchEditor = workbenchHost.locator('.cm-content');
  await workbenchEditor.click();
  await expect(workbenchEditor).toBeFocused();
  await workbenchEditor.press('ControlOrMeta+End');
  await workbenchEditor.press('Tab');
  // Workbench Scratchpad leaves Tab for focus navigation rather than nesting the list.
  await expect(workbenchEditor).not.toBeFocused();
  await expect(workbenchHost.locator('.cm-styled-number')).toHaveText(['1.', '2.']);
});

test('inserts horizontal rules from the Formatting Bar in Notes, Scratchpad, and Workbench with crisp dividers', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'HorizontalRule.md');
  const driveDocsDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Documents');
  const driveDocPath = join(driveDocsDir, 'DriveDivider.md');
  await mkdir(driveDocsDir, { recursive: true });
  await writeFile(path, 'First section\n');
  await writeFile(driveDocPath, 'Drive top\n');
  await page.setViewportSize({ width: 1440, height: 900 });
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'HorizontalRule');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^HorizontalRule/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('First section');
  await expect(bar).toHaveAttribute('data-overflow', 'expanded');

  const hrButton = bar.getByRole('button', { name: 'Horizontal rule' });
  await expect(hrButton).toBeVisible();

  // Clicking Horizontal rule from Styled mode separates prose cleanly, keeps editor focus, and renders a crisp divider.
  await editor.click();
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await hrButton.click();
  await expect(editor).toBeFocused();
  await expect.poll(saved).toBe('First section\n\n---\n\n');
  await expect(editor.locator('.cm-styled-divider')).toHaveCount(1);
  await expect(editor).not.toContainText('---');

  await page.keyboard.type('Second section');
  await expect.poll(saved).toBe('First section\n\n---\n\nSecond section');

  // Verify crisp 1px horizontal divider rendering across all three Surface styles in light and dark modes.
  for (const mode of ['light', 'dark'] as const) {
    for (const surface of ['inset', 'hybrid', 'flat'] as const) {
      const divider = await page.evaluate(({ nextMode, nextSurface }) => {
        document.documentElement.dataset.mode = nextMode;
        document.documentElement.dataset.surface = nextSurface;
        const line = document.querySelector<HTMLElement>('.notes-editor-host .cm-styled-divider');
        if (!line) return null;
        const rect = line.getBoundingClientRect();
        const after = getComputedStyle(line, '::after');
        return {
          width: rect.width,
          height: rect.height,
          borderTopWidth: after.borderTopWidth,
          borderTopStyle: after.borderTopStyle,
          borderTopColor: after.borderTopColor,
        };
      }, { nextMode: mode, nextSurface: surface });
      expect(divider, `${mode}/${surface} divider present`).not.toBeNull();
      expect(divider!.width, `${mode}/${surface} divider spans editor column`).toBeGreaterThan(100);
      expect(divider!.borderTopWidth, `${mode}/${surface} crisp 1px rule`).toBe('1px');
      expect(divider!.borderTopStyle, `${mode}/${surface} solid rule`).toBe('solid');
      expect(divider!.borderTopColor, `${mode}/${surface} visible rule color`).not.toBe('rgba(0, 0, 0, 0)');
    }
  }

  // Undo typing, then undo the horizontal rule in a single atomic Undo step.
  await editor.press('ControlOrMeta+z');
  await expect.poll(saved).toBe('First section\n\n---\n\n');
  await editor.press('ControlOrMeta+z');
  await expect.poll(saved).toBe('First section\n');

  // Raw mode works identically through the same command.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.press('ControlOrMeta+Home');
  await editor.press('End');
  await hrButton.click();
  await expect(editor).toBeFocused();
  await expect.poll(saved).toBe('First section\n\n---\n\n');
  await expect(editor).toContainText('---');

  // Narrowing a desktop viewport (still >= 768px) collapses secondary insert actions via ResizeObserver and re-expands when widened.
  await page.setViewportSize({ width: 820, height: 900 });
  await expect(bar).toHaveAttribute('data-overflow', 'compact');
  await expect(bar.getByRole('button', { name: 'Insert', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Horizontal rule' })).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(bar).toHaveAttribute('data-overflow', 'expanded');
  await expect(hrButton).toBeVisible();

  // Keyboard toolbar navigation moves across primary and insert buttons cleanly.
  const textStyleBtn = bar.getByRole('button', { name: 'Text style' });
  const emojiBtn = bar.getByRole('button', { name: 'Insert emoji', exact: true });
  const itemLinkBtn = bar.getByRole('button', { name: 'Link Outpost item' });
  const tableBtn = bar.getByRole('button', { name: 'Table', exact: true });
  await textStyleBtn.focus();
  await page.keyboard.press('End');
  await expect(hrButton).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(tableBtn).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(itemLinkBtn).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(emojiBtn).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(bar.getByRole('button', { name: 'Link', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(emojiBtn).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(itemLinkBtn).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tableBtn).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(hrButton).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(textStyleBtn).toBeFocused();

  // Standalone Drive Markdown exposes Horizontal rule on desktop and inserts `---` cleanly.
  await waitForDriveFile(context, origin, 'Documents', 'DriveDivider.md');
  await page.goto('/drive');
  await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Documents' }).click();
  await page.getByRole('link', { name: 'DriveDivider.md' }).click();
  const driveBar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(driveBar).toHaveAttribute('data-format-surface', 'drive');
  await expect(driveBar).toHaveAttribute('data-overflow', 'expanded');
  const driveEditor = page.getByRole('textbox', { name: 'Note editor' });
  await expect(driveEditor).toContainText('Drive top');
  await driveEditor.click();
  await driveEditor.press('ControlOrMeta+Home');
  await driveEditor.press('End');
  await driveBar.getByRole('button', { name: 'Horizontal rule' }).click();
  await expect(driveEditor).toBeFocused();
  await expect.poll(() => readFile(driveDocPath, 'utf8')).toBe('Drive top\n\n---\n\n');
  await expect(driveEditor.locator('.cm-styled-divider')).toHaveCount(1);

  // Return to Notes to verify full-pane Scratchpad and Workbench Scratchpad.
  await page.goto('/notes');

  // Full-pane Scratchpad exposes Horizontal rule inline on desktop.
  await page.getByTestId('notes-nav-scratchpad').click();
  const scratchpadPane = page.getByTestId('notes-scratchpad-pane');
  const scratchpadBar = scratchpadPane.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(scratchpadBar).toHaveAttribute('data-overflow', 'expanded');
  const scratchpadEditor = page.getByTestId('notes-scratchpad-editor').locator('.cm-content');
  await scratchpadEditor.click();
  await page.keyboard.type('Scratch top');
  await scratchpadBar.getByRole('button', { name: 'Horizontal rule' }).click();
  await expect(scratchpadEditor).toBeFocused();
  await expect(page.getByTestId('notes-scratchpad-editor').locator('.cm-styled-divider')).toHaveCount(1);

  // Workbench Scratchpad collapses secondary insert actions into the Insert menu with zero clipping.
  await page.getByTestId('workbench-toggle').click();
  await page.getByTestId('workbench-tab-scratchpad').click();
  const workbench = page.getByTestId('workbench-scratchpad');
  const workbenchBar = workbench.getByRole('toolbar', { name: 'Formatting', exact: true });
  await expect(workbenchBar).toHaveAttribute('data-overflow', 'compact');
  await expect(workbenchBar.getByRole('button', { name: 'Horizontal rule' })).toHaveCount(0);

  const wbMetrics = await workbenchBar.evaluate((el) => {
    const slot = el.parentElement!;
    const slotRect = slot.getBoundingClientRect();
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).map((b) => b.getBoundingClientRect());
    return {
      scrollWidth: slot.scrollWidth,
      clientWidth: slot.clientWidth,
      slotLeft: slotRect.left,
      slotRight: slotRect.right,
      buttons: buttons.map((r) => ({ left: r.left, right: r.right, top: r.top, width: r.width, height: r.height })),
    };
  });
  expect(wbMetrics.scrollWidth).toBeLessThanOrEqual(wbMetrics.clientWidth + 1);
  expect(wbMetrics.buttons.length).toBeGreaterThanOrEqual(6);
  const wbFirstTop = wbMetrics.buttons[0]!.top;
  for (const rect of wbMetrics.buttons) {
    expect(rect.left).toBeGreaterThanOrEqual(wbMetrics.slotLeft - 1);
    expect(rect.right).toBeLessThanOrEqual(wbMetrics.slotRight + 1);
    expect(Math.abs(rect.top - wbFirstTop)).toBeLessThanOrEqual(4);
  }

  const workbenchEditor = page.getByTestId('workbench-scratchpad-editor').locator('.cm-content');
  await workbenchEditor.click();
  await workbenchEditor.press('ControlOrMeta+End');
  await workbenchBar.getByRole('button', { name: 'Insert', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Horizontal rule' }).click();
  await expect(workbenchEditor).toBeFocused();
  await expect(page.getByTestId('workbench-scratchpad-editor').locator('.cm-styled-divider')).toHaveCount(2);
});

test('inserts UTF-8 emojis from the FormatBar picker and :shortcode: menu while skipping code blocks and frontmatter', async ({ page, context, origin, dataDir }) => {
  const path = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'EmojiTest.md');
  const initial = [
    '---',
    'title: Emoji Demo',
    '---',
    'Hello',
    '',
    '```',
    'code',
    '```',
    '',
    'Inline `code ` end',
    '',
  ].join('\n');
  await writeFile(path, initial);
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'EmojiTest');
  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^EmojiTest/ }).click();

  const editor = page.getByRole('textbox', { name: 'Note editor' });
  const bar = page.getByRole('toolbar', { name: 'Formatting', exact: true });
  const saved = () => readFile(path, 'utf8');
  await expect(editor).toContainText('Hello');

  // 1. Open EmojiPickerPopover from FormatBar, verify auto-focused search, and Escape returns focus to editor.
  // Click the body line ("Hello") rather than Ctrl+Home, which jumps into hidden frontmatter.
  await editor.getByText('Hello').click();
  await editor.press('End');
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  const picker = page.getByTestId('emoji-picker');
  await expect(picker).toBeVisible();
  const search = picker.getByRole('searchbox', { name: 'Search emojis' });
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();

  // 2. Pick a skin tone, search, navigate with arrow keys, and insert plain UTF-8 emoji in Styled mode.
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(picker).toBeVisible();
  await picker.getByRole('radio', { name: 'Medium skin tone' }).click();
  await search.fill('thumbs');
  const thumbsCell = picker.getByRole('gridcell', { name: /thumbs up/i }).first();
  await expect(thumbsCell).toBeVisible();
  await search.press('ArrowDown');
  const gridCells = picker.getByRole('gridcell');
  await expect(gridCells.nth(0)).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(gridCells.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(gridCells.nth(0)).toBeFocused();
  await thumbsCell.click();
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect.poll(saved).toContain('Hello👍🏽\n');

  // Verify recents persistence in the picker.
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(picker).toBeVisible();
  await picker.getByRole('tab', { name: 'Recently used' }).click();
  await expect(picker.getByRole('gridcell', { name: /thumbs up/i }).first()).toHaveAttribute('data-emoji', '👍🏽');
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(editor).toBeFocused();

  // 3. :shortcode: inline autocomplete: ArrowDown/ArrowUp, Escape dismisses only menu, Enter/Tab inserts UTF-8.
  await page.keyboard.type(' :smi');
  const menu = page.getByTestId('emoji-shortcode-menu');
  await expect(menu).toBeVisible();
  const options = menu.getByRole('option');
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowUp');
  await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(editor).toBeFocused();

  // Times (10:30), URLs (https://example.com), and emoticons (:-p) never trigger the menu.
  await page.keyboard.type(' 10:30');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type(' https://example.com');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type(' :-p');
  await expect(menu).toHaveCount(0);

  // Typing a new trigger replaces :rocket: (including optional trailing colon) with 🚀.
  await page.keyboard.type(' :rocket:');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('option').first()).toContainText(':rocket:');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect.poll(saved).toContain('Hello👍🏽 :smi 10:30 https://example.com :-p 🚀\n');

  // 4. Switch to Raw mode: picker still inserts UTF-8, while frontmatter, fenced code, and inline code skip :shortcode:.
  await editor.press('ControlOrMeta+e');
  await expect(page.getByRole('button', { name: 'Raw', exact: true })).toHaveAttribute('aria-pressed', 'true');

  // Inside YAML frontmatter (line 2: "title: Emoji Demo").
  await editor.press('ControlOrMeta+Home');
  await editor.press('ArrowDown');
  await editor.press('End');
  await page.keyboard.type(' :rocket');
  await expect.poll(saved).toContain('title: Emoji Demo :rocket\n');
  await expect(menu).toHaveCount(0);

  // Inside fenced code block (line 7: "code").
  for (let i = 0; i < 5; i++) await editor.press('ArrowDown');
  await editor.press('End');
  await page.keyboard.type(' :rocket');
  await expect.poll(saved).toContain('code :rocket\n');
  await expect(menu).toHaveCount(0);

  // Inside inline code (line 10: "Inline `code ` end").
  for (let i = 0; i < 3; i++) await editor.press('ArrowDown');
  await editor.press('Home');
  for (let i = 0; i < 13; i++) await editor.press('ArrowRight');
  await page.keyboard.type(':rocket');
  await expect.poll(saved).toContain('Inline `code :rocket` end\n');
  await expect(menu).toHaveCount(0);

  // Picker button also inserts UTF-8 in Raw mode.
  await editor.press('ControlOrMeta+End');
  await bar.getByRole('button', { name: 'Insert emoji' }).click();
  await expect(picker).toBeVisible();
  await search.fill('fire');
  await expect(picker.getByRole('gridcell', { name: /fire/i }).first()).toBeVisible();
  await search.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect.poll(saved).toMatch(/🔥$/);
});

test('Escape closes only the :shortcode: menu inside a Task dialog description without closing the dialog', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  const colsRes = await context.request.get(`${origin}/api/v1/tasks/columns`);
  await expect(colsRes).toBeOK();
  const cols = ((await colsRes.json()) as { items: Array<{ id: string; role?: string }> }).items;
  const inboxID = cols.find((c) => c.role === 'inbox')!.id;
  const task = (await post(context, origin, '/tasks', {
    title: 'Emoji Escape Check',
    column_id: inboxID,
  })) as { id: string; ref: string };

  await page.goto(`/tasks/${task.ref}`);
  const dialog = page.getByTestId('task-dialog');
  await expect(dialog).toBeVisible();

  const description = dialog.getByTestId('task-dialog-description').getByRole('textbox', { name: 'Description' });
  await description.click();
  await page.keyboard.type(':rocket');
  const menu = page.getByTestId('emoji-shortcode-menu');
  await expect(menu).toBeVisible();

  // First Escape dismisses only the shortcode menu; the Task dialog remains open and description stays focused.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(description).toBeFocused();

  // Subsequent trigger accepts with Tab and inserts plain UTF-8 emoji.
  await page.keyboard.type(' :fire');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu).toHaveCount(0);
  await expect(description).toContainText(':rocket 🔥');

  // Typing plain text (no autocomplete/shortcode popup open) lets a single Escape close the Task dialog immediately.
  await page.keyboard.type(' extra desc');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('Escape exits CodeMirror to non-text editor panes across Notes, Scratchpad, and Drive without trashing, and Raw/Styled toggles keep editor focus', async ({ page, context, origin, dataDir }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const notePath = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes', 'EscapeFocus.md');
  const driveDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Docs');
  await mkdir(driveDir, { recursive: true });
  const driveMdPath = join(driveDir, 'DriveEscape.md');
  await writeFile(notePath, '# EscapeFocus\n\nAlpha beta\n');
  await writeFile(driveMdPath, '# DriveEscape\n\nDrive body\n');

  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'EscapeFocus');
  await waitForDriveFile(context, origin, 'Docs', 'DriveEscape.md');

  await page.goto('/notes');
  await page.getByRole('navigation', { name: 'Notes list' }).getByRole('link', { name: /^EscapeFocus/ }).click();
  const pane = page.getByTestId('note-editor-pane');
  const editorHost = pane.getByTestId('markdown-editor');
  const content = editorHost.locator('.cm-content');
  const shortcutGuide = page.getByTestId('shortcut-guide');
  await expect(content).toBeVisible();

  // 1. Inner autocomplete popup consumes Escape first; second Escape blurs CodeMirror to note-editor-pane.
  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/head');
  const completionPopup = page.locator('.cm-tooltip-autocomplete');
  await expect(completionPopup).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(completionPopup).toHaveCount(0);
  await expect(content).toBeFocused();

  // Clear the slash text, then verify selection formatting toolbar also consumes Escape first.
  await page.keyboard.press('Shift+Home');
  await expect(page.locator('.cm-styled-toolbar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.cm-styled-toolbar')).toHaveCount(0);
  await expect(content).toBeFocused();

  // Plain Escape blurs Styled CodeMirror to note-editor-pane (outside .notes-list-groups).
  await page.keyboard.press('Escape');
  await expect(pane).toBeFocused();
  await expect(content).not.toBeFocused();

  // Backspace, Delete, and Meta+Backspace right after Escape blur must NOT trash the open note; ? opens shortcut guide immediately.
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Meta+Backspace');
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await expect(pane).toBeVisible();
  await expect(page.getByTestId('notes-list')).toContainText('EscapeFocus');
  await page.keyboard.press('?');
  await expect(shortcutGuide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutGuide).toHaveCount(0);

  // 2. Switching Styled <-> Raw from inside the editor preserves focus in both directions (shortcut and toolbar buttons).
  const rawBtn = pane.getByRole('button', { name: 'Raw', exact: true });
  const styledBtn = pane.getByRole('button', { name: 'Styled', exact: true });
  await content.click();
  await expect(content).toBeFocused();
  await rawBtn.click();
  await expect(editorHost).toHaveAttribute('data-mode', 'raw');
  await expect(content).toBeFocused();

  // Raw mode Escape blurs to note-editor-pane so Backspace stays safe and ? opens shortcut guide immediately.
  await page.keyboard.type(' raw');
  await page.keyboard.press('Escape');
  await expect(pane).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await expect(pane).toBeVisible();
  await page.keyboard.press('?');
  await expect(shortcutGuide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutGuide).toHaveCount(0);

  // Switching Raw -> Styled via toolbar button and back/forth via Mod+E keeps editor focus.
  await content.click();
  await expect(content).toBeFocused();
  await styledBtn.click();
  await expect(editorHost).toHaveAttribute('data-mode', 'styled');
  await expect(content).toBeFocused();

  await page.keyboard.press('ControlOrMeta+e');
  await expect(editorHost).toHaveAttribute('data-mode', 'raw');
  await expect(content).toBeFocused();
  await page.keyboard.press('ControlOrMeta+e');
  await expect(editorHost).toHaveAttribute('data-mode', 'styled');
  await expect(content).toBeFocused();

  // 3. Notes Scratchpad Escape blurs CodeMirror to notes-scratchpad-pane so Backspace/Delete never trash and ? works immediately.
  await page.goto('/notes?view=scratchpad');
  const scratchPane = page.getByTestId('notes-scratchpad-pane');
  const scratchContent = page.getByTestId('notes-scratchpad-editor').locator('.cm-content');
  await expect(scratchContent).toBeVisible();
  await scratchContent.click();
  await page.keyboard.type('Scratch escape test');
  await page.keyboard.press('Escape');
  await expect(scratchPane).toBeFocused();
  await expect(scratchContent).not.toBeFocused();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Meta+Backspace');
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await page.keyboard.press('?');
  await expect(shortcutGuide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutGuide).toHaveCount(0);

  // 4. Drive Markdown editor Escape blurs CodeMirror to note-editor-pane (outside Drive's file list).
  await page.goto('/drive');
  await page.getByTestId('drive-folder-tree').getByRole('link', { name: 'Docs' }).click();
  await page.getByRole('link', { name: 'DriveEscape.md' }).click();
  const drivePane = page.getByTestId('note-editor-pane');
  const driveContent = drivePane.getByTestId('markdown-editor').locator('.cm-content');
  await expect(driveContent).toBeVisible();
  await driveContent.click();
  await page.keyboard.type(' edited');
  await page.keyboard.press('Escape');
  await expect(drivePane).toBeFocused();
  await expect(driveContent).not.toBeFocused();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('toast')).toHaveCount(0);
  await expect(drivePane).toBeVisible();
  await page.keyboard.press('?');
  await expect(shortcutGuide).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(shortcutGuide).toHaveCount(0);
});

test('renders inline #tag pills in Notes Styled mode, Notes Scratchpad, and list previews with click-to-edit, Cmd/Ctrl+Click filter, Raw literal text, and lossless bytes', async ({
  page,
  context,
  origin,
  dataDir,
}) => {
  const isMac = process.platform === 'darwin';
  const modKey = isMac ? 'Meta' : 'Control';

  const notesDir = join(dataDir, 'storage', 'users', 'drive-smoke', 'Notes');
  const taggedPath = join(notesDir, 'TaggedNote.md');
  const otherPath = join(notesDir, 'OtherNote.md');
  const originalSource = [
    '---',
    'title: TaggedNote',
    'tags:',
    '  - frontmatter-only',
    '---',
    '',
    'Track #work/q2 and #urgent alongside `#code-tag`, #123, [[#heading]], and https://example.com/?#anchor.',
    '',
    'Second line.',
    '',
  ].join('\r\n');

  await writeFile(taggedPath, originalSource);
  await writeFile(otherPath, '# OtherNote\n\nUnrelated body with #personal only.\n');
  await post(context, origin, '/auth/login', { identifier: account.email, password: account.password });
  await rescanAndWaitForNote(context, origin, 'TaggedNote');
  await rescanAndWaitForNote(context, origin, 'OtherNote');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/notes');

  // 1. Notes list preview tokenizes real inline #tags into compact non-interactive pills while skipping code, #123, wikilinks, and URL anchors.
  const taggedRow = page.getByTestId('notes-list').locator('.notes-list-row').filter({ hasText: 'TaggedNote' });
  await expect(taggedRow).toBeVisible();
  const previewWorkPill = taggedRow.locator('.notes-preview .tag-pill.notes-preview-tag[data-tag="work/q2"]');
  const previewUrgentPill = taggedRow.locator('.notes-preview .tag-pill.notes-preview-tag[data-tag="urgent"]');
  await expect(previewWorkPill).toHaveText('#work/q2');
  await expect(previewUrgentPill).toHaveText('#urgent');
  await expect(taggedRow.locator('.notes-preview .notes-preview-tag[data-tag="code-tag"]')).toHaveCount(0);
  await expect(taggedRow.locator('.notes-preview .notes-preview-tag[data-tag="123"]')).toHaveCount(0);
  await expect(taggedRow.locator('.notes-preview .notes-preview-tag[data-tag="heading"]')).toHaveCount(0);
  await expect(taggedRow.locator('.notes-preview .notes-preview-tag[data-tag="anchor"]')).toHaveCount(0);

  // 2. Open TaggedNote in Styled mode: pills render when selection is outside.
  await taggedRow.getByRole('link', { name: /TaggedNote/ }).click();
  const editorHost = page.getByTestId('markdown-editor');
  const editor = page.getByRole('textbox', { name: 'Note editor' });
  await expect(editorHost).toHaveAttribute('data-mode', 'styled');
  await expect(editor).toContainText('Track #work/q2');

  const workPill = editor.locator('.cm-styled-tag.tag-pill[data-tag="work/q2"]');
  const urgentPill = editor.locator('.cm-styled-tag.tag-pill[data-tag="urgent"]');
  await expect(workPill).toHaveText('#work/q2');
  await expect(urgentPill).toHaveText('#urgent');
  await expect(editor.locator('.cm-styled-tag[data-tag="code-tag"]')).toHaveCount(0);
  await expect(editor.locator('.cm-styled-tag[data-tag="123"]')).toHaveCount(0);
  await expect(editor.locator('.cm-styled-tag[data-tag="heading"]')).toHaveCount(0);
  await expect(editor.locator('.cm-styled-tag[data-tag="anchor"]')).toHaveCount(0);
  await expect(editor.locator('.cm-styled-tag[data-tag="frontmatter-only"]')).toHaveCount(0);

  // 3. Normal click unfolds the clicked #tag pill to editable text while sibling pills stay folded.
  await workPill.click();
  await expect(editor).toBeFocused();
  await expect(workPill).toHaveCount(0);
  await expect(urgentPill).toHaveText('#urgent');

  // Moving cursor away folds #work/q2 back into a styled pill.
  await editor.press('ControlOrMeta+End');
  await expect(workPill).toHaveText('#work/q2');

  // 4. Cmd/Ctrl+Click on a styled #tag pill filters Notes by that Tag (matching the Notes App Drawer).
  await workPill.click({ modifiers: [modKey] });
  const searchResults = page.getByRole('region', { name: 'Notes search results' });
  const removeTagChip = searchResults.getByRole('button', { name: 'Remove tag #work/q2' });
  await expect(removeTagChip).toBeVisible();
  await expect(removeTagChip).toHaveClass(/\btag-pill\b/);
  await expect(searchResults).toContainText('1 result');
  await expect(searchResults).toContainText('TaggedNote');
  await expect(searchResults).not.toContainText('OtherNote');

  // Cmd/Ctrl+Click again toggles the tag filter off.
  await workPill.click({ modifiers: [modKey] });
  await expect(removeTagChip).toHaveCount(0);
  await expect(page.getByTestId('notes-list')).toContainText('OtherNote');

  // 5. Raw mode renders plain literal text with zero .cm-styled-tag decorations; switching back restores pills and keeps bytes lossless.
  await page.getByRole('button', { name: 'Raw', exact: true }).click();
  await expect(editorHost).toHaveAttribute('data-mode', 'raw');
  await expect(editor.locator('.cm-styled-tag')).toHaveCount(0);
  await expect(editor).toContainText('#work/q2');

  await page.getByRole('button', { name: 'Styled', exact: true }).click();
  await expect(editorHost).toHaveAttribute('data-mode', 'styled');
  await expect(workPill).toHaveText('#work/q2');
  expect(await readFile(taggedPath, 'utf8')).toBe(originalSource);

  // 6. Notes Scratchpad also decorates inline #tags and unfolds on cursor entry.
  await page.goto('/notes?view=scratchpad');
  const scratchEditor = page.getByTestId('notes-scratchpad-editor').locator('.cm-content');
  await expect(scratchEditor).toBeVisible();
  await scratchEditor.click();
  await page.keyboard.type('Scratch item #work/q2 and `#code` #123');
  await page.keyboard.press('Enter');
  const scratchPill = scratchEditor.locator('.cm-styled-tag.tag-pill[data-tag="work/q2"]');
  await expect(scratchPill).toHaveText('#work/q2');
  await expect(scratchEditor.locator('.cm-styled-tag[data-tag="code"]')).toHaveCount(0);
  await expect(scratchEditor.locator('.cm-styled-tag[data-tag="123"]')).toHaveCount(0);
  await scratchPill.click();
  await expect(scratchPill).toHaveCount(0);
});
