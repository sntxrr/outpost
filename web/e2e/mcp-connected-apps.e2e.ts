import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext, Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { admin, expect, expireStepUp, post, test } from './instance';

type UserMCPResource = components['schemas']['UserMCPResource'];

test.use({ preSeedAdmin: true });

function trackPageErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  return { consoleErrors, pageErrors };
}

async function fetchUserMCP(context: BrowserContext, origin: string): Promise<UserMCPResource> {
  const res = await context.request.get(`${origin}/api/v1/me/mcp`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as UserMCPResource;
}

async function enableInstanceMCPWithCeiling(context: BrowserContext, origin: string) {
  const res = await context.request.patch(`${origin}/api/v1/admin/ai/mcp`, {
    headers: { Origin: origin },
    data: {
      enabled: true,
      ceiling: {
        mail: { read: true, write: false, delete: false, send: true },
        drive: { read: true, write: false, delete: false },
        notes: { read: true, write: true, delete: false },
        calendar: { read: true, write: false, delete: false },
        contacts: { read: true, write: false, delete: false },
        tasks: { read: true, write: false, delete: false },
      },
    },
  });
  expect(res.ok(), `PATCH /api/v1/admin/ai/mcp failed: ${res.status()} ${await res.text()}`).toBe(true);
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
    ).run('mac_01942228-0000-7000-8000-000000000001', workspaceID, 'Primary Mail', 'admin@example.test', now, now);

    // Inserting a mail_account automatically creates its primary identity (sid_...) via trigger.
    db.prepare(
      `INSERT INTO mail_identities (
         id, workspace_id, mail_account_id, is_primary, email, display_name,
         reply_to, signature_html, signature_text, signature_on_replies, version, created_at, updated_at
       ) VALUES (?, ?, ?, 0, ?, ?, '', '', '', 1, 1, ?, ?)`,
    ).run(
      'sid_01942228-0000-7000-8000-000000000002',
      workspaceID,
      'mac_01942228-0000-7000-8000-000000000001',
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

function seedOAuthMCPConnection(
  dataDir: string,
  {
    userID,
    workspaceID,
    origin,
    connectionID = 'mcc_01942228-0000-7000-8000-000000000011',
    familyID = 'fam_01942228-0000-7000-8000-000000000011',
    displayName = 'Claude',
    permissionsJSON = JSON.stringify({
      mail: { read: false, write: false, delete: false, send: false },
      drive: { read: false, write: true, delete: false }, // muted by Admin ceiling (drive.write=false)
      notes: { read: true, write: false, delete: false },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: false, write: false, delete: false },
      tasks: { read: false, write: false, delete: false },
    }),
  }: {
    userID: string;
    workspaceID: string;
    origin: string;
    connectionID?: string;
    familyID?: string;
    displayName?: string;
    permissionsJSON?: string;
  },
) {
  const now = new Date();
  const nowISO = now.toISOString();
  const idleExp = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const maxExp = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();

  const db = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    db.prepare(
      `INSERT OR REPLACE INTO oauth_clients (
         id, redirect_uri, loopback, redirect_uris_json, purpose,
         registration_type, client_name, client_uri, logo_uri, metadata_origin,
         grant_types_json, created_at, approved_at
       ) VALUES (?, ?, 0, ?, 'mcp', 'cimd', 'Claude', 'https://claude.ai', '', 'claude.ai',
                 '["authorization_code","refresh_token"]', ?, ?)`,
    ).run(
      'https://claude.ai/oauth/client.json',
      'https://claude.ai/api/mcp/auth_callback',
      '["https://claude.ai/api/mcp/auth_callback"]',
      nowISO,
      nowISO,
    );

    db.prepare(
      `INSERT INTO oauth_families (
         id, client_id, user_id, session_id, purpose, resource, idle_expires_at, absolute_expires_at
       ) VALUES (?, ?, ?, NULL, 'mcp', ?, ?, ?)`,
    ).run(
      familyID,
      'https://claude.ai/oauth/client.json',
      userID,
      `${origin.replace(/\/+$/, '')}/mcp`,
      idleExp,
      maxExp,
    );

    db.prepare(
      `INSERT INTO mcp_connections (
         id, user_id, workspace_id, oauth_family_id, client_id, display_name,
         redirect_uri, permissions_json, allowed_identity_ids_json,
         created_at, updated_at, last_used_at, max_expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
    ).run(
      connectionID,
      userID,
      workspaceID,
      familyID,
      'https://claude.ai/oauth/client.json',
      displayName,
      'https://claude.ai/api/mcp/auth_callback',
      permissionsJSON,
      nowISO,
      nowISO,
      nowISO,
      maxExp,
    );
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

test.describe('User Settings -> Connected apps AI assistants (MCP)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('hides MCP while Instance MCP is off, gates User opt-in with Step-up, auto-expands quick setup, and creates a Step-up copy-once access token', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await post(context, origin, '/auth/setup', admin);
    const meRes = await context.request.get(`${origin}/api/v1/me`);
    expect(meRes.ok()).toBe(true);
    const me = (await meRes.json()) as { id: string; workspace_id: string };

    // 1. Section 1 (AI assistants (MCP)) stays completely hidden while Instance MCP is off.
    await page.goto('/settings/connected-apps');
    await expect(page.getByRole('region', { name: 'App passwords' })).toBeVisible();
    await expect(page.getByTestId('user-mcp-settings')).toHaveCount(0);

    // 2. Turn Instance MCP on with a ceiling and seed Sending Identities, then reload.
    await enableInstanceMCPWithCeiling(context, origin);
    seedMailSendingIdentities(dataDir, me.workspace_id);
    await page.reload();

    const mcpSection = page.getByTestId('user-mcp-settings');
    await expect(mcpSection).toBeVisible();
    await expect(mcpSection.getByRole('heading', { name: 'AI assistants (MCP)' })).toBeVisible();

    // Section 1 renders above App passwords.
    const orderOk = await page.evaluate(() => {
      const mcp = document.querySelector('[data-testid="user-mcp-settings"]');
      const appPw = document.querySelector('[data-testid="app-password-settings"]');
      return Boolean(mcp && appPw && (mcp.compareDocumentPosition(appPw) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
    expect(orderOk).toBe(true);

    // 3. Workspace MCP toggle starts off and requires Step-up Re-authentication on enable.
    const workspaceSwitch = mcpSection.getByRole('switch', { name: 'Let AI assistants connect to my Workspace' });
    await expect(workspaceSwitch).not.toBeChecked();
    expireStepUp(dataDir);
    await workspaceSwitch.click();

    const stepUpDialog = page.getByTestId('step-up-dialog');
    await expect(stepUpDialog).toBeVisible();
    await stepUpDialog.getByLabel('Current password').fill(admin.password);
    await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(stepUpDialog).toHaveCount(0);
    await expect(workspaceSwitch).toBeChecked();

    // 4. With 0 credentials, quick setup is auto-expanded with copyable /mcp URL and all 8 client tabs.
    const quickSetup = mcpSection.getByTestId('mcp-quick-setup');
    await expect(quickSetup).toHaveAttribute('open', '');
    await expect(quickSetup.getByTestId('mcp-endpoint-url')).toContainText('/mcp');
    const claudeAITab = quickSetup.getByTestId('mcp-setup-tab-claude-ai');
    await expect(claudeAITab).toHaveAttribute('aria-selected', 'true');
    await claudeAITab.focus();
    await page.keyboard.press('ArrowRight');
    const claudeCodeTab = quickSetup.getByTestId('mcp-setup-tab-claude-code');
    await expect(claudeCodeTab).toHaveAttribute('aria-selected', 'true');
    await expect(quickSetup.getByTestId('mcp-snippet-code-claude-code')).toContainText('claude mcp add');

    await quickSetup.getByTestId('mcp-setup-tab-hermes').click();
    await expect(quickSetup.getByTestId('mcp-snippet-code-hermes')).toContainText('mcp_servers:');
    await quickSetup.getByTestId('mcp-setup-tab-openclaw').click();
    await expect(quickSetup.getByTestId('mcp-snippet-code-openclaw')).toContainText('streamable-http');
    await quickSetup.getByTestId('mcp-setup-tab-pi').click();
    await expect(quickSetup.getByTestId('mcp-snippet-code-pi')).toContainText('"mcpServers"');

    // 5. Create access token: native <dialog> closes BEFORE Step-up Prompt, then shows copy-once op_mcp_... secret.
    const createButton = mcpSection.getByTestId('mcp-create-token-btn');
    await createButton.click();
    const createDialog = page.getByTestId('mcp-create-token-dialog');
    await expect(createDialog).toBeVisible();
    await expect(createDialog.getByLabel('Expiration')).toHaveValue('90d');
    await expect(createDialog.getByTestId('mcp-cell-notes-read')).not.toBeChecked();
    await expect(createDialog.getByTestId('mcp-sending-identity-selector')).toHaveCount(0);

    await createDialog.getByLabel('Token name').fill('Hermes Mac Mini');
    await createDialog.getByTestId('mcp-allow-readonly').click();
    await expect(createDialog.getByTestId('mcp-cell-mail-read')).toBeChecked();
    await expect(createDialog.getByTestId('mcp-cell-notes-write')).not.toBeChecked();

    // Checking Email: Send reveals Sending Identity selector + Outbox reminder + Mail: Read mutation caution.
    await createDialog.getByTestId('mcp-cell-mail-send').check();
    await expect(createDialog.getByTestId('mcp-mail-mutation-warning')).toBeVisible();
    await expect(createDialog.getByTestId('mcp-sending-identity-selector')).toBeVisible();
    await expect(createDialog.getByTestId('mcp-outbox-reminder')).toContainText('Mail Outbox');

    await createDialog.getByTestId('mcp-identities-selected').check();
    await createDialog.getByTestId('mcp-identity-sid_01942228-0000-7000-8000-000000000002').check();

    expireStepUp(dataDir);
    await createDialog.getByRole('button', { name: 'Create token' }).click();
    // Native <dialog> closes before StepUpPrompt so StepUpPrompt is interactive and not inert.
    await expect(createDialog).toHaveCount(0);
    await expect(stepUpDialog).toBeVisible();
    await stepUpDialog.getByLabel('Current password').fill(admin.password);
    await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
    await expect(stepUpDialog).toHaveCount(0);

    const createdDialog = page.getByTestId('mcp-token-created-dialog');
    await expect(createdDialog).toBeVisible();
    const secretField = createdDialog.getByRole('textbox', { name: 'New MCP Access Token' });
    await expect(secretField).toHaveValue(/^op_mcp_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/);
    await createdDialog.getByTestId('mcp-token-created-done').click();
    await expect(createdDialog).toHaveCount(0);

    // Quick setup collapses into <details> once >=1 credential exists, and token persists across reload without secret.
    await expect(quickSetup).not.toHaveAttribute('open', '');
    const tokenRow = mcpSection.getByTestId('mcp-credential-row').filter({ hasText: 'Hermes Mac Mini' });
    await expect(tokenRow).toBeVisible();
    await expect(tokenRow).toContainText('Access token');
    await expect(tokenRow).toContainText('Email: Read/Send');
    await expect(tokenRow).toContainText('From: alerts@example.test');
    await expect(tokenRow).toContainText('Expires');
    await expect(tokenRow).toContainText('Never used');

    await page.reload();
    await expect(mcpSection.getByTestId('mcp-credential-row').filter({ hasText: 'Hermes Mac Mini' })).toBeVisible();
    await expect(page.getByText(/shown only once/)).toHaveCount(0);

    // Phone viewport (390px) keeps zero horizontal page overflow with quick setup expanded.
    await page.setViewportSize({ width: 390, height: 844 });
    await mcpSection.getByTestId('mcp-quick-setup').locator('summary').click();
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(390);

    const unexpectedConsoleErrors = consoleErrors.filter(
      (msg) => !msg.includes('the server responded with a status of 403'),
    );
    expect(unexpectedConsoleErrors, 'No unexpected console errors during User MCP opt-in/token flow').toEqual([]);
    expect(pageErrors, 'No uncaught page errors during User MCP opt-in/token flow').toEqual([]);
  });

  test('manages unified OAuth + token rows, live Edit permissions with Admin muting, Rename, Revoke, and Workspace disable confirmation', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await post(context, origin, '/auth/setup', admin);
    const meRes = await context.request.get(`${origin}/api/v1/me`);
    expect(meRes.ok()).toBe(true);
    const me = (await meRes.json()) as { id: string; workspace_id: string };

    await enableInstanceMCPWithCeiling(context, origin);
    const enableRes = await context.request.patch(`${origin}/api/v1/me/mcp`, {
      headers: { Origin: origin },
      data: { enabled: true },
    });
    expect(enableRes.ok()).toBe(true);

    const createTokRes = await context.request.post(`${origin}/api/v1/me/mcp/tokens`, {
      headers: { Origin: origin },
      data: { label: 'OpenClaw Worker', expiry: 'none' },
    });
    expect(createTokRes.status()).toBe(201);

    seedOAuthMCPConnection(dataDir, { userID: me.id, workspaceID: me.workspace_id, origin });

    await page.goto('/settings/connected-apps');
    const mcpSection = page.getByTestId('user-mcp-settings');
    await expect(mcpSection.getByTestId('mcp-credential-row')).toHaveCount(2);
    await expect(mcpSection.getByTestId('mcp-quick-setup')).not.toHaveAttribute('open', '');

    // 1. OAuth connection row displays OAuth badge, redirect host, verified domain, amber muted indicator, and Reconnect by.
    const oauthRow = mcpSection.getByTestId('mcp-credential-row').filter({ hasText: 'Claude' });
    await expect(oauthRow).toContainText('OAuth');
    await expect(oauthRow.getByTestId('mcp-credential-origin')).toContainText('Redirect: claude.ai');
    await expect(oauthRow.getByTestId('mcp-credential-origin')).toContainText('Verified domain: claude.ai');
    await expect(oauthRow.getByTestId('mcp-muted-indicator')).toContainText('Some permissions disabled by Admin');
    await expect(oauthRow).toContainText('Notes: Read');
    await expect(oauthRow).toContainText('Reconnect by');

    // 2. Rename OAuth connection and verify original verified domain/name remains visible and focus returns cleanly.
    const renameButton = oauthRow.getByTestId('mcp-rename-credential');
    await renameButton.click();
    const renameDialog = page.getByTestId('mcp-rename-dialog');
    await expect(renameDialog).toBeVisible();
    await renameDialog.getByLabel('Name', { exact: true }).fill('Work Claude');
    await renameDialog.getByRole('button', { name: 'Save' }).click();
    await expect(renameDialog).toHaveCount(0);

    const renamedOAuthRow = mcpSection.getByTestId('mcp-credential-row').filter({ hasText: 'Work Claude' });
    await expect(renamedOAuthRow).toBeVisible();
    await expect(renamedOAuthRow.getByTestId('mcp-credential-origin')).toContainText(
      'Redirect: claude.ai · Originally Claude (claude.ai)',
    );

    // 3. Edit permissions: Disabled by Admin cell stays muted while Notes: Write updates live; Cancel restores focus.
    const editButton = renamedOAuthRow.getByTestId('mcp-edit-permissions');
    await editButton.click();
    const editDialog = page.getByTestId('mcp-edit-permissions-dialog');
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByTestId('mcp-cell-drive-write')).toBeDisabled();
    await expect(editDialog.getByTestId('mcp-cell-drive-write')).toBeChecked();
    await expect(editDialog.getByTestId('mcp-muted-summary')).toBeVisible();

    await editDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(editDialog).toHaveCount(0);
    await expect(editButton).toBeFocused();

    await editButton.click();
    await expect(editDialog).toBeVisible();
    await editDialog.getByTestId('mcp-cell-notes-write').check();
    await editDialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(editDialog).toHaveCount(0);
    await expect(renamedOAuthRow).toContainText('Notes: Read/Write');
    await expect(renamedOAuthRow.getByTestId('mcp-muted-indicator')).toBeVisible();
    const updatedNote = mcpSection.getByTestId('mcp-permissions-updated-note');
    await expect(updatedNote).toBeVisible();
    await expect(updatedNote).toContainText('Reconnect your assistant, or start a new chat, to see newly allowed tools.');
    await updatedNote.getByTestId('mcp-permissions-updated-dismiss').click();
    await expect(updatedNote).toHaveCount(0);

    // 4. Revoke the MCP Access Token via confirmation dialog.
    const tokenRow = mcpSection.getByTestId('mcp-credential-row').filter({ hasText: 'OpenClaw Worker' });
    await expect(tokenRow).toContainText('No expiration');
    await tokenRow.getByTestId('mcp-revoke-credential').click();
    const revokeDialog = page.getByTestId('mcp-revoke-dialog');
    await expect(revokeDialog).toBeVisible();
    await expect(revokeDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await revokeDialog.getByTestId('mcp-revoke-confirm').click();
    await expect(revokeDialog).toHaveCount(0);
    await expect(mcpSection.getByTestId('mcp-credential-row')).toHaveCount(1);

    // 5. Disable Workspace MCP: native <dialog> shows active counts + restores-nothing warning and revokes everything.
    const workspaceSwitch = mcpSection.getByRole('switch', { name: 'Let AI assistants connect to my Workspace' });
    await workspaceSwitch.click();
    const disableDialog = page.getByTestId('user-mcp-disable-dialog');
    await expect(disableDialog).toBeVisible();
    await expect(disableDialog.getByTestId('user-mcp-disable-counts')).toContainText('Active MCP Connections: 1');
    await expect(disableDialog.getByTestId('user-mcp-disable-counts')).toContainText('Active MCP Access Tokens: 0');
    await expect(disableDialog).toContainText('Turning MCP back on restores nothing');
    await expect(disableDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

    await disableDialog.getByTestId('user-mcp-disable-confirm').click();
    await expect(disableDialog).toHaveCount(0);
    await expect(workspaceSwitch).not.toBeChecked();
    await expect(mcpSection.getByTestId('user-mcp-enabled-body')).toHaveCount(0);

    const afterDisable = await fetchUserMCP(context, origin);
    expect(afterDisable.enabled).toBe(false);
    expect(afterDisable.active_connections).toBe(0);
    expect(afterDisable.active_access_tokens).toBe(0);

    expect(consoleErrors, 'No console errors during User MCP credential management').toEqual([]);
    expect(pageErrors, 'No uncaught page errors during User MCP credential management').toEqual([]);
  });

  test('Change password hides MCP checkbox while User MCP is off, preserves connections when unchecked, and revokes OAuth connections when checked', async ({
    page,
    context,
    origin,
    dataDir,
  }) => {
    const { consoleErrors, pageErrors } = trackPageErrors(page);
    await post(context, origin, '/auth/setup', admin);
    const meRes = await context.request.get(`${origin}/api/v1/me`);
    expect(meRes.ok()).toBe(true);
    const me = (await meRes.json()) as { id: string; workspace_id: string };

    // Instance MCP on, but User MCP still off and 0 connections -> checkbox stays hidden.
    await enableInstanceMCPWithCeiling(context, origin);
    await page.goto('/settings/security');
    await page.getByRole('button', { name: 'Change password' }).click();
    const dialog = page.getByRole('dialog', { name: 'Change password' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Also revoke MCP connections' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);

    // Enable User MCP, create 1 token, and seed 1 OAuth connection.
    const enableUserRes = await context.request.patch(`${origin}/api/v1/me/mcp`, {
      headers: { Origin: origin },
      data: { enabled: true },
    });
    expect(enableUserRes.ok()).toBe(true);

    const tokenRes = await context.request.post(`${origin}/api/v1/me/mcp/tokens`, {
      headers: { Origin: origin },
      data: { label: 'Surviving Headless Token', expiry: '90d' },
    });
    expect(tokenRes.status()).toBe(201);

    seedOAuthMCPConnection(dataDir, { userID: me.id, workspaceID: me.workspace_id, origin });

    await page.reload();

    // 1. Default unchecked: changing password preserves OAuth MCP Connection and Access Token.
    await page.getByRole('button', { name: 'Change password' }).click();
    const revokeMCPCheckbox = dialog.getByRole('checkbox', { name: 'Also revoke MCP connections' });
    await expect(revokeMCPCheckbox).toBeVisible();
    await expect(revokeMCPCheckbox).not.toBeChecked();

    const newPass1 = 'outpost smoke mcp password 1';
    await dialog.getByLabel('Current password').fill(admin.password);
    await dialog.getByLabel('New password').fill(newPass1);
    await dialog.getByRole('button', { name: 'Change password' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'Password changed' })).toBeVisible();

    const afterUnchecked = await fetchUserMCP(context, origin);
    expect(afterUnchecked.active_connections).toBe(1);
    expect(afterUnchecked.active_access_tokens).toBe(1);

    // 2. Checked: changing password revokes OAuth MCP Connections while keeping MCP Access Tokens.
    await page.getByRole('button', { name: 'Change password' }).click();
    await expect(dialog).toBeVisible();
    await expect(revokeMCPCheckbox).not.toBeChecked();
    await revokeMCPCheckbox.check();

    const newPass2 = 'outpost smoke mcp password 2';
    await dialog.getByLabel('Current password').fill(newPass1);
    await dialog.getByLabel('New password').fill(newPass2);
    await dialog.getByRole('button', { name: 'Change password' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'MCP connections are revoked' })).toBeVisible();

    const afterChecked = await fetchUserMCP(context, origin);
    expect(afterChecked.active_connections).toBe(0);
    expect(afterChecked.active_access_tokens).toBe(1);

    expect(consoleErrors, 'No console errors during Change Password MCP revocation test').toEqual([]);
    expect(pageErrors, 'No uncaught page errors during Change Password MCP revocation test').toEqual([]);
  });
});
