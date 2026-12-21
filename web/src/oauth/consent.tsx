import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Smartphone,
  Tablet,
} from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { ActionError, Field } from '../account/controls';
import { Standalone } from '../account/standalone';
import { StepUpProvider, useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { MCPPermissionMatrix } from '../mcp/permission-matrix';
import {
  cloneMCPPermissions,
  intersectPermissions,
  isAllZeroPermissions,
  type MCPPermissions,
} from '../mcp/permissions';
import './consent.css';

export type OAuthConsentResource = components['schemas']['OAuthConsentResource'];
export type OAuthConsentDecisionInput = components['schemas']['OAuthConsentDecisionInput'];
export type OAuthConsentDecisionResult = components['schemas']['OAuthConsentDecisionResult'];
export type MCPSendingIdentity = components['schemas']['MCPSendingIdentity'];
export type UserProfile = components['schemas']['UserProfileResponse'];
export type OAuthRefusalReason = NonNullable<OAuthConsentResource['refusal_reason']>;
export type IdentityRestrictionMode = 'any' | 'selected';

export type ClientIdentityPresentation = {
  readonly badgeTone: 'verified' | 'unverified' | 'builtin';
  readonly badgeLabel: string;
  readonly originText: string | null;
  readonly nameSourceLabel: string | null;
  readonly displayName: string;
};

export type RefusalPresentation = {
  readonly title: string;
  readonly heading: string;
  readonly body: string;
  readonly actionLink: { readonly to: '/settings/connected-apps' | '/admin/ai'; readonly label: string } | null;
  readonly allowRecheck: boolean;
};

export type MCPConsentDraft = {
  permissions: MCPPermissions;
  displayName: string;
  identityMode: IdentityRestrictionMode;
  selectedIdentityIDs: string[];
  removedSavedCount: number;
};

export type MCPConsentSubmissionValidation =
  | { readonly error: string; readonly field: 'permissions' | 'identities'; readonly body?: undefined }
  | { readonly error?: undefined; readonly field?: undefined; readonly body: OAuthConsentDecisionInput };

const ALLOWED_CALLBACK_PROTOCOLS = new Set([
  'https:',
  'http:',
  'com.tumbleweedlabs.outpost:',
  'com.tumbleweedlabs.outpost.dev:',
]);

export function oauthConsentQueryKey(approval: string) {
  return ['oauth', 'consent', approval] as const;
}

const TABLET_DEVICE_NAME_RE = /\b(?:ipad|tablet|tab(?:\s+[a-z0-9]+)?)\b/i;

function isTabletDeviceName(name: string): boolean {
  return TABLET_DEVICE_NAME_RE.test(name);
}

/** Returns true for the mandatory first-party Outpost Mobile confirmation flow. */
export function isFirstPartyMobileConsent(consent: Pick<OAuthConsentResource, 'purpose' | 'registration_type' | 'client_id'>): boolean {
  return consent.purpose === 'api' && consent.registration_type === 'builtin' && consent.client_id === 'outpost-mobile';
}

/**
 * Validates the client redirect URL returned by POST /api/v1/oauth/consent/{id}.
 * Permits https:, http:, and Outpost's native mobile schemes (store + dev) while
 * rejecting script or data URIs (the backend enforces exact redirect-URI and loopback rules).
 */
export function validateCallbackRedirectURL(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('The authorization callback URL is invalid.');
  }
  if (!ALLOWED_CALLBACK_PROTOCOLS.has(parsed.protocol)) {
    throw new Error('The authorization callback URL uses an unsupported scheme.');
  }
  return parsed.href;
}

