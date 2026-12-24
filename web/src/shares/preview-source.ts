import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { lazyComponent } from '../components/ui/lazy-boundary';
import type { PreviewItem, PreviewSource } from '../preview/file-previewer';
import { shareAPIURL, withShareVersion } from './paths';

export const PUBLIC_SHARE_QUERY_OPTIONS = {
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export const LazyFilePreviewer = lazyComponent(() =>
  import('../preview/file-previewer').then((m) => ({ default: m.FilePreviewer })),
);

export const LazySharedMarkdown = lazyComponent(() =>
  import('./markdown').then((m) => ({ default: m.SharedMarkdown })),
);

export function createSingleFileShareSource(
  token: string,
  downloadURL: string,
  refresh: () => Promise<unknown>,
): PreviewSource {
  const contentURL = shareAPIURL(token, 'content');
  return {
    queryKey: (kind) => ['public-share', token, kind],
    metadata: async (_item, signal) => {
      const result = await apiClient.GET('/api/v1/public/shares/{token}/metadata', {
        signal,
        params: { path: { token } },
      });
      if (result.response.status === 401 || result.response.status === 404) {
        void refresh();
      }
      return requireData(result);
    },
    contentURL: () => contentURL,
    mediaURL: (_item, etag) => withShareVersion(contentURL, etag),
    downloadURL: () => downloadURL,
    derivedImageURL: (_item, variant, etag) => withShareVersion(shareAPIURL(token, variant), etag),
    queryOptions: PUBLIC_SHARE_QUERY_OPTIONS,
    downloadMode: 'anchor',
  };
}

export function createFolderShareSource(
  token: string,
  refresh: () => Promise<unknown>,
): PreviewSource {
  const relativePath = (item: PreviewItem) => item.path ?? item.id;
  return {
    queryKey: (kind) => ['public-share-folder', token, kind],
    metadata: async (item, signal) => {
      const result = await apiClient.GET('/api/v1/public/shares/{token}/metadata', {
        signal,
        params: { path: { token }, query: { path: relativePath(item) } },
      });
      if (result.response.status === 401) {
        void refresh();
      }
      return requireData(result);
    },
    contentURL: (item) => shareAPIURL(token, 'content', relativePath(item)),
    mediaURL: (item, etag) => withShareVersion(shareAPIURL(token, 'content', relativePath(item)), etag),
    downloadURL: (item) => shareAPIURL(token, 'download', relativePath(item)),
    derivedImageURL: (item, variant, etag) =>
      withShareVersion(shareAPIURL(token, variant, relativePath(item)), etag),
    queryOptions: PUBLIC_SHARE_QUERY_OPTIONS,
    downloadMode: 'anchor',
  };
}
