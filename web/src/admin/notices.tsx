/*
 * Critical Admin notices:
 * - AdminNotices: a one-line reminder above every screen to back up the
 *   generated Master Key. Its details (where the file is, how to store it,
 *   download, confirm) open in a dialog. Hiding the reminder lasts until the
 *   next sign-in; confirming the backup ends it for good.
 * - InsecureHTTPNotice: a permanent, non-dismissible warning banner inside
 *   /admin/* whenever OUTPOST_PUBLIC_URL uses non-loopback plain HTTP
 *   (GET /api/v1/meta reports insecure_http_warning: true), paired with the
 *   non-dismissible Notification Bell alert.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, TriangleAlert, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import { ActionError, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { Dialog } from '../components/ui/dialog';
import { IconButton } from '../components/ui/icon-button';
import { hideNotice, useHiddenNotice } from './hidden-notices';
import './notices.css';

export function InsecureHTTPNotice() {
  const { data: instance } = useQuery(instanceQuery);
  if (!instance?.insecure_http_warning) return null;
  return (
    <aside className="shell-notice insecure-http-notice" aria-label="Insecure HTTP" data-testid="insecure-http-notice">
      <TriangleAlert size={18} aria-hidden="true" />
      <div>
        <strong>Insecure HTTP</strong>
        <p>
          Outpost is using unencrypted HTTP on a non-loopback address. Configure an HTTPS public URL to protect
          credentials and sessions in transit.
        </p>
      </div>
    </aside>
  );
}

export function AdminNotices({ userID }: { userID: string }) {
  const backup = useQuery({
    queryKey: ['admin', 'master-key-backup', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/master-key/backup-notice', { signal })),
  });
  const hiddenKey = 'master-key.' + userID;
  const hidden = useHiddenNotice(hiddenKey);

  if (!backup.data?.show_warning || hidden) return null;
  return (
    <MasterKeyNotice userID={userID} keyFilePath={backup.data.key_file_path}
      downloadAvailable={backup.data.download_available} hide={() => hideNotice(hiddenKey)} />
  );
}

function MasterKeyNotice({ userID, keyFilePath, downloadAvailable, hide }: {
  userID: string;
  keyFilePath?: string;
  downloadAvailable?: boolean;
  hide: () => void;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <aside className="shell-notice key-notice" aria-label="Master Key backup" data-testid="master-key-notice">
      <TriangleAlert size={17} aria-hidden="true" />
      <strong className="key-notice-text">Back up your Master Key</strong>
      <button ref={opener} type="button" className="secondary-button key-notice-open" onClick={() => setOpen(true)}>Show steps</button>
      <IconButton icon={X} size={16} label="Hide until next sign-in" className="key-notice-hide"
        onClick={() => {
          hide();
          document.getElementById('workspace-main')?.focus();
        }} />
      {open && <MasterKeyDialog userID={userID} keyFilePath={keyFilePath} downloadAvailable={downloadAvailable}
        opener={opener} close={() => setOpen(false)} />}
    </aside>
  );
}

function MasterKeyDialog({ userID, keyFilePath, downloadAvailable, opener, close }: {
  userID: string;
  keyFilePath?: string;
  downloadAvailable?: boolean;
  opener: React.RefObject<HTMLButtonElement | null>;
  close: () => void;
}) {
  const queryClient = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();
  const queryKey = ['admin', 'master-key-backup', userID];
  const canDownload = window.location.protocol === 'https:' && downloadAvailable;

  const download = () => void action.run(() => stepUp(async () => {
    const path = '/api/v1/admin/master-key/backup-notice/download';
    checkResponse(await apiClient.POST(path));
    const link = document.createElement('a');
    link.href = path;
    link.download = 'master.key';
    link.click();
  }, 'master-key-download'));

  const confirm = () => void action.run(() => stepUp(async () => {
    const notice = requireData(await apiClient.POST('/api/v1/admin/master-key/backup-notice/confirm'));
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, notice);
    close();
  }));

  return (
    <Dialog title="Back up your Master Key" variant="account" testID="master-key-dialog" close={close} finalFocus={opener}>
      <p>Outpost made this key when it was set up. It unlocks encrypted data, and you need it to restore a backup. Keep a copy somewhere safe that is not with your database backups, such as a password manager.</p>
      <ol className="key-notice-steps">
        <li>{canDownload ? 'Download the key' + (keyFilePath ? ', or copy the key file from the server:' : '.') : 'Copy the key file from the server:'}
          {keyFilePath && <KeyPath path={keyFilePath} />}
          {canDownload && <small>Your browser may save it to Downloads. Move it from there to safe storage.</small>}
        </li>
        <li>Store it apart from your database backups.</li>
        <li>Confirm here, and this reminder stops.</li>
      </ol>
      <ActionError error={action.error} />
      <div className="account-actions">
        {canDownload && <button type="button" className="secondary-button" disabled={action.pending} onClick={download}>Download Master Key</button>}
        <button type="button" className="primary-button" disabled={action.pending} onClick={confirm}>I backed up the key</button>
      </div>
    </Dialog>
  );
}

/** The key file's path on the server, with a Copy button. */
function KeyPath({ path }: { path: string }) {
  const [feedback, setFeedback] = useState('');
  const code = useRef<HTMLElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setFeedback('Copied.');
    } catch {
      const selection = window.getSelection();
      if (code.current && selection) selection.selectAllChildren(code.current);
      setFeedback('Selected. Use your device’s Copy command.');
    }
  };
  return (
    <span className="key-notice-path-row">
      <code ref={code} className="key-notice-path" data-testid="master-key-path">{path}</code>
      <button type="button" className="secondary-button key-notice-copy" aria-label="Copy key file path" onClick={() => void copy()}>
        <Copy size={15} aria-hidden="true" /> Copy
      </button>
      <span className="key-notice-copied" role="status">{feedback}</span>
    </span>
  );
}
