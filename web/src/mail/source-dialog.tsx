import { Check, Copy, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useMailMessageSource } from './api';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';

interface MailSourceDialogProps {
  userID: string;
  messageID: string | null;
  subject: string;
  open: boolean;
  onClose: () => void;
}

export function MailSourceDialog({ userID, messageID, subject, open, onClose }: MailSourceDialogProps) {
  const titleID = useId();
  const [tab, setTab] = useState<'headers' | 'raw'>('headers');
  const [copied, setCopied] = useState(false);

  const sourceQuery = useMailMessageSource(userID, messageID, open);

  const modal = usePhoneNativeDialog({
    open,
    dirty: false,
    desktopLightDismiss: true,
    onClose: () => {
      if (modal.dialogRef.current) {
        modal.dialogRef.current.returnValue = '';
      }
      onClose();
    },
  });

  useEffect(() => {
    const dialog = modal.dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [modal.dialogRef, open]);

  useEffect(() => {
    setCopied(false);
    setTab('headers');
  }, [messageID, open]);

  async function handleCopy() {
    const raw = sourceQuery.data?.raw;
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-source-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      data-testid="mail-source-dialog"
      aria-labelledby={titleID}
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-source-dialog-handle" />
      <div className="mail-source-dialog-frame">
        <header className="mail-source-dialog-header">
          <div className="mail-source-dialog-heading">
            <h1 id={titleID}>Original message</h1>
            {subject && <p className="mail-source-dialog-subject">{subject}</p>}
          </div>
          <div className="mail-source-dialog-actions">
            {sourceQuery.data?.raw && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => void handleCopy()}
              >
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                <span>{copied ? 'Copied' : 'Copy source'}</span>
              </button>
            )}
            <form method="dialog">
              <button
                type="submit"
                value="close"
                className="icon-button"
                aria-label="Close original message"
                autoFocus
              >
                <X size={16} aria-hidden="true" />
              </button>
            </form>
          </div>
        </header>

        <div className="mail-source-tabs" role="tablist" aria-label="Message source view">
          <button
            type="button"
            role="tab"
            className="mail-source-tab"
            aria-selected={tab === 'headers'}
            onClick={() => setTab('headers')}
          >
            Headers
          </button>
          <button
            type="button"
            role="tab"
            className="mail-source-tab"
            aria-selected={tab === 'raw'}
            onClick={() => setTab('raw')}
          >
            Original source
          </button>
        </div>

        <div className="mail-source-dialog-body">
          {sourceQuery.isPending && <p role="status" className="muted">Loading message source…</p>}
          {sourceQuery.isError && <p role="alert" className="inline-error">Could not load the original message source.</p>}
          {sourceQuery.isSuccess && tab === 'headers' && (
            <dl className="mail-headers-list" data-testid="mail-source-headers">
              {(sourceQuery.data.headers ?? []).map((hdr, index) => (
                <div key={`${hdr.name}-${index}`} className="mail-header-row">
                  <dt>{hdr.name}</dt>
                  <dd>{hdr.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {sourceQuery.isSuccess && tab === 'raw' && (
            <div className="mail-raw-source-wrap">
              {sourceQuery.data.truncated && (
                <p className="mail-source-truncated" role="note">
                  Showing the first portion of a large message ({Math.round(sourceQuery.data.size_bytes / 1024)} KB total).
                </p>
              )}
              <pre className="mail-raw-source" data-testid="mail-source-raw">
                <code>{sourceQuery.data.raw}</code>
              </pre>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
