import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { AlertTriangle, ChevronRight, Inbox, KeyRound, Plus } from 'lucide-react';
import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { EmptyState } from '../components/ui/empty-state';
import { RelativeTime } from '../components/ui/relative-time';
import { SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { showToast } from '../components/ui/toast';
import { type MailAccount, useMailAccounts } from '../mail/accounts-query';
import { UndoSendSetting } from '../mail/outbox/undo-send-setting';
import { MailDensitySetting } from '../mail/reading-layout';
import { mailtoHandlerTemplate } from '../mail/mailto';
import { AddMailAccountDialog } from './mail-add-account';
import { MailOAuthReturn, oauthCompany } from './mail-oauth';
import { reconnectHash } from './mail-reconnect-hash';
import { MailRemoteImageSenders } from './mail-remote-images';
import { MailRules } from './mail-rules';
import { MailSignatures } from './mail-signatures';
import { MailUnsubscribedLists } from './mail-unsubscribed-lists';
import { MailViewsSettings } from './mail-views';
import { savePreferences } from './save-preferences';
import './settings.css';

export type { MailAccount };
export type ProviderPreset = components['schemas']['ProviderPreset'];
export type SecurityMode = MailAccount['imap_security'];
export type ProviderID = ProviderPreset['id'];

export const mailAccountsTestPath = '/api/v1/mail/accounts/test' as const;
const mailProvidersPath = '/api/v1/mail/providers' as const;

export const defaultProviderPresets: ProviderPreset[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'imap.gmail.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.gmail.com',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'oauth',
    app_password_required: true,
    auth_guidance:
      'Sign in with Google when your Admin has set it up. Otherwise turn on 2-Step Verification in your Google Account and create an App Password for Mail, using your full Gmail address as the username.',
    saves_sent_mail: true,
  },
  {
    id: 'microsoft365',
    name: 'Microsoft 365',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'outlook.office365.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.office365.com',
    smtp_port: 587,
    smtp_security: 'starttls',
    recommended_auth: 'oauth',
    app_password_required: false,
    auth_guidance:
      'Microsoft 365 and Outlook.com need Sign in with Microsoft for IMAP and SMTP, which your Admin sets up once for the Instance. Server settings are pre-filled below.',
    saves_sent_mail: true,
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'imap.fastmail.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.fastmail.com',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'app_password',
    app_password_required: true,
    auth_guidance:
      'Requires a Fastmail app password. In Fastmail, open Settings → Privacy & Security → Integrations → App passwords and create one with IMAP and SMTP access. Use your Fastmail email address as the username.',
    saves_sent_mail: true,
  },
  {
    id: 'icloud',
    name: 'iCloud',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'imap.mail.me.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.mail.me.com',
    smtp_port: 587,
    smtp_security: 'starttls',
    recommended_auth: 'app_password',
    app_password_required: true,
    auth_guidance:
      'Requires an Apple app-specific password. Sign in at account.apple.com, open Sign-In and Security → App-Specific Passwords, and generate a password for Outpost. Use your Apple Account email as the username.',
    saves_sent_mail: false,
  },
  {
    id: 'generic',
    name: 'Generic IMAP/SMTP',
    protocol: 'imap',
    enabled: true,
    incoming_host: '',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: '',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'password',
    app_password_required: false,
    auth_guidance:
      'Enter the IMAP and optional SMTP server settings from your mail provider. Use an app password if your provider has two-factor authentication enabled.',
    saves_sent_mail: false,
  },
  {
    id: 'pop3',
    name: 'POP3/SMTP',
    protocol: 'pop3',
    enabled: true,
    incoming_host: '',
    incoming_port: 995,
    incoming_security: 'tls',
    smtp_host: '',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'password',
    app_password_required: false,
    auth_guidance:
      'Enter the POP3 and optional SMTP server settings from your mail provider. Outpost downloads your mail into its own folders, and leaves it on the server unless you choose otherwise.',
    saves_sent_mail: false,
  },
];

