import { Link } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ListStatus, useCursorList } from '../account/pagination';
import { RelativeTime } from '../components/ui/relative-time';
import { placeName } from './devices';

type ActivityEvent = components['schemas']['SecurityActivityResponse'];

/** Every security-activity query for a User; refresh it after a security change. */
export const securityActivityKey = (userID: string) => ['settings', 'security-activity', userID];

const labels: Record<string, string> = {
  'auth.login': 'Signed in',
  'auth.login_failed': 'Sign-in failed',
  'auth.login_blocked': 'Sign-in blocked',
  'auth.login_rate_limited': 'Too many sign-in attempts',
  'auth.logout': 'Signed out',
  'auth.expired': 'Session expired',
  'auth.session_revoked': 'Signed out a device',
  'auth.setup': 'Created this account',
  'auth.invite_accepted': 'Accepted an invite',
  'auth.user_registered': 'Registered',
  'auth.password_changed': 'Changed password',
  'auth.step_up': 'Confirmed it was you',
  'auth.step_up_failed': 'Could not confirm it was you',
  'auth.mfa_failed': 'Wrong verification code',
  'auth.mobile_pairing_created': 'Created a mobile pairing code',
  'auth.mobile_pairing_redeemed': 'Paired a mobile device',
  'auth.drive_device_wipe_queued': 'Queued a remote wipe for an Outpost Drive device',
  'auth.oauth_family_revoked': 'Signed out an app',
  'auth.oauth_refresh_reused': 'Stopped a reused app sign-in',
  'auth.recovery_code_used': 'Used a recovery code',
  'auth.totp_enabled': 'Turned on two-step verification',
  'auth.totp_disabled': 'Turned off two-step verification',
  'auth.totp_recovery_regenerated': 'Made new recovery codes',
  'auth.totp_reset_master_key_loss': 'Two-step verification reset after Master Key recovery',
  'auth.app_password_created': 'Created an app password',
  'auth.app_password_renamed': 'Renamed an app password',
  'auth.app_password_revoked': 'Revoked an app password',
  'auth.app_passwords_revoked_master_key_loss': 'App passwords revoked after Master Key recovery',
  'auth.app_passwords_revoked_master_key_rotation': 'App passwords revoked after a Master Key change',
  'auth.oidc_linked': 'Linked a sign-in provider',
  'auth.oidc_unlinked': 'Unlinked a sign-in provider',
  'auth.oidc_provisioned': 'Signed up through a sign-in provider',
  'mcp.enabled': 'Turned on AI assistants (MCP)',
  'mcp.disabled': 'Turned off AI assistants (MCP)',
  'mcp.client_registered': 'Registered an AI assistant client',
  'mcp.connection_created': 'Connected an AI assistant',
  'mcp.connection_updated': 'Changed AI assistant permissions',
  'mcp.connection_renamed': 'Renamed an AI assistant connection',
  'mcp.connection_revoked': 'Revoked an AI assistant connection',
  'mcp.token_created': 'Created an MCP access token',
  'mcp.token_updated': 'Changed MCP access token permissions',
  'mcp.token_renamed': 'Renamed an MCP access token',
  'mcp.token_revoked': 'Revoked an MCP access token',
  'mcp.tokens_revoked_master_key_loss': 'MCP access tokens revoked after Master Key recovery',
  'mcp.tokens_revoked_master_key_rotation': 'MCP access tokens revoked after a Master Key change',
  'mcp.auth_rate_limited': 'Too many AI assistant sign-in attempts',
  'mcp.outbox_queued': 'AI assistant staged an email for approval',
  'mcp.outbox_approved': 'Approved an AI-staged email',
  'mcp.outbox_edited': 'Opened an AI-staged email as a draft',
  'mcp.outbox_discarded': 'Discarded an AI-staged email',
};

/** What a security event means, in words: "Changed password". */
export function activityLabel(action: string) {
  const known = labels[action];
  if (known) return known;
  const words = action.replace(/^(auth|admin|mcp)\./u, '').replace(/[_.]/gu, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function ActivityRow({ event }: { event: ActivityEvent }) {
  return <li className="account-row security-activity-row">
    <div>
      <strong>{activityLabel(event.action)}</strong>
      {placeName(event.client_ip) && <p className="muted">{placeName(event.client_ip)}</p>}
    </div>
    <RelativeTime value={event.created_at} className="muted" />
  </li>;
}

export function SecurityActivity({ userID }: { userID: string }) {
  const list = useCursorList(securityActivityKey(userID), async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/security/activity', { signal, params: { query: { cursor, limit: 25 } } })));

  return (
    <div className="settings-subpage">
      <Link to="/settings/security" className="settings-back" data-testid="security-back">
        <ChevronLeft size={17} aria-hidden="true" />Security
      </Link>
      <section className="settings-group" aria-labelledby="activity-title" data-testid="security-activity">
        <h2 id="activity-title">Security activity</h2>
        <ul className="account-list">
          {list.items.map((event) => <ActivityRow key={event.id} event={event} />)}
        </ul>
        <ListStatus list={list} empty="No security activity yet." testID="security-activity-list-end" />
      </section>
    </div>
  );
}
