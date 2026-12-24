import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, expect, expireStepUp, newTestContext, post, test } from './instance';

type UserMCPResource = components['schemas']['UserMCPResource'];

// RFC 8252 loopback redirects for native/CLI OAuth clients use plain http://127.0.0.1.
// Intercepted in-memory via page.route so no request leaves Playwright.
const LOOPBACK_CALLBACK_ORIGIN = 'http://127.0.0.1:19876';
const LOOPBACK_IPV6_CALLBACK_ORIGIN = 'http://[::1]:19876';

test.use({ preSeedAdmin: true, extraAllowedOrigins: [LOOPBACK_CALLBACK_ORIGIN, LOOPBACK_IPV6_CALLBACK_ORIGIN] });

const OAUTH_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const OAUTH_CHALLENGE = createHash('sha256').update(OAUTH_VERIFIER).digest('base64url');

/**
 * Captures console and page errors while allowing only specifically accounted-for
 * expected 403 step_up_required POST responses on /api/v1/oauth/consent/*.
 */
function trackPageErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const stepUpChecks: Promise<boolean>[] = [];

  page.on('response', (response) => {
    if (
      response.request().method() === 'POST' &&
      response.status() === 403 &&
      new URL(response.url()).pathname.startsWith('/api/v1/oauth/consent/')
    ) {
      stepUpChecks.push(
        response
          .json()
          .then((body: { code?: string }) => body.code === 'step_up_required')
          .catch(() => false),
      );
    }
  });

  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  return {
    consoleErrors,
    pageErrors,
    async expectNoUnexpectedErrors() {
      let allowed403s = (await Promise.all(stepUpChecks)).filter(Boolean).length;
      const unexpected = consoleErrors.filter((text) => {
        if (text.includes('status of 403') && allowed403s > 0) {
          allowed403s -= 1;
          return false;
        }
        return true;
      });
      expect(unexpected).toEqual([]);
      expect(pageErrors).toEqual([]);
    },
  };
}

function hashOpaqueToken(purpose: string, raw: string): string {
  return createHash('sha256').update(`outpost:v1:${purpose}:${raw}`).digest('hex');
}

function authorizeURL(
  origin: string,
  params: {
    clientID: string;
    redirectURI: string;
    scope?: string;
    resource?: string;
    deviceName?: string;
    mobileProtocolRevision?: number;
    driveProtocolRevision?: number;
    state: string;
  },
): string {
  const query = new URLSearchParams({
    client_id: params.clientID,
    response_type: 'code',
    redirect_uri: params.redirectURI,
    state: params.state,
    code_challenge_method: 'S256',
    code_challenge: OAUTH_CHALLENGE,
  });
  if (params.scope) query.set('scope', params.scope);
  if (params.resource) query.set('resource', params.resource);
  if (params.deviceName) query.set('device_name', params.deviceName);
  if (params.mobileProtocolRevision !== undefined) {
    query.set('mobile_protocol_revision', String(params.mobileProtocolRevision));
  }
  if (params.driveProtocolRevision !== undefined) {
    query.set('drive_protocol_revision', String(params.driveProtocolRevision));
  }
  return `${origin}/api/v1/oauth/authorize?${query.toString()}`;
}

async function interceptCallback(page: Page, callbackPrefix: string) {
  let capturedURL: URL | null = null;
  await page.route(`${callbackPrefix}*`, async (route) => {
    capturedURL = new URL(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><body><p id="callback-done">Callback received</p></body></html>',
    });
  });
  return () => capturedURL;
}

