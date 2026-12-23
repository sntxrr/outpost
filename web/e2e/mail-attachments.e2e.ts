import { readFile } from 'node:fs/promises';
import { admin, connectLocalBridgeMailAccount, expect, post, previewPDF, raceKitMessage, test } from './instance';

test.use({ preSeedAdmin: true });

const tinyPNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a50AAAAASUVORK5CYII=',
  'base64',
);
const unsafeSVG = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><script>window.__svgExecuted = true;</script><rect width="32" height="24" fill="#2563eb"/></svg>';
const unsafeHTML = '<!DOCTYPE html><html><body><script>window.__htmlExecuted = true;</script><h1>Raw HTML Preview</h1></body></html>';

const attachments: { name: string; type: string; data: Buffer }[] = [
  { name: 'trail.png', type: 'image/png', data: tinyPNG },
  { name: 'route.pdf', type: 'application/pdf', data: previewPDF() },
  { name: 'splits.csv', type: 'text/csv', data: Buffer.from('Runner,Split\nAlice,5:01\nSamira,4:58\n') },
  { name: 'logo.svg', type: 'image/svg+xml', data: Buffer.from(unsafeSVG) },
  { name: 'page.html', type: 'text/html', data: Buffer.from(unsafeHTML) },
  // Senders often send media as octet-stream: the bytes and name decide.
  { name: 'seek.mp3', type: 'application/octet-stream', data: Buffer.alloc(0) },
  { name: 'seek.webm', type: 'video/webm', data: Buffer.alloc(0) },
  { name: '../tools.bin', type: 'application/octet-stream', data: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]) },
];

async function loadMedia() {
  for (const attachment of attachments) {
    if (attachment.name.startsWith('seek.')) {
      attachment.data = await readFile(new URL(`../../testdata/previews/${attachment.name}`, import.meta.url));
    }
  }
}

