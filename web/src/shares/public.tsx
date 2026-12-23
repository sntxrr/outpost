import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Suspense, useEffect, useMemo } from 'react';
import type { components } from '../api/schema';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import { ActionError, PasswordField, SubmitButton, submit, useAction, value } from '../account/controls';
import { HTTPSRefusalScreen } from '../account/https-refusal';
import { Standalone } from '../account/standalone';
import { LazyBoundary } from '../components/ui/lazy-boundary';
import type { PreviewItem } from '../preview/file-previewer';
import { PreviewModifiedTime } from '../preview/preview-helpers';
import { PublicFolderShare } from './folder';
import {
  createSingleFileShareSource,
  LazyFilePreviewer,
  LazySharedMarkdown,
} from './preview-source';
import './shares.css';

export function PublicShareUnavailable() {
  return (
    <Standalone title="This link is no longer available">
      <p data-testid="public-share-unavailable">
        This Share Link may have expired, been revoked, or been removed.
      </p>
    </Standalone>
  );
}

function ShareUnlockForm({ token, refresh }: { token: string; refresh: () => Promise<unknown> }) {
  const action = useAction();
  return (
    <Standalone title="Unlock Share Link">
      <form className="account-form" method="post" onSubmit={submit((form, element) => void action.run(async () => {
        const result = await apiClient.POST('/api/v1/public/shares/{token}/unlock', {
          params: { path: { token } },
          body: { password: value(form, 'share_unlock_password') },
        });
        if (result.response.status !== 404) checkResponse(result);
        element.reset();
        await refresh();
      }))}>
        <PasswordField name="share_unlock_password" />
        <ActionError error={action.error} />
        <SubmitButton pending={action.pending}>Unlock</SubmitButton>
      </form>
    </Standalone>
  );
}

export function PublicSharePage({ token }: { token: string }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const refusedReason = instance.sign_in_refused_reason;
  const query = useQuery({
    queryKey: ['public-share', token],
    enabled: !refusedReason,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/public/shares/{token}', {
      signal,
      params: { path: { token } },
    })),
  });

  if (refusedReason) {
    return <HTTPSRefusalScreen reason={refusedReason} httpsURL={instance.https_url} context="share" />;
  }

  if (query.isPending) {
    return <Standalone title="Opening Share Link…" loading />;
  }

  if (query.isError) {
    if (query.error instanceof APIError && query.error.code === 'https_required') {
      return <HTTPSRefusalScreen reason={instance.sign_in_refused_reason ?? 'https_required'} httpsURL={instance.https_url} context="share" />;
    }
    if (query.error instanceof APIError && query.error.code === 'share_locked') {
      return <ShareUnlockForm token={token} refresh={query.refetch} />;
    }
    if (query.error instanceof APIError && query.error.status === 429) {
      return (
        <Standalone title="Too many requests">
          <p role="alert">{query.error.message}</p>
        </Standalone>
      );
    }
    return <PublicShareUnavailable />;
  }

  if (query.data.kind === 'folder') {
    return <PublicFolderShare token={token} share={query.data} refresh={query.refetch} />;
  }
  return <PublicShareItem token={token} share={query.data} refresh={query.refetch} />;
}

function PublicShareItem({ token, share, refresh }: {
  token: string;
  share: components['schemas']['PublicShare'];
  refresh: () => Promise<unknown>;
}) {
  useEffect(() => {
    document.title = share.name + ' | Outpost';
  }, [share.name]);

  const item = useMemo<PreviewItem>(() => ({
    id: token,
    name: share.name,
    size_bytes: share.size_bytes,
    modified_at: share.modified_at,
  }), [token, share.name, share.size_bytes, share.modified_at]);

  const items = useMemo(() => [item], [item]);

  const source = useMemo(
    () => createSingleFileShareSource(token, share.download_url, refresh),
    [token, share.download_url, refresh],
  );

  return (
    <LazyBoundary
      label="File preview"
      resetKey={token}
      fallback={<Standalone title="Loading preview…" loading />}
      errorFallback={(
        <Standalone title={share.name}>
          <div className="public-share-card" role="alert">
            <p>Could not load the file preview. Reload the page or download the file directly.</p>
            <div className="public-share-error-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => window.location.reload()}
              >
                Reload
              </button>
              <a
                className="primary-button"
                href={share.download_url}
                download={share.name}
                referrerPolicy="no-referrer"
              >
                Download
              </a>
            </div>
          </div>
        </Standalone>
      )}
    >
      <main className="public-share-fullscreen">
        <LazyFilePreviewer
          mode="embedded"
          testID="public-share-view"
          items={items}
          active={item}
          source={source}
          renderMarkdown={({ text }) => (
            <Suspense fallback={<p className="drive-lightbox-status" role="status">Loading Markdown preview…</p>}>
              <LazySharedMarkdown source={text} />
            </Suspense>
          )}
          renderFooterTrailing={() => (
            <>
              <span>Shared via {share.instance_name}</span>
              {share.expires_at && (
                <span>Expires <PreviewModifiedTime value={share.expires_at} /></span>
              )}
            </>
          )}
        />
      </main>
    </LazyBoundary>
  );
}
