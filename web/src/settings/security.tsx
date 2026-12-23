import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronRight, Clock, ExternalLink, HardDrive, Monitor, RefreshCw, Smartphone } from 'lucide-react';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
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
import {
  computePairingDeadlineMs,
  formatDeviceAppVersion,
  formatDeviceKind,
  formatDeviceName,
  formatDevicePlatform,
  formatPairingCountdown,
  isLockedDevice,
  type MobilePairingPayload,
  placeName,
  remainingPairingMs,
  sortDevices,
  startPairingCountdown,
} from './devices';
import { buildMobilePairingQR } from './mobile-pairing-qr';
import { PrivacySettings } from './privacy';
import { ANDROID_PLAY_STORE_URL, IOS_APP_STORE_URL } from '../lib/mobile-app';
import { userMCPKey } from '../mcp/query-keys';
import './security.css';

type Profile = components['schemas']['UserProfileResponse'];

export const devicesQueryKey = (userID: string) => ['settings', 'devices', userID] as const;

const systemNow = () => Date.now();

export function Security({ user }: { user: Profile }) {
  return <>
    <SignIn user={user} />
    <PrivacySettings userID={user.id} />
    <SignedInDevices userID={user.id} />
    <RecentActivity userID={user.id} />
  </>;
}

interface PairingState {
  readonly payload: MobilePairingPayload;
  readonly deadlineMs: number;
}

/** Password, two-step verification, mobile pairing, and linked sign-in, one row each. */
function SignIn({ user }: { user: Profile }) {
  const [open, setOpen] = useState<'password' | 'two-step' | 'mobile-pairing'>();
  const [pairing, setPairing] = useState<PairingState>();
  const passwordButton = useRef<HTMLButtonElement>(null);
  const twoStepButton = useRef<HTMLButtonElement>(null);
  const connectMobileButton = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const pairingAction = useAction();

  const startMobilePairing = () => void pairingAction.run(() => stepUp(async () => {
    const res = await apiClient.POST('/api/v1/me/security/mobile-pairing');
    const created = requireData(res);
    const deadlineMs = computePairingDeadlineMs(created.expires_at, res.response.headers.get('Date'), systemNow());
    setPairing({ payload: created, deadlineMs });
    setOpen('mobile-pairing');
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(user.id) });
  }));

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
        <li className="account-row" data-testid="mobile-pairing-settings">
          <div>
            <strong>Connect mobile app</strong>
            <p className="muted">Sign in to the Outpost mobile app by scanning a short-lived QR code.</p>
          </div>
          <button
            ref={connectMobileButton}
            id="connect-mobile-app"
            type="button"
            className="secondary-button"
            disabled={pairingAction.pending}
            onClick={startMobilePairing}
          >
            {pairingAction.pending ? 'Preparing…' : 'Connect mobile app'}
          </button>
        </li>
        <LinkedIdentities userID={user.id} />
      </ul>
      <ActionError error={pairingAction.error} />
      {open === 'password' && <ChangePasswordDialog userID={user.id} close={() => setOpen(undefined)} finalFocus={passwordButton} />}
      {open === 'two-step' && <TwoStepDialog userID={user.id} enabled={user.totp_enabled} close={() => setOpen(undefined)} finalFocus={twoStepButton} />}
      {open === 'mobile-pairing' && pairing && (
        <MobilePairingDialog
          userID={user.id}
          initialPairing={pairing.payload}
          initialDeadlineMs={pairing.deadlineMs}
          close={() => {
            setOpen(undefined);
            setPairing(undefined);
          }}
          finalFocus={connectMobileButton}
        />
      )}
    </section>
  );
}