/** Returns a safe https:// URL string for optional client_uri links, or null. */
export function formatSafeClientURI(raw?: string): string | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname === '') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Computes trust-badge and publisher-label presentation for CIMD, DCR, and built-in clients. */
export function describeClientIdentity(consent: OAuthConsentResource): ClientIdentityPresentation {
  const displayName = consent.client_name.trim() || consent.display_name?.trim() || consent.redirect_host || consent.client_id;
  const verifiedOrigin = Boolean(consent.verified_origin && consent.metadata_origin?.trim());

  if (consent.registration_type === 'cimd') {
    if (verifiedOrigin) {
      return {
        badgeTone: 'verified',
        badgeLabel: 'Verified metadata origin',
        originText: consent.metadata_origin!.trim(),
        nameSourceLabel: 'Publisher-supplied name',
        displayName,
      };
    }
    return {
      badgeTone: 'unverified',
      badgeLabel: 'Self-reported (unverified)',
      originText: null,
      nameSourceLabel: null,
      displayName,
    };
  }
  if (consent.registration_type === 'dcr') {
    return {
      badgeTone: 'unverified',
      badgeLabel: 'Self-reported (unverified)',
      originText: null,
      nameSourceLabel: null,
      displayName,
    };
  }
  return {
    badgeTone: 'builtin',
    badgeLabel: consent.purpose === 'api' ? 'Built-in Outpost app' : 'Built-in MCP client',
    originText: verifiedOrigin ? consent.metadata_origin!.trim() : null,
    nameSourceLabel: null,
    displayName,
  };
}

/** Computes the page heading / tab title, keeping unverified DCR names out of the primary heading. */
export function consentPageTitle(consent: OAuthConsentResource, identity: ClientIdentityPresentation): string {
  if (consent.registration_type === 'dcr' || identity.badgeTone === 'unverified') {
    return 'Authorize an AI assistant';
  }
  return `Authorize ${identity.displayName}`;
}

/** Maps a backend MCP refusal reason into plain-English copy and optional recovery link. */
export function describeRefusal(reason: OAuthRefusalReason, isAdmin: boolean): RefusalPresentation {
  switch (reason) {
    case 'user_mcp_disabled':
      return {
        title: 'AI assistant access is off',
        heading: 'MCP is turned off for your Workspace',
        body: 'Turn on AI assistants (MCP) in Connected apps settings before authorizing this assistant. Once enabled, return here to choose permissions or cancel this request.',
        actionLink: { to: '/settings/connected-apps', label: 'Open Connected apps settings' },
        allowRecheck: true,
      };
    case 'admin_ceiling_empty':
      return {
        title: 'No MCP permissions allowed',
        heading: 'Your Instance Admin has not allowed any MCP permissions',
        body: 'All MCP App permissions are currently disabled in Admin settings, so this assistant cannot be granted access right now.',
        actionLink: isAdmin ? { to: '/admin/ai', label: 'Open Admin AI settings' } : null,
        allowRecheck: isAdmin,
      };
    case 'instance_mcp_disabled':
      return {
        title: 'MCP is disabled',
        heading: 'MCP is turned off on this Instance',
        body: 'An Instance Admin has disabled AI assistant access (MCP). Cancel this request or contact your Admin.',
        actionLink: isAdmin ? { to: '/admin/ai', label: 'Open Admin AI settings' } : null,
        allowRecheck: false,
      };
    case 'client_not_allowed':
      return {
        title: 'Client not allowed',
        heading: 'This client is not permitted by Instance policy',
        body: 'This client or its redirect host is no longer on the Instance allowlist. Cancel this request or ask your Admin to review the MCP allowlist.',
        actionLink: isAdmin ? { to: '/admin/ai', label: 'Open Admin AI settings' } : null,
        allowRecheck: false,
      };
  }
}

/**
 * Builds the initial client-side MCP consent draft from a GET /api/v1/oauth/consent/{id}
 * payload (all-unchecked for a fresh approval, or restoring saved selections after an
 * OIDC Step-up round-trip).
 */
export function initializeMCPConsentDraft(consent: OAuthConsentResource): MCPConsentDraft {
  const availableIDs = new Set((consent.sending_identities ?? []).map((identity) => identity.id));
  const savedIDs = consent.allowed_identity_ids ?? [];
  const validSavedIDs = savedIDs.filter((id) => availableIDs.has(id));
  const removedSavedCount = savedIDs.length - validSavedIDs.length;

  return {
    permissions: cloneMCPPermissions(consent.selected_permissions),
    displayName: (consent.display_name || consent.client_name || consent.redirect_host || '').trim(),
    identityMode: savedIDs.length > 0 ? 'selected' : 'any',
    selectedIdentityIDs: validSavedIDs,
    removedSavedCount,
  };
}

