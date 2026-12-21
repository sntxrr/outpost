/*
 * General and Sign-in & security settings as rows. On/off and pick-one
 * settings save as soon as they change; typed values open a small dialog.
 * Both pages read and write the same /admin/settings resource.
 */
import { Link } from '@tanstack/react-router';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { showToast } from '../components/ui/toast';
import { HTTPSProxyDiagnosticNotice } from './notices';
import { adminMobilePushKey } from './mobile-push-queries';
import { MobilePushSection } from './mobile-push-section';
import { EditButton, EditSettingDialog, SettingRow, SettingRows } from './setting-rows';

type Patch = components['schemas']['GeneralSettingsPatch'];
type Setting = components['schemas']['GeneralSetting'];

const endpoint = '/api/v1/admin/settings' as const;

/** The settings, a saver that asks for the admin's identity first, and row helpers. */
function useGeneralSettings(userID: string) {
  const queryKey = ['admin', 'general', userID];
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const { data } = useSuspenseQuery({
    queryKey, queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });
  const settings = new Map(data.settings?.map((setting) => [setting.key, setting]));
  const save = (patch: Patch) => stepUp(async () => {
    const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, updated);
    await queryClient.invalidateQueries({ queryKey: instanceQuery.queryKey });
    await queryClient.invalidateQueries({ queryKey: ['capabilities'] });
    await queryClient.invalidateQueries({ queryKey: ['shares'] });
    if (patch.disable_optional_external_calls !== undefined || patch.mobile_push_enabled !== undefined) {
      await queryClient.invalidateQueries({ queryKey: adminMobilePushKey(userID) });
    }
    if (patch.mail_remote_image_proxy !== undefined) {
      // Messages built under the old image setting are fetched again.
      await queryClient.invalidateQueries({ predicate: ({ queryKey: key }) => key[0] === 'mail' && key[2] === 'message-html' });
    }
  });
  return { settings, httpsProxyDiagnostic: data.https_proxy_diagnostic, save };
}

/** Whether the admin can change a setting here. */
const editable = (setting?: Setting) => Boolean(setting && !setting.locked && !setting.managed_by_config);
const badges = (setting?: Setting) => ({ managed: Boolean(setting?.managed_by_config), restart: Boolean(setting?.restart_required) });

const loginModes: Record<string, string> = {
  built_in: 'Password',
  hybrid: 'Password or single sign-on',
  oidc_only: 'Single sign-on only',
};

const optionalExternalCallLabels: readonly [string, string][] = [
  ['external_lookups.enabled', 'Optional external lookups'],
  ['mail.dkim_dns_verification', 'DKIM sender checks'],
  ['web_push.enabled', 'Web Push notifications'],
  ['mobile_push.enabled', 'Mobile push notifications'],
];

export function formatOptionalExternalCallsError(err: unknown): string {
  if (err instanceof APIError && err.status === 409 && err.code === 'managed_by_config') {
    const detail = `${err.problem?.detail ?? ''} ${err.message}`.trim();
    const matchedLabel = optionalExternalCallLabels.find(([key]) => detail.includes(key))?.[1];
    if (matchedLabel) {
      return `${matchedLabel} is locked on (managed by config). Update your server config file or environment variables to turn it off.`;
    }
    return 'One or more optional external call settings are locked on (managed by config). Update your server config file or environment variables to turn them off.';
  }
  return err instanceof Error ? err.message : 'Could not disable optional external calls.';
}

