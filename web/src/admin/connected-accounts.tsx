/*
 * Connected accounts: the provider apps that let people sign in to
 * Google, Microsoft 365, Fastmail and other calendar servers from Outpost,
 * Google's instant updates, and how often Outpost checks for changes.
 *
 * Each provider is a card: an explanation and Set up when it is off, a status
 * card with Edit and Turn off when it is on. Other calendar servers can have
 * several apps, one per server.
 */
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { AtSign, CalendarSync, Mail, Plus, Server } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { ActionError, Field, SecretField, useAction } from '../account/controls';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog } from '../components/ui/dialog';
import { showToast } from '../components/ui/toast';
import { EditButton, EditSettingDialog, SettingRow, SettingRows } from './setting-rows';
import { StatusCard } from './status-card';
import './connected-accounts.css';

type App = components['schemas']['SyncOAuthApplication'];
type Provider = App['provider'];
type Settings = components['schemas']['SyncProviderSettingsOutputBody'];
type SettingsInput = components['schemas']['SyncProviderSettingsInput'];

const appsPath = '/api/v1/admin/sync/oauth-applications' as const;
const settingsPath = '/api/v1/admin/settings/sync' as const;
const callbackPath = '/api/v1/sync/oauth/callback';
const text = { autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'none', spellCheck: false } as const;

interface ProviderInfo {
  provider: Provider;
  title: string;
  icon: typeof Mail;
  about: string;
  register: ReactNode;
  /** Permissions to add at the provider, listed so they can be copied. */
  permissions?: string[];
  /** Filled in for a new app; Google and Microsoft publish fixed endpoints. */
  defaults: { name: string; authorization_url?: string; token_url?: string; scopes?: string };
}

const providers: ProviderInfo[] = [
  {
    provider: 'google', title: 'Google', icon: CalendarSync,
    about: 'Lets people connect Google Calendar, Google Contacts and Gmail. Google calendars can only connect this way.',
    register: <>In Google Cloud, turn on the Google Calendar API and the People API, then create an OAuth client of type
      Web application and add the address below as a redirect URI. For Gmail, also add the https://mail.google.com/
      scope to its consent screen.</>,
    defaults: {
      name: 'Google', authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth',
      token_url: 'https://oauth2.googleapis.com/token',
      scopes: 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts',
    },
  },
  {
    provider: 'microsoft365', title: 'Microsoft 365', icon: Mail,
    about: 'Lets people connect Microsoft 365 and Outlook.com mail. These accounts can only connect this way.',
    // Microsoft's "common" endpoints accept work, school and personal accounts.
    register: <>In Microsoft Entra, register an app for accounts in any organization and personal Microsoft accounts,
      add the address below as a Web redirect URI, and create a client secret. Under API permissions, add the
      permissions listed below.</>,
    permissions: ['IMAP.AccessAsUser.All', 'SMTP.Send', 'offline_access'],
    defaults: {
      name: 'Microsoft 365', authorization_url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      token_url: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access',
    },
  },
  {
    provider: 'fastmail', title: 'Fastmail', icon: AtSign,
    about: 'Lets people sign in to Fastmail instead of making an app password.',
    register: <>Register Outpost with Fastmail as an OAuth client and add the address below as its redirect URL.</>,
    defaults: { name: 'Fastmail' },
  },
  {
    provider: 'generic', title: 'Other calendar servers', icon: Server,
    about: 'Lets people sign in to another calendar server that supports OAuth, instead of making an app password.',
    register: <>Register Outpost with the server as an OAuth client and add the address below as its redirect URL.</>,
    defaults: { name: '' },
  },
];

