/**
 * Per-Instance and per-User backup-excluded path layout (ADR-0036).
 *
 * Every database file, durable file tier, automatic cache tier, and hand-off
 * folder is deterministically scoped by normalized Instance origin and User ID
 * so cache clears and full device wipes are exact and isolated.
 */

export const STORAGE_ROOT_NAMESPACE = 'outpost-storage';
export const HANDOFF_ROOT_NAMESPACE = 'outpost-handoff';
export const CACHE_DB_FILENAME = 'cache.db';
export const DURABLE_DB_FILENAME = 'durable.db';

export interface StorageScope {
  readonly instanceUrl: string;
  readonly userId: string;
}

export interface NormalizedStorageScope {
  readonly instanceUrl: string;
  readonly instanceKey: string;
  readonly userId: string;
  readonly userKey: string;
}

export interface StorageRootPaths {
  /**
   * App-private, OS-protected directory excluded from iCloud/Android backups
   * (on Expo: `Paths.document.uri`, excluded by `OutpostBackupExclusion.swift`
   * and Android `backup_rules.xml` / `data_extraction_rules.xml`).
   * Holds SQLite databases and the durable file tier (`available-offline`, `pending-uploads`).
   */
  readonly persistentBaseDir: string;
  /**
   * App-private cache directory that the OS may purge under disk pressure
   * (on Expo: `Paths.cache.uri`). Holds ONLY the automatic file cache tier
   * (thumbnails, previews, opened attachments — never SQLite or unsent bytes).
   */
  readonly cacheBaseDir: string;
  /**
   * Optional shared hand-off container root (e.g. iOS App Group folder, also
   * excluded from iCloud backups by `OutpostBackupExclusion.swift`). Falls back
   * to a scoped folder inside `persistentBaseDir` when omitted.
   */
  readonly handoffBaseDir?: string | null;
}

export interface StorageLayout {
  readonly scope: NormalizedStorageScope;
  readonly persistentInstanceDir: string;
  readonly cacheInstanceDir: string;
  readonly handoffInstanceDir: string | null;
  readonly persistentScopeDir: string;
  readonly cacheScopeDir: string;
  readonly dbDir: string;
  readonly cacheDbPath: string;
  readonly durableDbPath: string;
  readonly automaticCacheDir: string;
  readonly durableFilesDir: string;
  readonly availableOfflineDir: string;
  readonly pendingUploadsDir: string;
  readonly handoffDir: string;
  readonly backupExcluded: true;
}

export interface StorageNamespaceRoots {
  readonly persistentNamespaceDir: string;
  readonly cacheNamespaceDir: string;
  readonly handoffNamespaceDir: string | null;
}

