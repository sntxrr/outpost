import { checkResponse } from '../api/result';
import type { components } from '../api/schema';
import { decodeBoundedText, MAX_PREVIEW_BYTES, parseContentRangeTotal } from './preview-parsers';

type PreviewMetadata = components['schemas']['PreviewDetails'];

interface BoundedTextResult {
  text: string;
  byteTruncated: boolean;
  totalBytes: number;
  loadedBytes: number;
}

export async function fetchBoundedText(
  href: string,
  meta: Pick<PreviewMetadata, 'max_preview_bytes' | 'size_bytes' | 'etag' | 'truncated'>,
  signal: AbortSignal,
): Promise<BoundedTextResult> {
  const cap = meta.max_preview_bytes ?? MAX_PREVIEW_BYTES;
  if (meta.size_bytes === 0) {
    return { text: '', byteTruncated: false, totalBytes: 0, loadedBytes: 0 };
  }
  const headers: Record<string, string> = {
    Range: `bytes=0-${cap - 1}`,
    'If-Match': meta.etag,
  };
  const response = await fetch(href, { headers, signal });
  if (response.status === 416) {
    const total = parseContentRangeTotal(response.headers.get('Content-Range'));
    if (total === 0) {
      await response.body?.cancel();
      return { text: '', byteTruncated: false, totalBytes: 0, loadedBytes: 0 };
    }
  }
  if (!response.ok) {
    checkResponse({ response, error: await response.json().catch(() => undefined) });
  }

  // Enforce the preview byte cap on the client stream as defense in depth.
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  let streamCapped = false;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (loaded + value.byteLength > cap) {
          const remaining = cap - loaded;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            loaded += remaining;
          }
          streamCapped = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        loaded += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = new Uint8Array(await response.arrayBuffer());
    const slice = buf.byteLength > cap ? buf.subarray(0, cap) : buf;
    streamCapped = buf.byteLength > cap;
    chunks.push(slice);
    loaded = slice.byteLength;
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const rangeTotal = parseContentRangeTotal(response.headers.get('Content-Range'));
  const totalBytes = rangeTotal ?? meta.size_bytes;
  const byteTruncated = streamCapped || meta.truncated || totalBytes > loaded;
  return {
    text: decodeBoundedText(combined, byteTruncated),
    byteTruncated,
    totalBytes,
    loadedBytes: loaded,
  };
}
