import type { OutpostApiClient, components } from '@outpost/api-client';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';

import {
  defaultCaptureCamera,
  defaultPickDocuments,
  defaultPickLibrary,
  type DriveUploadPickers,
  type PickedDriveUploadAsset,
} from '@/screens/drive/device-upload-pickers';
import type { DriveTransferManager } from '@/screens/drive/drive-transfer-manager';

import { insertAttachmentMarkdownIntoDoc, markdownFrontmatterEndOffset } from './attach-insert';
import { attachmentMarkdownSource, isMarkdownInlineImageName, type AttachmentSyntax } from './editor-host';

export { insertAttachmentMarkdownIntoDoc, markdownFrontmatterEndOffset };

export type NotesAttachmentDestination = components['schemas']['NotesAttachmentDestination'];

export const ATTACH_HEIC_JPEG_QUALITY = 0.88;
export const CAMERA_PERMISSION_DENIED_MESSAGE =
  'Camera access is turned off. Enable it in Settings to take a photo.';

const HEIC_MIME_RE = /^image\/hei[cf](?:-sequence)?$/iu;
const HEIC_EXT_RE = /\.hei[cf](?:[?#].*)?$/iu;
const JPEG_EXT_RE = /\.jpe?g$/iu;

/** Detects iOS HEIC/HEIF photos by MIME type, filename, or file URI. */
export function isHeicUploadAsset(
  asset: Pick<PickedDriveUploadAsset, 'uri' | 'name' | 'mimeType'>,
): boolean {
  const mime = asset.mimeType?.split(';', 1)[0]?.trim() ?? '';
  if (mime && HEIC_MIME_RE.test(mime)) {
    return true;
  }
  if (asset.name && HEIC_EXT_RE.test(asset.name.trim())) {
    return true;
  }
  return HEIC_EXT_RE.test(asset.uri.trim());
}

/** Normalizes a HEIC/HEIF filename to `.jpg` for cross-platform inline rendering. */
export function heicToJpegFileName(fileName: string | null | undefined): string {
  const trimmed = (fileName ?? '').trim();
  if (!trimmed) {
    return 'photo.jpg';
  }
  if (HEIC_EXT_RE.test(trimmed)) {
    return trimmed.replace(/\.hei[cf]$/iu, '.jpg');
  }
  if (JPEG_EXT_RE.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}.jpg`;
}

export type HeicToJpegConverter = (uri: string) => Promise<{ readonly uri: string }>;
export type TempFileDeleter = (uri: string) => Promise<void>;

export async function defaultConvertHeicToJpeg(uri: string): Promise<{ readonly uri: string }> {
  const context = ImageManipulator.manipulate(uri);
  try {
    const imageRef = await context.renderAsync();
    try {
      const saved = await imageRef.saveAsync({
        format: SaveFormat.JPEG,
        compress: ATTACH_HEIC_JPEG_QUALITY,
        base64: false,
      });
      return { uri: saved.uri };
    } finally {
      imageRef.release();
    }
  } finally {
    context.release();
  }
}

export async function defaultDeleteTempFile(uri: string): Promise<void> {
  try {
    const { File } = await import('expo-file-system');
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // Best-effort cleanup of temporary converted JPEG; never mask upload results.
  }
}

/** Where the document being edited lives, so attachments land next to it. */
export interface MarkdownAttachTarget {
  /** Folder holding the Note or Drive `.md` file (`parent_id`); `null` for the Workspace root. */
  readonly parentId: string | null;
  /** The Note folder the document belongs to (`note_folder_id`), when there is one. */
  readonly noteFolderId: string | null;
  /**
   * The Scratchpad has no folder of its own: its attachments go under `Notes/`, so a
   * "Note folder" or "Same folder" destination never fills the Workspace root.
   */
  readonly standalone?: boolean;
}

export interface AttachmentUploadPlan {
  /** Folder to start from (`undefined`/`null` is the Workspace root). */
  readonly baseId: string | null;
  /** Subfolders to find or create under `baseId`, in order. */
  readonly folders: readonly string[];
}

/**
 * Mirrors web `useAttachments`: the synced `notes_attachment_destination` picks the
 * folder an uploaded attachment goes to.
 * - `custom`: the chosen folder (Workspace root when none is set).
 * - `same_folder`: the document's own folder.
 * - `note_folder` (default): `attachments/` inside the Note folder, or the document's
 *   own folder when it is not in one.
 */
export function resolveAttachmentUploadPlan(
  destination: NotesAttachmentDestination | null | undefined,
  target: MarkdownAttachTarget,
): AttachmentUploadPlan {
  const location = destination?.location ?? 'note_folder';
  if (location === 'custom') {
    return { baseId: destination?.folder_id ?? null, folders: [] };
  }
  if (target.standalone) {
    return { baseId: null, folders: location === 'note_folder' ? ['Notes', 'attachments'] : ['Notes'] };
  }
  if (location === 'same_folder') {
    return { baseId: target.parentId, folders: [] };
  }
  return { baseId: target.noteFolderId ?? target.parentId, folders: ['attachments'] };
}

/** Finds or creates the plan's subfolders (`reuse_existing`) and returns the final folder ID. */
export async function ensureAttachmentUploadFolder(
  apiClient: OutpostApiClient,
  plan: AttachmentUploadPlan,
  signal?: AbortSignal,
): Promise<string | null> {
  let parent = plan.baseId;
  for (const name of plan.folders) {
    const res = await apiClient.POST('/api/v1/drive/items/folders', {
      body: { name, ...(parent ? { parent_id: parent } : {}), reuse_existing: true },
      ...(signal ? { signal } : {}),
    });
    if (!res.data) {
      throw new Error(`Could not prepare the “${name}” folder for attachments.`);
    }
    parent = res.data.id;
  }
  return parent;
}

/** Upload states that end an attach wait (including Wi-Fi / paused states so attach never hangs). */
const SETTLED_UPLOAD_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'needs_retry',
  'waiting_wifi',
  'paused',
]);

/** Uploads one picked file into `parentId` and resolves the new Drive item ID. */
export type MarkdownAttachUploader = (
  asset: PickedDriveUploadAsset,
  parentId: string | null,
) => Promise<{ readonly id: string }>;

/**
 * Uploads through the shared Drive transfer manager (simple upload or resumable `tus`,
 * Wi-Fi policy and the Transfers sheet included). A name clash keeps both files, so
 * attaching never overwrites an existing Drive file.
 */
export function createTransferManagerAttachUploader(manager: DriveTransferManager): MarkdownAttachUploader {
  return async (asset, parentId) => {
    const job = await manager.enqueueUpload({
      sourceUri: asset.uri,
      fileName: asset.name,
      ...(asset.size ? { byteSize: asset.size } : {}),
      mimeType: asset.mimeType ?? null,
      parentId,
      interactive: false,
    });
    const settled = await new Promise<typeof job>((resolve) => {
      let unsubscribe: (() => void) | null = null;
      let done = false;
      const check = () => {
        if (done) return;
        const current = manager.getSnapshot().uploads.find((entry) => entry.id === job.id) ?? job;
        if (!SETTLED_UPLOAD_STATUSES.has(current.status)) return;
        done = true;
        unsubscribe?.();
        resolve(current);
      };
      unsubscribe = manager.subscribe(check);
      if (SETTLED_UPLOAD_STATUSES.has(job.status)) {
        done = true;
        unsubscribe();
        resolve(job);
        return;
      }
      check();
    });
    if (settled.status !== 'completed' || !settled.targetItemId) {
      if (settled.status === 'waiting_wifi') {
        throw new Error(
          `“${asset.name}” is waiting for Wi-Fi. Connect to Wi-Fi or allow cellular uploads in Transfers, then attach again.`,
        );
      }
      if (settled.status === 'paused') {
        throw new Error(`Upload of “${asset.name}” was paused.`);
      }
      if (settled.status === 'cancelled') {
        throw new Error(`Upload of “${asset.name}” was cancelled.`);
      }
      throw new Error(settled.lastError || `Could not upload “${asset.name}”.`);
    }
    return { id: settled.targetItemId };
  };
}

export interface DeviceAttachSourcesOptions {
  readonly apiClient: OutpostApiClient;
  readonly upload: MarkdownAttachUploader;
  readonly target: MarkdownAttachTarget;
  readonly destination: NotesAttachmentDestination | null | undefined;
  /** Path of the document, for relative Markdown links. */
  readonly notePath: string;
  readonly resolveSyntax: () => Promise<AttachmentSyntax>;
  /** Server formatting for a Note (`GET /notes/{id}/attachment?item_id=`), when available. */
  readonly attachmentSourceForItem?: (itemId: string, signal: AbortSignal) => Promise<string | null>;
  readonly pickers?: DriveUploadPickers;
  /** Override for camera permission check (defaults to `ImagePicker.requestCameraPermissionsAsync`). */
  readonly requestCameraPermission?: () => Promise<{ readonly granted: boolean }>;
  /** Override for HEIC/HEIF -> JPEG conversion (defaults to `expo-image-manipulator`). */
  readonly convertHeicToJpeg?: HeicToJpegConverter;
  /** Override for temporary converted JPEG cleanup (defaults to `expo-file-system`). */
  readonly deleteTempFile?: TempFileDeleter;
  /** Shown when a picker, conversion, or upload fails. */
  readonly onError?: (message: string) => void;
}

export interface DeviceAttachSource {
  readonly id: 'photo-library' | 'camera' | 'browse-files';
  readonly label: string;
  readonly run: (context: { readonly query: string }) => Promise<string | null>;
}

/**
 * Photo library, Camera and Browse files for the Markdown editor's Attach tray. Each
 * one uploads the picked files to the User's attachment folder and returns the
 * Markdown to insert, in the User's synced link syntax.
 *
 * iOS HEIC/HEIF photos captured from Camera or selected from Photo library are converted
 * to JPEG via `expo-image-manipulator` before upload (with temp-file cleanup afterward)
 * so inline images render reliably across iOS, Android, and desktop browsers.
 */
export function createDeviceAttachSources(options: DeviceAttachSourcesOptions): DeviceAttachSource[] {
  const convertHeicToJpeg = options.convertHeicToJpeg ?? defaultConvertHeicToJpeg;
  const deleteTempFile = options.deleteTempFile ?? defaultDeleteTempFile;

  const markdownFor = async (itemId: string, fallbackName: string, syntax: AttachmentSyntax): Promise<string> => {
    const controller = new AbortController();
    if (options.attachmentSourceForItem) {
      const fromServer = await options.attachmentSourceForItem(itemId, controller.signal).catch(() => null);
      if (fromServer) return fromServer;
    }
    const res = await options.apiClient
      .GET('/api/v1/drive/items/{id}', { params: { path: { id: itemId } }, signal: controller.signal })
      .catch(() => null);
    const name = res?.data?.name ?? fallbackName;
    const fullPath = res?.data?.path || name;
    return attachmentMarkdownSource(
      options.notePath,
      // Without server-side disambiguation, use the full Workspace path so duplicate
      // filenames in different folders never resolve to the wrong file.
      { name, path: fullPath, wiki_target: fullPath },
      isMarkdownInlineImageName(name),
      syntax,
    );
  };

  const prepareAsset = async (
    asset: PickedDriveUploadAsset,
    convertHeic: boolean,
  ): Promise<{ readonly asset: PickedDriveUploadAsset; readonly tempUri: string | null }> => {
    if (!convertHeic || !isHeicUploadAsset(asset)) {
      return { asset, tempUri: null };
    }
    const converted = await convertHeicToJpeg(asset.uri);
    const tempUri = converted.uri && converted.uri !== asset.uri ? converted.uri : null;
    // Drop the original HEIC `size` so the transfer manager measures the converted JPEG on disk.
    const prepared: PickedDriveUploadAsset = {
      uri: converted.uri,
      name: heicToJpegFileName(asset.name),
      mimeType: 'image/jpeg',
    };
    return { asset: prepared, tempUri };
  };

  const run = (
    pick: () => Promise<readonly PickedDriveUploadAsset[]>,
    { convertHeic }: { readonly convertHeic: boolean },
  ) => async (): Promise<string | null> => {
    try {
      const assets = await pick();
      if (assets.length === 0) return null;
      const folderId = await ensureAttachmentUploadFolder(
        options.apiClient,
        resolveAttachmentUploadPlan(options.destination, options.target),
      );
      const syntax = await options.resolveSyntax();
      const snippets: string[] = [];
      const failureMessages: string[] = [];
      for (const rawAsset of assets) {
        let tempUri: string | null = null;
        try {
          const prepared = await prepareAsset(rawAsset, convertHeic);
          tempUri = prepared.tempUri;
          const uploaded = await options.upload(prepared.asset, folderId);
          snippets.push(await markdownFor(uploaded.id, prepared.asset.name, syntax));
        } catch (error) {
          failureMessages.push(error instanceof Error ? error.message : 'Could not attach the file.');
        } finally {
          if (tempUri) {
            await deleteTempFile(tempUri);
          }
        }
      }
      if (failureMessages.length > 0) {
        if (snippets.length > 0) {
          options.onError?.(
            `Attached ${snippets.length} of ${assets.length} files. ${failureMessages[0]!}`,
          );
        } else {
          options.onError?.(failureMessages[0]!);
        }
      }
      return snippets.length > 0 ? snippets.join('\n') : null;
    } catch (error) {
      options.onError?.(error instanceof Error ? error.message : 'Could not attach the file.');
      return null;
    }
  };

  const pickCamera = async (): Promise<readonly PickedDriveUploadAsset[]> => {
    const checkPermission =
      options.requestCameraPermission ??
      (options.pickers?.captureCamera ? null : () => ImagePicker.requestCameraPermissionsAsync());
    if (checkPermission) {
      const permission = await checkPermission();
      if (!permission.granted) {
        throw new Error(CAMERA_PERMISSION_DENIED_MESSAGE);
      }
    }
    return (options.pickers?.captureCamera ?? defaultCaptureCamera)();
  };

  return [
    {
      id: 'photo-library',
      label: 'Photo library',
      run: run(options.pickers?.pickLibrary ?? defaultPickLibrary, { convertHeic: true }),
    },
    {
      id: 'camera',
      label: 'Camera',
      run: run(pickCamera, { convertHeic: true }),
    },
    {
      id: 'browse-files',
      label: 'Browse files',
      run: run(options.pickers?.pickDocuments ?? defaultPickDocuments, { convertHeic: false }),
    },
  ];
}
