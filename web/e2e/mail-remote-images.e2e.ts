import type { BrowserContext, Page } from '@playwright/test';
import { admin, blockExternalRequests, connectLocalBridgeMailAccount, expect, type FakeMailServer, newTestContext, post, test, trackCSPViolations } from './instance';

test.use({ preSeedAdmin: true });

// A 3x2 PNG, so the test can tell the remote image really loaded.
const photoPNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAEUlEQVR4nGPgqrD5D8MMyBwAf8cKbzF43gsAAAAASUVORK5CYII=',
  'base64',
);
const photoURL = 'https://photos.example/ridge.png';

function photoMessage(): string {
  return [
    'From: Samira Chen <samira@studio.example>',
    'To: alice@example.test',
    'Subject: Ridge photos',
    'Date: Mon, 30 Nov 2026 12:00:00 +0000',
    'Message-ID: <ridge-photos@studio.example>',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    `<html><head><style>h1 { color: rgb(11, 95, 255); }</style></head><body><h1>Ridge photos</h1><img src="${photoURL}" alt="Ridge photo"></body></html>`,
    '',
  ].join('\r\n');
}

async function deliverAndSync(context: BrowserContext, origin: string, fakeMail: FakeMailServer) {
  await fakeMail.deliverMessage({ subject: 'Ridge photos', body: '', raw: photoMessage() });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const page = (await response.json()) as { items?: { subject: string }[] };
      return (page.items ?? []).map((message) => message.subject);
    })
    .toContain('Ridge photos');
}

async function openMessage(page: Page) {
  await page.goto('/mail');
  await page.getByTestId('mail-list-pane').getByRole('button', { name: /Ridge photos/ }).click();
  const frame = page.frameLocator('[data-testid=mail-html-frame]');
  await expect(frame.getByRole('heading', { name: 'Ridge photos' })).toBeVisible();
  return { readingPane: page.getByTestId('mail-reading-pane'), photo: frame.getByRole('img', { name: 'Ridge photo' }) };
}

function naturalWidth(photo: ReturnType<Page['locator']>) {
  return photo.evaluate((img: HTMLImageElement) => img.complete ? img.naturalWidth : 0);
}

test('loads remote images through the image proxy on request and for allowed senders', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await deliverAndSync(context, origin, fakeMail);
  const externalRequests = await blockExternalRequests(context, origin);
  const cspViolations = trackCSPViolations(page);

  // The proxy's own fetch is covered by the Go tests against a fake
  // internet. Here the browser half is checked: the sandboxed frame's policy
  // lets it load the proxy URL, with no referrer.
  const proxyRequests: { url: URL; referer?: string }[] = [];
  await page.route('**/api/v1/mail/remote-image?*', async (route) => {
    const headers = await route.request().allHeaders();
    proxyRequests.push({ url: new URL(route.request().url()), referer: headers['referer'] });
    await route.fulfill({
      status: 200,
      body: photoPNG,
      headers: { 'Content-Type': 'image/png', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' },
    });
  });

  let { readingPane, photo } = await openMessage(page);
  await expect(page.frameLocator('[data-testid=mail-html-frame]').getByRole('heading', { name: 'Ridge photos' }))
    .toHaveCSS('color', 'rgb(11, 95, 255)');
  await expect(readingPane.getByTestId('mail-remote-blocked')).toContainText('Remote images blocked to protect your privacy.');
  await expect(photo).not.toHaveAttribute('src', /.+/);

  // Load images for this message only.
  await readingPane.getByRole('button', { name: 'Load images', exact: true }).click();
  await expect(readingPane.getByTestId('mail-remote-notice')).toHaveCount(0);
  await expect(photo).toHaveAttribute('src', /^\/api\/v1\/mail\/remote-image\?/);
  await expect.poll(() => naturalWidth(photo)).toBe(3);
  const [proxied] = proxyRequests;
  expect(proxied?.url.origin).toBe(origin);
  expect(proxied?.url.searchParams.get('url')).toBe(photoURL);
  expect(proxied?.referer).toBeUndefined();

  // Opening the message again blocks the images again.
  ({ readingPane, photo } = await openMessage(page));
  await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();

  // Always load images from this sender (short link with full address tooltip).
  const alwaysBtn = readingPane.getByRole('button', { name: 'Always load from this sender' });
  await expect(alwaysBtn).toHaveAttribute('title', 'Always load images from samira@studio.example');
  await alwaysBtn.click();
  await expect(readingPane.getByTestId('mail-remote-notice')).toHaveCount(0);
  await expect.poll(() => naturalWidth(photo)).toBe(3);

  ({ readingPane, photo } = await openMessage(page));
  await expect.poll(() => naturalWidth(photo)).toBe(3);
  await expect(readingPane.getByTestId('mail-remote-notice')).toHaveCount(0);

  // The sender is listed in Mail settings under Senders & lists and auto-opens on #remote-images.
  await page.goto('/settings/mail#remote-images');
  const senders = page.getByTestId('mail-remote-senders');
  await expect(senders).toHaveAttribute('open', '');
  await expect(senders.getByTestId('mail-remote-senders-count')).toHaveText('1');
  await expect(senders.getByTestId('mail-remote-sender')).toHaveText(/samira@studio\.example/);
  await senders.getByRole('button', { name: 'Stop always loading images from samira@studio.example' }).click();
  await expect(senders.getByTestId('mail-remote-senders-count')).toHaveText('0');
  await expect(senders.getByText('No senders yet.')).toBeVisible();

  ({ readingPane, photo } = await openMessage(page));
  await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();

  // Nothing left the Instance: every image came through the proxy, with zero CSP violations.
  expect(externalRequests).toEqual([]);
  expect(cspViolations).toEqual([]);
});

