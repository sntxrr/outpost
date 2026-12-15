import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import { type RefObject, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { endSession, instanceQuery, profileQuery } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, PasswordField, submit, SubmitButton, useAction, value, VerificationField } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { ListStatus, useCursorList } from '../account/pagination';
import { CopyValue } from '../account/secret';
import { followProvider, useStepUp } from '../account/step-up';
import { Dialog } from '../components/ui/dialog';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import { ActivityRow, securityActivityKey } from './activity';
import { deviceName, placeName } from './devices';
import { userMCPKey } from '../mcp/query-keys';
import './security.css';

type Profile = components['schemas']['UserProfileResponse'];

export function Security({ user }: { user: Profile }) {
  return <>
    <SignIn user={user} />
    <Sessions userID={user.id} />
    <RecentActivity userID={user.id} />
  </>;
}

/** Password, two-step verification and linked sign-in, one row each. */
function SignIn({ user }: { user: Profile }) {
  const [open, setOpen] = useState<'password' | 'two-step'>();
  const passwordButton = useRef<HTMLButtonElement>(null);
  const twoStepButton = useRef<HTMLButtonElement>(null);
  return (
    <section className="settings-group" aria-labelledby="sign-in-title" data-testid="sign-in-settings">
      <h2 id="sign-in-title">Signing in</h2>
      <ul className="account-list security-rows">
        <li className="account-row">
          <div><strong>Password</strong><p className="muted">Used to sign in on the web.</p></div>
          <button ref={passwordButton} id="change-password" type="button" className="secondary-button"
            onClick={() => setOpen('password')}>Change password</button>
        </li>
        <li className="account-row" data-testid="totp-settings">
          <div>
            <strong>Two-step verification</strong>
            <p className="muted">{user.totp_enabled
              ? <><span className="security-on">On</span> · A code from your authenticator app is needed to sign in.</>
              : 'Off · Ask for a code from an authenticator app as well as your password.'}</p>
          </div>
          <button ref={twoStepButton} id="two-factor" type="button" className="secondary-button"
            onClick={() => setOpen('two-step')}>{user.totp_enabled ? 'Manage' : 'Set up'}</button>
        </li>
        <LinkedIdentities userID={user.id} />
      </ul>
      {open === 'password' && <ChangePasswordDialog userID={user.id} close={() => setOpen(undefined)} finalFocus={passwordButton} />}
      {open === 'two-step' && <TwoStepDialog userID={user.id} enabled={user.totp_enabled} close={() => setOpen(undefined)} finalFocus={twoStepButton} />}
    </section>
  );
}