/** Browser-rendered QR code with live countdown and regeneration for Mobile Pairing. */
export function MobilePairingDialog({
  userID,
  initialPairing,
  initialDeadlineMs,
  close,
  finalFocus,
  now = systemNow,
}: {
  userID: string;
  initialPairing: MobilePairingPayload;
  initialDeadlineMs?: number;
  close: () => void;
  finalFocus: RefObject<HTMLElement | null>;
  now?: () => number;
}) {
  const [pairing, setPairing] = useState<PairingState>(() => ({
    payload: initialPairing,
    deadlineMs: initialDeadlineMs ?? computePairingDeadlineMs(initialPairing.expires_at, null, now()),
  }));
  const [remainingMs, setRemainingMs] = useState<number>(() => remainingPairingMs(pairing.deadlineMs, now()));
  const [announcement, setAnnouncement] = useState<string>('');
  const generationRef = useRef<number>(1);
  const wasExpiredRef = useRef<boolean>(remainingMs <= 0);
  const queryClient = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();

  const qr = useMemo(() => buildMobilePairingQR(pairing.payload), [pairing.payload]);
  const expired = remainingMs <= 0;

  useEffect(() => {
    wasExpiredRef.current = remainingPairingMs(pairing.deadlineMs, now()) <= 0;
    return startPairingCountdown(
      pairing.deadlineMs,
      (nextRemaining) => {
        setRemainingMs(nextRemaining);
        if (nextRemaining <= 0 && !wasExpiredRef.current) {
          wasExpiredRef.current = true;
          setAnnouncement('Mobile pairing code expired. Generate a new code to try again.');
        }
      },
      now,
    );
  }, [pairing.deadlineMs, now]);

  const handleClose = () => {
    if (action.pending) return;
    void queryClient.invalidateQueries({ queryKey: devicesQueryKey(userID) });
    void queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
    close();
  };

  const regenerate = () => void action.run(() => stepUp(async () => {
    const res = await apiClient.POST('/api/v1/me/security/mobile-pairing');
    const next = requireData(res);
    const nowMs = now();
    const nextDeadlineMs = computePairingDeadlineMs(next.expires_at, res.response.headers.get('Date'), nowMs);
    const nextRemaining = remainingPairingMs(nextDeadlineMs, nowMs);
    wasExpiredRef.current = nextRemaining <= 0;
    generationRef.current += 1;
    setPairing({ payload: next, deadlineMs: nextDeadlineMs });
    setRemainingMs(nextRemaining);
    setAnnouncement(`New mobile pairing code generated (code ${generationRef.current}).`);
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
  }));

  return (
    <Dialog
      title="Connect mobile app"
      testID="mobile-pairing-dialog"
      variant="account"
      finalFocus={finalFocus}
      close={handleClose}
    >
      <p className="mobile-pairing-intro">
        Open the Outpost mobile app, choose Scan QR code, and point your camera here. This code works once and expires in 2 minutes.
      </p>

      <div className="mobile-pairing-stage" data-expired={expired || undefined}>
        {expired ? (
          <div className="mobile-pairing-expired" data-testid="mobile-pairing-expired">
            <Clock size={22} aria-hidden="true" />
            <strong>Code expired</strong>
            <p className="muted">This pairing code can no longer be used. Regenerate to get a fresh code.</p>
          </div>
        ) : (
          <>
            <div className="mobile-pairing-qr-frame">
              <svg
                role="img"
                aria-label="Mobile pairing QR code"
                data-testid="mobile-pairing-qr"
                viewBox={`0 0 ${qr.size} ${qr.size}`}
                shapeRendering="crispEdges"
                className="mobile-pairing-qr-svg"
              >
                <rect width={qr.size} height={qr.size} fill="#ffffff" />
                <path d={qr.path} fill="#000000" />
              </svg>
            </div>
            <p className="mobile-pairing-countdown" data-testid="mobile-pairing-countdown">
              Expires in <span className="mobile-pairing-timer">{formatPairingCountdown(remainingMs)}</span>
            </p>
            <p className="mobile-pairing-instance muted" data-testid="mobile-pairing-instance">
              <code>{pairing.payload.instance_url}</code>
            </p>
          </>
        )}
      </div>

      <div className="mobile-pairing-stores" data-testid="mobile-pairing-stores">
        <span className="mobile-pairing-stores-label">Get the Outpost app</span>
        <div className="mobile-pairing-store-links">
          <a
            href={IOS_APP_STORE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="secondary-button mobile-pairing-store-link"
            data-testid="mobile-pairing-app-store"
          >
            App Store
            <ExternalLink size={13} aria-hidden="true" />
          </a>
          <a
            href={ANDROID_PLAY_STORE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="secondary-button mobile-pairing-store-link"
            data-testid="mobile-pairing-google-play"
          >
            Google Play
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        </div>
      </div>

      <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
      <ActionError error={action.error} />

      <div className="calendar-event-actions mobile-pairing-actions">
        <button
          type="button"
          className={expired ? 'primary-button' : 'secondary-button'}
          disabled={action.pending}
          data-testid="mobile-pairing-regenerate"
          onClick={regenerate}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {action.pending ? 'Regenerating…' : 'Regenerate'}
        </button>
        <button
          type="button"
          className={expired ? 'secondary-button' : 'primary-button'}
          disabled={action.pending}
          onClick={handleClose}
        >
          Done
        </button>
      </div>
    </Dialog>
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
            await queryClient.invalidateQueries({ queryKey: devicesQueryKey(userID) });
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

export const SIGN_OUT_OTHER_DEVICES_DESCRIPTION =
  'Other browsers and mobile devices will sign out and need to sign in again. Outpost Drive computers will lock while preserving Pending Changes until you sign in again or remotely wipe them.';

export const REMOTE_WIPE_DRIVE_DESCRIPTION =
  'The next time this computer connects within 90 days, Outpost Drive will permanently erase its local data, including any unsent Pending Changes and unresolved conflicts. This cannot be undone.';

export function deviceSignOutConfirmDescription(
  device: Pick<components['schemas']['DeviceResponse'], 'kind' | 'is_current'>,
): string {
  if (device.is_current) {
    return 'You will go back to the sign-in page.';
  }
  if (device.kind === 'drive') {
    return 'The next time this computer connects (immediately if online), Outpost Drive will unmount and permanently erase its saved credentials, cached files, Available Offline copies, unsent Pending Changes, and unresolved conflicts. This cannot be undone.';
  }
  if (device.kind === 'mobile') {
    return 'It will need to sign in again, and it will erase its Outpost data the next time it connects.';
  }
  return 'It will need to sign in again.';
}

export function SignedInDevices({ userID }: { userID: string }) {
  const queryKey = devicesQueryKey(userID);
  const queryClient = useQueryClient();
  const action = useAction();
  const list = useCursorList(queryKey, async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/devices', { signal, params: { query: { cursor } } })));
  const hasOtherActiveDevices =
    list.hasNextPage || list.items.some((device) => !device.is_current && !isLockedDevice(device));

  const signOutOthers = () => void action.run(async () => {
    checkResponse(await apiClient.POST('/api/v1/me/devices/sign-out-others'));
    await queryClient.invalidateQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
    showToast({ message: 'Signed out of other devices' });
  });

  return (
    <section id="sessions" className="settings-group" aria-labelledby="sessions-title" data-testid="session-settings">
      <div className="settings-group-header">
        <h2 id="sessions-title">Signed-in devices</h2>
        {hasOtherActiveDevices && <ConfirmButton title="Sign out of other devices?" disabled={action.pending}
          description={SIGN_OUT_OTHER_DEVICES_DESCRIPTION}
          confirm={signOutOthers}>Sign out of other devices</ConfirmButton>}
      </div>
      <ul className="account-list">
        {/* The device you are using comes first; only it says "This device". */}
        {sortDevices(list.items).map((device) => {
          const name = formatDeviceName(device);
          const kindLabel = formatDeviceKind(device.kind);
          const platformLabel = formatDevicePlatform(device.platform);
          const appVersionLabel = device.kind === 'drive' ? formatDeviceAppVersion(device.app_version) : '';
          const place = placeName(device.client_ip);
          const locked = isLockedDevice(device);
          const DeviceIcon = device.kind === 'drive' ? HardDrive : device.kind === 'mobile' ? Smartphone : Monitor;
          return <li
            className="account-row security-device-row"
            key={device.id}
            data-testid="session-row"
            data-kind={device.kind}
            data-status={locked ? 'locked' : 'active'}
            data-current={device.is_current || undefined}
          >
            <div className="security-device-info">
              <span className="security-device-icon" aria-hidden="true">
                <DeviceIcon size={16} />
              </span>
              <div className="security-device-text">
                <div className="security-device-title">
                  <strong>{name}</strong>
                  <span className="security-device-kind" data-kind={device.kind} data-testid="device-kind">
                    {kindLabel}
                  </span>
                  {locked && (
                    <span className="security-device-status" data-status="locked" data-testid="device-status">
                      Locked — pending re-sign-in
                    </span>
                  )}
                </div>
                <p className="muted">
                  {device.is_current
                    ? <><span className="security-on">This device</span> · Active now</>
                    : <>
                      {platformLabel && `${platformLabel} · `}
                      {appVersionLabel && `${appVersionLabel} · `}
                      Last active <RelativeTime value={device.last_seen_at} midSentence />
                    </>}
                  {place && ' · ' + place}
                </p>
              </div>
            </div>
            {locked ? (
              <ConfirmButton
                title={`Remote wipe ${name}?`}
                description={REMOTE_WIPE_DRIVE_DESCRIPTION}
                tone="danger"
                triggerTone="danger"
                disabled={action.pending}
                confirm={() => void action.run(async () => {
                  const res = await apiClient.POST('/api/v1/me/devices/{id}/wipe', {
                    params: { path: { id: device.id } },
                  });
                  if (res.response.status === 404) {
                    await queryClient.invalidateQueries({ queryKey });
                  }
                  checkResponse(res);
                  await queryClient.invalidateQueries({ queryKey });
                  await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
                  showToast({ message: `Remote wipe queued for ${name}` });
                })}
              >
                Remote wipe
              </ConfirmButton>
            ) : (
              <ConfirmButton
                title={device.is_current ? 'Sign out of this device?' : `Sign out ${name}?`}
                description={deviceSignOutConfirmDescription(device)}
                tone={device.kind === 'drive' ? 'danger' : undefined}
                disabled={action.pending}
                confirm={() => void action.run(async () => {
                  const res = await apiClient.DELETE('/api/v1/me/devices/{id}', { params: { path: { id: device.id } } });
                  if (res.response.status === 404) {
                    await queryClient.invalidateQueries({ queryKey });
                  }
                  checkResponse(res);
                  if (device.is_current) await endSession(queryClient, userID);
                  else {
                    await queryClient.invalidateQueries({ queryKey });
                    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
                  }
                })}
              >
                {device.is_current ? 'Sign out of this device' : 'Sign out'}
              </ConfirmButton>
            )}
          </li>;
        })}
      </ul>
      <ListStatus list={list} empty="No signed-in devices." testID="sessions-list-end" />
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
