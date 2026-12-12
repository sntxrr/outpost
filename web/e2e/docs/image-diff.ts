import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { ShotDestination } from './paths';

const require = createRequire(import.meta.url);
const execFile = promisify(execFileCallback);

export const OXIPNG_ARGS = ['-o', '4', '--strip', 'safe', '--quiet'] as const;

function findOxipngOnPath(): string | undefined {
  try {
    execFileSync('oxipng', ['--version'], { stdio: 'ignore' });
    return 'oxipng';
  } catch {
    return undefined;
  }
}

export function resolveOxipngBin(
  env: NodeJS.ProcessEnv = process.env,
  findOnPath: () => string | undefined = findOxipngOnPath,
): string | undefined {
  if (env.OUTPOST_DOCS_OXIPNG !== undefined) {
    const trimmed = env.OUTPOST_DOCS_OXIPNG.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return findOnPath();
}

export async function optimizePNGFile(filePath: string, oxipngBin = 'oxipng'): Promise<void> {
  try {
    await execFile(oxipngBin, [...OXIPNG_ARGS, '--', filePath]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`oxipng failed for ${filePath}: ${detail}`, { cause: error });
  }
}

interface DecodedPNG {
  width: number;
  height: number;
  data: Buffer;
}

interface PlaywrightUtilsBundle {
  PNG: {
    sync: {
      read(buffer: Buffer): DecodedPNG;
    };
  };
}

interface ImageComparatorOptions {
  threshold?: number;
  maxDiffPixels?: number;
  maxDiffPixelRatio?: number;
}

type ImageComparator = (
  actualBuffer: Buffer,
  expectedBuffer: Buffer,
  options?: ImageComparatorOptions,
) => { errorMessage: string; diff?: Buffer } | null;

interface PlaywrightCoreBundle {
  utils: {
    getComparator(mimeType: 'image/png'): ImageComparator;
  };
}

// Uses Playwright's bundled pngjs and pixelmatch comparator so docs capture
// needs no extra npm dependencies. These are Playwright-internal bundle paths;
// verify them if upgrading @playwright/test.
const { PNG } = require('playwright-core/lib/utilsBundle') as PlaywrightUtilsBundle;
const { utils: coreUtils } = require('playwright-core/lib/coreBundle') as PlaywrightCoreBundle;
const pngComparator = coreUtils.getComparator('image/png');

export interface ImageDiffOptions {
  /** Per-pixel color sensitivity passed to pixelmatch (0..1; higher is more lenient). */
  threshold?: number;
  /** Optional fraction of total pixels allowed to differ. */
  maxDiffPixelRatio?: number;
  /** Maximum absolute differing pixels allowed (ignores tiny antialiasing jitter). */
  maxDiffPixels?: number;
}

/**
 * Tolerates sub-pixel font antialiasing jitter between runs while catching
 * small real UI edits such as version bumps, badge count changes, copy edits,
 * or subtle palette tweaks on 2880x1800 screenshots.
 */
export const DEFAULT_IMAGE_DIFF_OPTIONS: Required<Pick<ImageDiffOptions, 'threshold' | 'maxDiffPixels'>> = {
  threshold: 0.08,
  maxDiffPixels: 150,
};

export type CompareReason = 'identical' | 'dimensions' | 'pixels' | 'invalid';

export interface ComparePNGResult {
  changed: boolean;
  reason: CompareReason;
  message?: string;
}

export function comparePNGs(
  existing: Buffer,
  next: Buffer,
  options: ImageDiffOptions = DEFAULT_IMAGE_DIFF_OPTIONS,
): ComparePNGResult {
  let existingPNG: DecodedPNG;
  try {
    existingPNG = PNG.sync.read(existing);
  } catch (error) {
    return {
      changed: true,
      reason: 'invalid',
      message: error instanceof Error ? error.message : 'existing image is not a valid PNG',
    };
  }

  const nextPNG = PNG.sync.read(next);
  if (existingPNG.width !== nextPNG.width || existingPNG.height !== nextPNG.height) {
    return {
      changed: true,
      reason: 'dimensions',
      message: `dimensions changed from ${existingPNG.width}x${existingPNG.height} to ${nextPNG.width}x${nextPNG.height}`,
    };
  }

  const diff = pngComparator(next, existing, {
    threshold: options.threshold ?? DEFAULT_IMAGE_DIFF_OPTIONS.threshold,
    maxDiffPixels: options.maxDiffPixels ?? DEFAULT_IMAGE_DIFF_OPTIONS.maxDiffPixels,
    ...(options.maxDiffPixelRatio !== undefined ? { maxDiffPixelRatio: options.maxDiffPixelRatio } : {}),
  });
  if (diff === null) {
    return { changed: false, reason: 'identical' };
  }
  return {
    changed: true,
    reason: 'pixels',
    message: diff.errorMessage,
  };
}

export type WriteImageStatus = 'created' | 'updated' | 'unchanged';

export interface WriteImageResult {
  status: WriteImageStatus;
  filePath: string;
  reason?: CompareReason;
  message?: string;
}

export interface WriteImageOptions extends ImageDiffOptions {
  /** Optional in-place lossless optimizer run on staged PNGs before atomic rename. */
  optimizeFile?: (filePath: string) => Promise<void>;
}

async function writeFileAtomic(
  filePath: string,
  content: Buffer,
  optimizeFile?: (filePath: string) => Promise<void>,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
  try {
    await writeFile(tempPath, content);
    if (optimizeFile) {
      await optimizeFile(tempPath);
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeImageIfChanged(
  filePath: string,
  next: Buffer,
  options: WriteImageOptions = DEFAULT_IMAGE_DIFF_OPTIONS,
): Promise<WriteImageResult> {
  let existing: Buffer | null = null;
  try {
    existing = await readFile(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
  }

  if (existing === null) {
    await writeFileAtomic(filePath, next, options.optimizeFile);
    return { status: 'created', filePath };
  }

  const comparison = comparePNGs(existing, next, options);
  if (!comparison.changed) {
    return { status: 'unchanged', filePath, reason: 'identical' };
  }

  await writeFileAtomic(filePath, next, options.optimizeFile);
  return {
    status: 'updated',
    filePath,
    reason: comparison.reason,
    message: comparison.message,
  };
}

export interface ShotWriteResult extends WriteImageResult {
  fileName: string;
  destination: ShotDestination;
}

export function formatShotSummary(results: readonly ShotWriteResult[], skippedWikiCount: number): string {
  const created = results.filter((r) => r.status === 'created');
  const updated = results.filter((r) => r.status === 'updated');
  const unchanged = results.filter((r) => r.status === 'unchanged');

  const lines: string[] = [];
  lines.push('');
  lines.push('=== docs-screenshots summary ===');
  if (created.length > 0) {
    lines.push(`Created (${created.length}):`);
    for (const item of created) {
      lines.push(`  + [${item.destination}] ${item.fileName} -> ${item.filePath}`);
    }
  }
  if (updated.length > 0) {
    lines.push(`Updated (${updated.length}):`);
    for (const item of updated) {
      const detail = item.message ? ` (${item.message})` : '';
      lines.push(`  ~ [${item.destination}] ${item.fileName} -> ${item.filePath}${detail}`);
    }
  }
  if (unchanged.length > 0) {
    lines.push(`Unchanged (${unchanged.length}):`);
    for (const item of unchanged) {
      lines.push(`  = [${item.destination}] ${item.fileName}`);
    }
  }
  if (skippedWikiCount > 0) {
    lines.push(`Skipped (${skippedWikiCount} wiki shots: WIKI_DIR not set)`);
  }
  const changedCount = created.length + updated.length;
  lines.push(`Totals: ${changedCount} changed, ${unchanged.length} unchanged (${created.length} created, ${updated.length} updated)`);
  return lines.join('\n');
}