export function General({ userID }: { userID: string }) {
  const { settings, httpsProxyDiagnostic, save } = useGeneralSettings(userID);
  const [dialog, setDialog] = useState<'name' | 'lifetime'>();
  const name = settings.get('instance.name');
  const sharesEnabled = settings.get('shares.enabled');
  const shareLifetime = settings.get('shares.max_lifetime_hours');
  const imageProxy = settings.get('mail.remote_image_proxy');
  const dkimDNS = settings.get('mail.dkim_dns_verification');
  const webPush = settings.get('web_push.enabled');
  const mobilePush = settings.get('mobile_push.enabled');
  const externalLookups = settings.get('external_lookups.enabled');
  const publicURL = settings.get('server.public_url');
  const docs = settings.get('api.docs_enabled');
  const loginMode = settings.get('auth.login_mode');
  const anyOptionalExternalCallOn =
    Boolean(externalLookups?.value)
    || Boolean(dkimDNS?.value)
    || Boolean(webPush?.value)
    || Boolean(mobilePush?.value);
  const lockedOnOptionalCalls = optionalExternalCallLabels
    .filter(([key]) => {
      const s = settings.get(key);
      return Boolean(s?.value) && Boolean(s?.managed_by_config || s?.locked);
    })
    .map(([, label]) => label);

  return (
    <div className="admin-settings-page" data-testid="admin-general">
      <HTTPSProxyDiagnosticNotice diagnostic={httpsProxyDiagnostic} />
      <SettingRows title="Server" testID="admin-general-server">
        {name && <SettingRow label="Name" value={String(name.value)} {...badges(name)}
          hint="Shown in the browser tab, on sign-in and in emails."
          action={editable(name) && <EditButton label="Name" onClick={() => setDialog('name')} />} />}
        {publicURL && <SettingRow label="Address" testID="public-url-row" value={String(publicURL.value) || 'Not set'} managed={publicURL.managed_by_config} />}
        {loginMode && <SettingRow label="Sign-in method" value={loginModes[String(loginMode.value)] ?? String(loginMode.value)}
          managed={loginMode.managed_by_config}
          action={!loginMode.managed_by_config && <Link className="secondary-button" to="/admin/sign-in">Edit</Link>} />}
        {docs && <SettingRow label="API documentation" value={docs.value ? 'Published at /api/docs' : 'Off'} managed={docs.managed_by_config} />}
      </SettingRows>

      <SettingRows title="Sharing" testID="admin-general-sharing">
        {sharesEnabled && <SettingRow label="Share links" {...badges(sharesEnabled)}
          value={sharesEnabled.value ? 'On' : 'Paused. Existing links do not open.'}
          action={editable(sharesEnabled) && <SharesSwitch on={Boolean(sharesEnabled.value)} save={save} />} />}
        {shareLifetime && <SettingRow label="Share links expire after" testID="share-lifetime-row" {...badges(shareLifetime)}
          value={hoursText(Number(shareLifetime.value))}
          hint="The longest a new or edited link can stay open."
          action={editable(shareLifetime) && <EditButton label="Share link expiry" onClick={() => setDialog('lifetime')} />} />}
      </SettingRows>

      {(imageProxy || dkimDNS) && (
        <SettingRows title="Mail" testID="admin-general-mail">
          {imageProxy && (
            <SettingRow label="Pictures in messages" {...badges(imageProxy)}
              value={editable(imageProxy)
                ? <InstantSelect label="Pictures in messages" testID="mail_remote_image_proxy" value={imageProxy.value ? 'proxy' : 'direct'}
                    options={[['proxy', 'Load through Outpost'], ['direct', 'Load from the sender']]}
                    save={(next) => save({ mail_remote_image_proxy: next === 'proxy' })} saved="Picture loading updated" />
                : imageProxy.value ? 'Load through Outpost' : 'Load from the sender'}
              hint={imageProxy.value
                ? 'Senders never see the reader’s IP address or browser.'
                : 'Pictures come straight from the sender’s servers, which can see the reader’s IP address.'} />
          )}
          {dkimDNS && (
            <SettingRow label="DKIM sender checks" testID="mail-dkim-dns-row" {...badges(dkimDNS)}
              value={dkimDNS.value ? 'On' : 'Off. Only recognized provider headers and learned filters verify senders.'}
              hint="Checks DKIM keys via DNS when a provider does not write a recognized header."
              action={editable(dkimDNS) && <DKIMDNSSwitch on={Boolean(dkimDNS.value)} save={save} />} />
          )}
        </SettingRows>
      )}

      {webPush && (
        <SettingRows title="Notifications" testID="admin-general-notifications">
          <SettingRow label="Web Push notifications" testID="web-push-enabled-row" {...badges(webPush)}
            value={webPush.value ? 'On' : 'Off. Desktop notifications work only while an Outpost tab is open.'}
            hint="Sends wake-up pings through each browser’s push service so notifications arrive with no tab open. Message and event text stays on this server."
            action={editable(webPush) && <WebPushSwitch on={Boolean(webPush.value)} save={save} />} />
        </SettingRows>
      )}

      <MobilePushSection userID={userID} />

      {externalLookups && (
        <SettingRows title="Privacy" testID="admin-general-privacy">
          <SettingRow label="Optional external lookups" testID="external-lookups-enabled-row" {...badges(externalLookups)}
            value={externalLookups.value ? 'On' : 'Off. Clients cannot open optional external lookups such as Maps.'}
            hint="Allows Maps and other optional external handoffs across clients. Users can also opt out."
            action={editable(externalLookups) && <ExternalLookupsSwitch on={Boolean(externalLookups.value)} save={save} />} />
          <SettingRow label="Optional external calls" testID="disable-optional-external-calls-row"
            value={lockedOnOptionalCalls.length > 0
              ? `Locked on by server config: ${lockedOnOptionalCalls.join(', ')}.`
              : anyOptionalExternalCallOn
                ? 'Turns off optional external lookups, DKIM DNS checks, Web Push, and mobile push together.'
                : 'All optional external calls are off.'}
            hint={lockedOnOptionalCalls.length > 0
              ? 'Update your server config file or environment variables to disable locked settings, or toggle unlocked settings individually.'
              : 'Mail Accounts, Sync Connections, and the mail picture proxy keep working.'}
            action={
              <DisableOptionalExternalCallsButton
                disabled={!anyOptionalExternalCallOn || lockedOnOptionalCalls.length > 0}
                save={save}
              />
            } />
        </SettingRows>
      )}

      {dialog === 'name' && name && (
        <EditSettingDialog title="Server name" testID="instance-name-dialog" close={() => setDialog(undefined)}
          save={async (form) => {
            const next = String(form.get('instance_name') ?? '').trim();
            if (next === name.value) return;
            await save({ instance_name: next });
            showToast({ message: 'Name saved' });
          }}>
          <Field label="Name" name="instance_name" defaultValue={String(name.value)} maxLength={128} required autoFocus />
        </EditSettingDialog>
      )}
      {dialog === 'lifetime' && shareLifetime && (
        <LifetimeDialog hours={Number(shareLifetime.value)} close={() => setDialog(undefined)}
          save={async (hours) => {
            await save({ shares_max_lifetime_hours: hours });
            showToast({ message: 'Share link expiry saved' });
          }} />
      )}
    </div>
  );
}

