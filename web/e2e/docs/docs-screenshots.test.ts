import { createRequire } from 'node:module';
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  comparePNGs,
  DEFAULT_IMAGE_DIFF_OPTIONS,
  formatShotSummary,
  optimizePNGFile,
  OXIPNG_ARGS,
  resolveOxipngBin,
  writeImageIfChanged,
  type ShotWriteResult,
} from './image-diff';
import { resolveShotOutputPath } from './paths';
import { LIGHT_DEFAULT_THEME, SHOTS, TOKYO_NIGHT_THEME } from './screenshots';
import {
  sanitizeInstanceEnv,
  stabilizeAdminOverview,
  stabilizeAdminReadings,
  stabilizeDAVSetup,
  stabilizeShareLinks,
  stableAvatarHue,
} from './stabilize';

const require = createRequire(import.meta.url);
const { PNG } = require('playwright-core/lib/utilsBundle') as {
  PNG: {
    new (opts: { width: number; height: number }): { data: Buffer; width: number; height: number };
    sync: {
      read(buffer: Buffer): { data: Buffer; width: number; height: number };
      write(png: { data: Buffer; width: number; height: number }): Buffer;
    };
  };
};

function solidPNG(width: number, height: number, rgba: readonly [number, number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgba[0];
    png.data[i + 1] = rgba[1];
    png.data[i + 2] = rgba[2];
    png.data[i + 3] = rgba[3];
  }
  return PNG.sync.write(png);
}