export function providerSummary(preset: ProviderPreset): string {
  if (!preset.enabled) {
    return preset.disabled_reason ?? 'Coming soon';
  }
  switch (preset.recommended_auth) {
    case 'oauth':
      return `Sign in with ${oauthCompany(preset.id)}`;
    case 'app_password':
      return 'App password required';
    default:
      return 'Custom IMAP & SMTP servers';
  }
}

export function providerLabel(id: ProviderID, presets: ProviderPreset[]): string {
  return presets.find((p) => p.id === id)?.name ?? id;
}

export function formatFingerprint(sha256Hex: string): string {
  const clean = sha256Hex.trim().toUpperCase();
  if (clean.length <= 16) return clean;
  return clean.match(/.{1,2}/g)?.join(':') ?? clean;
}

export function useMailProviders() {
  return useQuery({
    queryKey: ['mail', 'providers'],
    queryFn: async ({ signal }) => {
      const res = requireData(await apiClient.GET(mailProvidersPath, { signal }));
      return res.items ?? [];
    },
    placeholderData: defaultProviderPresets,
    staleTime: 5 * 60 * 1000,
  });
}

export const accountColorPresets = [
  { label: 'Blue', value: '#3b82f6' },
  { label: 'Emerald', value: '#10b981' },
  { label: 'Amber', value: '#f59e0b' },
  { label: 'Rose', value: '#f43f5e' },
  { label: 'Violet', value: '#8b5cf6' },
  { label: 'Cyan', value: '#06b6d4' },
];

export function securityLabel(mode: SecurityMode) {
  switch (mode) {
    case 'tls':
      return 'TLS';
    case 'starttls':
      return 'STARTTLS';
    case 'local_bridge':
      return 'Local bridge (plain, loopback only)';
  }
}

export function defaultIMAPPort(mode: SecurityMode, protocol: ProviderPreset['protocol'] = 'imap') {
  const pop3 = protocol === 'pop3';
  switch (mode) {
    case 'tls':
      return pop3 ? '995' : '993';
    case 'starttls':
      return pop3 ? '110' : '143';
    case 'local_bridge':
      return pop3 ? '1110' : '1143';
  }
}

export function defaultSMTPPort(mode: SecurityMode) {
  switch (mode) {
    case 'tls':
      return '465';
    case 'starttls':
      return '587';
    case 'local_bridge':
      return '1025';
  }
}

export function swatchStyle(color: string): CSSProperties {
  return { '--mail-account-color': color } as CSSProperties;
}

export function plural(n: number, singular: string, many = singular + 's') {
  return `${n} ${n === 1 ? singular : many}`;
}

/** What a Mail Account is doing, in a few words, and the fix when it needs one. */
export function MailAccountStatus({ account }: { account: MailAccount }) {
  if (account.state === 'reauthorization_required') {
    return <span className="mail-account-status" data-tone="error"><KeyRound size={14} aria-hidden="true" />Sign-in failed. Sync is paused.</span>;
  }
  if (account.state === 'error' && account.last_error) {
    return <span className="mail-account-status" data-tone="error"><AlertTriangle size={14} aria-hidden="true" />Can&apos;t sync: {account.last_error}</span>;
  }
  if (!account.last_synced_at) return <span className="mail-account-status">Not synced yet</span>;
  return <span className="mail-account-status"><span>Synced · <RelativeTime value={account.last_synced_at} /></span></span>;
}

const MAILTO_HANDLER_STORAGE_KEY = 'outpost.protocolHandler.mailto';

type NavigatorWithUnregister = Navigator & {
  unregisterProtocolHandler?: (scheme: string, url: string) => void;
};

type MailtoHandlerState = 'idle' | 'remembered' | 'requested' | 'removed' | 'blocked' | 'unregister_failed';

function readMailtoHandlerStored(): boolean {
  try {
    return window.localStorage.getItem(MAILTO_HANDLER_STORAGE_KEY) === 'requested';
  } catch {
    return false;
  }
}

