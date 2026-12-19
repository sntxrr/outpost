import { Directory, File, Paths } from 'expo-file-system';

import { STORAGE_ROOT_NAMESPACE } from './paths';

function normalizeDirUri(dir: string | { readonly uri: string }): string {
  const raw = typeof dir === 'string' ? dir : dir.uri;
  return raw.replace(/\/+$/u, '');
}

/**
 * Resolves a cache file target strictly inside Outpost's wipe-scoped automatic
 * cache directory (`<automaticCacheDir>/<subDir>`), falling back to
 * `<Paths.cache>/outpost-storage/tmp/<subDir>` (which `wipeAllMobileStorage`
 * also deletes) when the live storage runtime is not yet mounted.
 */
export function resolveScopedCacheTargetFile(
  automaticCacheDir: string | null | undefined,
  subDir: string,
  filename: string,
): File {
  const cleanSubDir = subDir.replace(/^\/+|\/+$/gu, '');
  const baseDir = automaticCacheDir
    ? `${normalizeDirUri(automaticCacheDir)}/${cleanSubDir}`
    : `${normalizeDirUri(Paths.cache)}/${STORAGE_ROOT_NAMESPACE}/tmp/${cleanSubDir}`;

  if (typeof Directory === 'function') {
    try {
      const dir = new Directory(baseDir);
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true });
      }
      return new File(dir, filename);
    } catch {
      // Fall back to string-path File constructor in minimal test environments.
    }
  }

  return new File(baseDir, filename);
}

/**
 * Best-effort deletion of a temporary scoped file (e.g. exported `.vcf` after
 * the OS share sheet closes).
 */
export function safeDeleteExpoFile(file: File | null | undefined): void {
  if (!file || typeof file.delete !== 'function') {
    return;
  }
  try {
    file.delete();
  } catch {
    // Ignore already-deleted or test-mock files.
  }
}
