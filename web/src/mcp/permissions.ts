import type { components } from '../api/schema';

export type MCPPermissions = components['schemas']['MCPPermissions'];
export type MCPAppPermissions = components['schemas']['MCPAppPermissions'];
export type MCPMailPermissions = components['schemas']['MCPMailPermissions'];
export type MCPAdminResource = components['schemas']['MCPAdminResource'];
export type MCPAdminPatch = components['schemas']['MCPAdminPatch'];
export type MCPActiveCounts = components['schemas']['MCPActiveCounts'];
export type MCPRegistrationMode = components['schemas']['MCPAdminResource']['cimd_mode'];

export type MCPAppKey = 'mail' | 'drive' | 'notes' | 'calendar' | 'contacts' | 'tasks';
export type MCPTier = 'read' | 'write' | 'delete' | 'send';
export type MCPMaxTier = '' | 'none' | 'read' | 'write' | 'delete' | 'send';

export type MCPAppDefinition = {
  readonly key: MCPAppKey;
  readonly label: string;
  readonly hasSend: boolean;
};

export type MCPTierDefinition = {
  readonly key: MCPTier;
  readonly label: string;
};

export const MCP_APPS: readonly MCPAppDefinition[] = [
  { key: 'mail', label: 'Email', hasSend: true },
  { key: 'drive', label: 'Drive', hasSend: false },
  { key: 'notes', label: 'Notes', hasSend: false },
  { key: 'calendar', label: 'Calendar', hasSend: false },
  { key: 'contacts', label: 'Contacts', hasSend: false },
  { key: 'tasks', label: 'Tasks', hasSend: false },
] as const;

export const MCP_TIERS: readonly MCPTierDefinition[] = [
  { key: 'read', label: 'Read' },
  { key: 'write', label: 'Write' },
  { key: 'delete', label: 'Delete' },
  { key: 'send', label: 'Send' },
] as const;

const TIER_RANK: Readonly<Record<string, number>> = {
  none: 0,
  read: 1,
  write: 2,
  delete: 3,
  send: 4,
};

/** Returns an all-zero 6-App × Tier permission matrix. */
export function emptyMCPPermissions(): MCPPermissions {
  return {
    mail: { read: false, write: false, delete: false, send: false },
    drive: { read: false, write: false, delete: false },
    notes: { read: false, write: false, delete: false },
    calendar: { read: false, write: false, delete: false },
    contacts: { read: false, write: false, delete: false },
    tasks: { read: false, write: false, delete: false },
  };
}

/** Returns a deep copy of an MCPPermissions matrix. */
export function cloneMCPPermissions(permissions: MCPPermissions): MCPPermissions {
  return {
    mail: {
      read: Boolean(permissions.mail.read),
      write: Boolean(permissions.mail.write),
      delete: Boolean(permissions.mail.delete),
      send: Boolean(permissions.mail.send),
    },
    drive: {
      read: Boolean(permissions.drive.read),
      write: Boolean(permissions.drive.write),
      delete: Boolean(permissions.drive.delete),
    },
    notes: {
      read: Boolean(permissions.notes.read),
      write: Boolean(permissions.notes.write),
      delete: Boolean(permissions.notes.delete),
    },
    calendar: {
      read: Boolean(permissions.calendar.read),
      write: Boolean(permissions.calendar.write),
      delete: Boolean(permissions.calendar.delete),
    },
    contacts: {
      read: Boolean(permissions.contacts.read),
      write: Boolean(permissions.contacts.write),
      delete: Boolean(permissions.contacts.delete),
    },
    tasks: {
      read: Boolean(permissions.tasks.read),
      write: Boolean(permissions.tasks.write),
      delete: Boolean(permissions.tasks.delete),
    },
  };
}

/**
 * Reports whether `tier` is permitted under an optional `[mcp] max_tier` cap.
 * An empty or omitted `maxTier` imposes no cap.
 */
export function tierAllowedByMaxTier(tier: MCPTier, maxTier?: string): boolean {
  const targetRank = TIER_RANK[tier];
  if (!targetRank) return false;
  const normalized = (maxTier ?? '').trim().toLowerCase();
  if (normalized === '') return true;
  const capRank = TIER_RANK[normalized];
  if (capRank === undefined) return false;
  return targetRank <= capRank;
}

/**
 * Returns a Read-only permission matrix across all six Apps.
 *
 * - When `ceiling` is provided (User/Connection/Consent mode), only Apps whose
 *   Admin ceiling permits Read are enabled.
 * - When `maxTier` is provided (Admin mode), `maxTier = "none"` keeps Read off.
 * - When `lockedMailSend` is provided (Admin mode with `[mcp] allow_mail_send`
 *   locked by config), preserves the locked Mail: Send state so saving never
 *   triggers `409 managed_by_config`.
 */
