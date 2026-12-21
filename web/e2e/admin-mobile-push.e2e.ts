import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserContext } from '@playwright/test';
import { admin, expect, expireStepUp, post, test } from './instance';

test.use({ preSeedAdmin: true, pushRelayEnabled: true });

/**
 * Triggers the real `maintenance.mobile_push_heartbeat` periodic job
 * immediately by updating its queued `jobs` row (`status`, `attempts`,
 * `cleared_at`, `last_error`) to `failed` and invoking the real Admin retry
 * endpoint (which wakes `PoolMaintenance` with zero sleep).
 */
async function triggerMobilePushHeartbeat(
  context: BrowserContext,
  origin: string,
  dataDir: string,
): Promise<void> {
  let jobID = '';
  await expect.poll(() => {
    const db = new DatabaseSync(join(dataDir, 'outpost.db'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const row = db
        .prepare(
          `SELECT id FROM jobs WHERE kind = 'maintenance.mobile_push_heartbeat' AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      if (!row?.id) return '';
      db.prepare(
        `UPDATE jobs SET status = 'failed', attempts = 0, cleared_at = NULL, last_error = 'e2e heartbeat trigger' WHERE id = ?`,
      ).run(row.id);
      jobID = row.id;
      return row.id;
    } finally {
      db.close();
    }
  }).not.toBe('');

  const retryRes = await context.request.post(`${origin}/api/v1/admin/jobs/${jobID}/retry`, {
    headers: { Origin: origin },
  });
  expect(retryRes.ok(), `retry heartbeat job failed: ${retryRes.status()}`).toBe(true);

  await expect.poll(() => {
    const db = new DatabaseSync(join(dataDir, 'outpost.db'), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const row = db
        .prepare(`SELECT status FROM jobs WHERE id = ?`)
        .get(jobID) as { status: string } | undefined;
      return row?.status ?? '';
    } finally {
      db.close();
    }
  }).toBe('succeeded');
}

async function readMobilePushFeature(context: BrowserContext, origin: string): Promise<boolean> {
  const res = await context.request.get(`${origin}/api/v1/me/capabilities`);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { features: { mobile_push: boolean } };
  return body.features.mobile_push;
}

async function readGeneralSetting(context: BrowserContext, origin: string, key: string): Promise<unknown> {
  const res = await context.request.get(`${origin}/api/v1/admin/settings`);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { settings?: { key: string; value: unknown }[] };
  return body.settings?.find((s) => s.key === key)?.value;
}

test('enrolls with a real loopback Push Relay behind Step-up Re-auth, toggles mobile push, and disables it via Disable optional external calls', async ({
  page,
  context,
  origin,
  dataDir,
  pushRelay,
}) => {
  await post(context, origin, '/auth/setup', admin);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/general');

  const section = page.getByTestId('admin-mobile-push-section');
  await expect(section).toBeVisible();
  await expect(section).toHaveAttribute('data-status', 'disabled');
  await expect(section.getByTestId('mobile-push-status-badge')).toHaveText('Disabled');
  await expect(section.getByTestId('mobile-push-prototype-preview')).toHaveCount(0);

  // Pre-filled optional contact email defaults to the admin's email and can be customized.
  const emailInput = section.getByTestId('mobile-push-contact-email-input');
  await expect(emailInput).toHaveValue(admin.email);
  await emailInput.fill('ops@example.test');
  await expect(section.getByTestId('mobile-push-privacy-notice')).toContainText('Opaque Instance ID');

  // Expire step-up so one-click enrollment prompts for Step-up Re-authentication.
  expireStepUp(dataDir);
  await section.getByTestId('mobile-push-enable-button').click();

  const stepUpDialog = page.getByTestId('step-up-dialog');
  await expect(stepUpDialog).toBeVisible();
  await stepUpDialog.getByLabel('Current password').fill(admin.password);
  await stepUpDialog.getByRole('button', { name: 'Verify and continue' }).click();
  await expect(stepUpDialog).toHaveCount(0);

  await expect(section).toHaveAttribute('data-status', 'enabled');
  await expect(section.getByTestId('mobile-push-status-badge')).toHaveText('Enabled');
  await expect(section.getByTestId('mobile-push-contact-summary-row')).toContainText('ops@example.test');
  await expect(section.getByTestId('mobile-push-enable-button')).toHaveCount(0);

  const mobileSwitch = section.getByTestId('mobile-push-switch');
  await expect(mobileSwitch).toBeChecked();
  expect(await readMobilePushFeature(context, origin)).toBe(true);

  const relayInstances = await pushRelay!.listInstances();
  expect(relayInstances).toHaveLength(1);
  expect(relayInstances[0]!.has_contact_email).toBe(true);
  expect(relayInstances[0]!.revoked).toBe(false);

  // Toggle mobile push off and back on via PATCH /api/v1/admin/settings (mobile_push_enabled).
  await mobileSwitch.click();
  await expect(mobileSwitch).not.toBeChecked();
  await expect(section).toHaveAttribute('data-status', 'disabled');
  expect(await readMobilePushFeature(context, origin)).toBe(false);

  await mobileSwitch.click();
  await expect(mobileSwitch).toBeChecked();
  await expect(section).toHaveAttribute('data-status', 'enabled');
  expect(await readMobilePushFeature(context, origin)).toBe(true);

  // One-click "Disable optional external calls" mentions mobile push and disables all four atomically.
  const privacy = page.getByTestId('admin-general-privacy');
  await expect(privacy.getByTestId('disable-optional-external-calls-row')).toContainText('mobile push');
  const disableBtn = privacy.getByTestId('disable-optional-external-calls-button');
  await expect(disableBtn).toBeEnabled();
  await disableBtn.click();

  await expect(section).toHaveAttribute('data-status', 'disabled');
  await expect(mobileSwitch).not.toBeChecked();
  await expect(disableBtn).toBeDisabled();
  expect(await readMobilePushFeature(context, origin)).toBe(false);
  expect(await readGeneralSetting(context, origin, 'mobile_push.enabled')).toBe(false);
  expect(await readGeneralSetting(context, origin, 'web_push.enabled')).toBe(false);
  expect(await readGeneralSetting(context, origin, 'mail.dkim_dns_verification')).toBe(false);
  expect(await readGeneralSetting(context, origin, 'external_lookups.enabled')).toBe(false);
});

test('surfaces plain-text relay operator notices (dismissible by revision) and non-dismissible revocation live in Admin General and Admin Bell across Surface styles and Phone look', async ({
  page,
  context,
  origin,
  dataDir,
  pushRelay,
}) => {
  await post(context, origin, '/auth/setup', admin);
  const enrollRes = await context.request.post(`${origin}/api/v1/admin/mobile-push/enroll`, {
    headers: { Origin: origin },
    data: { contact_email: '' },
  });
  expect(enrollRes.ok()).toBe(true);
  const enrolled = (await enrollRes.json()) as { relay_instance_id: string };
  expect(enrolled.relay_instance_id).toBeTruthy();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/admin/general');

  const section = page.getByTestId('admin-mobile-push-section');
  await expect(section).toHaveAttribute('data-status', 'enabled');

  // 1. Publish a relay operator notice containing HTML/script markup and run a real heartbeat.
  const noticeV1 = 'Planned window <img src=x onerror=alert(1)> Sunday 03:00 UTC.';
  await pushRelay!.publishNotice('notice-maint', noticeV1);
  await triggerMobilePushHeartbeat(context, origin, dataDir);

  // Admin General updates live via Admin SSE (no reload) and renders strictly escaped plain text.
  const noticeBanner = section.getByTestId('mobile-push-operator-notice');
  await expect(noticeBanner).toBeVisible();
  await expect(noticeBanner).toContainText(noticeV1);
  await expect(noticeBanner.locator('img')).toHaveCount(0);

  // Admin Notification Bell surfaces the operator notice with escaped plain text and allows dismissal.
  const bell = page.getByTestId('notification-bell');
  await expect(bell).toHaveAttribute('data-count', '1');
  await bell.click();
  const popover = page.getByTestId('notifications-popover');
  const bellNotice = popover.getByTestId('notification-admin-mobile-push-notice-notice-maint');
  await expect(bellNotice).toBeVisible();
  await expect(bellNotice).toContainText(noticeV1);
  await expect(bellNotice.locator('img')).toHaveCount(0);

  await bellNotice.getByRole('button', { name: 'Dismiss Push Relay notice' }).click();
  await expect(bellNotice).toHaveCount(0);
  await expect(bell).toHaveAttribute('data-count', '0');
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);

  // 2. Republish the same notice ID with updated text -> revision changes -> Bell resurfaces it live.
  const noticeV2 = 'Updated maintenance window Sunday 04:00 UTC.';
  await pushRelay!.publishNotice('notice-maint', noticeV2);
  await triggerMobilePushHeartbeat(context, origin, dataDir);

  await expect(noticeBanner).toContainText(noticeV2);
  await expect(bell).toHaveAttribute('data-count', '1');

  // 3. Revoke the Instance on the real loopback Push Relay and run a heartbeat.
  await pushRelay!.revokeInstance(enrolled.relay_instance_id);
  await triggerMobilePushHeartbeat(context, origin, dataDir);

  // Admin General flips live to Revoked and removes interactive controls.
  await expect(section).toHaveAttribute('data-status', 'revoked');
  await expect(section.getByTestId('mobile-push-status-badge')).toHaveText('Revoked');
  const revokedBanner = section.getByTestId('mobile-push-revoked-banner');
  await expect(revokedBanner).toBeVisible();
  await expect(revokedBanner).toContainText('Mobile push access was revoked by the Push Relay');
  await expect(revokedBanner).not.toContainText('Reason: instance has been revoked');
  await expect(section.getByTestId('mobile-push-switch')).toHaveCount(0);
  await expect(section.getByTestId('mobile-push-enable-button')).toHaveCount(0);

  // Admin Notification Bell surfaces non-dismissible revocation alert (error tone).
  await expect(bell).toHaveAttribute('data-count', '2');
  await expect(page.getByTestId('notification-bell-indicator')).toHaveAttribute('data-tone', 'error');
  await bell.click();
  const revokedItem = popover.getByTestId('notification-admin-mobile-push-revoked');
  await expect(revokedItem).toBeVisible();
  await expect(revokedItem).toContainText('Delivery retries are halted.');
  await expect(revokedItem.getByRole('button')).toHaveCount(0);

  // "Dismiss all" clears the dismissible operator notice while leaving revocation active.
  await popover.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(popover.getByTestId('notification-admin-mobile-push-notice-notice-maint')).toHaveCount(0);
  await expect(revokedItem).toBeVisible();
  await expect(bell).toHaveAttribute('data-count', '1');

  // Server enforces non-dismissible rule for admin:mobile-push-revoked directly too.
  const rejectDismiss = await context.request.put(`${origin}/api/v1/me/notifications/dismissals`, {
    headers: { Origin: origin },
    data: { items: [{ item_id: 'admin:mobile-push-revoked', revision: 'revoked' }] },
  });
  expect(rejectDismiss.status()).toBe(422);

  // Verify the section and open Bell popover render distinctly across all 3 Surface styles (light/dark) with zero overflow.
  const surfaceStyles: Record<'inset' | 'hybrid' | 'flat', { bannerRadius: number; privacyBg: string }> = {
    inset: { bannerRadius: 0, privacyBg: '' },
    hybrid: { bannerRadius: 0, privacyBg: '' },
    flat: { bannerRadius: 0, privacyBg: '' },
  };
  for (const surface of ['inset', 'hybrid', 'flat'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(([s, m]) => {
        document.documentElement.dataset.surface = s;
        document.documentElement.dataset.mode = m;
      }, [surface, mode] as const);
      await expect(section).toBeVisible();
      await expect(revokedBanner).toBeVisible();
      await expect(popover).toBeVisible();
      const metrics = await page.evaluate(() => {
        const banner = document.querySelector('[data-testid="mobile-push-revoked-banner"]');
        const privacy = document.querySelector('[data-testid="mobile-push-privacy-notice"]');
        return {
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          bannerRadius: banner ? Number.parseFloat(getComputedStyle(banner).borderTopLeftRadius) : 0,
          privacyBg: privacy ? getComputedStyle(privacy).backgroundColor : '',
        };
      });
      expect(metrics.overflow, `desktop ${surface}/${mode} overflow`).toBeLessThanOrEqual(1);
      if (mode === 'light') {
        surfaceStyles[surface] = { bannerRadius: metrics.bannerRadius, privacyBg: metrics.privacyBg };
      }
    }
  }
  expect(surfaceStyles.flat.bannerRadius).toBeLessThan(surfaceStyles.inset.bannerRadius);
  expect(surfaceStyles.hybrid.privacyBg).not.toBe(surfaceStyles.inset.privacyBg);
  await page.evaluate(() => { delete document.documentElement.dataset.mode; });
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);

  // Clicking the Bell item from another route navigates directly to /admin/general#mobile-push.
  await page.goto('/drive');
  await expect(bell).toHaveAttribute('data-count', '1');
  await bell.click();
  await page.getByTestId('notification-admin-mobile-push-revoked').getByRole('link').click();
  await expect(page).toHaveURL(`${origin}/admin/general#mobile-push`);
  await expect(section).toBeVisible();

  // Single Phone look (<768px): data-surface="phone", zero horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'phone');
  await expect(section).toBeVisible();
  await expect(revokedBanner).toBeVisible();
  const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(phoneOverflow, 'phone overflow').toBeLessThanOrEqual(1);
});

test.describe('Config-managed mobile push lock', () => {
  test.use({
    preSeedAdmin: true,
    pushRelayEnabled: true,
    extraEnv: {
      OUTPOST_MOBILE_PUSH_ENABLED: 'true',
      OUTPOST_MOBILE_PUSH_CONTACT_EMAIL: 'cfg@example.test',
    },
  });

  test('auto-enrolls from config, renders Managed by config read-only state, and locks Disable optional external calls', async ({
    page,
    context,
    origin,
    pushRelay,
  }) => {
    await post(context, origin, '/auth/setup', admin);

    // Wait for config-managed startup enrollment job to enroll against the loopback relay.
    await expect.poll(async () => (await pushRelay!.listInstances()).length).toBe(1);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/admin/general');

    const section = page.getByTestId('admin-mobile-push-section');
    await expect(section).toHaveAttribute('data-status', 'managed_by_config');
    await expect(section.getByTestId('mobile-push-status-badge')).toHaveText('Managed by config');
    await expect(section.getByTestId('mobile-push-contact-summary-row')).toContainText('cfg@example.test');
    await expect(section.getByTestId('mobile-push-switch')).toHaveCount(0);
    await expect(section.getByTestId('mobile-push-enable-button')).toHaveCount(0);

    const privacy = page.getByTestId('admin-general-privacy');
    await expect(privacy.getByTestId('disable-optional-external-calls-row')).toContainText(
      'Locked on by server config: Mobile push notifications.',
    );
    await expect(privacy.getByTestId('disable-optional-external-calls-button')).toBeDisabled();
  });
});
