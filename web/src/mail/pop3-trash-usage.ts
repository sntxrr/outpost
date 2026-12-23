import type { components } from '../api/schema';
import type { MailAccount, MailFolder } from './api';
import type { MailSelection } from './unified-nav';

export type MailPOP3TrashUsage = components['schemas']['MailPOP3TrashUsage'];
export type POP3TrashUsageLevel = 'normal' | 'warning' | 'exceeded';

export const DEFAULT_POP3_TRASH_CAP_BYTES = 500 * 1024 * 1024;

export interface POP3TrashBannerItem {
  account: MailAccount;
  usage: MailPOP3TrashUsage;
  level: 'warning' | 'exceeded';
  percent: number;
  trashFolder: MailFolder | null;
  spamFolder: MailFolder | null;
  canEmptyTrash: boolean;
  canEmptySpam: boolean;
}

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

function formatUnit(value: number, unit: string, floorBelowCap = false): string {
  const scaled = floorBelowCap ? Math.floor(value * 10) / 10 : Math.round(value * 10) / 10;
  return Number.isInteger(scaled) ? `${scaled} ${unit}` : `${scaled.toFixed(1)} ${unit}`;
}

/** Formats byte counts in binary units matching the 500 MiB POP3 warning cap. */
export function formatPOP3StorageBytes(bytes: number, capBytes?: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const floorBelowCap = capBytes !== undefined && capBytes > 0 && bytes < capBytes;
  if (bytes < KIB) return `${Math.round(bytes)} B`;
  if (bytes < MIB) return formatUnit(bytes / KIB, 'KiB', floorBelowCap);
  if (bytes < GIB) return formatUnit(bytes / MIB, 'MiB', floorBelowCap);
  return formatUnit(bytes / GIB, 'GiB', floorBelowCap);
}

export function computePOP3TrashUsageLevel(usage: MailPOP3TrashUsage): POP3TrashUsageLevel {
  if (usage.level === 'normal' || usage.level === 'warning' || usage.level === 'exceeded') {
    return usage.level;
  }
  const cap = usage.cap_bytes > 0 ? usage.cap_bytes : DEFAULT_POP3_TRASH_CAP_BYTES;
  const used = Math.max(0, usage.used_bytes);
  if (used >= cap) return 'exceeded';
  if (used * 4 >= cap * 3) return 'warning';
  return 'normal';
}

export function computePOP3TrashUsagePercent(usage: MailPOP3TrashUsage): number {
  const cap = usage.cap_bytes > 0 ? usage.cap_bytes : DEFAULT_POP3_TRASH_CAP_BYTES;
  const used = Math.max(0, usage.used_bytes);
  return Math.floor((used * 100) / cap);
}

/**
 * Resolves combined POP3 local Trash + Spam storage usage for one Mail Account.
 * Returns null for IMAP accounts or when the server did not report usage.
 */
export function resolveAccountPOP3TrashUsage(
  account: MailAccount | undefined,
  accountFolders: readonly MailFolder[] = [],
  preferredFolder?: MailFolder,
): MailPOP3TrashUsage | null {
  if (!account || account.protocol !== 'pop3') return null;
  if (
    preferredFolder &&
    preferredFolder.account_id === account.id &&
    (preferredFolder.role === 'trash' || preferredFolder.role === 'spam') &&
    preferredFolder.pop3_trash_usage
  ) {
    return preferredFolder.pop3_trash_usage;
  }
  if (account.pop3?.trash_usage) return account.pop3.trash_usage;
  for (const folder of accountFolders) {
    if ((folder.role === 'trash' || folder.role === 'spam') && folder.pop3_trash_usage) {
      return folder.pop3_trash_usage;
    }
  }
  return null;
}

export function selectPOP3TrashWarningBanners(params: {
  selection: MailSelection;
  selectedFolder?: MailFolder;
  accounts: readonly MailAccount[];
  accountsByID: ReadonlyMap<string, MailAccount>;
  foldersByAccount: ReadonlyMap<string, readonly MailFolder[]>;
}): POP3TrashBannerItem[] {
  const { selection, selectedFolder, accounts, accountsByID, foldersByAccount } = params;
  let scopedAccounts: readonly MailAccount[];
  if (selection.kind === 'folder') {
    const folderAccount = selectedFolder ? accountsByID.get(selectedFolder.account_id) : undefined;
    scopedAccounts = folderAccount ? [folderAccount] : [];
  } else {
    scopedAccounts = accounts;
  }

  const banners: POP3TrashBannerItem[] = [];
  for (const account of scopedAccounts) {
    if (account.protocol !== 'pop3') continue;
    const accountFolders = foldersByAccount.get(account.id) ?? [];
    const usage = resolveAccountPOP3TrashUsage(account, accountFolders, selectedFolder);
    if (!usage) continue;
    const level = computePOP3TrashUsageLevel(usage);
    if (level === 'normal') continue;

    const trashFolder = accountFolders.find((f) => f.selectable && f.role === 'trash') ?? null;
    const spamFolder = accountFolders.find((f) => f.selectable && f.role === 'spam') ?? null;
    banners.push({
      account,
      usage,
      level,
      percent: computePOP3TrashUsagePercent(usage),
      trashFolder,
      spamFolder,
      canEmptyTrash: Boolean(trashFolder && trashFolder.total_count > 0),
      canEmptySpam: Boolean(spamFolder && spamFolder.total_count > 0),
    });
  }
  return banners;
}