// Pure UTF-8 + FIPS 180-4 SHA-256 so scoped directory keys are synchronous,
// deterministic, collision-resistant, and identical across iOS, Android, Jest, and Node.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8(input: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (codePoint < 0x80) {
      out.push(codePoint);
    } else if (codePoint < 0x800) {
      out.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      out.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function sha256Hex(input: string): string {
  const bytes = encodeUtf8(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function stripTrailingSlashes(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Storage root directory path must not be empty');
  }
  if (trimmed === '/' || trimmed === 'file:///') {
    return trimmed;
  }
  return trimmed.replace(/\/+$/, '');
}

export function joinStoragePath(base: string, ...segments: readonly string[]): string {
  let result = stripTrailingSlashes(base);
  for (const segment of segments) {
    const clean = segment.replace(/^\/+|\/+$/g, '');
    if (!clean) {
      continue;
    }
    if (result.endsWith('/')) {
      result += clean;
    } else {
      result += `/${clean}`;
    }
  }
  return result;
}

/**
 * Normalizes an Outpost Instance URL to its canonical lowercase `https://host[:port]` origin.
 *
 * Outpost Instances are strictly origin-scoped (sub-path hosting is not supported),
 * so pasting any URL on an Instance (e.g. `https://outpost.example.com/app/mail`)
 * resolves to that Instance's canonical origin. Refuses non-HTTPS schemes (ADR-0035).
 */
export function normalizeInstanceOrigin(instanceUrl: string): string {
  const trimmed = instanceUrl.trim();
  if (!trimmed) {
    throw new Error('Storage scope requires a non-empty instanceUrl');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid storage scope instanceUrl: ${instanceUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Storage scope instanceUrl must use https:// (got ${parsed.protocol})`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  return `https://${hostname}${port}`;
}

export function scopeDirectoryKey(prefix: 'inst' | 'user', rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new Error(`Storage scope ${prefix} identifier must not be empty`);
  }
  return `${prefix}_${sha256Hex(trimmed).slice(0, 32)}`;
}

export function normalizeStorageScope(scope: StorageScope): NormalizedStorageScope {
  const normalizedInstanceUrl = normalizeInstanceOrigin(scope.instanceUrl);
  const trimmedUserId = scope.userId.trim();
  if (!trimmedUserId) {
    throw new Error('Storage scope requires a non-empty userId');
  }
  return {
    instanceUrl: normalizedInstanceUrl,
    instanceKey: scopeDirectoryKey('inst', normalizedInstanceUrl),
    userId: trimmedUserId,
    userKey: scopeDirectoryKey('user', trimmedUserId),
  };
}

export function resolveStorageNamespaceRoots(roots: StorageRootPaths): StorageNamespaceRoots {
  const persistentBase = stripTrailingSlashes(roots.persistentBaseDir);
  const cacheBase = stripTrailingSlashes(roots.cacheBaseDir);
  const handoffBase = roots.handoffBaseDir?.trim()
    ? stripTrailingSlashes(roots.handoffBaseDir)
    : null;

  return {
    persistentNamespaceDir: joinStoragePath(persistentBase, STORAGE_ROOT_NAMESPACE),
    cacheNamespaceDir: joinStoragePath(cacheBase, STORAGE_ROOT_NAMESPACE),
    handoffNamespaceDir: handoffBase ? joinStoragePath(handoffBase, HANDOFF_ROOT_NAMESPACE) : null,
  };
}

/**
 * Computes the complete per-Instance / per-User backup-excluded path layout.
 */
export function buildStorageLayout(
  roots: StorageRootPaths,
  scope: StorageScope,
): StorageLayout {
  const normalizedScope = normalizeStorageScope(scope);
  const namespaces = resolveStorageNamespaceRoots(roots);

  const persistentInstanceDir = joinStoragePath(
    namespaces.persistentNamespaceDir,
    normalizedScope.instanceKey,
  );
  const cacheInstanceDir = joinStoragePath(
    namespaces.cacheNamespaceDir,
    normalizedScope.instanceKey,
  );
  const handoffInstanceDir = namespaces.handoffNamespaceDir
    ? joinStoragePath(namespaces.handoffNamespaceDir, normalizedScope.instanceKey)
    : null;

  const persistentScopeDir = joinStoragePath(persistentInstanceDir, normalizedScope.userKey);
  const cacheScopeDir = joinStoragePath(cacheInstanceDir, normalizedScope.userKey);
  const dbDir = joinStoragePath(persistentScopeDir, 'db');
  const durableFilesDir = joinStoragePath(persistentScopeDir, 'durable-files');
  const handoffDir = handoffInstanceDir
    ? joinStoragePath(handoffInstanceDir, normalizedScope.userKey)
    : joinStoragePath(persistentScopeDir, 'handoff');

  return {
    scope: normalizedScope,
    persistentInstanceDir,
    cacheInstanceDir,
    handoffInstanceDir,
    persistentScopeDir,
    cacheScopeDir,
    dbDir,
    cacheDbPath: joinStoragePath(dbDir, CACHE_DB_FILENAME),
    durableDbPath: joinStoragePath(dbDir, DURABLE_DB_FILENAME),
    automaticCacheDir: joinStoragePath(cacheScopeDir, 'automatic-cache'),
    durableFilesDir,
    availableOfflineDir: joinStoragePath(durableFilesDir, 'available-offline'),
    pendingUploadsDir: joinStoragePath(durableFilesDir, 'pending-uploads'),
    handoffDir,
    backupExcluded: true,
  };
}
