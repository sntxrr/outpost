import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { showToast } from '../components/ui/toast';
import {
  invalidateMailViewQueries,
  mailViewConversationsPrefixKey,
  mailViewMessagesPrefixKey,
  mailViewsKey,
} from './views-api';

export type MailVIPResource = components['schemas']['MailVIPResource'];
export type MailVIPListResponse = components['schemas']['MailVIPListResponse'];

export const mailVIPsPath = '/api/v1/mail/vips' as const;

export const mailVIPsKey = (userID: string) => ['mail', userID, 'vips'] as const;

export const EMPTY_VIP_EMAIL_SET: ReadonlySet<string> = new Set();

export function normalizeVIPEmail(address?: string | null): string {
  return (address ?? '').trim().toLowerCase();
}

export function buildVIPEmailSet(data?: MailVIPListResponse | null): ReadonlySet<string> {
  const emails = data?.resolved_emails;
  if (!emails || emails.length === 0) return EMPTY_VIP_EMAIL_SET;
  const out = new Set<string>();
  for (const raw of emails) {
    const norm = normalizeVIPEmail(raw);
    if (norm) out.add(norm);
  }
  return out;
}

export function isAddressVIP(emailSet: ReadonlySet<string>, address?: string | null): boolean {
  if (emailSet.size === 0) return false;
  const norm = normalizeVIPEmail(address);
  return norm !== '' && emailSet.has(norm);
}

export function findVIPsMatchingEmail(
  items: readonly MailVIPResource[],
  address?: string | null,
): MailVIPResource[] {
  const norm = normalizeVIPEmail(address);
  if (!norm) return [];
  return items.filter(
    (vip) =>
      normalizeVIPEmail(vip.email_address) === norm ||
      (vip.emails ?? []).some((em) => normalizeVIPEmail(em) === norm),
  );
}

export interface VIPRowLike {
  id: string;
  folderRole?: string;
  primarySender?: { address?: string | null } | null;
  senderEmails?: readonly string[];
}

/**
 * True when an Inbox/folder list row should display the subtle VIP indicator
 * beside its sender. Drafts and Sent rows never carry the incoming VIP glyph.
 */
export function isRowVIPSender(
  row: Pick<VIPRowLike, 'folderRole' | 'primarySender' | 'senderEmails'>,
  emailSet: ReadonlySet<string>,
): boolean {
  if (emailSet.size === 0) return false;
  if (row.folderRole === 'drafts' || row.folderRole === 'sent') return false;
  if (row.senderEmails && row.senderEmails.length > 0) {
    return row.senderEmails.some((addr) => isAddressVIP(emailSet, addr));
  }
  return isAddressVIP(emailSet, row.primarySender?.address);
}

/**
 * Resolves the deduplicated lowercase sender email addresses targeted by a
 * one-click Mark as VIP / Remove from VIP action over one or more list rows.
 * When `vipEmailSet` is supplied and a row has an external sender that is
 * already VIP, that VIP sender is picked first so the menu matches the row's
 * VIP indicator.
 */
export function resolveVIPTargetAddresses(
  rows: readonly VIPRowLike[],
  scopeRole?: string,
  ownAddresses?: ReadonlySet<string>,
  vipEmailSet?: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.id.startsWith('drf_')) continue;
    const role = row.folderRole ?? scopeRole;
    if (role === 'drafts' || role === 'sent') continue;
    const candidates: string[] = [];
    if (row.senderEmails && row.senderEmails.length > 0) {
      candidates.push(...row.senderEmails);
    } else if (row.primarySender?.address) {
      candidates.push(row.primarySender.address);
    }
    const normalized = candidates.map(normalizeVIPEmail).filter(Boolean);
    if (normalized.length === 0) continue;
    // Prefer external senders when ownAddresses is known so a conversation
    // where the User replied still toggles the correspondent's VIP status.
    const external = ownAddresses ? normalized.filter((addr) => !ownAddresses.has(addr)) : normalized;
    if (external.length === 0) continue;
    const existingVIP =
      vipEmailSet && vipEmailSet.size > 0
        ? external.find((addr) => vipEmailSet.has(addr))
        : undefined;
    const picked = existingVIP ?? external[0]!;
    if (!seen.has(picked)) {
      seen.add(picked);
      out.push(picked);
    }
  }
  return out;
}

