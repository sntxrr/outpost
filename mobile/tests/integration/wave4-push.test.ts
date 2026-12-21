import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { requireData, type OutpostApiClient } from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import {
  connectFakeMailAccount,
  startTestOutpostServer,
  startTestPushRelayServer,
  waitForMailOutboxTerminal,
  type FakePushRecordedRequest,
  type TestOutpostServer,
  type TestPushRelayServer,
} from './harness';

const MOBILE_APP_ID = 'com.tumbleweedlabs.outpost.dev';
const MOBILE_OAUTH_CLIENT_ID = 'outpost-mobile';
const MOBILE_OAUTH_REDIRECT_URI = `${MOBILE_APP_ID}:/oauth/callback`;
const MOBILE_OAUTH_SCOPE = 'workspace:read workspace:write offline_access';

const POLL_INTERVAL_MS = 25;

const PUSH_REF_PATTERN = /^prf_[A-Za-z0-9_-]{24,43}$/;
const COLLAPSE_ID_PATTERN = /^op_[A-Za-z0-9_-]{24}$/;
const LEGACY_ID_PATTERN = /\b(?:msg|mfu|evt|tsk)_[0-9a-f-]{16,}\b/i;

const SECRET_MARKERS = [
  'Dr. Secret Sender',
  'secret-sender@example.test',
  'SECRET-MAIL-SUBJECT-W4',
  'SECRET-MAIL-BODY-W4',
  'SECRET-FOLLOWUP-SUBJECT-W4',
  'SECRET-FOLLOWUP-BODY-W4',
  'SECRET-CALENDAR-EVENT-W4',
  'SECRET-CALENDAR-DESC-W4',
  'SECRET-TASK-TITLE-W4',
  'SECRET-TASK-NOTES-W4',
] as const;

interface PkceMobileSession {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly familyId: string;
  readonly apiClient: OutpostApiClient;
}

interface Es256DeviceKeypair {
  readonly publicKeySpkiB64Url: string;
  readonly privateKey: KeyObject;
}

interface ApnsNotifyBody {
  readonly aps?: {
    readonly alert?: {
      readonly title?: string;
      readonly body?: string;
    };
    readonly 'mutable-content'?: number;
    readonly 'content-available'?: number;
    readonly sound?: string;
    readonly badge?: number;
  };
  readonly op?: string;
  readonly event_type?: string;
  readonly reference?: string;
  readonly collapse_id?: string;
  readonly challenge_nonce?: string;
  readonly instance_id_hash?: string;
}

interface FcmMessageBody {
  readonly message?: {
    readonly token?: string;
    readonly notification?: unknown;
    readonly data?: Readonly<Record<string, string>>;
    readonly android?: {
      readonly priority?: string;
      readonly restricted_package_name?: string;
      readonly collapse_key?: string;
      readonly ttl?: string;
    };
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function formatDbTimestamp(date: Date): string {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  return iso.replace(/(\.\d{3})Z$/, '$1000Z');
}

function formatIcalUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

function formatUtcDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function formatUtcTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function generateEs256DeviceKeypair(): Es256DeviceKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return {
    publicKeySpkiB64Url: spkiDer.toString('base64url'),
    privateKey,
  };
}

function signEs256Register(
  privateKey: KeyObject,
  platform: 'ios' | 'android',
  deviceToken: string,
  appId: string,
  keyCounter: number,
): string {
  const payload = Buffer.from(
    `outpost-push-register-v1\n${platform}\n${sha256Hex(deviceToken)}\n${appId}\n${keyCounter}`,
    'utf8',
  );
  return sign('sha256', payload, { key: privateKey, dsaEncoding: 'der' }).toString('base64url');
}

function signEs256Challenge(
  privateKey: KeyObject,
  challengeNonce: string,
  deviceToken: string,
  instanceIdHash: string,
): string {
  const payload = Buffer.from(
    `outpost-push-challenge-v1\n${challengeNonce}\n${sha256Hex(deviceToken)}\n${instanceIdHash}`,
    'utf8',
  );
  return sign('sha256', payload, { key: privateKey, dsaEncoding: 'der' }).toString('base64url');
}

async function assertStatus(
  res: Response,
  expectedStatus: number,
  label: string,
): Promise<void> {
  if (res.status !== expectedStatus) {
    const body = await res.text().catch(() => '');
    assert.fail(`${label} failed: expected ${expectedStatus}, got ${res.status}: ${body}`);
  }
}

function extractSessionCookie(response: Response): string {
  const cookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const raw of cookies) {
    const match = /^((?:__Host-)?outpost_session=[^;]+)/.exec(raw);
    if (match?.[1]) {
      return match[1];
    }
  }
  throw new Error('Expected outpost session cookie in Set-Cookie header, got none');
}

/**
 * Polls an observable condition until it returns a non-null/non-undefined value,
 * bounded strictly by `signal` (`t.signal` from `node:test`) rather than a
 * fixed wall-clock deadline.
 */
async function pollUntil<T>(
  description: string,
  check: () => Promise<T | null | undefined>,
  options: {
    readonly signal?: AbortSignal;
    readonly diagnostics?: () => string;
  } = {},
): Promise<T> {
  const signal = options.signal;

  let lastError: unknown = null;
  for (;;) {
    try {
      const value = await check();
      if (value !== null && value !== undefined) {
        return value;
      }
      lastError = null;
    } catch (error) {
      lastError = error;
    }

    if (signal?.aborted) {
      const errDetail = lastError
        ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
        : '';
      const diag = options.diagnostics ? `\n${options.diagnostics()}` : '';
      throw new Error(`Aborted while waiting for ${description}${errDetail}${diag}`);
    }

    try {
      await delay(POLL_INTERVAL_MS, undefined, { signal });
    } catch {
      // Loop header reports abort cleanly on next iteration.
    }
  }
}

function expireAdminStepUp(dataDir: string): void {
  const db = new DatabaseSync(path.join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const expiredAt = formatDbTimestamp(new Date(Date.now() - 20 * 60_000));
    db.prepare('UPDATE sessions SET step_up_at = ?').run(expiredAt);
  } finally {
    db.close();
  }
}

