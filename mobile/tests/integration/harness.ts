import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants, rmSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  createOutpostClient,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import type { StorageRootPaths } from '../../src/storage/paths';
import { connectMobileSseStream } from '../../src/sync/sse';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MAX_PORT_BIND_ATTEMPTS = 3;
const READYZ_RETRY_INTERVAL_MS = 25;
const DEFAULT_FAKEMAIL_USERNAME = 'alice@example.test';
const DEFAULT_FAKEMAIL_PASSWORD = 'test-app-password';

let cachedBuiltBinaryPromise: Promise<string> | null = null;
let cachedBuiltFakeMailBinaryPromise: Promise<string> | null = null;
let cachedBuiltFakePushBinaryPromise: Promise<string> | null = null;
let cachedBuiltPushRelayBinaryPromise: Promise<string> | null = null;
const trustedCaPems = new Set<string>();

export interface LocalTlsMaterial {
  readonly caKeyPath: string;
  readonly caCertPath: string;
  readonly caCertPem: string;
  readonly serverKeyPath: string;
  readonly serverCertPath: string;
  readonly serverCertPem: string;
}

export interface TestMobileSession {
  readonly userId: string;
  readonly email: string;
  readonly username: string;
  readonly password: string;
  readonly sessionCookie: string;
  readonly familyId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly scope: string;
  readonly pairingInstanceUrl: string;
  readonly apiClient: OutpostApiClient;
}

export interface FakeMailSmtpMessage {
  readonly username: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly data: string;
}

export interface FakeMailDeliverMessageInput {
  readonly username?: string;
  readonly mailbox?: string;
  readonly from?: string;
  readonly to?: readonly string[];
  readonly subject: string;
  readonly body: string;
  readonly raw?: string;
  readonly flags?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  /** RFC 3339 time for the Date header and the IMAP arrival time. */
  readonly date?: string;
}

export interface FakeMailDeliverPop3Input {
  readonly username?: string;
  readonly from?: string;
  readonly to?: readonly string[];
  readonly subject: string;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly date?: string;
}

export interface StartTestFakeMailOptions {
  readonly binaryPath?: string;
  readonly username?: string;
  readonly password?: string;
  readonly smtpMaxMessageBytes?: number;
  readonly smtpAllowNoAuth?: boolean;
  /** Optional AbortSignal (e.g. `t.signal` from `node:test`) to cancel readiness wait cleanly. */
  readonly signal?: AbortSignal;
}

export interface TestFakeMailServer {
  readonly imapAddr: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly smtpAddr: string;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly pop3Addr: string;
  readonly pop3Host: string;
  readonly pop3Port: number;
  readonly controlUrl: string;
  readonly username: string;
  readonly password: string;
  readonly logs: () => string;
  /** Messages accepted by the fake SMTP server, oldest first. */
  smtpMessages(): Promise<FakeMailSmtpMessage[]>;
  addAccount(username: string, password: string, mailboxes?: readonly string[]): Promise<void>;
  setPassword(username: string, password: string): Promise<void>;
  deliverMessage(input: FakeMailDeliverMessageInput): Promise<{ uid: number }>;
  messageFlags(
    uid: number,
    options?: { readonly username?: string; readonly mailbox?: string },
  ): Promise<{ uid: number; flags: string[] }>;
  createMailbox(
    name: string,
    options?: { readonly username?: string; readonly specialUse?: readonly string[] },
  ): Promise<void>;
  deliverPop3(input: FakeMailDeliverPop3Input): Promise<{ uidl: string }>;
  pop3Messages(username?: string): Promise<{ uidl: string; subject: string }[]>;
  stop(): Promise<void>;
}

export interface ConnectFakeMailAccountOptions {
  readonly name?: string;
  readonly email?: string;
  readonly color?: string;
  readonly username?: string;
  readonly password?: string;
  /** Configure outgoing SMTP Local bridge on the account (defaults to true). */
  readonly includeSmtp?: boolean;
  /**
   * Sets `mail_undo_send_seconds` after connecting (defaults to `0` so sends
   * submit immediately). Pass `null` to keep the server's current preference.
   */
  readonly undoSendSeconds?: 0 | 5 | 10 | 30 | null;
}

export interface ExpectedSmtpDelivery {
  readonly from?: string;
  readonly to: readonly string[];
  readonly subject?: string;
  readonly bodyContains?: string;
}

export interface StartTestFakePushOptions {
  readonly binaryPath?: string;
  readonly artifactsDir?: string;
  readonly apnsTeamId?: string;
  readonly apnsKeyId?: string;
  readonly fcmProjectId?: string;
  /** Optional AbortSignal (e.g. `t.signal` from `node:test`) to cancel readiness wait cleanly. */
  readonly signal?: AbortSignal;
}

export interface FakePushRecordedRequest {
  readonly service: 'apns' | 'fcm';
  readonly environment?: string;
  readonly proto: string;
  readonly method: string;
  readonly path: string;
  readonly project_id?: string;
  readonly device_token: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly raw_body: string;
  readonly status: number;
  readonly reason?: string;
  readonly received_at: string;
}

export interface FakePushFaultRule {
  readonly service: 'apns' | 'fcm' | 'oauth';
  readonly device_token?: string;
  readonly status: number;
  readonly reason?: string;
  readonly count?: number;
}

export interface TestFakePushServer {
  readonly apnsUrl: string;
  readonly apnsSandboxUrl: string;
  readonly fcmUrl: string;
  readonly oauthTokenUrl: string;
  readonly controlUrl: string;
  readonly caFile: string;
  readonly apnsKeyFile: string;
  readonly apnsTeamId: string;
  readonly apnsKeyId: string;
  readonly fcmCredentialsFile: string;
  readonly fcmProjectId: string;
  readonly logs: () => string;
  requests(filter?: {
    readonly service?: 'apns' | 'fcm';
    readonly deviceToken?: string;
  }): Promise<FakePushRecordedRequest[]>;
  addFault(rule: FakePushFaultRule): Promise<void>;
  clearFaults(): Promise<void>;
  reset(): Promise<void>;
  stop(): Promise<void>;
}

export interface PushRelayInstanceDiagnostic {
  readonly relay_instance_id: string;
  readonly outpost_version: string;
  readonly enrolled_at: string;
  readonly last_seen_at: string;
  readonly revoked: boolean;
  readonly revoked_at?: string;
  readonly revoked_reason?: string;
  readonly has_contact_email: boolean;
  readonly active_devices: number;
}

export interface StartTestPushRelayOptions {
  readonly binaryPath?: string;
  readonly fakePushBinaryPath?: string;
  readonly fakePush?: TestFakePushServer;
  readonly apnsBundleIds?: readonly string[];
  readonly fcmPackageIds?: readonly string[];
  /** Optional AbortSignal (e.g. `t.signal` from `node:test`) to cancel readiness wait cleanly. */
  readonly signal?: AbortSignal;
}

export interface TestPushRelayServer {
  readonly relayUrl: string;
  readonly addr: string;
  readonly caFile: string;
  readonly adminUrl: string;
  readonly fakePush: TestFakePushServer;
  readonly logs: () => string;
  listInstances(): Promise<PushRelayInstanceDiagnostic[]>;
  publishNotice(
    id: string,
    text: string,
  ): Promise<{ id: string; text: string; published_at: string }>;
  revokeInstance(relayInstanceId: string, reason?: string): Promise<void>;
  stop(): Promise<void>;
}

export interface StartTestOutpostOptions {
  readonly binaryPath?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Optional AbortSignal (e.g. `t.signal` from `node:test`) to cancel readiness wait cleanly. */
  readonly signal?: AbortSignal;
  /**
   * When true (or an options object), starts a compiled `./cmd/outpost-fakemail`
   * process alongside `./cmd/outpost` and stops it automatically in `server.stop()`.
   */
  readonly fakeMail?: boolean | StartTestFakeMailOptions;
  /**
   * When true, an options object, or an already-running `TestPushRelayServer`,
   * wires `OUTPOST_MOBILE_PUSH_RELAY_URL` and `OUTPOST_MOBILE_PUSH_RELAY_CA_FILE`
   * into `./cmd/outpost`. Servers started here are stopped automatically in `server.stop()`.
   */
  readonly pushRelay?: boolean | StartTestPushRelayOptions | TestPushRelayServer;
}

