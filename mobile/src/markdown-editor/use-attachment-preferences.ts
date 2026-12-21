import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import { useContext } from 'react';

import { PREFERENCES_QUERY_KEY } from '@/calendar-primitives/calendars';
import type { ServerPreferences } from '@/calendar-primitives/types';

import type { NotesAttachmentDestination } from './device-attach';
import type { NotesAttachmentSyntax } from './editor-host';

const INERT_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false, gcTime: 0 } },
});

export interface NotesAttachmentPreferences {
  /** Synced `notes_attachment_syntax`; `undefined` until the preferences load. */
  readonly attachmentSyntax: NotesAttachmentSyntax | undefined;
  /** Synced `notes_attachment_destination`; `null` until the preferences load. */
  readonly attachmentDestination: NotesAttachmentDestination | null;
}

/**
 * The User's synced Notes attachment settings (link syntax and upload folder), read
 * from the shared `GET /api/v1/me/preferences` query so every Markdown editor formats
 * and files attachments the same way web does.
 */
export function useNotesAttachmentPreferences(
  apiClient: OutpostApiClient | null | undefined,
): NotesAttachmentPreferences {
  const queryClient = useContext(QueryClientContext) ?? null;
  const hasQueryClient = queryClient !== null;
  const query = useQuery<ServerPreferences | null>(
    {
      queryKey: PREFERENCES_QUERY_KEY,
      enabled: hasQueryClient && Boolean(apiClient),
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!apiClient) return null;
        const res = await apiClient.GET('/api/v1/me/preferences', { signal });
        if (!res.response.ok) {
          throw new Error(`Preferences request failed (${res.response.status})`);
        }
        return res.data ?? null;
      },
    },
    hasQueryClient ? undefined : INERT_QUERY_CLIENT,
  );
  const syntax = query.data?.notes_attachment_syntax;
  return {
    attachmentSyntax: syntax === 'wiki' || syntax === 'markdown' ? syntax : undefined,
    attachmentDestination: query.data?.notes_attachment_destination ?? null,
  };
}