export function ConnectedAccounts({ userID }: { userID: string }) {
  const appsKey = ['admin', 'sync-oauth', userID];
  const settingsKey = ['admin', 'sync', userID];
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const { data: apps } = useSuspenseQuery({
    queryKey: appsKey, queryFn: async ({ signal }) => requireData(await apiClient.GET(appsPath, { signal })).items ?? [],
  });
  const settings = useSuspenseQuery({
    queryKey: settingsKey, queryFn: async ({ signal }) => requireData(await apiClient.GET(settingsPath, { signal })),
  });
  const [editing, setEditing] = useState<{ info: ProviderInfo; app?: App }>();
  const [removing, setRemoving] = useState<App>();

  const appsChanged = async () => {
    await queryClient.invalidateQueries({ queryKey: appsKey });
    await queryClient.invalidateQueries({ queryKey: ['sync-oauth-choices'] });
    await queryClient.invalidateQueries({ queryKey: ['mail-oauth-apps'] });
  };

  // Every save sends the whole form the server expects, from the freshest copy.
  const saveSettings = (patch: Partial<SettingsInput>) => stepUp(async () => {
    const current = queryClient.getQueryData<Settings>(settingsKey) ?? settings.data;
    let updated: Settings;
    try {
      updated = requireData(await apiClient.PUT(settingsPath, {
        params: { header: { 'If-Match': current.etag } },
        body: {
          feed_poll_minutes: current.feed_poll_minutes,
          active_poll_minutes: current.active_poll_minutes,
          idle_poll_minutes: current.idle_poll_minutes,
          private_origins: current.private_origins ?? [],
          ...patch,
        },
      }));
    } catch (error) {
      if (error instanceof APIError && error.status === 412) await settings.refetch();
      throw error;
    }
    queryClient.setQueryData(settingsKey, updated);
  });

  return (
    <div className="admin-connected" data-testid="admin-connected-accounts">
      <section className="admin-setup" aria-labelledby="connected-title">
        <h2 id="connected-title">Sign in with a provider</h2>
        <p className="muted">Set up a provider once, and everyone on this Instance can connect their accounts there by
          signing in, instead of making an app password.</p>
        <div className="admin-connected-providers">
          {providers.map((info) => (
            <ProviderCard key={info.provider} info={info} apps={apps.filter((app) => app.provider === info.provider)}
              setUp={() => setEditing({ info })} edit={(app) => setEditing({ info, app })} remove={setRemoving}>
              {/* Instant updates only mean something once Google sign-in is on (or were left on). */}
              {info.provider === 'google' && (apps.some((app) => app.provider === 'google') || settings.data.google_webhooks)
                && <InstantUpdates settings={settings.data} save={saveSettings} />}
            </ProviderCard>
          ))}
        </div>
      </section>

      <Advanced settings={settings.data} save={saveSettings} />

      {editing && (
        <AppDialog info={editing.info} app={editing.app} redirect={apps[0]?.redirect_uri ?? window.location.origin + callbackPath}
          saved={appsChanged} close={() => setEditing(undefined)} />
      )}
      {removing && (
        <ConfirmDialog title={`Turn off ${removing.name} sign-in?`} confirmLabel="Turn off" destructive
          message={<p>People can no longer connect new accounts by signing in to {removing.name}. Accounts already connected
            this way stop syncing until it is set up again and they sign in again.</p>}
          onConfirm={async () => {
            await stepUp(async () => {
              checkResponse(await apiClient.DELETE('/api/v1/admin/sync/oauth-applications/{id}', { params: { path: { id: removing.id } } }));
            });
            await appsChanged();
            showToast({ message: `${removing.name} sign-in turned off` });
          }}
          close={() => setRemoving(undefined)} />
      )}
    </div>
  );
}