export interface BootstrapMobileSessionOptions {
  readonly email?: string;
  readonly username?: string;
  readonly password?: string;
  readonly deviceName?: string;
  readonly devicePlatform?: 'ios' | 'android';
  readonly appVersion?: string;
  readonly mobileProtocolRevision?: number;
}

export interface TempMobileStorageRoots {
  readonly rootDir: string;
  readonly roots: StorageRootPaths;
  cleanup(): Promise<void>;
}

/**
 * Creates an isolated temporary filesystem mimicking a mobile device's
 * backup-excluded persistent root, cache root, and App Group hand-off root,
 * independent from the Outpost server's data directory.
 */
export async function createTempMobileStorageRoots(): Promise<TempMobileStorageRoots> {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-device-'));
  const roots: StorageRootPaths = {
    persistentBaseDir: path.join(rootDir, 'persistent'),
    cacheBaseDir: path.join(rootDir, 'caches'),
    handoffBaseDir: path.join(rootDir, 'handoff'),
  };
  return {
    rootDir,
    roots,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

export interface TestOutpostServer {
  readonly baseUrl: string;
  readonly addr: string;
  readonly dataDir: string;
  readonly tempDir: string;
  readonly tls: LocalTlsMaterial;
  readonly fakeMail: TestFakeMailServer | null;
  readonly pushRelay: TestPushRelayServer | null;
  readonly logs: () => string;
  bootstrapMobileSession(options?: BootstrapMobileSessionOptions): Promise<TestMobileSession>;
  createApiClient(accessToken: string): OutpostApiClient;
  stop(): Promise<void>;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Allocates a free ephemeral TCP port on `127.0.0.1` so `OUTPOST_LISTEN_ADDR`
 * and `OUTPOST_PUBLIC_URL` can carry the exact same `https://127.0.0.1:<port>`.
 */
async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback TCP port')));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

/**
 * Locates the pre-built Outpost binary from `OUTPOST_BIN` (set by CI) or builds
 * `./cmd/outpost` once per Node test process into a temporary directory cleaned
 * up synchronously on process exit.
 */
export async function resolveOutpostBinary(explicitPath?: string): Promise<string> {
  const fromArg = explicitPath?.trim();
  if (fromArg) {
    if (!(await isExecutable(fromArg))) {
      throw new Error(`Explicit Outpost binary is not executable: ${fromArg}`);
    }
    return fromArg;
  }

  const fromEnv = process.env.OUTPOST_BIN?.trim();
  if (fromEnv) {
    if (!(await isExecutable(fromEnv))) {
      throw new Error(`OUTPOST_BIN is not executable: ${fromEnv}`);
    }
    return fromEnv;
  }

  if (!cachedBuiltBinaryPromise) {
    cachedBuiltBinaryPromise = (async () => {
      const buildDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-bin-'));
      process.once('exit', () => {
        try {
          rmSync(buildDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      });
      const outPath = path.join(buildDir, 'outpost');
      await execFileAsync('go', ['build', '-o', outPath, './cmd/outpost'], {
        cwd: REPO_ROOT,
      });
      return outPath;
    })().catch((error) => {
      cachedBuiltBinaryPromise = null;
      throw error;
    });
  }

  return cachedBuiltBinaryPromise;
}

/**
 * Locates the pre-built `outpost-fakemail` binary from `OUTPOST_FAKEMAIL_BIN`
 * (set by CI) or builds `./cmd/outpost-fakemail` once per Node test process
 * into a temporary directory cleaned up synchronously on process exit.
 */
export async function resolveFakeMailBinary(explicitPath?: string): Promise<string> {
  const fromArg = explicitPath?.trim();
  if (fromArg) {
    if (!(await isExecutable(fromArg))) {
      throw new Error(`Explicit outpost-fakemail binary is not executable: ${fromArg}`);
    }
    return fromArg;
  }

  const fromEnv = process.env.OUTPOST_FAKEMAIL_BIN?.trim();
  if (fromEnv) {
    if (!(await isExecutable(fromEnv))) {
      throw new Error(`OUTPOST_FAKEMAIL_BIN is not executable: ${fromEnv}`);
    }
    return fromEnv;
  }

  if (!cachedBuiltFakeMailBinaryPromise) {
    cachedBuiltFakeMailBinaryPromise = (async () => {
      const buildDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-fakemail-bin-'));
      process.once('exit', () => {
        try {
          rmSync(buildDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      });
      const outPath = path.join(buildDir, 'outpost-fakemail');
      await execFileAsync('go', ['build', '-o', outPath, './cmd/outpost-fakemail'], {
        cwd: REPO_ROOT,
      });
      return outPath;
    })().catch((error) => {
      cachedBuiltFakeMailBinaryPromise = null;
      throw error;
    });
  }

  return cachedBuiltFakeMailBinaryPromise;
}

/**
 * Locates the pre-built `outpost-fakepush` binary from `OUTPOST_FAKEPUSH_BIN`
 * (set by CI), falls back to a compiled repo-root `./outpost-fakepush` binary
 * (from `make build-binary`), or builds `./cmd/outpost-fakepush` once per Node
 * test process into a temporary directory cleaned up on process exit.
 */
export async function resolveFakePushBinary(explicitPath?: string): Promise<string> {
  const fromArg = explicitPath?.trim();
  if (fromArg) {
    if (!(await isExecutable(fromArg))) {
      throw new Error(`Explicit outpost-fakepush binary is not executable: ${fromArg}`);
    }
    return fromArg;
  }

  const fromEnv = process.env.OUTPOST_FAKEPUSH_BIN?.trim();
  if (fromEnv) {
    if (!(await isExecutable(fromEnv))) {
      throw new Error(`OUTPOST_FAKEPUSH_BIN is not executable: ${fromEnv}`);
    }
    return fromEnv;
  }

  const repoRootBin = path.join(REPO_ROOT, 'outpost-fakepush');
  if (await isExecutable(repoRootBin)) {
    return repoRootBin;
  }

  if (!cachedBuiltFakePushBinaryPromise) {
    cachedBuiltFakePushBinaryPromise = (async () => {
      const buildDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-fakepush-bin-'));
      process.once('exit', () => {
        try {
          rmSync(buildDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      });
      const outPath = path.join(buildDir, 'outpost-fakepush');
      await execFileAsync('go', ['build', '-o', outPath, './cmd/outpost-fakepush'], {
        cwd: REPO_ROOT,
      });
      return outPath;
    })().catch((error) => {
      cachedBuiltFakePushBinaryPromise = null;
      throw error;
    });
  }

  return cachedBuiltFakePushBinaryPromise;
}

/**
 * Locates the pre-built `outpost-push-relay` binary from `OUTPOST_PUSH_RELAY_BIN`
 * (set by CI), falls back to a compiled repo-root `./outpost-push-relay` binary
 * (from `make build-binary`), or builds `./cmd/outpost-push-relay` once per Node
 * test process into a temporary directory cleaned up on process exit.
 */
export async function resolvePushRelayBinary(explicitPath?: string): Promise<string> {
  const fromArg = explicitPath?.trim();
  if (fromArg) {
    if (!(await isExecutable(fromArg))) {
      throw new Error(`Explicit outpost-push-relay binary is not executable: ${fromArg}`);
    }
    return fromArg;
  }

  const fromEnv = process.env.OUTPOST_PUSH_RELAY_BIN?.trim();
  if (fromEnv) {
    if (!(await isExecutable(fromEnv))) {
      throw new Error(`OUTPOST_PUSH_RELAY_BIN is not executable: ${fromEnv}`);
    }
    return fromEnv;
  }

  const repoRootBin = path.join(REPO_ROOT, 'outpost-push-relay');
  if (await isExecutable(repoRootBin)) {
    return repoRootBin;
  }

  if (!cachedBuiltPushRelayBinaryPromise) {
    cachedBuiltPushRelayBinaryPromise = (async () => {
      const buildDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-push-relay-bin-'));
      process.once('exit', () => {
        try {
          rmSync(buildDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      });
      const outPath = path.join(buildDir, 'outpost-push-relay');
      await execFileAsync('go', ['build', '-o', outPath, './cmd/outpost-push-relay'], {
        cwd: REPO_ROOT,
      });
      return outPath;
    })().catch((error) => {
      cachedBuiltPushRelayBinaryPromise = null;
      throw error;
    });
  }

  return cachedBuiltPushRelayBinaryPromise;
}

interface FakePushListeningEvent {
  readonly msg?: string;
  readonly apns_url?: string;
  readonly apns_sandbox_url?: string;
  readonly fcm_url?: string;
  readonly oauth_token_url?: string;
  readonly control_url?: string;
  readonly ca_file?: string;
  readonly apns_key_file?: string;
  readonly apns_team_id?: string;
  readonly apns_key_id?: string;
  readonly fcm_credentials_file?: string;
  readonly fcm_project_id?: string;
}

/**
 * Starts a compiled `./cmd/outpost-fakepush` loopback APNs HTTP/2 + FCM HTTP v1
 * + Google OAuth2 fake upstream push server with its JSON inspection control API.
 */
export async function startTestFakePushServer(
  options: StartTestFakePushOptions = {},
): Promise<TestFakePushServer> {
  const binaryPath = await resolveFakePushBinary(options.binaryPath);
  const ownedDir = options.artifactsDir
    ? null
    : await mkdtemp(path.join(tmpdir(), 'outpost-mobile-fakepush-'));
  const artifactsDir = options.artifactsDir ?? ownedDir!;

  const args = ['-artifacts-dir', artifactsDir];
  if (options.apnsTeamId) {
    args.push('-apns-team-id', options.apnsTeamId);
  }
  if (options.apnsKeyId) {
    args.push('-apns-key-id', options.apnsKeyId);
  }
  if (options.fcmProjectId) {
    args.push('-fcm-project-id', options.fcmProjectId);
  }

  let logs = '';
  const spawned = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const closedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      spawned.once('close', (code, sig) => resolve({ code, signal: sig }));
    },
  );
  const errorPromise = new Promise<never>((_resolve, reject) => {
    spawned.once('error', (error) => {
      logs += `${error.message}\n`;
      reject(error);
    });
  });

  let resolveListening!: (event: Required<FakePushListeningEvent>) => void;
  const listeningPromise = new Promise<Required<FakePushListeningEvent>>((resolve) => {
    resolveListening = resolve;
  });

  spawned.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });

  const stdoutLines = createInterface({ input: spawned.stdout });
  stdoutLines.on('line', (line) => {
    logs += `${line}\n`;
    if (!line.startsWith('{')) {
      return;
    }
    try {
      const entry = JSON.parse(line) as FakePushListeningEvent;
      if (
        entry.msg === 'listening' &&
        typeof entry.apns_url === 'string' &&
        typeof entry.apns_sandbox_url === 'string' &&
        typeof entry.fcm_url === 'string' &&
        typeof entry.oauth_token_url === 'string' &&
        typeof entry.control_url === 'string' &&
        typeof entry.ca_file === 'string' &&
        typeof entry.apns_key_file === 'string' &&
        typeof entry.apns_team_id === 'string' &&
        typeof entry.apns_key_id === 'string' &&
        typeof entry.fcm_credentials_file === 'string' &&
        typeof entry.fcm_project_id === 'string'
      ) {
        resolveListening(entry as Required<FakePushListeningEvent>);
      }
    } catch {
      // Ignore non-JSON lines.
    }
  });

  const cleanupOnProcessExit = () => {
    if (spawned.exitCode === null && spawned.signalCode === null) {
      spawned.kill('SIGKILL');
    }
  };
  process.once('exit', cleanupOnProcessExit);

  let stopPromise: Promise<void> | null = null;
  const stop = async (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      process.off('exit', cleanupOnProcessExit);
      try {
        await terminateChild(spawned, closedPromise);
      } finally {
        stdoutLines.close();
        if (ownedDir) {
          await rm(ownedDir, { recursive: true, force: true });
        }
      }
    })();
    return stopPromise;
  };

  try {
    const info = await raceWithAbort(
      Promise.race([
        listeningPromise,
        errorPromise,
        closedPromise.then(({ code, signal: sig }) => {
          throw new Error(
            `outpost-fakepush exited before listening (code=${String(code)}, signal=${String(sig)}):\n${logs}`,
          );
        }),
      ]),
      options.signal,
      () => `Aborted while waiting for outpost-fakepush listening event:\n${logs}`,
    );

    await waitForReadyz(
      info.control_url,
      spawned,
      closedPromise,
      () => logs,
      options.signal,
      'outpost-fakepush',
    );

    return {
      apnsUrl: info.apns_url,
      apnsSandboxUrl: info.apns_sandbox_url,
      fcmUrl: info.fcm_url,
      oauthTokenUrl: info.oauth_token_url,
      controlUrl: info.control_url,
      caFile: info.ca_file,
      apnsKeyFile: info.apns_key_file,
      apnsTeamId: info.apns_team_id,
      apnsKeyId: info.apns_key_id,
      fcmCredentialsFile: info.fcm_credentials_file,
      fcmProjectId: info.fcm_project_id,
      logs: () => logs,
      async requests(filter) {
        const params = new URLSearchParams();
        if (filter?.service) {
          params.set('service', filter.service);
        }
        if (filter?.deviceToken) {
          params.set('device_token', filter.deviceToken);
        }
        const qs = params.toString();
        const response = await fetch(`${info.control_url}/requests${qs ? `?${qs}` : ''}`);
        if (!response.ok) {
          throw new Error(
            `fakepush requests failed (${response.status}): ${await response.text()}`,
          );
        }
        const body = (await response.json()) as { requests?: FakePushRecordedRequest[] };
        return body.requests ?? [];
      },
      async addFault(rule) {
        const response = await fetch(`${info.control_url}/faults`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(rule),
        });
        if (!response.ok) {
          throw new Error(
            `fakepush addFault failed (${response.status}): ${await response.text()}`,
          );
        }
      },
      async clearFaults() {
        const response = await fetch(`${info.control_url}/faults`, { method: 'DELETE' });
        if (!response.ok) {
          throw new Error(
            `fakepush clearFaults failed (${response.status}): ${await response.text()}`,
          );
        }
      },
      async reset() {
        const response = await fetch(`${info.control_url}/reset`, { method: 'POST' });
        if (!response.ok) {
          throw new Error(`fakepush reset failed (${response.status}): ${await response.text()}`);
        }
      },
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

interface PushRelayListeningEvent {
  readonly msg?: string;
  readonly addr?: string;
  readonly url?: string;
  readonly tls?: boolean;
  readonly ca_file?: string;
  readonly admin_addr?: string;
  readonly admin_url?: string;
}

const DEFAULT_PUSH_RELAY_APP_IDS = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

/**
 * Starts a compiled `./cmd/outpost-push-relay` loopback HTTPS server wired
 * against a real `outpost-fakepush` upstream (starting one automatically unless
 * provided), exposing its TLS CA file, operator admin URL, and fakepush handle.
 */
export async function startTestPushRelayServer(
  options: StartTestPushRelayOptions = {},
): Promise<TestPushRelayServer> {
  const binaryPath = await resolvePushRelayBinary(options.binaryPath);
  const relayDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-push-relay-'));
  const ownsFakePush = !options.fakePush;
  let fakePush: TestFakePushServer | null = options.fakePush ?? null;

  try {
    if (!fakePush) {
      fakePush = await startTestFakePushServer({
        binaryPath: options.fakePushBinaryPath,
        artifactsDir: path.join(relayDir, 'fakepush'),
        signal: options.signal,
      });
    }

    const relayCaOut = path.join(relayDir, 'relay-ca.pem');
    const apnsBundleIds = options.apnsBundleIds ?? DEFAULT_PUSH_RELAY_APP_IDS;
    const fcmPackageIds = options.fcmPackageIds ?? DEFAULT_PUSH_RELAY_APP_IDS;

    const args = [
      'serve',
      '-listen',
      '127.0.0.1:0',
      '-db',
      path.join(relayDir, 'push-relay.db'),
      '-admin-listen',
      '127.0.0.1:0',
      '-tls-self-signed',
      '-tls-ca-out',
      relayCaOut,
      '-prune-interval',
      '0',
      '-upstream-ca-file',
      fakePush.caFile,
      '-apns-key-file',
      fakePush.apnsKeyFile,
      '-apns-team-id',
      fakePush.apnsTeamId,
      '-apns-key-id',
      fakePush.apnsKeyId,
      '-apns-bundle-ids',
      apnsBundleIds.join(','),
      '-apns-production-url',
      fakePush.apnsUrl,
      '-apns-development-url',
      fakePush.apnsSandboxUrl,
      '-fcm-credentials-file',
      fakePush.fcmCredentialsFile,
      '-fcm-project-id',
      fakePush.fcmProjectId,
      '-fcm-package-ids',
      fcmPackageIds.join(','),
      '-fcm-endpoint',
      fakePush.fcmUrl,
    ];

    let logs = '';
    const spawned = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const closedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        spawned.once('close', (code, sig) => resolve({ code, signal: sig }));
      },
    );
    const errorPromise = new Promise<never>((_resolve, reject) => {
      spawned.once('error', (error) => {
        logs += `${error.message}\n`;
        reject(error);
      });
    });

    let resolveListening!: (event: PushRelayListeningEvent) => void;
    const listeningPromise = new Promise<PushRelayListeningEvent>((resolve) => {
      resolveListening = resolve;
    });

    spawned.stderr.on('data', (chunk) => {
      logs += String(chunk);
    });

    const stdoutLines = createInterface({ input: spawned.stdout });
    stdoutLines.on('line', (line) => {
      logs += `${line}\n`;
      if (!line.startsWith('{')) {
        return;
      }
      try {
        const entry = JSON.parse(line) as PushRelayListeningEvent;
        if (
          entry.msg === 'listening' &&
          typeof entry.url === 'string' &&
          typeof entry.addr === 'string' &&
          typeof entry.admin_url === 'string'
        ) {
          resolveListening(entry);
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });

    const cleanupOnProcessExit = () => {
      if (spawned.exitCode === null && spawned.signalCode === null) {
        spawned.kill('SIGKILL');
      }
    };
    process.once('exit', cleanupOnProcessExit);

    const activeFakePush = fakePush;
    let stopPromise: Promise<void> | null = null;
    const stop = async (): Promise<void> => {
      if (stopPromise) {
        return stopPromise;
      }
      stopPromise = (async () => {
        process.off('exit', cleanupOnProcessExit);
        try {
          await terminateChild(spawned, closedPromise);
        } finally {
          stdoutLines.close();
          if (ownsFakePush) {
            await activeFakePush.stop().catch(() => undefined);
          }
          await rm(relayDir, { recursive: true, force: true });
        }
      })();
      return stopPromise;
    };

    try {
      const info = await raceWithAbort(
        Promise.race([
          listeningPromise,
          errorPromise,
          closedPromise.then(({ code, signal: sig }) => {
            throw new Error(
              `outpost-push-relay exited before listening (code=${String(code)}, signal=${String(sig)}):\n${logs}`,
            );
          }),
        ]),
        options.signal,
        () => `Aborted while waiting for outpost-push-relay listening event:\n${logs}`,
      );

      const adminUrl = info.admin_url!;
      const relayUrl = info.url!;
      const caFile = info.ca_file || relayCaOut;

      await waitForReadyz(
        adminUrl,
        spawned,
        closedPromise,
        () => logs,
        options.signal,
        'outpost-push-relay',
      );

      return {
        relayUrl,
        addr: info.addr!,
        caFile,
        adminUrl,
        fakePush: activeFakePush,
        logs: () => logs,
        async listInstances() {
          const response = await fetch(`${adminUrl}/admin/v1/instances`);
          if (!response.ok) {
            throw new Error(
              `push-relay listInstances failed (${response.status}): ${await response.text()}`,
            );
          }
          const body = (await response.json()) as { instances?: PushRelayInstanceDiagnostic[] };
          return body.instances ?? [];
        },
        async publishNotice(id, text) {
          const response = await fetch(`${adminUrl}/admin/v1/notices`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, text }),
          });
          if (!response.ok) {
            throw new Error(
              `push-relay publishNotice failed (${response.status}): ${await response.text()}`,
            );
          }
          return (await response.json()) as { id: string; text: string; published_at: string };
        },
        async revokeInstance(relayInstanceId, reason) {
          const response = await fetch(
            `${adminUrl}/admin/v1/instances/${encodeURIComponent(relayInstanceId)}/revoke`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(reason ? { reason } : {}),
            },
          );
          if (!response.ok) {
            throw new Error(
              `push-relay revokeInstance failed (${response.status}): ${await response.text()}`,
            );
          }
        },
        stop,
      };
    } catch (error) {
      await stop().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (ownsFakePush && fakePush) {
      await fakePush.stop().catch(() => undefined);
    }
    await rm(relayDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

interface FakeMailListeningEvent {
  readonly msg?: string;
  readonly imap_addr?: string;
  readonly imap_host?: string;
  readonly imap_port?: number;
  readonly smtp_addr?: string;
  readonly smtp_host?: string;
  readonly smtp_port?: number;
  readonly pop3_addr?: string;
  readonly pop3_host?: string;
  readonly pop3_port?: number;
  readonly control_url?: string;
}

/**
 * Starts a compiled `./cmd/outpost-fakemail` loopback IMAP/SMTP/POP3 server
 * with its HTTP control API, waiting on the structured `listening` event and
 * `/readyz`.
 */
export async function startTestFakeMailServer(
  options: StartTestFakeMailOptions = {},
): Promise<TestFakeMailServer> {
  const binaryPath = await resolveFakeMailBinary(options.binaryPath);
  const username = options.username ?? DEFAULT_FAKEMAIL_USERNAME;
  const password = options.password ?? DEFAULT_FAKEMAIL_PASSWORD;
  const args = ['-user', username, '-password', password];
  if (options.smtpMaxMessageBytes !== undefined) {
    args.push('-smtp-max-message-bytes', String(options.smtpMaxMessageBytes));
  }
  if (options.smtpAllowNoAuth) {
    args.push('-smtp-allow-no-auth');
  }

  let logs = '';
  const spawned = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const closedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      spawned.once('close', (code, sig) => resolve({ code, signal: sig }));
    },
  );
  const errorPromise = new Promise<never>((_resolve, reject) => {
    spawned.once('error', (error) => {
      logs += `${error.message}\n`;
      reject(error);
    });
  });

  let resolveListening!: (event: Required<FakeMailListeningEvent>) => void;
  const listeningPromise = new Promise<Required<FakeMailListeningEvent>>((resolve) => {
    resolveListening = resolve;
  });

  spawned.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });

  const stdoutLines = createInterface({ input: spawned.stdout });
  stdoutLines.on('line', (line) => {
    logs += `${line}\n`;
    if (!line.startsWith('{')) {
      return;
    }
    try {
      const entry = JSON.parse(line) as FakeMailListeningEvent;
      if (
        entry.msg === 'listening' &&
        typeof entry.imap_addr === 'string' &&
        typeof entry.imap_host === 'string' &&
        typeof entry.imap_port === 'number' &&
        typeof entry.smtp_addr === 'string' &&
        typeof entry.smtp_host === 'string' &&
        typeof entry.smtp_port === 'number' &&
        typeof entry.pop3_addr === 'string' &&
        typeof entry.pop3_host === 'string' &&
        typeof entry.pop3_port === 'number' &&
        typeof entry.control_url === 'string'
      ) {
        resolveListening(entry as Required<FakeMailListeningEvent>);
      }
    } catch {
      // Ignore non-JSON lines.
    }
  });

  const cleanupOnProcessExit = () => {
    if (spawned.exitCode === null && spawned.signalCode === null) {
      spawned.kill('SIGKILL');
    }
  };
  process.once('exit', cleanupOnProcessExit);

  let stopPromise: Promise<void> | null = null;
  const stop = async (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      process.off('exit', cleanupOnProcessExit);
      try {
        if (spawned.exitCode === null && spawned.signalCode === null) {
          spawned.kill('SIGTERM');
        }
        await closedPromise;
      } finally {
        stdoutLines.close();
      }
    })();
    return stopPromise;
  };

  try {
    const info = await raceWithAbort(
      Promise.race([
        listeningPromise,
        errorPromise,
        closedPromise.then(({ code, signal: sig }) => {
          throw new Error(
            `outpost-fakemail exited before listening (code=${String(code)}, signal=${String(sig)}):\n${logs}`,
          );
        }),
      ]),
      options.signal,
      () => `Aborted while waiting for outpost-fakemail listening event:\n${logs}`,
    );

    await waitForReadyz(
      info.control_url,
      spawned,
      closedPromise,
      () => logs,
      options.signal,
      'outpost-fakemail',
    );

    return {
      imapAddr: info.imap_addr,
      imapHost: info.imap_host,
      imapPort: info.imap_port,
      smtpAddr: info.smtp_addr,
      smtpHost: info.smtp_host,
      smtpPort: info.smtp_port,
      pop3Addr: info.pop3_addr,
      pop3Host: info.pop3_host,
      pop3Port: info.pop3_port,
      controlUrl: info.control_url,
      username,
      password,
      logs: () => logs,
      async smtpMessages() {
        const response = await fetch(`${info.control_url}/smtp/messages`);
        if (!response.ok) {
          throw new Error(
            `fakemail smtpMessages failed (${response.status}): ${await response.text()}`,
          );
        }
        const body = (await response.json()) as { messages: FakeMailSmtpMessage[] };
        return body.messages;
      },
      async addAccount(acctUsername, acctPassword, mailboxes = []) {
        const response = await fetch(`${info.control_url}/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: acctUsername,
            password: acctPassword,
            mailboxes,
          }),
        });
        if (!response.ok) {
          throw new Error(
            `fakemail addAccount failed (${response.status}): ${await response.text()}`,
          );
        }
      },
      async setPassword(acctUsername, acctPassword) {
        const response = await fetch(`${info.control_url}/accounts/password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: acctUsername, password: acctPassword }),
        });
        if (!response.ok) {
          throw new Error(
            `fakemail setPassword failed (${response.status}): ${await response.text()}`,
          );
        }
      },
      async deliverMessage(input) {
        const response = await fetch(`${info.control_url}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: input.username ?? username,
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
          throw new Error(
            `fakemail deliverMessage failed (${response.status}): ${await response.text()}`,
          );
        }
        return (await response.json()) as { uid: number };
      },
      async messageFlags(uid, flagOptions) {
        const params = new URLSearchParams({
          username: flagOptions?.username ?? username,
          mailbox: flagOptions?.mailbox ?? 'INBOX',
          uid: String(uid),
        });
        const response = await fetch(`${info.control_url}/messages?${params.toString()}`);
        if (!response.ok) {
          throw new Error(
            `fakemail messageFlags failed (${response.status}): ${await response.text()}`,
          );
        }
        return (await response.json()) as { uid: number; flags: string[] };
      },
      async createMailbox(name, mailboxOptions) {
        const response = await fetch(`${info.control_url}/mailboxes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: mailboxOptions?.username ?? username,
            name,
            special_use: mailboxOptions?.specialUse ?? [],
          }),
        });
        if (!response.ok) {
          throw new Error(
            `fakemail createMailbox failed (${response.status}): ${await response.text()}`,
          );
        }
      },
      async deliverPop3(input) {
        const response = await fetch(`${info.control_url}/pop3/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...input,
            username: input.username ?? username,
          }),
        });
        if (!response.ok) {
          throw new Error(
            `fakemail deliverPop3 failed (${response.status}): ${await response.text()}`,
          );
        }
        return (await response.json()) as { uidl: string };
      },
      async pop3Messages(acctUsername = username) {
        const params = new URLSearchParams({ username: acctUsername });
        const response = await fetch(`${info.control_url}/pop3/messages?${params.toString()}`);
        if (!response.ok) {
          throw new Error(
            `fakemail pop3Messages failed (${response.status}): ${await response.text()}`,
          );
        }
        const body = (await response.json()) as {
          messages: { uidl: string; subject: string }[];
        };
        return body.messages;
      },
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

/**
 * Generates an isolated local TLS CA and a CA-signed leaf certificate for
 * `127.0.0.1` / `localhost` / `::1` so Outpost serves direct HTTPS and Node
 * verifies it strictly through the CA cert (via `NODE_EXTRA_CA_CERTS` or
 * `setDefaultCACertificates`).
 */
export async function generateLocalTlsMaterial(dir: string): Promise<LocalTlsMaterial> {
  const caKeyPath = path.join(dir, 'ca.key');
  const caCertPath = path.join(dir, 'ca.crt');
  const serverKeyPath = path.join(dir, 'server.key');
  const serverCsrPath = path.join(dir, 'server.csr');
  const serverCertPath = path.join(dir, 'server.crt');
  const leafExtPath = path.join(dir, 'leaf.ext');

  // Keep CN <= 64 chars (X.509 ub-common-name) and unique per generated CA so
  // OpenSSL's X509_STORE never collides multiple test CAs in the same Node process.
  const caCommonName = `Outpost Test CA ${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  await execFileAsync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-subj',
    `/CN=${caCommonName}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-addext',
    'subjectKeyIdentifier=hash',
    '-days',
    '1',
    '-keyout',
    caKeyPath,
    '-out',
    caCertPath,
  ]);

  await execFileAsync('openssl', [
    'req',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-subj',
    '/CN=localhost',
    '-keyout',
    serverKeyPath,
    '-out',
    serverCsrPath,
  ]);

  await writeFile(
    leafExtPath,
    [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth',
      'authorityKeyIdentifier=keyid:always,issuer',
      'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1',
      '',
    ].join('\n'),
    'utf8',
  );

  await execFileAsync('openssl', [
    'x509',
    '-req',
    '-in',
    serverCsrPath,
    '-CA',
    caCertPath,
    '-CAkey',
    caKeyPath,
    '-CAcreateserial',
    '-out',
    serverCertPath,
    '-days',
    '1',
    '-extfile',
    leafExtPath,
  ]);

  const [caCertPem, serverCertPem] = await Promise.all([
    readFile(caCertPath, 'utf8'),
    readFile(serverCertPath, 'utf8'),
  ]);

  return {
    caKeyPath,
    caCertPath,
    caCertPem,
    serverKeyPath,
    serverCertPath,
    serverCertPem,
  };
}

/**
 * Adds a test CA certificate to Node's default trust store for in-process `fetch`
 * calls without disabling TLS verification. Child processes spawned with
 * `NODE_EXTRA_CA_CERTS: tls.caCertPath` trust the exact same CA at startup.
 */
export function trustLocalCaCert(caCertPem: string): void {
  const normalized = caCertPem.trim();
  if (!normalized || trustedCaPems.has(normalized)) {
    return;
  }
  const current = getCACertificates('default');
  if (!current.some((existing) => existing.trim() === normalized)) {
    setDefaultCACertificates([...current, caCertPem]);
  }
  trustedCaPems.add(normalized);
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

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbortMessage: () => string,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(new Error(onAbortMessage()));
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error(onAbortMessage()));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  });
}

async function terminateChild(
  spawned: ChildProcessByStdio<null, Readable, Readable>,
  closedPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  timeoutMs = 5_000,
): Promise<void> {
  if (spawned.exitCode !== null || spawned.signalCode !== null) {
    await closedPromise;
    return;
  }
  spawned.kill('SIGTERM');
  const timeoutAbort = new AbortController();
  try {
    const exited = await Promise.race([
      closedPromise.then(() => true),
      delay(timeoutMs, false, { signal: timeoutAbort.signal }),
    ]);
    if (!exited && spawned.exitCode === null && spawned.signalCode === null) {
      spawned.kill('SIGKILL');
      await closedPromise;
    }
  } finally {
    timeoutAbort.abort();
  }
}

async function waitForReadyz(
  baseUrl: string,
  child: ChildProcessByStdio<null, Readable, Readable>,
  closedPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  getLogs: () => string,
  signal?: AbortSignal,
  processName = 'outpost',
): Promise<void> {
  const exitAbort = new AbortController();
  void closedPromise.then(() => {
    exitAbort.abort();
  });
  const combinedSignal = signal ? AbortSignal.any([signal, exitAbort.signal]) : exitAbort.signal;

  for (;;) {
    if (signal?.aborted) {
      throw new Error(`Aborted while waiting for ${baseUrl}/readyz:\n${getLogs()}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `${processName} exited before /readyz succeeded (code=${String(child.exitCode)}, signal=${String(child.signalCode)}):\n${getLogs()}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/readyz`, { signal: combinedSignal });
      if (response.ok) {
        return;
      }
    } catch {
      if (signal?.aborted) {
        throw new Error(`Aborted while waiting for ${baseUrl}/readyz:\n${getLogs()}`);
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `${processName} exited before /readyz succeeded (code=${String(child.exitCode)}, signal=${String(child.signalCode)}):\n${getLogs()}`,
        );
      }
    }
    try {
      await delay(READYZ_RETRY_INTERVAL_MS, undefined, { signal: combinedSignal });
    } catch {
      // Exited or aborted — loop header reports the exact cause immediately.
    }
  }
}