async function exchangeAuthCode(
  context: BrowserContext,
  origin: string,
  params: { clientID: string; redirectURI: string; code: string; resource?: string; mobileProtocolRevision?: number; driveProtocolRevision?: number },
) {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    client_id: params.clientID,
    redirect_uri: params.redirectURI,
    code: params.code,
    code_verifier: OAUTH_VERIFIER,
  };
  if (params.resource) form.resource = params.resource;
  if (params.mobileProtocolRevision !== undefined) {
    form.mobile_protocol_revision = String(params.mobileProtocolRevision);
  }
  if (params.driveProtocolRevision !== undefined) {
    form.drive_protocol_revision = String(params.driveProtocolRevision);
  }
  const res = await context.request.post(`${origin}/api/v1/oauth/token`, { form });
  expect(res.ok(), `POST /api/v1/oauth/token failed: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as { access_token: string; refresh_token?: string; token_type: string; scope?: string };
}

async function configureAdminMCP(
  context: BrowserContext,
  origin: string,
  patch: Record<string, unknown>,
) {
  const res = await context.request.patch(`${origin}/api/v1/admin/ai/mcp`, {
    headers: { Origin: origin },
    data: patch,
  });
  expect(res.ok(), `PATCH /api/v1/admin/ai/mcp failed: ${res.status()} ${await res.text()}`).toBe(true);
}

async function setUserMCPEnabled(context: BrowserContext, origin: string, enabled: boolean) {
  const res = await context.request.patch(`${origin}/api/v1/me/mcp`, {
    headers: { Origin: origin },
    data: { enabled },
  });
  expect(res.ok(), `PATCH /api/v1/me/mcp failed: ${res.status()} ${await res.text()}`).toBe(true);
}

async function registerDCRClient(
  context: BrowserContext,
  origin: string,
  body: Record<string, unknown>,
) {
  const res = await context.request.post(`${origin}/api/v1/oauth/register`, { data: body });
  expect(res.status(), `POST /api/v1/oauth/register failed: ${res.status()} ${await res.text()}`).toBe(201);
  return (await res.json()) as { client_id: string };
}

function seedMailSendingIdentities(dataDir: string, workspaceID: string) {
  const now = new Date().toISOString();
  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    db.prepare(
      `INSERT INTO mail_accounts (
         id, workspace_id, name, email, color, provider, protocol, auth_kind,
         imap_host, imap_port, imap_security, imap_username,
         smtp_host, smtp_port, smtp_security, smtp_username,
         credential_cipher, state, last_error, last_synced_at, version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, '#3b82f6', 'generic', 'imap', 'password',
                 '127.0.0.1', 1143, 'local_bridge', 'admin@example.test',
                 '127.0.0.1', 1025, 'local_bridge', 'admin@example.test',
                 '', 'ready', '', '', 1, ?, ?)`,
    ).run('mac_01942228-0000-7000-8000-000000000101', workspaceID, 'Primary Mail', 'admin@example.test', now, now);

    db.prepare(
      `INSERT INTO mail_identities (
         id, workspace_id, mail_account_id, is_primary, email, display_name,
         reply_to, signature_html, signature_text, signature_on_replies, version, created_at, updated_at
       ) VALUES (?, ?, ?, 0, ?, ?, '', '', '', 1, 1, ?, ?)`,
    ).run(
      'sid_01942228-0000-7000-8000-000000000102',
      workspaceID,
      'mac_01942228-0000-7000-8000-000000000101',
      'alerts@example.test',
      'Outpost Alerts',
      now,
      now,
    );
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/**
 * Seeds a snapshotted CIMD approval row in SQLite for offline Chromium E2E.
 * Remote HTTPS CIMD metadata fetches on GET /api/v1/oauth/authorize cannot reach
 * external hosts in isolated E2E runs and are verified end-to-end in Go via
 * internal/app/mcp_cimd_dcr_test.go (TestMCPCIMDOnboardingAllowlistsLoopbackAndConsentPersistence).
 */
function seedCIMDApproval(
  dataDir: string,
  {
    redirectURI,
    resource,
    state,
  }: { redirectURI: string; resource: string; state: string },
): string {
  const rawApproval = randomBytes(32).toString('base64url');
  const approvalHash = hashOpaqueToken('oauth.approval', rawApproval);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const cimdSnapshot = JSON.stringify({
    client_id: 'https://claude.ai/oauth/client-metadata.json',
    client_name: 'Claude',
    client_uri: 'https://claude.ai',
    metadata_origin: 'https://claude.ai',
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1/claude/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
  });
  const emptyPerms = JSON.stringify({
    mail: { read: false, write: false, delete: false, send: false },
    drive: { read: false, write: false, delete: false },
    notes: { read: false, write: false, delete: false },
    calendar: { read: false, write: false, delete: false },
    contacts: { read: false, write: false, delete: false },
    tasks: { read: false, write: false, delete: false },
  });

  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const row = db.prepare(`SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1`).get() as { id: string } | undefined;
    if (!row) throw new Error('expected an active session in SQLite');
    db.prepare(
      `INSERT INTO oauth_approvals (
         approval_hash, client_id, session_id, redirect_uri, challenge, scopes, state,
         purpose, resource, cimd_metadata_json, selected_permissions_json,
         allowed_identity_ids_json, display_name, expires_at
       ) VALUES (?, ?, ?, ?, ?, 'mcp', ?, 'mcp', ?, ?, ?, '[]', 'Claude', ?)`,
    ).run(
      approvalHash,
      'https://claude.ai/oauth/client-metadata.json',
      row.id,
      redirectURI,
      OAUTH_CHALLENGE,
      state,
      resource,
      cimdSnapshot,
      emptyPerms,
      expiresAt,
    );
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  return rawApproval;
}

test('native Outpost app consent parity (Allow + code exchange, Deny, headers, and single-use expiry)', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);

  const callbackURI = `${LOOPBACK_CALLBACK_ORIGIN}/oauth/callback`;
  const getCallback = await interceptCallback(page, callbackURI);

  await page.goto(authorizeURL(origin, {
    clientID: 'outpost-desktop',
    redirectURI: callbackURI,
    scope: 'workspace:read offline_access',
    state: 'native-allow-1',
  }));

  await expect(page).toHaveURL(/\/oauth\/consent\?approval=/);
  const consentURL = new URL(page.url());
  const approvalID = consentURL.searchParams.get('approval');
  expect(approvalID).toBeTruthy();

  // Verify security and no-store cache headers directly on /oauth/consent.
  const shellResp = await context.request.get(consentURL.href);
  expect(shellResp.status()).toBe(200);
  expect(shellResp.headers()['x-frame-options']).toBe('DENY');
  expect(shellResp.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(shellResp.headers()['cache-control']).toBe('no-store');

  await expect(page.getByTestId('oauth-consent-native')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Authorize Outpost Desktop');
  await expect(page.getByTestId('oauth-identity-badge')).toHaveText('Built-in Outpost app');
  await expect(page.getByTestId('oauth-loopback-caution')).toBeVisible();
  await expect(page.getByTestId('oauth-native-scopes')).toContainText('Read your Workspace');
  await expect(page.getByTestId('oauth-native-scopes')).toContainText('Keep access after you close the browser');

  await page.getByTestId('oauth-consent-allow').click();
  await expect(page.locator('#callback-done')).toBeVisible();

  const cb = getCallback();
  expect(cb).not.toBeNull();
  expect(cb!.searchParams.get('state')).toBe('native-allow-1');
  expect(cb!.searchParams.get('code')).toBeTruthy();
  expect(cb!.searchParams.get('iss')).toBeTruthy();

  const tokens = await exchangeAuthCode(context, origin, {
    clientID: 'outpost-desktop',
    redirectURI: callbackURI,
    code: cb!.searchParams.get('code')!,
  });
  expect(tokens.access_token).toBeTruthy();
  expect(tokens.refresh_token).toBeTruthy();

  expect(errors.consoleErrors).toEqual([]);

  // Revisiting the consumed approval triggers an expected 404 and shows the expired screen.
  await page.goto(consentURL.href);
  await expect(page.getByTestId('oauth-consent-expired')).toBeVisible();

  // Deny flow returns access_denied.
  await page.goto(authorizeURL(origin, {
    clientID: 'outpost-desktop',
    redirectURI: callbackURI,
    scope: 'workspace:read',
    state: 'native-deny-2',
  }));
  await expect(page.getByTestId('oauth-consent-native')).toBeVisible();
  await page.getByTestId('oauth-consent-cancel').click();
  await expect(page.locator('#callback-done')).toBeVisible();

  const denyCB = getCallback();
  expect(denyCB!.searchParams.get('state')).toBe('native-deny-2');
  expect(denyCB!.searchParams.get('error')).toBe('access_denied');
  expect(denyCB!.searchParams.get('code')).toBeNull();

  expect(errors.pageErrors).toEqual([]);
});

test('first-party outpost-mobile consent shows device name, Allow, Cancel (access_denied), and accepts dev redirect scheme', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);
  const devCallbackURI = 'com.tumbleweedlabs.outpost.dev:/oauth/callback';

  // 1. Allow flow with dev redirect scheme and device_name.
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(authorizeURL(origin, {
    clientID: 'outpost-mobile',
    redirectURI: devCallbackURI,
    scope: 'workspace:read workspace:write offline_access',
    deviceName: "Maya's iPhone 16",
    mobileProtocolRevision: 1,
    state: 'mobile-allow-1',
  }));

  await expect(page).toHaveURL(/\/oauth\/consent\?approval=/);
  const consentCard = page.getByTestId('oauth-consent-mobile');
  await expect(consentCard).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in to Outpost Mobile');
  await expect(page.getByTestId('oauth-identity-badge')).toHaveText('Built-in Outpost app');
  await expect(page.getByTestId('oauth-mobile-device-name')).toHaveText("Maya's iPhone 16");
  await expect(page.locator('input[type="checkbox"]')).toHaveCount(0);
  await expect(page.getByTestId('oauth-consent-allow')).toHaveText('Allow');
  await expect(page.getByTestId('oauth-consent-cancel')).toHaveText('Cancel');

  // Verify all 3 Surface styles are visually distinct on desktop (Light & Dark), and phone look is uniform across all 3.
  const desktopPanelStyles = new Set<string>();
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(([s, m]) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, [surface, mode] as const);
      await expect(consentCard).toBeVisible();
      if (mode === 'light') {
        const signature = await page.locator('.standalone-panel').evaluate((el) => {
          const cs = getComputedStyle(el);
          return `${cs.borderTopWidth}|${cs.boxShadow === 'none' ? 'none' : 'shadow'}|${cs.borderRadius}`;
        });
        desktopPanelStyles.add(signature);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${surface}/${mode} mobile consent overflow`).toBeLessThanOrEqual(0);
    }
  }
  expect(desktopPanelStyles.size, 'inset, hybrid, and flat desktop consent panels are visually distinct').toBe(3);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    await page.evaluate((s) => {
      localStorage.setItem('outpost.appearance', JSON.stringify({ theme: 'graphite', mode: 'light', surface: s }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'outpost.appearance' }));
    }, surface);
    await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
    await expect(consentCard).toBeVisible();
    const phoneCard = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.standalone-panel')!;
      const card = document.querySelector<HTMLElement>('.oauth-mobile-card')!;
      const cs = getComputedStyle(card);
      return {
        radius: cs.borderRadius,
        matchesCanvas: cs.backgroundColor === getComputedStyle(panel).backgroundColor,
        borderLeft: cs.borderLeftWidth,
        borderRight: cs.borderRightWidth,
      };
    });
    expect(phoneCard, `phone consent card ignores saved surface=${surface}`).toEqual({
      radius: '0px',
      matchesCanvas: true,
      borderLeft: '0px',
      borderRight: '0px',
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  }

  const allowRespPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.startsWith('/api/v1/oauth/consent/'),
  );
  await page.getByTestId('oauth-consent-allow').click();
  const allowResp = await allowRespPromise;
  expect(allowResp.status()).toBe(200);
  const allowBody = (await allowResp.json()) as { redirect_to: string };
  const allowRedirect = new URL(allowBody.redirect_to);
  expect(allowRedirect.protocol).toBe('com.tumbleweedlabs.outpost.dev:');
  expect(allowRedirect.pathname).toBe('/oauth/callback');
  expect(allowRedirect.searchParams.get('state')).toBe('mobile-allow-1');
  expect(allowRedirect.searchParams.get('iss')).toBeTruthy();
  const code = allowRedirect.searchParams.get('code');
  expect(code).toBeTruthy();
  // validateCallbackRedirectURL must accept com.tumbleweedlabs.outpost.dev: without surfacing an inline error.
  await expect(page.locator('[role="alert"]')).toHaveCount(0);

  // Exchange the code at /api/v1/oauth/token and confirm the device appears in /api/v1/me/devices.
  const tokens = await exchangeAuthCode(context, origin, {
    clientID: 'outpost-mobile',
    redirectURI: devCallbackURI,
    code: code!,
    mobileProtocolRevision: 1,
  });
  expect(tokens.access_token).toBeTruthy();
  expect(tokens.refresh_token).toBeTruthy();

  const devicesRes = await context.request.get(`${origin}/api/v1/me/devices`);
  expect(devicesRes.ok()).toBe(true);
  const devicesPage = (await devicesRes.json()) as { items: Array<{ kind: string; name: string }> };
  expect(devicesPage.items.some((d) => d.kind === 'mobile' && d.name === "Maya's iPhone 16")).toBe(true);

  // 2. Cancel flow returns RFC 6749 access_denied to com.tumbleweedlabs.outpost.dev:.
  await page.goto(authorizeURL(origin, {
    clientID: 'outpost-mobile',
    redirectURI: devCallbackURI,
    scope: 'workspace:read workspace:write offline_access',
    deviceName: 'Pixel 9 Dev',
    mobileProtocolRevision: 1,
    state: 'mobile-cancel-2',
  }));
  await expect(page.getByTestId('oauth-consent-mobile')).toBeVisible();
  await expect(page.getByTestId('oauth-mobile-device-name')).toHaveText('Pixel 9 Dev');

  const cancelRespPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.startsWith('/api/v1/oauth/consent/'),
  );
  await page.getByTestId('oauth-consent-cancel').click();
  const cancelResp = await cancelRespPromise;
  expect(cancelResp.status()).toBe(200);
  const cancelBody = (await cancelResp.json()) as { redirect_to: string };
  const cancelRedirect = new URL(cancelBody.redirect_to);
  expect(cancelRedirect.protocol).toBe('com.tumbleweedlabs.outpost.dev:');
  expect(cancelRedirect.searchParams.get('error')).toBe('access_denied');
  expect(cancelRedirect.searchParams.get('state')).toBe('mobile-cancel-2');
  expect(cancelRedirect.searchParams.get('code')).toBeNull();
  await expect(page.locator('[role="alert"]')).toHaveCount(0);

  expect(errors.pageErrors).toEqual([]);
});