function ProviderCard({ info, apps, setUp, edit, remove, children }: {
  info: ProviderInfo;
  apps: App[];
  setUp: () => void;
  edit: (app: App) => void;
  remove: (app: App) => void;
  children?: ReactNode;
}) {
  const headingID = useId();
  const Icon = info.icon;
  const many = info.provider === 'generic';
  return (
    <article className="admin-connected-provider" aria-labelledby={headingID} data-testid={`provider-${info.provider}`}>
      <h3 id={headingID}>{info.title}</h3>
      {apps.length === 0 ? (
        <div className="admin-setup-intro">
          <Icon size={20} aria-hidden="true" />
          <div>
            <p>{info.about}</p>
            {many
              ? <button type="button" className="primary-button admin-connected-add" onClick={setUp}>
                <Plus size={15} aria-hidden="true" />Add a server
              </button>
              : <button type="button" className="primary-button" aria-label={`Set up ${info.title}`} onClick={setUp}>Set up</button>}
          </div>
        </div>
      ) : <>
        {apps.map((app) => (
          <StatusCard key={app.id} testID="provider-status" title={`Sign in with ${app.name} is on`}
            lines={[
              many && app.server_url ? app.server_url : `Client ID ${app.client_id}`,
              app.client_secret_set ? 'Client secret saved' : 'No client secret',
            ]}
            actions={<>
              <button type="button" className="secondary-button" aria-label={`Edit ${app.name}`} onClick={() => edit(app)}>Edit</button>
              <button type="button" className="text-button" aria-label={`Turn off ${app.name}`} onClick={() => remove(app)}>Turn off</button>
            </>} />
        ))}
        {many && (
          <button type="button" className="secondary-button admin-connected-add" onClick={setUp}>
            <Plus size={15} aria-hidden="true" />Add another server
          </button>
        )}
      </>}
      {children}
    </article>
  );
}

/** Google's instant updates: saves as soon as it is switched. */
function InstantUpdates({ settings, save }: { settings: Settings; save: (patch: Partial<SettingsInput>) => Promise<unknown> }) {
  const action = useAction();
  const hintID = useId();
  // Shows the new position while it saves; a failed save puts it back.
  const [wanted, setWanted] = useState<boolean>();
  // Turning them off stays possible after the public address changed.
  const locked = !settings.google_webhooks_available && !settings.google_webhooks;
  return (
    <div className="admin-connected-instant" data-testid="google-instant-updates">
      <div>
        <p className="admin-connected-instant-label">Instant updates from Google Calendar</p>
        <small id={hintID} className="muted">
          {settings.google_webhooks_available
            ? <>Google tells Outpost when a calendar changes, at {settings.google_webhook_url}. Outpost still checks on its regular schedule too.</>
            : <>Can&apos;t be turned on: {plainWebhookReason(settings.google_webhooks_unavailable_reason)} Google calendars are checked on the regular schedule.</>}
        </small>
        <ActionError error={action.error} />
      </div>
      <label className="admin-switch">
        <input type="checkbox" role="switch" checked={wanted ?? settings.google_webhooks} disabled={locked || action.pending}
          aria-describedby={hintID} onChange={(event) => {
            const on = event.currentTarget.checked;
            setWanted(on);
            void action.run(async () => {
              try {
                await save({ google_webhooks: on });
              } finally {
                setWanted(undefined);
              }
              showToast({ message: on ? 'Instant updates are on' : 'Instant updates are off' });
            });
          }} />
        <span className="sr-only">Instant updates from Google Calendar</span>
      </label>
    </div>
  );
}

/**
 * The server explains why Google can't reach it in terms of its config
 * variable; an admin here reads it as the server's public address.
 */
function plainWebhookReason(reason = '') {
  if (reason.includes('no public URL')) {
    return 'The server has no public address set. Whoever runs the server sets it to an HTTPS address Google can reach.';
  }
  return reason.replace(/^OUTPOST_PUBLIC_URL/u, 'The server’s public address').replaceAll('OUTPOST_PUBLIC_URL', 'the server’s public address');
}

/** Copies a value that is already shown on screen, saying when it is done. */
function CopyButton({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <span className="admin-connected-copy">
      <button type="button" className="secondary-button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setFeedback('Copied.');
        } catch {
          setFeedback('Couldn’t copy. Select the text and copy it instead.');
        }
      }}>{label}</button>
      <span role="status">{feedback}</span>
    </span>
  );
}

const steps = ['register', 'details'] as const;
type Step = typeof steps[number];