function backdateMobilePushDevices(dataDir: string, agoMs: number): void {
  const db = new DatabaseSync(path.join(dataDir, 'outpost.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const past = formatDbTimestamp(new Date(Date.now() - agoMs));
    db.prepare('UPDATE mobile_push_devices SET created_at = ?, last_seen_at = ?').run(past, past);
  } finally {
    db.close();
  }
}

/**
 * Triggers a queued job of `kind` immediately by marking it `failed` and
 * invoking the real Admin `POST /api/v1/admin/jobs/{id}/retry` endpoint,
 * matching the pattern used in `web/e2e/admin-mobile-push.e2e.ts`.
 */
async function triggerQueuedJobNow(
  server: TestOutpostServer,
  sessionCookie: string,
  kind: string,
  signal?: AbortSignal,
): Promise<string> {
  const jobId = await pollUntil(
    `queued ${kind} job`,
    async () => {
      const db = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        const row = db
          .prepare(
            `SELECT id FROM jobs WHERE kind = ? AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
          )
          .get(kind) as { id: string } | undefined;
        if (!row?.id) {
          return null;
        }
        const updated = db
          .prepare(
            `UPDATE jobs SET status = 'failed', attempts = 0, cleared_at = NULL, last_error = 'wave4 integration trigger' WHERE id = ? AND status = 'queued'`,
          )
          .run(row.id);
        return updated.changes === 1 ? row.id : null;
      } finally {
        db.close();
      }
    },
    { signal, diagnostics: () => server.logs() },
  );

  const retryRes = await fetch(
    `${server.baseUrl}/api/v1/admin/jobs/${encodeURIComponent(jobId)}/retry`,
    {
      method: 'POST',
      headers: {
        Cookie: sessionCookie,
        Origin: server.baseUrl,
      },
    },
  );
  await assertStatus(retryRes, 200, `POST /api/v1/admin/jobs/${jobId}/retry (${kind})`);

  await pollUntil(
    `${kind} job ${jobId} to succeed`,
    async () => {
      const db = new DatabaseSync(path.join(server.dataDir, 'outpost.db'), { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        const row = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId) as
          | { status: string }
          | undefined;
        if (row?.status === 'failed' || row?.status === 'cancelled') {
          throw new Error(`Job ${kind} (${jobId}) ended with status=${row.status}`);
        }
        return row?.status === 'succeeded' ? true : null;
      } finally {
        db.close();
      }
    },
    { signal, diagnostics: () => server.logs() },
  );

  return jobId;
}

/**
 * Performs a real mobile OAuth 2.0 Authorization Code + PKCE (`S256`) sign-in
 * against live TLS Outpost (`GET /api/v1/oauth/authorize` ->
 * `GET/POST /api/v1/oauth/consent/{id}` -> RFC 9207 `iss` check ->
 * `POST /api/v1/oauth/token`).
 */
async function signInMobileOAuthPkce(
  server: TestOutpostServer,
  sessionCookie: string,
  options: {
    readonly deviceName: string;
    readonly devicePlatform: 'ios' | 'android';
  },
): Promise<PkceMobileSession> {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const state = randomBytes(32).toString('base64url');

  const authUrl = new URL(`${server.baseUrl}/api/v1/oauth/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', MOBILE_OAUTH_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', MOBILE_OAUTH_REDIRECT_URI);
  authUrl.searchParams.set('scope', MOBILE_OAUTH_SCOPE);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('mobile_protocol_revision', '1');
  authUrl.searchParams.set('device_name', options.deviceName);
  authUrl.searchParams.set('device_platform', options.devicePlatform);
  authUrl.searchParams.set('app_version', '0.1.0-test');

  const authorizeRes = await fetch(authUrl, {
    method: 'GET',
    headers: { Cookie: sessionCookie },
    redirect: 'manual',
  });
  await assertStatus(authorizeRes, 302, 'GET /api/v1/oauth/authorize');
  const consentLocation = authorizeRes.headers.get('location') ?? '';
  const consentUrl = new URL(consentLocation, server.baseUrl);
  assert.equal(consentUrl.pathname, '/oauth/consent');
  const approvalId = consentUrl.searchParams.get('approval') ?? '';
  assert.ok(approvalId.length > 0, `Missing approval token in redirect: ${consentLocation}`);

  const inspectRes = await fetch(
    `${server.baseUrl}/api/v1/oauth/consent/${encodeURIComponent(approvalId)}`,
    {
      method: 'GET',
      headers: { Cookie: sessionCookie },
    },
  );
  await assertStatus(inspectRes, 200, `GET /api/v1/oauth/consent/${approvalId}`);
  const consentInfo = (await inspectRes.json()) as {
    client_id: string;
    device_name?: string;
  };
  assert.equal(consentInfo.client_id, MOBILE_OAUTH_CLIENT_ID);
  assert.equal(consentInfo.device_name, options.deviceName);

  const decideRes = await fetch(
    `${server.baseUrl}/api/v1/oauth/consent/${encodeURIComponent(approvalId)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionCookie,
        Origin: server.baseUrl,
      },
      body: JSON.stringify({ decision: 'allow' }),
    },
  );
  await assertStatus(decideRes, 200, `POST /api/v1/oauth/consent/${approvalId}`);
  const decision = (await decideRes.json()) as { redirect_to: string };
  const callbackUrl = new URL(decision.redirect_to);
  assert.equal(callbackUrl.searchParams.get('state'), state);
  assert.equal(callbackUrl.searchParams.get('iss'), server.baseUrl);
  const code = callbackUrl.searchParams.get('code') ?? '';
  assert.ok(code.length > 0, `Missing OAuth authorization code in callback: ${decision.redirect_to}`);

  const tokenForm = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: MOBILE_OAUTH_CLIENT_ID,
    code,
    redirect_uri: MOBILE_OAUTH_REDIRECT_URI,
    code_verifier: codeVerifier,
    device_name: options.deviceName,
    device_platform: options.devicePlatform,
    app_version: '0.1.0-test',
  });
  const tokenRes = await fetch(`${server.baseUrl}/api/v1/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Outpost-Mobile-Protocol': '1',
    },
    body: tokenForm.toString(),
  });
  await assertStatus(tokenRes, 200, 'POST /api/v1/oauth/token');
  const tokens = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    family_id: string;
  };
  assert.ok(tokens.access_token.length > 0);
  assert.ok(tokens.refresh_token.length > 0);
  assert.ok(tokens.family_id.length > 0);

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    familyId: tokens.family_id,
    apiClient: server.createApiClient(tokens.access_token),
  };
}

function assertZeroWorkspaceContent(requests: readonly FakePushRecordedRequest[]): void {
  for (const req of requests) {
    const serialized = JSON.stringify({
      path: req.path,
      headers: req.headers,
      raw_body: req.raw_body,
    });
    for (const marker of SECRET_MARKERS) {
      assert.equal(
        serialized.includes(marker),
        false,
        `Upstream ${req.service} payload leaked Workspace content marker "${marker}": ${serialized}`,
      );
    }
    assert.equal(
      LEGACY_ID_PATTERN.test(req.raw_body),
      false,
      `Upstream ${req.service} payload leaked a legacy Outpost item ID: ${req.raw_body}`,
    );
  }
}

function findApnsNotify(
  requests: readonly FakePushRecordedRequest[],
  eventType: string,
): { req: FakePushRecordedRequest; body: ApnsNotifyBody } | null {
  for (const req of requests) {
    if (req.service !== 'apns') {
      continue;
    }
    const body = req.body as ApnsNotifyBody | undefined;
    if (body?.op === 'notify' && body.event_type === eventType) {
      return { req, body };
    }
  }
  return null;
}

function findFcmNotify(
  requests: readonly FakePushRecordedRequest[],
  eventType: string,
): { req: FakePushRecordedRequest; body: FcmMessageBody } | null {
  for (const req of requests) {
    if (req.service !== 'fcm') {
      continue;
    }
    const body = req.body as FcmMessageBody | undefined;
    if (body?.message?.data?.op === 'notify' && body.message.data.event_type === eventType) {
      return { req, body };
    }
  }
  return null;
}