test('DCR MCP consent covers unverified badge, neutral heading, loopback notice, matrix, Allowed From, and inline Step-up', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);

  const meRes = await context.request.get(`${origin}/api/v1/me`);
  expect(meRes.ok()).toBe(true);
  const me = (await meRes.json()) as { workspace_id: string };
  seedMailSendingIdentities(dataDir, me.workspace_id);
  await configureAdminMCP(context, origin, {
    enabled: true,
    dcr_mode: 'allowlisted',
    ceiling: {
      mail: { read: true, write: false, delete: false, send: true },
      drive: { read: false, write: false, delete: false },
      notes: { read: true, write: true, delete: false },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: false, write: false, delete: false },
      tasks: { read: true, write: false, delete: false },
    },
  });
  await setUserMCPEnabled(context, origin, true);

  const dcr = await registerDCRClient(context, origin, {
    client_name: 'Self-Hosted CLI',
    redirect_uris: ['http://127.0.0.1/dcr/callback'],
    token_endpoint_auth_method: 'none',
  });

  const callbackURI = `${LOOPBACK_CALLBACK_ORIGIN}/dcr/callback`;
  const getCallback = await interceptCallback(page, callbackURI);

  await page.goto(authorizeURL(origin, {
    clientID: dcr.client_id,
    redirectURI: callbackURI,
    scope: 'mcp',
    state: 'dcr-flow-1',
  }));

  await expect(page).toHaveURL(/\/oauth\/consent\?approval=/);
  await expect(page.getByTestId('oauth-consent-mcp')).toBeVisible();
  // Unverified DCR names must stay out of the main heading and inside the labelled identity card.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Authorize an AI assistant');
  await expect(page.getByTestId('oauth-client-name')).toContainText('Self-Hosted CLI');
  await expect(page.getByTestId('oauth-identity-badge')).toHaveText('Self-reported (unverified)');
  await expect(page.getByTestId('oauth-metadata-origin')).toHaveCount(0);
  await expect(page.getByTestId('oauth-loopback-caution')).toBeVisible();
  await expect(page.getByTestId('oauth-provider-sync-disclosure')).toBeVisible();

  // Starts all-unchecked; submitting with zero permissions shows validation error without opening Step-up.
  await expect(page.getByTestId('mcp-cell-mail-read')).not.toBeChecked();
  await expect(page.getByTestId('mcp-cell-notes-read')).not.toBeChecked();
  await expect(page.getByTestId('mcp-cell-drive-read')).toBeDisabled();
  await page.getByTestId('oauth-consent-allow').click();
  await expect(page.getByTestId('oauth-permissions-error')).toBeVisible();
  await expect(page.getByTestId('step-up-dialog')).toHaveCount(0);

  // "Allow Read-only" helper checks only Admin-permitted Read cells.
  await page.getByTestId('mcp-allow-readonly').click();
  await expect(page.getByTestId('mcp-cell-mail-read')).toBeChecked();
  await expect(page.getByTestId('mcp-cell-notes-read')).toBeChecked();
  await expect(page.getByTestId('mcp-cell-tasks-read')).toBeChecked();
  await expect(page.getByTestId('mcp-cell-drive-read')).not.toBeChecked();

  // Enabling Mail: Send surfaces both the Mail: Read + mutation warning and Allowed From addresses selector.
  await page.getByTestId('mcp-cell-mail-send').check();
  await expect(page.getByTestId('mcp-mail-mutation-warning')).toBeVisible();
  await expect(page.getByTestId('mcp-sending-identity-selector')).toBeVisible();

  await page.getByTestId('mcp-identities-selected').check();
  await page.getByTestId('oauth-consent-allow').click();
  await expect(page.getByTestId('oauth-identities-error')).toBeVisible();

  const alertsID = 'sid_01942228-0000-7000-8000-000000000102';
  await page.getByTestId(`mcp-identity-${alertsID}`).check();
  await page.getByTestId('display_name').fill('My Local Agent');

  // Expire Step-up so Allow triggers inline Step-up Re-authentication.
  expireStepUp(dataDir);
  await page.getByTestId('oauth-consent-allow').click();
  const stepUpDialog = page.getByTestId('step-up-dialog');
  await expect(stepUpDialog).toBeVisible();
  await stepUpDialog.getByLabel('Current password').fill(admin.password);
  await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();

  await expect(page.locator('#callback-done')).toBeVisible();
  const cb = getCallback();
  expect(cb!.searchParams.get('state')).toBe('dcr-flow-1');
  expect(cb!.searchParams.get('code')).toBeTruthy();

  const tokens = await exchangeAuthCode(context, origin, {
    clientID: dcr.client_id,
    redirectURI: callbackURI,
    code: cb!.searchParams.get('code')!,
  });
  expect(tokens.access_token).toBeTruthy();

  const userMCPRes = await context.request.get(`${origin}/api/v1/me/mcp`);
  expect(userMCPRes.ok()).toBe(true);
  const userMCP = (await userMCPRes.json()) as UserMCPResource;
  expect(userMCP.connections).toHaveLength(1);
  expect(userMCP.connections[0]!.display_name).toBe('My Local Agent');
  expect(userMCP.connections[0]!.permissions.mail.send).toBe(true);
  expect(userMCP.connections[0]!.allowed_identity_ids).toEqual([alertsID]);

  await errors.expectNoUnexpectedErrors();
});