function ChangePasswordDialog({ userID, close, finalFocus }: {
  userID: string; close: () => void; finalFocus: RefObject<HTMLElement | null>;
}) {
  const action = useAction();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const mcp = useQuery({
    queryKey: userMCPKey(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/mcp', { signal })),
  });
  const showMCPRevokeOption = Boolean(
    mcp.data?.enabled
    || (mcp.data?.active_connections ?? 0) > 0
    || (mcp.data?.connections?.length ?? 0) > 0,
  );
  return (
    <Dialog title="Change password" testID="change-password" variant="account" finalFocus={finalFocus}
      close={() => { if (!action.pending) close(); }}>
      <form method="post" action="/api/v1/me/security/password" className="account-form" aria-label="Change password"
        data-testid="change-password-form" onSubmit={submit((form) => {
          const signOutOthers = form.has('revoke_other_sessions');
          const revokeMCPConnections = form.has('revoke_mcp_connections');
          void action.run(() => stepUp(async () => {
            checkResponse(await apiClient.POST('/api/v1/me/security/password', {
              body: {
                current_password: value(form, 'current_password'),
                new_password: value(form, 'new_password'),
                revoke_other_sessions: signOutOthers,
                revoke_mcp_connections: revokeMCPConnections || undefined,
              },
            }));
            await queryClient.invalidateQueries({ queryKey: ['settings', 'sessions', userID] });
            if (revokeMCPConnections) {
              await queryClient.invalidateQueries({ queryKey: userMCPKey(userID) });
            }
            await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
            close();
            const detail = signOutOthers && revokeMCPConnections
              ? 'Your other devices are signed out and MCP connections are revoked.'
              : signOutOthers
                ? 'Your other devices are signed out.'
                : revokeMCPConnections
                  ? 'Your MCP connections are revoked.'
                  : undefined;
            showToast({ message: 'Password changed', detail });
          }));
        })}>
        <PasswordField label="Current password" name="current_password" required={false}
          hint="Leave this empty if you have never set an Outpost password." />
        <PasswordField label="New password" name="new_password" fresh />
        <label className="check-field"><input type="checkbox" name="revoke_other_sessions" defaultChecked /> Sign out of other devices</label>
        {showMCPRevokeOption && (
          <label className="check-field">
            <input type="checkbox" name="revoke_mcp_connections" data-testid="revoke-mcp-connections" />
            Also revoke MCP connections
          </label>
        )}
        <ActionError error={action.error} />
        <div className="calendar-event-actions">
          <button type="button" className="secondary-button" disabled={action.pending} onClick={close}>Cancel</button>
          <SubmitButton pending={action.pending}>Change password</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

/** Setting up an authenticator, and later new recovery codes or turning it off. */
function TwoStepDialog({ userID, enabled, close, finalFocus }: {
  userID: string; enabled: boolean; close: () => void; finalFocus: RefObject<HTMLElement | null>;
}) {
  const [enrollment, setEnrollment] = useState<components['schemas']['TotpEnrollResponseBody']>();
  const [codes, setCodes] = useState<string[]>();
  const queryClient = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();
  const refreshProfile = async () => {
    await queryClient.invalidateQueries({ queryKey: profileQuery.queryKey });
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
  };
  const done = <div className="calendar-event-actions">
    <button type="button" className="primary-button" onClick={close}>Done</button>
  </div>;

  return (
    <Dialog title="Two-step verification" testID="two-step" variant="account" finalFocus={finalFocus}
      close={() => { if (!action.pending) close(); }}>
      {codes?.length ? <div className="secret-result" data-testid="recovery-codes">
        <p>Save these recovery codes somewhere private. Each one signs you in once if you lose your authenticator,
          and they are shown only now.</p>
        <CopyValue label="Recovery codes" value={codes.join('\n')} multiline />
        {done}
      </div> : enabled ? <>
        <p>Two-step verification is on. Signing in asks for a code from your authenticator app.</p>
        <div className="account-actions">
          <ConfirmButton title="Make new recovery codes?" description="Your current recovery codes will stop working."
            disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
              const result = requireData(await apiClient.POST('/api/v1/me/security/totp/recovery-codes/regenerate'));
              setCodes(result.recovery_codes ?? []);
              await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
            }))}>New recovery codes</ConfirmButton>
          <ConfirmButton title="Turn off two-step verification?" description="Your authenticator and recovery codes will stop working."
            disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
              checkResponse(await apiClient.DELETE('/api/v1/me/security/totp'));
              await refreshProfile();
              close();
              showToast({ message: 'Two-step verification is off' });
            }))}>Turn off</ConfirmButton>
        </div>
        <ActionError error={action.error} />
      </> : enrollment ? <>
        <p>In your authenticator app, add an account with this setup key (time-based), then enter the code it shows.</p>
        <CopyValue label="Authenticator setup key" value={enrollment.secret} />
        <form method="post" action="/api/v1/me/security/totp/confirm" className="account-form" aria-label="Confirm authenticator"
          data-testid="totp-confirm-form" onSubmit={submit((form) => void action.run(() => stepUp(async () => {
            const result = requireData(await apiClient.POST('/api/v1/me/security/totp/confirm', {
              body: { code: value(form, 'totp_code') },
            }));
            setCodes(result.recovery_codes ?? []);
            await refreshProfile();
          })))}>
          <VerificationField />
          <ActionError error={action.error} />
          <div className="calendar-event-actions">
            <button type="button" className="secondary-button" disabled={action.pending} onClick={close}>Cancel</button>
            <SubmitButton pending={action.pending}>Turn on</SubmitButton>
          </div>
        </form>
      </> : <>
        <p>Signing in will ask for a code from an authenticator app on your phone as well as your password,
          so a stolen password is not enough.</p>
        <ActionError error={action.error} />
        <div className="calendar-event-actions">
          <button type="button" className="secondary-button" disabled={action.pending} onClick={close}>Cancel</button>
          <button type="button" className="primary-button" disabled={action.pending}
            onClick={() => void action.run(() => stepUp(async () => {
              setEnrollment(requireData(await apiClient.POST('/api/v1/me/security/totp/enroll')));
            }))}>Continue</button>
        </div>
      </>}
    </Dialog>
  );
}

