import { createHash, createHmac } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test as base, type Browser, type BrowserContext, type BrowserContextOptions, type Locator, type Page } from '@playwright/test';
import type { components } from '../src/api/schema';
import { startFakeOIDC, type FakeOIDCProvider } from './fake-oidc';
import { startHTTPSProxy } from './tls';

const binary = fileURLToPath(new URL('../../outpost', import.meta.url));
const fakeMailBinary = fileURLToPath(new URL('../../outpost-fakemail', import.meta.url));
const pushRelayBinary = fileURLToPath(new URL('../../outpost-push-relay', import.meta.url));
const fakePushBinary = fileURLToPath(new URL('../../outpost-fakepush', import.meta.url));

export type PushRelayInstanceDiagnostic = {
  relay_instance_id: string;
  outpost_version: string;
  enrolled_at: string;
  last_seen_at: string;
  revoked: boolean;
  revoked_at?: string;
  revoked_reason?: string;
  has_contact_email: boolean;
  active_devices: number;
};

export type PushRelayServer = {
  relayURL: string;
  caFile: string;
  adminURL: string;
  fakePushControlURL: string;
  apnsURL: string;
  fcmURL: string;
  publishNotice: (id: string, text: string) => Promise<{ id: string; text: string; published_at: string }>;
  retireNotice: (id: string) => Promise<void>;
  revokeInstance: (relayInstanceID: string, reason?: string) => Promise<void>;
  unrevokeInstance: (relayInstanceID: string) => Promise<void>;
  listInstances: () => Promise<PushRelayInstanceDiagnostic[]>;
  fakePushRequests: (service?: 'apns' | 'fcm') => Promise<unknown[]>;
  resetFakePush: () => Promise<void>;
};

type DriveSeed = { email: string; password: string };

export type FakeMailServer = {
  imapAddr: string;
  imapHost: string;
  imapPort: number;
  controlURL: string;
  /** Plain SMTP on loopback, for an account's Local bridge outgoing server. */
  smtpHost: string;
  smtpPort: number;
  /** Plain POP3 on loopback, for a POP3 account's Local bridge incoming server. */
  pop3Host: string;
  pop3Port: number;
  username: string;
  password: string;
  /** What the fake SMTP server accepted, oldest first. `data` is the raw message. */
  smtpMessages: () => Promise<{ username: string; from: string; to: string[]; data: string }[]>;
  addAccount: (username: string, password: string, mailboxes?: string[]) => Promise<void>;
  /** Changes the password the account accepts, as a User changing it at the provider would. */
  setPassword: (username: string, password: string) => Promise<void>;
  deliverMessage: (input: {
    username?: string;
    mailbox?: string;
    from?: string;
    to?: string[];
    subject: string;
    body: string;
    raw?: string;
    flags?: string[];
    headers?: Record<string, string>;
    /** RFC 3339 time for the Date header and the IMAP arrival time. */
    date?: string;
  }) => Promise<{ uid: number }>;
  messageFlags: (uid: number, options?: { username?: string; mailbox?: string }) => Promise<{ uid: number; flags: string[] }>;
  /** Creates a mailbox, with optional SPECIAL-USE attributes such as '\\Archive'. */
  createMailbox: (name: string, options?: { username?: string; specialUse?: string[] }) => Promise<void>;
  /** Delivers a message to the account's POP3 maildrop, which is separate from its IMAP mailboxes. */
  deliverPOP3: (input: {
    username?: string;
    from?: string;
    to?: string[];
    subject: string;
    body: string;
    headers?: Record<string, string>;
    date?: string;
  }) => Promise<{ uidl: string }>;
  /** What is still on the POP3 server, oldest first. */
  pop3Messages: (username?: string) => Promise<{ uidl: string; subject: string }[]>;
};

export const admin = { email: 'admin@example.test', password: 'outpost smoke admin password' };
export const regularUser = { email: 'user@example.test', password: 'outpost smoke user password' };