test('CIMD verified origin badge and OIDC Step-up button round-trip preserve selected permissions', async ({ page, context, origin, dataDir }) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);

  await configureAdminMCP(context, origin, {
    enabled: true,
    ceiling: {
      mail: { read: true, write: false, delete: false, send: false },
      drive: { read: false, write: false, delete: false },
      notes: { read: true, write: true, delete: false },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: false, write: false, delete: false },
      tasks: { read: true, write: false, delete: false },
    },
  });
  await setUserMCPEnabled(context, origin, true);

  const mcpRes = await context.request.get(`${origin}/api/v1/me/mcp`);
  expect(mcpRes.ok()).toBe(true);
  const mcpInfo = (await mcpRes.json()) as UserMCPResource;

  const callbackURI = `${LOOPBACK_CALLBACK_ORIGIN}/claude/callback`;
  const getCallback = await interceptCallback(page, callbackURI);
  const approvalID = seedCIMDApproval(dataDir, {
    redirectURI: callbackURI,
    resource: mcpInfo.endpoint_url,
    state: 'cimd-stepup-1',
  });

  // Expose an OIDC provider in /api/v1/meta and intercept the OIDC Step-up redirect so we
  // exercise StepUpPrompt's real "Verify with Acme SSO" button, useLocation().href -> next
  // encoding, and followProvider() return navigation to /oauth/consent?approval=... cross-platform.
  let requestedOIDCNext: string | null = null;
  await page.route('**/api/v1/meta', async (route) => {
    const response = await route.fetch();
    const meta = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: {
        ...meta,
        oidc: { available: true, display_name: 'Acme SSO', start_endpoint: `${origin}/api/v1/auth/oidc/start` },
      },
    });
  });
  await page.route('**/api/v1/auth/oidc/step-up?*', async (route) => {
    requestedOIDCNext = new URL(route.request().url()).searchParams.get('next');
    const stepUpRes = await context.request.post(`${origin}/api/v1/auth/step-up`, {
      headers: { Origin: origin },
      data: { password: admin.password },
    });
    expect(stepUpRes.ok()).toBe(true);
    await route.fulfill({ json: { authorization_url: origin + (requestedOIDCNext ?? '/') } });
  });

  expireStepUp(dataDir);
  await page.goto(`/oauth/consent?approval=${encodeURIComponent(approvalID)}`);

  await expect(page.getByTestId('oauth-consent-mcp')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Authorize Claude');
  await expect(page.getByTestId('oauth-identity-badge')).toHaveText('Verified metadata origin');
  await expect(page.getByTestId('oauth-name-source')).toHaveText('Publisher-supplied name');
  await expect(page.getByTestId('oauth-metadata-origin')).toContainText('https://claude.ai');
  await expect(page.getByTestId('oauth-step-up-note')).toBeVisible();

  await page.getByTestId('display_name').fill('Claude Work');
  await page.getByTestId('mcp-cell-notes-read').check();
  await page.getByTestId('mcp-cell-notes-write').check();

  // Clicking Allow without Step-up persists the draft onto oauth_approvals and opens the Step-up dialog.
  await page.getByTestId('oauth-consent-allow').click();
  const stepUpDialog = page.getByTestId('step-up-dialog');
  await expect(stepUpDialog).toBeVisible();

  // Click the real OIDC Step-up button and verify it carries next=/oauth/consent?approval=... back cleanly.
  await stepUpDialog.getByRole('button', { name: 'Verify with Acme SSO' }).click();
  await expect(page.getByTestId('oauth-step-up-satisfied')).toBeVisible();
  expect(requestedOIDCNext).toBe(`/oauth/consent?approval=${approvalID}`);
  await expect(page.getByTestId('display_name')).toHaveValue('Claude Work');
  await expect(page.getByTestId('mcp-cell-notes-read')).toBeChecked();
  await expect(page.getByTestId('mcp-cell-notes-write')).toBeChecked();

  // Now Allow succeeds immediately without another Step-up dialog.
  await page.getByTestId('oauth-consent-allow').click();
  await expect(page.locator('#callback-done')).toBeVisible();

  const cb = getCallback();
  expect(cb!.searchParams.get('state')).toBe('cimd-stepup-1');
  expect(cb!.searchParams.get('code')).toBeTruthy();

  const tokens = await exchangeAuthCode(context, origin, {
    clientID: 'https://claude.ai/oauth/client-metadata.json',
    redirectURI: callbackURI,
    code: cb!.searchParams.get('code')!,
  });
  expect(tokens.access_token).toBeTruthy();

  await errors.expectNoUnexpectedErrors();
});

