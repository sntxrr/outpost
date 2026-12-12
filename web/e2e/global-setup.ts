import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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

async function withServeDir<T>(dir: string, fn: (origin: string) => Promise<T>): Promise<T> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OUTPOST_')));
  const child = spawn(binary, ['serve'], {
    cwd: dir,
    env: {
      ...env,
      OUTPOST_DATA_DIR: dir,
      OUTPOST_LISTEN_ADDR: '127.0.0.1:0',
      OUTPOST_PUBLIC_URL: 'http://127.0.0.1',
      OUTPOST_LOG_FORMAT: 'json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let origin: string | undefined;
  let logs = '';
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.stderr.on('data', (d) => { logs += String(d); });
  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => {
    logs += line + '\n';
    if (!line.startsWith('{')) return;
    try {
      const entry = JSON.parse(line);
      if (entry.msg === 'listening') origin = 'http://' + entry.addr;
    } catch {
      // ignore non-JSON lines
    }
  });
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (origin) {
        try {
          const resp = await fetch(origin + '/readyz', { signal: AbortSignal.timeout(1_000) });
          if (resp.ok) break;
        } catch {
          // retry until ready
        }
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`outpost serve exited early during E2E template setup:\n${logs}`);
      }
      await setTimeout(15);
    }
    if (!origin) {
      throw new Error(`outpost serve did not become ready during E2E template setup:\n${logs}`);
    }
    return await fn(origin);
  } finally {
    child.kill('SIGTERM');
    const stopped = await Promise.race([closed.then(() => true), setTimeout(10_000, false)]);
    if (!stopped) {
      child.kill('SIGKILL');
      await closed;
    }
    stdout.close();
  }
}

async function warmAdminTemplate(root: string, emptyDir: string): Promise<void> {
  const adminDir = join(root, 'admin');
  await cp(emptyDir, adminDir, { recursive: true });
  const adminSession = await withServeDir(adminDir, async (origin) => {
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

async function warmDriveSeedTemplate(root: string, emptyDir: string): Promise<void> {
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

  const session = await withServeDir(driveDir, async (origin) => {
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
  const emptyDir = join(root, 'empty');
  await mkdir(emptyDir, { recursive: true });
  await withServeDir(emptyDir, async () => {});

  // Pre-bootstrap admin and default driveSeed templates in parallel so workers
  // never race on seeding or repeat production Argon2id hashes during test setup.
  await Promise.all([
    warmAdminTemplate(root, emptyDir),
    warmDriveSeedTemplate(root, emptyDir),
  ]);

  process.env.OUTPOST_E2E_TEMPLATES_DIR = root;
  return async () => {
    await rm(root, { force: true, recursive: true });
  };
}
