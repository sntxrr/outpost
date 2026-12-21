import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';

/**
 * The device pickers behind Drive `+ New` uploads and the Markdown editor's Attach
 * tray (Camera, Photo library, Browse files). Each resolves the picked files, or
 * an empty list when the User cancels or denies permission.
 */
export interface PickedDriveUploadAsset {
  readonly uri: string;
  readonly name: string;
  readonly size?: number;
  readonly mimeType?: string | null;
}

export interface DriveUploadPickers {
  readonly captureCamera?: () => Promise<readonly PickedDriveUploadAsset[]>;
  readonly pickLibrary?: () => Promise<readonly PickedDriveUploadAsset[]>;
  readonly pickDocuments?: () => Promise<readonly PickedDriveUploadAsset[]>;
}

function assetNameFromUri(uri: string, fallback: string): string {
  const clean = uri.split('?')[0]?.split('#')[0] ?? '';
  const seg = clean.split('/').filter(Boolean).at(-1);
  return seg && seg.trim() ? decodeURIComponent(seg.trim()) : fallback;
}

export async function defaultCaptureCamera(): Promise<readonly PickedDriveUploadAsset[]> {
  const perm = await ImagePicker.requestCameraPermissionsAsync();
  if (!perm.granted) {
    return [];
  }
  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: ['images', 'videos'],
    quality: 1,
  });
  if (result.canceled || !result.assets?.length) {
    return [];
  }
  return result.assets.map((asset, index) => ({
    uri: asset.uri,
    name: asset.fileName?.trim() || assetNameFromUri(asset.uri, `Capture-${index + 1}.jpg`),
    ...(typeof asset.fileSize === 'number' && asset.fileSize > 0 ? { size: asset.fileSize } : {}),
    mimeType: asset.mimeType ?? null,
  }));
}

export async function defaultPickLibrary(): Promise<readonly PickedDriveUploadAsset[]> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images', 'videos'],
    allowsMultipleSelection: true,
    quality: 1,
  });
  if (result.canceled || !result.assets?.length) {
    return [];
  }
  return result.assets.map((asset, index) => ({
    uri: asset.uri,
    name: asset.fileName?.trim() || assetNameFromUri(asset.uri, `Photo-${index + 1}.jpg`),
    ...(typeof asset.fileSize === 'number' && asset.fileSize > 0 ? { size: asset.fileSize } : {}),
    mimeType: asset.mimeType ?? null,
  }));
}

export async function defaultPickDocuments(): Promise<readonly PickedDriveUploadAsset[]> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
  });
  if (result.canceled || !result.assets?.length) {
    return [];
  }
  return result.assets.map((asset, index) => ({
    uri: asset.uri,
    name: asset.name?.trim() || assetNameFromUri(asset.uri, `File-${index + 1}`),
    ...(typeof asset.size === 'number' && asset.size > 0 ? { size: asset.size } : {}),
    mimeType: asset.mimeType ?? null,
  }));
}