/** Registration and sessions, shown above single sign-on. */
export function SignInSettings({ userID }: { userID: string }) {
  const { settings, save } = useGeneralSettings(userID);
  const [editing, setEditing] = useState(false);
  const registration = settings.get('auth.registration_mode');
  const keys = ['session_idle_days', 'session_max_days', 'refresh_idle_days', 'refresh_max_days'] as const;
  const lifetimes = keys.map((key) => settings.get('auth.' + key));
  const [sessionIdle, sessionMax] = lifetimes;
  const lifetimeEditable = lifetimes.some(editable);

  return (
    <>
      <SettingRows title="Accounts and sessions" testID="admin-sign-in-settings">
        {registration && <SettingRow label="Who can sign up" {...badges(registration)}
          value={editable(registration)
            ? <InstantSelect label="Who can sign up" testID="registration_mode" value={String(registration.value)}
                options={[['invite_only', 'Only people you invite'], ['open', 'Anyone with the address']]}
                save={(next) => save({ registration_mode: next as Patch['registration_mode'] })} saved="Sign-up setting updated" />
            : registration.value === 'open' ? 'Anyone with the address' : 'Only people you invite'} />}
        {sessionIdle && sessionMax && <SettingRow label="Browser sign-in" testID="session-lifetime-row"
          managed={lifetimes.every((setting) => setting?.managed_by_config)}
          restart={lifetimes.some((setting) => setting?.restart_required)}
          value={<>Sign out after {days(Number(sessionIdle.value))} idle<br />Always sign out after {days(Number(sessionMax.value))}</>}
          action={lifetimeEditable && <EditButton label="Sign-in lifetime" onClick={() => setEditing(true)} />} />}
      </SettingRows>
      {editing && (
        <EditSettingDialog title="How long people stay signed in" testID="session-lifetime-dialog" close={() => setEditing(false)}
          save={async (form) => {
            const patch: Patch = {};
            keys.forEach((key, index) => {
              const next = Number(form.get(key));
              if (form.has(key) && editable(lifetimes[index]) && next !== lifetimes[index]?.value) patch[key] = next;
            });
            if (!Object.keys(patch).length) return;
            await save(patch);
            showToast({ message: 'Sign-in lifetime saved' });
          }}>
          <DaysField label="Sign out after this many days idle" name="session_idle_days" setting={sessionIdle} />
          <DaysField label="Always sign out after this many days" name="session_max_days" setting={sessionMax} />
          <details className="admin-setting-details">
            <summary>Advanced: phone and desktop apps</summary>
            <p className="muted">Apps such as mail and calendar clients renew their sign-in in the background.</p>
            <DaysField label="Apps sign out after this many days idle" name="refresh_idle_days" setting={lifetimes[2]} />
            <DaysField label="Apps always sign out after this many days" name="refresh_max_days" setting={lifetimes[3]} />
          </details>
        </EditSettingDialog>
      )}
    </>
  );
}

