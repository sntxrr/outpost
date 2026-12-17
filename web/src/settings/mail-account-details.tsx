import { RelativeTime } from '../components/ui/relative-time';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronLeft, Pencil } from 'lucide-react';
import { useId, useState } from 'react';
import { ActionError, Field, submit, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { showToast } from '../components/ui/toast';
import { MailAllInboxesSwitch } from './mail-all-inboxes';
import { MailFolderRoles } from './mail-folder-roles';
import { MailIdentities } from './mail-identities';
import { MailLocalCopy } from './mail-local-copy';
import { MailPlainTextDefault } from './mail-plain-text';
import { MailPOP3Retention } from './mail-pop3-retention';
import { MailReconnect } from './mail-reconnect';
import { MailRemoveAccount } from './mail-remove';
import { MailSearchAll } from './mail-search-all';
import { mailAccountsKey, useMailAccounts } from '../mail/accounts-query';
import {
  type MailAccount, type ProviderPreset, MailAccountStatus, accountColorPresets, defaultProviderPresets, formatFingerprint,
  providerLabel, securityLabel, swatchStyle, useMailProviders,
} from './mail';
import './settings.css';

/*
 * One Mail Account's settings, on its own page under Settings -> Mail. The
 * everyday choices come first; the server details sit behind "Server
 * settings".
 */
export function MailAccountDetails({ userID, accountID }: { userID: string; accountID: string }) {
  const accounts = useMailAccounts(userID);
  const presets = useMailProviders().data ?? defaultProviderPresets;
  const navigate = useNavigate();
  const account = accounts.data?.find(({ id }) => id === accountID);
  return (
    <div className="settings-subpage">
      <Link to="/settings/mail" className="settings-back" data-testid="mail-account-back">
        <ChevronLeft size={17} aria-hidden="true" />Mail
      </Link>
      {accounts.isPending && <p role="status">Loading mail account…</p>}
      {accounts.isError && <p role="alert" className="inline-error">Could not load this mail account.</p>}
      {accounts.isSuccess && !account && (
        <p role="alert" className="inline-error" data-testid="mail-account-missing">
          This mail account was removed. <Link to="/settings/mail">Back to Mail</Link>
        </p>
      )}
      {account && (
        <MailAccountPage userID={userID} account={account} presets={presets}
          onRemoved={(removed) => {
            showToast({ message: `Removed ${removed.name}`, detail: 'Your mailbox at the provider was not changed.' });
            void navigate({ to: '/settings/mail', replace: true });
          }} />
      )}
    </div>
  );
}

function MailAccountPage({ userID, account, presets, onRemoved }: {
  userID: string;
  account: MailAccount;
  presets: ProviderPreset[];
  onRemoved: (removed: MailAccount) => void;
}) {
  const [editing, setEditing] = useState(false);
  const pop3 = account.protocol === 'pop3';
  return (
    <article aria-label={account.name} className="mail-account-page" data-testid={`mail-account-${account.id}`}>
      <section className="settings-group mail-account-summary" aria-label="Account">
        {editing ? (
          <MailAccountEditForm userID={userID} account={account} onCancel={() => setEditing(false)}
            onSaved={(updated) => {
              setEditing(false);
              showToast({ message: `Saved changes to ${updated.name}` });
            }} />
        ) : (
          <div className="mail-account-heading">
            <span className="mail-account-swatch" style={swatchStyle(account.color)} aria-hidden="true" />
            <div className="mail-account-meta">
              <h2>{account.name}</h2>
              <span className="muted">{account.email}</span>
              <MailAccountStatus account={account} />
            </div>
            <button type="button" className="secondary-button" onClick={() => setEditing(true)}>
              <Pencil size={14} aria-hidden="true" />Rename &amp; color
            </button>
          </div>
        )}
        {!editing && <MailReconnect userID={userID} account={account} />}
      </section>

      <section className="settings-group" aria-label="Reading and writing">
        <MailAllInboxesSwitch userID={userID} account={account} />
        <MailPlainTextDefault userID={userID} account={account} />
      </section>

      <section className="settings-group mail-account-more" aria-label="More settings">
        <MailIdentities userID={userID} account={account} />
        {!pop3 && <MailFolderRoles userID={userID} account={account} />}
        {!pop3 && (
          <>
            <MailLocalCopy userID={userID} account={account} />
            <MailSearchAll userID={userID} account={account} />
          </>
        )}
        {pop3 && <MailPOP3Retention userID={userID} account={account} />}
        <details className="mail-advanced-disclosure mail-server-settings" data-testid="mail-server-settings">
          <summary>Server settings</summary>
          <div className="mail-advanced-body">
          <dl className="mail-account-details">
            <div>
              <dt>Provider</dt>
              <dd>
                {providerLabel(account.provider, presets)} ·{' '}
                {account.saves_sent_mail ? 'Provider saves sent mail' : 'Outpost saves to Sent'}
              </dd>
            </div>
            <div>
              <dt>Incoming ({account.protocol === 'pop3' ? 'POP3' : 'IMAP'})</dt>
              <dd>
                <code>{account.imap_host}:{account.imap_port}</code> · {securityLabel(account.imap_security)}
              </dd>
            </div>
            <div>
              <dt>Outgoing (SMTP)</dt>
              <dd>
                {account.has_smtp && account.smtp_host ? (
                  <>
                    <code>{account.smtp_host}:{account.smtp_port}</code> · {securityLabel(account.smtp_security ?? 'tls')}
                  </>
                ) : (
                  <span className="muted">Not configured (receive only)</span>
                )}
              </dd>
            </div>
            {account.has_pinned_cert && (
              <div>
                <dt>Pinned certificate</dt>
                <dd>
                  {account.tls_pinned_cert_subject && <span>{account.tls_pinned_cert_subject} · </span>}
                  {account.tls_pinned_cert_sha256 && (
                    <code className="mail-cert-fingerprint">SHA-256 {formatFingerprint(account.tls_pinned_cert_sha256)}</code>
                  )}
                  {account.tls_pinned_cert_not_after && (
                    <span className="muted">
                      {' '}
                      · Expires <RelativeTime value={account.tls_pinned_cert_not_after} midSentence />
                    </span>
                  )}
                </dd>
              </div>
            )}
            {account.auth_filter?.status === 'learned' && account.auth_filter.learned_hostname && (
              <MailAuthFilterRow userID={userID} account={account} hostname={account.auth_filter.learned_hostname} />
            )}
            <div>
              <dt>Last synced</dt>
              <dd>
                {account.last_synced_at ? (
                  <RelativeTime value={account.last_synced_at} />
                ) : (
                  <span className="muted">Not synced yet</span>
                )}
              </dd>
            </div>
          </dl>
          </div>
        </details>
      </section>

      <MailRemoveAccount userID={userID} account={account} onRemoved={onRemoved} />
    </article>
  );
}

export function MailAuthFilterRow({ userID, account, hostname }: {
  userID: string;
  account: MailAccount;
  hostname: string;
}) {
  const client = useQueryClient();
  const action = useAction();
  return (
    <div data-testid="mail-auth-filter-row">
      <dt>Sender checks</dt>
      <dd>
        <code>{hostname}</code> <span className="muted">(learned)</span>{' '}
        <button
          type="button"
          className="secondary-button"
          data-testid="mail-auth-filter-reset"
          disabled={action.pending}
          onClick={() => {
            void action.run(async () => {
              await requireData(
                await apiClient.POST('/api/v1/mail/accounts/{id}/auth-filter/reset', {
                  params: { path: { id: account.id } },
                }),
              );
              await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
              showToast({ message: 'Learned sender filter reset' });
            });
          }}
        >
          Reset
        </button>
        <ActionError error={action.error} />
      </dd>
    </div>
  );
}

function MailAccountEditForm({ userID, account, onCancel, onSaved }: {
  userID: string;
  account: MailAccount;
  onCancel: () => void;
  onSaved: (updated: MailAccount) => void;
}) {
  const client = useQueryClient();
  const action = useAction();
  const [draftName, setDraftName] = useState(account.name);
  const [draftColor, setDraftColor] = useState(account.color);
  const [draftSavesSentMail, setDraftSavesSentMail] = useState(account.saves_sent_mail);
  const [draftPinnedCertAction, setDraftPinnedCertAction] = useState<'keep' | 'replace' | 'clear'>('keep');
  const [draftPinnedCertPEM, setDraftPinnedCertPEM] = useState('');
  const formHeadingID = useId();
  const colorID = useId();
  const editCertID = useId();
  return (
    <form
      className="account-form mail-account-edit-form"
      aria-labelledby={formHeadingID}
      onSubmit={submit(() => {
        const trimmed = draftName.trim();
        if (!trimmed) return;
        void action.run(async () => {
          let updated: MailAccount;
          const patchBody: {
            name: string;
            color: string;
            saves_sent_mail: boolean;
            tls_pinned_cert_pem?: string;
          } = {
            name: trimmed,
            color: draftColor,
            saves_sent_mail: draftSavesSentMail,
          };
          if (draftPinnedCertAction === 'clear') {
            patchBody.tls_pinned_cert_pem = '';
          } else if (draftPinnedCertAction === 'replace') {
            const trimmedPEM = draftPinnedCertPEM.trim();
            if (!trimmedPEM) {
              throw new Error('Paste a PEM certificate before saving, or choose Keep current.');
            }
            patchBody.tls_pinned_cert_pem = trimmedPEM;
          }
          try {
            updated = requireData(
              await apiClient.PATCH('/api/v1/mail/accounts/{id}', {
                params: {
                  path: { id: account.id },
                  header: { 'If-Match': account.etag },
                },
                body: patchBody,
              }),
            );
          } catch (error) {
            if (error instanceof APIError && error.status === 412) {
              await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
            }
            throw error;
          }
          await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
          onSaved(updated);
        });
      })}
    >
      <h4 id={formHeadingID} className="sr-only">Edit {account.name}</h4>
      <fieldset className="account-form" disabled={action.pending}>
        <legend className="sr-only">Account display settings</legend>
        <Field
          label="Account name"
          name="name"
          required
          maxLength={128}
          value={draftName}
          onChange={(e) => setDraftName(e.currentTarget.value)}
        />
        <div className="account-field">
          <label htmlFor={colorID}>Account color</label>
          <div className="mail-color-controls">
            <input
              id={colorID}
              name="color"
              type="color"
              className="mail-color-input"
              value={draftColor}
              onChange={(e) => setDraftColor(e.currentTarget.value)}
            />
            <div className="mail-color-presets" role="group" aria-label="Preset colors">
              {accountColorPresets.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className="mail-color-preset"
                  style={swatchStyle(preset.value)}
                  aria-label={preset.label}
                  aria-pressed={draftColor.toLowerCase() === preset.value}
                  onClick={() => setDraftColor(preset.value)}
                />
              ))}
            </div>
          </div>
        </div>
        <label className="check-field">
          <input
            type="checkbox"
            name="saves_sent_mail"
            checked={draftSavesSentMail}
            onChange={(e) => setDraftSavesSentMail(e.currentTarget.checked)}
          />
          <span>Provider saves sent mail automatically</span>
        </label>
        {account.imap_security !== 'local_bridge' && (
          <details className="mail-advanced-disclosure">
            <summary>Advanced TLS certificate</summary>
            <div className="mail-advanced-body">
              <label className="check-field">
                <input
                  type="radio"
                  name={`cert_action_${account.id}`}
                  checked={draftPinnedCertAction === 'keep'}
                  onChange={() => setDraftPinnedCertAction('keep')}
                />
                <span>{account.has_pinned_cert ? 'Keep current pinned certificate' : 'Use standard verified TLS'}</span>
              </label>
              <label className="check-field">
                <input
                  type="radio"
                  name={`cert_action_${account.id}`}
                  checked={draftPinnedCertAction === 'replace'}
                  onChange={() => setDraftPinnedCertAction('replace')}
                />
                <span>{account.has_pinned_cert ? 'Replace pinned certificate' : 'Pin a custom certificate'}</span>
              </label>
              {account.has_pinned_cert && (
                <label className="check-field">
                  <input
                    type="radio"
                    name={`cert_action_${account.id}`}
                    checked={draftPinnedCertAction === 'clear'}
                    onChange={() => setDraftPinnedCertAction('clear')}
                  />
                  <span>Remove pinned certificate (return to standard verified TLS)</span>
                </label>
              )}
              {draftPinnedCertAction === 'replace' && (
                <div className="mail-cert-field">
                  <label htmlFor={editCertID}>Custom TLS certificate (PEM)</label>
                  <textarea
                    id={editCertID}
                    name="tls_pinned_cert_pem"
                    className="mail-cert-textarea"
                    rows={4}
                    maxLength={16384}
                    placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"
                    value={draftPinnedCertPEM}
                    onChange={(e) => setDraftPinnedCertPEM(e.currentTarget.value)}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                </div>
              )}
            </div>
          </details>
        )}
        <ActionError error={action.error} />
        <div className="account-actions">
          <button type="submit" className="primary-button" disabled={action.pending}>
            {action.pending ? 'Saving…' : 'Save changes'}
          </button>
          <button type="button" className="secondary-button" disabled={action.pending} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}
