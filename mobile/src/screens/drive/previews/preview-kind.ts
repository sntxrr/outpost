import type { components } from '@outpost/api-client';

import type { DriveItem } from '../drive-logic';

export type DrivePreviewMetadata = components['schemas']['PreviewMetadata'];

/**
 * Which native viewer opens a Drive file:
 * - `image`: swipeable, pinch-to-zoom pager over the images in the folder
 * - `pdf`: Quick Look on iOS, the `PdfRenderer` view on Android
 * - `audio` / `video`: `expo-audio` / `expo-video`, streamed with HTTP `Range`
 * - `text` / `table`: read-only monospace or table viewer
 * - `markdown`: the full Markdown editor (standalone `.md` files)
 * - `native`: everything else (Office, iWork, archives, unknown): the OS preview,
 *   or "Open in another app"
 */
export type DrivePreviewKind = 'image' | 'pdf' | 'audio' | 'video' | 'text' | 'table' | 'markdown' | 'native';

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

/** Files the Notes API edits: `.md` only (it refuses `.markdown`). */
export function isMarkdownFileName(name: string): boolean {
  return extensionOf(name) === 'md';
}

// Used only to pick a viewer before the server's content-inspected `handler` arrives
// (or with no connection). Office formats are never listed: those always go to the
// OS, which decides at runtime whether it can show them.
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp', 'tif', 'tiff']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'aiff', 'aif']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', '3gp']);
const TABLE_EXTENSIONS = new Set(['csv', 'tsv']);
const TEXT_EXTENSIONS = new Set([
  'txt', 'log', 'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx',
  'jsx', 'go', 'py', 'rb', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh', 'zsh', 'bash',
  'sql', 'env', 'conf', 'cfg', 'diff', 'patch', 'svg', 'markdown',
]);

/** Best guess from the file name alone (offline, or before metadata loads). */
export function previewKindFromName(name: string): DrivePreviewKind {
  const ext = extensionOf(name);
  if (ext === 'md') return 'markdown';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'svg') return 'text';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (TABLE_EXTENSIONS.has(ext)) return 'table';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'native';
}

/**
 * Picks the viewer. The server's content-inspected `handler` wins once known, except
 * that `.md` files open in the editor. Hidden `.md` files can't be opened through the
 * Notes API, so they open read-only as text.
 */
export function resolveDrivePreviewKind(
  item: Pick<DriveItem, 'name'> & { readonly hidden?: boolean },
  metadata?: Pick<DrivePreviewMetadata, 'handler'> | null,
): DrivePreviewKind {
  if (isMarkdownFileName(item.name)) return item.hidden ? 'text' : 'markdown';
  switch (metadata?.handler) {
    case 'image':
      return 'image';
    case 'svg':
      // Native image views cannot draw SVG; show its source instead.
      return 'text';
    case 'pdf':
      return 'pdf';
    case 'audio':
      return 'audio';
    case 'video':
      return 'video';
    case 'text':
      return 'text';
    case 'table':
      return 'table';
    case 'fallback':
      return 'native';
    default:
      return previewKindFromName(item.name);
  }
}

/** The images in `siblings` (in on-screen order) for the swipe pager, always including `item`. */
export function imagePagerItems(item: DriveItem, siblings: readonly DriveItem[]): readonly DriveItem[] {
  const images = siblings.filter((entry) => entry.kind === 'file' && previewKindFromName(entry.name) === 'image');
  if (!images.some((entry) => entry.id === item.id)) {
    return [item];
  }
  return images;
}

/** Which image bytes to show full-screen: the `1920 px` display preview or the original. */
export function pickImageVariant(
  metadata: Pick<DrivePreviewMetadata, 'display_preview_supported' | 'preserve_animation'> | null | undefined,
): 'preview' | 'content' {
  if (metadata?.preserve_animation) return 'content';
  if (metadata?.display_preview_supported) return 'preview';
  return 'content';
}

/**
 * The MIME type the OS gets (Android picks the `ACTION_VIEW` app with it). The server's
 * content-inspected type wins, except a generic `application/octet-stream` when the
 * extension says more.
 */
export function mimeTypeForName(name: string, serverType?: string | null): string | undefined {
  const server = serverType?.trim();
  if (server && server !== 'application/octet-stream') return server;
  return mimeTypeFromExtension(name) ?? (server || undefined);
}

function mimeTypeFromExtension(name: string): string | undefined {
  switch (extensionOf(name)) {
    case 'pdf':
      return 'application/pdf';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'doc':
      return 'application/msword';
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'ppt':
      return 'application/vnd.ms-powerpoint';
    case 'odt':
      return 'application/vnd.oasis.opendocument.text';
    case 'ods':
      return 'application/vnd.oasis.opendocument.spreadsheet';
    case 'odp':
      return 'application/vnd.oasis.opendocument.presentation';
    case 'csv':
      return 'text/csv';
    case 'txt':
      return 'text/plain';
    case 'md':
    case 'markdown':
      return 'text/markdown';
    case 'zip':
      return 'application/zip';
    default:
      return undefined;
  }
}
