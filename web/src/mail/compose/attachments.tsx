import { File as FileIcon, FileImage, Paperclip, TriangleAlert, X } from 'lucide-react';
import { useCallback, useId, useRef, useState, type DragEvent, type RefObject } from 'react';
import { formatSize } from '../../drive/format-size';
import type { ComposeAttachment } from './drafts';
import './attachments.css';

// An upload on its way to the draft. It becomes a chip in the message once
// the server has stored it.
export interface PendingUpload {
  key: string;
  filename: string;
  sizeBytes: number;
  loaded: number;
  error?: string;
}

// encodedSize is what a file of `bytes` takes in a sent message: base64 turns
// every 57 bytes into a 76-character line plus a line break.
export function encodedSize(bytes: number) {
  return Math.ceil(bytes / 57) * 78;
}

// messageLimit is the largest message an account sends: its SMTP server's
// limit once known, until then a message holding one file as large as the
// upload limit plus room for the text, as the server reckons it.
export function messageLimit(smtpMaxBytes: number | undefined, maxFileBytes: number) {
  if (smtpMaxBytes) return smtpMaxBytes;
  return maxFileBytes > 0 ? encodedSize(maxFileBytes) + (1 << 20) : 0;
}

// The share of the limit at which the composer starts warning.
const nearLimitShare = 0.8;

function ChipIcon({ type }: { type: string }) {
  const props = { size: 16, 'aria-hidden': true } as const;
  return type.toLowerCase().startsWith('image/') ? <FileImage {...props} /> : <FileIcon {...props} />;
}

// The file name with its extension kept in view when it is cut short.
function ChipName({ name }: { name: string }) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return <span className="compose-attachment-name"><span>{name}</span></span>;
  return <span className="compose-attachment-name"><span>{name.slice(0, dot)}</span>{name.slice(dot)}</span>;
}

// The files on the message, each with its size and a remove button, and the
// uploads still on their way.
export function AttachmentChips({ attachments, uploads, onRemove, onDismissUpload }: {
  attachments: readonly ComposeAttachment[];
  uploads: readonly PendingUpload[];
  onRemove: (index: number) => void;
  onDismissUpload: (key: string) => void;
}) {
  if (attachments.length === 0 && uploads.length === 0) return null;
  return (
    <ul className="compose-attachments" aria-label="Attachments" data-testid="compose-attachments">
      {attachments.map((attachment, index) => (
        <li key={attachment.id || `part-${attachment.sourcePartID}`} className="compose-attachment"
          data-testid="compose-attachment">
          <ChipIcon type={attachment.contentType} />
          <ChipName name={attachment.filename || 'Untitled attachment'} />
          <span className="compose-attachment-size">{formatSize(attachment.sizeBytes)}</span>
          <button type="button" className="icon-button compose-attachment-remove"
            aria-label={`Remove ${attachment.filename || 'attachment'}`} title="Remove"
            onClick={() => onRemove(index)}>
            <X size={14} aria-hidden="true" />
          </button>
        </li>
      ))}
      {uploads.map((upload) => (
        <li key={upload.key} className="compose-attachment" data-pending="" data-error={upload.error ? '' : undefined}
          data-testid="compose-upload">
          <ChipIcon type="" />
          <ChipName name={upload.filename} />
          {upload.error ? (
            <span className="compose-attachment-error" role="alert">{upload.error}</span>
          ) : (
            <progress className="compose-attachment-progress" max={Math.max(upload.sizeBytes, 1)} value={upload.loaded}
              aria-label={`Uploading ${upload.filename}`} />
          )}
          <span className="compose-attachment-size">{formatSize(upload.sizeBytes)}</span>
          {upload.error && (
            <button type="button" className="icon-button compose-attachment-remove"
              aria-label={`Dismiss ${upload.filename}`} title="Dismiss" onClick={() => onDismissUpload(upload.key)}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

// The note under the chips once the message nears what the account's mail
// server accepts, and the reason Send fails once it is over.
export function SizeWarning({
  messageBytes,
  limitBytes,
  estimated = false,
  regularEncodedBytes = 0,
  inlineRawBytes = 0,
}: {
  messageBytes: number;
  limitBytes: number;
  estimated?: boolean;
  regularEncodedBytes?: number;
  inlineRawBytes?: number;
}) {
  if (limitBytes <= 0) return null;
  const rawInlineLimit = limitBytes * 2;
  const rawDraftBytes = regularEncodedBytes + inlineRawBytes;
  const overRawCap = inlineRawBytes > 0 && rawDraftBytes > rawInlineLimit;
  const over = messageBytes > limitBytes || overRawCap;
  if (!over && messageBytes < limitBytes * nearLimitShare) return null;
  const sizeLabel = estimated ? `about ${formatSize(messageBytes)}` : formatSize(messageBytes);
  return (
    <p className="compose-size-warning" data-over={over ? '' : undefined} role="status" data-testid="compose-size-warning">
      <TriangleAlert size={14} aria-hidden="true" />
      <span>
        {overRawCap && messageBytes <= limitBytes
          ? `This draft's files and full-size inline images total ${formatSize(rawDraftBytes)}, above the ${formatSize(rawInlineLimit)} draft cap for this account. Remove an image or attachment to send it.`
          : over
            ? `This message is ${sizeLabel}, more than the ${formatSize(limitBytes)} this account's mail server accepts. ${estimated ? 'Resize an inline image or remove an attachment to send it.' : 'Remove an attachment to send it.'}`
            : `This message is ${sizeLabel} of the ${formatSize(limitBytes)} this account's mail server accepts.`}
      </span>
    </p>
  );
}

// The paperclip button. It opens the computer's file picker; the files
// chosen go straight to the draft.
export function AttachButton({
  onFiles,
  disabled,
  inputRef,
}: {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const inputID = useId();
  const localInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? localInput;
  return (
    <>
      <input ref={input} id={inputID} type="file" multiple hidden data-testid="compose-attach-input"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length > 0) onFiles(files);
        }} />
      <button type="button" className="icon-button" aria-label="Attach files" title="Attach files" disabled={disabled}
        onClick={() => input.current?.click()}>
        <Paperclip size={15} aria-hidden="true" />
      </button>
    </>
  );
}

function hasFiles(event: DragEvent) {
  return Array.from(event.dataTransfer.types).includes('Files');
}

// useFileDrop lets files dragged anywhere onto the message attach to it. The
// body handles images dropped into the text itself, so they land inline.
export function useFileDrop(onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const onDragEnter = useCallback((event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth.current += 1;
    setOver(true);
  }, []);
  const onDragOver = useCallback((event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);
  const onDragLeave = useCallback((event: DragEvent) => {
    if (!hasFiles(event)) return;
    depth.current = Math.max(0, depth.current - 1);
    if (depth.current === 0) setOver(false);
  }, []);
  const onDrop = useCallback((event: DragEvent) => {
    depth.current = 0;
    setOver(false);
    if (event.defaultPrevented || !hasFiles(event)) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) onFiles(files);
  }, [onFiles]);
  return { over, handlers: { onDragEnter, onDragOver, onDragLeave, onDrop } };
}