test.describe('OIDC Step-up round-trip with real fake provider', () => {
  test.use({ preSeedAdmin: false, oidcProvider: true });
  // Go on macOS verifies certificates with the system keychain and ignores
  // SSL_CERT_FILE, so the Instance cannot trust the fake provider there.
  test.skip(process.platform === 'darwin', 'needs SSL_CERT_FILE, which Go ignores on macOS');

  test('completes real OIDC Step-up callback and preserves draft MCP consent selections', async ({ page, context, origin, dataDir, idp }) => {
    await post(context, origin, '/auth/setup', admin);
    const errors = trackPageErrors(page);

    // Configure hybrid OIDC and link the Admin account via the real fake IdP.
    const patchOIDC = await context.request.patch(`${origin}/api/v1/admin/settings/oidc`, {
      headers: { Origin: origin },
      data: {
        login_mode: 'hybrid',
        issuer: idp!.issuer,
        client_id: idp!.clientID,
        client_secret: idp!.clientSecret,
        display_name: 'Example ID',
      },
    });
    expect(patchOIDC.ok()).toBe(true);

    const testStart = await context.request.post(`${origin}/api/v1/admin/settings/oidc/test?next=${encodeURIComponent('/admin/sign-in')}`, {
      headers: { Origin: origin },
    });
    expect(testStart.ok()).toBe(true);
    const testAuthURL = ((await testStart.json()) as { authorization_url: string }).authorization_url;
    const testCallback = idp!.authorize(testAuthURL, origin, { sub: 'admin-oidc-sub', email: admin.email });
    const testFinish = await context.request.get(testCallback, { maxRedirects: 0 });
    expect(testFinish.status()).toBe(302);

    await configureAdminMCP(context, origin, {
      enabled: true,
      ceiling: {
        mail: { read: false, write: false, delete: false, send: false },
        drive: { read: false, write: false, delete: false },
        notes: { read: true, write: true, delete: false },
        calendar: { read: false, write: false, delete: false },
        contacts: { read: false, write: false, delete: false },
        tasks: { read: false, write: false, delete: false },
      },
    });
    await setUserMCPEnabled(context, origin, true);

    const mcpRes = await context.request.get(`${origin}/api/v1/me/mcp`);
    expect(mcpRes.ok()).toBe(true);
    const mcpInfo = (await mcpRes.json()) as UserMCPResource;

    const callbackURI = `${LOOPBACK_CALLBACK_ORIGIN}/claude/callback`;
    const getCallback = await interceptCallback(page, callbackURI);
    const approvalID = seedCIMDApproval(dataDir, {
      redirectURI: callbackURI,
      resource: mcpInfo.endpoint_url,
      state: 'real-oidc-stepup',
    });

    // Answer the real OIDC Step-up redirect server-to-server through the fake IdP.
    await page.route('**/api/v1/auth/oidc/step-up?*', async (route) => {
      const response = await route.fetch();
      const asked = ((await response.json()) as { authorization_url: string }).authorization_url;
      const back = idp!.authorize(asked, origin, { sub: 'admin-oidc-sub', email: admin.email });
      await route.fulfill({ response, json: { authorization_url: back } });
    });

    expireStepUp(dataDir);
    await page.goto(`/oauth/consent?approval=${encodeURIComponent(approvalID)}`);
    await expect(page.getByTestId('oauth-consent-mcp')).toBeVisible();

    await page.getByTestId('display_name').fill('Claude OIDC Real');
    await page.getByTestId('mcp-cell-notes-read').check();
    await page.getByTestId('oauth-consent-allow').click();

    const stepUpDialog = page.getByTestId('step-up-dialog');
    await expect(stepUpDialog).toBeVisible();
    await stepUpDialog.getByRole('button', { name: 'Verify with Example ID' }).click();

    // Real /api/v1/auth/oidc/callback redirects back to /oauth/consent?approval=... with draft intact.
    await expect(page).toHaveURL(new RegExp(`/oauth/consent\\?approval=${approvalID}$`));
    await expect(page.getByTestId('oauth-step-up-satisfied')).toBeVisible();
    await expect(page.getByTestId('display_name')).toHaveValue('Claude OIDC Real');
    await expect(page.getByTestId('mcp-cell-notes-read')).toBeChecked();

    await page.getByTestId('oauth-consent-allow').click();
    await expect(page.locator('#callback-done')).toBeVisible();
    expect(getCallback()!.searchParams.get('code')).toBeTruthy();

    await errors.expectNoUnexpectedErrors();
  });
});

