import React, { Suspense } from 'react';

import type { DrivePreviewRenderProps } from '../preview-host';
import { DocumentPreview } from './DocumentPreview';
import { ImagePagerPreview } from './ImagePagerPreview';
import { MarkdownFilePreview } from './MarkdownFilePreview';
import { useDrivePreviewMetadata } from './preview-hooks';
import { resolveDrivePreviewKind } from './preview-kind';
import { TextPreview } from './TextPreview';

// `expo-audio` and `expo-video` reach for their native modules as soon as they are
// imported, so they load only when an audio or video file is opened.
const MediaPreview = React.lazy(async () => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  default: (require('./MediaPreview') as typeof import('./MediaPreview')).MediaPreview,
}));

/**
 * Picks the native viewer for an opened Drive file. The server's content-inspected
 * `handler` (from `/metadata`) decides once it arrives; until then, or offline, the file
 * name does.
 */
export function DriveNativePreview(props: DrivePreviewRenderProps) {
  const { request, apiClient, isOffline } = props;
  const metadata = useDrivePreviewMetadata(apiClient, request.item.id, isOffline);
  const kind = resolveDrivePreviewKind(request.item, metadata.data);
  switch (kind) {
    case 'image':
      // One pager for the whole folder: swiping changes `request.item`, not the pager.
      return <ImagePagerPreview {...props} />;
    case 'markdown':
      return <MarkdownFilePreview key={request.item.id} {...props} />;
    case 'audio':
    case 'video':
      return (
        <Suspense fallback={null}>
          <MediaPreview key={`${kind}:${request.item.id}`} {...props} kind={kind} />
        </Suspense>
      );
    case 'text':
    case 'table':
      return <TextPreview key={request.item.id} {...props} kind={kind} />;
    case 'pdf':
    case 'native':
      return <DocumentPreview key={`${kind}:${request.item.id}`} {...props} kind={kind} />;
  }
}