export function readOnlyMCPPermissions(options?: {
  ceiling?: MCPPermissions;
  maxTier?: string;
  lockedMailSend?: boolean;
}): MCPPermissions {
  const allowRead = tierAllowedByMaxTier('read', options?.maxTier);
  const readFor = (app: MCPAppKey): boolean => {
    if (!allowRead) return false;
    if (!options?.ceiling) return true;
    return Boolean(options.ceiling[app].read);
  };
  const mailSend =
    options?.lockedMailSend !== undefined
      ? Boolean(options.lockedMailSend) && tierAllowedByMaxTier('send', options?.maxTier)
      : false;

  return {
    mail: { read: readFor('mail'), write: false, delete: false, send: mailSend },
    drive: { read: readFor('drive'), write: false, delete: false },
    notes: { read: readFor('notes'), write: false, delete: false },
    calendar: { read: readFor('calendar'), write: false, delete: false },
    contacts: { read: readFor('contacts'), write: false, delete: false },
    tasks: { read: readFor('tasks'), write: false, delete: false },
  };
}

/** Reports whether the one-click "Allow Read-only" helper can enable at least one Read cell. */
export function hasAnyPermittedRead(ceiling?: MCPPermissions, maxTier?: string): boolean {
  if (!tierAllowedByMaxTier('read', maxTier)) return false;
  if (!ceiling) return true;
  return MCP_APPS.some((app) => Boolean(ceiling[app.key].read));
}

/** Reads a single (app, tier) permission cell. Returns false for `send` on non-Email apps. */
export function getPermissionCell(permissions: MCPPermissions, app: MCPAppKey, tier: MCPTier): boolean {
  if (tier === 'send') {
    return app === 'mail' ? Boolean(permissions.mail.send) : false;
  }
  return Boolean(permissions[app][tier]);
}

/** Returns a new MCPPermissions matrix with a single (app, tier) cell updated. */
export function setPermissionCell(
  permissions: MCPPermissions,
  app: MCPAppKey,
  tier: MCPTier,
  enabled: boolean,
): MCPPermissions {
  const next = cloneMCPPermissions(permissions);
  if (tier === 'send') {
    if (app === 'mail') {
      next.mail.send = enabled;
    }
    return next;
  }
  next[app][tier] = enabled;
  return next;
}

/** Reports whether every cell across all six Apps is false. */
export function isAllZeroPermissions(permissions: MCPPermissions): boolean {
  return (
    !permissions.mail.read &&
    !permissions.mail.write &&
    !permissions.mail.delete &&
    !permissions.mail.send &&
    !permissions.drive.read &&
    !permissions.drive.write &&
    !permissions.drive.delete &&
    !permissions.notes.read &&
    !permissions.notes.write &&
    !permissions.notes.delete &&
    !permissions.calendar.read &&
    !permissions.calendar.write &&
    !permissions.calendar.delete &&
    !permissions.contacts.read &&
    !permissions.contacts.write &&
    !permissions.contacts.delete &&
    !permissions.tasks.read &&
    !permissions.tasks.write &&
    !permissions.tasks.delete
  );
}

/** Reports whether two permission matrices have identical cell values. */
export function permissionsEqual(a: MCPPermissions, b: MCPPermissions): boolean {
  return (
    Boolean(a.mail.read) === Boolean(b.mail.read) &&
    Boolean(a.mail.write) === Boolean(b.mail.write) &&
    Boolean(a.mail.delete) === Boolean(b.mail.delete) &&
    Boolean(a.mail.send) === Boolean(b.mail.send) &&
    Boolean(a.drive.read) === Boolean(b.drive.read) &&
    Boolean(a.drive.write) === Boolean(b.drive.write) &&
    Boolean(a.drive.delete) === Boolean(b.drive.delete) &&
    Boolean(a.notes.read) === Boolean(b.notes.read) &&
    Boolean(a.notes.write) === Boolean(b.notes.write) &&
    Boolean(a.notes.delete) === Boolean(b.notes.delete) &&
    Boolean(a.calendar.read) === Boolean(b.calendar.read) &&
    Boolean(a.calendar.write) === Boolean(b.calendar.write) &&
    Boolean(a.calendar.delete) === Boolean(b.calendar.delete) &&
    Boolean(a.contacts.read) === Boolean(b.contacts.read) &&
    Boolean(a.contacts.write) === Boolean(b.contacts.write) &&
    Boolean(a.contacts.delete) === Boolean(b.contacts.delete) &&
    Boolean(a.tasks.read) === Boolean(b.tasks.read) &&
    Boolean(a.tasks.write) === Boolean(b.tasks.write) &&
    Boolean(a.tasks.delete) === Boolean(b.tasks.delete)
  );
}

/**
 * Computes effective permissions as the element-wise intersection
 * (`Admin ceiling ∩ connection grants`).
 */
