import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Download, File } from 'lucide-react';
import type { components } from '../api/schema';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import { ActionError, PasswordField, SubmitButton, submit, useAction, value } from '../account/controls';
import { HTTPSRefusalScreen } from '../account/https-refusal';
import { Standalone } from '../account/standalone';
import { formatSize } from '../drive/format-size';
import { SharedFilePreview } from './file-preview';
import { PublicFolderShare } from './folder';
import './shares.css';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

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
  const preview = useQuery<components['schemas']['PreviewDetails']>({
    queryKey: ['public-share-preview', token],
    refetchInterval: ({ state }) => state.error ? false : state.data?.video_metadata_pending ? 1000 : false,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/public/shares/{token}/metadata', {
      signal,
      params: { path: { token } },
    })),
  });
  const base = '/api/v1/public/shares/' + encodeURIComponent(token);
  return (
    <Standalone title={share.name} wide>
      <div className="public-share-card" data-testid="public-share-view">
        <p className="public-share-meta">
          <File size={18} aria-hidden="true" />
          <span>{formatSize(share.size_bytes)}</span>
          <span aria-hidden="true">·</span>
          <span>Shared via {share.instance_name}</span>
        </p>
        <section className="public-share-preview" aria-label="File preview">
          {preview.isPending && <p role="status">Loading preview…</p>}
          {preview.isError && (
            <div role="alert">
              <p>{preview.error instanceof APIError ? preview.error.message : 'Could not load the preview.'}</p>
              <button className="secondary-button" type="button" onClick={() => {
                if (preview.error instanceof APIError && [401, 404].includes(preview.error.status)) void refresh();
                else void preview.refetch();
              }}>Try again</button>
            </div>
          )}
          {preview.isSuccess && (
            <SharedFilePreview key={token + preview.data.etag} contentURL={base + '/content'}
              thumbnailURL={base + '/thumbnail'} displayURL={base + '/preview'} metadata={preview.data} reload={() => void preview.refetch()} />
          )}
        </section>
        <dl className="profile-details public-share-details">
          <div><dt>File type</dt><dd>{share.content_type}</dd></div>
          <div><dt>Modified</dt><dd><time dateTime={share.modified_at}>{dateFormat.format(new Date(share.modified_at))}</time></dd></div>
          {share.expires_at && (
            <div><dt>Expires</dt><dd><time dateTime={share.expires_at}>{dateFormat.format(new Date(share.expires_at))}</time></dd></div>
          )}
        </dl>
        <a className="primary-button share-download-button" href={share.download_url}
          download={share.name} referrerPolicy="no-referrer">
          <Download size={16} aria-hidden="true" />Download file
        </a>
      </div>
    </Standalone>
  );
}