/**
 * Resolves the sender email address toggled by the reading-pane `⋯` overflow
 * menu for an open conversation or single message. Uses the same rule as list
 * rows: newest external sender, preferring an already-VIP external sender when
 * `vipEmailSet` is provided, and returning `null` for self-only threads.
 */
export function resolveReadingPaneVIPAddress(
  messages: readonly { from?: { address?: string | null } | null; is_sent?: boolean; is_draft?: boolean }[],
  fallbackSender?: { address?: string | null } | null,
  ownAddresses?: ReadonlySet<string>,
  vipEmailSet?: ReadonlySet<string>,
): string | null {
  const external: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (raw?: string | null) => {
    const addr = normalizeVIPEmail(raw);
    if (!addr || seen.has(addr)) return;
    if (ownAddresses && ownAddresses.has(addr)) return;
    seen.add(addr);
    external.push(addr);
  };
  for (const msg of messages) {
    if (msg.is_draft || msg.is_sent) continue;
    addCandidate(msg.from?.address);
  }
  if (external.length === 0) {
    for (const msg of messages) {
      if (msg.is_draft) continue;
      addCandidate(msg.from?.address);
    }
  }
  if (external.length === 0) {
    addCandidate(fallbackSender?.address);
  }
  if (external.length === 0) return null;
  if (vipEmailSet && vipEmailSet.size > 0) {
    const existingVIP = external.find((addr) => vipEmailSet.has(addr));
    if (existingVIP) return existingVIP;
  }
  return external[0]!;
}

/**
 * Targeted invalidation for `item.changed` (`resource_type: 'mail_vip'`) and
 * VIP mutations. Refreshes the VIP list, Mail Views counts, VIP view rows, and
 * open message/conversation details without cancelling active Inbox or folder
 * message lists.
 */
export function invalidateMailVIPQueries(queryClient: QueryClient, userID: string): void {
  void queryClient.invalidateQueries({ queryKey: mailVIPsKey(userID) });
  invalidateMailViewQueries(queryClient, userID, 'vip');
}

/**
 * Lighter invalidation used when a Contact SSE event arrives: skips work on
 * regular `contact` updates when the Workspace has no active Contact-linked
 * VIPs in cache (so CardDAV syncs do not refetch mail), while still refreshing
 * on `contact_trash` events (so restoring a trashed Contact VIP resumes VIP
 * matching live) and never invalidating open conversation/message details.
 */
export function invalidateMailVIPQueriesOnContactChange(
  queryClient: QueryClient,
  userID: string,
  resourceType?: unknown,
): void {
  const isTrashEvent = resourceType === 'contact_trash';
  const cached = queryClient.getQueryData<MailVIPListResponse>(mailVIPsKey(userID));
  if (!isTrashEvent && cached && !(cached.items ?? []).some((item) => item.kind === 'contact')) {
    return;
  }
  void queryClient.invalidateQueries({ queryKey: mailVIPsKey(userID) });
  void queryClient.invalidateQueries({ queryKey: mailViewsKey(userID, false) });
  void queryClient.invalidateQueries({ queryKey: mailViewsKey(userID, true) });
  void queryClient.invalidateQueries({ queryKey: mailViewMessagesPrefixKey(userID, 'vip') });
  void queryClient.invalidateQueries({ queryKey: mailViewConversationsPrefixKey(userID, 'vip') });
}

export function useMailVIPs(userID: string, enabled = true) {
  return useQuery({
    queryKey: mailVIPsKey(userID),
    enabled,
    staleTime: 30_000,
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET(mailVIPsPath, { signal }),
      ),
  });
}

export function useCreateMailVIP(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: { contact_id?: string; email_address?: string }) =>
      requireData(
        await apiClient.POST(mailVIPsPath, { body }),
      ),
    onSuccess: () => {
      invalidateMailVIPQueries(queryClient, userID);
    },
  });
}