async function spawnOutpostOnce(
  binaryPath: string,
  dataDir: string,
  tls: LocalTlsMaterial,
  listenAddr: string,
  publicUrl: string,
  extraEnv?: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<{
  readonly addr: string;
  readonly baseUrl: string;
  readonly logs: () => string;
  readonly stopChild: () => Promise<void>;
}> {
  let logs = '';
  const sanitizedEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(sanitizedEnv)) {
    if (key.startsWith('OUTPOST_')) {
      delete sanitizedEnv[key];
    }
  }

  const spawned = spawn(binaryPath, ['serve'], {
    cwd: dataDir,
    env: {
      ...sanitizedEnv,
      OUTPOST_DATA_DIR: dataDir,
      OUTPOST_LISTEN_ADDR: listenAddr,
      OUTPOST_PUBLIC_URL: publicUrl,
      OUTPOST_LOG_FORMAT: 'json',
      OUTPOST_TLS_CERT_FILE: tls.serverCertPath,
      OUTPOST_TLS_KEY_FILE: tls.serverKeyPath,
      OUTPOST_HTTPS_ENFORCEMENT: 'enforce',
      ...(extraEnv ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const closedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      spawned.once('close', (code, sig) => resolve({ code, signal: sig }));
    },
  );
  const errorPromise = new Promise<never>((_resolve, reject) => {
    spawned.once('error', (error) => {
      logs += `${error.message}\n`;
      reject(error);
    });
  });

  let resolveListening!: (addr: string) => void;
  const listeningPromise = new Promise<string>((resolve) => {
    resolveListening = resolve;
  });

  spawned.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });

  const stdoutLines = createInterface({ input: spawned.stdout });
  stdoutLines.on('line', (line) => {
    logs += `${line}\n`;
    if (!line.startsWith('{')) {
      return;
    }
    try {
      const entry = JSON.parse(line) as { msg?: string; addr?: string };
      if (entry.msg === 'listening with TLS' && typeof entry.addr === 'string' && entry.addr) {
        resolveListening(entry.addr);
      }
    } catch {
      // Ignore non-JSON lines.
    }
  });

  const cleanupOnProcessExit = () => {
    if (spawned.exitCode === null && spawned.signalCode === null) {
      spawned.kill('SIGKILL');
    }
  };
  process.once('exit', cleanupOnProcessExit);

  let stopChildPromise: Promise<void> | null = null;
  const stopChild = async (): Promise<void> => {
    if (stopChildPromise) {
      return stopChildPromise;
    }
    stopChildPromise = (async () => {
      process.off('exit', cleanupOnProcessExit);
      try {
        if (spawned.exitCode === null && spawned.signalCode === null) {
          spawned.kill('SIGTERM');
        }
        await closedPromise;
      } finally {
        stdoutLines.close();
      }
    })();
    return stopChildPromise;
  };

  try {
    const addr = await Promise.race([
      listeningPromise,
      errorPromise,
      closedPromise.then(({ code, signal: sig }) => {
        throw new Error(
          `outpost exited before listening with TLS (code=${String(code)}, signal=${String(sig)}):\n${logs}`,
        );
      }),
    ]);

    const baseUrl = `https://${addr}`;
    await waitForReadyz(baseUrl, spawned, closedPromise, () => logs, signal);
    return { addr, baseUrl, logs: () => logs, stopChild };
  } catch (error) {
    await stopChild().catch(() => undefined);
    throw error;
  }
}

