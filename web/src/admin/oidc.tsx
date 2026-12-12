/*
 * Single sign-on: an explanation and Set up when it is off, a setup dialog in
 * steps (callback URL → provider details → test sign-in → how people sign
 * in), and a status card when it is on.
 *
 * Saving the provider shows nobody anything. The admin's test sign-in links
 * their own provider account and, when it passes, the server puts the
 * "Sign in with …" button on the sign-in page. Changing the issuer, client ID
 * or secret hides the button again until the next passing test (unless
 * passwords are off, where hiding it would lock everyone out). "Single sign-on
 * only" is offered only after a passing test; the server refuses it otherwise.
 */
import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { AlertTriangle, KeyRound } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SecretField, useAction } from '../account/controls';
import { CopyValue } from '../account/secret';
import { followProvider, useStepUp } from '../account/step-up';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog } from '../components/ui/dialog';
import { showToast } from '../components/ui/toast';
import { StatusCard } from './status-card';

type Settings = components['schemas']['OIDCSettingsView'];
type Patch = components['schemas']['OIDCSettingsPatch'];
type Mode = NonNullable<Patch['login_mode']>;

const endpoint = '/api/v1/admin/settings/oidc' as const;
const lockText = 'Managed by config';
const text = { autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'none', spellCheck: false } as const;
/** The address a test sign-in returns to, and what it means. */
const returnParam = 'sso';
/** Added by the server when a test sign-in fails, with a short reason. */
const failedParam = 'sso_error';
const failures: Record<string, string> = {
  denied: 'Your provider account isn’t in a group that’s allowed to sign in, or isn’t in an Admin group while Admin groups are synced. Check “Who can sign in”.',
  conflict: 'That provider account is already linked to someone else in Outpost, or yours is linked to another provider account.',
  provider: 'Outpost couldn’t check the sign-in with your provider. Check the issuer URL, client ID and client secret.',
  failed: 'The sign-in didn’t finish. Try again.',
};

type ToggleKey = 'jit_provisioning' | 'auto_link_email' | 'sync_admin_groups' | 'rp_initiated_logout';

const toggles: readonly { key: ToggleKey; label: string; hint?: string }[] = [
  { key: 'jit_provisioning', label: 'Create an Outpost account the first time someone signs in' },
  {
    key: 'auto_link_email',
    label: 'Link to an existing account with the same verified email',
    hint: 'Only turn this on if you trust your provider’s email verification. Anyone your provider reports with a verified email matching an Outpost account can sign in to it.',
  },
  { key: 'sync_admin_groups', label: 'Make people admins when they are in an admin group' },
  { key: 'rp_initiated_logout', label: 'Also sign out of the provider when signing out of Outpost' },
];

export function OIDCToggles({ settings, locked }: { settings: Pick<Settings, ToggleKey>; locked: (key: string) => boolean }) {
  const idPrefix = useId();
  return (
    <>
      {toggles.map(({ key, label, hint }) => {
        const inputID = `${idPrefix}-${key}`;
        const hintID = hint ? `${inputID}-hint` : undefined;
        return (
          <div key={key} className="check-field">
            <input type="hidden" name={key + '_shown'} value="1" />
            <input id={inputID} type="checkbox" name={key} defaultChecked={settings[key]} disabled={locked(key)}
              aria-describedby={hintID} />
            <span>
              <label htmlFor={inputID}>{label}</label>
              {hint && <small id={hintID} className="block muted">{hint}</small>}
              {locked(key) && <small className="config-lock">{lockText}</small>}
            </span>
          </div>
        );
      })}
    </>
  );
}