/** Set up or edit one provider app: the redirect address to register, then its details. */
function AppDialog({ info, app, redirect, saved, close }: {
  info: ProviderInfo;
  app?: App;
  redirect: string;
  saved: () => Promise<void>;
  close: () => void;
}) {
  const action = useAction();
  const stepUp = useStepUp();
  const [step, setStep] = useState<Step>(app ? 'details' : 'register');
  const [changeSecret, setChangeSecret] = useState(!app?.client_secret_set);
  const fixed = info.provider === 'google' || info.provider === 'microsoft365';
  const values = app ?? info.defaults;
  const index = steps.indexOf(step);
  const name = app?.name ?? (info.provider === 'generic' ? 'a calendar server' : info.title);

  const endpoints = <>
    <Field label="Authorization URL" name="authorization_url" type="url" required maxLength={2048}
      defaultValue={values.authorization_url} {...text} hint="From the provider's developer documentation. Must use HTTPS." />
    <Field label="Token URL" name="token_url" type="url" required maxLength={2048} defaultValue={values.token_url} {...text} />
    <Field label="Scopes" name="scopes" maxLength={1024} defaultValue={values.scopes} {...text}
      hint={info.provider === 'google' ? 'Separate scopes with spaces. Keep contacts to offer Google Contacts, or use ' +
        'contacts.readonly to keep them read-only. People who connected before choose Reauthorize to pick up a change.'
        : 'Separate scopes with spaces.'} />
  </>;

  return (
    <Dialog variant="account" title={app ? `Edit ${app.name}` : `Set up ${name}`} testID="provider-setup-dialog" close={close}>
      <form className="account-form admin-setting-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const field = (key: string) => String(form.get(key) ?? '').trim();
        void action.run(() => stepUp(async () => {
          const secret = changeSecret ? String(form.get('client_secret') ?? '') : undefined;
          const body = {
            provider: info.provider,
            name: field('name') || values.name || info.title,
            authorization_url: field('authorization_url'),
            token_url: field('token_url'),
            client_id: field('client_id'),
            scopes: field('scopes'),
            server_url: info.provider === 'generic' || info.provider === 'google' ? field('server_url') : undefined,
            // Left out keeps the saved secret; an empty one on a new app is a public client.
            client_secret: secret || undefined,
          };
          if (app) {
            requireData(await apiClient.PUT('/api/v1/admin/sync/oauth-applications/{id}', {
              params: { path: { id: app.id }, header: { 'If-Match': app.etag } }, body,
            }));
          } else {
            requireData(await apiClient.POST(appsPath, { body }));
          }
          await saved();
          showToast({ message: app ? `${body.name} saved` : `Sign in with ${body.name} is on`,
            detail: app ? undefined : 'People can now connect these accounts in their Settings.' });
          close();
        }));
      }}>
        <p className="admin-steps" aria-live="polite">
          Step {index + 1} of {steps.length}: {step === 'register' ? `Register Outpost with ${info.title}` : 'Details from ' + info.title}
        </p>
        {step === 'register' && (
          <div className="admin-step-body">
            <p>{info.register}</p>
            <div className="admin-copy-inline"><CopyValue label="Redirect URL" value={app?.redirect_uri ?? redirect} /></div>
            {info.permissions && (
              <div className="admin-connected-permissions">
                <ul aria-label="API permissions to add">
                  {info.permissions.map((permission) => <li key={permission}><code>{permission}</code></li>)}
                </ul>
                <CopyButton label="Copy permissions" value={info.permissions.join('\n')} />
              </div>
            )}
          </div>
        )}
        {/* Kept in the form on both steps so Back keeps what was typed. */}
        <div className="admin-step-body" hidden={step !== 'details'}>
          {!fixed && <Field label="Name people see" name="name" required maxLength={64} defaultValue={values.name}
            hint="On the button: “Sign in with …”." />}
          {info.provider === 'generic' && <Field label="Calendar server URL" name="server_url" type="url" required maxLength={2048}
            defaultValue={app?.server_url} {...text} />}
          <Field label="Client ID" name="client_id" required maxLength={512} defaultValue={app?.client_id} {...text} />
          {app?.client_secret_set && !changeSecret ? (
            <div className="admin-secret-row">
              <span><strong>Client secret</strong> · Saved</span>
              <button type="button" className="text-button" onClick={() => setChangeSecret(true)}>Change</button>
            </div>
          ) : (
            <SecretField label={app?.client_secret_set ? 'New client secret' : 'Client secret'} name="client_secret"
              reveal="client secret" maxLength={2048} autoComplete="off"
              hint={app?.client_secret_set ? 'Leave blank to keep the saved one.' : 'Leave blank if the provider gives none.'} />
          )}
          {fixed ? (
            <details className="admin-setting-details">
              <summary>More options</summary>
              <Field label="Name people see" name="name" required maxLength={64} defaultValue={values.name} />
              {endpoints}
              {info.provider === 'google' && <Field label="Calendar API address" name="server_url" type="url" maxLength={2048}
                defaultValue={app?.server_url} {...text} hint="Leave blank to use Google. Only change this to point Outpost at a test server." />}
            </details>
          ) : endpoints}
        </div>
        <ActionError error={action.error} />
        <div className="admin-setting-form-actions">
          {index > 0
            ? <button type="button" className="secondary-button" onClick={() => { action.clearError(); setStep(steps[index - 1]!); }}>Back</button>
            : <button type="button" className="secondary-button" onClick={close}>Cancel</button>}
          {step === 'register'
            ? <button type="button" className="primary-button" onClick={() => setStep('details')}>Next</button>
            : <button type="submit" className="primary-button" disabled={action.pending}>{app ? 'Save' : 'Save and turn on'}</button>}
        </div>
      </form>
    </Dialog>
  );
}