test('refusal cards when User MCP is off and when Admin ceiling is all-zero', async ({ page, context, origin }) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);

  await configureAdminMCP(context, origin, {
    enabled: true,
    dcr_mode: 'allowlisted',
  });
  const dcr = await registerDCRClient(context, origin, {
    client_name: 'Refused Agent',
    redirect_uris: ['http://127.0.0.1/refuse/callback'],
    token_endpoint_auth_method: 'none',
  });

  const callbackURI = `${LOOPBACK_CALLBACK_ORIGIN}/refuse/callback`;
  const getCallback = await interceptCallback(page, callbackURI);

  // 1. User MCP OFF -> refusal card links to /settings/connected-apps in a new tab, Cancel returns access_denied.
  await page.goto(authorizeURL(origin, {
    clientID: dcr.client_id,
    redirectURI: callbackURI,
    scope: 'mcp',
    state: 'refuse-user-off',
  }));
  await expect(page.getByTestId('oauth-consent-refusal')).toHaveAttribute('data-reason', 'user_mcp_disabled');
  await expect(page.getByTestId('oauth-refusal-settings-link')).toHaveAttribute('href', '/settings/connected-apps');
  await expect(page.getByTestId('oauth-refusal-settings-link')).toHaveAttribute('target', '_blank');
  await expect(page.getByTestId('oauth-consent-allow')).toHaveCount(0);

  await page.getByTestId('oauth-consent-cancel').click();
  await expect(page.locator('#callback-done')).toBeVisible();
  expect(getCallback()!.searchParams.get('error')).toBe('access_denied');
  expect(getCallback()!.searchParams.get('state')).toBe('refuse-user-off');

  // 2. User MCP ON with all-zero Admin ceiling -> refusal card with Cancel returning access_denied.
  await setUserMCPEnabled(context, origin, true);
  await page.goto(authorizeURL(origin, {
    clientID: dcr.client_id,
    redirectURI: callbackURI,
    scope: 'mcp',
    state: 'refuse-zero-ceiling',
  }));
  await expect(page.getByTestId('oauth-consent-refusal')).toHaveAttribute('data-reason', 'admin_ceiling_empty');
  await expect(page.getByTestId('oauth-consent-allow')).toHaveCount(0);

  await page.getByTestId('oauth-consent-cancel').click();
  await expect(page.locator('#callback-done')).toBeVisible();
  expect(getCallback()!.searchParams.get('error')).toBe('access_denied');
  expect(getCallback()!.searchParams.get('state')).toBe('refuse-zero-ceiling');

  expect(errors.consoleErrors).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});

