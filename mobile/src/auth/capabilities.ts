/**
 * Named server-support capabilities advertised identically by `GET /api/v1/meta`
 * and `GET /api/v1/me/capabilities` (ADR-0037).
 *
 * The mobile app gates features strictly on these named capabilities — never by
 * comparing server version strings. Per-control `"Needs Outpost server X or later"`
 * UI copy is deferred to Wave 1 when feature-gated App controls ship.
 */
export const MOBILE_CAPABILITIES = {
  MOBILE_OAUTH: 'mobile_oauth',
  MOBILE_PAIRING: 'mobile_pairing',
  MOBILE_REFRESH_RETRY_72H: 'mobile_refresh_retry_72h',
  UNIFIED_DEVICES: 'unified_devices',
} as const;

export type KnownMobileCapability =
  (typeof MOBILE_CAPABILITIES)[keyof typeof MOBILE_CAPABILITIES];

export type CapabilityName = KnownMobileCapability | (string & {});

export type CapabilitySource = readonly string[] | ReadonlySet<string> | null | undefined;

export interface CapabilityGate {
  readonly list: readonly string[];
  has(capability: CapabilityName): boolean;
  hasAll(capabilities: readonly CapabilityName[]): boolean;
  hasAny(capabilities: readonly CapabilityName[]): boolean;
  canUseBrowserOAuth(): boolean;
  canUseMobilePairing(): boolean;
  canUseUnifiedDevices(): boolean;
}

/**
 * Normalizes a raw capability list into unique, trimmed, non-empty capability names
 * preserving server order.
 */
export function normalizeCapabilities(capabilities: CapabilitySource): readonly string[] {
  if (!capabilities) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of capabilities) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Builds a lookup set of normalized capability names from server metadata.
 */
export function createCapabilitySet(capabilities: CapabilitySource): ReadonlySet<string> {
  return new Set(normalizeCapabilities(capabilities));
}

export function hasCapability(
  capabilities: CapabilitySource,
  capability: CapabilityName,
): boolean {
  const target = capability.trim();
  if (!target) {
    return false;
  }
  if (capabilities instanceof Set) {
    return capabilities.has(target);
  }
  return createCapabilitySet(capabilities).has(target);
}

export function hasAllCapabilities(
  capabilities: CapabilitySource,
  required: readonly CapabilityName[],
): boolean {
  if (required.length === 0) {
    return true;
  }
  const set = capabilities instanceof Set ? capabilities : createCapabilitySet(capabilities);
  return required.every((name) => {
    const trimmed = name.trim();
    return trimmed.length > 0 && set.has(trimmed);
  });
}

export function hasAnyCapability(
  capabilities: CapabilitySource,
  candidates: readonly CapabilityName[],
): boolean {
  if (candidates.length === 0) {
    return false;
  }
  const set = capabilities instanceof Set ? capabilities : createCapabilitySet(capabilities);
  return candidates.some((name) => {
    const trimmed = name.trim();
    return trimmed.length > 0 && set.has(trimmed);
  });
}

/**
 * Returns a named capability gate over server-advertised capabilities.
 */
export function createCapabilityGate(capabilities: CapabilitySource): CapabilityGate {
  const list = normalizeCapabilities(capabilities);
  const set = new Set(list);

  return {
    list,
    has: (capability) => hasCapability(set, capability),
    hasAll: (required) => hasAllCapabilities(set, required),
    hasAny: (candidates) => hasAnyCapability(set, candidates),
    canUseBrowserOAuth: () => set.has(MOBILE_CAPABILITIES.MOBILE_OAUTH),
    canUseMobilePairing: () => set.has(MOBILE_CAPABILITIES.MOBILE_PAIRING),
    canUseUnifiedDevices: () => set.has(MOBILE_CAPABILITIES.UNIFIED_DEVICES),
  };
}

/**
 * Prefers authenticated `/api/v1/me/capabilities` when available, falling back to
 * unauthenticated `/api/v1/meta` capabilities.
 */
export function mergeCapabilities(
  metaCapabilities: CapabilitySource,
  meCapabilities: CapabilitySource,
): readonly string[] {
  if (meCapabilities !== undefined && meCapabilities !== null) {
    return normalizeCapabilities(meCapabilities);
  }
  return normalizeCapabilities(metaCapabilities);
}