export function OIDC({ userID }: { userID: string }) {
  const queryKey = ['admin', 'oidc', userID];
  const identitiesKey = ['settings', 'oidc-identities', userID];
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const { data: settings } = useSuspenseQuery({
    queryKey, queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });
  const identities = useQuery({
    queryKey: identitiesKey, queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/oidc', { signal })),
  });
  const linked = Boolean(settings.issuer && identities.data?.items?.some((identity) => identity.issuer === settings.issuer));
  const on = settings.login_mode !== 'built_in';
  const configured = Boolean(settings.issuer && settings.client_id);
  /** The provider passed a test since it last changed, and single sign-on is on. */
  const tested = on && !settings.awaiting_test;
  const locked = (key: string) => Boolean(settings.managed_fields?.includes(key));
  const [step, setStep] = useState<Step>();
  const [testFailure, setTestFailure] = useState<string>();
  const [turningOff, setTurningOff] = useState(false);
  const test = useAction();
  const provider = settings.display_name || 'your provider';

  // Back from a test sign-in: continue setup, or say how it went.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const failed = params.get(failedParam);
    const back = params.get(returnParam) ?? (failed ? 'tested' : null);
    if (!back) return;
    params.delete(returnParam);
    params.delete(failedParam);
    const rest = params.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (rest ? '?' + rest : ''));
    const failure = failed ? failures[failed] ?? failures.failed : undefined;
    if (back === 'setup') {
      setTestFailure(failure);
      setStep(failure ? 'test' : 'choose');
    } else if (failure) {
      showToast({ message: 'Test sign-in didn’t work. ' + failure });
    } else {
      showToast({ message: 'Test sign-in worked' });
    }
  }, []);

  const save = (patch: Patch) => stepUp(async () => {
    const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, updated);
    await queryClient.invalidateQueries({ queryKey: instanceQuery.queryKey });
    await queryClient.invalidateQueries({ queryKey: ['admin', 'general', userID] });
  });

  const startTest = (back: 'setup' | 'tested') => stepUp(async () => {
    const next = `/admin/sign-in?${returnParam}=${back}`;
    const result = requireData(await apiClient.POST('/api/v1/admin/settings/oidc/test', { params: { query: { next } } }));
    followProvider(result.authorization_url);
  });

  const groups = settings.allowed_groups?.length ?? 0;
  return (
    <section className="admin-setup" aria-labelledby="oidc-title" data-testid="admin-oidc">
      <h2 id="oidc-title">Single sign-on</h2>
      {!on ? (
        <div className="admin-setup-intro" data-testid="admin-oidc-off">
          <KeyRound size={22} aria-hidden="true" />
          <div>
            <p>Let people sign in to Outpost with an account they already have, from a provider such as Google Workspace,
              Microsoft Entra ID, Authentik or Keycloak. Password sign-in keeps working until you decide otherwise.</p>
            {configured && !locked('login_mode') && (settings.awaiting_test
              ? <p className="muted" data-testid="admin-oidc-unfinished">Setup isn’t finished. Nobody sees a single sign-on
                  button until your test sign-in works.</p>
              : <p className="muted" data-testid="admin-oidc-turned-off">Single sign-on is turned off. The provider details
                  are kept, and a test sign-in turns it back on.</p>)}
            {locked('login_mode')
              ? <p className="muted">{lockText}</p>
              : configured
                ? <button type="button" className="primary-button" onClick={() => setStep('test')}>
                    {settings.awaiting_test ? 'Continue setup' : 'Turn on'}</button>
                : <button type="button" className="primary-button" onClick={() => setStep('callback')}>Set up</button>}
          </div>
        </div>
      ) : (
        <StatusCard testID="admin-oidc-status" title={`Signing in with ${provider}`}
          tone={tested ? 'ok' : 'neutral'}
          lines={[
            settings.login_mode === 'oidc_only' ? 'Single sign-on only. Passwords are off.' : 'Password sign-in also works.',
            groups ? `${groups} ${groups === 1 ? 'group' : 'groups'} allowed` : 'Anyone your provider lets in',
            tested
              ? linked ? 'Tested. Your account is linked.' : 'Tested.'
              : settings.login_mode === 'oidc_only'
                ? 'Changed since the last test. Do a test sign-in.'
                : 'Not tested since the last change. The sign-in button stays hidden until a test sign-in works.',
          ]}
          managed={locked('login_mode')}
          actions={<>
            <button type="button" className="secondary-button" onClick={() => setStep('details')}>Edit</button>
            <button type="button" className="secondary-button" disabled={test.pending}
              onClick={() => void test.run(() => startTest('tested'))}>Test sign-in</button>
            {!locked('login_mode') && <button type="button" className="admin-quiet-button" onClick={() => setTurningOff(true)}>Turn off</button>}
          </>}>
          <ActionError error={test.error} />
        </StatusCard>
      )}

      {step && (
        <SetupDialog settings={settings} step={step} setStep={setStep} tested={tested} linked={linked} locked={locked}
          testFailure={testFailure} save={save} startTest={() => startTest('setup')}
          close={() => { setStep(undefined); setTestFailure(undefined); }} />
      )}
      {turningOff && (
        <ConfirmDialog title="Turn off single sign-on?" confirmLabel="Turn off" destructive
          message={<p>The “Sign in with {provider}” button goes away and everyone signs in with a password. People who
            never set one need a password reset link from you. The provider details are kept.</p>}
          onConfirm={async () => {
            await save({ login_mode: 'built_in' });
            showToast({ message: 'Single sign-on turned off' });
          }}
          close={() => setTurningOff(false)} />
      )}
    </section>
  );
}