function writeMailtoHandlerStored(requested: boolean): void {
  try {
    if (requested) window.localStorage.setItem(MAILTO_HANDLER_STORAGE_KEY, 'requested');
    else window.localStorage.removeItem(MAILTO_HANDLER_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

function MailtoHandlerSetting() {
  const isSecure = typeof window !== 'undefined' && window.isSecureContext;
  const hasRegister = typeof navigator !== 'undefined' && typeof navigator.registerProtocolHandler === 'function';
  const supported = isSecure && hasRegister;
  const canUnregister = supported && typeof (navigator as NavigatorWithUnregister).unregisterProtocolHandler === 'function';

  const [state, setState] = useState<MailtoHandlerState>(() => (readMailtoHandlerStored() ? 'remembered' : 'idle'));

  function registerHandler() {
    if (!supported) return;
    try {
      navigator.registerProtocolHandler('mailto', mailtoHandlerTemplate(window.location.origin));
      writeMailtoHandlerStored(true);
      setState('requested');
    } catch {
      setState('blocked');
    }
  }

  function unregisterHandler() {
    const unregister = (navigator as NavigatorWithUnregister).unregisterProtocolHandler;
    if (!supported || typeof unregister !== 'function') return;
    try {
      unregister.call(navigator, 'mailto', mailtoHandlerTemplate(window.location.origin));
      writeMailtoHandlerStored(false);
      setState('removed');
    } catch {
      setState('unregister_failed');
    }
  }

  let statusText = '';
  let errorText = '';
  if (!supported) {
    statusText = !isSecure
      ? 'Registering an email link handler requires HTTPS. Open Outpost over HTTPS, or pick your default email app in your browser’s settings.'
      : 'This browser does not let websites register as email link handlers. Pick your default email app in your browser’s or system’s settings.';
  } else if (state === 'blocked') {
    errorText =
      'Your browser blocked registering Outpost for email links. Open Protocol handlers in your browser’s settings (chrome://settings/handlers in Chromium browsers) to allow it.';
  } else if (state === 'unregister_failed') {
    errorText =
      'Could not remove the handler from here. Open Protocol handlers in your browser’s settings (chrome://settings/handlers in Chromium browsers) and remove Outpost.';
  } else if (state === 'requested') {
    statusText =
      'Browser confirmation requested. Allow the prompt if it appeared — if nothing popped up, Outpost may already be set or blocked in your browser’s protocol handler settings.';
  } else if (state === 'remembered') {
    statusText =
      'You requested this in this browser. Browsers do not tell websites whether a handler is still active — check your browser’s protocol handler settings if email links do not open in Outpost.';
  } else if (state === 'removed') {
    statusText = 'Removed Outpost as this browser’s handler for email links.';
  } else {
    statusText =
      'Browsers do not tell websites whether Outpost is already your default email handler. Select the button above and allow the browser prompt.';
  }

  return (
    <section
      id="mailto-handler"
      className="settings-group"
      aria-labelledby="mail-handler-title"
      data-testid="mail-handler-setting"
    >
      <h2 id="mail-handler-title">Default email handler</h2>
      <p className="muted settings-help">
        Open <code>mailto:</code> links in this browser with Outpost Compose.
      </p>
      <div className="account-actions">
        <button
          type="button"
          className="secondary-button"
          data-testid="mail-handler-register"
          disabled={!supported}
          onClick={registerHandler}
        >
          Use Outpost for email links
        </button>
        {canUnregister && (state === 'requested' || state === 'remembered') && (
          <button
            type="button"
            className="secondary-button"
            data-testid="mail-handler-unregister"
            onClick={unregisterHandler}
          >
            Remove handler
          </button>
        )}
      </div>
      {errorText ? (
        <p role="alert" className="inline-error settings-help" data-testid="mail-handler-status">
          {errorText}
        </p>
      ) : (
        <p role="status" className="muted settings-help" data-testid="mail-handler-status">
          {statusText}
        </p>
      )}
      <p className="muted settings-help" data-testid="mail-handler-undo">
        To undo, open <code>chrome://settings/handlers</code> (or search for “Protocol handlers” in your browser’s
        settings) and remove Outpost.
      </p>
    </section>
  );
}

function startupAccountOptionLabel(account: MailAccount): string {
  const name = account.name.trim();
  if (!name || name === account.email) return account.email;
  return `${name} (${account.email})`;
}

/** Startup inbox selector for User Settings → Mail. Also sets the default From account for new messages. */
function StartupInboxSetting({
  userID,
  accounts,
  accountsPending,
}: {
  userID: string;
  accounts: readonly MailAccount[];
  accountsPending: boolean;
}) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs } = useQuery(options);
  const change = useMutation({
    mutationFn: async (accountID: string) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': current.etag } },
          body: { mail_startup_account_id: accountID },
        }),
        'Preferences changed in another session. Try again.',
      );
    },
  });

  const saved = prefs?.mail_startup_account_id ?? '';
  const validSaved = saved !== '' && accounts.some((account) => account.id === saved) ? saved : '';
  const current = (change.isPending ? change.variables : undefined) ?? validSaved;

  return (
    <>
      <label className="preference">
        <span>Startup inbox</span>
        <select
          value={current}
          data-testid="mail-startup-inbox-select"
          disabled={!prefs || accountsPending || change.isPending}
          onChange={(event) => change.mutate(event.currentTarget.value)}
        >
          <option value="">All Inboxes</option>
          {accounts.map((account) => (
            <option key={account.id} value={account.id}>
              {startupAccountOptionLabel(account)}
            </option>
          ))}
        </select>
      </label>
      {change.error && (
        <p role="alert" className="inline-error">
          {change.error.message}
        </p>
      )}
    </>
  );
}