/** Validates MCP consent form selections and produces the POST decision body. */
export function validateMCPConsentSubmission(
  consent: OAuthConsentResource,
  draft: MCPConsentDraft,
): MCPConsentSubmissionValidation {
  const effective = intersectPermissions(consent.admin_ceiling, draft.permissions);
  if (isAllZeroPermissions(effective)) {
    return {
      error: 'Select at least one permission before allowing access.',
      field: 'permissions',
    };
  }
  if (effective.mail.send && draft.identityMode === 'selected' && draft.selectedIdentityIDs.length === 0) {
    return {
      error: 'Select at least one Allowed From address, or switch to Any Sending Identity.',
      field: 'identities',
    };
  }

  const trimmedName = draft.displayName.trim();
  return {
    body: {
      decision: 'allow',
      permissions: draft.permissions,
      allowed_identity_ids: effective.mail.send && draft.identityMode === 'selected'
        ? [...draft.selectedIdentityIDs]
        : [],
      display_name: trimmedName || undefined,
    },
  };
}

function defaultRedirect(url: string) {
  window.location.assign(url);
}

/** Standalone /oauth/consent route entrypoint wrapped in StepUpProvider. */
export function OAuthConsentPage({ user, approval }: { user: UserProfile; approval?: string }) {
  return (
    <StepUpProvider user={user}>
      <OAuthConsentLoader user={user} approval={approval} />
    </StepUpProvider>
  );
}

function OAuthConsentLoader({ user, approval }: { user: UserProfile; approval?: string }) {
  const queryClient = useQueryClient();
  const normalizedApproval = approval?.trim() ?? '';

  const consentQuery = useQuery({
    queryKey: oauthConsentQueryKey(normalizedApproval),
    enabled: normalizedApproval !== '',
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => requireData(
      await apiClient.GET('/api/v1/oauth/consent/{id}', {
        params: { path: { id: normalizedApproval } },
      }),
    ),
  });

  if (normalizedApproval === '') {
    return <ExpiredConsentState />;
  }

  if (consentQuery.isPending) {
    return (
      <Standalone title="Reviewing authorization request…" loading />
    );
  }

  if (consentQuery.isError) {
    const error = consentQuery.error;
    if (error instanceof APIError && error.status === 404) {
      return <ExpiredConsentState />;
    }
    return (
      <Standalone title="Could not load authorization request">
        <div className="oauth-consent" data-testid="oauth-consent-error">
          <p role="alert" className="inline-error">
            {error instanceof Error ? error.message : 'Unable to load this authorization request.'}
          </p>
          <div className="oauth-consent-actions">
            <Link to="/mail" className="secondary-button">Back to workspace</Link>
            <button
              type="button"
              className="primary-button"
              onClick={() => void consentQuery.refetch()}
            >
              Try again
            </button>
          </div>
        </div>
      </Standalone>
    );
  }

  const consent = consentQuery.data;
  const draftResetKey = `${normalizedApproval}:${consent.refusal_reason ?? 'ok'}:${consent.step_up_satisfied ? '1' : '0'}`;

  return (
    <OAuthConsentView
      key={draftResetKey}
      user={user}
      approval={normalizedApproval}
      consent={consent}
      onRefresh={() => {
        void queryClient.invalidateQueries({ queryKey: oauthConsentQueryKey(normalizedApproval) });
      }}
    />
  );
}

function ExpiredConsentState() {
  return (
    <Standalone title="Authorization request expired">
      <div className="oauth-consent" data-testid="oauth-consent-expired">
        <p>
          This authorization request is missing, expired, or has already been used. Return to the app and start sign-in again.
        </p>
        <div className="oauth-consent-actions">
          <Link to="/mail" className="primary-button">Back to workspace</Link>
        </div>
      </div>
    </Standalone>
  );
}