test('unauthenticated consent redirects to login and phone viewport renders without horizontal overflow', async ({ page, context, origin, browser }) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);

  // Unauthenticated access to /oauth/consent redirects to /login with next preserved.
  const visitor = await newTestContext(browser, { baseURL: origin });
  try {
    const visitorPage = await visitor.newPage();
    await visitorPage.goto('/oauth/consent?approval=unauth-token');
    await expect(visitorPage).toHaveURL(/\/login\?next=/);
  } finally {
    await visitor.close();
  }

  await configureAdminMCP(context, origin, {
    enabled: true,
    dcr_mode: 'allowlisted',
    ceiling: {
      mail: { read: true, write: false, delete: false, send: true },
      drive: { read: true, write: false, delete: false },
      notes: { read: true, write: true, delete: false },
      calendar: { read: true, write: false, delete: false },
      contacts: { read: true, write: false, delete: false },
      tasks: { read: true, write: false, delete: false },
    },
  });
  await setUserMCPEnabled(context, origin, true);

  const dcr = await registerDCRClient(context, origin, {
    client_name: 'Responsive Agent',
    redirect_uris: ['http://127.0.0.1/resp/callback'],
    token_endpoint_auth_method: 'none',
  });

  const phoneViewports = [
    { viewport: { width: 390, height: 800 }, hasTouch: true },
    { viewport: { width: 844, height: 390 }, hasTouch: true },
  ];
  const storageState = await context.storageState();

  for (const options of phoneViewports) {
    const phoneContext = await newTestContext(browser, {
      baseURL: origin,
      serviceWorkers: 'block',
      storageState,
      ...options,
    });
    try {
      const phonePage = await phoneContext.newPage();
      const phoneErrors = trackPageErrors(phonePage);
      await phonePage.goto(authorizeURL(origin, {
        clientID: dcr.client_id,
        redirectURI: `${LOOPBACK_CALLBACK_ORIGIN}/resp/callback`,
        scope: 'mcp',
        state: `responsive-check-${options.viewport.width}`,
      }));
      await expect(phonePage.getByTestId('oauth-consent-mcp')).toBeVisible();
      await expect(phonePage.getByTestId('oauth-consent-allow')).toBeVisible();
      await expect(phonePage.locator('html')).toHaveAttribute('data-surface', 'phone');

      const metrics = await phonePage.evaluate(() => {
        const shell = document.querySelector<HTMLElement>('.standalone')!;
        const panel = document.querySelector<HTMLElement>('.standalone-panel')!;
        const allow = document.querySelector<HTMLElement>('[data-testid="oauth-consent-allow"]')!;
        const shellStyle = getComputedStyle(shell);
        const panelStyle = getComputedStyle(panel);
        const panelBox = panel.getBoundingClientRect();
        const allowBox = allow.getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          shellPadding: [shellStyle.paddingTop, shellStyle.paddingRight, shellStyle.paddingBottom, shellStyle.paddingLeft],
          panelShadow: panelStyle.boxShadow,
          panelBorders: [panelStyle.borderTopWidth, panelStyle.borderRightWidth, panelStyle.borderBottomWidth, panelStyle.borderLeftWidth],
          panelRadius: panelStyle.borderRadius,
          panelPaddingLeft: panelStyle.paddingLeft,
          panelPaddingRight: panelStyle.paddingRight,
          panelLeft: panelBox.left,
          panelWidth: panelBox.width,
          allowWidth: allowBox.width,
          allowHeight: allowBox.height,
        };
      });
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      expect(metrics.shellPadding).toEqual(['0px', '0px', '0px', '0px']);
      expect(metrics.panelShadow).toBe('none');
      expect(metrics.panelBorders).toEqual(['0px', '0px', '0px', '0px']);
      expect(metrics.panelRadius).toBe('0px');
      expect(metrics.panelPaddingLeft).toBe('16px');
      expect(metrics.panelPaddingRight).toBe('16px');
      expect(Math.abs(metrics.panelLeft)).toBeLessThanOrEqual(1);
      expect(Math.abs(metrics.panelWidth - metrics.innerWidth)).toBeLessThanOrEqual(1);
      expect(Math.abs(metrics.allowWidth - (metrics.innerWidth - 32))).toBeLessThanOrEqual(1);
      expect(metrics.allowHeight).toBeGreaterThanOrEqual(44);

      expect(phoneErrors.consoleErrors).toEqual([]);
      expect(phoneErrors.pageErrors).toEqual([]);
    } finally {
      await phoneContext.close();
    }
  }

  expect(errors.consoleErrors).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});

