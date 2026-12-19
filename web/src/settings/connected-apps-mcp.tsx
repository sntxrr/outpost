import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Copy, Info, Plus, X } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { ActionError, Field, SelectField, SubmitButton, useAction } from '../account/controls';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { RelativeTime } from '../components/ui/relative-time';
import { SwitchRow } from '../components/ui/switch-row';
import { showToast } from '../components/ui/toast';
import { MCPPermissionMatrix } from '../mcp/permission-matrix';
import {
  cloneMCPPermissions,
  emptyMCPPermissions,
  hasMutedPermissions,
  summarizePermissions,
  type MCPPermissions,
} from '../mcp/permissions';
import {
  buildMCPQuickSetupSnippets,
  resolveMCPEndpointURL,
  type MCPQuickSetupClientID,
} from '../mcp/setup-snippets';
import { useSettingsNativeSheet } from './native-sheet';
import { userMCPKey } from '../mcp/query-keys';
import { securityActivityKey } from './activity';
import './connected-apps.css';

export { userMCPKey };

export type UserMCPResource = components['schemas']['UserMCPResource'];
export type UserMCPCredential = components['schemas']['UserMCPCredential'];
export type MCPSendingIdentity = components['schemas']['MCPSendingIdentity'];
export type MCPTokenExpiry = components['schemas']['CreateMCPAccessTokenInput']['expiry'];
export type CreatedMCPToken = components['schemas']['CreateMCPTokenOutputBody'];

const userMCPPath = '/api/v1/me/mcp' as const;
const userMCPDisablePath = '/api/v1/me/mcp/disable' as const;
const userMCPTokensPath = '/api/v1/me/mcp/tokens' as const;
const userMCPTokenByIDPath = '/api/v1/me/mcp/tokens/{id}' as const;
const userMCPConnectionByIDPath = '/api/v1/me/mcp/connections/{id}' as const;

export const MCP_RECONNECT_NOTE = 'Reconnect your assistant, or start a new chat, to see newly allowed tools.';

export const MCP_TOKEN_EXPIRY_OPTIONS: readonly { value: MCPTokenExpiry; label: string }[] = [
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: '365d', label: '365 days' },
  { value: 'none', label: 'No expiration' },
] as const;

type IdentityRestrictionMode = 'any' | 'selected';

export type CreateMCPTokenDraft = {
  label: string;
  expiry: MCPTokenExpiry;
  permissions: MCPPermissions;
  identityMode: IdentityRestrictionMode;
  selectedIdentityIDs: string[];
};

export function createInitialTokenDraft(): CreateMCPTokenDraft {
  return {
    label: '',
    expiry: '90d',
    permissions: emptyMCPPermissions(),
    identityMode: 'any',
    selectedIdentityIDs: [],
  };
}

/**
 * Formats OAuth redirect host and original verified domain or claimed name for
 * auditability on unified credential rows.
 */
export function formatOAuthOriginParts(item: UserMCPCredential): string[] {
  if (item.kind !== 'connection') return [];
  const parts: string[] = [];
  if (item.redirect_host) {
    parts.push(`Redirect: ${item.redirect_host}`);
  }
  const clientName = (item.client_name ?? '').trim();
  const displayName = item.name.trim();
  const origin = (item.metadata_origin ?? '').trim();
  const renamed = Boolean(clientName && displayName !== clientName);

  if (renamed) {
    if (origin) {
      parts.push(`Originally ${clientName} (${origin})`);
    } else if (item.registration_type === 'dcr') {
      parts.push(`Claimed name: ${clientName}`);
    } else {
      parts.push(`Originally ${clientName}`);
    }
  } else if (origin) {
    parts.push(`Verified domain: ${origin}`);
  }
  return parts;
}

export function summarizeAllowedIdentities(
  allowedIDs: readonly string[],
  identities: readonly MCPSendingIdentity[],
): string | null {
  if (allowedIDs.length === 0) return null;
  const byID = new Map(identities.map((id) => [id.id, id]));
  const matched = allowedIDs.map((id) => byID.get(id)?.email).filter((email): email is string => Boolean(email));
  const removed = allowedIDs.length - matched.length;
  if (matched.length === 0) {
    return 'From: removed address (sending blocked)';
  }
  const base = matched.length <= 2 ? `From: ${matched.join(', ')}` : `From: ${matched[0]} +${matched.length - 1} more`;
  return removed > 0 ? `${base} (+${removed} removed)` : base;
}

export type EditPermissionsPatchResult =
  | { error: string; body?: undefined }
  | { error?: undefined; body: { permissions: MCPPermissions; allowed_identity_ids?: string[] } };

/**
 * Builds the PATCH body for editing permissions on an MCP Connection or MCP
 * Access Token. Omits `allowed_identity_ids` unless the User explicitly changed
 * the From-address restriction, so stale/removed Sending Identity IDs are never
 * silently widened to `[]` (Any Sending Identity).
 */
export function buildEditPermissionsPatch({
  permissions,
  identitiesDirty,
  showMailSendSelector,
  identityMode,
  selectedIDs,
}: {
  permissions: MCPPermissions;
  identitiesDirty: boolean;
  showMailSendSelector: boolean;
  identityMode: IdentityRestrictionMode;
  selectedIDs: readonly string[];
}): EditPermissionsPatchResult {
  if (!identitiesDirty) {
    return { body: { permissions } };
  }
  if (showMailSendSelector && identityMode === 'selected' && selectedIDs.length === 0) {
    return { error: 'Select at least one Sending Identity or choose Any Sending Identity.' };
  }
  return {
    body: {
      permissions,
      allowed_identity_ids: identityMode === 'selected' ? [...selectedIDs] : [],
    },
  };
}

/**
 * Native `<dialog>` modal following modern-web-guidance:
 * - No `role="dialog"`, no `aria-modal`, no manual focus trap or Esc listener.
 * - Uses `showModal()` and `closedby="closerequest"`.
 * - Re-opens if Chromium dismisses a busy dialog on a second Esc press so React
 *   state never desyncs while a save is in flight.
 * - Restores focus to the triggering control on unmount.
 * - Always closed BEFORE invoking `useStepUp()` so StepUpPrompt is never inert.
 */