function DaysField({ label, name, setting }: { label: string; name: string; setting?: Setting }) {
  if (!setting) return null;
  const locked = !editable(setting);
  return <Field label={label} name={name} type="number" min={1} step={1} required={!locked} disabled={locked}
    defaultValue={String(setting.value)} hint={setting.managed_by_config ? 'Managed by config' : undefined} />;
}

/** A pick-one setting that saves as soon as it changes. */
function InstantSelect({ label, testID, value, options, save, saved }: {
  label: string;
  testID: string;
  value: string;
  options: [string, string][];
  save: (next: string) => Promise<unknown>;
  saved: string;
}) {
  const action = useAction();
  const [shown, setShown] = useState(value);
  return (
    <span className="admin-instant">
      <select aria-label={label} data-testid={testID} value={action.pending ? shown : value} disabled={action.pending}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setShown(next);
          void action.run(async () => {
            await save(next);
            showToast({ message: saved });
          });
        }}>
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </select>
      <ActionError error={action.error} />
    </span>
  );
}

function SharesSwitch({ on, save }: { on: boolean; save: (patch: Patch) => Promise<unknown> }) {
  const action = useAction();
  const [confirming, setConfirming] = useState(false);
  const errorID = useId();
  const turnOn = () => void action.run(async () => {
    await save({ shares_enabled: true });
    showToast({ message: 'Share links are on' });
  });
  return (
    <>
      <label className="admin-switch">
        <input type="checkbox" role="switch" checked={on} disabled={action.pending} aria-describedby={errorID}
          onChange={(event) => (event.currentTarget.checked ? turnOn() : setConfirming(true))} />
        <span className="sr-only">Share links</span>
      </label>
      <span id={errorID}><ActionError error={action.error} /></span>
      {confirming && (
        <ConfirmDialog title="Pause all share links?" confirmLabel="Pause share links" destructive
          message={<p>Every existing share link stops opening, and nobody can make new ones. Links work again when you turn sharing back on.</p>}
          onConfirm={async () => {
            await save({ shares_enabled: false });
            showToast({ message: 'Share links paused', action: { label: 'Undo', run: turnOn } });
          }}
          close={() => setConfirming(false)} />
      )}
    </>
  );
}

function DKIMDNSSwitch({ on, save }: { on: boolean; save: (patch: Patch) => Promise<unknown> }) {
  const action = useAction();
  const errorID = useId();
  return (
    <>
      <label className="admin-switch">
        <input type="checkbox" role="switch" data-testid="mail-dkim-dns-switch" checked={on} disabled={action.pending} aria-describedby={errorID}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            void action.run(async () => {
              await save({ mail_dkim_dns_verification: next });
              showToast({ message: next ? 'DKIM sender checks are on' : 'DKIM sender checks are off' });
            });
          }} />
        <span className="sr-only">DKIM sender checks</span>
      </label>
      <span id={errorID}><ActionError error={action.error} /></span>
    </>
  );
}

function WebPushSwitch({ on, save }: { on: boolean; save: (patch: Patch) => Promise<unknown> }) {
  const action = useAction();
  const errorID = useId();
  return (
    <>
      <label className="admin-switch">
        <input type="checkbox" role="switch" data-testid="web-push-switch" checked={on} disabled={action.pending} aria-describedby={errorID}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            void action.run(async () => {
              await save({ web_push_enabled: next });
              showToast({ message: next ? 'Web Push notifications are on' : 'Web Push notifications are off' });
            });
          }} />
        <span className="sr-only">Web Push notifications</span>
      </label>
      <span id={errorID}><ActionError error={action.error} /></span>
    </>
  );
}

