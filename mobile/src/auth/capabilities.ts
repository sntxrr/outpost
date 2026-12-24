/**
 * Named server-support capabilities advertised identically by `GET /api/v1/meta`
 * and `GET /api/v1/me/capabilities` (ADR-0037).
 *
 * The mobile app gates features strictly on these named capabilities — never by
 * comparing server version strings. When a required capability is missing, UI
 * controls render `"Needs Outpost server X or later"` using
 * `CAPABILITY_MIN_SERVER_VERSION` via `CapabilityGateNotice`.
 */
export const MOBILE_CAPABILITIES = {
  // Wave 0 foundation capabilities
  MOBILE_OAUTH: 'mobile_oauth',
  MOBILE_PAIRING: 'mobile_pairing',
  MOBILE_REFRESH_RETRY_72H: 'mobile_refresh_retry_72h',
  UNIFIED_DEVICES: 'unified_devices',
  // Wave 1 additive server capabilities
  MAIL_DRAFT_IDEMPOTENCY: 'mail_draft_idempotency',
  MAIL_INVITATION_IDEMPOTENCY: 'mail_invitation_idempotency',
  MAIL_SWIPE_PREFERENCES: 'mail_swipe_preferences',
  UNIFIED_CONTACTS: 'unified_contacts',
  ADDRESS_BOOK_COLORS: 'address_book_colors',
  // Wave 2 additive server capabilities
  CALENDAR_RESPONSE_IDEMPOTENCY: 'calendar_response_idempotency',
  // Wave 3 additive server capabilities
  DRIVE_FOLDER_SUMMARY: 'drive_folder_summary',
  EXTERNAL_LOOKUPS_PREFERENCE: 'external_lookups_preference',
  NOTES_BATCH_CONTENT: 'notes_batch_content',
  TASK_WAITING_ON_EMAIL: 'task_waiting_on_email',
  // Wave 4 additive server capabilities
  MOBILE_PUSH: 'mobile_push',
  // Spec #1191 additive server capabilities
  CALENDAR_GUEST_STATUS: 'calendar_guest_status',
  NOTES_RECENT_VIEW: 'notes_recent_view',
  // Wave 5 additive server capabilities
  DRIVE_WRITE_ETAG: 'drive_write_etag',
  SCRATCHPAD_APPEND: 'scratchpad_append',
  // Spec #1276 additive server capabilities
  ADDRESS_BOOK_TRASH: 'address_book_trash',
  CALENDAR_TRASH: 'calendar_trash',
  POP3_TRASH_USAGE: 'pop3_trash_usage',
  // Outpost Drive Wave 1 additive server capabilities
  DRIVE_OAUTH: 'drive_oauth',
  DRIVE_RECURSIVE_LIST: 'drive_recursive_list',
  DRIVE_MUTATION_PRECONDITIONS: 'drive_mutation_preconditions',
  DRIVE_DEVICE_ATTRIBUTION: 'drive_device_attribution',
  DRIVE_CONTENT_SHA256: 'drive_content_sha256',
} as const;

export type KnownMobileCapability =
  (typeof MOBILE_CAPABILITIES)[keyof typeof MOBILE_CAPABILITIES];

export type CapabilityName = KnownMobileCapability | (string & {});

export type CapabilitySource = readonly string[] | ReadonlySet<string> | null | undefined;

/**
 * Capability -> minimum human-readable Outpost server version lookup table
 * (populated at release time per ADR-0037).
 *
 * Used strictly for user-facing `"Needs Outpost server X or later"` copy when
 * a server does not advertise a capability — NEVER for feature-gating logic.
 */
export const CAPABILITY_MIN_SERVER_VERSION: Readonly<Record<KnownMobileCapability, string>> = {
  [MOBILE_CAPABILITIES.MOBILE_OAUTH]: '1.0.4',
  [MOBILE_CAPABILITIES.MOBILE_PAIRING]: '1.0.4',
  [MOBILE_CAPABILITIES.MOBILE_REFRESH_RETRY_72H]: '1.0.4',
  [MOBILE_CAPABILITIES.UNIFIED_DEVICES]: '1.0.4',
  [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY]: '1.0.4',
  [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY]: '1.0.4',
  [MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES]: '1.0.4',
  [MOBILE_CAPABILITIES.UNIFIED_CONTACTS]: '1.0.4',
  [MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS]: '1.0.4',
  [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY]: '1.0.4',
  [MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY]: '1.0.4',
  [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE]: '1.0.4',
  [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT]: '1.0.4',
  [MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL]: '1.0.4',
  [MOBILE_CAPABILITIES.MOBILE_PUSH]: '1.0.4',
  [MOBILE_CAPABILITIES.CALENDAR_GUEST_STATUS]: '1.0.4',
  [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW]: '1.0.4',
  [MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG]: '1.0.5',
  [MOBILE_CAPABILITIES.SCRATCHPAD_APPEND]: '1.0.5',
  [MOBILE_CAPABILITIES.ADDRESS_BOOK_TRASH]: '1.0.5',
  [MOBILE_CAPABILITIES.CALENDAR_TRASH]: '1.0.5',
  [MOBILE_CAPABILITIES.POP3_TRASH_USAGE]: '1.0.5',
  [MOBILE_CAPABILITIES.DRIVE_OAUTH]: '1.1.0',
  [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST]: '1.1.0',
  [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS]: '1.1.0',
  [MOBILE_CAPABILITIES.DRIVE_DEVICE_ATTRIBUTION]: '1.1.0',
  [MOBILE_CAPABILITIES.DRIVE_CONTENT_SHA256]: '1.1.0',
} as const;

/**
 * Looks up the minimum Outpost server version associated with `capability`,
 * or `null` if the capability is not registered in `CAPABILITY_MIN_SERVER_VERSION`.
 */
export function getCapabilityMinServerVersion(
  capability: CapabilityName,
  table: Readonly<Record<string, string>> = CAPABILITY_MIN_SERVER_VERSION,
): string | null {
  const trimmed = capability.trim();
  if (!trimmed) {
    return null;
  }
  const version = table[trimmed];
  return typeof version === 'string' && version.trim().length > 0 ? version.trim() : null;
}

/**
 * Formats the canonical ADR-0037 notice copy shown when an Instance lacks `capability`:
 * `"Needs Outpost server X or later"` (or `"Needs a newer Outpost server"` when no
 * release version is mapped).
 */
export function formatCapabilityGateMessage(
  capability: CapabilityName,
  minServerVersionOverride?: string | null,
): string {
  const override =
    typeof minServerVersionOverride === 'string' && minServerVersionOverride.trim().length > 0
      ? minServerVersionOverride.trim()
      : null;
  const resolved = override ?? getCapabilityMinServerVersion(capability);
  if (!resolved) {
    return 'Needs a newer Outpost server';
  }
  return `Needs Outpost server ${resolved} or later`;
}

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
 * Returns whether the server supports the unified All Contacts endpoint.
 * Treats an empty (not-yet-loaded) capability list as optimistic `true`.
 */
export function supportsUnifiedContacts(caps: readonly string[]): boolean {
  return caps.length === 0 || caps.includes(MOBILE_CAPABILITIES.UNIFIED_CONTACTS);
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