type FilingMarkReadKey =
  | 'mail_mark_read_on_trash'
  | 'mail_mark_read_on_archive'
  | 'mail_mark_read_on_move';

const filingMarkReadOptions: readonly {
  key: FilingMarkReadKey;
  label: string;
  defaultValue: boolean;
}[] = [
  { key: 'mail_mark_read_on_trash', label: 'Trash', defaultValue: true },
  { key: 'mail_mark_read_on_archive', label: 'Archive', defaultValue: true },
  { key: 'mail_mark_read_on_move', label: 'Move to folder', defaultValue: false },
];

/** Filing mark-as-read checkboxes for User Settings → Mail → Reading & sending. */
function MarkReadOnFilingSetting({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs } = useQuery(options);
  const helpID = useId();
  const [draft, setDraft] = useState<Partial<Record<FilingMarkReadKey, boolean>> | null>(null);
  const change = useMutation({
    scope: { id: `settings:mail-filing:${userID}` },
    mutationFn: async (patch: Partial<Record<FilingMarkReadKey, boolean>>) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': current.etag } },
          body: patch,
        }),
        'Preferences changed in another session. Try again.',
      );
    },
  });

  const toggle = (key: FilingMarkReadKey, checked: boolean) => {
    const patch = { [key]: checked };
    setDraft(patch);
    change.mutate(patch, { onSettled: () => setDraft(null) });
  };

  return (
    <div className="border-t border-[var(--border-hairline)] py-3">
      <fieldset
        className="grid min-w-0 gap-1.5"
        disabled={!prefs || change.isPending}
        aria-describedby={helpID}
        data-testid="mail-mark-read-on-filing"
      >
        <legend className="text-sm font-medium text-[var(--text-primary)]">
          Mark as read when filing
        </legend>
        <p id={helpID} className="muted settings-help">
          Mark unread messages as read when you file them. Spam is always marked as read.
        </p>
        <div className="flex flex-wrap gap-x-6 gap-y-1 pt-0.5">
          {filingMarkReadOptions.map(({ key, label, defaultValue }) => {
            const checked = draft?.[key] ?? prefs?.[key] ?? defaultValue;
            return (
              <label
                key={key}
                className="check-field min-h-11 cursor-pointer items-center select-none"
              >
                <input
                  type="checkbox"
                  name={key}
                  className="mt-0 size-4 cursor-pointer"
                  checked={checked}
                  data-testid={`mail-filing-${key}`}
                  onChange={(event) => toggle(key, event.currentTarget.checked)}
                />
                <span>{label}</span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {change.error && (
        <p role="alert" className="inline-error mt-1">
          {change.error.message}
        </p>
      )}
    </div>
  );
}

/** Send checks toggle for User Settings → Mail → Reading & sending. */
function SendChecksSetting({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs } = useQuery(options);
  const marks = useSavedMarks();
  const [draft, setDraft] = useState<boolean | null>(null);
  const change = useMutation({
    scope: { id: `settings:mail-send-checks:${userID}` },
    mutationFn: async (enabled: boolean) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': current.etag } },
          body: { mail_send_checks_enabled: enabled },
        }),
        'Preferences changed in another session. Try again.',
      );
    },
    onSuccess: () => marks.saved('mail_send_checks_enabled'),
  });

  const checked = draft ?? prefs?.mail_send_checks_enabled ?? true;
  const toggle = (next: boolean) => {
    setDraft(next);
    change.mutate(next, { onSettled: () => setDraft(null) });
  };

  return (
    <div className="border-t border-[var(--border-hairline)] py-3" data-testid="mail-send-checks-setting">
      <SwitchRow
        label="Send checks"
        description="Warn before sending when a draft mentions an attachment, names a missing recipient, has no subject, or schedules relative dates for another day."
        checked={checked}
        disabled={!prefs}
        busy={change.isPending}
        saved={marks.count('mail_send_checks_enabled')}
        onChange={toggle}
      />
      {change.error && (
        <p role="alert" className="inline-error mt-1">
          {change.error.message}
        </p>
      )}
    </div>
  );
}

