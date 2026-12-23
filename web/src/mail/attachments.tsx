import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  Download, Eye, File, FileArchive, FileImage, FileMusic, FileSpreadsheet, FileText, FileType, FileVideoCamera, FolderInput, X,
} from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import { useDriveDownload } from '../drive/download';
import type { PreviewItem, PreviewSource } from '../preview/file-previewer';
import { formatSize } from '../drive/format-size';
import './attachments.css';

const LazyDriveFolderDialog = lazyComponent(() =>
  import('../drive/folder-picker').then((m) => ({ default: m.DriveFolderDialog })),
);
const LazyFilePreviewer = lazyComponent(() =>
  import('../preview/file-previewer').then((m) => ({ default: m.FilePreviewer })),
);

export type MailAttachment = components['schemas']['MailAttachmentMeta'];

export function mailPartURL(messageID: string, partID: string) {
  return '/api/v1/mail/messages/' + encodeURIComponent(messageID) + '/parts/' + encodeURIComponent(partID);
}

export function mailAttachmentsZipURL(messageID: string) {
  return '/api/v1/mail/messages/' + encodeURIComponent(messageID) + '/attachments.zip';
}

// Previews read the part through the Drive preview pipeline: the server
// inspects the bytes and serves only the safe inline types it names.
function mailPreviewSource(userID: string, messageID: string): PreviewSource {
  const contentURL = (item: PreviewItem) => mailPartURL(messageID, item.id) + '?disposition=inline';
  return {
    queryKey: (kind) => ['mail', userID, 'attachment-' + kind, messageID],
    metadata: async (item, signal) => requireData(await apiClient.GET('/api/v1/mail/messages/{id}/parts/{part_id}/metadata', {
      signal,
      params: { path: { id: messageID, part_id: item.id } },
    })),
    contentURL,
    // A part's bytes never change, so the plain URL is already pinned.
    mediaURL: (item) => contentURL(item),
    downloadURL: (item) => mailPartURL(messageID, item.id),
  };
}

// Senders often label files application/octet-stream, so the name counts too.
const previewExtensions = new Set([
  'csv', 'tsv', 'txt', 'md', 'log', 'json', 'xml', 'yaml', 'yml', 'ics', 'vcf', 'pdf',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'heic', 'heif', 'tif', 'tiff', 'svg',
  'mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac',
  'mp4', 'm4v', 'mov', 'webm', 'ogv',
]);

function extension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** Whether the declared type or name suggests a viewer can show the part. The server decides from the bytes. */
export function canPreviewAttachment(att: MailAttachment) {
  const type = att.content_type.toLowerCase();
  return type.startsWith('image/') || type.startsWith('text/') || type.startsWith('audio/') ||
    type.startsWith('video/') || type === 'application/pdf' || previewExtensions.has(extension(att.filename));
}

/** What a Save to Drive dialog is saving: one attachment or all of them. */
type SaveTarget = { kind: 'one'; partID: string; name: string } | { kind: 'all' };

type SavedNotice = { text: string; folder?: string; partID?: string };

async function saveToDrive(messageID: string, target: SaveTarget, folder: string | undefined, key: string): Promise<SavedNotice> {
  const options = { body: folder ? { folder_id: folder } : {}, params: { header: { 'Idempotency-Key': key } } };
  const { items } = target.kind === 'one'
    ? requireData(await apiClient.POST('/api/v1/mail/messages/{id}/parts/{part_id}/save-to-drive', {
      ...options, params: { ...options.params, path: { id: messageID, part_id: target.partID } },
    }))
    : requireData(await apiClient.POST('/api/v1/mail/messages/{id}/attachments/save-to-drive', {
      ...options, params: { ...options.params, path: { id: messageID } },
    }));
  const text = items.length === 1 ? `Saved ${items[0]?.name ?? 'the attachment'} to Drive.` : `Saved ${items.length} attachments to Drive.`;
  return { text, folder, partID: target.kind === 'one' ? target.partID : undefined };
}

function AttachmentIcon({ att }: { att: MailAttachment }) {
  const type = att.content_type.toLowerCase();
  const ext = extension(att.filename);
  const props = { size: 18, 'aria-hidden': true } as const;
  if (type.startsWith('image/')) return <FileImage {...props} />;
  if (type.startsWith('audio/')) return <FileMusic {...props} />;
  if (type.startsWith('video/')) return <FileVideoCamera {...props} />;
  if (type === 'application/pdf' || ext === 'pdf') return <FileType {...props} />;
  if (type === 'text/csv' || ext === 'csv' || ext === 'tsv' || type.includes('spreadsheet') || type.includes('excel')) {
    return <FileSpreadsheet {...props} />;
  }
  if (type.includes('zip') || type.includes('compressed') || ['zip', 'gz', 'tgz', '7z', 'rar'].includes(ext)) {
    return <FileArchive {...props} />;
  }
  if (type.startsWith('text/')) return <FileText {...props} />;
  return <File {...props} />;
}

function attachmentName(att: MailAttachment) {
  return att.filename || 'Untitled attachment';
}

/**
 * The attachments of one message: each with its type, size, Preview,
 * Download and Save to Drive, plus Download all as a .zip and Save all to
 * Drive. The reader mounts it once per message.
 */