export const test = base.extend<{
  origin: string; httpsProxy: boolean; dataDir: string; driveSeed: DriveSeed | null; preSeedAdmin: boolean;
  extraEnv: Record<string, string> | null;
  extraAllowedOrigins: string[] | null;
  driveArchiveMaxEntries: number | null; managedStorageSlug: string | null;
  driveMaxSimpleUploadBytes: number | null; driveTUSChunkBytes: number | null;
  fakeMailSMTPMaxMessageBytes: number | null; fakeMailSMTPAllowNoAuth: boolean; fakeMail: FakeMailServer;
  oidcProvider: boolean; idp: FakeOIDCProvider | null;
  pushRelayEnabled: boolean; pushRelay: PushRelayServer | null;
}>({
  launchOptions: [async ({ launchOptions }, use) => {
    const spkiHash = process.env.OUTPOST_E2E_TLS_SPKI_HASH?.trim();
    const args = spkiHash
      ? [...(launchOptions.args ?? []), `--ignore-certificate-errors-spki-list=${spkiHash}`]
      : launchOptions.args;
    await use({ ...launchOptions, ...(args ? { args } : {}) });
  }, { scope: 'worker' }],
  /** Serves the test Instance behind a local HTTPS proxy. Set `false` only for plain-HTTP-specific tests. */
  httpsProxy: [true, { option: true }],
  /** Starts a fake OpenID provider, `idp`, that the Instance trusts. */
  oidcProvider: [false, { option: true }],
  /** Starts a loopback `outpost-fakepush` + `outpost-push-relay` pair and wires `OUTPOST_MOBILE_PUSH_RELAY_*`. */
  pushRelayEnabled: [false, { option: true }],
  driveSeed: [null, { option: true }],
  preSeedAdmin: [false, { option: true }],
  extraEnv: [null, { option: true }],
  /** Additional origins allowed to be intercepted by `page.route` without failing the external-request guard. */
  extraAllowedOrigins: [null, { option: true }],
  driveArchiveMaxEntries: [null, { option: true }],
  managedStorageSlug: [null, { option: true }],
  driveMaxSimpleUploadBytes: [null, { option: true }],
  driveTUSChunkBytes: [null, { option: true }],
  fakeMailSMTPMaxMessageBytes: [null, { option: true }],
  fakeMailSMTPAllowNoAuth: [false, { option: true }],
  dataDir: async ({}, use) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'outpost-smoke-'));
    try {
      await use(dataDir);
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  },
  idp: async ({ oidcProvider, dataDir }, use) => {
    if (!oidcProvider) return use(null);
    const provider = await startFakeOIDC(dataDir);
    try {
      await use(provider);
    } finally {
      await provider.close();
    }
  },
  pushRelay: async ({ pushRelayEnabled }, use, testInfo) => {
    if (!pushRelayEnabled) return use(null);
    const relayDir = await mkdtemp(join(tmpdir(), 'outpost-push-relay-'));
    const fakePush = spawn(fakePushBinary, ['-artifacts-dir', join(relayDir, 'fakepush')], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let fakePushLogs = '';
    let fakePushReady: {
      apns_url: string;
      apns_sandbox_url: string;
      fcm_url: string;
      control_url: string;
      ca_file: string;
      apns_key_file: string;
      apns_team_id: string;
      apns_key_id: string;
      fcm_credentials_file: string;
      fcm_project_id: string;
    } | undefined;
    const fakePushClosed = new Promise<void>((resolve) => fakePush.once('close', () => resolve()));
    fakePush.on('error', (error) => { fakePushLogs += error.message + '\n'; });
    fakePush.stderr.on('data', (data) => { fakePushLogs += String(data); });
    const fakePushStdout = createInterface({ input: fakePush.stdout });
    fakePushStdout.on('line', (line) => {
      fakePushLogs += line + '\n';
      if (!line.startsWith('{')) return;
      const entry = JSON.parse(line);
      if (entry.msg === 'listening') fakePushReady = entry;
    });

    let relayChild: ReturnType<typeof spawn> | undefined;
    let relayClosed: Promise<void> | undefined;
    let relayStdout: ReturnType<typeof createInterface> | undefined;
    let relayLogs = '';

    try {
      await expect.poll(async () => {
        if (fakePushReady) {
          try {
            const response = await fetch(fakePushReady.control_url + '/readyz', { signal: AbortSignal.timeout(1_000) });
            if (response.ok) return 'ready';
          } catch {
            // Socket can bind briefly before serving requests.
          }
        }
        return fakePush.exitCode === null && fakePush.signalCode === null ? 'starting' : 'exited';
      }, { message: 'outpost-fakepush becomes ready (build it with make build-binary)', timeout: 10_000, intervals: [15, 25, 50, 100] })
        .toBe('ready');

      const fp = fakePushReady!;
      const relayCAOut = join(relayDir, 'relay-ca.pem');
      relayChild = spawn(pushRelayBinary, [
        'serve',
        '-listen', '127.0.0.1:0',
        '-db', join(relayDir, 'push-relay.db'),
        '-admin-listen', '127.0.0.1:0',
        '-tls-self-signed',
        '-tls-ca-out', relayCAOut,
        '-prune-interval', '0',
        '-upstream-ca-file', fp.ca_file,
        '-apns-key-file', fp.apns_key_file,
        '-apns-team-id', fp.apns_team_id,
        '-apns-key-id', fp.apns_key_id,
        '-apns-bundle-ids', 'com.tumbleweedlabs.outpost,com.tumbleweedlabs.outpost.dev',
        '-apns-production-url', fp.apns_url,
        '-apns-development-url', fp.apns_sandbox_url,
        '-fcm-credentials-file', fp.fcm_credentials_file,
        '-fcm-project-id', fp.fcm_project_id,
        '-fcm-package-ids', 'com.tumbleweedlabs.outpost,com.tumbleweedlabs.outpost.dev',
        '-fcm-endpoint', fp.fcm_url,
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let relayReady: {
        url: string;
        ca_file: string;
        admin_url: string;
      } | undefined;
      relayClosed = new Promise<void>((resolve) => relayChild!.once('close', () => resolve()));
      relayChild.on('error', (error) => { relayLogs += error.message + '\n'; });
      relayChild.stderr?.on('data', (data) => { relayLogs += String(data); });
      relayStdout = createInterface({ input: relayChild.stdout! });
      relayStdout.on('line', (line) => {
        relayLogs += line + '\n';
        if (!line.startsWith('{')) return;
        const entry = JSON.parse(line);
        if (entry.msg === 'listening') relayReady = entry;
      });

      await expect.poll(async () => {
        if (relayReady?.admin_url) {
          try {
            const response = await fetch(relayReady.admin_url + '/readyz', { signal: AbortSignal.timeout(1_000) });
            if (response.ok) return 'ready';
          } catch {
            // Socket can bind briefly before serving requests.
          }
        }
        return relayChild!.exitCode === null && relayChild!.signalCode === null ? 'starting' : 'exited';
      }, { message: 'outpost-push-relay becomes ready (build it with make build-binary)', timeout: 10_000, intervals: [15, 25, 50, 100] })
        .toBe('ready');

      const info = relayReady!;
      const server: PushRelayServer = {
        relayURL: info.url,
        caFile: info.ca_file || relayCAOut,
        adminURL: info.admin_url,
        fakePushControlURL: fp.control_url,
        apnsURL: fp.apns_url,
        fcmURL: fp.fcm_url,
        async publishNotice(id, text) {
          const response = await fetch(info.admin_url + '/admin/v1/notices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, text }),
          });
          if (!response.ok) {
            throw new Error(`pushRelay publishNotice failed (${response.status}): ${await response.text()}`);
          }
          return response.json() as Promise<{ id: string; text: string; published_at: string }>;
        },
        async retireNotice(id) {
          const response = await fetch(`${info.admin_url}/admin/v1/notices/${encodeURIComponent(id)}/retire`, {
            method: 'POST',
          });
          if (!response.ok) {
            throw new Error(`pushRelay retireNotice failed (${response.status}): ${await response.text()}`);
          }
        },
        async revokeInstance(relayInstanceID, reason) {
          const response = await fetch(`${info.admin_url}/admin/v1/instances/${encodeURIComponent(relayInstanceID)}/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(reason ? { reason } : {}),
          });
          if (!response.ok) {
            throw new Error(`pushRelay revokeInstance failed (${response.status}): ${await response.text()}`);
          }
        },
        async unrevokeInstance(relayInstanceID) {
          const response = await fetch(`${info.admin_url}/admin/v1/instances/${encodeURIComponent(relayInstanceID)}/unrevoke`, {
            method: 'POST',
          });
          if (!response.ok) {
            throw new Error(`pushRelay unrevokeInstance failed (${response.status}): ${await response.text()}`);
          }
        },
        async listInstances() {
          const response = await fetch(info.admin_url + '/admin/v1/instances');
          if (!response.ok) {
            throw new Error(`pushRelay listInstances failed (${response.status}): ${await response.text()}`);
          }
          const body = await response.json() as { instances?: PushRelayInstanceDiagnostic[] };
          return body.instances ?? [];
        },
        async fakePushRequests(service) {
          const query = service ? '?' + new URLSearchParams({ service }).toString() : '';
          const response = await fetch(fp.control_url + '/requests' + query);
          if (!response.ok) {
            throw new Error(`fakePush requests failed (${response.status}): ${await response.text()}`);
          }
          const body = await response.json() as { requests?: unknown[] };
          return body.requests ?? [];
        },
        async resetFakePush() {
          const response = await fetch(fp.control_url + '/reset', { method: 'POST' });
          if (!response.ok) {
            throw new Error(`fakePush reset failed (${response.status}): ${await response.text()}`);
          }
        },
      };
      await use(server);
    } finally {
      const stopProcess = async (proc: ReturnType<typeof spawn> | undefined, closed: Promise<void> | undefined) => {
        if (!proc || !closed) return;
        proc.kill('SIGTERM');
        const timeout = new AbortController();
        try {
          const stopped = await Promise.race([
            closed.then(() => true),
            setTimeout(5_000, false, { signal: timeout.signal }),
          ]);
          if (!stopped) {
            proc.kill('SIGKILL');
            await closed;
          }
        } finally {
          timeout.abort();
        }
      };
      try {
        await Promise.all([
          stopProcess(relayChild, relayClosed),
          stopProcess(fakePush, fakePushClosed),
        ]);
      } finally {
        relayStdout?.close();
        fakePushStdout.close();
        if (testInfo.status !== testInfo.expectedStatus) {
          await testInfo.attach('push-relay.log', { body: relayLogs, contentType: 'text/plain' });
          await testInfo.attach('fakepush.log', { body: fakePushLogs, contentType: 'text/plain' });
        }
        await rm(relayDir, { force: true, recursive: true });
      }
    }
  },
  origin: async ({ httpsProxy, dataDir, driveSeed, preSeedAdmin, extraEnv, driveArchiveMaxEntries, managedStorageSlug, driveMaxSimpleUploadBytes, driveTUSChunkBytes, idp, pushRelay }, use, testInfo) => {
    const proxy = httpsProxy ? await startHTTPSProxy() : null;
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OUTPOST_')));
      const instanceEnv = {
        ...env,
        OUTPOST_DATA_DIR: dataDir,
        OUTPOST_LISTEN_ADDR: '127.0.0.1:0',
        OUTPOST_PUBLIC_URL: proxy ? proxy.origin : 'http://127.0.0.1',
        OUTPOST_LOG_FORMAT: 'json',
        ...(proxy ? { OUTPOST_TRUSTED_PROXIES: '127.0.0.1/32' } : {}),
      };
      let seededSession: PreSeededSession | undefined;
      if (driveSeed) {
        seededSession = await copyOrBuildDriveSeed(dataDir, instanceEnv, driveSeed);
      } else if (process.env.OUTPOST_E2E_TEMPLATES_DIR) {
        if (preSeedAdmin && !idp && !managedStorageSlug) {
          await cp(join(process.env.OUTPOST_E2E_TEMPLATES_DIR, 'admin'), dataDir, { recursive: true });
          const raw = await readFile(join(process.env.OUTPOST_E2E_TEMPLATES_DIR, 'admin.session.json'), 'utf8');
          const parsed = JSON.parse(raw) as { cookie: string; body: unknown };
          seededSession = { kind: 'setup', email: admin.email, password: admin.password, cookie: parsed.cookie, body: parsed.body };
        } else {
          await cp(join(process.env.OUTPOST_E2E_TEMPLATES_DIR, 'empty'), dataDir, { recursive: true });
        }
      }
      const child = spawn(binary, ['serve'], {
        cwd: dataDir,
        env: {
          ...instanceEnv,
          ...(driveArchiveMaxEntries === null ? {} : { OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES: String(driveArchiveMaxEntries) }),
          ...(managedStorageSlug ? { OUTPOST_WORKSPACE_LOCAL_ROOTS: JSON.stringify({ [managedStorageSlug]: '' }) } : {}),
          ...(driveMaxSimpleUploadBytes === null ? {} : { OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES: String(driveMaxSimpleUploadBytes) }),
          ...(driveTUSChunkBytes === null ? {} : { OUTPOST_DRIVE_TUS_CHUNK_BYTES: String(driveTUSChunkBytes) }),
          ...(pushRelay ? {
            OUTPOST_MOBILE_PUSH_RELAY_URL: pushRelay.relayURL,
            OUTPOST_MOBILE_PUSH_RELAY_CA_FILE: pushRelay.caFile,
          } : {}),
          ...(extraEnv ?? {}),
          // Go on Linux reads trusted roots from here, so the Instance trusts the fake provider.
          ...(idp ? { SSL_CERT_FILE: idp.certPath } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let logs = '';
      let origin: string | undefined;
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      child.on('error', (error) => { logs += error.message + '\n'; });
      child.stderr.on('data', (data) => { logs += String(data); });
      const stdout = createInterface({ input: child.stdout });
      stdout.on('line', (line) => {
        logs += line + '\n';
        // Let the OS assign the port while the binary binds. No port reservation
        // gap, fixed port, or possibility of reusing a running developer server.
        if (!line.startsWith('{')) return;
        const entry = JSON.parse(line);
        if (entry.msg === 'listening') origin = 'http://' + entry.addr;
      });

      try {
        await expect.poll(async () => {
          if (origin) {
            try {
              const response = await fetch(origin + '/readyz', { signal: AbortSignal.timeout(1_000) });
              if (response.ok) return 'ready';
            } catch {
              // The socket can be bound before the server starts accepting.
            }
          }
          return child.exitCode === null && child.signalCode === null ? 'starting' : 'exited';
        }, { message: 'Compiled Outpost becomes ready (build it with make build)', timeout: 10_000, intervals: [15, 25, 50, 100] })
          .toBe('ready');
        const exposedOrigin = proxy ? proxy.origin : origin!;
        if (proxy) proxy.setUpstream(origin!);
        if (seededSession) preSeededSessions.set(exposedOrigin, seededSession);
        try {
          await use(exposedOrigin);
        } finally {
          preSeededSessions.delete(exposedOrigin);
        }
      } finally {
        try {
          child.kill('SIGTERM');
          const timeout = new AbortController();
          try {
            const stopped = await Promise.race([
              closed.then(() => true),
              setTimeout(13_000, false, { signal: timeout.signal }),
            ]);
            if (!stopped) {
              child.kill('SIGKILL');
              await closed;
              throw new Error('Outpost did not exit before its shutdown deadline');
            }
          } finally {
            timeout.abort();
          }
        } finally {
          stdout.close();
          if (testInfo.status !== testInfo.expectedStatus) {
            await testInfo.attach('outpost.log', { body: logs, contentType: 'text/plain' });
          }
        }
      }
    } finally {
      await proxy?.close();
    }
  },

  baseURL: async ({ origin }, use) => {
    await use(origin);
  },

  context: async ({ context, origin, extraAllowedOrigins }, use) => {
    const externalRequests = await blockExternalRequests(context, origin, extraAllowedOrigins ?? []);
    await use(context);
    expect(externalRequests, 'Browser requests must stay on the Outpost origin').toEqual([]);
  },

  fakeMail: async ({ fakeMailSMTPMaxMessageBytes, fakeMailSMTPAllowNoAuth }, use, testInfo) => {
    const defaultUsername = 'alice@example.test';
    const defaultPassword = 'test-app-password';
    const sizeArgs = fakeMailSMTPMaxMessageBytes === null ? [] : ['-smtp-max-message-bytes', String(fakeMailSMTPMaxMessageBytes)];
    const authArgs = fakeMailSMTPAllowNoAuth ? ['-smtp-allow-no-auth'] : [];
    const child = spawn(fakeMailBinary, ['-user', defaultUsername, '-password', defaultPassword, ...sizeArgs, ...authArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    let ready: {
      imap_addr: string; imap_host: string; imap_port: number; smtp_host: string; smtp_port: number;
      pop3_host: string; pop3_port: number; control_url: string;
    } | undefined;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.on('error', (error) => { logs += error.message + '\n'; });
    child.stderr.on('data', (data) => { logs += String(data); });
    const stdout = createInterface({ input: child.stdout });
    stdout.on('line', (line) => {
      logs += line + '\n';
      if (!line.startsWith('{')) return;
      const entry = JSON.parse(line);
      if (entry.msg === 'listening') ready = entry;
    });

    try {
      await expect.poll(async () => {
        if (ready) {
          try {
            const response = await fetch(ready.control_url + '/readyz', { signal: AbortSignal.timeout(1_000) });
            if (response.ok) return 'ready';
          } catch {
            // Socket can bind briefly before serving requests.
          }
        }
        return child.exitCode === null && child.signalCode === null ? 'starting' : 'exited';
      }, { message: 'outpost-fakemail becomes ready (build it with make build-binary)', timeout: 10_000, intervals: [15, 25, 50, 100] })
        .toBe('ready');

      const info = ready!;
      const server: FakeMailServer = {
        imapAddr: info.imap_addr,
        imapHost: info.imap_host,
        imapPort: info.imap_port,
        controlURL: info.control_url,
        smtpHost: info.smtp_host,
        smtpPort: info.smtp_port,
        pop3Host: info.pop3_host,
        pop3Port: info.pop3_port,
        username: defaultUsername,
        password: defaultPassword,
        async smtpMessages() {
          const response = await fetch(info.control_url + '/smtp/messages');
          if (!response.ok) {
            throw new Error(`fakemail smtpMessages failed (${response.status}): ${await response.text()}`);
          }
          const body = await response.json() as { messages: { username: string; from: string; to: string[]; data: string }[] };
          return body.messages;
        },
        async addAccount(username, password, mailboxes = []) {
          const response = await fetch(info.control_url + '/accounts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password, mailboxes }),
          });
          if (!response.ok) {
            throw new Error(`fakemail addAccount failed (${response.status}): ${await response.text()}`);
          }
        },
        async setPassword(username, password) {
          const response = await fetch(info.control_url + '/accounts/password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
          });
          if (!response.ok) {
            throw new Error(`fakemail setPassword failed (${response.status}): ${await response.text()}`);
          }
        },
        async deliverMessage(input) {
          const response = await fetch(info.control_url + '/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: input.username ?? defaultUsername,
              mailbox: input.mailbox ?? 'INBOX',
              from: input.from,
              to: input.to,
              subject: input.subject,
              body: input.body,
              raw: input.raw,
              flags: input.flags,
              headers: input.headers,
              date: input.date,
            }),
          });
          if (!response.ok) {
            throw new Error(`fakemail deliverMessage failed (${response.status}): ${await response.text()}`);
          }
          return response.json() as Promise<{ uid: number }>;
        },
        async messageFlags(uid, options) {
          const params = new URLSearchParams({
            username: options?.username ?? defaultUsername,
            mailbox: options?.mailbox ?? 'INBOX',
            uid: String(uid),
          });
          const response = await fetch(info.control_url + '/messages?' + params.toString());
          if (!response.ok) {
            throw new Error(`fakemail messageFlags failed (${response.status}): ${await response.text()}`);
          }
          return response.json() as Promise<{ uid: number; flags: string[] }>;
        },
        async createMailbox(name, options) {
          const response = await fetch(info.control_url + '/mailboxes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: options?.username ?? defaultUsername,
              name,
              special_use: options?.specialUse ?? [],
            }),
          });
          if (!response.ok) {
            throw new Error(`fakemail createMailbox failed (${response.status}): ${await response.text()}`);
          }
        },
        async deliverPOP3(input) {
          const response = await fetch(info.control_url + '/pop3/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...input, username: input.username ?? defaultUsername }),
          });
          if (!response.ok) {
            throw new Error(`fakemail deliverPOP3 failed (${response.status}): ${await response.text()}`);
          }
          return response.json() as Promise<{ uidl: string }>;
        },
        async pop3Messages(username = defaultUsername) {
          const response = await fetch(info.control_url + '/pop3/messages?' + new URLSearchParams({ username }).toString());
          if (!response.ok) {
            throw new Error(`fakemail pop3Messages failed (${response.status}): ${await response.text()}`);
          }
          const body = await response.json() as { messages: { uidl: string; subject: string }[] };
          return body.messages;
        },
      };
      await use(server);
    } finally {
      try {
        child.kill('SIGTERM');
        const timeout = new AbortController();
        try {
          const stopped = await Promise.race([
            closed.then(() => true),
            setTimeout(5_000, false, { signal: timeout.signal }),
          ]);
          if (!stopped) {
            child.kill('SIGKILL');
            await closed;
          }
        } finally {
          timeout.abort();
        }
      } finally {
        stdout.close();
        if (testInfo.status !== testInfo.expectedStatus) {
          await testInfo.attach('fakemail.log', { body: logs, contentType: 'text/plain' });
        }
      }
    }
  },
});

/**
 * Creates a secondary browser context with `ignoreHTTPSErrors: true` enabled
 * for the shared local HTTPS test proxy.
 */
export function newTestContext(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  return browser.newContext({ ignoreHTTPSErrors: true, ...options });
}

export { expect };

async function populateDriveSeedFiles(dataDir: string, instanceEnv: Record<string, string>, driveSeed: DriveSeed) {
  await promisify(execFile)(binary, ['bootstrap', '--username', 'drive-smoke'], {
    cwd: dataDir,
    env: {
      ...instanceEnv,
      OUTPOST_DATA_DIR: dataDir,
      OUTPOST_BOOTSTRAP_ADMIN_EMAIL: driveSeed.email,
      OUTPOST_BOOTSTRAP_ADMIN_PASSWORD: driveSeed.password,
    },
  });
  const reports = join(dataDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
  await mkdir(reports, { recursive: true });
  await writeFile(join(reports, 'Budget [draft].txt'), 'Existing test file');
  await writeFile(join(reports, 'Summary.txt'), 'Second existing test file');
  await writeFile(join(reports, '.hidden.txt'), 'Hidden test file');
  await mkdir(join(reports, '.Project'));
  await writeFile(join(reports, '.Project', 'draft.txt'), 'Hidden descendant');
  await writeFile(join(reports, '.DS_Store'), 'Ignore even when showing hidden files');
  const workspace = join(dataDir, 'storage', 'users', 'drive-smoke');
  await Promise.all(['Photos', 'Music', 'Videos'].map((folder) => mkdir(join(workspace, folder))));
  await writeFile(join(workspace, 'Photos', 'Photo.txt'), 'Photo fixture');
  await mkdir(join(workspace, 'Photos', 'Albums'));
  await writeFile(join(workspace, 'Photos', 'Albums', 'Album.txt'), 'Album fixture');
  await writeFile(join(workspace, 'Videos', 'Video.txt'), 'Video fixture');
}

type PreSeededSession = {
  kind: 'setup' | 'login';
  email: string;
  password: string;
  cookie: string;
  body: unknown;
};

const preSeededSessions = new Map<string, PreSeededSession>();

async function captureLoginSession(dir: string, instanceEnv: Record<string, string>, driveSeed: DriveSeed): Promise<{ cookie: string; body: unknown }> {
  const warmupProxy = await startHTTPSProxy();
  const child = spawn(binary, ['serve'], {
    cwd: dir,
    env: {
      ...instanceEnv,
      OUTPOST_DATA_DIR: dir,
      OUTPOST_LISTEN_ADDR: '127.0.0.1:0',
      OUTPOST_PUBLIC_URL: warmupProxy.origin,
      OUTPOST_TRUSTED_PROXIES: '127.0.0.1/32',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let resolveListening!: (upstream: string) => void;
  const listeningPromise = new Promise<string>((resolve) => {
    resolveListening = resolve;
  });
  child.stderr.on('data', (d) => { logs += String(d); });
  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => {
    logs += line + '\n';
    if (!line.startsWith('{')) return;
    try {
      const entry = JSON.parse(line) as { msg?: string; addr?: string };
      if (entry.msg === 'listening' && entry.addr) {
        resolveListening('http://' + entry.addr);
      }
    } catch {
      // ignore
    }
  });
  try {
    const upstreamOrigin = await Promise.race([
      listeningPromise,
      closed.then(() => {
        throw new Error(`outpost serve exited early during driveSeed session warm-up:\n${logs}`);
      }),
    ]);
    warmupProxy.setUpstream(upstreamOrigin);
    for (;;) {
      try {
        if ((await fetch(warmupProxy.origin + '/readyz')).ok) break;
      } catch {
        // Socket can bind briefly before HTTP handlers accept requests.
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`outpost serve exited early during driveSeed session warm-up:\n${logs}`);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const resp = await fetch(warmupProxy.origin + '/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: warmupProxy.origin },
      body: JSON.stringify({ identifier: driveSeed.email, password: driveSeed.password }),
    });
    if (!resp.ok) throw new Error(`driveSeed session login failed (${resp.status}): ${await resp.text()}`);
    const cookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
    let cookie = '';
    for (const h of cookies) {
      const m = /^(?:__Host-)?outpost_session=([^;]+)/.exec(h);
      if (m?.[1]) { cookie = m[1]; break; }
    }
    if (!cookie) throw new Error('driveSeed session login returned no session cookie');
    return { cookie, body: await resp.json() };
  } finally {
    try {
      child.kill('SIGTERM');
      const stopped = await Promise.race([closed.then(() => true), setTimeout(10_000, false)]);
      if (!stopped) {
        child.kill('SIGKILL');
        await closed;
      }
      stdout.close();
    } finally {
      await warmupProxy.close();
    }
  }
}

async function copyOrBuildDriveSeed(dataDir: string, instanceEnv: Record<string, string>, driveSeed: DriveSeed): Promise<PreSeededSession | undefined> {
  const templatesDir = process.env.OUTPOST_E2E_TEMPLATES_DIR;
  if (!templatesDir) {
    await populateDriveSeedFiles(dataDir, instanceEnv, driveSeed);
    return undefined;
  }
  const key = createHash('sha256').update(`${driveSeed.email}\0${driveSeed.password}`).digest('hex').slice(0, 16);
  const cachedDir = join(templatesDir, `drive-seed-${key}`);
  const cachedSessionPath = join(templatesDir, `drive-seed-${key}.session.json`);
  const loadCached = async (): Promise<PreSeededSession> => {
    await cp(cachedDir, dataDir, { recursive: true });
    const parsed = JSON.parse(await readFile(cachedSessionPath, 'utf8')) as { cookie: string; body: unknown };
    return { kind: 'login', email: driveSeed.email, password: driveSeed.password, cookie: parsed.cookie, body: parsed.body };
  };
  try {
    await stat(cachedSessionPath);
    return await loadCached();
  } catch {
    // Build once atomically for this credential pair and share across workers.
  }
  const staging = await mkdtemp(join(templatesDir, `staging-${key}-`));
  try {
    await cp(join(templatesDir, 'empty'), staging, { recursive: true });
    await populateDriveSeedFiles(staging, instanceEnv, driveSeed);
    const session = await captureLoginSession(staging, instanceEnv, driveSeed);
    const stagingSession = `${cachedSessionPath}.${process.pid}.${Date.now()}`;
    await writeFile(stagingSession, JSON.stringify(session));
    try {
      await rename(staging, cachedDir);
      await rename(stagingSession, cachedSessionPath);
    } catch {
      // Another worker won the race; discard our staging dir and copy theirs.
      await rm(staging, { force: true, recursive: true });
      await rm(stagingSession, { force: true });
      // Wait briefly if winner is still renaming the session file.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try { await stat(cachedSessionPath); break; } catch { await setTimeout(15); }
      }
    }
    return await loadCached();
  } catch (err) {
    await rm(staging, { force: true, recursive: true });
    throw err;
  }
}

export async function blockExternalRequests(context: BrowserContext, origin: string, allowedOrigins: readonly string[] = []) {
  const externalRequests: string[] = [];
  const parsedOrigin = new URL(origin);
  const allowed = new Set([origin, ...allowedOrigins]);
  // Playwright routes the first request of a redirect chain only.
  context.on('request', (request) => {
    const url = new URL(request.url());
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !allowed.has(url.origin)) {
      externalRequests.push(url.origin);
    }
  });
  // Use a RegExp so Chromium's network service skips same-origin requests in
  // C++ instead of round-tripping every JS/CSS/API fetch into Node.js.
  const escapedOrigin = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const externalPattern = new RegExp(`^https?://(?!${parsedOrigin.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$))`, 'i');
  const wrongSchemeSameHost = new RegExp(`^(?!${escapedOrigin}(?:/|$))https?://${parsedOrigin.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`, 'i');
  await context.route(externalPattern, (route) => route.abort());
  await context.route(wrongSchemeSameHost, (route) => route.abort());
  return externalRequests;
}

export async function post<Result = unknown>(context: BrowserContext, origin: string, path: string, data?: object): Promise<Result> {
  const seeded = preSeededSessions.get(origin);
  if (seeded && data) {
    const rec = data as Record<string, unknown>;
    const keys = Object.keys(rec);
    const matchesSetup = seeded.kind === 'setup' && path === '/auth/setup'
      && keys.length === 2 && rec.email === seeded.email && rec.password === seeded.password;
    const matchesLogin = seeded.kind === 'login' && path === '/auth/login'
      && keys.length === 2 && rec.identifier === seeded.email && rec.password === seeded.password;
    if (matchesSetup || matchesLogin) {
      const existing = await context.cookies(origin);
      const isHTTPS = origin.startsWith('https:');
      const cookieName = isHTTPS ? '__Host-outpost_session' : 'outpost_session';
      if (!existing.some((c) => c.name === cookieName || c.name === 'outpost_session')) {
        preSeededSessions.delete(origin);
        await context.addCookies([{
          name: cookieName,
          value: seeded.cookie,
          url: origin,
          httpOnly: true,
          sameSite: 'Lax',
          secure: isHTTPS,
        }]);
        return structuredClone(seeded.body) as Result;
      }
    }
  }
  const response = await context.request.post(origin + '/api/v1' + path, {
    data,
    headers: { Origin: origin },
    maxRedirects: 0,
  });
  await expect(response).toBeOK();
  return response.json();
}

/** Connects an IMAP Mail Account against fakeMail through the real Local bridge option via REST. */
export async function connectLocalBridgeMailAccount(
  context: BrowserContext,
  origin: string,
  fakeMail: FakeMailServer,
  overrides: Partial<{
    name: string;
    email: string;
    color: string;
    username: string;
    password: string;
    smtp_host: string;
    smtp_port: number;
    smtp_security: 'tls' | 'starttls' | 'local_bridge';
  }> = {},
) {
  return post<components['schemas']['MailAccountResource']>(context, origin, '/mail/accounts', {
    name: overrides.name ?? 'Personal',
    email: overrides.email ?? fakeMail.username,
    color: overrides.color ?? '#3b82f6',
    provider: 'generic',
    imap_host: fakeMail.imapHost,
    imap_port: fakeMail.imapPort,
    imap_security: 'local_bridge',
    imap_username: overrides.username ?? fakeMail.username,
    imap_password: overrides.password ?? fakeMail.password,
    ...(overrides.smtp_host
      ? {
          smtp_host: overrides.smtp_host,
          smtp_port: overrides.smtp_port ?? 1025,
          smtp_security: overrides.smtp_security ?? 'local_bridge',
        }
      : {}),
  });
}

/** Changes the signed-in User's preferences with a plain PATCH. */
export async function setPreferences(context: BrowserContext, origin: string, prefs: Record<string, unknown>) {
  const response = await context.request.patch(origin + '/api/v1/me/preferences', {
    data: prefs,
    headers: { Origin: origin },
  });
  await expect(response).toBeOK();
}

/** Ages every session's step-up timestamp past the 15-minute window so sensitive actions prompt for re-authentication. */
export function expireStepUp(dataDir: string) {
  const database = new DatabaseSync(join(dataDir, 'outpost.db'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database.prepare('UPDATE sessions SET step_up_at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
  } finally {
    database.close();
  }
}

/** An RFC 3339 time, to the second, the given number of hours ago. */
export function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * Sets the admin up with a Mail Account on fakeMail that sends through the
 * fake SMTP server, then sets the Undo send delay: 0 by default, so sends
 * leave at once, or null to keep the server's default.
 */
export async function connectSendingAccount(
  context: BrowserContext,
  origin: string,
  fakeMail: FakeMailServer,
  { undoSendSeconds = 0 }: { undoSendSeconds?: number | null } = {},
) {
  await post(context, origin, '/auth/setup', admin);
  const account = await connectLocalBridgeMailAccount(context, origin, fakeMail, {
    name: 'Personal',
    smtp_host: fakeMail.smtpHost,
    smtp_port: fakeMail.smtpPort,
    smtp_security: 'local_bridge',
  });
  if (undoSendSeconds !== null) {
    const prefs = await context.request.get(origin + '/api/v1/me/preferences');
    await expect(await context.request.patch(origin + '/api/v1/me/preferences', {
      headers: { Origin: origin, 'If-Match': prefs.headers().etag! },
      data: { mail_undo_send_seconds: undoSendSeconds },
    })).toBeOK();
  }
  return account;
}

/** The chips of a composer's To, Cc or Bcc field. */
export function composeRecipients(page: Page, field: 'To' | 'Cc' | 'Bcc') {
  return page.getByTestId('compose-sheet').getByRole('list', { name: `${field} recipients`, exact: true });
}

/** Types an address into a composer's recipient field and waits for its chip. */
export async function addRecipient(sheet: Locator, address: string, field: 'To' | 'Cc' | 'Bcc' = 'To') {
  const input = sheet.getByLabel(field, { exact: true });
  await input.fill(address);
  await input.press('Enter');
  await expect(sheet.getByRole('list', { name: `${field} recipients`, exact: true })).toContainText(address);
}

/** Samira's raw "Race kit" message, with each attachment as a base64 part. */
export function raceKitMessage(attachments: { name: string; type: string; data: Buffer }[], messageID: string) {
  const parts = attachments.map(({ name, type, data }) => [
    '--mix',
    `Content-Type: ${type}`,
    `Content-Disposition: attachment; filename="${name}"`,
    'Content-Transfer-Encoding: base64',
    '',
    data.toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n'));
  return [
    'From: Samira <samira@studio.example>',
    'To: alice@example.test',
    'Subject: Race kit',
    `Message-ID: <${messageID}>`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Everything for Saturday is attached.',
    ...parts,
    '--mix--',
    '',
  ].join('\r\n');
}

export async function profile(page: Page) {
  const response = await page.request.get('/api/v1/me');
  await expect(response).toBeOK();
  return response.json() as Promise<components['schemas']['UserProfileResponse']>;
}

/**
 * Opens the User menu at the top right of the Workspace Header and returns
 * its popup, to pick an item from:
 *
 *   await (await openUserMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click();
 */
export async function openUserMenu(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'User menu', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'User menu', exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

export async function driveMenuItem(page: Page, menu: string, name: string) {
  await page.getByRole('button', { name: menu, exact: true }).click();
  return page.getByRole('menuitem', { name, exact: true });
}

export function previewPDF(): Buffer {
  const page = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 120] /Resources << /Font << /F1 8 0 R >> >> /Contents ${contents} 0 R >>`;
  const stream = (commands: string) => `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    page(5), page(7),
    stream('0 0 1 rg 0 0 160 120 re f 1 1 1 rg BT /F1 14 Tf 40 40 Td (a) Tj ET'),
    stream('% Padding keeps the cross-reference table outside the first byte range.\n'.repeat(7500)),
    stream('1 0 0 rg 0 0 160 120 re f'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const size = objects.length + 1;
  return Buffer.from(pdf + `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

export type SearchablePDFPageSpec =
  | string
  | { lines: readonly string[]; rotate?: 0 | 90 | 180 | 270 };

/** Builds a valid multi-page Letter-sized (612×792 pt) PDF with searchable Helvetica text on every page. */
export function searchableMultiPagePDF(pages: readonly SearchablePDFPageSpec[]): Buffer {
  const escapePdfText = (value: string) =>
    value.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');

  // Object numbering:
  // 1 = Catalog, 2 = Pages, 3 = Helvetica font
  // For page i (0-based): pageObj = 4 + i*2, contentObj = 5 + i*2
  const fontObjId = 3;
  const kids: string[] = [];
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '', // filled below once kids are built
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  pages.forEach((spec, index) => {
    const pageObjId = 4 + index * 2;
    const contentObjId = 5 + index * 2;
    kids.push(`${pageObjId} 0 R`);
    const lines = typeof spec === 'string' ? [spec] : spec.lines;
    const rotate = typeof spec === 'string' ? 0 : (spec.rotate ?? 0);
    const commands = lines
      .map((line, lineIndex) => {
        const y = 700 - lineIndex * 28;
        return `BT /F1 18 Tf 72 ${y} Td (${escapePdfText(line)}) Tj ET`;
      })
      .join(' ');
    const streamData = `0 0 0 rg ${commands}`;
    const rotateEntry = rotate ? ` /Rotate ${rotate}` : '';
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${rotateEntry} /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`,
    );
    objects.push(`<< /Length ${streamData.length} >>\nstream\n${streamData}\nendstream`);
  });

  objects[1] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`;

  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const size = objects.length + 1;
  return Buffer.from(
    pdf +
      `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}

/** Opens a User's details sheet from Admin → Users & invites. */
export async function openAdminUser(page: Page, email: string) {
  if (!new URL(page.url()).pathname.startsWith('/admin')) await page.goto('/admin/users');
  const sheet = page.getByTestId('admin-user-sheet');
  if (await sheet.isVisible()) {
    await sheet.getByRole('button', { name: 'Close' }).click();
    await expect(sheet).toHaveCount(0);
  }
  await page.getByTestId('admin-user-row').filter({ hasText: email }).getByRole('link').click();
  await expect(sheet).toContainText(email);
  return sheet;
}

/**
 * Opens Settings -> Calendar & contacts and its Add account dialog (from the
 * empty state or the Add menu).
 */
export async function openAddCalendarAccount(page: Page) {
  await openSyncAdd(page, 'Account…', 'Add account');
  return page.getByRole('dialog', { name: 'Add account' });
}

/** Picks a provider tile in the Add account dialog, from the tiles or after "Change provider". */
export async function pickCalendarProvider(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name: 'Add account' });
  const change = dialog.getByRole('button', { name: 'Change provider' });
  if (await change.isVisible()) await change.click();
  await dialog.getByTestId('sync-provider-picker').getByRole('button', { name: new RegExp('^' + name + ' ') }).click();
  await expect(dialog.getByRole('heading', { name, exact: true })).toBeVisible();
}

/** Opens Settings -> Calendar & contacts' Subscribe to a calendar dialog. */
export async function openSubscribeToCalendar(page: Page) {
  await openSyncAdd(page, 'Calendar subscription…', 'Subscribe to a calendar');
  return page.getByRole('dialog', { name: 'Subscribe to a calendar' });
}

async function openSyncAdd(page: Page, menuItem: string, emptyButton: string) {
  if (!new URL(page.url()).pathname.endsWith('/settings/calendar-contacts')) await page.goto('/settings/calendar-contacts');
  const menu = page.getByTestId('sync-add');
  const empty = page.getByTestId('sync-empty').getByRole('button', { name: emptyButton });
  await expect(menu.or(empty)).toBeVisible();
  if (await menu.isVisible()) {
    await menu.click();
    await page.getByRole('menuitem', { name: menuItem }).click();
  } else {
    await empty.click();
  }
}

/** Opens one account or subscription's page under Settings -> Calendar & contacts. */
export async function openCalendarConnection(page: Page, name: string) {
  if (!new URL(page.url()).pathname.endsWith('/settings/calendar-contacts')) await page.goto('/settings/calendar-contacts');
  await page.getByRole('link', { name, exact: true }).click();
  const article = page.getByRole('article', { name, exact: true });
  await expect(article).toBeVisible();
  return article;
}

/** Opens one provider's card on Admin -> Connected accounts. */
export async function openProviderCard(page: Page, title: string) {
  await page.goto('/admin/connected-accounts');
  const card = page.getByRole('article', { name: title, exact: true });
  await expect(card).toBeVisible();
  return card;
}

/**
 * Starts setting up a provider's sign-in from its card: checks the redirect
 * URL step, goes on to the details step and returns the dialog.
 */
export async function setUpProvider(page: Page, title: string) {
  const card = await openProviderCard(page, title);
  await card.getByRole('button', { name: 'Set up ' + title }).click();
  const dialog = page.getByTestId('provider-setup-dialog');
  await expect(dialog.getByText('Step 1 of 2')).toBeVisible();
  await expect(dialog.getByLabel('Redirect URL')).toHaveValue(/\/api\/v1\/sync\/oauth\/callback$/);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByText('Step 2 of 2')).toBeVisible();
  return { card, dialog };
}

// Outpost accepts the adjacent time steps. Use the next step for login so the
// enrollment code isn't reused and the smoke never has to wait for a rollover.
export const timeStep = () => Math.floor(Date.now() / 30_000);

/** A TOTP code for an unpadded base32 secret at a 30-second step. */
export function totp(secret: string, step: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = Array.from(secret, (char) => {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('Expected an unpadded base32 enrollment secret');
    return digit.toString(2).padStart(5, '0');
  }).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest.readUInt8(digest.length - 1) & 15;
  return ((digest.readUInt32BE(offset) & 0x7fff_ffff) % 1_000_000).toString().padStart(6, '0');
}

export type SearchPillarName = 'mail' | 'drive' | 'notes' | 'calendar' | 'contacts';

const searchPillarScopeTokens: Record<SearchPillarName, string> = {
  mail: 'in:mail',
  drive: 'in:drive',
  notes: 'in:notes',
  calendar: 'in:calendar',
  contacts: 'in:contacts',
};

/**
 * Runs a full Pillar search through the persistent Workspace Header search bar
 * and returns the header search input locator for follow-up refinement or clearing.
 *
 * Works on desktop and phone viewports, both when starting a new search (scopes
 * via the dropdown's one-click Pillar chip, fills the query, and presses Enter on
 * the default "See all in [Pillar]" row) and when already refining live full
 * results in that Pillar (updates the header bar directly without needing Enter).
 */
export async function searchIn(
  page: Page,
  pillar: SearchPillarName,
  query: string,
): Promise<Locator> {
  const input = page.getByTestId('header-search-input');
  const trigger = page.getByTestId('header-search-trigger');
  const scopeChip = page.getByTestId('header-search-scope');
  const expectedScope = searchPillarScopeTokens[pillar];

  await expect(page.getByTestId('header-search')).toBeVisible();
  if (!(await input.isVisible())) {
    await trigger.click();
    await expect(input).toBeVisible();
  }

  const filterPills = page.getByTestId('header-search-filter');
  if ((await filterPills.count()) > 0) {
    await page.getByTestId('header-search-clear').click();
    await expect(filterPills).toHaveCount(0);
  }

  const currentUrl = new URL(page.url());
  const alreadyOnPillar = currentUrl.pathname === '/' + pillar || currentUrl.pathname.startsWith('/' + pillar + '/');
  const alreadyRefining = alreadyOnPillar
    && Boolean(currentUrl.searchParams.get('q'))
    && (await scopeChip.isVisible())
    && ((await scopeChip.textContent())?.includes(expectedScope) ?? false);

  if (alreadyRefining) {
    await input.fill(query);
    return input;
  }

  const dropdown = page.getByTestId('header-search-dropdown');
  if (!(await dropdown.isVisible())) {
    await input.click();
    await expect(dropdown).toBeVisible();
  }
  const chip = dropdown.getByTestId(`header-search-scope-${pillar}`);
  await expect(chip).toBeVisible();
  if ((await chip.getAttribute('aria-pressed')) !== 'true') {
    await chip.click();
  }
  await expect(scopeChip).toContainText(expectedScope);
  await input.fill(query);
  if (query.trim() !== '') {
    await expect(dropdown.getByTestId(`header-search-see-all-${pillar}`)).toBeVisible();
    await input.press('Enter');
    await expect(dropdown).toHaveCount(0);
  }
  return input;
}

/** Collects browser Content-Security-Policy violation console messages emitted by page. */
export function trackCSPViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (/content[- ]security[- ]policy/i.test(text)) {
      violations.push(`[${message.type()}] ${text}`);
    }
  });
  return violations;
}

function assertValidCivilDate(isoDate: string): [number, number] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    throw new Error(`pickDate: expected YYYY-MM-DD civil date, got ${JSON.stringify(isoDate)}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  if (
    year < 1
    || utc.getUTCFullYear() !== year
    || utc.getUTCMonth() !== month - 1
    || utc.getUTCDate() !== day
  ) {
    throw new Error(`pickDate: invalid calendar date ${JSON.stringify(isoDate)}`);
  }
  return [year, month];
}

/**
 * Picks a civil `YYYY-MM-DD` date in a shared `DatePicker` (trigger button or
 * `.date-picker` wrapper) or an already-mounted inline `MiniMonth`.
 *
 * Uses `data-date-picker-id` to bind to the exact popover opened by `locator`
 * (avoiding collisions with sidebar or Workbench mini-calendars) and steps
 * months via `data-month` without locale parsing or fixed sleeps.
 */
export async function pickDate(locator: Locator, isoDate: string): Promise<void> {
  const [targetYear, targetM] = assertValidCivilDate(isoDate);
  const targetMonth = isoDate.slice(0, 7);
  const page = locator.page();

  await expect(locator).toBeVisible();
  const mode = await locator.evaluate((el) => {
    if (el.classList.contains('calendar-mini')) return 'mini-self';
    if (el.querySelector('.calendar-mini')) return 'mini-parent';
    if (el.classList.contains('date-picker') && el.querySelector('button.date-picker-trigger')) return 'picker-wrapper';
    return 'trigger';
  });

  let popover: Locator | null = null;
  let miniMonth: Locator;

  if (mode === 'mini-self') {
    miniMonth = locator;
  } else if (mode === 'mini-parent') {
    miniMonth = locator.locator('.calendar-mini').first();
  } else {
    const trigger = mode === 'picker-wrapper'
      ? locator.locator('button.date-picker-trigger').first()
      : locator;
    const pickerId = await trigger.getAttribute('data-date-picker-id');
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
      await trigger.click();
    }
    if (pickerId) {
      popover = page.locator(`[data-date-picker-popover="true"][data-date-picker-id=${JSON.stringify(pickerId)}]`);
    } else {
      const controlsId = await trigger.getAttribute('aria-controls');
      popover = controlsId
        ? page.locator(`[id=${JSON.stringify(controlsId)}]`)
        : page.locator('.popover:has(.calendar-mini)').last();
    }
    miniMonth = popover.locator('.calendar-mini');
    await expect(miniMonth).toBeVisible();
  }

  const dayButton = miniMonth.locator(`button[data-date="${isoDate}"]`);
  if ((await dayButton.count()) === 0) {
    const prevBtn = miniMonth.getByRole('button', { name: 'Previous month in date picker' });
    const nextBtn = miniMonth.getByRole('button', { name: 'Next month in date picker' });
    const maxSteps = 600;
    for (let step = 0; step < maxSteps; step++) {
      const currentMonth = await miniMonth.getAttribute('data-month');
      if (!currentMonth || !/^\d{4}-\d{2}$/.test(currentMonth)) {
        throw new Error(`pickDate: MiniMonth is missing valid data-month attribute (got ${JSON.stringify(currentMonth)})`);
      }
      if (currentMonth === targetMonth) break;
      const [curYear, curM] = currentMonth.split('-').map(Number) as [number, number];
      const diff = (targetYear - curYear) * 12 + (targetM - curM);
      if (diff === 0) break;
      const stepBtn = diff > 0 ? nextBtn : prevBtn;
      await expect(stepBtn, `pickDate: cannot navigate from ${currentMonth} to ${targetMonth}`).toBeEnabled();
      await stepBtn.click();
      await expect(miniMonth).not.toHaveAttribute('data-month', currentMonth);
    }
    await expect(miniMonth).toHaveAttribute('data-month', targetMonth);
  }

  await expect(dayButton).toBeVisible();
  await expect(dayButton).toBeEnabled();
  await dayButton.click();

  if (popover) {
    await expect(popover).toBeHidden();
  }
}

function assertValidClockTime(hhmm: string): { canonical: string; hours: number; minutes: number; seconds: number } {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(hhmm.trim());
  if (!match) {
    throw new Error(`pickTime: expected HH:MM or HH:MM:SS clock time, got ${JSON.stringify(hhmm)}`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  if (minutes > 59 || seconds > 59) {
    throw new Error(`pickTime: invalid clock time ${JSON.stringify(hhmm)}`);
  }
  if (hours === 24) {
    if (minutes !== 0 || seconds !== 0) {
      throw new Error(`pickTime: invalid clock time ${JSON.stringify(hhmm)}`);
    }
    return { canonical: '24:00', hours: 24, minutes: 0, seconds: 0 };
  }
  if (hours > 23) {
    throw new Error(`pickTime: invalid clock time ${JSON.stringify(hhmm)}`);
  }
  const base = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  const canonical = seconds > 0 ? `${base}:${String(seconds).padStart(2, '0')}` : base;
  return { canonical, hours, minutes, seconds };
}

function formatClockTimeForTyping(
  parsed: { canonical: string; hours: number; minutes: number; seconds: number },
  timeFormat: string | null,
): string {
  if (parsed.canonical === '24:00') return '24:00';
  if (timeFormat !== '12h') return parsed.canonical;
  const period = parsed.hours >= 12 ? 'PM' : 'AM';
  const h12 = parsed.hours % 12 || 12;
  const mm = String(parsed.minutes).padStart(2, '0');
  const ss = parsed.seconds > 0 ? `:${String(parsed.seconds).padStart(2, '0')}` : '';
  return `${h12}:${mm}${ss} ${period}`;
}

/**
 * Picks a wall-clock `HH:MM` (or `HH:MM:SS` / `24:00`) time in a shared
 * `TimeCombobox` (either the combobox `<input>` or its `.time-combobox` wrapper).
 *
 * Uses `data-time-combobox-id` to bind to the exact portaled popup opened by
 * `locator`, clicking the matching `[data-time-value]` option when present or
 * typing and committing via `Enter` for off-interval / non-zero-seconds values.
 */
export async function pickTime(locator: Locator, hhmm: string): Promise<void> {
  const parsed = assertValidClockTime(hhmm);
  const page = locator.page();

  await expect(locator).toBeVisible();
  const isWrapper = await locator.evaluate((el) =>
    el.classList.contains('time-combobox') && Boolean(el.querySelector('input.time-combobox-input')),
  );
  const input = isWrapper ? locator.locator('input.time-combobox-input').first() : locator;
  await expect(input).toBeVisible();
  await expect(input).toBeEnabled();

  const comboboxId = await input.getAttribute('data-time-combobox-id');
  const timeFormat = await input.getAttribute('data-time-format');

  if ((await input.getAttribute('aria-expanded')) !== 'true') {
    await input.click();
  }

  const popup = comboboxId
    ? page.locator(`[data-time-combobox-popup="true"][data-time-combobox-id=${JSON.stringify(comboboxId)}]`)
    : page.locator('[data-time-combobox-popup="true"]').last();
  await expect(popup).toBeVisible();

  const exactOption = popup.locator(`[data-time-value=${JSON.stringify(parsed.canonical)}]`);
  if ((await exactOption.count()) > 0) {
    await exactOption.first().click();
  } else {
    await input.fill(formatClockTimeForTyping(parsed, timeFormat));
    await input.press('Enter');
    if ((await input.getAttribute('aria-invalid')) === 'true') {
      const errorText = await input.evaluate((el) => {
        const describedBy = el.getAttribute('aria-describedby') ?? '';
        for (const id of describedBy.split(/\s+/)) {
          if (!id) continue;
          const node = document.getElementById(id);
          if (node?.textContent?.trim()) return node.textContent.trim();
        }
        return 'validation failed';
      });
      throw new Error(`pickTime: field rejected ${JSON.stringify(hhmm)} (${errorText})`);
    }
  }

  await expect(popup).toBeHidden();
  await expect(input).toHaveAttribute('data-value', parsed.canonical);
}