function paintBlock(
  base: Buffer,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgba: readonly [number, number, number, number],
): Buffer {
  const png = PNG.sync.read(base);
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = (y * png.width + x) * 4;
      png.data[idx] = rgba[0];
      png.data[idx + 1] = rgba[1];
      png.data[idx + 2] = rgba[2];
      png.data[idx + 3] = rgba[3];
    }
  }
  return PNG.sync.write(png);
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'outpost-docs-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('image-diff', () => {
  it('reports identical PNGs as unchanged', () => {
    const img = solidPNG(40, 40, [250, 250, 252, 255]);
    const result = comparePNGs(img, img);
    expect(result.changed).toBe(false);
    expect(result.reason).toBe('identical');
  });

  it('ignores tiny sub-threshold pixel noise', () => {
    const base = solidPNG(100, 100, [240, 240, 245, 255]);
    // Flip a single pixel well below the 0.05% diff ratio allowance.
    const noisy = paintBlock(base, 10, 10, 1, 1, [30, 80, 200, 255]);
    const result = comparePNGs(base, noisy);
    expect(result.changed).toBe(false);
    expect(result.reason).toBe('identical');
  });

  it('detects a small text-sized change on a full 2880x1800 screenshot', () => {
    const base = solidPNG(2880, 1800, [245, 246, 250, 255]);
    // 30x20 px = 600 pixels (roughly a single version tag or badge change).
    const edited = paintBlock(base, 400, 200, 30, 20, [20, 60, 220, 255]);
    const result = comparePNGs(base, edited);
    expect(result.changed).toBe(true);
    expect(result.reason).toBe('pixels');
    expect(result.message).toContain('pixels');
  });

  it('detects visible visual changes above threshold', () => {
    const base = solidPNG(100, 100, [240, 240, 245, 255]);
    // 20x20 block = 400 / 10000 = 4% changed pixels.
    const edited = paintBlock(base, 10, 10, 20, 20, [20, 60, 220, 255]);
    const result = comparePNGs(base, edited);
    expect(result.changed).toBe(true);
    expect(result.reason).toBe('pixels');
    expect(result.message).toContain('pixels');
  });

  it('detects dimension changes without throwing', () => {
    const small = solidPNG(40, 40, [240, 240, 245, 255]);
    const wide = solidPNG(80, 40, [240, 240, 245, 255]);
    const result = comparePNGs(small, wide);
    expect(result.changed).toBe(true);
    expect(result.reason).toBe('dimensions');
  });

  it('treats corrupt existing PNG bytes as changed so they get replaced', () => {
    const valid = solidPNG(40, 40, [240, 240, 245, 255]);
    const result = comparePNGs(Buffer.from('not a png'), valid);
    expect(result.changed).toBe(true);
    expect(result.reason).toBe('invalid');
  });

  it('creates missing files, skips unchanged files without touching mtime, and updates changed files', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'nested', 'outpost-tasks.png');
    const first = solidPNG(100, 100, [245, 245, 250, 255]);

    const created = await writeImageIfChanged(target, first);
    expect(created.status).toBe('created');
    expect(await readFile(target)).toEqual(first);

    // Pin mtime into the past so an accidental rewrite is observable.
    const past = new Date('2026-01-01T00:00:00Z');
    await utimes(target, past, past);
    const beforeStat = await stat(target);

    const tinyNoise = paintBlock(first, 0, 0, 1, 1, [0, 0, 0, 255]);
    const unchanged = await writeImageIfChanged(target, tinyNoise);
    expect(unchanged.status).toBe('unchanged');
    const afterUnchangedStat = await stat(target);
    expect(afterUnchangedStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(await readFile(target)).toEqual(first);

    const visibleChange = paintBlock(first, 20, 20, 25, 25, [30, 100, 230, 255]);
    const updated = await writeImageIfChanged(target, visibleChange);
    expect(updated.status).toBe('updated');
    expect(await readFile(target)).toEqual(visibleChange);
  });

  it('replaces a corrupt existing file on disk', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'broken.png');
    await writeFile(target, 'corrupt-bytes');
    const fresh = solidPNG(40, 40, [10, 20, 30, 255]);

    const res = await writeImageIfChanged(target, fresh);
    expect(res.status).toBe('updated');
    expect(res.reason).toBe('invalid');
    expect(await readFile(target)).toEqual(fresh);
  });

  it('formats a readable summary distinguishing changed and unchanged shots', () => {
    const results: ShotWriteResult[] = [
      { fileName: 'outpost-workspace.png', destination: 'readme', filePath: '/repo/docs/images/outpost-workspace.png', status: 'unchanged' },
      { fileName: 'outpost-themes.png', destination: 'readme', filePath: '/repo/docs/images/outpost-themes.png', status: 'updated', reason: 'pixels' },
      { fileName: 'admin-overview.png', destination: 'wiki', filePath: '/wiki/images/admin-overview.png', status: 'created' },
    ];
    const summary = formatShotSummary(results, 0);
    expect(summary).toContain('Created (1):');
    expect(summary).toContain('admin-overview.png');
    expect(summary).toContain('Updated (1):');
    expect(summary).toContain('outpost-themes.png');
    expect(summary).toContain('Unchanged (1):');
    expect(summary).toContain('outpost-workspace.png');
    expect(summary).toContain('2 changed, 1 unchanged');
  });

  it('optimizes newly created and updated PNGs before rename and keeps comparePNGs idempotent on rerun', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'outpost-mail.png');
    const raw = paintBlock(solidPNG(120, 120, [245, 245, 250, 255]), 10, 10, 40, 40, [40, 90, 210, 255]);
    const calls: string[] = [];

    // Lossless re-encode with a different PNG filter/deflate setting so bytes differ while pixels stay identical.
    const losslessReencode = async (stagedPath: string) => {
      calls.push(stagedPath);
      const decoded = PNG.sync.read(await readFile(stagedPath));
      const reencoded = (PNG.sync as unknown as {
        write(png: { data: Buffer; width: number; height: number }, opts?: { deflateLevel?: number; filterType?: number }): Buffer;
      }).write(decoded, { deflateLevel: 1, filterType: 0 });
      await writeFile(stagedPath, reencoded);
    };

    const created = await writeImageIfChanged(target, raw, {
      ...DEFAULT_IMAGE_DIFF_OPTIONS,
      optimizeFile: losslessReencode,
    });
    expect(created.status).toBe('created');
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toBe(target);

    const optimizedOnDisk = await readFile(target);
    expect(optimizedOnDisk.equals(raw)).toBe(false);
    expect(comparePNGs(optimizedOnDisk, raw, { threshold: 0, maxDiffPixels: 0 })).toEqual({
      changed: false,
      reason: 'identical',
    });

    const past = new Date('2026-01-01T00:00:00Z');
    await utimes(target, past, past);
    const beforeStat = await stat(target);

    // Rerunning with the unoptimized capture reports unchanged and skips optimization.
    const rerun = await writeImageIfChanged(target, raw, {
      ...DEFAULT_IMAGE_DIFF_OPTIONS,
      optimizeFile: losslessReencode,
    });
    expect(rerun.status).toBe('unchanged');
    expect(calls).toHaveLength(1);
    expect((await stat(target)).mtimeMs).toBe(beforeStat.mtimeMs);

    // A visible change rewrites and optimizes again.
    const visibleChange = paintBlock(raw, 50, 50, 30, 30, [200, 40, 40, 255]);
    const updated = await writeImageIfChanged(target, visibleChange, {
      ...DEFAULT_IMAGE_DIFF_OPTIONS,
      optimizeFile: losslessReencode,
    });
    expect(updated.status).toBe('updated');
    expect(calls).toHaveLength(2);
    expect(comparePNGs(await readFile(target), visibleChange, { threshold: 0, maxDiffPixels: 0 })).toEqual({
      changed: false,
      reason: 'identical',
    });
  });

  it('cleans up the temp file and preserves the existing target if optimizeFile throws', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'outpost-drive.png');
    const original = solidPNG(80, 80, [240, 240, 245, 255]);
    await writeFile(target, original);

    const changed = paintBlock(original, 10, 10, 30, 30, [10, 80, 220, 255]);
    await expect(writeImageIfChanged(target, changed, {
      ...DEFAULT_IMAGE_DIFF_OPTIONS,
      optimizeFile: async () => {
        throw new Error('simulated optimizer crash');
      },
    })).rejects.toThrow('simulated optimizer crash');

    expect(await readFile(target)).toEqual(original);
    expect(await readdir(dir)).toEqual(['outpost-drive.png']);
  });

  it('resolves oxipng binary from OUTPOST_DOCS_OXIPNG before PATH fallback', () => {
    expect(resolveOxipngBin({ OUTPOST_DOCS_OXIPNG: '/custom/oxipng' }, () => 'oxipng')).toBe('/custom/oxipng');
    expect(resolveOxipngBin({ OUTPOST_DOCS_OXIPNG: '' }, () => 'oxipng')).toBeUndefined();
    expect(resolveOxipngBin({ OUTPOST_DOCS_OXIPNG: '   ' }, () => 'oxipng')).toBeUndefined();
    expect(resolveOxipngBin({}, () => 'oxipng')).toBe('oxipng');
    expect(resolveOxipngBin({}, () => undefined)).toBeUndefined();
  });

  it('invokes oxipng with lossless preset flags and surfaces non-zero exit errors', async () => {
    const dir = await makeTempDir();
    const argsLog = join(dir, 'args.txt');
    const fakeBin = join(dir, 'fake-oxipng');
    await writeFile(fakeBin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsLog}"\n`);
    await chmod(fakeBin, 0o755);

    const target = join(dir, 'shot.png');
    await writeFile(target, solidPNG(20, 20, [10, 20, 30, 255]));
    await optimizePNGFile(target, fakeBin);

    const recorded = (await readFile(argsLog, 'utf8')).trim().split('\n');
    expect(recorded).toEqual([...OXIPNG_ARGS, '--', target]);

    const failingBin = join(dir, 'failing-oxipng');
    await writeFile(failingBin, '#!/bin/sh\necho "bad png" >&2\nexit 2\n');
    await chmod(failingBin, 0o755);
    await expect(optimizePNGFile(target, failingBin)).rejects.toThrow(`oxipng failed for ${target}`);
  });

  const realOxipng = resolveOxipngBin();
  it.runIf(Boolean(realOxipng))('losslessly compresses PNGs with real oxipng and stays unchanged on rerun', async () => {
    const dir = await makeTempDir();
    const target = join(dir, 'real-oxipng.png');
    const raw = paintBlock(solidPNG(200, 200, [245, 246, 250, 255]), 20, 20, 80, 80, [30, 100, 220, 255]);
    const optimizeFile = (filePath: string) => optimizePNGFile(filePath, realOxipng!);

    const created = await writeImageIfChanged(target, raw, { ...DEFAULT_IMAGE_DIFF_OPTIONS, optimizeFile });
    expect(created.status).toBe('created');
    const compressed = await readFile(target);
    expect(compressed.length).toBeLessThan(raw.length);
    expect(comparePNGs(compressed, raw, { threshold: 0, maxDiffPixels: 0 })).toEqual({
      changed: false,
      reason: 'identical',
    });

    const rerun = await writeImageIfChanged(target, raw, { ...DEFAULT_IMAGE_DIFF_OPTIONS, optimizeFile });
    expect(rerun.status).toBe('unchanged');
  });
});

