import { deflateSync } from 'node:zlib';
import type { Locator, Page } from '@playwright/test';
import { addRecipient, connectSendingAccount, expect, post, test, type FakeMailServer } from './instance';

test.use({ preSeedAdmin: true });

// Builds a valid RGB PNG of exact dimensions. When `noisy` is true, pseudo-random
// pixel data creates a larger compressed file while staying deterministic.
function makePNG(width: number, height: number, { noisy = false } = {}): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    if (noisy) {
      // Populate first row + a bit with deterministic noise for ~11 KB raw PNG
      // (under 2x 12 KB draft cap and <80% of 12 KB when resized to Large, over 12 KB at Original).
      if (y === 0 || (y === 1 && width > 1000)) {
        const limit = y === 0 ? width * 3 : Math.floor(width * 1.5);
        for (let x = 0; x < limit; x += 1) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          raw[rowStart + 1 + x] = (seed >>> 24) & 0xff;
        }
      }
    } else {
      for (let x = 0; x < width; x += 1) {
        const off = rowStart + 1 + x * 3;
        raw[off] = 64;
        raw[off + 1] = 128;
        raw[off + 2] = 220;
      }
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function startMessage(page: Page, subject: string) {
  await page.goto('/mail');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeVisible();
  await page.keyboard.press('c');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toBeVisible();
  await addRecipient(sheet, 'bob@example.test');
  await sheet.getByLabel('Subject', { exact: true }).fill(subject);
  return sheet;
}

async function pastePNG(body: Locator, png: Buffer, filename: string) {
  const base64 = png.toString('base64');
  await body.evaluate((element, { b64, name }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], name, { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, { b64: base64, name: filename });
}

async function pastePNGAndWaitURL(page: Page, body: Locator, png: Buffer, filename: string): Promise<string> {
  const uploaded = page.waitForResponse((res) =>
    res.url().includes('/attachments?') && res.url().includes(`name=${encodeURIComponent(filename)}`) && res.status() === 201,
  );
  await pastePNG(body, png, filename);
  const res = await uploaded;
  return (await res.json() as { content_url: string }).content_url;
}

async function sentMessage(fakeMail: FakeMailServer) {
  await expect.poll(async () => (await fakeMail.smtpMessages()).length).toBe(1);
  return (await fakeMail.smtpMessages())[0]!.data;
}

test('applies default sizing with empty alt, remembers presets silently, and disables wider presets without upscaling', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Inline sizing presets');
  const body = sheet.getByTestId('compose-body');
  await body.click();

  // 1. Wide 1000×500 PNG defaults to Large (640 px) with alt="" (never raw filename).
  const widePNG = makePNG(1000, 500);
  const firstURL = await pastePNGAndWaitURL(page, body, widePNG, 'IMG_0042.png');
  const firstImg = body.locator(`img.compose-inline-image[src="${firstURL}"]`);
  await expect(firstImg).toHaveAttribute('width', '640');
  await expect(firstImg).toHaveAttribute('alt', '');

  // Clicking the image anchors the contextual bar directly below it.
  await firstImg.click();
  const bar = sheet.getByTestId('compose-inline-image-bar');
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Large', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(bar.getByRole('button', { name: 'Small', exact: true })).toBeEnabled();
  await expect(bar.getByRole('button', { name: 'Medium', exact: true })).toBeEnabled();
  await expect(bar.getByRole('button', { name: 'Original', exact: true })).toBeEnabled();
  await expect(bar.getByTestId('compose-inline-image-meta')).toContainText('640 × 320 px');

  const imgBox = await firstImg.boundingBox();
  const barBox = await bar.boundingBox();
  expect(imgBox).not.toBeNull();
  expect(barBox).not.toBeNull();
  expect(barBox!.y).toBeGreaterThanOrEqual(imgBox!.y + imgBox!.height - 2);

  // Picking Medium updates the image, live readout, and silently persists mail_inline_image_size.
  const prefPatched = page.waitForResponse((res) =>
    res.url().endsWith('/api/v1/me/preferences') && res.request().method() === 'PATCH' && res.ok(),
  );
  await bar.getByRole('button', { name: 'Medium', exact: true }).click();
  const patchRes = await prefPatched;
  expect((await patchRes.json() as { mail_inline_image_size: string }).mail_inline_image_size).toBe('medium');
  await expect(firstImg).toHaveAttribute('width', '480');
  await expect(bar.getByRole('button', { name: 'Medium', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(bar.getByTestId('compose-inline-image-meta')).toContainText('480 × 240 px');

  // 2. Next wide paste applies remembered Medium (480 px).
  await page.keyboard.press('Escape');
  await page.keyboard.press('ArrowDown');
  const secondURL = await pastePNGAndWaitURL(page, body, widePNG, 'second.png');
  const secondImg = body.locator(`img.compose-inline-image[src="${secondURL}"]`);
  await expect(secondImg).toHaveAttribute('width', '480');
  await expect(secondImg).toHaveAttribute('alt', '');

  // 3. Narrow 400×200 PNG is capped at natural width (Original, never upscaled to 480)
  // and disables Medium (480) and Large (640) in the contextual bar.
  await page.keyboard.press('Enter');
  const narrowURL = await pastePNGAndWaitURL(page, body, makePNG(400, 200), 'narrow.png');
  const narrowImg = body.locator(`img.compose-inline-image[src="${narrowURL}"]`);
  await expect(narrowImg).toBeVisible();
  await expect(narrowImg).not.toHaveAttribute('width');
  await narrowImg.click();
  await expect(bar.getByRole('button', { name: 'Small', exact: true })).toBeEnabled();
  await expect(bar.getByRole('button', { name: 'Medium', exact: true })).toBeDisabled();
  await expect(bar.getByRole('button', { name: 'Large', exact: true })).toBeDisabled();
  await expect(bar.getByRole('button', { name: 'Original', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(bar.getByTestId('compose-inline-image-meta')).toContainText('400 × 200 px');

  // Send and verify outgoing HTML carries the chosen width.
  await sheet.getByRole('button', { name: /^Send/ }).click();
  const raw = await sentMessage(fakeMail);
  expect(raw).toContain('width=3D"480"');
});

test('supports full keyboard flow: arrow select, Enter/Tab toolbar entry, live arrow preset stepping, Alt input, Escape, and Delete/Remove', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Keyboard inline image');
  const body = sheet.getByTestId('compose-body');
  await body.click();
  await page.keyboard.type('Intro');
  await page.keyboard.press('Enter');
  const firstURL = await pastePNGAndWaitURL(page, body, makePNG(1000, 500), 'diagram.png');

  const img = body.locator(`img.compose-inline-image[src="${firstURL}"]`);
  await expect(img).toHaveAttribute('width', '640');

  // Place cursor deterministically in the Intro paragraph (toolbar hidden), then ArrowDown onto the atom node.
  const bar = sheet.getByTestId('compose-inline-image-bar');
  await body.locator('p', { hasText: 'Intro' }).click();
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  await expect(bar).toBeVisible();

  // Enter enters the toolbar on the active preset (Large).
  await page.keyboard.press('Enter');
  await expect(bar.getByRole('button', { name: 'Large', exact: true })).toBeFocused();

  // ArrowLeft / ArrowRight step enabled presets live.
  await page.keyboard.press('ArrowLeft');
  await expect(bar.getByRole('button', { name: 'Medium', exact: true })).toBeFocused();
  await expect(img).toHaveAttribute('width', '480');
  await expect(bar.getByTestId('compose-inline-image-meta')).toContainText('480 × 240 px');

  await page.keyboard.press('ArrowRight');
  await expect(bar.getByRole('button', { name: 'Large', exact: true })).toBeFocused();
  await expect(img).toHaveAttribute('width', '640');

  await page.keyboard.press('ArrowRight');
  await expect(bar.getByRole('button', { name: 'Original', exact: true })).toBeFocused();
  await expect(img).not.toHaveAttribute('width');
  await expect(bar.getByTestId('compose-inline-image-meta')).toContainText('1000 × 500 px');

  // Tab moves from presets to Alt, Enter expands Alt input, typing updates alt live.
  await page.keyboard.press('Tab');
  await expect(bar.getByRole('button', { name: 'Alt', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const altInput = bar.getByTestId('compose-inline-image-alt-input');
  await expect(altInput).toBeFocused();
  await page.keyboard.type('Network diagram');
  await expect(img).toHaveAttribute('alt', 'Network diagram');

  // Tab moves to Remove image button.
  await page.keyboard.press('Tab');
  await expect(bar.getByRole('button', { name: 'Remove image', exact: true })).toBeFocused();

  // Escape returns focus to the selected image in the editor without closing Compose.
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();
  await expect(body).toBeFocused();
  await expect(img).toHaveClass(/ProseMirror-selectednode/u);
  await expect(altInput).toHaveCount(0);

  // Tab from the selected image enters the toolbar; Delete while focused on a preset removes it and restores editor focus.
  await page.keyboard.press('Tab');
  await expect(bar.getByRole('button', { name: 'Original', exact: true })).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(img).toHaveCount(0);
  await expect(bar).toHaveCount(0);
  await expect(body).toBeFocused();

  // Clicking the toolbar's Remove image button also removes a selected image cleanly.
  const secondURL = await pastePNGAndWaitURL(page, body, makePNG(1000, 500), 'removable.png');
  const secondImg = body.locator(`img.compose-inline-image[src="${secondURL}"]`);
  await expect(secondImg).toBeVisible();
  await secondImg.click();
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Remove image', exact: true }).click();
  await expect(secondImg).toHaveCount(0);
  await expect(bar).toHaveCount(0);
});

test('preserves imported custom widths verbatim and skips Signature images in the sizing bar', async ({ page, context, origin, fakeMail }) => {
  const account = await connectSendingAccount(context, origin, fakeMail);

  // Create a draft directly via API with two 1000×500 inline images:
  // one with a custom non-preset width (350 px) and one inside a Signature block.
  const created = await post<{ id: string; etag: string }>(context, origin, '/mail/drafts', {
    account_id: account.id,
    identity_id: '',
    to: [{ address: 'bob@example.test' }],
    cc: [],
    bcc: [],
    subject: 'Imported custom width',
    body_html: '<p>Draft body</p>',
    quote_html: '',
  });

  const pngBytes = makePNG(1000, 500);
  const upload1 = await page.request.post(`${origin}/api/v1/mail/drafts/${created.id}/attachments?name=chart.png&inline=true`, {
    headers: { 'Content-Type': 'image/png', Origin: origin },
    data: pngBytes,
  });
  expect(upload1.status()).toBe(201);
  const att1 = await upload1.json() as { content_url: string };

  const upload2 = await page.request.post(`${origin}/api/v1/mail/drafts/${created.id}/attachments?name=sig-logo.png&inline=true`, {
    headers: { 'Content-Type': 'image/png', Origin: origin },
    data: pngBytes,
  });
  expect(upload2.status()).toBe(201);
  const att2 = await upload2.json() as { content_url: string };

  const updateRes = await page.request.put(`${origin}/api/v1/mail/drafts/${created.id}`, {
    headers: { 'If-Match': created.etag, Origin: origin },
    data: {
      account_id: account.id,
      identity_id: '',
      to: [{ address: 'bob@example.test' }],
      cc: [],
      bcc: [],
      subject: 'Imported custom width',
      body_html:
        `<p>See chart:</p>` +
        `<img src="${att1.content_url}" width="350" alt="Quarterly chart">` +
        `<div data-signature=""><p>Regards,</p><img src="${att2.content_url}" alt="Brand mark"></div>`,
      quote_html: '',
    },
  });
  expect(updateRes.ok()).toBe(true);

  await page.goto(`/compose/${created.id}`);
  const sheet = page.getByTestId('compose-sheet');
  const body = sheet.getByTestId('compose-body');
  const customImg = body.locator(`img[src="${att1.content_url}"]`);
  const sigImg = body.locator(`[data-signature] img[src="${att2.content_url}"]`);

  // Custom width and untouched Signature image are never auto-resized.
  await expect(customImg).toHaveAttribute('width', '350');
  await expect(customImg).toHaveAttribute('alt', 'Quarterly chart');
  await expect(sigImg).toBeVisible();
  await expect(sigImg).not.toHaveAttribute('width');

  // Selecting custom-width image shows 350 × 175 px with NO preset highlighted.
  await customImg.click();
  const bar = sheet.getByTestId('compose-inline-image-bar');
  await expect(bar).toBeVisible();
  await expect(bar.getByTestId('compose-inline-image-meta')).toContainText('350 × 175 px');
  for (const label of ['Small', 'Medium', 'Large', 'Original']) {
    await expect(bar.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'false');
  }

  // Selecting the Signature image skips the sizing bar completely.
  await sigImg.click();
  await expect(bar).toHaveCount(0);
});

test('inserts inline images via toolbar Insert image button while preserving cursor selection, and omits the button in plain text and SignatureEditor', async ({ page, context, origin, fakeMail }) => {
  await connectSendingAccount(context, origin, fakeMail);
  const sheet = await startMessage(page, 'Toolbar insert image');
  const body = sheet.getByTestId('compose-body');

  // Verify button and hidden file input attributes in rich-text mode.
  const insertBtn = sheet.getByTestId('compose-insert-image');
  const insertInput = sheet.getByTestId('compose-insert-image-input');
  await expect(insertBtn).toBeVisible();
  await expect(insertBtn).toHaveAttribute('aria-label', 'Insert image');
  await expect(insertInput).toHaveAttribute('accept', 'image/png,image/jpeg,image/gif,image/webp');
  await expect(insertInput).toHaveAttribute('multiple', '');

  // Type two words and position the cursor between them before opening the file chooser.
  await body.click();
  await page.keyboard.type('Before after');
  for (let i = 0; i < 'after'.length; i += 1) {
    await page.keyboard.press('ArrowLeft');
  }

  // Trigger real file-picker chooser via the toolbar button and pick two images.
  const firstUpload = page.waitForResponse((res) =>
    res.url().includes('/attachments?') && res.url().includes('name=first-pick.png') && res.status() === 201,
  );
  const secondUpload = page.waitForResponse((res) =>
    res.url().includes('/attachments?') && res.url().includes('name=second-pick.png') && res.status() === 201,
  );
  const chooserPromise = page.waitForEvent('filechooser');
  await insertBtn.click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    { name: 'first-pick.png', mimeType: 'image/png', buffer: makePNG(1000, 500) },
    { name: 'second-pick.png', mimeType: 'image/png', buffer: makePNG(800, 400) },
  ]);
  const firstURL = ((await (await firstUpload).json()) as { content_url: string }).content_url;
  const secondURL = ((await (await secondUpload).json()) as { content_url: string }).content_url;

  const firstImg = body.locator(`img.compose-inline-image[src="${firstURL}"]`);
  const secondImg = body.locator(`img.compose-inline-image[src="${secondURL}"]`);
  await expect(firstImg).toHaveAttribute('width', '640');
  await expect(secondImg).toHaveAttribute('width', '640');

  // Verify the images landed between "Before " and "after" (selection preserved across file picker).
  const bodyOrder = await body.evaluate((el) => {
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE && node.textContent) {
        parts.push(node.textContent);
      } else if (node instanceof HTMLImageElement && node.classList.contains('compose-inline-image')) {
        parts.push('[IMG]');
      } else {
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(el);
    return parts.join('');
  });
  expect(bodyOrder).toBe('Before [IMG][IMG]after');

  // Plain-text mode omits the rich-text toolbar and Insert image control.
  await sheet.getByRole('switch', { name: 'Plain text', exact: true }).click();
  await sheet.getByRole('button', { name: 'Switch to plain text', exact: true }).click();
  await expect(sheet.getByTestId('compose-insert-image')).toHaveCount(0);
  await expect(sheet.getByTestId('compose-insert-image-input')).toHaveCount(0);

  // Discard draft and verify Settings -> Mail SignatureEditor omits Insert image too.
  await sheet.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect(sheet).toHaveCount(0);

  await page.goto('/settings/mail');
  await page.getByRole('button', { name: 'New signature', exact: true }).click();
  const sigForm = page.getByTestId('mail-signature-form');
  await expect(sigForm).toBeVisible();
  await expect(sigForm.getByTestId('identity-signature')).toBeVisible();
  await expect(sigForm.getByTestId('compose-insert-emoji')).toBeVisible();
  await expect(sigForm.getByTestId('compose-insert-image')).toHaveCount(0);
  await expect(sigForm.getByTestId('compose-insert-image-input')).toHaveCount(0);
});

test('refuses inline Expand while an inline image upload is still in flight so the upload is not dropped', async ({ page, context, origin, fakeMail }) => {
  await fakeMail.deliverMessage({
    from: 'Samira Chen <samira@studio.example>',
    to: [fakeMail.username],
    subject: 'Ridge photos',
    body: 'Send over the trail photo when ready.',
    headers: { 'Message-ID': '<ridge-photo@studio.example>' },
  });
  await connectSendingAccount(context, origin, fakeMail);

  let releaseUpload!: () => void;
  const uploadHeld = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  let uploadStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    uploadStarted = resolve;
  });

  await page.route((url) => url.pathname.includes('/attachments') && url.search.includes('name=inflight.png'), async (route) => {
    uploadStarted();
    await uploadHeld;
    await route.continue();
  });

  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge photos/ }).click();
  await expect(page.getByTestId('mail-reading-pane').getByRole('heading', { name: 'Ridge photos', exact: true })).toBeVisible();

  await page.keyboard.press('r');
  const sheet = page.getByTestId('compose-sheet');
  await expect(sheet).toHaveAttribute('data-view', 'inline');

  const chooserPromise = page.waitForEvent('filechooser');
  await sheet.getByTestId('compose-insert-image').click();
  const chooser = await chooserPromise;
  await chooser.setFiles([{ name: 'inflight.png', mimeType: 'image/png', buffer: makePNG(800, 400) }]);
  await startedPromise;

  // Clicking Expand while the upload is still in flight refuses instead of remounting and dropping it.
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'inline');
  await expect(sheet.locator('.compose-status')).toContainText('Wait for the files to finish attaching.');

  // Once the upload finishes, the image lands in the body and Expand succeeds with it intact.
  releaseUpload();
  await expect(sheet.getByTestId('compose-body').locator('img.compose-inline-image')).toHaveCount(1);
  await sheet.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-view', 'expanded');
  await expect(sheet.getByTestId('compose-body').locator('img.compose-inline-image')).toHaveCount(1);
});

test.describe('estimated payload size warning', () => {
  test.use({ driveMaxSimpleUploadBytes: 30_000, fakeMailSMTPMaxMessageBytes: 12_000 });

  test('estimates resized non-GIF inline images by pixel-area ratio and counts Original at exact bytes', async ({ page, context, origin, fakeMail }) => {
    const account = await connectSendingAccount(context, origin, fakeMail);
    await post(context, origin, `/mail/accounts/${account.id}/test`, {});

    // Noisy 2000×1000 PNG: ~10–14 KB raw (within 2× 12 KB raw draft cap, over 12 KB when base64-encoded at Original).
    const heavyPNG = makePNG(2000, 1000, { noisy: true });
    expect(heavyPNG.length).toBeGreaterThan(9_500);
    expect(heavyPNG.length).toBeLessThan(20_000);

    const sheet = await startMessage(page, 'Size estimate');
    const body = sheet.getByTestId('compose-body');
    await body.click();
    await pastePNG(body, heavyPNG, 'photo.png');

    const img = body.locator('img.compose-inline-image');
    // Defaults to Large (640 px -> 2x HiDPI 1280/2000 = 0.64 -> area ratio 0.4096 -> well under 12 KB limit).
    await expect(img).toHaveAttribute('width', '640');
    const warning = sheet.getByTestId('compose-size-warning');
    await expect(warning).toHaveCount(0);

    // Switching to Original counts exact bytes -> exceeds 12 KB SMTP limit and warns.
    await img.click();
    const bar = sheet.getByTestId('compose-inline-image-bar');
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Original', exact: true }).click();
    await expect(warning).toBeVisible();
    await expect(warning).toHaveAttribute('data-over', '');

    // Switching to Small drops the estimated payload back under the limit and clears the warning.
    await bar.getByRole('button', { name: 'Small', exact: true }).click();
    await expect(warning).toHaveCount(0);
  });
});
