import { useQuery } from '@tanstack/react-query';
import { Bell, Calendar, Crown, Filter, Newspaper, ShoppingBag, type LucideIcon } from 'lucide-react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type MailViewResource = components['schemas']['MailViewResource'];

export const mailViewsPath = '/api/v1/mail/views' as const;

export const mailViewsPrefixKey = (userID: string) => ['mail', userID, 'views'] as const;
export const mailViewsKey = (userID: string, includeHidden = false) =>
  ['mail', userID, 'views', 'list', includeHidden ? 'all' : 'enabled'] as const;

const BUILT_IN_MAIL_VIEW_META: Readonly<
  Record<string, { icon: LucideIcon; description: string }>
> = {
  vip: { icon: Crown, description: 'Messages from your VIP senders.' },
  invites: { icon: Calendar, description: 'Calendar invitations and event updates.' },
  notifications: {
    icon: Bell,
    description: 'Automated alerts, security notices, and account updates.',
  },
  newsletters: { icon: Newspaper, description: 'Mailing lists, digests, and subscriptions.' },
  purchases: {
    icon: ShoppingBag,
    description: 'Receipts, invoices, order confirmations, and deliveries.',
  },
};

/** Icon for a Built-in or Rule-backed Mail View, used in the sidebar and Cmd/Ctrl+K. */
export function mailViewIcon(view: Pick<MailViewResource, 'id' | 'kind'>): LucideIcon {
  if (view.kind === 'rule') return Filter;
  return BUILT_IN_MAIL_VIEW_META[view.id]?.icon ?? Filter;
}

/** Human-readable description for Built-in Mail Views in User Settings -> Mail -> Mail views. */
export function mailViewDescription(viewID: string): string {
  return BUILT_IN_MAIL_VIEW_META[viewID]?.description ?? 'Filtered mail view.';
}

export function useMailViews(
  userID: string,
  options: { includeHidden?: boolean; enabled?: boolean } = {},
) {
  const includeHidden = options.includeHidden ?? false;
  const enabled = options.enabled ?? true;
  return useQuery({
    queryKey: mailViewsKey(userID, includeHidden),
    enabled,
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET(mailViewsPath, {
          signal,
          params: includeHidden ? { query: { include_hidden: true } } : undefined,
        }),
      );
      return data.items ?? [];
    },
  });
}