function resolveMobilePushCapabilityGate(
  metaCapabilities: readonly string[] | undefined,
  pushRelay: TestPushRelayServer | null,
  pushRelayStartError: unknown,
): { readonly kind: 'skip'; readonly reason: string } | { readonly kind: 'run'; readonly pushRelay: TestPushRelayServer } {
  if (!hasCapability(metaCapabilities, MOBILE_CAPABILITIES.MOBILE_PUSH)) {
    return {
      kind: 'skip',
      reason: 'Server does not advertise mobile_push capability (ADR-0037 floor compatibility)',
    };
  }
  if (pushRelayStartError || !pushRelay) {
    throw (
      pushRelayStartError ??
      new Error('Push Relay failed to start while server advertises mobile_push')
    );
  }
  return { kind: 'run', pushRelay };
}

describe('Wave 4 live TLS mobile push integration', () => {
  it('drives the full zero-content push lifecycle over live TLS across outpost, outpost-push-relay, outpost-fakepush, and outpost-fakemail', async (t) => {
    // Attempt to start the loopback Push Relay + FakePush stack before Outpost.
    // On ADR-0037 floor runs against an older server lacking `mobile_push`, the
    // test still probes GET /api/v1/meta and skips cleanly even if relay binaries
    // cannot be started; if `mobile_push` IS advertised, any relay startup error
    // is rethrown so current servers never silently skip.
    let pushRelay: TestPushRelayServer | null = null;
    let pushRelayStartError: unknown = null;
    try {
      pushRelay = await startTestPushRelayServer({ signal: t.signal });
    } catch (error) {
      pushRelayStartError = error;
    }

    let server: TestOutpostServer;
    try {
      server = await startTestOutpostServer({
        fakeMail: true,
        ...(pushRelay ? { pushRelay } : {}),
        extraEnv: {
          // Prove mobile push triggers work cleanly even when browser Web Push is OFF.
          OUTPOST_WEB_PUSH_ENABLED: 'false',
        },
        signal: t.signal,
      });
    } catch (error) {
      await pushRelay?.stop().catch(() => undefined);
      throw error;
    }
    // Stop Outpost before Push Relay so shutdown never logs transient relay connection errors.
    t.after(async () => {
      try {
        await server.stop();
      } finally {
        await pushRelay?.stop();
      }
    });

    // Capability-gate Wave 4 assertions on `mobile_push` from GET /api/v1/meta
    // so ADR-0037 floor runs against older Outpost servers skip cleanly.
    const metaRes = await fetch(`${server.baseUrl}/api/v1/meta`);
    assert.equal(metaRes.status, 200, `GET /api/v1/meta failed (${metaRes.status})`);
    const meta = (await metaRes.json()) as {
      capabilities?: string[];
      mobile_protocol_revision?: number;
    };
    const gate = resolveMobilePushCapabilityGate(
      meta.capabilities,
      pushRelay,
      pushRelayStartError,
    );
    if (gate.kind === 'skip') {
      t.skip(gate.reason);
      return;
    }

    assert.ok(server.fakeMail, 'Expected fakeMail server to be running');
    const fakeMail = server.fakeMail;
    const activeRelay = gate.pushRelay;
    const diagnostics = () =>
      [
        '--- outpost logs ---',
        server.logs(),
        '--- push-relay logs ---',
        activeRelay.logs(),
        '--- fakepush logs ---',
        activeRelay.fakePush.logs(),
      ].join('\n');

    // 1. Admin setup, capability check, zero pre-enrollment relay traffic, and
    //    one-click Admin enrollment behind Step-up Re-authentication.
    const adminEmail = 'admin@example.test';
    const adminPassword = 'wave4-push-admin-password';
    const setupRes = await fetch(`${server.baseUrl}/api/v1/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: server.baseUrl,
      },
      body: JSON.stringify({
        email: adminEmail,
        username: 'admin',
        password: adminPassword,
      }),
    });
    await assertStatus(setupRes, 201, 'POST /api/v1/auth/setup');
    const adminCookie = extractSessionCookie(setupRes);

    const preCapsRes = await fetch(`${server.baseUrl}/api/v1/me/capabilities`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(preCapsRes.status, 200);
    const preCaps = (await preCapsRes.json()) as {
      capabilities: string[];
      features: { mobile_push?: boolean };
    };
    assert.ok(
      hasCapability(preCaps.capabilities, MOBILE_CAPABILITIES.MOBILE_PUSH),
      'GET /api/v1/me/capabilities must advertise mobile_push identically to /api/v1/meta',
    );
    assert.equal(
      preCaps.features.mobile_push,
      false,
      'features.mobile_push must be false before Admin opts in',
    );
    assert.equal(
      (await activeRelay.listInstances()).length,
      0,
      'Push Relay must receive zero enrollments prior to explicit Admin opt-in',
    );

    // Expire Step-up so enrollment must enforce Step-up Re-auth first.
    expireAdminStepUp(server.dataDir);
    const blockedEnrollRes = await fetch(`${server.baseUrl}/api/v1/admin/mobile-push/enroll`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: server.baseUrl,
      },
      body: JSON.stringify({ contact_email: 'ops@example.test' }),
    });
    assert.equal(blockedEnrollRes.status, 403, 'Expected 403 step_up_required before Step-up');
    const blockedEnrollBody = (await blockedEnrollRes.json()) as { code?: string };
    assert.equal(blockedEnrollBody.code, 'step_up_required');

    // Re-authenticate with password to satisfy Step-up and complete one-click enroll.
    const stepUpRes = await fetch(`${server.baseUrl}/api/v1/auth/step-up`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: server.baseUrl,
      },
      body: JSON.stringify({ password: adminPassword }),
    });
    await assertStatus(stepUpRes, 200, 'POST /api/v1/auth/step-up');

    const enrollRes = await fetch(`${server.baseUrl}/api/v1/admin/mobile-push/enroll`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: server.baseUrl,
      },
      body: JSON.stringify({ contact_email: 'ops@example.test' }),
    });
    await assertStatus(enrollRes, 200, 'POST /api/v1/admin/mobile-push/enroll');
    const enrolled = (await enrollRes.json()) as {
      status: string;
      relay_instance_id?: string;
      using_custom_relay: boolean;
      contact_email?: string;
    };
    assert.equal(enrolled.status, 'enabled');
    assert.equal(enrolled.using_custom_relay, true);
    assert.equal(enrolled.contact_email, 'ops@example.test');
    assert.ok(enrolled.relay_instance_id, 'Expected opaque relay_instance_id on enroll');
    const relayInstanceId = enrolled.relay_instance_id;
    const expectedInstanceIdHash = sha256Hex(relayInstanceId);

    const enrolledInstances = await activeRelay.listInstances();
    assert.equal(enrolledInstances.length, 1);
    assert.equal(enrolledInstances[0]!.relay_instance_id, relayInstanceId);
    assert.equal(enrolledInstances[0]!.has_contact_email, true);
    assert.equal(enrolledInstances[0]!.revoked, false);

    // 2. Mobile OAuth PKCE (S256) sign-in for both iOS and Android devices.
    const iosSession = await signInMobileOAuthPkce(server, adminCookie, {
      deviceName: 'Wave 4 iPhone',
      devicePlatform: 'ios',
    });
    const androidSession = await signInMobileOAuthPkce(server, adminCookie, {
      deviceName: 'Wave 4 Pixel',
      devicePlatform: 'android',
    });

    const postCaps = requireData(await iosSession.apiClient.GET('/api/v1/me/capabilities'));
    assert.equal(
      postCaps.features.mobile_push,
      true,
      'features.mobile_push must be true for mobile clients after Admin enrollment',
    );

    // 3. Real Node crypto ECDSA P-256 (ES256) device registration, Instance-bound
    //    challenge capture from outpost-fakepush, negative binding check, & verify.
    const iosKeypair = generateEs256DeviceKeypair();
    const iosDeviceToken = randomBytes(32).toString('hex');
    const iosRegResult = await iosSession.apiClient.POST('/api/v1/push/mobile/devices', {
      body: {
        platform: 'ios',
        device_token: iosDeviceToken,
        app_id: MOBILE_APP_ID,
        apns_environment: 'development',
        device_label: 'Wave 4 iPhone',
        device_public_key_alg: 'ES256',
        device_public_key: iosKeypair.publicKeySpkiB64Url,
        key_counter: 1,
        device_signature: signEs256Register(
          iosKeypair.privateKey,
          'ios',
          iosDeviceToken,
          MOBILE_APP_ID,
          1,
        ),
        os_notifications_enabled: true,
        timezone: 'UTC',
      },
    });
    assert.equal(
      iosRegResult.response.status,
      201,
      `iOS device register failed (${iosRegResult.response.status}): ${JSON.stringify(iosRegResult.error)}`,
    );
    const iosReg = requireData(iosRegResult);
    assert.equal(iosReg.challenge_pending, true);
    assert.equal(iosReg.device.registration_state, 'pending');
    assert.equal(iosReg.relay_instance_id_hash, expectedInstanceIdHash);

    const iosChallenge = await pollUntil(
      'iOS APNs silent challenge in outpost-fakepush',
      async () => {
        const reqs = await activeRelay.fakePush.requests({
          service: 'apns',
          deviceToken: iosDeviceToken,
        });
        for (const req of reqs) {
          const body = req.body as ApnsNotifyBody | undefined;
          if (body?.op === 'challenge' && body.challenge_nonce && body.instance_id_hash) {
            return { req, body };
          }
        }
        return null;
      },
      { signal: t.signal, diagnostics },
    );
    assert.equal(iosChallenge.req.proto, 'HTTP/2.0');
    assert.equal(iosChallenge.req.environment, 'development');
    assert.equal(iosChallenge.req.headers['apns-push-type'], 'background');
    assert.equal(iosChallenge.req.headers['apns-priority'], '5');
    assert.equal(iosChallenge.req.headers['apns-expiration'], '0');
    assert.equal(iosChallenge.req.headers['apns-topic'], MOBILE_APP_ID);
    assert.equal(iosChallenge.body.aps?.['content-available'], 1);
    assert.equal(iosChallenge.body.instance_id_hash, iosReg.relay_instance_id_hash);

    // Reject a challenge signature bound to a different Instance ID hash.
    const badIosVerify = await iosSession.apiClient.POST('/api/v1/push/mobile/devices/{id}/verify', {
      params: { path: { id: iosReg.device.id } },
      body: {
        challenge_nonce: iosChallenge.body.challenge_nonce!,
        device_public_key_alg: 'ES256',
        device_public_key: iosKeypair.publicKeySpkiB64Url,
        device_signature: signEs256Challenge(
          iosKeypair.privateKey,
          iosChallenge.body.challenge_nonce!,
          iosDeviceToken,
          '0'.repeat(64),
        ),
      },
    });
    assert.equal(
      badIosVerify.response.status,
      403,
      'Challenge signed for a mismatched Instance hash must be rejected with 403',
    );

    const iosVerifyResult = await iosSession.apiClient.POST(
      '/api/v1/push/mobile/devices/{id}/verify',
      {
        params: { path: { id: iosReg.device.id } },
        body: {
          challenge_nonce: iosChallenge.body.challenge_nonce!,
          device_public_key_alg: 'ES256',
          device_public_key: iosKeypair.publicKeySpkiB64Url,
          device_signature: signEs256Challenge(
            iosKeypair.privateKey,
            iosChallenge.body.challenge_nonce!,
            iosDeviceToken,
            iosChallenge.body.instance_id_hash!,
          ),
        },
      },
    );
    assert.equal(
      iosVerifyResult.response.status,
      200,
      `iOS device verify failed (${iosVerifyResult.response.status}): ${JSON.stringify(iosVerifyResult.error)}`,
    );
    assert.equal(requireData(iosVerifyResult).registration_state, 'active');

    const androidKeypair = generateEs256DeviceKeypair();
    const androidDeviceToken = `fcm-wave4-${randomBytes(16).toString('hex')}`;
    const androidRegResult = await androidSession.apiClient.POST('/api/v1/push/mobile/devices', {
      body: {
        platform: 'android',
        device_token: androidDeviceToken,
        app_id: MOBILE_APP_ID,
        device_label: 'Wave 4 Pixel',
        device_public_key_alg: 'ES256',
        device_public_key: androidKeypair.publicKeySpkiB64Url,
        key_counter: 1,
        device_signature: signEs256Register(
          androidKeypair.privateKey,
          'android',
          androidDeviceToken,
          MOBILE_APP_ID,
          1,
        ),
        os_notifications_enabled: true,
        timezone: 'UTC',
      },
    });
    assert.equal(
      androidRegResult.response.status,
      201,
      `Android device register failed (${androidRegResult.response.status}): ${JSON.stringify(androidRegResult.error)}`,
    );
    const androidReg = requireData(androidRegResult);
    assert.equal(androidReg.challenge_pending, true);
    assert.equal(androidReg.device.registration_state, 'pending');

    const androidChallenge = await pollUntil(
      'Android FCM silent challenge in outpost-fakepush',
      async () => {
        const reqs = await activeRelay.fakePush.requests({
          service: 'fcm',
          deviceToken: androidDeviceToken,
        });
        for (const req of reqs) {
          const body = req.body as FcmMessageBody | undefined;
          const data = body?.message?.data;
          if (body && data?.op === 'challenge' && data.challenge_nonce && data.instance_id_hash) {
            return { req, body, data };
          }
        }
        return null;
      },
      { signal: t.signal, diagnostics },
    );
    assert.equal(androidChallenge.body.message?.android?.priority, 'NORMAL');
    assert.equal(androidChallenge.body.message?.android?.restricted_package_name, MOBILE_APP_ID);
    assert.equal(androidChallenge.body.message?.notification, undefined);
    assert.equal(androidChallenge.data.instance_id_hash, androidReg.relay_instance_id_hash);

    const androidVerifyResult = await androidSession.apiClient.POST(
      '/api/v1/push/mobile/devices/{id}/verify',
      {
        params: { path: { id: androidReg.device.id } },
        body: {
          challenge_nonce: androidChallenge.data.challenge_nonce!,
          device_public_key_alg: 'ES256',
          device_public_key: androidKeypair.publicKeySpkiB64Url,
          device_signature: signEs256Challenge(
            androidKeypair.privateKey,
            androidChallenge.data.challenge_nonce!,
            androidDeviceToken,
            androidChallenge.data.instance_id_hash!,
          ),
        },
      },
    );
    assert.equal(androidVerifyResult.response.status, 200);
    assert.equal(requireData(androidVerifyResult).registration_state, 'active');

    assert.equal((await activeRelay.listInstances())[0]!.active_devices, 2);

    // Enable all four notification categories and `badge_mode: 'count'`.
    const prefsGet = await iosSession.apiClient.GET('/api/v1/me/preferences');
    assert.equal(prefsGet.response.status, 200);
    const prefsEtag = prefsGet.response.headers.get('etag');
    assert.ok(prefsEtag, 'Expected ETag on GET /api/v1/me/preferences');
    const prefsPatch = await iosSession.apiClient.PATCH('/api/v1/me/preferences', {
      params: { header: { 'If-Match': prefsEtag } },
      body: {
        mail_desktop_notifications: true,
        mail_followup_desktop_notifications: true,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: true,
        badge_mode: 'count',
        calendar_timezone: 'UTC',
        tasks_default_timed_reminder: 'at_time',
        tasks_default_date_reminder: 'none',
      },
    });
    assert.equal(prefsPatch.response.status, 200);

    // Backdate mobile_push_devices.created_at and last_seen_at by 10 minutes so:
    // (a) Calendar/Task reminders due 2 minutes ago satisfy due_at >= created_at
    //     while staying inside the 15-minute lookback window, and
    // (b) last_seen_at is older than the 1-minute touchLastSeenDebounce so
    //     mobile hydration deterministically advances last_seen_at.
    backdateMobilePushDevices(server.dataDir, 10 * 60_000);

    const devicesBeforeHydrate = requireData(await iosSession.apiClient.GET('/api/v1/push/devices'));
    const iosBeforeHydrate = devicesBeforeHydrate.items.find((d) => d.id === iosReg.device.id);
    assert.ok(iosBeforeHydrate?.last_seen_at, 'Expected backdated last_seen_at on iOS device');
    const preHydrateLastSeenMs = Date.parse(iosBeforeHydrate.last_seen_at);

    // 4a. Mail push trigger via real outpost-fakemail delivery + sync.
    await fakeMail.deliverMessage({
      from: 'welcome@example.test',
      to: [fakeMail.username],
      subject: 'Initial read seed',
      body: 'Already seen before incremental sync.',
      flags: ['\\Seen'],
      date: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const mailSessionForConnect = {
      userId: '',
      email: adminEmail,
      username: 'admin',
      password: adminPassword,
      sessionCookie: adminCookie,
      familyId: iosSession.familyId,
      accessToken: iosSession.accessToken,
      refreshToken: iosSession.refreshToken,
      expiresIn: 3600,
      scope: MOBILE_OAUTH_SCOPE,
      pairingInstanceUrl: server.baseUrl,
      apiClient: iosSession.apiClient,
    };
    const mailAccount = await connectFakeMailAccount(mailSessionForConnect, fakeMail, {
      name: 'Personal',
    });

    const triggerMailSync = async () => {
      const syncRes = await iosSession.apiClient.POST('/api/v1/mail/accounts/{id}/sync', {
        params: { path: { id: mailAccount.id } },
      });
      assert.ok(
        syncRes.response.status === 200 || syncRes.response.status === 202,
        `POST /api/v1/mail/accounts/${mailAccount.id}/sync failed (${syncRes.response.status})`,
      );
    };

    const folders = await pollUntil(
      'initial INBOX and Sent folders after mail connect',
      async () => {
        await triggerMailSync();
        const res = await iosSession.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: mailAccount.id } },
        });
        if (res.response.status !== 200 || !res.data) {
          return null;
        }
        const items = res.data.items ?? [];
        const inbox = items.find((f) => f.role === 'inbox');
        const sent = items.find((f) => f.role === 'sent');
        return inbox && sent ? { inbox, sent } : null;
      },
      { signal: t.signal, diagnostics },
    );

    // Wait for initial read seed message to finish syncing so incremental sync detects new mail.
    await pollUntil(
      'seed message synced into INBOX',
      async () => {
        const res = await iosSession.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: folders.inbox.id } },
        });
        if (res.response.status !== 200 || !res.data) {
          return null;
        }
        return (res.data.items ?? []).some((m) => m.subject === 'Initial read seed') ? true : null;
      },
      { signal: t.signal, diagnostics },
    );

    await fakeMail.deliverMessage({
      from: 'Dr. Secret Sender <secret-sender@example.test>',
      to: [fakeMail.username],
      subject: 'SECRET-MAIL-SUBJECT-W4',
      body: 'SECRET-MAIL-BODY-W4',
      date: new Date().toISOString(),
    });
    await triggerMailSync();

    const mailPushes = await pollUntil(
      'APNs and FCM mail notify pushes in outpost-fakepush',
      async () => {
        const reqs = await activeRelay.fakePush.requests();
        const apns = findApnsNotify(reqs, 'mail');
        const fcm = findFcmNotify(reqs, 'mail');
        return apns && fcm ? { apns, fcm } : null;
      },
      { signal: t.signal, diagnostics },
    );
    const mailRef = mailPushes.apns.body.reference!;
    const mailCollapseId = mailPushes.apns.body.collapse_id!;
    assert.match(mailRef, PUSH_REF_PATTERN);
    assert.match(mailCollapseId, COLLAPSE_ID_PATTERN);
    assert.equal(mailPushes.fcm.body.message?.data?.reference, mailRef);
    assert.equal(mailPushes.fcm.body.message?.data?.collapse_id, mailCollapseId);

    const syncedMailMessage = await pollUntil(
      'unread secret mail in Outpost INBOX',
      async () => {
        const res = await iosSession.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: folders.inbox.id } },
        });
        if (res.response.status !== 200 || !res.data) {
          return null;
        }
        return (res.data.items ?? []).find((m) => m.subject === 'SECRET-MAIL-SUBJECT-W4') ?? null;
      },
      { signal: t.signal, diagnostics },
    );

    // 4b. Follow-up reminder push trigger via real sent draft -> POST /api/v1/mail/follow-ups.
    const draft = requireData(
      await iosSession.apiClient.POST('/api/v1/mail/drafts', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          account_id: mailAccount.id,
          to: [{ address: 'bob@example.test', name: 'Bob Example' }],
          subject: 'SECRET-FOLLOWUP-SUBJECT-W4',
          body_text: 'SECRET-FOLLOWUP-BODY-W4',
          body_html: '<p>SECRET-FOLLOWUP-BODY-W4</p>',
        },
      }),
    );
    const outbox = requireData(
      await iosSession.apiClient.POST('/api/v1/mail/drafts/{id}/send', {
        params: {
          path: { id: draft.id },
          header: {
            'If-Match': draft.etag,
            'Idempotency-Key': randomUUID(),
          },
        },
      }),
    );
    const terminalOutbox = await waitForMailOutboxTerminal(
      server,
      mailSessionForConnect,
      outbox.id,
      { signal: t.signal },
    );
    assert.equal(terminalOutbox.status, 'sent');

    const sentMsg = await pollUntil(
      'sent follow-up message synced into Sent folder',
      async () => {
        await triggerMailSync();
        const res = await iosSession.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: folders.sent.id } },
        });
        if (res.response.status !== 200 || !res.data) {
          return null;
        }
        return (res.data.items ?? []).find((m) => m.subject === 'SECRET-FOLLOWUP-SUBJECT-W4') ?? null;
      },
      { signal: t.signal, diagnostics },
    );

    const followUp = requireData(
      await iosSession.apiClient.POST('/api/v1/mail/follow-ups', {
        body: {
          message_id: sentMsg.id,
          remind_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        },
      }),
    );

    // Atomically backdate remind_at + the queued mail.wake_follow_up job payload
    // (guarded with status = 'queued') so the real wake job fires immediately
    // via Admin retry without waiting or racing a worker claim.
    await pollUntil(
      'queued mail.wake_follow_up job to backdate',
      async () => {
        const db = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          db.exec('BEGIN IMMEDIATE');
          try {
            const wakeJob = db
              .prepare(
                `SELECT id, payload_json FROM jobs WHERE kind = 'mail.wake_follow_up' AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
              )
              .get() as { id: string; payload_json: string } | undefined;
            if (!wakeJob?.id) {
              db.exec('ROLLBACK');
              return null;
            }
            const pastRemind = formatDbTimestamp(new Date(Date.now() - 5_000));
            const parsedPayload = JSON.parse(wakeJob.payload_json) as Record<string, unknown>;
            parsedPayload.remind_at = pastRemind;
            const jobUpdate = db
              .prepare(`UPDATE jobs SET payload_json = ? WHERE id = ? AND status = 'queued'`)
              .run(JSON.stringify(parsedPayload), wakeJob.id);
            if (jobUpdate.changes !== 1) {
              db.exec('ROLLBACK');
              return null;
            }
            db.prepare('UPDATE mail_follow_ups SET remind_at = ? WHERE id = ?').run(
              pastRemind,
              followUp.id,
            );
            db.exec('COMMIT');
            return wakeJob.id;
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        } finally {
          db.close();
        }
      },
      { signal: t.signal, diagnostics },
    );
    await triggerQueuedJobNow(server, adminCookie, 'mail.wake_follow_up', t.signal);

    const followUpPushes = await pollUntil(
      'APNs and FCM mail_followup notify pushes in outpost-fakepush',
      async () => {
        const reqs = await activeRelay.fakePush.requests();
        const apns = findApnsNotify(reqs, 'mail_followup');
        const fcm = findFcmNotify(reqs, 'mail_followup');
        return apns && fcm ? { apns, fcm } : null;
      },
      { signal: t.signal, diagnostics },
    );
    const followUpRef = followUpPushes.apns.body.reference!;
    const followUpCollapseId = followUpPushes.apns.body.collapse_id!;
    assert.match(followUpRef, PUSH_REF_PATTERN);
    assert.match(followUpCollapseId, COLLAPSE_ID_PATTERN);
    assert.equal(followUpPushes.fcm.body.message?.data?.reference, followUpRef);
    assert.equal(followUpPushes.fcm.body.message?.data?.collapse_id, followUpCollapseId);

    // 4c. Calendar reminder push trigger (due 2 minutes ago UTC, after backdated device created_at).
    const dueInstant = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 2 * 60_000);
    const calEndInstant = new Date(dueInstant.getTime() + 30 * 60_000);
    const calendar = requireData(
      await iosSession.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Wave 4 Push Calendar', color: '#2563eb' },
      }),
    );
    const calendarEvent = requireData(
      await iosSession.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: calendar.id,
          icalendar: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            `UID:wave4-push-cal-${randomUUID()}@example.test`,
            'SUMMARY:SECRET-CALENDAR-EVENT-W4',
            'DESCRIPTION:SECRET-CALENDAR-DESC-W4',
            `DTSTART:${formatIcalUtc(dueInstant)}`,
            `DTEND:${formatIcalUtc(calEndInstant)}`,
            'BEGIN:VALARM',
            'ACTION:DISPLAY',
            'TRIGGER:PT0S',
            'END:VALARM',
            'END:VEVENT',
            'END:VCALENDAR',
            '',
          ].join('\r\n'),
        },
      }),
    );
    await triggerQueuedJobNow(server, adminCookie, 'webpush.poll_calendar_reminders', t.signal);

    const calendarPushes = await pollUntil(
      'APNs and FCM calendar_reminder notify pushes in outpost-fakepush',
      async () => {
        const reqs = await activeRelay.fakePush.requests();
        const apns = findApnsNotify(reqs, 'calendar_reminder');
        const fcm = findFcmNotify(reqs, 'calendar_reminder');
        return apns && fcm ? { apns, fcm } : null;
      },
      { signal: t.signal, diagnostics },
    );
    const calendarRef = calendarPushes.apns.body.reference!;
    const calendarCollapseId = calendarPushes.apns.body.collapse_id!;
    assert.match(calendarRef, PUSH_REF_PATTERN);
    assert.match(calendarCollapseId, COLLAPSE_ID_PATTERN);
    assert.equal(calendarPushes.fcm.body.message?.data?.reference, calendarRef);
    assert.equal(calendarPushes.fcm.body.message?.data?.collapse_id, calendarCollapseId);

    // 4d. Task reminder push trigger (due 2 minutes ago UTC, after backdated device created_at).
    const task = requireData(
      await iosSession.apiClient.POST('/api/v1/tasks', {
        body: {
          title: 'SECRET-TASK-TITLE-W4',
          description: 'SECRET-TASK-NOTES-W4',
          due_date: formatUtcDate(dueInstant),
          due_time: formatUtcTime(dueInstant),
          reminder: { kind: 'at_time' },
        },
      }),
    );
    await triggerQueuedJobNow(server, adminCookie, 'webpush.poll_task_reminders', t.signal);

    const taskPushes = await pollUntil(
      'APNs and FCM task_reminder notify pushes in outpost-fakepush',
      async () => {
        const reqs = await activeRelay.fakePush.requests();
        const apns = findApnsNotify(reqs, 'task_reminder');
        const fcm = findFcmNotify(reqs, 'task_reminder');
        return apns && fcm ? { apns, fcm } : null;
      },
      { signal: t.signal, diagnostics },
    );
    const taskRef = taskPushes.apns.body.reference!;
    const taskCollapseId = taskPushes.apns.body.collapse_id!;
    assert.match(taskRef, PUSH_REF_PATTERN);
    assert.match(taskCollapseId, COLLAPSE_ID_PATTERN);
    assert.equal(taskPushes.fcm.body.message?.data?.reference, taskRef);
    assert.equal(taskPushes.fcm.body.message?.data?.collapse_id, taskCollapseId);

    // Verify strict zero-content APNs + FCM wire envelopes across all 4 triggers.
    const notifyPairs: readonly {
      readonly eventType: string;
      readonly expectedFallbackTitle: string;
      readonly pair: {
        readonly apns: { req: FakePushRecordedRequest; body: ApnsNotifyBody };
        readonly fcm: { req: FakePushRecordedRequest; body: FcmMessageBody };
      };
    }[] = [
      { eventType: 'mail', expectedFallbackTitle: 'New mail', pair: mailPushes },
      {
        eventType: 'mail_followup',
        expectedFallbackTitle: 'Follow-up reminder',
        pair: followUpPushes,
      },
      {
        eventType: 'calendar_reminder',
        expectedFallbackTitle: 'Calendar reminder',
        pair: calendarPushes,
      },
      { eventType: 'task_reminder', expectedFallbackTitle: 'Task reminder', pair: taskPushes },
    ];
    for (const { eventType, expectedFallbackTitle, pair } of notifyPairs) {
      assert.equal(pair.apns.req.proto, 'HTTP/2.0', `${eventType} APNs must use HTTP/2`);
      assert.equal(pair.apns.req.headers['apns-push-type'], 'alert');
      assert.equal(pair.apns.req.headers['apns-priority'], '10');
      assert.equal(pair.apns.req.headers['apns-collapse-id'], pair.apns.body.collapse_id);
      assert.equal(pair.apns.body.aps?.['mutable-content'], 1);
      assert.equal(pair.apns.body.aps?.alert?.title, expectedFallbackTitle);
      assert.equal(pair.apns.body.aps?.alert?.body, 'Open Outpost to view.');
      assert.equal(
        typeof pair.apns.body.aps?.badge,
        'number',
        `${eventType} iOS alert must include numeric badge when badge_mode=count`,
      );

      assert.equal(pair.fcm.body.message?.android?.priority, 'HIGH');
      assert.equal(pair.fcm.body.message?.android?.restricted_package_name, MOBILE_APP_ID);
      assert.equal(pair.fcm.body.message?.android?.collapse_key, undefined);
      assert.equal(pair.fcm.body.message?.notification, undefined);
      assert.deepEqual(Object.keys(pair.fcm.body.message?.data ?? {}).sort(), [
        'collapse_id',
        'event_type',
        'op',
        'reference',
      ]);
    }
    assertZeroWorkspaceContent(await activeRelay.fakePush.requests());

    // 5. Mobile hydration via GET /api/v1/push/notifications/{ref} for all 4
    //    references + verify last_seen_at touch and last_push_at stamping.
    const hydratedMail = requireData(
      await iosSession.apiClient.GET('/api/v1/push/notifications/{id}', {
        params: { path: { id: mailRef } },
      }),
    );
    assert.equal(hydratedMail.reference, mailRef);
    assert.equal(hydratedMail.collapse_id, mailCollapseId);
    assert.equal(hydratedMail.resolved ?? false, false);
    assert.ok(hydratedMail.title.includes('Dr. Secret Sender'));
    assert.equal(hydratedMail.body, 'SECRET-MAIL-SUBJECT-W4');

    const hydratedFollowUp = requireData(
      await iosSession.apiClient.GET('/api/v1/push/notifications/{id}', {
        params: { path: { id: followUpRef } },
      }),
    );
    assert.equal(hydratedFollowUp.reference, followUpRef);
    assert.equal(hydratedFollowUp.collapse_id, followUpCollapseId);
    assert.equal(hydratedFollowUp.event_type, 'mail_followup');
    assert.equal(hydratedFollowUp.resolved ?? false, false);
    assert.ok(hydratedFollowUp.title.includes('SECRET-FOLLOWUP-SUBJECT-W4'));

    const hydratedCalendar = requireData(
      await iosSession.apiClient.GET('/api/v1/push/notifications/{id}', {
        params: { path: { id: calendarRef } },
      }),
    );
    assert.equal(hydratedCalendar.reference, calendarRef);
    assert.equal(hydratedCalendar.collapse_id, calendarCollapseId);
    assert.equal(hydratedCalendar.resolved ?? false, false);
    assert.equal(hydratedCalendar.title, 'SECRET-CALENDAR-EVENT-W4');

    const hydratedTask = requireData(
      await iosSession.apiClient.GET('/api/v1/push/notifications/{id}', {
        params: { path: { id: taskRef } },
      }),
    );
    assert.equal(hydratedTask.reference, taskRef);
    assert.equal(hydratedTask.collapse_id, taskCollapseId);
    assert.equal(hydratedTask.resolved ?? false, false);
    assert.equal(hydratedTask.title, 'SECRET-TASK-TITLE-W4');

    const devicesAfterHydrate = requireData(await iosSession.apiClient.GET('/api/v1/push/devices'));
    const iosAfterHydrate = devicesAfterHydrate.items.find((d) => d.id === iosReg.device.id);
    const androidAfterHydrate = devicesAfterHydrate.items.find((d) => d.id === androidReg.device.id);
    assert.ok(iosAfterHydrate?.last_seen_at, 'Expected last_seen_at on iOS device');
    assert.ok(
      Date.parse(iosAfterHydrate.last_seen_at) > preHydrateLastSeenMs,
      `Expected GET /api/v1/push/notifications/{ref} to advance last_seen_at (${iosAfterHydrate.last_seen_at} > ${iosBeforeHydrate.last_seen_at})`,
    );
    assert.ok(iosAfterHydrate.last_push_at, 'Expected last_push_at stamped on iOS device');
    assert.ok(androidAfterHydrate?.last_push_at, 'Expected last_push_at stamped on Android device');

    // Verify POST /api/v1/push/notifications/status reports unresolved + badge = 2
    // (1 unread INBOX mail + 1 open due/overdue task) before dismissal.
    const statusBeforeDismiss = requireData(
      await iosSession.apiClient.POST('/api/v1/push/notifications/status', {
        body: { references: [mailRef, followUpRef, calendarRef, taskRef] },
      }),
    );
    assert.equal(statusBeforeDismiss.statuses[mailRef]?.resolved, false);
    assert.equal(statusBeforeDismiss.statuses[followUpRef]?.resolved, false);
    assert.equal(statusBeforeDismiss.statuses[calendarRef]?.resolved, false);
    assert.equal(statusBeforeDismiss.statuses[taskRef]?.resolved, false);
    assert.equal(
      statusBeforeDismiss.badge,
      2,
      'Expected badge = 2 (1 unread Inbox mail + 1 due open task) before dismissal',
    );

    // 6. Dismissal / read triggering Android `dismiss` and iOS `sweep`, then
    //    POST /api/v1/push/notifications/status returning resolved: true + badge: 0.
    const requestsBeforeMarkRead = await activeRelay.fakePush.requests();
    assert.equal(
      requestsBeforeMarkRead.some(
        (req) => req.service === 'apns' && (req.body as ApnsNotifyBody | undefined)?.op === 'sweep',
      ),
      false,
      'Expected zero iOS sweep pushes prior to marking mail read',
    );
    const markReadRequestCursor = requestsBeforeMarkRead.length;

    requireData(
      await iosSession.apiClient.POST('/api/v1/mail/messages/actions', {
        body: {
          action: 'mark_read',
          message_ids: [syncedMailMessage.id],
        },
      }),
    );

    const readDismissals = await pollUntil(
      'Android dismiss and iOS sweep after marking mail read',
      async () => {
        const reqs = (await activeRelay.fakePush.requests()).slice(markReadRequestCursor);
        const androidDismiss = reqs.find((req) => {
          if (req.service !== 'fcm' || req.device_token !== androidDeviceToken) {
            return false;
          }
          const body = req.body as FcmMessageBody | undefined;
          return (
            body?.message?.data?.op === 'dismiss' &&
            body.message.data.collapse_id === mailCollapseId
          );
        });
        const iosSweep = reqs.find((req) => {
          if (req.service !== 'apns' || req.device_token !== iosDeviceToken) {
            return false;
          }
          const body = req.body as ApnsNotifyBody | undefined;
          return body?.op === 'sweep';
        });
        return androidDismiss && iosSweep ? { androidDismiss, iosSweep } : null;
      },
      { signal: t.signal, diagnostics },
    );

    const dismissFcmBody = readDismissals.androidDismiss.body as FcmMessageBody;
    assert.equal(dismissFcmBody.message?.android?.priority, 'NORMAL');
    assert.equal(dismissFcmBody.message?.notification, undefined);
    assert.deepEqual(dismissFcmBody.message?.data, {
      op: 'dismiss',
      collapse_id: mailCollapseId,
    });

    const sweepApnsBody = readDismissals.iosSweep.body as ApnsNotifyBody;
    assert.equal(readDismissals.iosSweep.proto, 'HTTP/2.0');
    assert.equal(readDismissals.iosSweep.headers['apns-push-type'], 'background');
    assert.equal(readDismissals.iosSweep.headers['apns-priority'], '5');
    assert.equal(readDismissals.iosSweep.headers['apns-expiration'], '0');
    assert.equal(sweepApnsBody.aps?.['content-available'], 1);
    assert.equal(sweepApnsBody.aps?.badge, undefined);
    assert.equal(sweepApnsBody.reference, undefined);
    assert.equal(sweepApnsBody.collapse_id, undefined);
    assert.equal(sweepApnsBody.event_type, undefined);

    // Resolve the remaining three items (task, follow-up, calendar event) and verify
    // Android dismiss pushes + batch status returning resolved: true and badge: 0.
    requireData(
      await iosSession.apiClient.POST('/api/v1/tasks/{id}/complete', {
        params: { path: { id: task.id } },
      }),
    );
    requireData(
      await iosSession.apiClient.POST('/api/v1/mail/follow-ups/{id}/done', {
        params: { path: { id: followUp.id } },
      }),
    );
    const deleteCalRes = await iosSession.apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: calendarEvent.id },
        header: { 'If-Match': calendarEvent.etag },
      },
    });
    assert.equal(deleteCalRes.response.status, 204);

    await pollUntil(
      'Android dismiss pushes for task, follow-up, and calendar resolutions',
      async () => {
        const reqs = await activeRelay.fakePush.requests({
          service: 'fcm',
          deviceToken: androidDeviceToken,
        });
        const dismissedIds = new Set<string>();
        for (const req of reqs) {
          const data = (req.body as FcmMessageBody | undefined)?.message?.data;
          if (data?.op === 'dismiss' && data.collapse_id) {
            dismissedIds.add(data.collapse_id);
          }
        }
        return dismissedIds.has(taskCollapseId) &&
          dismissedIds.has(followUpCollapseId) &&
          dismissedIds.has(calendarCollapseId)
          ? true
          : null;
      },
      { signal: t.signal, diagnostics },
    );

    assertZeroWorkspaceContent(await activeRelay.fakePush.requests());

    const unknownRef = `prf_${randomBytes(18).toString('base64url')}`;
    const statusAfterDismiss = requireData(
      await iosSession.apiClient.POST('/api/v1/push/notifications/status', {
        body: {
          references: [mailRef, followUpRef, calendarRef, taskRef, unknownRef],
        },
      }),
    );
    assert.equal(statusAfterDismiss.statuses[mailRef]?.resolved, true);
    assert.equal(statusAfterDismiss.statuses[followUpRef]?.resolved, true);
    assert.equal(statusAfterDismiss.statuses[calendarRef]?.resolved, true);
    assert.equal(statusAfterDismiss.statuses[taskRef]?.resolved, true);
    assert.equal(statusAfterDismiss.statuses[unknownRef]?.resolved, true);
    assert.equal(statusAfterDismiss.badge, 0);

    // 7. Sign-out cascading deletion and Push Relay unregister for both devices.
    const revokeIosRes = await fetch(`${server.baseUrl}/api/v1/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: MOBILE_OAUTH_CLIENT_ID,
        token: iosSession.refreshToken,
      }).toString(),
    });
    assert.equal(revokeIosRes.status, 200);

    await pollUntil(
      'iOS device cascade deletion and Push Relay unregister',
      async () => {
        const devices = requireData(await androidSession.apiClient.GET('/api/v1/push/devices'));
        const instances = await activeRelay.listInstances();
        return devices.items.length === 1 &&
          devices.items[0]?.id === androidReg.device.id &&
          instances[0]?.active_devices === 1
          ? true
          : null;
      },
      { signal: t.signal, diagnostics },
    );

    const revokeAndroidRes = await fetch(`${server.baseUrl}/api/v1/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: MOBILE_OAUTH_CLIENT_ID,
        token: androidSession.refreshToken,
      }).toString(),
    });
    assert.equal(revokeAndroidRes.status, 200);

    await pollUntil(
      'Android device cascade deletion and Push Relay unregister',
      async () => {
        const devicesRes = await fetch(`${server.baseUrl}/api/v1/push/devices`, {
          headers: { Cookie: adminCookie },
        });
        assert.equal(devicesRes.status, 200);
        const devices = (await devicesRes.json()) as { items: unknown[] };
        const instances = await activeRelay.listInstances();
        return devices.items.length === 0 && instances[0]?.active_devices === 0 ? true : null;
      },
      { signal: t.signal, diagnostics },
    );

    // Confirm SQLite unregister outbox drained completely to 0 rows.
    const db = new DatabaseSync(path.join(server.dataDir, 'outpost.db'), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const row = db
        .prepare('SELECT COUNT(*) AS cnt FROM mobile_push_unregister_outbox')
        .get() as { cnt: number };
      assert.equal(row.cnt, 0, 'Expected mobile_push_unregister_outbox to be fully drained');
    } finally {
      db.close();
    }
  });
});