export function MailAttachments({ userID, messageID, attachments }: {
  userID: string;
  messageID: string;
  attachments: MailAttachment[] | null | undefined;
}) {
  const listID = useId();
  const [notice, setNotice] = useState('');
  const [previewPartID, setPreviewPartID] = useState<string>();
  const [saveTarget, setSaveTarget] = useState<SaveTarget>();
  const [saved, setSaved] = useState<SavedNotice>();
  // One retry key per destination while a dialog is open, so trying again
  // after an error never saves a second copy.
  const saveKeys = useRef(new Map<string, string>());
  const queryClient = useQueryClient();
  const { start, checking } = useDriveDownload(setNotice);
  const items = attachments ?? [];
  const source = useMemo(() => mailPreviewSource(userID, messageID), [userID, messageID]);
  const previewable = useMemo<PreviewItem[]>(() => items.filter(canPreviewAttachment).map((att) => ({
    id: att.part_id,
    name: attachmentName(att),
    size_bytes: att.size_bytes,
  })), [items]);
  const active = previewable.find((item) => item.id === previewPartID);

  if (items.length === 0) return null;

  function openSave(target: SaveTarget) {
    saveKeys.current.clear();
    setSaved(undefined);
    setSaveTarget(target);
  }

  async function submitSave(folder?: string) {
    if (!saveTarget) return;
    const slot = folder ?? '';
    let key = saveKeys.current.get(slot);
    if (!key) {
      key = crypto.randomUUID();
      saveKeys.current.set(slot, key);
    }
    setSaved(await saveToDrive(messageID, saveTarget, folder, key));
    await queryClient.invalidateQueries({ queryKey: ['drive', userID] });
  }

  return (
    <section className="mail-attachments" aria-labelledby={listID} data-testid="mail-attachments">
      <header className="mail-attachments-header">
        <h3 id={listID}>
          {items.length === 1 ? '1 attachment' : `${items.length} attachments`}
        </h3>
        {items.length > 1 && (
          <span className="mail-attachments-bulk">
            <button type="button" className="secondary-button" aria-disabled={checking}
              onClick={() => void start(mailAttachmentsZipURL(messageID))}>
              <Download size={15} aria-hidden="true" />Download all
            </button>
            <button type="button" className="secondary-button" onClick={() => openSave({ kind: 'all' })}>
              <FolderInput size={15} aria-hidden="true" />Save all to Drive
            </button>
          </span>
        )}
      </header>
      {notice && <p className="inline-error" role="alert">{notice}</p>}
      <p role="status" className="mail-attachments-saved" data-testid="mail-attachments-saved">
        {saved && <>{saved.text} <Link to="/drive" search={{ folder: saved.folder }}>Open in Drive</Link></>}
      </p>
      <ul className="mail-attachment-list">
        {items.map((att) => {
          const name = attachmentName(att);
          return (
            <li key={att.id} className="mail-attachment-row">
              <span className="mail-attachment-icon"><AttachmentIcon att={att} /></span>
              <span className="mail-attachment-name"><bdi>{name}</bdi></span>
              <span className="mail-attachment-size">{formatSize(att.size_bytes)}</span>
              <span className="mail-attachment-actions">
                {canPreviewAttachment(att) && (
                  <button type="button" className="icon-button" aria-label={`Preview ${name}`} title="Preview"
                    onClick={() => setPreviewPartID(att.part_id)}>
                    <Eye size={16} aria-hidden="true" />
                  </button>
                )}
                <button type="button" className="icon-button" aria-label={`Download ${name}`} title="Download"
                  aria-disabled={checking} onClick={() => void start(mailPartURL(messageID, att.part_id))}>
                  <Download size={16} aria-hidden="true" />
                </button>
                <button type="button" className="icon-button" aria-label={`Save ${name} to Drive`} title="Save to Drive"
                  onClick={() => openSave({ kind: 'one', partID: att.part_id, name })}>
                  <FolderInput size={16} aria-hidden="true" />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      {active && (
        <LazyBoundary label="Attachment preview" resetKey={active.id} onError={() => setPreviewPartID(undefined)}>
          <LazyFilePreviewer
            items={previewable}
            active={active}
            source={source}
            onSelect={setPreviewPartID}
            close={() => setPreviewPartID(undefined)}
            renderHeaderActions={({ item }) => (
              <button
                type="button"
                className="secondary-button"
                onClick={() => openSave({ kind: 'one', partID: item.id, name: item.name })}
              >
                <FolderInput size={15} aria-hidden="true" />
                Save to Drive
              </button>
            )}
            renderNoticeBanner={({ item }) => saved && (!saved.partID || saved.partID === item.id) ? (
              <div className="drive-lightbox-task-notice" role="status" data-testid="mail-preview-saved-notice">
                <div className="drive-lightbox-task-notice-text">
                  <strong>{saved.text}</strong>
                </div>
                <div className="drive-lightbox-task-notice-actions">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Dismiss notice"
                    onClick={() => setSaved(undefined)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : null}
          />
        </LazyBoundary>
      )}
      {saveTarget && (
        <LazyBoundary label="Drive folder picker" resetKey={saveTarget} onError={() => setSaveTarget(undefined)}>
          <LazyDriveFolderDialog userID={userID} testID="mail-save-to-drive" rememberAs="mail-save-to-drive"
            title={saveTarget.kind === 'all' ? 'Save all attachments to Drive' : `Save ${saveTarget.name} to Drive`}
            confirmLabel="Save here" close={() => setSaveTarget(undefined)} submit={submitSave} />
        </LazyBoundary>
      )}
    </section>
  );
}