const steps = ['callback', 'details', 'test', 'choose'] as const;
type Step = typeof steps[number];
const stepTitles: Record<Step, string> = {
  callback: 'Register Outpost with your provider',
  details: 'Provider details',
  test: 'Test sign-in',
  choose: 'How people sign in',
};

function SetupDialog({ settings, step, setStep, tested, linked, locked, testFailure, save, startTest, close }: {
  settings: Settings;
  step: Step;
  setStep: (step: Step) => void;
  tested: boolean;
  linked: boolean;
  locked: (key: string) => boolean;
  testFailure?: string;
  save: (patch: Patch) => Promise<unknown>;
  startTest: () => Promise<void>;
  close: () => void;
}) {
  const action = useAction();
  const [changeSecret, setChangeSecret] = useState(!settings.client_secret_set);
  const [mode, setMode] = useState<Mode>(settings.login_mode === 'built_in' ? 'hybrid' : settings.login_mode as Mode);
  const index = steps.indexOf(step);
  const provider = settings.display_name || 'your provider';
  const go = (next: Step) => { action.clearError(); setStep(next); };

  function detailsPatch(form: FormData): Patch {
    const patch: Patch = {};
    const field = (name: string) => String(form.get(name) ?? '').trim();
    for (const key of ['display_name', 'issuer', 'client_id'] as const) {
      if (!locked(key) && form.has(key) && field(key) !== settings[key]) patch[key] = field(key);
    }
    if (!locked('client_secret') && changeSecret && form.has('client_secret')) {
      const secret = String(form.get('client_secret'));
      if (secret || settings.client_secret_set) patch.client_secret = secret;
    }
    if (settings.client_secret_set && patch.client_secret === undefined && (patch.issuer !== undefined || patch.client_id !== undefined)) {
      throw new Error('Enter the client secret again when you change the issuer URL or client ID.');
    }
    for (const key of ['allowed_groups', 'admin_groups'] as const) {
      if (locked(key) || !form.has(key)) continue;
      const list = field(key).split('\n').map((group) => group.trim()).filter(Boolean);
      if (JSON.stringify(list) !== JSON.stringify(settings[key] ?? [])) patch[key] = list;
    }
    for (const { key } of toggles) {
      if (!locked(key) && form.has(key + '_shown') && form.has(key) !== settings[key]) patch[key] = form.has(key);
    }
    return patch;
  }

  return (
    <Dialog variant="account" title="Set up single sign-on" testID="sso-setup-dialog" close={close}>
      <form className="account-form admin-setting-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void action.run(async () => {
          if (step === 'callback') return go('details');
          if (step === 'details') {
            const patch = detailsPatch(form);
            if (Object.keys(patch).length) await save(patch);
            return go('test');
          }
          if (step === 'test') return startTest();
          if (mode !== settings.login_mode) {
            await save({ login_mode: mode });
            showToast({ message: mode === 'oidc_only' ? 'Single sign-on only is on' : 'Single sign-on is on' });
          }
          close();
        });
      }}>
        <p className="admin-steps" aria-live="polite">Step {index + 1} of {steps.length}: {stepTitles[step]}</p>
        {step === 'callback' && (
          <div className="admin-step-body">
            <p>In your provider, create an app (it may be called a client or an application) for Outpost, and paste this
              address as its callback or redirect URL.</p>
            <div className="admin-copy-inline"><CopyValue label="Callback URL" value={settings.redirect_uri} multiline /></div>
          </div>
        )}
        {step === 'details' && (
          <div className="admin-step-body">
            <Field label="Name on the sign-in button" name="display_name" defaultValue={settings.display_name}
              placeholder="Company account" disabled={locked('display_name')} maxLength={64}
              hint={locked('display_name') ? lockText : 'People see “Sign in with …” on the sign-in page.'} />
            <Field label="Issuer URL" name="issuer" type="url" defaultValue={settings.issuer} required={!locked('issuer')}
              disabled={locked('issuer')} {...text} hint={locked('issuer') ? lockText : 'From your provider. It starts with https://'} />
            <Field label="Client ID" name="client_id" defaultValue={settings.client_id} required={!locked('client_id')}
              disabled={locked('client_id')} {...text} hint={locked('client_id') ? lockText : undefined} />
            {locked('client_secret') ? <p><strong>Client secret</strong> · {lockText}</p>
              : settings.client_secret_set && !changeSecret ? (
                <div className="admin-secret-row">
                  <span><strong>Client secret</strong> · Set</span>
                  <button type="button" className="text-button" onClick={() => setChangeSecret(true)}>Change</button>
                </div>
              ) : (
                <SecretField label={settings.client_secret_set ? 'New client secret' : 'Client secret'} name="client_secret"
                  reveal="client secret" autoComplete="off"
                  hint={settings.client_secret_set ? 'Leave blank to remove the saved secret.' : 'Leave blank if your provider gives none.'} />
              )}
            <details className="admin-setting-details">
              <summary>Who can sign in</summary>
              {(['allowed_groups', 'admin_groups'] as const).map((key) => (
                <label key={key} className="account-field">{key === 'allowed_groups' ? 'Only these groups can sign in' : 'Admin groups'}
                  <small>{locked(key) ? lockText : key === 'allowed_groups' ? 'One group per line. Leave blank to allow anyone.' : 'One group per line.'}</small>
                  <textarea name={key} rows={2} defaultValue={settings[key]?.join('\n')} disabled={locked(key)} spellCheck={false} />
                </label>
              ))}
              <OIDCToggles settings={settings} locked={locked} />
            </details>
            <p className="muted">{settings.login_mode === 'built_in'
              ? 'Saving doesn’t change the sign-in page. The “Sign in with …” button appears there only after your test sign-in works.'
              : 'Changing the issuer URL, client ID or client secret hides the “Sign in with …” button until a test sign-in works again.'}
              {' '}You may be asked for your password first.</p>
          </div>
        )}
        {step === 'test' && (
          <div className="admin-step-body" data-testid="sso-test-step">
            <p>Sign in with {provider} as yourself. This links your provider account to your Outpost account and shows the
              setup works. You come back here afterwards.</p>
            <p className="muted">Only you can use this test. When it works, everyone sees “Sign in with {provider}” on the
              sign-in page.</p>
            {testFailure && <p className="inline-error" role="alert" data-testid="sso-test-failed">Test sign-in didn’t work. {testFailure}</p>}
            {!testFailure && tested && <p className="admin-smtp-test-result" role="status">Already tested. You can test again or go on.</p>}
          </div>
        )}
        {step === 'choose' && (
          <fieldset className="admin-choices" data-testid="sso-choose-step">
            <legend className="sr-only">How people sign in</legend>
            {tested
              ? <p className="admin-smtp-test-result" role="status">Test sign-in worked. People now see “Sign in with {provider}” on the sign-in page.</p>
              : <p className="muted">Do a test sign-in to offer single sign-on only.</p>}
            <label className="check-field">
              <input type="radio" name="login_mode" value="hybrid" checked={mode === 'hybrid'} disabled={locked('login_mode')}
                onChange={() => setMode('hybrid')} />
              <span>Password or single sign-on</span>
            </label>
            <label className="check-field">
              <input type="radio" name="login_mode" value="oidc_only" checked={mode === 'oidc_only'}
                disabled={locked('login_mode') || !tested || !linked} onChange={() => setMode('oidc_only')} />
              <span>Single sign-on only</span>
            </label>
            {mode === 'oidc_only' && (
              <div className="admin-smtp-warning" role="note" data-testid="sso-lockout-warning">
                <AlertTriangle size={16} aria-hidden="true" />
                <p>Nobody can sign in with a password, you included. If {provider} stops working, someone with access to
                  the server has to run <code>outpost admin enable-hybrid</code> to let people back in.</p>
              </div>
            )}
          </fieldset>
        )}
        <ActionError error={action.error} />
        <div className="admin-setting-form-actions admin-dialog-footer">
          {index > 0
            ? <button type="button" className="secondary-button admin-dialog-cancel" onClick={() => go(steps[index - 1]!)}>Back</button>
            : <button type="button" className="secondary-button admin-dialog-cancel" onClick={close}>Cancel</button>}
          {step === 'test' && tested && (
            <button type="button" className="secondary-button" onClick={() => go('choose')}>Go on without testing</button>
          )}
          <button type="submit" className="primary-button" disabled={action.pending}>
            {step === 'callback' ? 'Next' : step === 'details' ? 'Save and continue' : step === 'test' ? 'Test sign-in' : 'Finish'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
