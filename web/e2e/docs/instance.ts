import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from '@playwright/test';
import { startHTTPSProxy, type LocalHTTPSProxy } from '../tls';
import { sanitizeInstanceEnv } from './stabilize';

const execFileAsync = promisify(execFile);

const defaultOutpostBinary = fileURLToPath(new URL('../../../outpost', import.meta.url));
const defaultSeedBinary = fileURLToPath(new URL('../../../outpost-seed', import.meta.url));

export interface ShowcaseSeedResult {
  mode: string;
  data_dir: string;
  user_id: string;
  workspace_id: string;
  email: string;
  username: string;
  password: string;
  anchor: string;
  mail_account_id?: string;
}

export interface DocsInstance {
  origin: string;
  dataDir: string;
  seed: ShowcaseSeedResult;
  stop: () => Promise<void>;
}

/**
 * Starts an isolated throwaway Outpost Instance seeded with the deterministic
 * Showcase Workspace (`outpost-seed -showcase`). Uses a fresh temp data folder,
 * strips inherited `OUTPOST_*` env vars, and binds an OS-assigned loopback port.
 */
export async function startShowcaseInstance(): Promise<DocsInstance> {
  const outpostBinary = process.env.OUTPOST_DOCS_BIN || defaultOutpostBinary;
  const seedBinary = process.env.OUTPOST_DOCS_SEED_BIN || defaultSeedBinary;
  const docsTimeZone = process.env.OUTPOST_DOCS_TZ?.trim() || 'America/Los_Angeles';
  const baseEnv = {
    ...sanitizeInstanceEnv(process.env),
    TZ: docsTimeZone,
  };
  const configuredDataDir = process.env.OUTPOST_DOCS_DATA_DIR?.trim();
  const dataDir = configuredDataDir || await mkdtemp(join(tmpdir(), 'outpost-docs-data-'));
  if (configuredDataDir) {
    await mkdir(dataDir, { recursive: true });
  }

  let child: ChildProcess | undefined;
  let stdoutReader: ReturnType<typeof createInterface> | undefined;
  let proxy: LocalHTTPSProxy | undefined;
  let logs = '';

  const cleanupDir = async () => {
    await rm(dataDir, { recursive: true, force: true });
  };

  try {
    proxy = await startHTTPSProxy();

    const seedEnv: Record<string, string> = {
      ...baseEnv,
      OUTPOST_DATA_DIR: dataDir,
      OUTPOST_PUBLIC_URL: proxy.origin,
    };
    const { stdout: seedStdout } = await execFileAsync(
      seedBinary,
      ['-showcase', '-json', '-quiet', '-data-dir', dataDir],
      { env: seedEnv, maxBuffer: 10 * 1024 * 1024 },
    );
    const seed = JSON.parse(seedStdout) as ShowcaseSeedResult;
    if (!seed.email || !seed.password || !seed.anchor) {
      throw new Error(`outpost-seed -showcase returned incomplete metadata: ${seedStdout}`);
    }

    child = spawn(outpostBinary, ['serve'], {
      cwd: dataDir,
      env: {
        ...baseEnv,
        OUTPOST_DATA_DIR: dataDir,
        OUTPOST_LISTEN_ADDR: '127.0.0.1:0',
        OUTPOST_PUBLIC_URL: proxy.origin,
        OUTPOST_TRUSTED_PROXIES: '127.0.0.1/32',
        OUTPOST_LOG_FORMAT: 'json',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const closed = new Promise<void>((resolve) => child!.once('close', () => resolve()));
    let resolveListening!: (upstream: string) => void;
    const listeningPromise = new Promise<string>((resolve) => {
      resolveListening = resolve;
    });

    child.on('error', (error) => {
      logs += error.message + '\n';
    });
    child.stderr?.on('data', (chunk) => {
      logs += String(chunk);
    });
    stdoutReader = createInterface({ input: child.stdout! });
    stdoutReader.on('line', (line) => {
      logs += line + '\n';
      if (!line.startsWith('{')) return;
      try {
        const entry = JSON.parse(line) as { msg?: string; addr?: string };
        if (entry.msg === 'listening' && entry.addr) {
          resolveListening('http://' + entry.addr);
        }
      } catch {
        // Ignore non-JSON log lines.
      }
    });

    // Wait event-driven for either the bound listening address or an early exit.
    const upstreamOrigin = await Promise.race([
      listeningPromise,
      closed.then(() => {
        throw new Error(`outpost serve exited before listening:\n${logs}`);
      }),
    ]);
    proxy.setUpstream(upstreamOrigin);
    const origin = proxy.origin;

    // Confirm /readyz serves HTTP 200 through the local HTTPS proxy (bounded by Playwright's beforeAll timeout).
    await expect.poll(async () => {
      if (child!.exitCode !== null || child!.signalCode !== null) {
        return 'exited';
      }
      try {
        const response = await fetch(origin + '/readyz', { signal: AbortSignal.timeout(1_000) });
        if (response.ok) return 'ready';
      } catch {
        // Socket can bind briefly before HTTP handlers accept requests.
      }
      return 'starting';
    }, {
      message: `outpost serve at ${origin} becomes ready\n${logs}`,
      intervals: [25, 50, 100],
    }).toBe('ready');

    const stop = async () => {
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          const timeout = new AbortController();
          try {
            const stopped = await Promise.race([
              closed.then(() => true),
              delay(13_000, false, { signal: timeout.signal }),
            ]);
            if (!stopped) {
              child.kill('SIGKILL');
              await closed;
            }
          } finally {
            timeout.abort();
          }
        }
      } finally {
        stdoutReader?.close();
        await proxy?.close();
        await cleanupDir();
      }
    };

    return { origin, dataDir, seed, stop };
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    stdoutReader?.close();
    await proxy?.close();
    await cleanupDir();
    throw error;
  }
}