test('lists attachments, previews them in the lightbox without running their scripts, and downloads one or all', async ({ page, context, origin, fakeMail }) => {
  await post(context, origin, '/auth/setup', admin);
  await loadMedia();
  await fakeMail.deliverMessage({ subject: 'Race kit', body: '', raw: raceKitMessage(attachments, 'race-kit@studio.example') });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const body = (await response.json()) as { items?: { subject: string }[] };
      return (body.items ?? []).map((message) => message.subject);
    })
    .toContain('Race kit');

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Race kit/ }).click();
  const list = page.getByTestId('mail-reading-pane').getByTestId('mail-attachments');
  await expect(list.getByRole('heading', { name: '8 attachments', exact: true })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(8);
  await expect(list.getByRole('listitem').first()).toContainText('trail.png');
  // A type no viewer can show offers only Download.
  await expect(list.getByRole('button', { name: 'Preview ../tools.bin', exact: true })).toHaveCount(0);

  // Preview opens the shared full-screen Web File Previewer on the attachment.
  await list.getByRole('button', { name: 'Preview trail.png', exact: true }).click();
  const lightbox = page.getByTestId('drive-lightbox');
  await expect(lightbox.getByRole('heading', { level: 1, name: 'trail.png', exact: true })).toBeVisible();
  await expect(lightbox.getByText('1 of 7', { exact: true })).toBeVisible();
  const box = await lightbox.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { width: Math.round(rect.width), height: Math.round(rect.height), vw: window.innerWidth, vh: window.innerHeight };
  });
  expect(Math.abs(box.width - box.vw)).toBeLessThanOrEqual(1);
  expect(Math.abs(box.height - box.vh)).toBeLessThanOrEqual(1);
  // Mail previewer shows Mail-only Save to Drive and omits Drive-only Details / Add to Tasks controls.
  await expect(lightbox.getByRole('button', { name: 'Save to Drive', exact: true })).toBeVisible();
  await expect(lightbox.getByRole('button', { name: 'Details', exact: true })).toHaveCount(0);
  await expect(lightbox.getByTestId('drive-lightbox-add-to-tasks')).toHaveCount(0);

  const photo = lightbox.getByRole('img', { name: 'trail.png', exact: true });
  await expect.poll(() => photo.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  // Zoom controls work on Mail attachment images too.
  await lightbox.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(lightbox.getByTestId('preview-zoom-level')).toHaveText('110%');
  await lightbox.getByRole('button', { name: 'Fit', exact: true }).click();
  await expect(lightbox.getByTestId('preview-zoom-level')).toHaveText('100%');

  // The PDF loads through pdf.js with byte ranges in continuous vertical scroll.
  await page.keyboard.press('ArrowRight');
  await expect(lightbox.getByRole('heading', { level: 1, name: 'route.pdf', exact: true })).toBeVisible();
  await expect(lightbox.getByTestId('preview-pdf-page-indicator')).toHaveText('Page 1 of 2');
  await expect(lightbox.getByRole('img', { name: 'PDF page 1', exact: true })).toBeVisible();
  await expect(lightbox.getByRole('img', { name: 'PDF page 2', exact: true })).toBeVisible();
  await expect(lightbox.getByRole('button', { name: 'Next page' })).toHaveCount(0);

  // Save to Drive directly from the previewer top bar.
  await lightbox.getByRole('button', { name: 'Save to Drive', exact: true }).click();
  const saveDialog = page.getByTestId('mail-save-to-drive');
  await expect(saveDialog).toBeVisible();
  await saveDialog.getByRole('button', { name: 'Save here', exact: true }).click();
  await expect(saveDialog).toHaveCount(0);
  await expect(lightbox.getByTestId('mail-preview-saved-notice')).toContainText('Saved route.pdf to Drive.');

  await page.keyboard.press('ArrowRight');
  const csv = lightbox.getByRole('table', { name: 'splits.csv (CSV table)' });
  await expect(csv.getByRole('cell', { name: 'Samira', exact: true })).toBeVisible();

  // SVG shows only as an image, and HTML only as its source.
  await page.keyboard.press('ArrowRight');
  const svg = lightbox.getByRole('img', { name: 'logo.svg', exact: true });
  await expect.poll(() => svg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(32);
  await expect(lightbox.locator('.drive-lightbox-stage svg')).toHaveCount(0);
  const directSVG = await page.request.get((await svg.getAttribute('src'))!);
  expect(directSVG.headers()['content-disposition']).toContain('attachment');
  expect(directSVG.headers()['content-security-policy']).toBe("default-src 'none'; sandbox");

  await page.keyboard.press('ArrowRight');
  await expect(lightbox.getByText('HTML source', { exact: true })).toBeVisible();
  await expect(lightbox.getByText('<h1>Raw HTML Preview</h1>')).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, '__svgExecuted'))).toBeUndefined();
  expect(await page.evaluate(() => Reflect.get(window, '__htmlExecuted'))).toBeUndefined();

  const fromLightbox = page.waitForEvent('download');
  await lightbox.getByRole('button', { name: 'Download', exact: true }).first().click();
  expect((await fromLightbox).suggestedFilename()).toBe('page.html');

  // Audio and video play from byte ranges and can seek.
  for (const [name, selector, contentType] of [
    ['seek.mp3', 'audio', 'audio/mpeg'],
    ['seek.webm', 'video', 'video/webm'],
  ] as const) {
    const rangePromise = page.waitForResponse((response) =>
      response.url().includes('/parts/') && response.status() === 206 && response.headers()['content-type'] === contentType);
    await page.keyboard.press('ArrowRight');
    await expect(lightbox.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
    await rangePromise;
    const player = lightbox.locator(selector);
    await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.seekable.length)).toBe(1);
    expect(await player.evaluate(async (el: HTMLMediaElement) => {
      const sought = new Promise<void>((resolve) => el.addEventListener('seeked', () => resolve(), { once: true }));
      el.currentTime = 4;
      await sought;
      return el.currentTime;
    })).toBeCloseTo(4);
  }
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);

  // Download one attachment.
  const one = page.waitForEvent('download');
  await list.getByRole('button', { name: 'Download route.pdf', exact: true }).click();
  const pdf = await one;
  expect(pdf.suggestedFilename()).toBe('route.pdf');
  expect((await readFile(await pdf.path())).equals(previewPDF())).toBe(true);

  // Download all as one .zip with names that stay inside it.
  const all = page.waitForEvent('download');
  await list.getByRole('button', { name: 'Download all', exact: true }).click();
  const zip = await all;
  expect(zip.suggestedFilename()).toBe('Race kit.zip');
  const bytes = await readFile(await zip.path());
  expect(bytes.subarray(0, 4).equals(Buffer.from('PK\x03\x04', 'latin1'))).toBe(true);
  for (const name of ['trail.png', 'route.pdf', 'splits.csv', 'logo.svg', 'page.html', 'seek.mp3', 'seek.webm', 'tools.bin']) {
    expect(bytes.includes(name)).toBe(true);
  }
  expect(bytes.includes('../')).toBe(false);
});