// Direct mode leaves the Instance by design, so this scenario runs in its own
// browser context instead of the shared one that fails any request off the
// Outpost origin. Every other external request is still aborted.
test('loads remote images straight from the sender with no referrer when the Admin switches the proxy off', async ({
  browser,
  origin,
  fakeMail,
}) => {
  const context = await newTestContext(browser, { baseURL: origin });
  try {
    const externalRequests = await blockExternalRequests(context, origin);
    const senderRequests: { referer?: string }[] = [];
    await context.route(photoURL, async (route) => {
      const headers = await route.request().allHeaders();
      senderRequests.push({ referer: headers['referer'] });
      await route.fulfill({ status: 200, body: photoPNG, headers: { 'Content-Type': 'image/png' } });
    });
    const page = await context.newPage();
    await post(context, origin, '/auth/setup', admin);

    await page.goto('/admin/general');
    await page.getByTestId('mail_remote_image_proxy').selectOption('direct');
    await expect.poll(async () => {
      const response = await context.request.get(origin + '/api/v1/admin/settings');
      const body = (await response.json()) as { settings?: { key: string; value: unknown }[] };
      return body.settings?.find((setting) => setting.key === 'mail.remote_image_proxy')?.value;
    }).toBe(false);

    await deliverAndSync(context, origin, fakeMail);
    const { readingPane, photo } = await openMessage(page);
    await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();
    expect(externalRequests).toEqual([]);

    await readingPane.getByRole('button', { name: 'Load images', exact: true }).click();
    await expect(photo).toHaveAttribute('src', photoURL);
    await expect.poll(() => naturalWidth(photo)).toBe(3);

    expect(senderRequests.length).toBeGreaterThan(0);
    expect(senderRequests[0]?.referer).toBeUndefined();
    expect(new Set(externalRequests)).toEqual(new Set(['https://photos.example']));
  } finally {
    await context.close();
  }
});

// Valid SVG Tiny P/S brand logo served with Outpost's sandboxing CSP.
const bimiSVG =
  '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100">' +
  '<title>Studio Brand</title>' +
  '<rect width="100" height="100" fill="#0b5fff"/>' +
  '<circle cx="50" cy="50" r="30" fill="#ffffff"/>' +
  '</svg>';