export function OAuthConsentView({
  user,
  approval,
  consent,
  onRefresh,
  onRedirect = defaultRedirect,
}: {
  user: UserProfile;
  approval: string;
  consent: OAuthConsentResource;
  onRefresh?: () => void;
  onRedirect?: (url: string) => void;
}) {
  const stepUp = useStepUp();
  const [draft, setDraft] = useState<MCPConsentDraft>(() => initializeMCPConsentDraft(consent));
  const [pendingAction, setPendingAction] = useState<'allow' | 'deny' | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [identityValidationError, setIdentityValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<Error | null>(null);

  const identity = describeClientIdentity(consent);
  const safeClientURI = formatSafeClientURI(consent.client_uri);
  const pending = pendingAction !== null;

  async function submitDecision(body: OAuthConsentDecisionInput, requireStepUpWrap: boolean) {
    const runPost = async () => {
      const result = requireData(
        await apiClient.POST('/api/v1/oauth/consent/{id}', {
          params: { path: { id: approval } },
          body,
        }),
      );
      onRedirect(validateCallbackRedirectURL(result.redirect_to));
    };

    if (requireStepUpWrap) {
      await stepUp(runPost);
    } else {
      await runPost();
    }
  }

  async function handleDeny() {
    if (pending) return;
    setPendingAction('deny');
    setValidationError(null);
    setIdentityValidationError(null);
    setSubmitError(null);
    try {
      await submitDecision({ decision: 'deny' }, false);
    } catch (error) {
      setSubmitError(error instanceof Error ? error : new Error('Could not cancel this authorization request.'));
      if (error instanceof APIError && error.status === 404) {
        onRefresh?.();
      }
    } finally {
      setPendingAction(null);
    }
  }

  async function handleAllowSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setValidationError(null);
    setIdentityValidationError(null);
    setSubmitError(null);

    if (consent.purpose === 'mcp') {
      const checked = validateMCPConsentSubmission(consent, draft);
      if (checked.error !== undefined) {
        if (checked.field === 'identities') {
          setIdentityValidationError(checked.error);
        } else {
          setValidationError(checked.error);
        }
        return;
      }

      setPendingAction('allow');
      try {
        await submitDecision(checked.body, true);
      } catch (error) {
        setSubmitError(error instanceof Error ? error : new Error('Could not authorize this assistant.'));
        if (
          error instanceof APIError &&
          (error.status === 404 || error.code === 'mcp_user_disabled' || error.code === 'mcp_admin_ceiling_empty' || error.code === 'mcp_disabled' || error.code === 'invalid_client' || error.code === 'invalid_redirect_uri')
        ) {
          onRefresh?.();
        }
      } finally {
        setPendingAction(null);
      }
      return;
    }

    // Native built-in Outpost app approval (purpose === 'api').
    setPendingAction('allow');
    try {
      await submitDecision({ decision: 'allow' }, consent.requires_step_up);
    } catch (error) {
      setSubmitError(error instanceof Error ? error : new Error('Could not authorize this app.'));
      if (error instanceof APIError && error.status === 404) {
        onRefresh?.();
      }
    } finally {
      setPendingAction(null);
    }
  }

  const accountDisplay = user.display_name?.trim() || user.email;

  // 1. MCP Refusal card (User MCP off, Admin ceiling empty, Instance MCP off, or Client disallowed).
  if (consent.purpose === 'mcp' && consent.refusal_reason) {
    const refusal = describeRefusal(consent.refusal_reason, user.is_admin);
    return (
      <Standalone title={refusal.title}>
        <div className="oauth-consent" data-testid="oauth-consent-refusal" data-reason={consent.refusal_reason}>
          <p className="oauth-account-line">
            Signed in as <strong>{accountDisplay}</strong>
            {user.display_name?.trim() ? ` (${user.email})` : ''}
          </p>

          <ClientIdentityCard
            consent={consent}
            identity={identity}
            safeClientURI={safeClientURI}
          />

          <section className="oauth-refusal-card" aria-labelledby="oauth-refusal-heading">
            <div className="oauth-refusal-head">
              <ShieldAlert size={18} aria-hidden="true" />
              <h2 id="oauth-refusal-heading">{refusal.heading}</h2>
            </div>
            <p>{refusal.body}</p>
            {refusal.actionLink && (
              <Link
                to={refusal.actionLink.to}
                target="_blank"
                rel="noopener noreferrer"
                className="oauth-refusal-link"
                data-testid="oauth-refusal-settings-link"
              >
                {refusal.actionLink.label}
              </Link>
            )}
          </section>

          <ActionError error={submitError} />

          <div className="oauth-consent-actions">
            {refusal.allowRecheck && onRefresh && (
              <button
                type="button"
                className="secondary-button"
                disabled={pending}
                data-testid="oauth-refusal-recheck"
                onClick={onRefresh}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Check again
              </button>
            )}
            <button
              type="button"
              className="primary-button"
              disabled={pending}
              data-testid="oauth-consent-cancel"
              onClick={() => void handleDeny()}
            >
              {pendingAction === 'deny' ? 'Canceling…' : 'Cancel'}
            </button>
          </div>
        </div>
      </Standalone>
    );
  }

  // 2a. First-party Outpost Mobile confirmation (never skipped; device name + Allow / Cancel).
  if (isFirstPartyMobileConsent(consent)) {
    const mobileDeviceName = consent.device_name?.trim() || 'Mobile device';
    const isTabletDevice = isTabletDeviceName(mobileDeviceName);
    const MobileDeviceIcon = isTabletDevice ? Tablet : Smartphone;
    return (
      <Standalone title="Sign in to Outpost Mobile">
        <div className="oauth-consent oauth-consent-mobile" data-testid="oauth-consent-mobile">
          <p className="oauth-account-line">
            Signed in as <strong>{accountDisplay}</strong>
            {user.display_name?.trim() ? ` (${user.email})` : ''}
          </p>

          <section className="oauth-mobile-card" aria-label="Mobile device details">
            <div className="oauth-identity-header">
              <span
                className="oauth-badge"
                data-tone="builtin"
                data-testid="oauth-identity-badge"
              >
                <ShieldCheck size={14} aria-hidden="true" />
                <span>{identity.badgeLabel}</span>
              </span>
            </div>

            <div className="oauth-mobile-device-row">
              <span
                className="oauth-mobile-device-icon"
                aria-hidden="true"
                data-device-form-factor={isTabletDevice ? 'tablet' : 'phone'}
              >
                <MobileDeviceIcon size={18} />
              </span>
              <div className="oauth-mobile-device-text">
                <span className="oauth-mobile-device-label">Device</span>
                <strong className="oauth-mobile-device-name" data-testid="oauth-mobile-device-name">
                  {mobileDeviceName}
                </strong>
              </div>
            </div>

            <p className="oauth-mobile-summary">
              Only allow this if you just started signing in from the Outpost app on this device. It stays signed in until you sign it out from Signed-in devices.
            </p>
          </section>

          <form
            className="oauth-consent-form"
            aria-label="Confirm Outpost Mobile sign-in"
            onSubmit={(event) => void handleAllowSubmit(event)}
          >
            <ActionError error={submitError} />
            <div className="oauth-consent-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={pending}
                data-testid="oauth-consent-cancel"
                onClick={() => void handleDeny()}
              >
                {pendingAction === 'deny' ? 'Canceling…' : 'Cancel'}
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={pending}
                data-testid="oauth-consent-allow"
              >
                {pendingAction === 'allow' ? 'Allowing…' : 'Allow'}
              </button>
            </div>
          </form>
        </div>
      </Standalone>
    );
  }

  // 2b. Other built-in native Outpost app consent (purpose === 'api', e.g. outpost-desktop).
  if (consent.purpose !== 'mcp') {
    return (
      <Standalone title={consentPageTitle(consent, identity)}>
        <div className="oauth-consent" data-testid="oauth-consent-native">
          <p className="oauth-account-line">
            Signed in as <strong>{accountDisplay}</strong>
            {user.display_name?.trim() ? ` (${user.email})` : ''}
          </p>

          <ClientIdentityCard
            consent={consent}
            identity={identity}
            safeClientURI={safeClientURI}
          />

          <section className="oauth-section" aria-labelledby="oauth-native-scopes-heading">
            <div className="oauth-section-head">
              <h2 id="oauth-native-scopes-heading">Requested permissions</h2>
              <p>Allow these permissions only if you just started sign-in from this app.</p>
            </div>
            <ul className="oauth-scope-list" data-testid="oauth-native-scopes">
              {consent.scopes.map((scope) => (
                <li key={scope.scope}>{scope.label}</li>
              ))}
            </ul>
          </section>

          {consent.requires_step_up && !consent.step_up_satisfied && (
            <div className="oauth-notice" data-tone="info" role="note" data-testid="oauth-step-up-note">
              <Info size={16} aria-hidden="true" />
              <div className="oauth-notice-body">
                <p>Admin access requires confirming your identity when you click Allow access.</p>
              </div>
            </div>
          )}

          <form className="oauth-consent-form" onSubmit={(event) => void handleAllowSubmit(event)}>
            <ActionError error={submitError} />
            <div className="oauth-consent-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={pending}
                data-testid="oauth-consent-cancel"
                onClick={() => void handleDeny()}
              >
                {pendingAction === 'deny' ? 'Denying…' : 'Deny access'}
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={pending}
                data-testid="oauth-consent-allow"
              >
                {pendingAction === 'allow' ? 'Authorizing…' : 'Allow access'}
              </button>
            </div>
          </form>
        </div>
      </Standalone>
    );
  }

  // 3. MCP Connection consent (CIMD, DCR, or built-in MCP client).
  const effectivePermissions = intersectPermissions(consent.admin_ceiling, draft.permissions);
  const showAllowedFromSelector = effectivePermissions.mail.send;

  return (
    <Standalone title={consentPageTitle(consent, identity)} wide>
      <div className="oauth-consent oauth-consent-wide" data-testid="oauth-consent-mcp">
        <p className="oauth-account-line">
          Signed in as <strong>{accountDisplay}</strong>
          {user.display_name?.trim() ? ` (${user.email})` : ''}
        </p>

        <ClientIdentityCard
          consent={consent}
          identity={identity}
          safeClientURI={safeClientURI}
        />

        <div className="oauth-notice" data-tone="info" role="note" data-testid="oauth-provider-sync-disclosure">
          <Info size={16} aria-hidden="true" />
          <div className="oauth-notice-body">
            <p>
              <strong>Provider-sync disclosure:</strong> Changes this assistant makes to synced Mail Accounts, Calendars,
              or Address Books may sync back to connected external providers (such as Google, iCloud, Fastmail, or
              CalDAV/CardDAV). Outbound email always waits in Mail Outbox for your approval.
            </p>
          </div>
        </div>

        <form
          className="oauth-consent-form"
          aria-label="Authorize MCP assistant"
          onSubmit={(event) => void handleAllowSubmit(event)}
        >
          <Field
            label="Connection name"
            name="display_name"
            maxLength={128}
            value={draft.displayName}
            disabled={pending}
            hint="Shown in User Settings → Connected apps so you can edit permissions or revoke access later."
            onChange={(event) => {
              const nextName = event.currentTarget.value;
              setDraft((current) => ({ ...current, displayName: nextName }));
            }}
          />

          <section className="oauth-section" aria-labelledby="oauth-permissions-heading">
            <div className="oauth-section-head">
              <h2 id="oauth-permissions-heading">Initial permissions</h2>
              <p>
                Every permission starts unchecked. Select only what this assistant needs — you can change permissions
                live anytime in Connected apps.
              </p>
            </div>

            <MCPPermissionMatrix
              value={draft.permissions}
              ceiling={consent.admin_ceiling}
              disabled={pending}
              showReadOnlyHelper
              showMailMutationWarning
              label="Initial MCP permissions by App and tier"
              onChange={(nextPermissions) => {
                setDraft((current) => ({ ...current, permissions: nextPermissions }));
                setValidationError(null);
              }}
            />

            {validationError && (
              <p role="alert" className="inline-error" data-testid="oauth-permissions-error">
                {validationError}
              </p>
            )}
          </section>

          {showAllowedFromSelector && (
            <ConsentSendingIdentitySelector
              sendingIdentities={consent.sending_identities ?? []}
              mode={draft.identityMode}
              selectedIDs={draft.selectedIdentityIDs}
              removedSavedCount={draft.removedSavedCount}
              disabled={pending}
              validationError={identityValidationError}
              onModeChange={(nextMode) => {
                setDraft((current) => ({ ...current, identityMode: nextMode }));
                setIdentityValidationError(null);
              }}
              onToggleID={(identityID, checked) => {
                setDraft((current) => {
                  const nextIDs = checked
                    ? [...new Set([...current.selectedIdentityIDs, identityID])]
                    : current.selectedIdentityIDs.filter((id) => id !== identityID);
                  return { ...current, selectedIdentityIDs: nextIDs };
                });
                setIdentityValidationError(null);
              }}
            />
          )}

          {consent.requires_step_up && (
            consent.step_up_satisfied ? (
              <div className="oauth-notice" data-tone="ok" role="status" data-testid="oauth-step-up-satisfied">
                <CheckCircle2 size={16} aria-hidden="true" />
                <div className="oauth-notice-body">
                  <p>Identity recently verified — ready to authorize this assistant.</p>
                </div>
              </div>
            ) : (
              <div className="oauth-notice" data-tone="info" role="note" data-testid="oauth-step-up-note">
                <Info size={16} aria-hidden="true" />
                <div className="oauth-notice-body">
                  <p>
                    <strong>Step-up Re-authentication required:</strong> You’ll confirm your identity when you click
                    Allow access. Your selected permissions stay saved during verification.
                  </p>
                </div>
              </div>
            )
          )}

          <ActionError error={submitError} />

          <div className="oauth-consent-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={pending}
              data-testid="oauth-consent-cancel"
              onClick={() => void handleDeny()}
            >
              {pendingAction === 'deny' ? 'Canceling…' : 'Cancel'}
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={pending}
              data-testid="oauth-consent-allow"
            >
              {pendingAction === 'allow' ? 'Authorizing…' : 'Allow access'}
            </button>
          </div>
        </form>
      </div>
    </Standalone>
  );
}