function MCPNativeDialog({
  title,
  testID,
  size = 'default',
  busy = false,
  initialFocusRef,
  close,
  children,
}: {
  title: string;
  testID: string;
  size?: 'default' | 'wide';
  busy?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  close: () => void;
  children: ReactNode;
}) {
  const titleID = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(false);
  const sheet = useSettingsNativeSheet({
    open: true,
    dialogRef,
    busy,
    onDismiss: () => {
      if (!busy) close();
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    const returnFocusTo =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const el = dialogRef.current;
    if (el) {
      el.setAttribute('closedby', 'closerequest');
      const focusTarget =
        initialFocusRef?.current
        ?? el.querySelector<HTMLElement>(
          '.mcp-modal-body button:not(:disabled), .mcp-modal-body input:not(:disabled), .mcp-modal-body select:not(:disabled), .mcp-modal-actions button:not(:disabled)',
        );
      if (focusTarget) {
        focusTarget.setAttribute('autofocus', '');
      }
      if (!el.open && typeof el.showModal === 'function') {
        el.showModal();
      }
    }
    return () => {
      mountedRef.current = false;
      if (el && el.open && typeof el.close === 'function') {
        el.close();
      }
      if (returnFocusTo && returnFocusTo.isConnected && document.activeElement === document.body) {
        returnFocusTo.focus();
      }
    };
  }, [initialFocusRef]);

  return (
    <dialog
      ref={sheet.ref}
      className={sheet.sheetClass ? `mcp-modal-dialog ${sheet.sheetClass}` : 'mcp-modal-dialog'}
      data-size={size === 'wide' ? 'wide' : undefined}
      aria-labelledby={titleID}
      data-testid={testID}
      onPointerDown={sheet.onPointerDown}
      onPointerUp={sheet.onPointerUp}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (!mountedRef.current || event.currentTarget.open) return;
        if (busy) {
          if (typeof event.currentTarget.showModal === 'function') {
            event.currentTarget.showModal();
          }
          return;
        }
        close();
      }}
    >
      {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" />}
      <div className="mcp-modal-head">
        <h2 id={titleID}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close dialog"
          disabled={busy}
          onClick={() => {
            if (!busy) close();
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

/** Accessible inline copy button with sibling role="status" live region. */
function InlineCopyButton({
  text,
  ariaLabel,
  buttonText = 'Copy',
  testID,
}: {
  text: string;
  ariaLabel: string;
  buttonText?: string;
  testID?: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [statusMessage, setStatusMessage] = useState('');
  const lastMessageRef = useRef('');
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  async function handleCopy() {
    window.clearTimeout(timerRef.current);
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
    setState(ok ? 'copied' : 'failed');
    let nextMessage = ok ? 'Copied' : 'Copy failed';
    if (nextMessage === lastMessageRef.current) {
      nextMessage += '\u00A0';
    }
    lastMessageRef.current = nextMessage;
    setStatusMessage(nextMessage);
    timerRef.current = window.setTimeout(() => {
      setState('idle');
      setStatusMessage('');
    }, 2000);
  }

  return (
    <span className="mcp-copy-control">
      <button
        type="button"
        className="mcp-copy-button"
        aria-label={ariaLabel}
        data-testid={testID}
        data-copied={state === 'copied' ? '' : undefined}
        data-failed={state === 'failed' ? '' : undefined}
        onClick={() => void handleCopy()}
      >
        {state === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span>{buttonText}</span>
      </button>
      <span className="mcp-copy-status" role="status">
        {statusMessage}
      </span>
    </span>
  );
}

/**
 * Inline Mail: Send "Allowed From addresses" Sending Identity selector plus
 * one-line Outbox-approval reminder.
 */
export function MCPSendingIdentitySelector({
  sendingIdentities,
  mode,
  selectedIDs,
  removedSavedCount = 0,
  disabled = false,
  validationError,
  onModeChange,
  onToggleID,
}: {
  sendingIdentities: readonly MCPSendingIdentity[];
  mode: IdentityRestrictionMode;
  selectedIDs: readonly string[];
  removedSavedCount?: number;
  disabled?: boolean;
  validationError?: string | null;
  onModeChange: (next: IdentityRestrictionMode) => void;
  onToggleID: (identityID: string, checked: boolean) => void;
}) {
  const radioName = useId();
  const hasIdentities = sendingIdentities.length > 0;

  return (
    <div className="mcp-identity-selector" data-testid="mcp-sending-identity-selector">
      <fieldset className="mcp-identity-fieldset" disabled={disabled}>
        <legend>Allowed From addresses</legend>
        <div className="mcp-identity-modes">
          <label className="mcp-identity-radio">
            <input
              type="radio"
              name={radioName}
              value="any"
              checked={mode === 'any'}
              data-testid="mcp-identities-any"
              onChange={() => onModeChange('any')}
            />
            <span>Any Sending Identity</span>
          </label>
          <label className="mcp-identity-radio">
            <input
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
              ? 'Previously allowed From address was removed. Sending stays blocked until you pick an active Sending Identity or switch to Any Sending Identity.'
              : `${removedSavedCount} previously allowed From ${removedSavedCount === 1 ? 'address was' : 'addresses were'} removed.`}
          </p>
        )}

        {!hasIdentities && (
          <p className="muted" data-testid="mcp-identities-empty">
            No Sending Identities configured yet. Add a Mail Account in Settings → Mail to restrict From addresses.
          </p>
        )}

        {hasIdentities && mode === 'selected' && (
          <ul className="mcp-identity-list" data-testid="mcp-identities-list">
            {sendingIdentities.map((identity) => {
              const checked = selectedIDs.includes(identity.id);
              return (
                <li key={identity.id}>
                  <label className="mcp-identity-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      data-testid={`mcp-identity-${identity.id}`}
                      onChange={(event) => onToggleID(identity.id, event.currentTarget.checked)}
                    />
                    <span>
                      {identity.display_name ? (
                        <>
                          <strong>{identity.display_name}</strong>{' '}
                          <span className="mcp-identity-email">&lt;{identity.email}&gt;</span>
                        </>
                      ) : (
                        <span className="mcp-identity-email">{identity.email}</span>
                      )}
                      {identity.is_primary && <span className="muted"> (Primary)</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        {validationError && (
          <p role="alert" className="inline-error">
            {validationError}
          </p>
        )}
      </fieldset>

      <p className="mcp-outbox-reminder" data-testid="mcp-outbox-reminder">
        <Info size={14} aria-hidden="true" />
        <span>
          Assistant emails never send automatically — they wait in Mail Outbox for your explicit approval.
        </span>
      </p>
    </div>
  );
}

export function UserMCPDisableDialog({
  activeConnections,
  activeAccessTokens,
  countsStale = false,
  onConfirm,
  close,
}: {
  activeConnections: number;
  activeAccessTokens: number;
  countsStale?: boolean;
  onConfirm: () => void;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <MCPNativeDialog
      title="Turn off AI assistants (MCP)?"
      testID="user-mcp-disable-dialog"
      initialFocusRef={cancelRef}
      close={close}
    >
      <div className="mcp-modal-body">
        <p>
          Turning MCP off permanently revokes and deletes all of your MCP Connections, MCP Access Tokens, and pending
          authorizations. <strong>Turning MCP back on restores nothing</strong> — you will need to reconnect assistants
          and create new access tokens.
        </p>
        <div className="mcp-modal-stats" data-testid="user-mcp-disable-counts">
          <span>
            <strong>Active MCP Connections:</strong> {activeConnections.toLocaleString()}
          </span>
          <span>
            <strong>Active MCP Access Tokens:</strong> {activeAccessTokens.toLocaleString()}
          </span>
        </div>
        {countsStale && (
          <p className="muted" role="note" data-testid="user-mcp-stale-counts-note">
            Could not refresh live counts from the server; the numbers above are from when this page loaded.
          </p>
        )}
        <p className="muted">
          Emails already waiting for approval in Mail Outbox stay there for your manual review.
        </p>
      </div>
      <div className="mcp-modal-actions">
        <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          data-tone="danger"
          data-testid="user-mcp-disable-confirm"
          onClick={onConfirm}
        >
          Turn off MCP
        </button>
      </div>
    </MCPNativeDialog>
  );
}

export function EditMCPPermissionsDialog({
  item,
  adminCeiling,
  sendingIdentities,
  onSave,
  close,
  pending,
  error,
}: {
  item: UserMCPCredential;
  adminCeiling: MCPPermissions;
  sendingIdentities: readonly MCPSendingIdentity[];
  onSave: (body: { permissions: MCPPermissions; allowed_identity_ids?: string[] }) => void;
  close: () => void;
  pending: boolean;
  error: Error | null;
}) {
  const validIdentitySet = useMemo(() => new Set(sendingIdentities.map((id) => id.id)), [sendingIdentities]);
  const savedIDs = item.allowed_identity_ids ?? [];
  const initialSelectedIDs = useMemo(
    () => savedIDs.filter((id) => validIdentitySet.has(id)),
    [savedIDs, validIdentitySet],
  );
  const removedSavedCount = savedIDs.length - initialSelectedIDs.length;

  const [draftPerms, setDraftPerms] = useState<MCPPermissions>(() => cloneMCPPermissions(item.permissions));
  const [identityMode, setIdentityMode] = useState<IdentityRestrictionMode>(() =>
    savedIDs.length > 0 ? 'selected' : 'any',
  );
  const [selectedIDs, setSelectedIDs] = useState<string[]>(() => initialSelectedIDs);
  const [identitiesDirty, setIdentitiesDirty] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const showMailSendSelector = Boolean(draftPerms.mail.send && adminCeiling.mail.send);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch = buildEditPermissionsPatch({
      permissions: draftPerms,
      identitiesDirty,
      showMailSendSelector,
      identityMode,
      selectedIDs,
    });
    if (patch.error !== undefined) {
      setLocalError(patch.error);
      return;
    }
    setLocalError(null);
    onSave(patch.body);
  }

  return (
    <MCPNativeDialog
      title={`Edit permissions — ${item.name}`}
      testID="mcp-edit-permissions-dialog"
      size="wide"
      busy={pending}
      close={close}
    >
      <form className="mcp-modal-form" aria-label={`Edit permissions for ${item.name}`} onSubmit={handleSubmit}>
        <div className="mcp-modal-body">
          <p className="muted" data-testid="mcp-edit-permissions-help">
            Removed permissions take effect on the next <code>/mcp</code> request without disconnecting or
            re-authorizing this {item.kind === 'connection' ? 'assistant' : 'token'}. Outpost notifies assistants
            that listen for live tool updates when permissions change; other assistants may need you to reconnect or
            start a new chat to see newly allowed tools.
          </p>

          <MCPPermissionMatrix
            value={draftPerms}
            onChange={(next) => {
              setLocalError(null);
              setDraftPerms(next);
            }}
            ceiling={adminCeiling}
            disabled={pending}
            showReadOnlyHelper
            showMailMutationWarning
            label={`Permissions for ${item.name}`}
            testID="mcp-edit-matrix"
          />

          {showMailSendSelector && (
            <MCPSendingIdentitySelector
              sendingIdentities={sendingIdentities}
              mode={identityMode}
              selectedIDs={selectedIDs}
              removedSavedCount={identitiesDirty ? 0 : removedSavedCount}
              disabled={pending}
              validationError={localError}
              onModeChange={(nextMode) => {
                setLocalError(null);
                setIdentitiesDirty(true);
                setIdentityMode(nextMode);
              }}
              onToggleID={(identityID, checked) => {
                setLocalError(null);
                setIdentitiesDirty(true);
                setSelectedIDs((prev) =>
                  checked ? [...prev, identityID] : prev.filter((existing) => existing !== identityID),
                );
              }}
            />
          )}

          <ActionError error={error} />
        </div>

        <div className="mcp-modal-actions">
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>
            Cancel
          </button>
          <SubmitButton pending={pending}>Save changes</SubmitButton>
        </div>
      </form>
    </MCPNativeDialog>
  );
}

export function RenameMCPCredentialDialog({
  item,
  onSave,
  close,
  pending,
  error,
}: {
  item: UserMCPCredential;
  onSave: (name: string) => void;
  close: () => void;
  pending: boolean;
  error: Error | null;
}) {
  const [name, setName] = useState(item.name);
  const [localError, setLocalError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setLocalError('Enter a name.');
      return;
    }
    setLocalError(null);
    onSave(trimmed);
  }

  return (
    <MCPNativeDialog
      title={item.kind === 'connection' ? 'Rename MCP Connection' : 'Rename MCP Access Token'}
      testID="mcp-rename-dialog"
      busy={pending}
      initialFocusRef={inputRef}
      close={close}
    >
      <form className="mcp-modal-form" aria-label={`Rename ${item.name}`} onSubmit={handleSubmit}>
        <div className="mcp-modal-body">
          <Field
            ref={inputRef}
            label="Name"
            name="mcp_name"
            value={name}
            maxLength={128}
            required
            disabled={pending}
            onChange={(event) => {
              setLocalError(null);
              setName(event.currentTarget.value);
            }}
          />
          {localError && (
            <p role="alert" className="inline-error">
              {localError}
            </p>
          )}
          <ActionError error={error} />
        </div>
        <div className="mcp-modal-actions">
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>
            Cancel
          </button>
          <SubmitButton pending={pending}>Save</SubmitButton>
        </div>
      </form>
    </MCPNativeDialog>
  );
}

export function RevokeMCPCredentialDialog({
  item,
  onConfirm,
  close,
  pending,
  error,
}: {
  item: UserMCPCredential;
  onConfirm: () => void;
  close: () => void;
  pending: boolean;
  error: Error | null;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <MCPNativeDialog
      title={`Revoke ${item.name}?`}
      testID="mcp-revoke-dialog"
      busy={pending}
      initialFocusRef={cancelRef}
      close={close}
    >
      <div className="mcp-modal-body">
        <p>
          <strong>{item.name}</strong> will lose access to your Workspace immediately.
        </p>
        <p className="muted">
          Emails already waiting for approval in Mail Outbox stay there for your manual review.
        </p>
        <ActionError error={error} />
      </div>
      <div className="mcp-modal-actions">
        <button ref={cancelRef} type="button" className="secondary-button" disabled={pending} onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          data-tone="danger"
          disabled={pending}
          aria-busy={pending || undefined}
          data-testid="mcp-revoke-confirm"
          onClick={onConfirm}
        >
          {pending ? 'Revoking…' : 'Revoke'}
        </button>
      </div>
    </MCPNativeDialog>
  );
}

export function CreateMCPTokenDialog({
  draft,
  adminCeiling,
  sendingIdentities,
  onDraftChange,
  onSubmit,
  close,
  pending,
  error,
}: {
  draft: CreateMCPTokenDraft;
  adminCeiling: MCPPermissions;
  sendingIdentities: readonly MCPSendingIdentity[];
  onDraftChange: (next: CreateMCPTokenDraft) => void;
  onSubmit: (payload: {
    label: string;
    expiry: MCPTokenExpiry;
    permissions: MCPPermissions;
    allowed_identity_ids: string[];
  }) => void;
  close: () => void;
  pending: boolean;
  error: Error | null;
}) {
  const labelRef = useRef<HTMLInputElement>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [identityError, setIdentityError] = useState<string | null>(null);

  const showMailSendSelector = Boolean(draft.permissions.mail.send && adminCeiling.mail.send);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = draft.label.trim();
    if (!label) {
      setLocalError('Enter a name for this access token.');
      return;
    }
    if (showMailSendSelector && draft.identityMode === 'selected' && draft.selectedIdentityIDs.length === 0) {
      setIdentityError('Select at least one Sending Identity or choose Any Sending Identity.');
      return;
    }
    setLocalError(null);
    setIdentityError(null);
    onSubmit({
      label,
      expiry: draft.expiry,
      permissions: draft.permissions,
      allowed_identity_ids: draft.identityMode === 'selected' ? draft.selectedIdentityIDs : [],
    });
  }

  return (
    <MCPNativeDialog
      title="Create MCP access token"
      testID="mcp-create-token-dialog"
      size="wide"
      busy={pending}
      initialFocusRef={labelRef}
      close={close}
    >
      <form className="mcp-modal-form" aria-label="Create MCP access token" onSubmit={handleSubmit}>
        <div className="mcp-modal-body">
          <p className="muted">
            Create a scoped <code>/mcp</code>-only Bearer token (<code>op_mcp_…</code>) for headless or CLI agents.
            The secret is shown once after creation.
          </p>

          <div className="mcp-modal-field-grid">
            <Field
              ref={labelRef}
              label="Token name"
              name="mcp_token_label"
              placeholder="e.g. Hermes Agent on Mac Mini"
              value={draft.label}
              maxLength={128}
              required
              disabled={pending}
              onChange={(event) => {
                setLocalError(null);
                onDraftChange({ ...draft, label: event.currentTarget.value });
              }}
            />
            <SelectField
              label="Expiration"
              name="mcp_token_expiry"
              value={draft.expiry}
              disabled={pending}
              onChange={(event) => {
                onDraftChange({ ...draft, expiry: event.currentTarget.value as MCPTokenExpiry });
              }}
            >
              {MCP_TOKEN_EXPIRY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </SelectField>
          </div>

          {localError && (
            <p role="alert" className="inline-error">
              {localError}
            </p>
          )}

          <MCPPermissionMatrix
            value={draft.permissions}
            onChange={(next) => {
              setIdentityError(null);
              onDraftChange({ ...draft, permissions: next });
            }}
            ceiling={adminCeiling}
            disabled={pending}
            showReadOnlyHelper
            showMailMutationWarning
            label="Initial permissions for new MCP access token"
            testID="mcp-create-matrix"
          />

          {showMailSendSelector && (
            <MCPSendingIdentitySelector
              sendingIdentities={sendingIdentities}
              mode={draft.identityMode}
              selectedIDs={draft.selectedIdentityIDs}
              disabled={pending}
              validationError={identityError}
              onModeChange={(nextMode) => {
                setIdentityError(null);
                onDraftChange({ ...draft, identityMode: nextMode });
              }}
              onToggleID={(identityID, checked) => {
                setIdentityError(null);
                const nextIDs = checked
                  ? [...draft.selectedIdentityIDs, identityID]
                  : draft.selectedIdentityIDs.filter((existing) => existing !== identityID);
                onDraftChange({ ...draft, selectedIdentityIDs: nextIDs });
              }}
            />
          )}

          <ActionError error={error} />
        </div>

        <div className="mcp-modal-actions">
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>
            Cancel
          </button>
          <SubmitButton pending={pending}>Create token</SubmitButton>
        </div>
      </form>
    </MCPNativeDialog>
  );
}

export function MCPTokenCreatedDialog({
  created,
  close,
}: {
  created: CreatedMCPToken;
  close: () => void;
}) {
  const doneRef = useRef<HTMLButtonElement>(null);
  return (
    <MCPNativeDialog
      title="Access token created"
      testID="mcp-token-created-dialog"
      initialFocusRef={doneRef}
      close={close}
    >
      <div className="mcp-modal-body">
        <div className="secret-result" data-testid="mcp-token-secret-result">
          <p>
            Copy this MCP Access Token for <strong>{created.label}</strong> now. It is shown only once and cannot be
            viewed again.
          </p>
          <CopyValue label="New MCP Access Token" value={created.token} />
        </div>
      </div>
      <div className="mcp-modal-actions">
        <button ref={doneRef} type="button" className="primary-button" data-testid="mcp-token-created-done" onClick={close}>
          Done
        </button>
      </div>
    </MCPNativeDialog>
  );
}

export function MCPQuickSetup({
  endpointURL,
  hasCredentials,
}: {
  endpointURL: string;
  hasCredentials: boolean;
}) {
  const idPrefix = useId();
  const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const resolvedURL = useMemo(
    () => resolveMCPEndpointURL(endpointURL, fallbackOrigin),
    [endpointURL, fallbackOrigin],
  );
  const clients = useMemo(() => buildMCPQuickSetupSnippets(resolvedURL), [resolvedURL]);

  const [selectedClient, setSelectedClient] = useState<MCPQuickSetupClientID>('claude-ai');
  const [open, setOpen] = useState<boolean>(() => !hasCredentials);
  const prevHasCredentialsRef = useRef(hasCredentials);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (prevHasCredentialsRef.current !== hasCredentials) {
      prevHasCredentialsRef.current = hasCredentials;
      setOpen(!hasCredentials);
    }
  }, [hasCredentials]);

  function selectTab(nextID: MCPQuickSetupClientID, focusTab = false) {
    setSelectedClient(nextID);
    const el = tabRefs.current[nextID];
    if (el) {
      if (focusTab) el.focus();
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % clients.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + clients.length) % clients.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = clients.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      selectTab(clients[nextIndex]!.id, true);
    }
  }

  return (
    <details
      className="mcp-setup-disclosure"
      open={open}
      data-testid="mcp-quick-setup"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary>Quick setup</summary>
      <div className="mcp-setup-body">
        <div className="mcp-endpoint-box" data-testid="mcp-endpoint-box">
          <span className="mcp-endpoint-label">MCP endpoint URL</span>
          <div className="mcp-endpoint-row">
            <code className="mcp-endpoint-url" data-testid="mcp-endpoint-url">
              {resolvedURL}
            </code>
            <InlineCopyButton
              text={resolvedURL}
              ariaLabel="Copy MCP endpoint URL"
              testID="mcp-copy-endpoint"
            />
          </div>
        </div>

        <div className="mcp-setup-tabs" data-testid="mcp-setup-tabs">
          <div
            className="mcp-setup-tablist"
            role="tablist"
            aria-label="AI assistant setup snippets"
          >
            {clients.map((client, index) => {
              const isSelected = client.id === selectedClient;
              const tabID = `${idPrefix}-tab-${client.id}`;
              return (
                <button
                  key={client.id}
                  ref={(node) => {
                    tabRefs.current[client.id] = node;
                  }}
                  id={tabID}
                  type="button"
                  role="tab"
                  className="mcp-setup-tab"
                  aria-selected={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  data-testid={`mcp-setup-tab-${client.id}`}
                  onClick={() => selectTab(client.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                >
                  {client.label}
                </button>
              );
            })}
          </div>

          {clients.map((client) => {
            const isSelected = client.id === selectedClient;
            const tabID = `${idPrefix}-tab-${client.id}`;
            return (
              <div
                key={client.id}
                role="tabpanel"
                aria-labelledby={tabID}
                hidden={!isSelected}
                data-testid={`mcp-setup-panel-${client.id}`}
              >
                <div className="mcp-setup-panel-body">
                  <div className="mcp-setup-panel-meta">
                    <span className="mcp-badge">{client.authLabel}</span>
                    <InlineCopyButton
                      text={client.snippet}
                      ariaLabel={`Copy ${client.label} snippet`}
                      testID={`mcp-copy-snippet-${client.id}`}
                    />
                  </div>
                  <p className="mcp-setup-panel-instructions">{client.instructions}</p>
                  <div className="mcp-snippet-wrap">
                    <span className="mcp-snippet-label">{client.snippetLabel}</span>
                    <pre
                      className="mcp-snippet-pre"
                      role="region"
                      aria-label={client.snippetLabel}
                      tabIndex={0}
                      data-testid={`mcp-snippet-code-${client.id}`}
                    >
                      <code>{client.snippet}</code>
                    </pre>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </details>
  );
}

function MCPCredentialRow({
  item,
  adminCeiling,
  sendingIdentities,
  disabled,
  onEditPermissions,
  onRename,
  onRevoke,
}: {
  item: UserMCPCredential;
  adminCeiling: MCPPermissions;
  sendingIdentities: readonly MCPSendingIdentity[];
  disabled: boolean;
  onEditPermissions: () => void;
  onRename: () => void;
  onRevoke: () => void;
}) {
  const isMuted = item.muted_by_admin || hasMutedPermissions(adminCeiling, item.permissions);
  const originParts = formatOAuthOriginParts(item);
  const permSummary = summarizePermissions(item.permissions, adminCeiling);
  const identitySummary =
    item.effective_permissions.mail.send || (item.permissions.mail.send && adminCeiling.mail.send)
      ? summarizeAllowedIdentities(item.allowed_identity_ids ?? [], sendingIdentities)
      : null;

  return (
    <li
      className="account-list-item mcp-credential-item"
      data-testid="mcp-credential-row"
      data-kind={item.kind}
      data-credential-id={item.id}
    >
      <div className="mcp-credential-row">
        <div className="mcp-credential-info">
          <div className="mcp-credential-title">
            <strong>{item.name}</strong>
            <span className="mcp-badge" data-kind={item.kind === 'connection' ? 'oauth' : 'token'}>
              {item.kind === 'connection' ? 'OAuth' : 'Access token'}
            </span>
            {item.expired && (
              <span className="mcp-badge" data-tone="err">
                Expired
              </span>
            )}
            {isMuted && (
              <span className="mcp-badge" data-tone="warn" data-testid="mcp-muted-indicator">
                <AlertTriangle size={12} aria-hidden="true" />
                Some permissions disabled by Admin
              </span>
            )}
          </div>

          {originParts.length > 0 && (
            <p className="mcp-credential-origin" data-testid="mcp-credential-origin">
              {originParts.join(' · ')}
            </p>
          )}

          <p className="mcp-credential-summary" data-testid="mcp-credential-summary">
            {permSummary}
            {identitySummary ? ` · ${identitySummary}` : ''}
          </p>

          <p className="mcp-credential-timestamps" data-testid="mcp-credential-timestamps">
            Created <RelativeTime value={item.created_at} midSentence />
            {' · '}
            {item.kind === 'connection' ? (
              item.reconnect_by ? (
                <>
                  {item.expired ? 'Expired' : 'Reconnect by'} <RelativeTime value={item.reconnect_by} midSentence />
                </>
              ) : (
                'No reconnect deadline'
              )
            ) : item.expires_at ? (
              <>
                {item.expired ? 'Expired' : 'Expires'} <RelativeTime value={item.expires_at} midSentence />
              </>
            ) : (
              'No expiration'
            )}
            {' · '}
            {item.last_used_at ? (
              <>
                Last used <RelativeTime value={item.last_used_at} midSentence />
              </>
            ) : (
              'Never used'
            )}
          </p>
        </div>

        <div className="mcp-credential-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={disabled}
            aria-label={`Edit permissions for ${item.name}`}
            data-testid="mcp-edit-permissions"
            onClick={onEditPermissions}
          >
            Edit permissions
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={disabled}
            aria-label={`Rename ${item.name}`}
            data-testid="mcp-rename-credential"
            onClick={onRename}
          >
            Rename
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={disabled}
            aria-label={`Revoke ${item.name}`}
            data-testid="mcp-revoke-credential"
            onClick={onRevoke}
          >
            Revoke
          </button>
        </div>
      </div>
    </li>
  );
}

export function MCPPermissionUpdatedNotice({
  name,
  onDismiss,
}: {
  name: string;
  onDismiss?: () => void;
}) {
  return (
    <div className="mcp-user-notice" role="status" data-testid="mcp-permissions-updated-note">
      <Info size={16} aria-hidden="true" />
      <p>
        <strong>Updated permissions for {name}.</strong> {MCP_RECONNECT_NOTE}
      </p>
      {onDismiss && (
        <button
          type="button"
          className="icon-button"
          aria-label="Dismiss permission update notice"
          data-testid="mcp-permissions-updated-dismiss"
          onClick={onDismiss}
        >
          <X size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function UserMCPSectionContent({
  userID,
  resource,
  onResourceUpdated,
  refreshLiveResource,
}: {
  userID: string;
  resource: UserMCPResource;
  onResourceUpdated: (next: UserMCPResource) => void;
  refreshLiveResource: () => Promise<UserMCPResource>;
}) {
  const queryClient = useQueryClient();
  const stepUp = useStepUp();

  const toggleAction = useAction();
  const editAction = useAction();
  const renameAction = useAction();
  const revokeAction = useAction();
  const createAction = useAction();

  const [loadingDisableDialog, setLoadingDisableDialog] = useState(false);
  const [disableDialog, setDisableDialog] = useState<{
    activeConnections: number;
    activeAccessTokens: number;
    stale: boolean;
  } | null>(null);

  const [editingItem, setEditingItem] = useState<UserMCPCredential | null>(null);
  const [renamingItem, setRenamingItem] = useState<UserMCPCredential | null>(null);
  const [revokingItem, setRevokingItem] = useState<UserMCPCredential | null>(null);
  const [permissionEditedName, setPermissionEditedName] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<CreateMCPTokenDraft>(() => createInitialTokenDraft());
  const [createdToken, setCreatedToken] = useState<CreatedMCPToken | null>(null);

  const refreshAll = async () => {
    await queryClient.invalidateQueries({ queryKey: userMCPKey(userID) });
    await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
  };

  async function handleToggleWorkspaceMCP(nextEnabled: boolean) {
    toggleAction.clearError();
    if (nextEnabled) {
      void toggleAction.run(async () => {
        let updated: UserMCPResource | undefined;
        await stepUp(async () => {
          updated = requireData(await apiClient.PATCH(userMCPPath, { body: { enabled: true } }));
        });
        if (!updated) return;
        onResourceUpdated(updated);
        await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
        showToast({ message: 'AI assistants (MCP) turned on' });
      });
      return;
    }

    setLoadingDisableDialog(true);
    try {
      const latest = await refreshLiveResource();
      setDisableDialog({
        activeConnections: latest.active_connections,
        activeAccessTokens: latest.active_access_tokens,
        stale: false,
      });
    } catch {
      setDisableDialog({
        activeConnections: resource.active_connections,
        activeAccessTokens: resource.active_access_tokens,
        stale: true,
      });
    } finally {
      setLoadingDisableDialog(false);
    }
  }

  function handleConfirmDisableMCP() {
    // Close native top-layer <dialog> BEFORE invoking useStepUp() so StepUpPrompt is never occluded or inert.
    setDisableDialog(null);
    toggleAction.clearError();
    void toggleAction.run(async () => {
      let updated: UserMCPResource | undefined;
      await stepUp(async () => {
        const res = requireData(await apiClient.POST(userMCPDisablePath, { body: { confirm: true } }));
        updated = res.mcp;
      });
      if (!updated) return;
      setPermissionEditedName(null);
      onResourceUpdated(updated);
      await queryClient.invalidateQueries({ queryKey: securityActivityKey(userID) });
      showToast({ message: 'AI assistants (MCP) turned off' });
    });
  }

  function handleSavePermissions(
    item: UserMCPCredential,
    body: { permissions: MCPPermissions; allowed_identity_ids?: string[] },
  ) {
    // Close native top-layer <dialog> BEFORE invoking useStepUp() so StepUpPrompt is never occluded or inert
    // when widening permissions or the Sending Identity allowlist requires fresh Step-up Re-authentication.
    setEditingItem(null);
    editAction.clearError();
    void editAction.run(async () => {
      let saved = false;
      try {
        await stepUp(async () => {
          if (item.kind === 'connection') {
            requireData(
              await apiClient.PATCH(userMCPConnectionByIDPath, {
                params: { path: { id: item.id } },
                body,
              }),
            );
          } else {
            requireData(
              await apiClient.PATCH(userMCPTokenByIDPath, {
                params: { path: { id: item.id } },
                body,
              }),
            );
          }
          saved = true;
        });
      } catch (err) {
        setEditingItem(item);
        throw err;
      }
      if (!saved) {
        // User cancelled Step-up Re-authentication; restore the dialog.
        setEditingItem(item);
        return;
      }
      await refreshAll();
      setPermissionEditedName(item.name);
      showToast({ message: `Updated permissions for ${item.name}` });
    });
  }

  function handleSaveRename(item: UserMCPCredential, nextName: string) {
    void renameAction.run(async () => {
      if (item.kind === 'connection') {
        requireData(
          await apiClient.PATCH(userMCPConnectionByIDPath, {
            params: { path: { id: item.id } },
            body: { display_name: nextName },
          }),
        );
      } else {
        requireData(
          await apiClient.PATCH(userMCPTokenByIDPath, {
            params: { path: { id: item.id } },
            body: { label: nextName },
          }),
        );
      }
      await refreshAll();
      setRenamingItem(null);
      showToast({ message: `Renamed to ${nextName}` });
    });
  }

  function handleConfirmRevoke(item: UserMCPCredential) {
    void revokeAction.run(async () => {
      if (item.kind === 'connection') {
        checkResponse(await apiClient.DELETE(userMCPConnectionByIDPath, { params: { path: { id: item.id } } }));
      } else {
        checkResponse(await apiClient.DELETE(userMCPTokenByIDPath, { params: { path: { id: item.id } } }));
      }
      await refreshAll();
      setRevokingItem(null);
      showToast({ message: `Revoked ${item.name}` });
    });
  }

  function handleCreateTokenSubmit(payload: {
    label: string;
    expiry: MCPTokenExpiry;
    permissions: MCPPermissions;
    allowed_identity_ids: string[];
  }) {
    // Close native top-layer <dialog> BEFORE invoking useStepUp() so StepUpPrompt is never occluded or inert.
    setCreateOpen(false);
    createAction.clearError();
    void createAction.run(async () => {
      let created: CreatedMCPToken | undefined;
      try {
        await stepUp(async () => {
          created = requireData(
            await apiClient.POST(userMCPTokensPath, {
              body: payload,
            }),
          );
        });
      } catch (err) {
        // Re-open dialog with draft preserved so the User can see the error and adjust inputs.
        setCreateOpen(true);
        throw err;
      }

      if (!created) {
        // User cancelled Step-up Re-authentication; restore the dialog with their draft intact.
        setCreateOpen(true);
        return;
      }

      setCreateDraft(createInitialTokenDraft());
      setCreatedToken(created);
      await refreshAll();
    });
  }

  const items = resource.items ?? [];
  const hasCredentials = items.length > 0;
  const anyRowActionPending =
    toggleAction.pending || editAction.pending || renameAction.pending || revokeAction.pending || createAction.pending;

  return (
    <section
      id="ai-assistants"
      className="settings-group mcp-user-section"
      aria-labelledby="ai-assistants-title"
      data-testid="user-mcp-settings"
    >
      <div className="settings-group-header">
        <h2 id="ai-assistants-title">AI assistants (MCP)</h2>
      </div>
      <p className="muted">
        Connect external AI assistants to your Workspace over the Model Context Protocol (MCP) with per-assistant
        permissions. Removed permissions take effect immediately; some assistants need a reconnect or a new chat to
        see newly allowed tools.
      </p>

      <div className="mcp-user-toggle-wrap" data-testid="user-mcp-toggle-wrap">
        <SwitchRow
          label="Let AI assistants connect to my Workspace"
          description={
            resource.enabled
              ? 'Enabled. You choose what each connected assistant or access token can read or change.'
              : 'Off by default. Turning this on lets you authorize OAuth assistants and create scoped access tokens.'
          }
          checked={resource.enabled}
          disabled={toggleAction.pending || loadingDisableDialog}
          busy={toggleAction.pending || loadingDisableDialog}
          onChange={(next) => void handleToggleWorkspaceMCP(next)}
        />
      </div>

      <ActionError error={toggleAction.error} />

      {resource.enabled && (
        <div className="mcp-user-body" data-testid="user-mcp-enabled-body">
          {resource.admin_ceiling_empty && (
            <div className="mcp-user-notice" data-tone="warn" role="note" data-testid="user-mcp-empty-ceiling">
              <AlertTriangle size={16} aria-hidden="true" />
              <p>
                <strong>No permissions are currently enabled by an Admin.</strong> Connected assistants will not see any
                Workspace tools until an Admin allows at least one App and tier.
              </p>
            </div>
          )}

          {permissionEditedName !== null && (
            <MCPPermissionUpdatedNotice
              name={permissionEditedName}
              onDismiss={() => setPermissionEditedName(null)}
            />
          )}

          <div className="mcp-user-list-header">
            <h3>Connected assistants &amp; access tokens</h3>
            {resource.access_tokens_enabled && (
              <button
                type="button"
                className="secondary-button"
                disabled={anyRowActionPending}
                data-testid="mcp-create-token-btn"
                onClick={() => {
                  createAction.clearError();
                  setCreateDraft(createInitialTokenDraft());
                  setCreateOpen(true);
                }}
              >
                <Plus size={15} aria-hidden="true" />
                Create access token
              </button>
            )}
          </div>

          {!resource.access_tokens_enabled && (
            <p className="muted" data-testid="mcp-access-tokens-disabled-note">
              Static MCP Access Tokens are currently disabled by an Admin. OAuth MCP Connections can still be managed
              here.
            </p>
          )}

          {hasCredentials ? (
            <ul className="account-list" data-testid="mcp-credential-list">
              {items.map((item) => (
                <MCPCredentialRow
                  key={item.id}
                  item={item}
                  adminCeiling={resource.admin_ceiling}
                  sendingIdentities={resource.sending_identities ?? []}
                  disabled={anyRowActionPending}
                  onEditPermissions={() => {
                    editAction.clearError();
                    setEditingItem(item);
                  }}
                  onRename={() => {
                    renameAction.clearError();
                    setRenamingItem(item);
                  }}
                  onRevoke={() => {
                    revokeAction.clearError();
                    setRevokingItem(item);
                  }}
                />
              ))}
            </ul>
          ) : (
            <p className="muted" data-testid="mcp-empty-list">
              No AI assistants or access tokens connected yet.
            </p>
          )}

          <MCPQuickSetup endpointURL={resource.endpoint_url} hasCredentials={hasCredentials} />
        </div>
      )}

      {disableDialog && (
        <UserMCPDisableDialog
          activeConnections={disableDialog.activeConnections}
          activeAccessTokens={disableDialog.activeAccessTokens}
          countsStale={disableDialog.stale}
          onConfirm={handleConfirmDisableMCP}
          close={() => setDisableDialog(null)}
        />
      )}

      {editingItem && (
        <EditMCPPermissionsDialog
          key={editingItem.id}
          item={editingItem}
          adminCeiling={resource.admin_ceiling}
          sendingIdentities={resource.sending_identities ?? []}
          pending={editAction.pending}
          error={editAction.error}
          onSave={(body) => handleSavePermissions(editingItem, body)}
          close={() => {
            if (!editAction.pending) {
              editAction.clearError();
              setEditingItem(null);
            }
          }}
        />
      )}

      {renamingItem && (
        <RenameMCPCredentialDialog
          key={renamingItem.id}
          item={renamingItem}
          pending={renameAction.pending}
          error={renameAction.error}
          onSave={(name) => handleSaveRename(renamingItem, name)}
          close={() => {
            if (!renameAction.pending) {
              renameAction.clearError();
              setRenamingItem(null);
            }
          }}
        />
      )}

      {revokingItem && (
        <RevokeMCPCredentialDialog
          key={revokingItem.id}
          item={revokingItem}
          pending={revokeAction.pending}
          error={revokeAction.error}
          onConfirm={() => handleConfirmRevoke(revokingItem)}
          close={() => {
            if (!revokeAction.pending) {
              revokeAction.clearError();
              setRevokingItem(null);
            }
          }}
        />
      )}

      {createOpen && (
        <CreateMCPTokenDialog
          draft={createDraft}
          adminCeiling={resource.admin_ceiling}
          sendingIdentities={resource.sending_identities ?? []}
          pending={createAction.pending}
          error={createAction.error}
          onDraftChange={setCreateDraft}
          onSubmit={handleCreateTokenSubmit}
          close={() => {
            if (!createAction.pending) {
              createAction.clearError();
              setCreateOpen(false);
            }
          }}
        />
      )}

      {createdToken && (
        <MCPTokenCreatedDialog
          created={createdToken}
          close={() => setCreatedToken(null)}
        />
      )}
    </section>
  );
}

/**
 * Section 1 of User Settings -> Connected apps. Completely hidden while
 * Instance MCP is turned off.
 */
export function UserMCPSection({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const queryKey = userMCPKey(userID);

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(userMCPPath, { signal })),
  });

  if (!query.data?.instance_enabled) {
    return null;
  }

  return (
    <UserMCPSectionContent
      userID={userID}
      resource={query.data}
      onResourceUpdated={(next) => {
        queryClient.setQueryData(queryKey, next);
      }}
      refreshLiveResource={async () => {
        const latest = requireData(await apiClient.GET(userMCPPath));
        queryClient.setQueryData(queryKey, latest);
        return latest;
      }}
    />
  );
}