const intervals = [
  { key: 'feed_poll_minutes', label: 'Calendar subscriptions', min: 5, max: 1440,
    hint: 'Calendars people follow by link.' },
  { key: 'active_poll_minutes', label: 'Accounts, while in use', min: 1, max: 60,
    hint: 'Connected accounts of people who have Outpost open.' },
  { key: 'idle_poll_minutes', label: 'Accounts, while away', min: 5, max: 240,
    hint: 'Connected accounts of people who have Outpost closed.' },
] as const;
type Interval = typeof intervals[number];

function every(minutes: number) {
  return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`;
}

function Advanced({ settings, save }: { settings: Settings; save: (patch: Partial<SettingsInput>) => Promise<unknown> }) {
  const [editing, setEditing] = useState<Interval | 'origins'>();
  const origins = settings.private_origins ?? [];
  return (
    <details className="admin-connected-advanced" data-testid="connected-advanced">
      <summary>Advanced</summary>
      <SettingRows title="How often Outpost checks for changes" testID="connected-intervals">
        {intervals.map((interval) => (
          <SettingRow key={interval.key} label={interval.label} value={every(settings[interval.key])} hint={interval.hint}
            action={<EditButton label={interval.label} onClick={() => setEditing(interval)} />} />
        ))}
      </SettingRows>
      <SettingRows title="Servers on your own network" testID="connected-origins"
        description="Outpost won't connect to addresses on a private network, like a calendar server at home or a Docker service, unless they're listed here.">
        <SettingRow label="Allowed servers" value={origins.length ? origins.join(', ') : 'None'}
          action={<EditButton label="Allowed servers" onClick={() => setEditing('origins')} />} />
      </SettingRows>
      {editing && editing !== 'origins' && (
        <EditSettingDialog title={editing.label} testID="connected-interval-dialog" close={() => setEditing(undefined)}
          save={(form) => save({ [editing.key]: Number(form.get('minutes')) })}>
          <Field label="Check every (minutes)" name="minutes" type="number" min={editing.min} max={editing.max} required
            defaultValue={settings[editing.key]} hint={`Between ${editing.min} and ${editing.max}.`} />
        </EditSettingDialog>
      )}
      {editing === 'origins' && (
        <EditSettingDialog title="Servers on your own network" testID="connected-origins-dialog" close={() => setEditing(undefined)}
          save={(form) => save({
            private_origins: String(form.get('private_origins') ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
          })}>
          <label className="account-field">Allowed servers
            <small>One address per line, with its port if it needs one, like https://dav.home.example:5232 or a Docker service name like http://ollama:11434</small>
            <textarea name="private_origins" rows={4} defaultValue={origins.join('\n')} {...text} />
          </label>
        </EditSettingDialog>
      )}
    </details>
  );
}
