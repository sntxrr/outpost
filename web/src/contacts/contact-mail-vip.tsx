import { useIsMutating, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Crown } from 'lucide-react';
import { useRef } from 'react';
import { apiClient } from '../api/client';
import { Tip } from '../components/ui/icon-button';
import { showToast } from '../components/ui/toast';
import { useMailAccounts } from '../mail/accounts-query';
import {
  invalidateMailVIPQueries,
  mailVIPsKey,
  mailVIPsPath,
  useMailVIPs,
  type MailVIPListResponse,
  type MailVIPResource,
} from '../mail/vips-api';

export const contactMailVIPMutationKey = (userID: string, contactID: string) =>
  ['mail', userID, 'vips', 'contact', contactID] as const;

export function findContactMailVIP(
  items: readonly MailVIPResource[] | undefined,
  contactID: string,
): MailVIPResource | undefined {
  if (!items?.length || !contactID) return undefined;
  return items.find((item) => item.kind === 'contact' && item.contact_id === contactID);
}

function recomputeResolvedEmails(items: readonly MailVIPResource[]): string[] {
  const emailSet = new Set<string>();
  for (const item of items) {
    for (const raw of item.emails ?? []) {
      const normalized = raw.trim().toLowerCase();
      if (normalized) emailSet.add(normalized);
    }
  }
  return [...emailSet].sort();
}

export function patchMailVIPsCacheOnAdd(
  prev: MailVIPListResponse | undefined,
  created: MailVIPResource,
): MailVIPListResponse | undefined {
  if (!prev) return prev;
  if (prev.items.some((item) => item.id === created.id)) return prev;
  const items = [created, ...prev.items];
  return {
    items,
    resolved_emails: recomputeResolvedEmails(items),
  };
}

export function patchMailVIPsCacheOnRemove(
  prev: MailVIPListResponse | undefined,
  vipID: string,
): MailVIPListResponse | undefined {
  if (!prev) return prev;
  const items = prev.items.filter((item) => item.id !== vipID);
  return {
    items,
    resolved_emails: recomputeResolvedEmails(items),
  };
}

function extractErrorDetail(error: unknown, fallback: string): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'detail' in error &&
    typeof error.detail === 'string' &&
    error.detail.trim() !== ''
  ) {
    return error.detail;
  }
  return fallback;
}

export interface ToggleContactMailVIPResult {
  added: boolean;
  vip?: MailVIPResource;
  removedID?: string;
}

export async function toggleContactMailVIP({
  queryClient,
  userID,
  contactID,
  existingVIPID,
}: {
  queryClient: QueryClient;
  userID: string;
  contactID: string;
  existingVIPID?: string;
}): Promise<ToggleContactMailVIPResult> {
  if (existingVIPID) {
    const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
      params: { path: { id: existingVIPID } },
    });
    if (res.error && res.response.status !== 404) {
      throw new Error(extractErrorDetail(res.error, 'Could not remove Mail VIP.'));
    }
    queryClient.setQueryData<MailVIPListResponse>(
      mailVIPsKey(userID),
      (prev) => patchMailVIPsCacheOnRemove(prev, existingVIPID),
    );
    invalidateMailVIPQueries(queryClient, userID);
    return { added: false, removedID: existingVIPID };
  }

  const res = await apiClient.POST(mailVIPsPath, {
    body: { contact_id: contactID },
  });
  if (res.error) {
    if (res.response.status === 409) {
      invalidateMailVIPQueries(queryClient, userID);
      await queryClient.refetchQueries({ queryKey: mailVIPsKey(userID), type: 'active' });
      return { added: true };
    }
    throw new Error(extractErrorDetail(res.error, 'Could not mark contact as Mail VIP.'));
  }

  const created = res.data;
  if (created) {
    queryClient.setQueryData<MailVIPListResponse>(
      mailVIPsKey(userID),
      (prev) => patchMailVIPsCacheOnAdd(prev, created),
    );
  }
  invalidateMailVIPQueries(queryClient, userID);
  return { added: true, vip: created };
}

/**
 * Subtle Mail VIP toggle for the Contact detail card. Shown only when at least
 * one Mail Account is connected, the Contact is not in Trash, and the Mail VIP
 * list has loaded (so status never flashes on initial render). Works on both
 * local and synced/read-only Address Books without modifying the vCard.
 */
export function ContactMailVIPToggle({
  userID,
  contactID,
  contactName,
  trashed = false,
  disabled = false,
}: {
  userID: string;
  contactID: string;
  contactName: string;
  trashed?: boolean;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const inFlightRef = useRef(false);
  const accounts = useMailAccounts(userID, !trashed);
  const hasMailAccount = !trashed && (accounts.data?.length ?? 0) > 0;
  const vipsQuery = useMailVIPs(userID, hasMailAccount);
  const mutationKey = contactMailVIPMutationKey(userID, contactID);
  const isMutating = useIsMutating({ mutationKey }) > 0;

  const mutation = useMutation({
    mutationKey,
    mutationFn: ({ existingVIPID }: { existingVIPID?: string }) =>
      toggleContactMailVIP({
        queryClient,
        userID,
        contactID,
        existingVIPID,
      }),
    onSuccess: (result) => {
      const cleanName = contactName.trim();
      if (result.added) {
        showToast({ message: cleanName ? `Marked ${cleanName} as Mail VIP` : 'Marked as Mail VIP' });
      } else {
        showToast({ message: cleanName ? `Removed ${cleanName} from Mail VIP` : 'Removed from Mail VIP' });
      }
    },
    onError: (error) => {
      showToast({
        tone: 'error',
        message: 'Could not update Mail VIP',
        detail: error instanceof Error ? error.message : undefined,
      });
    },
  });

  if (!hasMailAccount || vipsQuery.data === undefined) return null;

  const vip = findContactMailVIP(vipsQuery.data.items, contactID);
  const isVIP = Boolean(vip);
  const pending = mutation.isPending || isMutating;
  const tooltip = isVIP ? 'Remove from Mail VIP' : 'Mark as Mail VIP';

  function handleToggle() {
    if (disabled || pending || inFlightRef.current) return;
    inFlightRef.current = true;
    mutation.mutate(
      { existingVIPID: vip?.id },
      {
        onSettled: () => {
          inFlightRef.current = false;
        },
      },
    );
  }

  return (
    <Tip side="bottom" label={tooltip}>
      <button
        type="button"
        className="contact-quick-action contact-vip-toggle"
        aria-pressed={isVIP}
        data-testid="contact-mail-vip-toggle"
        disabled={disabled || pending}
        onClick={handleToggle}
      >
        <Crown size={16} strokeWidth={1.5} aria-hidden="true" />
        <span>Mail VIP</span>
      </button>
    </Tip>
  );
}