function ExternalLookupsSwitch({ on, save }: { on: boolean; save: (patch: Patch) => Promise<unknown> }) {
  const action = useAction();
  const errorID = useId();
  return (
    <>
      <label className="admin-switch">
        <input type="checkbox" role="switch" data-testid="external-lookups-switch" checked={on} disabled={action.pending} aria-describedby={errorID}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            void action.run(async () => {
              await save({ external_lookups_enabled: next });
              showToast({ message: next ? 'Optional external lookups are on' : 'Optional external lookups are off' });
            });
          }} />
        <span className="sr-only">Optional external lookups</span>
      </label>
      <span id={errorID}><ActionError error={action.error} /></span>
    </>
  );
}

function DisableOptionalExternalCallsButton({ disabled, save }: {
  disabled: boolean;
  save: (patch: Patch) => Promise<unknown>;
}) {
  const action = useAction();
  const errorID = useId();
  const errorMessage = action.error ? formatOptionalExternalCallsError(action.error) : null;
  return (
    <div className="admin-external-calls-action">
      <button
        type="button"
        className="secondary-button"
        data-testid="disable-optional-external-calls-button"
        disabled={disabled || action.pending}
        aria-describedby={errorMessage ? errorID : undefined}
        onClick={() => {
          void action.run(async () => {
            await save({ disable_optional_external_calls: true });
            showToast({ message: 'Optional external calls disabled' });
          });
        }}
      >
        {action.pending ? 'Disabling…' : 'Disable optional external calls'}
      </button>
      {errorMessage && (
        <p id={errorID} role="alert" className="inline-error admin-external-calls-error" data-testid="disable-optional-external-calls-error">
          {errorMessage}
        </p>
      )}
    </div>
  );
}

const presets = [[0, 'No limit'], [24, '1 day'], [168, '7 days'], [720, '30 days']] as const;

function LifetimeDialog({ hours, close, save }: { hours: number; close: () => void; save: (hours: number) => Promise<void> }) {
  const preset = presets.some(([value]) => value === hours);
  const [choice, setChoice] = useState(preset ? String(hours) : 'custom');
  const startDays = hours % 24 === 0;
  return (
    <EditSettingDialog title="Share links expire after" testID="share-lifetime-dialog" close={close}
      save={async (form) => {
        let next = Number(choice);
        if (choice === 'custom') {
          const amount = Number(form.get('amount'));
          next = Math.round(form.get('unit') === 'days' ? amount * 24 : amount);
        }
        if (next !== hours) await save(next);
      }}>
      <fieldset className="admin-choices">
        <legend className="sr-only">Share links expire after</legend>
        {[...presets.map(([value, text]) => [String(value), text] as const), ['custom', 'Custom'] as const].map(([value, text]) => (
          <label key={value} className="check-field">
            <input type="radio" name="choice" value={value} checked={choice === value} onChange={() => setChoice(value)} />
            <span>{text}</span>
          </label>
        ))}
      </fieldset>
      {choice === 'custom' && (
        <div className="admin-size-inputs">
          <label className="sr-only" htmlFor="share-lifetime-amount">Amount</label>
          <input id="share-lifetime-amount" name="amount" type="number" min={1} step={1} required autoFocus
            defaultValue={hours > 0 ? String(startDays ? hours / 24 : hours) : '14'} />
          <select name="unit" aria-label="Unit" defaultValue={hours > 0 && !startDays ? 'hours' : 'days'}>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </select>
        </div>
      )}
      <p className="muted">Links already made keep their expiry until someone edits them.</p>
    </EditSettingDialog>
  );
}

function days(count: number) {
  return count === 1 ? '1 day' : `${count} days`;
}

/** Hours in plain words: whole days when they divide evenly. */
export function hoursText(hours: number) {
  if (hours <= 0) return 'No limit';
  if (hours % 24 === 0) return days(hours / 24);
  return hours === 1 ? '1 hour' : `${hours} hours`;
}
