import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { APIError, checkResponse, requireData } from '../api/result';
import { validateNext } from '../routing/next';
import { oidcLoginURL } from './auth-links';
import { AccountFields, ActionError, Field, newAccount, PasswordField, submit, SubmitButton, useAction, value, VerificationField } from './controls';
import { HTTPSRefusalScreen } from './https-refusal';
import { Standalone } from './standalone';
import { forgetHiddenNotices } from '../admin/hidden-notices';

function finishSignIn(destination: string) {
  forgetHiddenNotices();
  // A document navigation also handles server routes such as OAuth authorization.
  window.location.replace(validateNext(destination));
}

export function Setup({ next }: { next: string }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const action = useAction();
  if (instance.sign_in_refused_reason) {
    return <HTTPSRefusalScreen reason={instance.sign_in_refused_reason} httpsURL={instance.https_url} />;
  }
  return (
    <Standalone title="Set up Outpost">
      <p>Create the first Admin account for this Instance.</p>
      <form className="account-form" method="post" action="/api/v1/auth/setup" data-testid="setup-form"
        onSubmit={submit((form) => void action.run(async () => {
          const account = newAccount(form);
          const result = requireData(await apiClient.POST('/api/v1/auth/setup', {
            body: { ...account, email: account.email ?? '', instance_name: value(form, 'instance_name').trim() || undefined, next },
          }));
          finishSignIn(result.redirect_to);
        }))}>
        <Field label="Instance name (optional)" name="instance_name" maxLength={128} />
        <AccountFields />
        <ActionError error={action.error} />
        {action.error instanceof APIError && action.error.code === 'already_initialized'
          ? <Link to="/login" search={{ next }} replace>Sign in</Link>
          : <SubmitButton pending={action.pending}>Create admin</SubmitButton>}
      </form>
    </Standalone>
  );
}

export function Login({ next }: { next: string }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const action = useAction();
  const [challenge, setChallenge] = useState<string>();
  const [recovery, setRecovery] = useState(false);
  if (instance.sign_in_refused_reason) {
    return <HTTPSRefusalScreen reason={instance.sign_in_refused_reason} httpsURL={instance.https_url} />;
  }
  const builtIn = instance.login_modes?.includes('built_in');
  const oidcURL = instance.oidc.available && instance.oidc.start_endpoint
    ? oidcLoginURL(instance.oidc.start_endpoint, next, window.location.origin)
    : null;

  if (challenge) {
    return (
      <Standalone title="Verify your sign-in">
        <form key="mfa" className="account-form" method="post" action="/api/v1/auth/login/totp" data-testid="mfa-form"
          onSubmit={submit((form) => void action.run(async () => {
            const result = requireData(await apiClient.POST('/api/v1/auth/login/totp', {
              body: {
                mfa_token: challenge, code: value(form, 'totp_code') || undefined,
                recovery_code: value(form, 'recovery_code').trim() || undefined,
              },
            }));
            finishSignIn(result.redirect_to);
          }))}>
          <VerificationField key={String(recovery)} recovery={recovery} autoFocus />
          <ActionError error={action.error} />
          <SubmitButton pending={action.pending}>Verify code</SubmitButton>
          <button className="text-button" type="button" disabled={action.pending}
            onClick={() => { setRecovery(!recovery); action.clearError(); }}>
            {recovery ? 'Use an authenticator code' : 'Use a recovery code'}
          </button>
          <button className="text-button" type="button" disabled={action.pending}
            onClick={() => { setChallenge(undefined); setRecovery(false); action.clearError(); }}>Start again</button>
        </form>
      </Standalone>
    );
  }

  return (
    <Standalone title={'Sign in to ' + instance.instance_name}>
      {builtIn && (
        <form key="password" className="account-form" method="post" action="/api/v1/auth/login" data-testid="login-form"
          onSubmit={submit((form, element) => void action.run(async () => {
            const result = requireData(await apiClient.POST('/api/v1/auth/login', {
              body: { identifier: value(form, 'identifier').trim(), password: value(form, 'password'), next },
            }));
            element.reset();
            if (result.mfa_required) {
              if (!result.mfa_token) throw new Error('Outpost did not return a verification challenge.');
              setChallenge(result.mfa_token);
              return;
            }
            finishSignIn(result.redirect_to);
          }))}>
          <Field label="Email or username" id="identifier" name="identifier" autoComplete="username"
            autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
          <PasswordField />
          <ActionError error={action.error} />
          <SubmitButton pending={action.pending}>Sign in</SubmitButton>
        </form>
      )}
      {builtIn && instance.forgot_password_enabled && (
        <Link to="/forgot-password" search={{ next }}>Forgot password?</Link>
      )}
      {oidcURL && <a className="secondary-button provider-button" href={oidcURL} data-testid="oidc-login">
        Sign in with {instance.oidc.display_name || 'your identity provider'}
      </a>}
      {builtIn && instance.registration_mode === 'open' && <Link to="/register" search={{ next }}>Create an account</Link>}
    </Standalone>
  );
}