export function useDeleteMailVIP(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vipID: string) => {
      const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
        params: { path: { id: vipID } },
      });
      if (res.error) {
        const detail =
          typeof res.error === 'object' && res.error !== null && 'detail' in res.error && typeof res.error.detail === 'string'
            ? res.error.detail
            : 'Could not remove VIP.';
        throw new Error(detail);
      }
      return vipID;
    },
    onSuccess: () => {
      invalidateMailVIPQueries(queryClient, userID);
    },
  });
}

/**
 * One-click Mark as VIP / Remove from VIP mutation shared by sender popovers,
 * message right-click menus, bulk selection bar, and reading-pane `⋯` overflow.
 */
export function useToggleMailVIP(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ addresses, remove }: { addresses: readonly string[]; remove: boolean }) => {
      const unique = [...new Set(addresses.map(normalizeVIPEmail).filter(Boolean))];
      if (unique.length === 0) return { count: 0, remove, single: '' };

      if (remove) {
        const current =
          queryClient.getQueryData<MailVIPListResponse>(mailVIPsKey(userID)) ??
          requireData(await apiClient.GET(mailVIPsPath));
        const toDelete = new Set<string>();
        for (const addr of unique) {
          for (const match of findVIPsMatchingEmail(current.items ?? [], addr)) {
            toDelete.add(match.id);
          }
        }
        for (const vipID of toDelete) {
          const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
            params: { path: { id: vipID } },
          });
          if (res.error && res.response.status !== 404) {
            throw new Error('Could not remove VIP.');
          }
        }
        return { count: unique.length, remove: true, single: unique.length === 1 ? unique[0]! : '' };
      }

      const current = queryClient.getQueryData<MailVIPListResponse>(mailVIPsKey(userID));
      const existing = buildVIPEmailSet(current);
      const existingContactIDs = new Set(
        (current?.items ?? []).map((item) => item.contact_id).filter((id): id is string => Boolean(id)),
      );
      for (const addr of unique) {
        if (existing.has(addr)) continue;
        // When exactly one active Contact owns this address, link the Contact
        // so one-click Mark as VIP matches Manage VIPs (multi-email expansion
        // and Contact Trash/Restore). Fall back to raw email otherwise.
        let matchedContactID: string | null = null;
        try {
          const suggestRes = await apiClient.GET('/api/v1/mail/recipient-suggestions', {
            params: { query: { q: addr, limit: 10 } },
          });
          if (suggestRes.data?.items) {
            const contactIDs = new Set<string>();
            for (const item of suggestRes.data.items) {
              if (
                item.source === 'contact' &&
                item.contact_id &&
                normalizeVIPEmail(item.address) === addr
              ) {
                contactIDs.add(item.contact_id);
              }
            }
            if (contactIDs.size === 1) {
              matchedContactID = [...contactIDs][0]!;
            }
          }
        } catch {
          // Best-effort lookup; fall back to raw email address.
        }
        if (matchedContactID && existingContactIDs.has(matchedContactID)) {
          continue;
        }
        const res = await apiClient.POST(mailVIPsPath, {
          body: matchedContactID ? { contact_id: matchedContactID } : { email_address: addr },
        });
        if (res.error && res.response.status !== 409) {
          const detail =
            typeof res.error === 'object' && res.error !== null && 'detail' in res.error && typeof res.error.detail === 'string'
              ? res.error.detail
              : 'Could not mark sender as VIP.';
          throw new Error(detail);
        }
        if (matchedContactID) {
          existingContactIDs.add(matchedContactID);
        }
      }
      return { count: unique.length, remove: false, single: unique.length === 1 ? unique[0]! : '' };
    },
    onSuccess: (result) => {
      invalidateMailVIPQueries(queryClient, userID);
      if (result.count === 0) return;
      if (result.remove) {
        showToast({
          message: result.single ? `Removed ${result.single} from VIP` : `Removed ${result.count} senders from VIP`,
        });
      } else {
        showToast({
          message: result.single ? `Marked ${result.single} as VIP` : `Marked ${result.count} senders as VIP`,
        });
      }
    },
    onError: (error) => {
      showToast({
        tone: 'error',
        message: 'Could not update VIPs',
        detail: error instanceof Error ? error.message : undefined,
      });
    },
  });
}
