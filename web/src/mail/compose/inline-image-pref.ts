import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { preferencesQuery } from '../../api/queries';
import type { components } from '../../api/schema';
import type { InlineImageSizePreset } from './inline-image';

type Preferences = components['schemas']['Preferences'];

export interface InlineImagePreferenceAPI {
  getPreferences: () => Promise<{ response: Response; data?: Preferences; error?: unknown }>;
  patchPreferences: (args: {
    ifMatch?: string;
    size: InlineImageSizePreset;
  }) => Promise<{ response: Response; data?: Preferences; error?: unknown }>;
}

const defaultAPI: InlineImagePreferenceAPI = {
  getPreferences: () => apiClient.GET('/api/v1/me/preferences'),
  patchPreferences: ({ ifMatch, size }) =>
    apiClient.PATCH('/api/v1/me/preferences', {
      ...(ifMatch ? { params: { header: { 'If-Match': ifMatch } } } : {}),
      body: { mail_inline_image_size: size },
    }),
};

interface PreferenceQueue {
  pending: InlineImageSizePreset | null;
  running: boolean;
}

const queues = new Map<string, PreferenceQueue>();

export function resetInlineImagePreferenceQueues() {
  queues.clear();
}

// Silently persists mail_inline_image_size via PATCH /api/v1/me/preferences
// using a per-user latest-wins serialized queue with stale-ETag (412) retry.
// Never surfaces errors to Compose; picking a preset stays completely quiet.
export function persistInlineImageSize(
  queryClient: QueryClient,
  userID: string,
  size: InlineImageSizePreset,
  api: InlineImagePreferenceAPI = defaultAPI,
): Promise<void> {
  const { queryKey } = preferencesQuery(userID);
  const cached = queryClient.getQueryData<Preferences>(queryKey);
  if (cached && cached.mail_inline_image_size !== size) {
    queryClient.setQueryData<Preferences>(queryKey, { ...cached, mail_inline_image_size: size });
  }

  let queue = queues.get(userID);
  if (!queue) {
    queue = { pending: null, running: false };
    queues.set(userID, queue);
  }
  queue.pending = size;
  if (queue.running) return Promise.resolve();

  queue.running = true;
  return (async () => {
    try {
      while (queue.pending !== null) {
        const nextSize = queue.pending;
        queue.pending = null;
        await flushOne(queryClient, userID, nextSize, api);
      }
    } finally {
      queue.running = false;
      if (queue.pending === null && queues.get(userID) === queue) {
        queues.delete(userID);
      }
    }
  })();
}

async function flushOne(
  queryClient: QueryClient,
  userID: string,
  size: InlineImageSizePreset,
  api: InlineImagePreferenceAPI,
): Promise<void> {
  const { queryKey } = preferencesQuery(userID);
  const desiredSize = () => queues.get(userID)?.pending ?? size;
  try {
    let etag = queryClient.getQueryData<Preferences>(queryKey)?.etag;
    if (!etag) {
      const fetched = await api.getPreferences();
      if (fetched.response.ok && fetched.data) {
        queryClient.setQueryData<Preferences>(queryKey, {
          ...fetched.data,
          mail_inline_image_size: desiredSize(),
        });
        etag = fetched.data.etag;
      }
    }
    let result = await api.patchPreferences({ ifMatch: etag, size });
    if (result.response.status === 412) {
      const refreshed = await api.getPreferences();
      if (refreshed.response.ok && refreshed.data) {
        queryClient.setQueryData<Preferences>(queryKey, {
          ...refreshed.data,
          mail_inline_image_size: desiredSize(),
        });
        result = await api.patchPreferences({ ifMatch: refreshed.data.etag, size });
      }
    }
    if (result.response.ok && result.data) {
      await queryClient.cancelQueries({ queryKey });
      // Preserve any newer optimistic pick that arrived while this PATCH was in flight.
      const pending = queues.get(userID)?.pending;
      queryClient.setQueryData<Preferences>(queryKey, pending
        ? { ...result.data, mail_inline_image_size: pending }
        : result.data);
    }
  } catch {
    // Silent preference persistence: never disrupt composing on network/server failure.
  }
}