/** A row per linked identity, or one to link, when the Instance has a sign-in provider. */
function LinkedIdentities({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const queryKey = ['settings', 'oidc-identities', userID];
  const { data: instance } = useQuery(instanceQuery);
  const identities = useQuery({
    queryKey, queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/oidc', { signal })),
  });
  const action = useAction();
  const stepUp = useStepUp();
  const providerName = instance?.oidc.display_name || 'your sign-in provider';
  const linked = identities.data?.items ?? [];
  if (!instance?.oidc.available && !linked.length) return null;

  return <>
    {linked.map((identity) => (
      <li key={identity.issuer + '/' + identity.subject} className="account-row" data-testid="identity-settings">
        <div><strong>Sign in with {providerName}</strong><p className="muted">Linked · {identity.issuer}</p></div>
        <ConfirmButton title="Unlink this identity?" description="This identity will lose access to your Outpost account."
          disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
            checkResponse(await apiClient.DELETE('/api/v1/me/oidc', { params: { query: { issuer: identity.issuer } } }));
            await queryClient.invalidateQueries({ queryKey });
            await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
          }))}>Unlink</ConfirmButton>
      </li>
    ))}
    {!linked.length && <li className="account-row" data-testid="identity-settings">
      <div><strong>Sign in with {providerName}</strong><p className="muted">Not linked</p></div>
      <button type="button" className="secondary-button" disabled={action.pending || identities.isPending}
        onClick={() => void action.run(() => stepUp(async () => {
          const result = requireData(await apiClient.POST('/api/v1/me/oidc/link', {
            params: { query: { next: '/settings/security' } },
          }));
          followProvider(result.authorization_url);
        }))}>Link</button>
    </li>}
    {(action.error || identities.error) && <li><ActionError error={action.error ?? identities.error} /></li>}
  </>;
}

function Sessions({ userID }: { userID: string }) {
  const queryKey = ['settings', 'sessions', userID];
  const queryClient = useQueryClient();
  const action = useAction();
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/sessions', { signal, params: { query: { cursor } } })));
  const others = list.items.some((session) => !session.current);

  const signOutOthers = () => void action.run(async () => {
    // Every page, not only the loaded ones.
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = requireData(await apiClient.GET('/api/v1/me/sessions', { params: { query: { cursor } } }));
      for (const session of page.items ?? []) if (!session.current) ids.push(session.id);
      cursor = page.has_more && page.next_cursor ? page.next_cursor : undefined;
    } while (cursor);
    for (const id of ids) checkResponse(await apiClient.DELETE('/api/v1/me/sessions/{id}', { params: { path: { id } } }));
    await queryClient.invalidateQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
    showToast({ message: ids.length === 1 ? 'Signed out 1 other device' : `Signed out ${ids.length} other devices` });
  });

  return (
    <section id="sessions" className="settings-group" aria-labelledby="sessions-title" data-testid="session-settings">
      <div className="settings-group-header">
        <h2 id="sessions-title">Signed-in devices</h2>
        {others && <ConfirmButton title="Sign out of other devices?" disabled={action.pending}
          description="Every other browser and device signed in to your account will need to sign in again."
          confirm={signOutOthers}>Sign out of other devices</ConfirmButton>}
      </div>
      <ul className="account-list">
        {/* The device you are using comes first; only it says "This device". */}
        {[...list.items].sort((a, b) => Number(b.current) - Number(a.current)).map((session) => {
          const name = deviceName(session.user_agent);
          const place = placeName(session.client_ip);
          return <li className="account-row" key={session.id} data-testid="session-row" data-current={session.current || undefined}>
            <div>
              <strong>{name}</strong>
              <p className="muted">{session.current
                ? <><span className="security-on">This device</span> · Active now</>
                : <>Last active <RelativeTime value={session.last_seen_at} midSentence /></>}{place && ' · ' + place}</p>
            </div>
            <ConfirmButton title={session.current ? 'Sign out of this device?' : `Sign out ${name}?`}
              description={session.current ? 'You will go back to the sign-in page.' : 'It will need to sign in again.'}
              disabled={action.pending}
              confirm={() => void action.run(async () => {
                checkResponse(await apiClient.DELETE('/api/v1/me/sessions/{id}', { params: { path: { id: session.id } } }));
                if (session.current) await endSession(queryClient, userID);
                else {
                  await queryClient.invalidateQueries({ queryKey });
                  await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
                }
              })}>{session.current ? 'Sign out of this device' : 'Sign out'}</ConfirmButton>
          </li>;
        })}
      </ul>
      <ListStatus list={list} empty="No active sessions." testID="sessions-list-end" />
      <ActionError error={action.error} />
    </section>
  );
}

function RecentActivity({ userID }: { userID: string }) {
  const recent = useQuery({
    queryKey: [...securityActivityKey(userID), 'recent'],
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/me/security/activity', { signal, params: { query: { limit: 5 } } })),
  });
  const items = recent.data?.items ?? [];
  return (
    <section className="settings-group" aria-labelledby="recent-activity-title" data-testid="recent-activity">
      <div className="settings-group-header">
        <h2 id="recent-activity-title">Recent activity</h2>
        <Link to="/settings/security/activity" className="text-button security-view-all">
          View all<ChevronRight size={15} aria-hidden="true" />
        </Link>
      </div>
      {recent.isPending && <p role="status">Loading…</p>}
      <ActionError error={recent.error} />
      {recent.isSuccess && !items.length && <p className="muted">No security activity yet.</p>}
      {items.length > 0 && <ul className="account-list">{items.map((event) => <ActivityRow key={event.id} event={event} />)}</ul>}
    </section>
  );
}