describe('paths', () => {
  it('resolves readme shots into readmeDir and wiki shots into wikiDir/images', () => {
    expect(resolveShotOutputPath('readme', 'outpost-mail.png', {
      readmeDir: '/repo/docs/images',
      wikiDir: '/tmp/outpost.wiki',
    })).toBe('/repo/docs/images/outpost-mail.png');

    expect(resolveShotOutputPath('wiki', 'admin-overview.png', {
      readmeDir: '/repo/docs/images',
      wikiDir: '/tmp/outpost.wiki',
    })).toBe('/tmp/outpost.wiki/images/admin-overview.png');
  });

  it('skips wiki shots when wikiDir is omitted', () => {
    expect(resolveShotOutputPath('wiki', 'admin-overview.png', {
      readmeDir: '/repo/docs/images',
    })).toBeNull();
  });
});

describe('stabilize', () => {
  it('strips all inherited OUTPOST_* variables without dropping PATH or HOME', () => {
    const clean = sanitizeInstanceEnv({
      PATH: '/usr/bin',
      HOME: '/home/tumbleweed',
      OUTPOST_DATA_DIR: '/home/tumbleweed/outpost-dev-data',
      OUTPOST_DEV_PORT: '3000',
      OUTPOST_PUBLIC_URL: 'https://live.example',
    });
    expect(clean).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/tumbleweed',
    });
  });

  it('normalizes volatile admin overview telemetry while preserving real version, status, and media tools', () => {
    const stabilized = stabilizeAdminOverview({
      status: 'healthy',
      version: 'v1.0.1',
      database_ok: true,
      uptime_seconds: 3,
      started_at: '2026-12-12T15:22:00Z',
      goroutines: 41,
      heap_alloc_bytes: 51_234_567,
      database_bytes: 5_912_345,
      backups_bytes: 0,
      local_storage: { available: true, free_bytes: 12_345_678_901, total_bytes: 999_000_000_000 },
      media_tools: [{ name: 'poppler', status: 'found', detail: 'ok' }],
      storage_backends: [{
        id: 'default',
        name: 'Local default',
        kind: 'local',
        scope: 'default',
        reachable: true,
        latency_ms: 2,
        target: '/tmp/outpost-docs-AbCdEf/storage',
        detail: 'Writable',
      }],
      user_storage: [],
    }, '/tmp/outpost-docs-AbCdEf', '2026-12-08T09:00:00-08:00');

    expect(stabilized.version).toBe('v1.0.1');
    expect(stabilized.status).toBe('healthy');
    expect(stabilized.media_tools).toEqual([{ name: 'poppler', status: 'found', detail: 'ok' }]);
    expect(stabilized.uptime_seconds).toBe(15);
    expect(stabilized.storage_backends[0]?.target).toBe('/data/storage');
    expect(stabilized.storage_backends[0]?.latency_ms).toBe(0);
  });

  it('normalizes startup system reading timestamp and telemetry deterministically', () => {
    const stabilized = stabilizeAdminReadings({
      started_at: '2026-12-12T15:22:00Z',
      readings: [{
        recorded_at: '2026-12-12T15:22:00Z',
        interval_seconds: 0,
        cpu_percent: 4.2,
        rss_bytes: 63_000_000,
        heap_alloc_bytes: 49_000_000,
        goroutines: 39,
        database_bytes: 6_111_000,
        backups_bytes: 0,
        local_storage_available: true,
        local_free_bytes: 12_345_678_901,
        local_total_bytes: 999_000_000_000,
        requests_2xx: 12,
        requests_3xx: 0,
        requests_4xx: 0,
        requests_5xx: 0,
        requests_other: 0,
        requests_per_min: 12,
        bytes_in: 1234,
        bytes_out: 5678,
        bytes_in_per_min: 1234,
        bytes_out_per_min: 5678,
        sync_mail_items: 0,
        sync_calendar_items: 0,
        sync_contacts_items: 0,
        sync_items: 0,
        sync_items_per_min: 0,
        sync_errors: 0,
      }],
    }, '2026-12-08T09:00:00-08:00');

    expect(stabilized.started_at).toBe('2026-12-08T09:00:00-08:00');
    expect(stabilized.readings).toHaveLength(1);
    expect(stabilized.readings[0]?.recorded_at).toBe('2026-12-08T09:00:00-08:00');
    expect(stabilized.readings[0]?.cpu_percent).toBe(0);
    expect(stabilized.readings[0]?.rss_bytes).toBe(49_600_000);
  });

  it('replaces random DAV handle suffix while preserving the public URL origin', () => {
    const stabilized = stabilizeDAVSetup({
      username: 'maya-8a4c91e0b2f7',
      server_url: 'http://127.0.0.1/dav/maya-8a4c91e0b2f7/',
      calendar_home_url: 'http://127.0.0.1/dav/maya-8a4c91e0b2f7/calendars/',
      contacts_home_url: 'http://127.0.0.1/dav/maya-8a4c91e0b2f7/contacts/',
      virtual_calendars: [],
    });
    expect(stabilized.username).toBe('maya-fe92b639f7de');
    expect(stabilized.server_url).toBe('http://127.0.0.1/dav/maya-fe92b639f7de/');
    expect(stabilized.calendar_home_url).toBe('http://127.0.0.1/dav/maya-fe92b639f7de/calendars/');
    expect(stabilized.contacts_home_url).toBe('http://127.0.0.1/dav/maya-fe92b639f7de/contacts/');
  });

  it('replaces random Share Link token while preserving origin and link metadata', () => {
    const stabilized = stabilizeShareLinks({
      items: [{
        id: 'shr_01abc',
        label: 'Kyoto walking itinerary (Sam & Elena)',
        status: 'active',
        url: 'http://127.0.0.1/s/randomToken9999999999',
      }],
    });
    expect(stabilized.items[0]?.label).toBe('Kyoto walking itinerary (Sam & Elena)');
    expect(stabilized.items[0]?.url).toBe('http://127.0.0.1/s/nsTcJKFVs0JEgIkV8feNsA');
  });

  it('computes a deterministic 30-degree stepped hue from contact initials', () => {
    const first = stableAvatarHue('SL');
    const second = stableAvatarHue('SL');
    expect(first).toBe(second);
    expect(first % 30).toBe(0);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(360);
  });
});

