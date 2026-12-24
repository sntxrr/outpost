import { useQuery, type QueryKey } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { APIError, checkResponse } from '../api/result';
import {
  formatDateTime,
  getDateTimePreferences,
  subscribeDateTimePreferences,
} from '../lib/date-time';

export type DerivedImageResult = Blob | { retryAfter: number } | null;

const maxConcurrentDerivedRequests = 3;
let activeDerivedRequests = 0;
const waitingDerivedRequests: Array<() => void> = [];

export async function fetchDerivedImage(
  href: string,
  signal: AbortSignal,
): Promise<DerivedImageResult> {
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    function start() {
      signal.removeEventListener('abort', cancel);
      activeDerivedRequests += 1;
      resolve();
    }
    function cancel() {
      const index = waitingDerivedRequests.indexOf(start);
      if (index >= 0) waitingDerivedRequests.splice(index, 1);
      reject(signal.reason);
    }
    if (activeDerivedRequests < maxConcurrentDerivedRequests) start();
    else {
      waitingDerivedRequests.push(start);
      signal.addEventListener('abort', cancel, { once: true });
    }
  });
  try {
    const response = await fetch(href, { signal });
    if (response.status === 200) return await response.blob();
    await response.body?.cancel();
    const retryAfter = response.headers.get('Retry-After');
    if (response.status === 202 || (response.status === 503 && retryAfter)) {
      const seconds = Number(retryAfter);
      return { retryAfter: Number.isFinite(seconds) ? Math.max(1, seconds) : 1 };
    }
    return null;
  } finally {
    activeDerivedRequests -= 1;
    waitingDerivedRequests.shift()?.();
  }
}

export function useDerivedPreviewImage(
  queryKey: QueryKey,
  href: string | undefined,
  options?: {
    gcTime?: number;
    refetchOnWindowFocus?: boolean;
    refetchOnReconnect?: boolean;
  },
) {
  const query = useQuery({
    queryKey,
    enabled: !!href,
    staleTime: 30_000,
    retry: false,
    gcTime: options?.gcTime,
    refetchOnWindowFocus: options?.refetchOnWindowFocus,
    refetchOnReconnect: options?.refetchOnReconnect,
    queryFn: ({ signal }) => fetchDerivedImage(href!, signal),
    refetchInterval: ({ state }) =>
      state.data && 'retryAfter' in state.data ? state.data.retryAfter * 1000 : false,
  });

  const blob = query.data instanceof Blob ? query.data : undefined;
  const [image, setImage] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setImage({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  const objectURL = image?.blob === blob ? image?.url : undefined;
  const url = href ? objectURL : undefined;
  return { url, pending: !!href && (query.isPending || (!!query.data && !url)) };
}

export function PreviewModifiedTime({ value }: { value: string }) {
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  return <time dateTime={value}>{formatDateTime(value, prefs, { style: 'medium' }) || value}</time>;
}

export function usePreviewDownload(setNotice: (notice: string) => void, href?: string) {
  const request = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => () => request.current?.abort(), [href]);

  async function start(url: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setChecking(true);
    setNotice('');
    const check = new URL(url, window.location.origin);
    check.searchParams.set('check', 'true');
    try {
      const response = await fetch(check, { signal: controller.signal });
      if (!response.ok) {
        checkResponse({ response, error: await response.json().catch(() => undefined) });
      }
      if (response.status !== 204) {
        await response.body?.cancel();
        throw new Error('Unexpected download check response');
      }
      controller.signal.throwIfAborted();

      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.click();
    } catch (error) {
      if (!controller.signal.aborted) {
        setNotice(error instanceof APIError ? error.message : 'Could not start the download. Try again.');
      }
    } finally {
      request.current = null;
      setChecking(false);
    }
  }

  return { start, checking };
}

export function PreviewDownloadButton({
  href,
  label,
  filename,
  mode = 'check',
  setNotice,
}: {
  href: string;
  label: string;
  filename?: string;
  mode?: 'check' | 'anchor';
  setNotice: (notice: string) => void;
}) {
  const { start, checking } = usePreviewDownload(setNotice, href);
  if (mode === 'anchor') {
    return (
      <a
        className="secondary-button preview-download-link"
        href={href}
        download={filename ?? ''}
        referrerPolicy="no-referrer"
      >
        <Download size={15} aria-hidden="true" />
        {label}
      </a>
    );
  }
  return (
    <button
      type="button"
      className="secondary-button"
      aria-disabled={checking}
      onClick={() => void start(href)}
    >
      <Download size={15} aria-hidden="true" />
      {label}
    </button>
  );
}
