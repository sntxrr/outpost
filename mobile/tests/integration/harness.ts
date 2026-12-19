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

import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';

import type { StorageRootPaths } from '../../src/storage/paths';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MAX_PORT_BIND_ATTEMPTS = 3;
const READYZ_RETRY_INTERVAL_MS = 25;

let cachedBuiltBinaryPromise: Promise<string> | null = null;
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

export interface StartTestOutpostOptions {
  readonly binaryPath?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Optional AbortSignal (e.g. `t.signal` from `node:test`) to cancel readiness wait cleanly. */
  readonly signal?: AbortSignal;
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

async function waitForReadyz(
  baseUrl: string,
  child: ChildProcessByStdio<null, Readable, Readable>,
  closedPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  getLogs: () => string,
  signal?: AbortSignal,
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
        `outpost exited before /readyz succeeded (code=${String(child.exitCode)}, signal=${String(child.signalCode)}):\n${getLogs()}`,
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
          `outpost exited before /readyz succeeded (code=${String(child.exitCode)}, signal=${String(child.signalCode)}):\n${getLogs()}`,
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

  try {
    await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(tlsDir, { recursive: true })]);
    const tls = await generateLocalTlsMaterial(tlsDir);
    trustLocalCaCert(tls.caCertPem);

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
          options.extraEnv,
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
    let stopPromise: Promise<void> | null = null;
    const stop = async (): Promise<void> => {
      if (stopPromise) {
        return stopPromise;
      }
      stopPromise = (async () => {
        try {
          await active.stopChild();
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
      logs: active.logs,
      bootstrapMobileSession,
      createApiClient,
      stop,
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