export function ForgotPassword({ next }: { next: string }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const action = useAction();
  const [confirmation, setConfirmation] = useState<string | null>(null);
  if (instance.sign_in_refused_reason) {
    return <HTTPSRefusalScreen reason={instance.sign_in_refused_reason} httpsURL={instance.https_url} />;
  }
  const enabled = instance.initialized && instance.forgot_password_enabled;

  return (
    <Standalone title="Reset your password">
      {confirmation ? (
        <p role="status" data-testid="forgot-password-confirmation">{confirmation}</p>
      ) : !enabled ? (
        <p>Password reset emails are not available on this Instance. Ask an Admin for a reset link.</p>
      ) : (
        <>
          <p>Enter your email address and we will send you a single-use password reset link.</p>
          <form className="account-form" method="post" action="/api/v1/auth/password-reset/request" data-testid="forgot-password-form"
            onSubmit={submit((form, element) => void action.run(async () => {
              const result = requireData(await apiClient.POST('/api/v1/auth/password-reset/request', {
                body: { email: value(form, 'email').trim() },
              }));
              element.reset();
              setConfirmation(result.message);
            }))}>
            <Field label="Email" id="email" name="email" type="email" autoComplete="email"
              autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="send"
              maxLength={254} required />
            <ActionError error={action.error} />
            <SubmitButton pending={action.pending}>Send reset link</SubmitButton>
          </form>
        </>
      )}
      {!action.pending && <Link to="/login" search={{ next }} replace={Boolean(confirmation)}>Back to sign in</Link>}
    </Standalone>
  );
}

export function Register({ next, invite, token }: { next: string; invite?: boolean; token?: string | null }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const action = useAction();
  const [created, setCreated] = useState(false);
  if (instance.sign_in_refused_reason) {
    return <HTTPSRefusalScreen reason={instance.sign_in_refused_reason} httpsURL={instance.https_url} />;
  }
  const title = invite ? 'Accept your invitation' : 'Create an Outpost account';
  const allowed = instance.initialized && instance.login_modes?.includes('built_in')
    && (invite || instance.registration_mode === 'open');

  return (
    <Standalone title={title}>
      {created ? <p role="status">Your account is ready.</p> : !allowed ? <p>Account registration is closed.</p>
        : invite && !token ? <p role="alert">This invitation is missing its token. Ask an Admin for a new link.</p>
        : <form className="account-form" method="post" action="/api/v1/auth/register" data-testid={invite ? 'invite-form' : 'registration-form'}
            onSubmit={submit((form) => void action.run(async () => {
              checkResponse(await apiClient.POST('/api/v1/auth/register', {
                body: { ...newAccount(form), invite_token: token ?? undefined },
              }));
              setCreated(true);
            }))}>
            {invite && <p>Your account will use the email address on the invitation.</p>}
            <AccountFields invite={invite} />
            <ActionError error={action.error} />
            <SubmitButton pending={action.pending}>{invite ? 'Accept invitation' : 'Create account'}</SubmitButton>
          </form>}
      {!action.pending && <Link to="/login" search={{ next }} replace={created}>Sign in</Link>}
    </Standalone>
  );
}

export function Reset({ kind, token }: { kind: 'password' | 'totp'; token: string | null }) {
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const action = useAction();
  const [done, setDone] = useState(false);
  if (instance.sign_in_refused_reason) {
    return <HTTPSRefusalScreen reason={instance.sign_in_refused_reason} httpsURL={instance.https_url} />;
  }
  const password = kind === 'password';
  const endpoint = '/api/v1/auth/reset/{kind}' as const;

  return (
    <Standalone title={password ? 'Reset your password' : 'Reset two-factor authentication'}>
      {done ? <p role="status">{password ? 'Your password has been reset.' : 'Two-factor authentication has been disabled.'} Sign in again to continue.</p>
        : !token ? <p role="alert">This link is missing its token. Ask an Admin for a new link.</p>
        : <form className="account-form" method="post" action={endpoint.replace('{kind}', kind)} data-testid={kind + '-reset-form'}
            onSubmit={submit((form) => void action.run(async () => {
              checkResponse(await apiClient.POST(endpoint, {
                params: { path: { kind } },
                body: { token, password: password ? value(form, 'new_password') : undefined },
              }));
              setDone(true);
            }))}>
            {password ? <PasswordField name="new_password" label="New password" fresh />
              : <p>This revokes your active sessions and disables your existing authenticator and recovery codes.</p>}
            <ActionError error={action.error} />
            <SubmitButton pending={action.pending}>{password ? 'Set new password' : 'Reset two-factor authentication'}</SubmitButton>
          </form>}
      {!action.pending && <Link to="/login" search={{ next: '/' }} replace={done}>Sign in</Link>}
    </Standalone>
  );
}
