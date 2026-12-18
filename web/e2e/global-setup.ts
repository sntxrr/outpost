import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  generateLoopbackTLSCert,
  prepareExtraCACertsFile,
  startHTTPSProxy,
  trustTLSCert,
  type LoopbackTLSCert,
} from './tls';

const binary = fileURLToPath(new URL('../../outpost', import.meta.url));
const defaultAdmin = { email: 'admin@example.test', password: 'outpost smoke admin password' };

function extractSessionCookie(headers: Headers): string {
  const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const header of cookies) {
    const match = /^(?:__Host-)?outpost_session=([^;]+)/.exec(header);
    if (match?.[1]) return match[1];
  }
  throw new Error(`Expected outpost_session cookie from auth response, got: ${JSON.stringify(cookies)}`);
}

async function withServeDir<T>(dir: string, tlsCert: LoopbackTLSCert, fn: (origin: string) => Promise<T>): Promise<T> {
  const proxy = await startHTTPSProxy(tlsCert);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OUTPOST_')));
  const child = spawn(binary, ['serve'], {
    cwd: dir,
    env: {
      ...env,
      OUTPOST_DATA_DIR: dir,
      OUTPOST_LISTEN_ADDR: '127.0.0.1:0',
      OUTPOST_PUBLIC_URL: proxy.origin,
      OUTPOST_TRUSTED_PROXIES: '127.0.0.1/32',
      OUTPOST_LOG_FORMAT: 'json',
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
      // ignore non-JSON lines
    }
  });
  try {
    const upstreamOrigin = await Promise.race([
      listeningPromise,
      closed.then(() => {
        throw new Error(`outpost serve exited early during E2E template setup:\n${logs}`);
      }),
    ]);
    proxy.setUpstream(upstreamOrigin);
    for (;;) {
      try {
        const resp = await fetch(proxy.origin + '/readyz');
        if (resp.ok) break;
      } catch {
        // Socket can bind briefly before HTTP handlers accept requests.
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`outpost serve exited early during E2E template setup:\n${logs}`);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return await fn(proxy.origin);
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
      await proxy.close();
    }
  }
}

async function warmAdminTemplate(root: string, emptyDir: string, tlsCert: LoopbackTLSCert): Promise<void> {
  const adminDir = join(root, 'admin');
  await cp(emptyDir, adminDir, { recursive: true });
  const adminSession = await withServeDir(adminDir, tlsCert, async (origin) => {
    const resp = await fetch(origin + '/api/v1/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(defaultAdmin),
    });
    if (!resp.ok) {
      throw new Error(`E2E admin template setup failed (${resp.status}): ${await resp.text()}`);
    }
    return { cookie: extractSessionCookie(resp.headers), body: await resp.json() };
  });
  await writeFile(join(root, 'admin.session.json'), JSON.stringify(adminSession));
}

async function warmDriveSeedTemplate(root: string, emptyDir: string, tlsCert: LoopbackTLSCert): Promise<void> {
  const key = createHash('sha256').update(`${defaultAdmin.email}\0${defaultAdmin.password}`).digest('hex').slice(0, 16);
  const driveDir = join(root, `drive-seed-${key}`);
  await cp(emptyDir, driveDir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OUTPOST_')));
  await promisify(execFile)(binary, ['bootstrap', '--username', 'drive-smoke'], {
    cwd: driveDir,
    env: {
      ...env,
      OUTPOST_DATA_DIR: driveDir,
      OUTPOST_BOOTSTRAP_ADMIN_EMAIL: defaultAdmin.email,
      OUTPOST_BOOTSTRAP_ADMIN_PASSWORD: defaultAdmin.password,
    },
  });
  const reports = join(driveDir, 'storage', 'users', 'drive-smoke', 'Files', 'Reports');
  await mkdir(reports, { recursive: true });
  await writeFile(join(reports, 'Budget [draft].txt'), 'Existing test file');
  await writeFile(join(reports, 'Summary.txt'), 'Second existing test file');
  await writeFile(join(reports, '.hidden.txt'), 'Hidden test file');
  await mkdir(join(reports, '.Project'));
  await writeFile(join(reports, '.Project', 'draft.txt'), 'Hidden descendant');
  await writeFile(join(reports, '.DS_Store'), 'Ignore even when showing hidden files');
  const workspace = join(driveDir, 'storage', 'users', 'drive-smoke');
  await Promise.all(['Photos', 'Music', 'Videos'].map((folder) => mkdir(join(workspace, folder))));
  await writeFile(join(workspace, 'Photos', 'Photo.txt'), 'Photo fixture');
  await mkdir(join(workspace, 'Photos', 'Albums'));
  await writeFile(join(workspace, 'Photos', 'Albums', 'Album.txt'), 'Album fixture');
  await writeFile(join(workspace, 'Videos', 'Video.txt'), 'Video fixture');

  const session = await withServeDir(driveDir, tlsCert, async (origin) => {
    const resp = await fetch(origin + '/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ identifier: defaultAdmin.email, password: defaultAdmin.password }),
    });
    if (!resp.ok) {
      throw new Error(`E2E driveSeed login failed (${resp.status}): ${await resp.text()}`);
    }
    return { cookie: extractSessionCookie(resp.headers), body: await resp.json() };
  });
  await writeFile(join(root, `drive-seed-${key}.session.json`), JSON.stringify(session));
}

export default async function globalSetup() {
  const root = await mkdtemp(join(tmpdir(), 'outpost-e2e-templates-'));
  try {
    // Generate one shared self-signed loopback TLS cert/key for the entire run
    // and export it to Playwright workers via NODE_EXTRA_CA_CERTS so Node fetch
    // clients verify TLS against this cert without disabling TLS globally.
    const tlsCert = await generateLoopbackTLSCert(root);
    trustTLSCert(tlsCert.cert);
    process.env.OUTPOST_E2E_TLS_CERT = tlsCert.certPath;
    process.env.OUTPOST_E2E_TLS_KEY = tlsCert.keyPath;
    process.env.OUTPOST_E2E_TLS_SPKI_HASH = tlsCert.spkiHash;
    process.env.NODE_EXTRA_CA_CERTS = await prepareExtraCACertsFile(root, tlsCert.certPath, tlsCert.cert);

    const emptyDir = join(root, 'empty');
    await mkdir(emptyDir, { recursive: true });
    await withServeDir(emptyDir, tlsCert, async () => {});

    // Pre-bootstrap admin and default driveSeed templates in parallel so workers
    // never race on seeding or repeat production Argon2id hashes during test setup.
    await Promise.all([
      warmAdminTemplate(root, emptyDir, tlsCert),
      warmDriveSeedTemplate(root, emptyDir, tlsCert),
    ]);

    process.env.OUTPOST_E2E_TEMPLATES_DIR = root;
    return async () => {
      await rm(root, { force: true, recursive: true });
    };
  } catch (error) {
    await rm(root, { force: true, recursive: true });
    throw error;
  }
}