function isTestPushRelayServer(
  value: StartTestOutpostOptions['pushRelay'],
): value is TestPushRelayServer {
  return (
    typeof value === 'object' &&
    value !== null &&
    'relayUrl' in value &&
    typeof value.relayUrl === 'string' &&
    'caFile' in value &&
    typeof value.caFile === 'string'
  );
}

/**
 * Spins up a real compiled `./cmd/outpost` binary over direct local TLS with an
 * ephemeral loopback port matching `OUTPOST_PUBLIC_URL` and an isolated temp data
 * directory, waiting on the structured `listening with TLS` log event + `/readyz`.
 */
export async function startTestOutpostServer(
  options: StartTestOutpostOptions = {},
): Promise<TestOutpostServer> {
  const binaryPath = await resolveOutpostBinary(options.binaryPath);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-int-'));
  const dataDir = path.join(tempDir, 'data');
  const tlsDir = path.join(tempDir, 'tls');
  let fakeMail: TestFakeMailServer | null = null;
  let pushRelay: TestPushRelayServer | null = null;
  let ownsPushRelay = false;

  try {
    if (options.fakeMail) {
      const fakeMailOptions: StartTestFakeMailOptions =
        options.fakeMail === true
          ? { signal: options.signal }
          : { signal: options.signal, ...options.fakeMail };
      fakeMail = await startTestFakeMailServer(fakeMailOptions);
    }

    if (options.pushRelay) {
      if (isTestPushRelayServer(options.pushRelay)) {
        pushRelay = options.pushRelay;
      } else {
        const pushRelayOptions: StartTestPushRelayOptions =
          options.pushRelay === true
            ? { signal: options.signal }
            : { signal: options.signal, ...options.pushRelay };
        pushRelay = await startTestPushRelayServer(pushRelayOptions);
        ownsPushRelay = true;
      }
    }

    await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(tlsDir, { recursive: true })]);
    const tls = await generateLocalTlsMaterial(tlsDir);
    trustLocalCaCert(tls.caCertPem);

    const mergedExtraEnv: Record<string, string> = {
      ...(pushRelay
        ? {
            OUTPOST_MOBILE_PUSH_RELAY_URL: pushRelay.relayUrl,
            OUTPOST_MOBILE_PUSH_RELAY_CA_FILE: pushRelay.caFile,
          }
        : {}),
      ...(options.extraEnv ?? {}),
    };

    let running: {
      readonly addr: string;
      readonly baseUrl: string;
      readonly logs: () => string;
      readonly stopChild: () => Promise<void>;
    } | null = null;
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_PORT_BIND_ATTEMPTS; attempt += 1) {
      const port = await allocateLoopbackPort();
      const listenAddr = `127.0.0.1:${port}`;
      const publicUrl = `https://${listenAddr}`;
      try {
        running = await spawnOutpostOnce(
          binaryPath,
          dataDir,
          tls,
          listenAddr,
          publicUrl,
          mergedExtraEnv,
          options.signal,
        );
        break;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (attempt < MAX_PORT_BIND_ATTEMPTS && /address already in use/i.test(message)) {
          continue;
        }
        throw error;
      }
    }

    if (!running) {
      throw lastError ?? new Error('Failed to start Outpost test server');
    }

    const active = running;
    const activeFakeMail = fakeMail;
    const activePushRelay = pushRelay;
    let stopPromise: Promise<void> | null = null;
    const stop = async (): Promise<void> => {
      if (stopPromise) {
        return stopPromise;
      }
      stopPromise = (async () => {
        try {
          await Promise.all([
            active.stopChild(),
            activeFakeMail ? activeFakeMail.stop() : Promise.resolve(),
            ownsPushRelay && activePushRelay ? activePushRelay.stop() : Promise.resolve(),
          ]);
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      })();
      return stopPromise;
    };

    const createApiClient = (accessToken: string): OutpostApiClient =>
      createOutpostClient({
        baseUrl: active.baseUrl,
        auth: {
          mode: 'bearer',
          getAccessToken: () => accessToken,
        },
      });

    const bootstrapMobileSession = async (
      sessionOptions: BootstrapMobileSessionOptions = {},
    ): Promise<TestMobileSession> => {
      const email = sessionOptions.email ?? 'admin@example.test';
      const username = sessionOptions.username ?? 'admin';
      const password = sessionOptions.password ?? 'correct horse battery staple';

      const setupResp = await fetch(`${active.baseUrl}/api/v1/auth/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: active.baseUrl,
        },
        body: JSON.stringify({ email, username, password }),
      });
      if (setupResp.status !== 201) {
        throw new Error(
          `POST /api/v1/auth/setup failed (${setupResp.status}): ${await setupResp.text()}`,
        );
      }
      const sessionCookie = extractSessionCookie(setupResp);

      const pairResp = await fetch(`${active.baseUrl}/api/v1/me/security/mobile-pairing`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Origin: active.baseUrl,
        },
      });
      if (pairResp.status !== 201) {
        throw new Error(
          `POST /api/v1/me/security/mobile-pairing failed (${pairResp.status}): ${await pairResp.text()}`,
        );
      }
      const pairing = (await pairResp.json()) as {
        code: string;
        expires_at: string;
        instance_url: string;
        version: number;
      };

      const exchangeResp = await fetch(`${active.baseUrl}/api/v1/auth/mobile-pairing/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: pairing.code,
          device_name: sessionOptions.deviceName ?? 'Node Integration Test Device',
          device_platform: sessionOptions.devicePlatform ?? 'ios',
          app_version: sessionOptions.appVersion ?? '0.1.0-test',
          mobile_protocol_revision: sessionOptions.mobileProtocolRevision ?? 1,
        }),
      });
      if (exchangeResp.status !== 200) {
        throw new Error(
          `POST /api/v1/auth/mobile-pairing/exchange failed (${exchangeResp.status}): ${await exchangeResp.text()}`,
        );
      }
      const tokens = (await exchangeResp.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
        family_id: string;
        scope: string;
      };

      const apiClient = createApiClient(tokens.access_token);
      const meResult = await apiClient.GET('/api/v1/me');
      if (meResult.response.status !== 200 || !meResult.data) {
        throw new Error(
          `GET /api/v1/me with mobile Bearer token failed (${meResult.response.status})`,
        );
      }

      return {
        userId: meResult.data.id,
        email,
        username,
        password,
        sessionCookie,
        familyId: tokens.family_id,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresIn: tokens.expires_in,
        scope: tokens.scope,
        pairingInstanceUrl: pairing.instance_url,
        apiClient,
      };
    };

    return {
      baseUrl: active.baseUrl,
      addr: active.addr,
      dataDir,
      tempDir,
      tls,
      fakeMail: activeFakeMail,
      pushRelay: activePushRelay,
      logs: active.logs,
      bootstrapMobileSession,
      createApiClient,
      stop,
    };
  } catch (error) {
    await Promise.all([
      fakeMail?.stop().catch(() => undefined),
      ownsPushRelay ? pushRelay?.stop().catch(() => undefined) : Promise.resolve(),
    ]);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Connects a Local bridge IMAP (+ optional SMTP) Mail Account against `fakeMail`
 * using the signed-in mobile session's Bearer client, and optionally configures
 * `mail_undo_send_seconds` (defaulting to `0` so sends submit immediately).
 */
export async function connectFakeMailAccount(
  session: TestMobileSession,
  fakeMail: TestFakeMailServer,
  options: ConnectFakeMailAccountOptions = {},
): Promise<components['schemas']['MailAccountResource']> {
  const includeSmtp = options.includeSmtp ?? true;
  const accountUsername = options.username ?? fakeMail.username;
  const accountPassword = options.password ?? fakeMail.password;

  const createResult = await session.apiClient.POST('/api/v1/mail/accounts', {
    body: {
      name: options.name ?? 'Personal',
      email: options.email ?? accountUsername,
      color: options.color ?? '#3b82f6',
      provider: 'generic',
      imap_host: fakeMail.imapHost,
      imap_port: fakeMail.imapPort,
      imap_security: 'local_bridge',
      imap_username: accountUsername,
      imap_password: accountPassword,
      ...(includeSmtp
        ? {
            smtp_host: fakeMail.smtpHost,
            smtp_port: fakeMail.smtpPort,
            smtp_security: 'local_bridge',
            smtp_username: accountUsername,
            smtp_password: accountPassword,
          }
        : {}),
    },
  });
  if (createResult.response.status !== 201) {
    throw new Error(
      `POST /api/v1/mail/accounts failed (${createResult.response.status}): ${JSON.stringify(createResult.error)}`,
    );
  }
  const account = requireData(createResult);

  const undoSendSeconds = options.undoSendSeconds === undefined ? 0 : options.undoSendSeconds;
  if (undoSendSeconds !== null) {
    const prefsResult = await session.apiClient.GET('/api/v1/me/preferences');
    if (prefsResult.response.status !== 200) {
      throw new Error(`GET /api/v1/me/preferences failed (${prefsResult.response.status})`);
    }
    const etag = prefsResult.response.headers.get('etag');
    if (!etag) {
      throw new Error('GET /api/v1/me/preferences response missing ETag header');
    }
    const patchResult = await session.apiClient.PATCH('/api/v1/me/preferences', {
      params: {
        header: {
          'If-Match': etag,
        },
      },
      body: {
        mail_undo_send_seconds: undoSendSeconds,
      },
    });
    if (patchResult.response.status !== 200) {
      throw new Error(
        `PATCH /api/v1/me/preferences failed (${patchResult.response.status}): ${JSON.stringify(patchResult.error)}`,
      );
    }
  }

  return account;
}

/**
 * Waits event-driven over the live `GET /api/v1/events?pillars=mail` SSE stream
 * until the given Mail Outbox entry reaches a terminal state (`sent` or
 * `failed`), with zero sleeps or polling timers.
 */
export async function waitForMailOutboxTerminal(
  server: TestOutpostServer,
  session: TestMobileSession,
  outboxId: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<components['schemas']['MailOutboxResource']> {
  const streamAbort = new AbortController();
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveTerminal!: (outbox: components['schemas']['MailOutboxResource']) => void;
  let rejectTerminal!: (error: unknown) => void;
  const terminalPromise = new Promise<components['schemas']['MailOutboxResource']>(
    (resolve, reject) => {
      resolveTerminal = resolve;
      rejectTerminal = reject;
    },
  );

  const finishSuccess = (outbox: components['schemas']['MailOutboxResource']) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveTerminal(outbox);
  };

  const finishError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectTerminal(error);
  };

  const checkOutbox = () => {
    if (settled) {
      return;
    }
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) {
            return;
          }
          const result = await session.apiClient.GET('/api/v1/mail/outbox/{id}', {
            params: { path: { id: outboxId } },
          });
          if (result.response.status !== 200 || !result.data) {
            finishError(
              new Error(
                `GET /api/v1/mail/outbox/${outboxId} failed (${result.response.status}): ${JSON.stringify(result.error)}`,
              ),
            );
            return;
          }
          if (result.data.status === 'sent' || result.data.status === 'failed') {
            finishSuccess(result.data);
            return;
          }
          if (!recheckQueued) {
            return;
          }
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      checkOutbox();
    },
    onEvent() {
      checkOutbox();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `Mail SSE stream ended before outbox ${outboxId} reached terminal state (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await terminalPromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

/**
 * Inspects `outpost-fakemail`'s recorded SMTP submissions and asserts exact-once
 * delivery matching `expected`.
 */
export async function assertSingleSmtpDelivery(
  fakeMail: TestFakeMailServer,
  expected: ExpectedSmtpDelivery,
): Promise<FakeMailSmtpMessage> {
  const messages = await fakeMail.smtpMessages();
  assert.equal(
    messages.length,
    1,
    `Expected exact-once SMTP delivery (1 message), got ${messages.length}: ${JSON.stringify(
      messages.map((m) => ({ from: m.from, to: m.to })),
    )}`,
  );
  const delivered = messages[0]!;
  if (expected.from !== undefined) {
    assert.equal(delivered.from, expected.from);
  }
  assert.deepEqual([...delivered.to], [...expected.to]);
  if (expected.subject !== undefined) {
    assert.match(
      delivered.data,
      new RegExp(`^Subject:\\s*${expected.subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?$`, 'm'),
      `Expected delivered MIME message to include Subject "${expected.subject}", got:\n${delivered.data}`,
    );
  }
  if (expected.bodyContains !== undefined) {
    assert.ok(
      delivered.data.includes(expected.bodyContains),
      `Expected delivered MIME message to contain "${expected.bodyContains}", got:\n${delivered.data}`,
    );
  }
  return delivered;
}

let cachedBuiltFakeS3BinaryPromise: Promise<string> | null = null;

/**
 * Locates the pre-built `outpost-fakes3` binary from `OUTPOST_FAKES3_BIN` (set
 * by CI) or builds `./cmd/outpost-fakes3` once per Node test process.
 */
export async function resolveFakeS3Binary(): Promise<string> {
  const fromEnv = process.env.OUTPOST_FAKES3_BIN?.trim();
  if (fromEnv) {
    if (!(await isExecutable(fromEnv))) {
      throw new Error(`OUTPOST_FAKES3_BIN is not executable: ${fromEnv}`);
    }
    return fromEnv;
  }
  if (!cachedBuiltFakeS3BinaryPromise) {
    cachedBuiltFakeS3BinaryPromise = (async () => {
      const buildDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-fakes3-bin-'));
      process.once('exit', () => {
        try {
          rmSync(buildDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      });
      const outPath = path.join(buildDir, 'outpost-fakes3');
      await execFileAsync('go', ['build', '-o', outPath, './cmd/outpost-fakes3'], {
        cwd: REPO_ROOT,
      });
      return outPath;
    })().catch((error) => {
      cachedBuiltFakeS3BinaryPromise = null;
      throw error;
    });
  }
  return cachedBuiltFakeS3BinaryPromise;
}

export interface TestFakeS3Server {
  readonly url: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly buckets: readonly string[];
  stop(): Promise<void>;
}

interface FakeS3ListeningEvent {
  readonly msg?: string;
  readonly url?: string;
  readonly region?: string;
  readonly access_key_id?: string;
  readonly secret_access_key?: string;
  readonly buckets?: string[];
}

/**
 * Starts a compiled `./cmd/outpost-fakes3` loopback SigV4-verifying fake S3
 * server and resolves once it prints its `listening` event.
 */
export async function startTestFakeS3Server(
  options: { readonly buckets?: readonly string[] } = {},
): Promise<TestFakeS3Server> {
  const binaryPath = await resolveFakeS3Binary();
  const buckets = options.buckets ?? ['outpost-test'];
  let logs = '';
  const spawned = spawn(binaryPath, ['-buckets', buckets.join(',')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      spawned.once('close', (code, sig) => resolve({ code, signal: sig }));
    },
  );
  const errorPromise = new Promise<never>((_resolve, reject) => {
    spawned.once('error', (error) => {
      logs += `${error.message}\n`;
      reject(error);
    });
  });
  spawned.stderr.on('data', (chunk) => {
    logs += String(chunk);
  });
  const stdoutLines = createInterface({ input: spawned.stdout });
  const listeningPromise = new Promise<Required<FakeS3ListeningEvent>>((resolve) => {
    stdoutLines.on('line', (line) => {
      logs += `${line}\n`;
      try {
        const entry = JSON.parse(line) as FakeS3ListeningEvent;
        if (entry.msg === 'listening' && typeof entry.url === 'string') {
          resolve(entry as Required<FakeS3ListeningEvent>);
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });
  });
  const cleanupOnProcessExit = () => {
    if (spawned.exitCode === null && spawned.signalCode === null) {
      spawned.kill('SIGKILL');
    }
  };
  process.once('exit', cleanupOnProcessExit);
  const stop = async () => {
    process.off('exit', cleanupOnProcessExit);
    if (spawned.exitCode === null && spawned.signalCode === null) {
      spawned.kill('SIGTERM');
    }
    await closedPromise;
    stdoutLines.close();
  };
  try {
    const info = await Promise.race([
      listeningPromise,
      errorPromise,
      closedPromise.then(({ code, signal: sig }) => {
        throw new Error(
          `outpost-fakes3 exited before listening (code=${String(code)}, signal=${String(sig)}):\n${logs}`,
        );
      }),
    ]);
    return {
      url: info.url,
      region: info.region,
      accessKeyId: info.access_key_id,
      secretAccessKey: info.secret_access_key,
      buckets: info.buckets,
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

/**
 * Points `session`'s Workspace at `fakeS3` through the Admin storage API (the
 * bootstrapped session is the Instance's first Admin), so Drive mutations queue
 * durable S3 jobs and answer `202`.
 */
export async function attachWorkspaceS3(
  server: TestOutpostServer,
  session: TestMobileSession,
  fakeS3: TestFakeS3Server,
  options: { readonly bucket?: string; readonly prefix?: string } = {},
): Promise<void> {
  const response = await fetch(
    `${server.baseUrl}/api/v1/admin/users/${encodeURIComponent(session.userId)}/storage`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: session.sessionCookie,
        Origin: server.baseUrl,
      },
      body: JSON.stringify({
        backend: 's3',
        s3: {
          endpoint: fakeS3.url,
          region: fakeS3.region,
          bucket: options.bucket ?? fakeS3.buckets[0],
          prefix: options.prefix ?? `ws-${randomUUID()}`,
          write: true,
          delete: true,
          path_style: true,
          access_key_id: fakeS3.accessKeyId,
          secret_access_key: fakeS3.secretAccessKey,
        },
      }),
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `PUT /api/v1/admin/users/{id}/storage failed (${response.status}): ${await response.text()}`,
    );
  }
}