/** Suggest follow-up reminders toggle for User Settings → Mail → Reading & sending. */
function SuggestFollowUpSetting({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs } = useQuery(options);
  const marks = useSavedMarks();
  const [draft, setDraft] = useState<boolean | null>(null);
  const change = useMutation({
    scope: { id: `settings:mail-suggest-follow-up:${userID}` },
    mutationFn: async (enabled: boolean) => {
      const current = queryClient.getQueryData(options.queryKey) ?? prefs;
      if (!current) return;
      await savePreferences(
        queryClient,
        userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': current.etag } },
          body: { mail_suggest_follow_up: enabled },
        }),
        'Preferences changed in another session. Try again.',
      );
    },
    onSuccess: () => marks.saved('mail_suggest_follow_up'),
  });

  const checked = draft ?? prefs?.mail_suggest_follow_up ?? true;
  const toggle = (next: boolean) => {
    setDraft(next);
    change.mutate(next, { onSettled: () => setDraft(null) });
  };

  return (
    <div className="border-t border-[var(--border-hairline)] py-3" data-testid="mail-suggest-follow-up-setting">
      <SwitchRow
        label="Suggest follow-up reminders"
        description="Suggest a follow-up reminder in Compose when your message includes a concrete deadline or explicit reply ask. Runs locally in your browser."
        checked={checked}
        disabled={!prefs}
        busy={change.isPending}
        saved={marks.count('mail_suggest_follow_up')}
        onChange={toggle}
      />
      {change.error && (
        <p role="alert" className="inline-error mt-1">
          {change.error.message}
        </p>
      )}
    </div>
  );
}