export function intersectPermissions(ceiling: MCPPermissions, grants: MCPPermissions): MCPPermissions {
  return {
    mail: {
      read: Boolean(ceiling.mail.read && grants.mail.read),
      write: Boolean(ceiling.mail.write && grants.mail.write),
      delete: Boolean(ceiling.mail.delete && grants.mail.delete),
      send: Boolean(ceiling.mail.send && grants.mail.send),
    },
    drive: {
      read: Boolean(ceiling.drive.read && grants.drive.read),
      write: Boolean(ceiling.drive.write && grants.drive.write),
      delete: Boolean(ceiling.drive.delete && grants.drive.delete),
    },
    notes: {
      read: Boolean(ceiling.notes.read && grants.notes.read),
      write: Boolean(ceiling.notes.write && grants.notes.write),
      delete: Boolean(ceiling.notes.delete && grants.notes.delete),
    },
    calendar: {
      read: Boolean(ceiling.calendar.read && grants.calendar.read),
      write: Boolean(ceiling.calendar.write && grants.calendar.write),
      delete: Boolean(ceiling.calendar.delete && grants.calendar.delete),
    },
    contacts: {
      read: Boolean(ceiling.contacts.read && grants.contacts.read),
      write: Boolean(ceiling.contacts.write && grants.contacts.write),
      delete: Boolean(ceiling.contacts.delete && grants.contacts.delete),
    },
    tasks: {
      read: Boolean(ceiling.tasks.read && grants.tasks.read),
      write: Boolean(ceiling.tasks.write && grants.tasks.write),
      delete: Boolean(ceiling.tasks.delete && grants.tasks.delete),
    },
  };
}

/** Reports whether the Admin ceiling currently disallows `(app, tier)`. */
export function isCellDisabledByAdmin(ceiling: MCPPermissions, app: MCPAppKey, tier: MCPTier): boolean {
  if (tier === 'send' && app !== 'mail') return false;
  return !getPermissionCell(ceiling, app, tier);
}

/**
 * Reports whether a connection/token has granted `(app, tier)` while the Admin
 * ceiling currently disables it (muted "Disabled by Admin" state).
 */
export function isCellMutedByAdmin(
  ceiling: MCPPermissions,
  grants: MCPPermissions,
  app: MCPAppKey,
  tier: MCPTier,
): boolean {
  return getPermissionCell(grants, app, tier) && isCellDisabledByAdmin(ceiling, app, tier);
}

/** Counts how many granted cells on a connection/token are currently muted by the Admin ceiling. */
export function countMutedPermissions(ceiling: MCPPermissions, grants: MCPPermissions): number {
  let muted = 0;
  for (const app of MCP_APPS) {
    for (const tier of MCP_TIERS) {
      if (tier.key === 'send' && !app.hasSend) continue;
      if (isCellMutedByAdmin(ceiling, grants, app.key, tier.key)) {
        muted += 1;
      }
    }
  }
  return muted;
}

/** Reports whether any granted permission on a connection/token is currently muted by Admin. */
export function hasMutedPermissions(ceiling: MCPPermissions, grants: MCPPermissions): boolean {
  return countMutedPermissions(ceiling, grants) > 0;
}

/** Reports whether any Write, Delete, or Send tier is enabled in `permissions`. */
export function hasAnyMutationPermission(permissions: MCPPermissions): boolean {
  if (permissions.mail.send) return true;
  return MCP_APPS.some((app) => Boolean(permissions[app.key].write || permissions[app.key].delete));
}

/**
 * Reports whether `Mail: Read` is paired with any Write, Delete, or Send
 * permission (evaluated on `ceiling ∩ permissions` when `ceiling` is provided).
 * Used to surface the non-blocking prompt-injection warning banner.
 */
export function hasMailReadWithMutation(permissions: MCPPermissions, ceiling?: MCPPermissions): boolean {
  const effective = ceiling ? intersectPermissions(ceiling, permissions) : permissions;
  return Boolean(effective.mail.read) && hasAnyMutationPermission(effective);
}

/**
 * Produces a concise human-readable permission summary for connection/token rows
 * and status cards. When `ceiling` is supplied, summarizes effective permissions.
 */
export function summarizePermissions(permissions: MCPPermissions, ceiling?: MCPPermissions): string {
  const effective = ceiling ? intersectPermissions(ceiling, permissions) : permissions;
  if (isAllZeroPermissions(effective)) return 'No active permissions';

  const parts: string[] = [];
  for (const app of MCP_APPS) {
    const tiers: string[] = [];
    if (effective[app.key].read) tiers.push('Read');
    if (effective[app.key].write) tiers.push('Write');
    if (effective[app.key].delete) tiers.push('Delete');
    if (app.hasSend && effective.mail.send) tiers.push('Send');
    if (tiers.length > 0) {
      parts.push(`${app.label}: ${tiers.join('/')}`);
    }
  }
  return parts.join(' · ');
}