function brandHTMLMessage(from: string, subject: string, messageID: string): string {
  return [
    `From: ${from}`,
    'To: alice@example.test',
    `Subject: ${subject}`,
    'Date: Mon, 30 Nov 2026 12:00:00 +0000',
    `Message-ID: <${messageID}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    `<html><body><h1>${subject}</h1><img src="${photoURL}" alt="Brand banner"></body></html>`,
    '',
  ].join('\r\n');
}

test('shows verified BIMI logos in Comfortable rows only when the sender is allowed for remote images', async ({
  page,
  context,
  origin,
  fakeMail,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await fakeMail.deliverMessage({
    subject: 'Verified brand receipt',
    body: '',
    raw: brandHTMLMessage('Studio Brand <brand@studio.example>', 'Verified brand receipt', 'bimi-verified@studio.example'),
  });
  await fakeMail.deliverMessage({
    subject: 'Unverified same domain',
    body: '',
    raw: brandHTMLMessage('Studio Alerts <alerts@studio.example>', 'Unverified same domain', 'bimi-unverified@studio.example'),
  });
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, { name: 'Personal' });
  await post(context, origin, `/mail/accounts/${account.id}/sync`);

  let verifiedMsgID = '';
  let unverifiedMsgID = '';
  await expect
    .poll(async () => {
      const response = await context.request.get(origin + '/api/v1/mail/messages');
      const pageBody = (await response.json()) as { items?: { id: string; subject: string }[] };
      verifiedMsgID = pageBody.items?.find((m) => m.subject === 'Verified brand receipt')?.id ?? '';
      unverifiedMsgID = pageBody.items?.find((m) => m.subject === 'Unverified same domain')?.id ?? '';
      return Boolean(verifiedMsgID && unverifiedMsgID);
    })
    .toBe(true);

  const externalRequests = await blockExternalRequests(context, origin);
  const cspViolations = trackCSPViolations(page);

  // Real backend refuses the logo route while remote images are blocked.
  const blockedLogoResp = await context.request.get(origin + `/api/v1/mail/messages/${verifiedMsgID}/bimi-logo`);
  expect(blockedLogoResp.status()).toBe(404);

  // Proxy message body images cleanly so clicking "Always load images" succeeds offline.
  await page.route('**/api/v1/mail/remote-image?*', async (route) => {
    await route.fulfill({
      status: 200,
      body: photoPNG,
      headers: { 'Content-Type': 'image/png', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' },
    });
  });

  // The server's own VMC/CMC + DNS verification and hot-cache auth gating are
  // covered by Go HTTP tests against a fake internet. Here we verify the
  // browser half: batched message_ids lookup, remote-image allowlist gating,
  // automatic refetch on allow/remove, and Chromium rendering SVG Tiny P/S
  // inside <img> under Outpost's sandboxing CSP.
  const lookupPayloads: { addresses?: string[]; message_ids?: string[] }[] = [];
  await page.route('**/api/v1/mail/sender-photos', async (route) => {
    const payload = route.request().postDataJSON() as { addresses?: string[]; message_ids?: string[] };
    lookupPayloads.push(payload);
    const realResp = await route.fetch();
    const realBody = (await realResp.json()) as {
      items: { email: string; source: 'contact' | 'bimi'; photo_url: string; contact_id?: string; message_id?: string }[];
    };

    const allowedResp = await context.request.get(origin + '/api/v1/mail/remote-image-senders');
    const allowedPage = (await allowedResp.json()) as { items?: { address: string }[] };
    const brandAllowed = (allowedPage.items ?? []).some((s) => s.address === 'brand@studio.example');
    const hasContact = realBody.items.some((item) => item.email === 'brand@studio.example' && item.source === 'contact');

    if (brandAllowed && !hasContact && (payload.message_ids ?? []).includes(verifiedMsgID)) {
      realBody.items.push({
        email: 'brand@studio.example',
        source: 'bimi',
        photo_url: `/api/v1/mail/messages/${verifiedMsgID}/bimi-logo?v=0123456789abcdef`,
        message_id: verifiedMsgID,
      });
    }
    await route.fulfill({ response: realResp, json: realBody });
  });

  const logoRequests: string[] = [];
  await page.route('**/api/v1/mail/messages/*/bimi-logo*', async (route) => {
    logoRequests.push(route.request().url());
    await route.fulfill({
      status: 200,
      body: bimiSVG,
      headers: {
        'Content-Type': 'image/svg+xml',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': 'inline',
      },
    });
  });

  await page.goto('/mail');
  const listPane = page.getByTestId('mail-list-pane');
  await expect(listPane.getByRole('button', { name: /Verified brand receipt/ })).toBeVisible();

  // Switch to Comfortable density.
  await listPane.getByTestId('mail-density-menu').click();
  const initialLookup = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/mail/sender-photos') && r.request().method() === 'POST',
  );
  await page.getByRole('menuitemradio', { name: 'Comfortable' }).click();
  expect((await initialLookup).ok()).toBe(true);

  // Batched lookup sends message_ids, and while remote images are blocked both rows show initials and no logo loads.
  expect(lookupPayloads.length).toBeGreaterThan(0);
  expect(lookupPayloads[0]?.message_ids).toEqual(expect.arrayContaining([verifiedMsgID, unverifiedMsgID]));
  const verifiedAvatar = listPane.getByRole('button', { name: /Verified brand receipt/ }).getByTestId('mail-sender-avatar');
  const unverifiedAvatar = listPane.getByRole('button', { name: /Unverified same domain/ }).getByTestId('mail-sender-avatar');
  await expect(verifiedAvatar).toHaveAttribute('data-avatar-source', 'initials');
  await expect(unverifiedAvatar).toHaveAttribute('data-avatar-source', 'initials');
  expect(logoRequests).toHaveLength(0);

  // Open the verified message and allow remote images from brand@studio.example.
  await listPane.getByRole('button', { name: /Verified brand receipt/ }).click();
  const readingPane = page.getByTestId('mail-reading-pane');
  await expect(readingPane.getByTestId('mail-remote-blocked')).toBeVisible();
  const allowBrandBtn = readingPane.getByRole('button', { name: 'Always load from this sender' });
  await expect(allowBrandBtn).toHaveAttribute('title', 'Always load images from brand@studio.example');
  await allowBrandBtn.click();

  // Comfortable row updates automatically to show the BIMI SVG logo rendered under the sandboxing CSP.
  await expect(verifiedAvatar).toHaveAttribute('data-avatar-source', 'bimi');
  const bimiImg = verifiedAvatar.locator('img');
  await expect(bimiImg).toHaveAttribute('src', `/api/v1/mail/messages/${verifiedMsgID}/bimi-logo?v=0123456789abcdef`);
  await expect.poll(() => naturalWidth(bimiImg)).toBeGreaterThan(0);
  expect(logoRequests).toHaveLength(1);

  // The other message from the same domain remains on initials.
  await expect(unverifiedAvatar).toHaveAttribute('data-avatar-source', 'initials');

  // Remove the sender in User Settings → Mail via in-app SPA navigation so the
  // React Query cache stays live, verifying resetQueries clears stale BIMI URLs
  // before returning to Mail and makes no stale /bimi-logo request.
  await page.getByTestId('mail-settings-link').click();
  const senders = page.getByTestId('mail-remote-senders');
  await expect(senders).not.toHaveAttribute('open', /.*/);
  await expect(senders.getByTestId('mail-remote-senders-count')).toHaveText('1');
  await senders.locator('summary').click();
  await expect(senders).toHaveAttribute('open', '');
  await expect(senders.getByTestId('mail-remote-sender')).toHaveText(/brand@studio\.example/);
  await senders.getByRole('button', { name: 'Stop always loading images from brand@studio.example' }).click();
  await expect(senders.getByTestId('mail-remote-senders-count')).toHaveText('0');
  await expect(senders.getByText('No senders yet.')).toBeVisible();

  const logoCountBeforeReturn = logoRequests.length;
  const refreshedPhotos = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/mail/sender-photos') && r.request().method() === 'POST',
  );
  await page.getByTestId('nav-mail').click();
  expect((await refreshedPhotos).ok()).toBe(true);
  const returnedAvatar = page.getByTestId('mail-list-pane').getByRole('button', { name: /Verified brand receipt/ }).getByTestId('mail-sender-avatar');
  await expect(returnedAvatar).toHaveAttribute('data-avatar-source', 'initials');
  expect(logoRequests).toHaveLength(logoCountBeforeReturn);

  // No Gravatar or third-party requests ever left the Instance, and zero CSP violations occurred.
  expect(externalRequests).toEqual([]);
  expect(cspViolations).toEqual([]);
});