function ClientIdentityCard({
  consent,
  identity,
  safeClientURI,
}: {
  consent: OAuthConsentResource;
  identity: ClientIdentityPresentation;
  safeClientURI: string | null;
}) {
  const BadgeIcon = identity.badgeTone === 'verified'
    ? ShieldCheck
    : identity.badgeTone === 'unverified'
      ? ShieldQuestion
      : ShieldCheck;

  return (
    <section className="oauth-identity-card" aria-label="Client details" data-testid="oauth-consent-identity">
      <div className="oauth-identity-header">
        <span
          className="oauth-badge"
          data-tone={identity.badgeTone}
          data-testid="oauth-identity-badge"
        >
          <BadgeIcon size={14} aria-hidden="true" />
          <span>{identity.badgeLabel}</span>
        </span>
        {identity.nameSourceLabel && (
          <span className="oauth-name-source" data-testid="oauth-name-source">
            {identity.nameSourceLabel}
          </span>
        )}
      </div>

      <dl className="oauth-meta-list">
        <div className="oauth-meta-row">
          <dt>App name</dt>
          <dd data-testid="oauth-client-name">
            {identity.displayName}
            {identity.badgeTone === 'verified' && (
              <span className="oauth-meta-sub">Supplied by the publisher’s metadata document.</span>
            )}
            {identity.badgeTone === 'unverified' && (
              <span className="oauth-meta-sub">Self-reported by the client (unverified).</span>
            )}
          </dd>
        </div>

        {identity.originText && (
          <div className="oauth-meta-row">
            <dt>Verified origin</dt>
            <dd data-testid="oauth-metadata-origin">
              <code>{identity.originText}</code>
            </dd>
          </div>
        )}

        <div className="oauth-meta-row">
          <dt>Redirect host</dt>
          <dd data-testid="oauth-redirect-host">
            <code>{consent.redirect_host || consent.redirect_uri}</code>
            {consent.redirect_uri && consent.redirect_uri !== consent.redirect_host && (
              <span className="oauth-meta-sub">
                <code>{consent.redirect_uri}</code>
              </span>
            )}
          </dd>
        </div>

        {safeClientURI && (
          <div className="oauth-meta-row">
            <dt>Website</dt>
            <dd>
              <a href={safeClientURI} target="_blank" rel="noopener noreferrer">
                {safeClientURI}
              </a>
            </dd>
          </div>
        )}
      </dl>

      {consent.redirect_loopback && (
        <div className="oauth-notice" data-tone="warn" role="note" data-testid="oauth-loopback-caution">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="oauth-notice-body">
            <p>
              <strong>Local loopback redirect:</strong> After approval, your browser sends the sign-in code to a local
              port on this device (<code>{consent.redirect_host}</code>). Only approve if you just started this sign-in
              from an app or CLI running on your machine.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

function ConsentSendingIdentitySelector({
  sendingIdentities,
  mode,
  selectedIDs,
  removedSavedCount,
  disabled,
  validationError,
  onModeChange,
  onToggleID,
}: {
  sendingIdentities: readonly MCPSendingIdentity[];
  mode: IdentityRestrictionMode;
  selectedIDs: readonly string[];
  removedSavedCount: number;
  disabled: boolean;
  validationError: string | null;
  onModeChange: (next: IdentityRestrictionMode) => void;
  onToggleID: (identityID: string, checked: boolean) => void;
}) {
  const idPrefix = useId();
  const radioName = `${idPrefix}-from-mode`;
  const anyID = `${idPrefix}-any`;
  const selectedID = `${idPrefix}-selected`;
  const hasIdentities = sendingIdentities.length > 0;

  return (
    <div className="oauth-identity-selector" data-testid="mcp-sending-identity-selector">
      <fieldset className="oauth-identity-fieldset" disabled={disabled}>
        <legend>Allowed From addresses</legend>
        <div className="oauth-identity-modes">
          <label className="oauth-identity-option" htmlFor={anyID}>
            <input
              id={anyID}
              type="radio"
              name={radioName}
              value="any"
              checked={mode === 'any'}
              data-testid="mcp-identities-any"
              onChange={() => onModeChange('any')}
            />
            <span>Any Sending Identity</span>
          </label>
          <label className="oauth-identity-option" htmlFor={selectedID}>
            <input
              id={selectedID}
              type="radio"
              name={radioName}
              value="selected"
              checked={mode === 'selected'}
              disabled={disabled || (!hasIdentities && mode !== 'selected')}
              data-testid="mcp-identities-selected"
              onChange={() => onModeChange('selected')}
            />
            <span>Only selected Sending Identities</span>
          </label>
        </div>

        {removedSavedCount > 0 && mode === 'selected' && (
          <p className="muted" role="note" data-testid="mcp-identities-removed-note">
            {selectedIDs.length === 0
              ? 'Previously selected From address is no longer available. Choose an active Sending Identity or switch to Any Sending Identity.'
              : `${removedSavedCount} previously selected From ${removedSavedCount === 1 ? 'address was' : 'addresses were'} removed.`}
          </p>
        )}

        {!hasIdentities && (
          <p className="muted" data-testid="mcp-identities-empty">
            No Sending Identities configured yet. Add a Mail Account in Settings → Mail to restrict From addresses.
          </p>
        )}

        {hasIdentities && mode === 'selected' && (
          <div className="oauth-identity-list" data-testid="mcp-identities-list">
            {sendingIdentities.map((identity) => {
              const checkboxID = `${idPrefix}-sid-${identity.id}`;
              const checked = selectedIDs.includes(identity.id);
              return (
                <label key={identity.id} className="oauth-identity-option" htmlFor={checkboxID}>
                  <input
                    id={checkboxID}
                    type="checkbox"
                    checked={checked}
                    data-testid={`mcp-identity-${identity.id}`}
                    onChange={(event) => onToggleID(identity.id, event.currentTarget.checked)}
                  />
                  <span>
                    {identity.display_name ? (
                      <>
                        <strong>{identity.display_name}</strong>{' '}
                        <span className="oauth-identity-email">&lt;{identity.email}&gt;</span>
                      </>
                    ) : (
                      <span className="oauth-identity-email">{identity.email}</span>
                    )}
                    {identity.is_primary && <span className="muted"> (Primary)</span>}
                  </span>
                </label>
              );
            })}
          </div>
        )}

        {validationError && (
          <p role="alert" className="inline-error" data-testid="oauth-identities-error">
            {validationError}
          </p>
        )}
      </fieldset>

      <p className="oauth-outbox-note">
        <Mail size={14} aria-hidden="true" />
        <span>
          Every email created by Send tools is held in Mail Outbox until you review and click Approve &amp; Send in Outpost.
        </span>
      </p>
    </div>
  );
}