export function MailSettings({ userID }: { userID: string }) {
  const accountsQuery = useMailAccounts(userID);
  const providersQuery = useMailProviders();
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState('');
  const addButton = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });

  // Mail's Reconnect links used to point here; send them to the account.
  useEffect(() => {
    const accountId = hash.match(/^reconnect-(.+)$/)?.[1];
    if (accountId) void navigate({ to: '/settings/mail/$accountId', params: { accountId }, hash, replace: true });
  }, [hash, navigate]);

  const accounts = accountsQuery.data ?? [];
  const presets = providersQuery.data ?? defaultProviderPresets;

  return (
    <>
      <section className="settings-group mail-settings-section" aria-labelledby="mail-accounts-title" data-testid="mail-settings">
        <div className="settings-group-header">
          <h2 id="mail-accounts-title">Accounts</h2>
          {accounts.length > 0 && (
            <button ref={addButton} id="add-mail-account" type="button" className="secondary-button" onClick={() => setAdding(true)}>
              <Plus size={15} aria-hidden="true" />Add account
            </button>
          )}
        </div>

        <p role="status" className="mail-settings-status">{notice}</p>
        <MailOAuthReturn
          userID={userID}
          onNotice={setNotice}
          onCreated={(created) => setNotice(`Added ${created.name} (${created.email}).`)}
        />

        {accountsQuery.isPending && <p role="status">Loading mail accounts…</p>}
        {accountsQuery.isError && <p role="alert" className="inline-error">Could not load mail accounts.</p>}
        {accountsQuery.isSuccess && accounts.length === 0 && (
          <EmptyState icon={Inbox} message="No mail accounts yet" testID="mail-accounts-empty"
            detail="Add Gmail, iCloud, Fastmail or any other mail account to read and send mail in Outpost."
            action={<button ref={addButton} id="add-mail-account" type="button" className="primary-button" onClick={() => setAdding(true)}>
              <Plus size={15} aria-hidden="true" />Add account
            </button>} />
        )}
        {accounts.length > 0 && (
          <ul className="mail-account-cards" aria-label="Mail accounts">
            {accounts.map((account) => (
              <li key={account.id} className="mail-account-card" data-testid={`mail-account-card-${account.id}`}>
                <Link to="/settings/mail/$accountId" params={{ accountId: account.id }} className="mail-account-card-link"
                  aria-label={`${account.name}, ${account.email}`}>
                  <span className="mail-account-swatch" style={swatchStyle(account.color)} aria-hidden="true" />
                  <span className="mail-account-card-text">
                    <strong>{account.name}</strong>
                    <span className="muted">{account.email}</span>
                    <MailAccountStatus account={account} />
                  </span>
                  <ChevronRight size={16} aria-hidden="true" className="mail-account-card-chevron" />
                </Link>
                {(account.state === 'reauthorization_required' || account.state === 'error') && (
                  <Link to="/settings/mail/$accountId" params={{ accountId: account.id }} className="secondary-button mail-account-fix"
                    hash={account.state === 'reauthorization_required' ? reconnectHash(account.id) : undefined}
                    aria-label={`Fix ${account.name}`}>
                    {account.state === 'reauthorization_required' ? 'Sign in again' : 'Fix'}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-group" aria-labelledby="mail-reading-title" data-testid="mail-reading-sending">
        <h2 id="mail-reading-title">Reading &amp; sending</h2>
        <div id="startup-inbox">
          <StartupInboxSetting userID={userID} accounts={accounts} accountsPending={accountsQuery.isPending} />
        </div>
        <div id="row-density"><MailDensitySetting userID={userID} /></div>
        <div id="undo-send"><UndoSendSetting userID={userID} /></div>
        <div id="mail-send-checks"><SendChecksSetting userID={userID} /></div>
        <div id="mail-suggest-follow-up"><SuggestFollowUpSetting userID={userID} /></div>
        <div id="mark-read-on-filing"><MarkReadOnFilingSetting userID={userID} /></div>
      </section>

      <MailViewsSettings userID={userID} />

      <MailSignatures userID={userID} />

      <MailRules userID={userID} />

      <section
        id="senders-and-lists"
        className="settings-group"
        aria-labelledby="mail-senders-lists-title"
        data-testid="mail-senders-lists"
      >
        <h2 id="mail-senders-lists-title">Senders &amp; lists</h2>
        <div className="mail-settings-disclosures">
          <MailRemoteImageSenders userID={userID} />
          <MailUnsubscribedLists userID={userID} />
        </div>
      </section>

      <MailtoHandlerSetting />

      {adding && (
        <AddMailAccountDialog userID={userID} presets={presets} finalFocus={addButton}
          close={() => setAdding(false)}
          onCreated={(created) => {
            setAdding(false);
            showToast({ message: `Added ${created.name}` });
            void navigate({ to: '/settings/mail/$accountId', params: { accountId: created.id } });
          }} />
      )}
    </>
  );
}