test('Outpost Drive consent displays drive:read/drive:write copy, defaults omitted scope to drive:read, supports IPv6 loopback, and enforces least-privilege tokens', async ({
  page,
  context,
  origin,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const errors = trackPageErrors(page);

  // 1. Full drive:read drive:write offline_access on IPv4 loopback.
  const ipv4Callback = `${LOOPBACK_CALLBACK_ORIGIN}/oauth/callback`;
  const getIPv4Callback = await interceptCallback(page, ipv4Callback);

  await page.goto(authorizeURL(origin, {
    clientID: 'outpost-drive',
    redirectURI: ipv4Callback,
    scope: 'drive:read drive:write offline_access',
    driveProtocolRevision: 1,
    state: 'drive-allow-1',
  }));

  await expect(page).toHaveURL(/\/oauth\/consent\?approval=/);
  await expect(page.getByTestId('oauth-consent-native')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Authorize Outpost Drive');
  await expect(page.getByTestId('oauth-identity-badge')).toHaveText('Built-in Outpost app');
  await expect(page.getByTestId('oauth-loopback-caution')).toBeVisible();
  const scopeList = page.getByTestId('oauth-native-scopes');
  await expect(scopeList).toContainText('Read your Drive files, folders, and Share Links');
  await expect(scopeList).toContainText('Create, edit, organize, share, and move Drive files to Trash');
  await expect(scopeList).toContainText('Keep access after you close the browser');

  await page.getByTestId('oauth-consent-allow').click();
  await expect(page.locator('#callback-done')).toBeVisible();

  const cb1 = getIPv4Callback();
  expect(cb1).not.toBeNull();
  expect(cb1!.searchParams.get('state')).toBe('drive-allow-1');
  expect(cb1!.searchParams.get('code')).toBeTruthy();

  const rwTokens = await exchangeAuthCode(context, origin, {
    clientID: 'outpost-drive',
    redirectURI: ipv4Callback,
    code: cb1!.searchParams.get('code')!,
    driveProtocolRevision: 1,
  });
  expect(rwTokens.access_token).toBeTruthy();
  expect(rwTokens.refresh_token).toBeTruthy();
  expect(rwTokens.scope).toBe('drive:read drive:write offline_access');

  // Verify the issued token works on Drive with X-Outpost-Drive-Protocol and is denied on non-Drive routes.
  const driveRes = await context.request.get(`${origin}/api/v1/drive/items`, {
    headers: {
      Authorization: `Bearer ${rwTokens.access_token}`,
      'X-Outpost-Drive-Protocol': '1',
    },
  });
  expect(driveRes.status()).toBe(200);
  const devicesRes = await context.request.get(`${origin}/api/v1/me/devices`, {
    headers: {
      Authorization: `Bearer ${rwTokens.access_token}`,
      'X-Outpost-Drive-Protocol': '1',
    },
  });
  expect(devicesRes.status()).toBe(403);

  // 2. Omitted scope on IPv6 loopback defaults strictly to drive:read and Deny returns access_denied.
  const ipv6Callback = `${LOOPBACK_IPV6_CALLBACK_ORIGIN}/oauth/callback`;
  const getIPv6Callback = await interceptCallback(page, ipv6Callback);

  await page.goto(authorizeURL(origin, {
    clientID: 'outpost-drive',
    redirectURI: ipv6Callback,
    driveProtocolRevision: 1,
    state: 'drive-default-ipv6',
  }));

  await expect(page.getByTestId('oauth-consent-native')).toBeVisible();
  await expect(page.getByTestId('oauth-redirect-host')).toContainText('::1');
  await expect(page.getByTestId('oauth-native-scopes').locator('li')).toHaveCount(1);
  await expect(page.getByTestId('oauth-native-scopes')).toContainText('Read your Drive files, folders, and Share Links');

  await page.getByTestId('oauth-consent-cancel').click();
  await expect(page.locator('#callback-done')).toBeVisible();
  const denyCB = getIPv6Callback();
  expect(denyCB).not.toBeNull();
  expect(denyCB!.searchParams.get('state')).toBe('drive-default-ipv6');
  expect(denyCB!.searchParams.get('error')).toBe('access_denied');
  expect(denyCB!.searchParams.get('code')).toBeNull();

  expect(errors.consoleErrors).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});