describe('checked-in shot list', () => {
  const expectedReadmeShots = [
    'outpost-workspace.png',
    'outpost-mail.png',
    'outpost-calendar.png',
    'outpost-contacts.png',
    'outpost-tasks.png',
    'outpost-drive.png',
    'outpost-workbench.png',
    'outpost-themes.png',
  ].sort();

  const expectedWikiShots = [
    'admin-overview.png',
    'calendar-week.png',
    'contacts-card.png',
    'drive-files.png',
    'drive-lightbox.png',
    'mail-compose.png',
    'mail-inbox.png',
    'notes-editor.png',
    'search-palette.png',
    'settings-appearance.png',
    'settings-sync.png',
    'share-dialog.png',
    'shortcuts-card.png',
    'tasks-board.png',
  ].sort();

  it('covers all 8 README shots and all 14 wiki shots with unique filenames', () => {
    const readme = SHOTS.filter((s) => s.destination === 'readme').map((s) => s.fileName).sort();
    const wiki = SHOTS.filter((s) => s.destination === 'wiki').map((s) => s.fileName).sort();

    expect(readme).toEqual(expectedReadmeShots);
    expect(wiki).toEqual(expectedWikiShots);

    const allNames = SHOTS.map((s) => s.fileName);
    expect(new Set(allNames).size).toBe(allNames.length);
  });

  it('gives every entry a valid route and sets Tokyo Night on Settings -> Appearance only for outpost-themes.png', () => {
    for (const shot of SHOTS) {
      expect(shot.route.startsWith('/')).toBe(true);
      expect(shot.fileName.endsWith('.png')).toBe(true);
      if (shot.fileName === 'outpost-themes.png') {
        expect(shot.route).toBe('/settings/profile');
        expect(shot.theme).toEqual(TOKYO_NIGHT_THEME);
      } else {
        expect(shot.theme).toEqual(LIGHT_DEFAULT_THEME);
      }
    }
  });
});
