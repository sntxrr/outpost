import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bot, Info, Lock, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActionError, SelectField, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { showToast } from '../components/ui/toast';
import { useSettingsNativeSheet } from '../settings/native-sheet';
import { MCPPermissionMatrix } from '../mcp/permission-matrix';
import {
  cloneMCPPermissions,
  hasAnyPermittedRead,
  isAllZeroPermissions,
  permissionsEqual,
  readOnlyMCPPermissions,
  type MCPActiveCounts,
  type MCPAdminPatch,
  type MCPAdminResource,
  type MCPPermissions,
  type MCPRegistrationMode,
} from '../mcp/permissions';
import { StatusCard } from './status-card';

const adminMCPPath = '/api/v1/admin/ai/mcp' as const;
const adminMCPDisablePath = '/api/v1/admin/ai/mcp/disable' as const;
const adminMCPPurgePath = '/api/v1/admin/ai/mcp/purge' as const;
const adminMCPDisableTokensPath = '/api/v1/admin/ai/mcp/access-tokens/disable' as const;

const LOCK_TEXT = 'Managed by config';

const DEFAULT_HTTPS_WARNING_MESSAGE =
  'OUTPOST_PUBLIC_URL uses https:// without direct TLS or OUTPOST_TRUSTED_PROXIES configured. Configure OUTPOST_TRUSTED_PROXIES (and forward X-Forwarded-Proto: https) or direct TLS so /mcp and MCP OAuth token requests are not rejected.';

const identifierInputProps = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  spellCheck: false,
} as const;

export type MCPRegistrationDraft = {
  cimdMode: MCPRegistrationMode;
  dcrMode: MCPRegistrationMode;
  cimdAllowlist: string[];
  redirectHostAllowlist: string[];
  restoreDefaultCIMD: boolean;
  restoreDefaultRedirect: boolean;
};

function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

export function isMCPFieldLocked(
  resource: MCPAdminResource,
  field: 'enabled' | 'allow_mail_send' | 'max_tier',
): boolean {
  return Boolean(resource.provenance[field]?.locked || resource.managed_fields?.includes(field));
}

export function formatMaxTierLabel(maxTier: string): string {
  switch (maxTier.trim().toLowerCase()) {
    case 'none':
      return 'None';
    case 'read':
      return 'Read';
    case 'write':
      return 'Write';
    case 'delete':
      return 'Delete';
    case 'send':
      return 'Send';
    default:
      return 'No cap';
  }
}

export function formatMCPCountsSummary(counts: MCPActiveCounts): string {
  return [
    pluralize(counts.active_connections, 'active connection', 'active connections'),
    pluralize(counts.active_access_tokens, 'access token', 'access tokens'),
    pluralize(counts.enabled_users, 'User enabled', 'Users enabled'),
  ].join(' · ');
}

export function createMCPRegistrationDraft(resource: MCPAdminResource): MCPRegistrationDraft {
  return {
    cimdMode: resource.cimd_mode,
    dcrMode: resource.dcr_mode,
    cimdAllowlist: [...(resource.cimd_allowlist ?? [])],
    redirectHostAllowlist: [...(resource.redirect_host_allowlist ?? [])],
    restoreDefaultCIMD: false,
    restoreDefaultRedirect: false,
  };
}

export function buildMCPRegistrationPatch(
  resource: MCPAdminResource,
  draft: MCPRegistrationDraft,
): MCPAdminPatch | null {
  const patch: MCPAdminPatch = {};
  const serverCIMD = resource.cimd_allowlist ?? [];
  const serverRedirect = resource.redirect_host_allowlist ?? [];

  if (draft.cimdMode !== resource.cimd_mode) {
    patch.cimd_mode = draft.cimdMode;
  }
  if (draft.dcrMode !== resource.dcr_mode) {
    patch.dcr_mode = draft.dcrMode;
  }

  if (draft.restoreDefaultCIMD) {
    patch.restore_default_cimd_allowlist = true;
  } else if (!stringListsEqual(draft.cimdAllowlist, serverCIMD)) {
    patch.cimd_allowlist = [...draft.cimdAllowlist];
  }

  if (draft.restoreDefaultRedirect) {
    patch.restore_default_redirect_host_allowlist = true;
  } else if (!stringListsEqual(draft.redirectHostAllowlist, serverRedirect)) {
    patch.redirect_host_allowlist = [...draft.redirectHostAllowlist];
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

export function hasMCPRegistrationChanges(
  resource: MCPAdminResource,
  draft: MCPRegistrationDraft,
): boolean {
  return buildMCPRegistrationPatch(resource, draft) !== null;
}

function ceilingSignature(resource: MCPAdminResource): string {
  return JSON.stringify([resource.ceiling, resource.max_tier, resource.provenance]);
}

function registrationSignature(resource: MCPAdminResource): string {
  return JSON.stringify([
    resource.cimd_mode,
    resource.dcr_mode,
    resource.cimd_allowlist ?? [],
    resource.redirect_host_allowlist ?? [],
  ]);
}

function MCPLockBadge({ testID = 'mcp-config-lock-badge' }: { testID?: string }) {
  return (
    <span className="admin-ai-lock-badge" data-testid={testID}>
      <Lock size={12} aria-hidden="true" />
      {LOCK_TEXT}
    </span>
  );
}

/**
 * Native `<dialog>` confirmation modal following modern-web-guidance:
 * - No `role="dialog"`, no `aria-modal`, no manual focus trap or Esc listener.
 * - Focuses the safe Cancel action via `autofocus` before `showModal()`.
 * - Always closed BEFORE calling `useStepUp()` so StepUpPrompt is never inert.
 */
function MCPModalDialog({
  title,
  testID,
  initialFocusRef,
  close,
  children,
  footer,
}: {
  title: string;
  testID: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  close: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const titleID = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(false);
  const sheet = useSettingsNativeSheet({
    open: true,
    dialogRef,
    onDismiss: close,
  });

  useEffect(() => {
    mountedRef.current = true;
    const el = dialogRef.current;
    if (el) {
      el.setAttribute('closedby', 'closerequest');
      if (initialFocusRef?.current) {
        initialFocusRef.current.setAttribute('autofocus', '');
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
    };
  }, [initialFocusRef]);

  return (
    <dialog
      ref={sheet.ref}
      className={sheet.sheetClass ? `admin-ai-dialog ${sheet.sheetClass}` : 'admin-ai-dialog'}
      aria-labelledby={titleID}
      data-testid={testID}
      onPointerDown={sheet.onPointerDown}
      onPointerUp={sheet.onPointerUp}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (!mountedRef.current || event.currentTarget.open) return;
        close();
      }}
    >
      {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" data-testid={`${testID}-handle`} />}
      <div className="admin-ai-dialog-head">
        <h2 id={titleID}>{title}</h2>
        <button type="button" className="icon-button" aria-label="Close dialog" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="admin-ai-dialog-body">{children}</div>
      <div className="admin-ai-dialog-actions">{footer}</div>
    </dialog>
  );
}

export function DisableMCPConfirmDialog({
  counts,
  countsStale = false,
  onConfirm,
  close,
}: {
  counts: MCPActiveCounts;
  countsStale?: boolean;
  onConfirm: () => void;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <MCPModalDialog
      title="Turn off Instance MCP?"
      testID="admin-mcp-disable-dialog"
      initialFocusRef={cancelRef}
      close={close}
      footer={
        <>
          <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-tone="danger"
            data-testid="admin-mcp-disable-confirm"
            onClick={onConfirm}
          >
            Turn off MCP
          </button>
        </>
      }
    >
      <p>
        Turning MCP off hides <code>/mcp</code> and OAuth discovery and permanently revokes and deletes all MCP
        Connections, MCP Access Tokens, pending OAuth approvals/codes, and User MCP opt-ins on this Instance.
      </p>
      <div className="admin-ai-dialog-stats" data-testid="admin-mcp-disable-counts">
        <span>
          <strong>Active MCP Connections:</strong> {counts.active_connections.toLocaleString()}
        </span>
        <span>
          <strong>Active MCP Access Tokens:</strong> {counts.active_access_tokens.toLocaleString()}
        </span>
        <span>
          <strong>Affected Users:</strong> {counts.affected_users.toLocaleString()}
        </span>
      </div>
      {countsStale && (
        <p className="muted" role="note" data-testid="admin-mcp-stale-counts-note">
          Could not refresh live counts from the server; the numbers above are from when this page loaded.
        </p>
      )}
      <p className="muted">
        Emails already waiting for approval in Mail Outbox stay there for manual User review.
      </p>
    </MCPModalDialog>
  );
}

export function DisableAccessTokensConfirmDialog({
  activeAccessTokens,
  countsStale = false,
  onConfirm,
  close,
}: {
  activeAccessTokens: number;
  countsStale?: boolean;
  onConfirm: () => void;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <MCPModalDialog
      title="Turn off MCP Access Tokens?"
      testID="admin-mcp-disable-tokens-dialog"
      initialFocusRef={cancelRef}
      close={close}
      footer={
        <>
          <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-tone="danger"
            data-testid="admin-mcp-disable-tokens-confirm"
            onClick={onConfirm}
          >
            Turn off access tokens
          </button>
        </>
      }
    >
      <p>
        Turning off MCP Access Tokens immediately revokes and deletes every active static token (
        <code>op_mcp_…</code>) on this Instance and prevents Users from creating new ones. OAuth MCP Connections are
        unaffected.
      </p>
      <div className="admin-ai-dialog-stats" data-testid="admin-mcp-disable-tokens-count">
        <span>
          <strong>Active MCP Access Tokens:</strong> {activeAccessTokens.toLocaleString()}
        </span>
      </div>
      {countsStale && (
        <p className="muted" role="note" data-testid="admin-mcp-stale-counts-note">
          Could not refresh live counts from the server; the number above is from when this page loaded.
        </p>
      )}
    </MCPModalDialog>
  );
}

export function PurgeMCPConfirmDialog({
  counts,
  countsStale = false,
  onConfirm,
  close,
}: {
  counts: MCPActiveCounts;
  countsStale?: boolean;
  onConfirm: () => void;
  close: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <MCPModalDialog
      title="Purge stored MCP credentials?"
      testID="admin-mcp-purge-dialog"
      initialFocusRef={cancelRef}
      close={close}
      footer={
        <>
          <button ref={cancelRef} type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-tone="danger"
            data-testid="admin-mcp-purge-confirm"
            onClick={onConfirm}
          >
            Purge credentials
          </button>
        </>
      }
    >
      <p>
        MCP is currently hidden by config, leaving stored credentials intact. Purging permanently deletes all hidden
        MCP Connections, MCP Access Tokens, pending OAuth approvals/codes, and User MCP opt-ins.
      </p>
      <div className="admin-ai-dialog-stats" data-testid="admin-mcp-purge-counts">
        <span>
          <strong>Stored MCP Connections:</strong> {counts.active_connections.toLocaleString()}
        </span>
        <span>
          <strong>Stored MCP Access Tokens:</strong> {counts.active_access_tokens.toLocaleString()}
        </span>
        <span>
          <strong>Affected Users:</strong> {counts.affected_users.toLocaleString()}
        </span>
      </div>
      {countsStale && (
        <p className="muted" role="note" data-testid="admin-mcp-stale-counts-note">
          Could not refresh live counts from the server; the numbers above are from when this page loaded.
        </p>
      )}
    </MCPModalDialog>
  );
}

export function MCPHTTPSProxyWarningBanner({ message }: { message?: string }) {
  return (
    <div className="admin-ai-notice" data-tone="warn" role="note" data-testid="admin-mcp-https-warning">
      <AlertTriangle size={16} aria-hidden="true" />
      <div className="admin-ai-notice-body">
        <p>
          <strong>HTTPS reverse-proxy check:</strong> {message || DEFAULT_HTTPS_WARNING_MESSAGE}
        </p>
      </div>
    </div>
  );
}

export function MCPAllowlistEditor({
  title,
  hint,
  entries,
  defaultEntries,
  placeholder,
  inputLabel,
  disabled,
  testID,
  onChange,
  onRestoreDefaults,
}: {
  title: string;
  hint: string;
  entries: string[];
  defaultEntries: string[];
  placeholder: string;
  inputLabel: string;
  disabled: boolean;
  testID: string;
  onChange: (next: string[]) => void;
  onRestoreDefaults: () => void;
}) {
  const inputID = useId();
  const [inputValue, setInputValue] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const atDefaults = stringListsEqual(entries, defaultEntries);

  function handleAdd() {
    const trimmed = inputValue.trim();
    if (!trimmed) return;
    if (entries.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      setLocalError(`“${trimmed}” is already in this list.`);
      return;
    }
    setLocalError(null);
    onChange([...entries, trimmed]);
    setInputValue('');
  }

  function handleRemove(index: number) {
    setLocalError(null);
    onChange(entries.filter((_, i) => i !== index));
  }

  return (
    <div className="admin-mcp-allowlist" data-testid={testID}>
      <div className="admin-mcp-allowlist-head">
        <div className="admin-ai-subhead">
          <h4>{title}</h4>
          <p>{hint}</p>
        </div>
        <button
          type="button"
          className="admin-quiet-button"
          disabled={disabled || atDefaults}
          data-testid={`${testID}-restore`}
          onClick={() => {
            setLocalError(null);
            onRestoreDefaults();
          }}
        >
          <RotateCcw size={13} aria-hidden="true" />
          Restore defaults
        </button>
      </div>

      {entries.length === 0 ? (
        <p className="admin-mcp-allowlist-empty" data-testid={`${testID}-empty`}>
          No entries configured.
        </p>
      ) : (
        <ul className="admin-mcp-allowlist-items" data-testid={`${testID}-list`}>
          {entries.map((entry, index) => (
            <li key={`${entry}-${index}`} className="admin-mcp-allowlist-item">
              <code>{entry}</code>
              <button
                type="button"
                className="icon-button admin-mcp-remove-btn"
                disabled={disabled}
                aria-label={`Remove ${entry} from ${title}`}
                data-testid={`${testID}-remove-${index}`}
                onClick={() => handleRemove(index)}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="admin-mcp-allowlist-add">
        <label htmlFor={inputID} className="sr-only">
          {inputLabel}
        </label>
        <input
          id={inputID}
          type="text"
          value={inputValue}
          disabled={disabled}
          placeholder={placeholder}
          data-testid={`${testID}-input`}
          {...identifierInputProps}
          onChange={(event) => {
            setLocalError(null);
            setInputValue(event.currentTarget.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              handleAdd();
            }
          }}
        />
        <button
          type="button"
          className="secondary-button"
          disabled={disabled || !inputValue.trim()}
          data-testid={`${testID}-add`}
          onClick={handleAdd}
        >
          <Plus size={14} aria-hidden="true" />
          Add
        </button>
      </div>

      {localError && (
        <p role="alert" className="inline-error">
          {localError}
        </p>
      )}
    </div>
  );
}

export function AdminAIMCPCardContent({
  resource,
  onUpdated,
  refreshLiveResource,
}: {
  resource: MCPAdminResource;
  onUpdated: (next: MCPAdminResource) => void;
  refreshLiveResource: () => Promise<MCPAdminResource>;
}) {
  const stepUp = useStepUp();

  const toggleAction = useAction();
  const ceilingAction = useAction();
  const tokensAction = useAction();
  const registrationAction = useAction();

  const ceilingSig = ceilingSignature(resource);
  const regSig = registrationSignature(resource);
  const lastCeilingSigRef = useRef(ceilingSig);
  const lastRegSigRef = useRef(regSig);

  const [ceilingDraft, setCeilingDraft] = useState<MCPPermissions>(() => cloneMCPPermissions(resource.ceiling));
  const [regDraft, setRegDraft] = useState<MCPRegistrationDraft>(() => createMCPRegistrationDraft(resource));

  useEffect(() => {
    if (ceilingSig !== lastCeilingSigRef.current) {
      lastCeilingSigRef.current = ceilingSig;
      setCeilingDraft(cloneMCPPermissions(resource.ceiling));
    }
  }, [ceilingSig, resource.ceiling]);

  useEffect(() => {
    if (regSig !== lastRegSigRef.current) {
      lastRegSigRef.current = regSig;
      setRegDraft(createMCPRegistrationDraft(resource));
    }
  }, [regSig, resource]);

  const [disableDialog, setDisableDialog] = useState<{ counts: MCPActiveCounts; stale: boolean } | null>(null);
  const [purgeDialog, setPurgeDialog] = useState<{ counts: MCPActiveCounts; stale: boolean } | null>(null);
  const [disableTokensDialog, setDisableTokensDialog] = useState<{ count: number; stale: boolean } | null>(null);
  const [loadingDialog, setLoadingDialog] = useState<'disable-mcp' | 'purge-mcp' | 'disable-tokens' | null>(null);

  const enabledLocked = isMCPFieldLocked(resource, 'enabled');
  const allowMailSendLocked = isMCPFieldLocked(resource, 'allow_mail_send');
  const maxTierLocked = isMCPFieldLocked(resource, 'max_tier');

  const ceilingDirty = !permissionsEqual(ceilingDraft, resource.ceiling);
  const draftCeilingAllZero = isAllZeroPermissions(ceilingDraft);
  const canAllowReadOnly = hasAnyPermittedRead(undefined, resource.max_tier);

  const registrationDirty = hasMCPRegistrationChanges(resource, regDraft);
  const loopbackActive = regDraft.cimdMode !== 'off' || regDraft.dcrMode !== 'off';
  const defaultCIMD = resource.default_cimd_allowlist ?? [];
  const defaultRedirect = resource.default_redirect_host_allowlist ?? [];

  const hasHiddenStoredCredentials =
    resource.counts.active_connections > 0 ||
    resource.counts.active_access_tokens > 0 ||
    resource.counts.affected_users > 0;

  function applyServerResource(
    next: MCPAdminResource,
    savedSection?: 'all' | 'ceiling' | 'registration' | 'tokens',
  ) {
    const nextCeilingSig = ceilingSignature(next);
    const nextRegSig = registrationSignature(next);
    const shouldResetCeiling =
      savedSection === 'all' || savedSection === 'ceiling' || nextCeilingSig !== lastCeilingSigRef.current;
    const shouldResetReg =
      savedSection === 'all' || savedSection === 'registration' || nextRegSig !== lastRegSigRef.current;

    if (shouldResetCeiling) {
      lastCeilingSigRef.current = nextCeilingSig;
      setCeilingDraft(cloneMCPPermissions(next.ceiling));
    }
    if (shouldResetReg) {
      lastRegSigRef.current = nextRegSig;
      setRegDraft(createMCPRegistrationDraft(next));
    }
    onUpdated(next);
  }

  function handleTurnOnMCP() {
    toggleAction.clearError();
    void toggleAction.run(async () => {
      let saved: MCPAdminResource | undefined;
      await stepUp(async () => {
        saved = requireData(await apiClient.PATCH(adminMCPPath, { body: { enabled: true } }));
      });
      if (!saved) return;
      applyServerResource(saved, 'all');
      showToast({ message: 'AI assistants (MCP) turned on' });
    });
  }

  async function openDisableMCPDialog() {
    toggleAction.clearError();
    setLoadingDialog('disable-mcp');
    try {
      const latest = await refreshLiveResource();
      setDisableDialog({ counts: latest.counts, stale: false });
    } catch {
      setDisableDialog({ counts: resource.counts, stale: true });
    } finally {
      setLoadingDialog(null);
    }
  }

  async function openPurgeMCPDialog() {
    toggleAction.clearError();
    setLoadingDialog('purge-mcp');
    try {
      const latest = await refreshLiveResource();
      setPurgeDialog({ counts: latest.counts, stale: false });
    } catch {
      setPurgeDialog({ counts: resource.counts, stale: true });
    } finally {
      setLoadingDialog(null);
    }
  }

  function handleConfirmDisableMCP() {
    // Close the native top-layer <dialog> BEFORE invoking useStepUp so StepUpPrompt is never occluded or inert.
    setDisableDialog(null);
    toggleAction.clearError();
    void toggleAction.run(async () => {
      let updated: MCPAdminResource | undefined;
      await stepUp(async () => {
        const res = requireData(await apiClient.POST(adminMCPDisablePath, { body: { confirm: true } }));
        updated = res.settings;
      });
      if (!updated) return;
      applyServerResource(updated, 'all');
      showToast({ message: 'AI assistants (MCP) turned off and credentials revoked' });
    });
  }

  function handleConfirmPurgeMCP() {
    // Close the native top-layer <dialog> BEFORE invoking useStepUp.
    setPurgeDialog(null);
    toggleAction.clearError();
    void toggleAction.run(async () => {
      let updated: MCPAdminResource | undefined;
      await stepUp(async () => {
        const res = requireData(await apiClient.POST(adminMCPPurgePath, { body: { confirm: true } }));
        updated = res.settings;
      });
      if (!updated) return;
      applyServerResource(updated, 'all');
      showToast({ message: 'Stored MCP credentials purged' });
    });
  }

  function handleAllowReadOnlyNotice() {
    ceilingAction.clearError();
    setCeilingDraft(
      readOnlyMCPPermissions({
        maxTier: resource.max_tier,
        lockedMailSend: allowMailSendLocked ? resource.ceiling.mail.send : undefined,
      }),
    );
  }

  function handleCeilingSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ceilingDirty) return;
    ceilingAction.clearError();
    const ceilingToSave = cloneMCPPermissions(ceilingDraft);
    void ceilingAction.run(async () => {
      let saved: MCPAdminResource | undefined;
      await stepUp(async () => {
        saved = requireData(await apiClient.PATCH(adminMCPPath, { body: { ceiling: ceilingToSave } }));
      });
      if (!saved) return;
      applyServerResource(saved, 'ceiling');
      showToast({ message: 'MCP permission ceiling saved' });
    });
  }

  async function handleAccessTokensToggle(nextEnabled: boolean) {
    tokensAction.clearError();
    if (!nextEnabled) {
      setLoadingDialog('disable-tokens');
      try {
        const latest = await refreshLiveResource();
        setDisableTokensDialog({ count: latest.counts.active_access_tokens, stale: false });
      } catch {
        setDisableTokensDialog({ count: resource.counts.active_access_tokens, stale: true });
      } finally {
        setLoadingDialog(null);
      }
      return;
    }

    void tokensAction.run(async () => {
      let saved: MCPAdminResource | undefined;
      await stepUp(async () => {
        saved = requireData(await apiClient.PATCH(adminMCPPath, { body: { access_tokens_enabled: true } }));
      });
      if (!saved) return;
      applyServerResource(saved, 'tokens');
      showToast({ message: 'MCP Access Tokens turned on' });
    });
  }

  function handleConfirmDisableAccessTokens() {
    // Close the native top-layer <dialog> BEFORE invoking useStepUp so StepUpPrompt is never occluded or inert.
    setDisableTokensDialog(null);
    tokensAction.clearError();
    void tokensAction.run(async () => {
      let updated: MCPAdminResource | undefined;
      await stepUp(async () => {
        const res = requireData(await apiClient.POST(adminMCPDisableTokensPath, { body: { confirm: true } }));
        updated = res.settings;
      });
      if (!updated) return;
      applyServerResource(updated, 'tokens');
      showToast({ message: 'MCP Access Tokens turned off and active tokens revoked' });
    });
  }

  function handleRegistrationSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const patch = buildMCPRegistrationPatch(resource, regDraft);
    if (!patch) return;
    registrationAction.clearError();
    void registrationAction.run(async () => {
      let saved: MCPAdminResource | undefined;
      await stepUp(async () => {
        saved = requireData(await apiClient.PATCH(adminMCPPath, { body: patch }));
      });
      if (!saved) return;
      applyServerResource(saved, 'registration');
      showToast({ message: 'MCP client registration settings saved' });
    });
  }

  return (
    <section className="admin-ai-card" aria-labelledby="ai-mcp-title" data-testid="admin-ai-mcp">
      <header className="admin-ai-card-header">
        <div className="admin-ai-card-heading">
          <h2 id="ai-mcp-title">AI assistants (MCP)</h2>
          <p>
            Let AI assistants connect to Users&apos; Workspaces over Model Context Protocol (<code>/mcp</code>) within
            an Instance-wide permission ceiling.
          </p>
        </div>
      </header>

      {resource.https_proxy_warning && (
        <MCPHTTPSProxyWarningBanner message={resource.https_proxy_warning_message} />
      )}

      {!resource.enabled ? (
        <div className="admin-mcp-off-wrap">
          <div className="admin-setup-intro admin-mcp-setup-intro" data-testid="admin-mcp-off">
            <Bot size={22} aria-hidden="true" />
            <div>
              <p>
                MCP is off. No <code>/mcp</code> endpoint or OAuth discovery metadata is exposed while it is off.
                Turning it on starts with every App and tier off (zero default access) until you configure a ceiling,
                and each User must also opt in.
              </p>
              {enabledLocked ? (
                <div className="admin-mcp-locked-off" data-testid="mcp-lock-enabled">
                  <MCPLockBadge />
                  <p className="muted">
                    Turned off by config (<code>OUTPOST_MCP_ENABLED</code> or <code>outpost.toml</code>). Stored User
                    connections and tokens stay hidden without being deleted.
                  </p>
                  {hasHiddenStoredCredentials && (
                    <button
                      type="button"
                      className="admin-quiet-button"
                      disabled={toggleAction.pending || loadingDialog !== null}
                      data-testid="admin-mcp-purge-btn"
                      onClick={() => void openPurgeMCPDialog()}
                    >
                      {loadingDialog === 'purge-mcp' ? 'Checking…' : 'Purge stored credentials'}
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  className="primary-button"
                  disabled={toggleAction.pending}
                  aria-busy={toggleAction.pending || undefined}
                  data-testid="admin-mcp-turn-on"
                  onClick={handleTurnOnMCP}
                >
                  {toggleAction.pending ? 'Turning on…' : 'Turn on MCP'}
                </button>
              )}
            </div>
          </div>
          <ActionError error={toggleAction.error} />
        </div>
      ) : (
        <div className="admin-mcp-body" data-testid="admin-mcp-on">
          <StatusCard
            testID="admin-mcp-status"
            title="MCP is on"
            tone={resource.ceiling_empty ? 'neutral' : 'ok'}
            lines={[
              <span key="endpoint">
                Endpoint: <code>/mcp</code>
              </span>,
              formatMCPCountsSummary(resource.counts),
            ]}
            actions={
              !enabledLocked ? (
                <button
                  type="button"
                  className="admin-quiet-button"
                  disabled={toggleAction.pending || loadingDialog !== null}
                  data-testid="admin-mcp-turn-off"
                  onClick={() => void openDisableMCPDialog()}
                >
                  {loadingDialog === 'disable-mcp' ? 'Checking…' : 'Turn off MCP'}
                </button>
              ) : undefined
            }
          >
            {enabledLocked && (
              <div className="admin-mcp-lock-list" data-testid="mcp-lock-enabled">
                <MCPLockBadge />
                <span className="muted">
                  Enabled state is set by config (<code>OUTPOST_MCP_ENABLED</code> or <code>outpost.toml</code>).
                </span>
              </div>
            )}
            <ActionError error={toggleAction.error} />
          </StatusCard>

          {resource.ceiling_empty && (
            <div className="admin-ai-notice" data-tone="warn" role="note" data-testid="admin-mcp-empty-ceiling">
              <Info size={16} aria-hidden="true" />
              <div className="admin-ai-notice-body">
                <p>
                  {draftCeilingAllZero ? (
                    <>
                      <strong>All permissions are currently off.</strong> AI assistants cannot access any Workspace
                      data until you allow at least one App and tier below and save your changes.
                    </>
                  ) : (
                    <>
                      <strong>Unsaved changes:</strong> All saved permissions are currently off. Click{' '}
                      <strong>Save changes</strong> below to activate the selected permissions.
                    </>
                  )}
                </p>
                <div className="admin-mcp-notice-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={ceilingAction.pending || !canAllowReadOnly}
                    data-testid="admin-mcp-allow-readonly"
                    onClick={handleAllowReadOnlyNotice}
                  >
                    Allow Read-only
                  </button>
                  {!canAllowReadOnly && (
                    <span className="muted">
                      {maxTierLocked ? 'Max tier is locked to None by config.' : 'Max tier is set to None.'}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          <form
            className="admin-ai-form"
            aria-label="Instance MCP permission ceiling"
            data-testid="admin-mcp-ceiling-form"
            onSubmit={handleCeilingSubmit}
          >
            <div className="admin-ai-subhead">
              <h3>Instance permission ceiling</h3>
              <p>
                The highest access any User may grant to an AI assistant. Tightening a tier takes effect on the next{' '}
                <code>/mcp</code> request without wiping Users&apos; saved preferences.
              </p>
            </div>

            {(resource.max_tier !== '' || allowMailSendLocked) && (
              <div className="admin-mcp-lock-banner" data-testid="admin-mcp-ceiling-locks">
                {resource.max_tier !== '' && (
                  <div className="admin-mcp-lock-item" data-testid="mcp-lock-max-tier">
                    {maxTierLocked && <MCPLockBadge />}
                    <span>
                      Max tier capped at <strong>{formatMaxTierLabel(resource.max_tier)}</strong>.
                    </span>
                  </div>
                )}
                {allowMailSendLocked && (
                  <div className="admin-mcp-lock-item" data-testid="mcp-lock-allow-mail-send">
                    <MCPLockBadge />
                    <span>
                      Email: Send locked <strong>{resource.ceiling.mail.send ? 'on' : 'off'}</strong>.
                    </span>
                  </div>
                )}
              </div>
            )}

            <MCPPermissionMatrix
              value={ceilingDraft}
              onChange={(next) => {
                ceilingAction.clearError();
                setCeilingDraft(next);
              }}
              maxTier={resource.max_tier}
              maxTierLocked={maxTierLocked}
              allowMailSendLocked={allowMailSendLocked}
              disabled={ceilingAction.pending}
              showReadOnlyHelper={!resource.ceiling_empty}
              label="Instance MCP permission ceiling"
              testID="admin-mcp-matrix"
            />

            {!resource.ceiling_empty && draftCeilingAllZero && (
              <p className="muted" role="note" data-testid="admin-mcp-draft-empty-note">
                Saving with all permissions unchecked will block all AI assistant tools until a tier is re-enabled.
              </p>
            )}

            <ActionError error={ceilingAction.error} />

            <div className="admin-ai-form-actions">
              <button
                type="submit"
                className="primary-button"
                disabled={ceilingAction.pending || !ceilingDirty}
                aria-busy={ceilingAction.pending || undefined}
                data-testid="admin-mcp-ceiling-save"
              >
                {ceilingAction.pending ? 'Saving…' : 'Save changes'}
              </button>
              {ceilingDirty && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={ceilingAction.pending}
                  data-testid="admin-mcp-ceiling-reset"
                  onClick={() => {
                    ceilingAction.clearError();
                    setCeilingDraft(cloneMCPPermissions(resource.ceiling));
                  }}
                >
                  Reset
                </button>
              )}
            </div>
          </form>

          <div className="admin-mcp-toggle-panel" data-testid="admin-mcp-access-tokens">
            <div className="admin-mcp-toggle-row">
              <div className="admin-mcp-toggle-copy">
                <h3>MCP Access Tokens</h3>
                <p>
                  Allow Users to create static <code>/mcp</code>-only Bearer tokens (<code>op_mcp_…</code>) for
                  headless and CLI agents.{' '}
                  <span className="admin-mcp-toggle-meta">
                    {pluralize(resource.counts.active_access_tokens, 'active token', 'active tokens')}.
                  </span>
                </p>
              </div>
              <label className="admin-switch">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="MCP Access Tokens"
                  checked={resource.access_tokens_enabled}
                  disabled={tokensAction.pending || loadingDialog !== null}
                  data-testid="admin-mcp-access-tokens-toggle"
                  onChange={(event) => void handleAccessTokensToggle(event.currentTarget.checked)}
                />
              </label>
            </div>
            <ActionError error={tokensAction.error} />
          </div>

          <details className="admin-mcp-advanced" data-testid="admin-mcp-advanced">
            <summary>Advanced: Client registration</summary>
            <form
              className="admin-mcp-advanced-body"
              data-testid="admin-mcp-registration-form"
              onSubmit={handleRegistrationSubmit}
            >
              <div className="admin-mcp-mode-selectors">
                <SelectField
                  label="Client ID Metadata Documents (CIMD)"
                  name="admin_mcp_cimd_mode"
                  value={regDraft.cimdMode}
                  disabled={registrationAction.pending}
                  hint="Allowlisted clients fetch verified HTTPS OAuth metadata before User consent."
                  onChange={(event) => {
                    const nextMode = event.currentTarget.value as MCPRegistrationMode;
                    registrationAction.clearError();
                    setRegDraft((prev) => ({
                      ...prev,
                      cimdMode: nextMode,
                    }));
                  }}
                >
                  <option value="off">Off</option>
                  <option value="allowlisted">Allowlisted</option>
                </SelectField>

                <SelectField
                  label="Dynamic Client Registration (DCR)"
                  name="admin_mcp_dcr_mode"
                  value={regDraft.dcrMode}
                  disabled={registrationAction.pending}
                  hint="Allow public OAuth clients to register via /api/v1/oauth/register."
                  onChange={(event) => {
                    const nextMode = event.currentTarget.value as MCPRegistrationMode;
                    registrationAction.clearError();
                    setRegDraft((prev) => ({
                      ...prev,
                      dcrMode: nextMode,
                    }));
                  }}
                >
                  <option value="off">Off</option>
                  <option value="allowlisted">Allowlisted</option>
                </SelectField>
              </div>

              <div className="admin-ai-notice" role="note" data-testid="admin-mcp-loopback-note">
                <Info size={16} aria-hidden="true" />
                <div className="admin-ai-notice-body">
                  <p>
                    {loopbackActive ? (
                      <>
                        Loopback redirects (<code>http://127.0.0.1</code>, <code>http://[::1]</code>,{' '}
                        <code>http://localhost</code>) are allowed automatically while CIMD or DCR is on.
                      </>
                    ) : (
                      <>
                        Loopback redirects are disabled while both CIMD and DCR are off. Enable CIMD or DCR to allow
                        automatic loopback redirects for local CLI and IDE agents.
                      </>
                    )}
                  </p>
                </div>
              </div>

              <MCPAllowlistEditor
                title="CIMD metadata allowlist"
                hint="HTTPS hostnames or exact metadata URLs trusted for Client ID Metadata Documents."
                entries={regDraft.cimdAllowlist}
                defaultEntries={defaultCIMD}
                placeholder="claude.ai or https://example.com/oauth/client-metadata.json"
                inputLabel="Add CIMD metadata host or URL"
                disabled={registrationAction.pending}
                testID="admin-mcp-cimd-allowlist"
                onChange={(next) => {
                  registrationAction.clearError();
                  setRegDraft((prev) => ({
                    ...prev,
                    cimdAllowlist: next,
                    restoreDefaultCIMD: false,
                  }));
                }}
                onRestoreDefaults={() => {
                  registrationAction.clearError();
                  setRegDraft((prev) => ({
                    ...prev,
                    cimdAllowlist: [...defaultCIMD],
                    restoreDefaultCIMD: true,
                  }));
                }}
              />

              <MCPAllowlistEditor
                title="Allowed web apps"
                hint="HTTPS redirect hostnames allowed for web-based OAuth clients (no wildcards or paths)."
                entries={regDraft.redirectHostAllowlist}
                defaultEntries={defaultRedirect}
                placeholder="claude.ai"
                inputLabel="Add allowed web app redirect host"
                disabled={registrationAction.pending}
                testID="admin-mcp-redirect-allowlist"
                onChange={(next) => {
                  registrationAction.clearError();
                  setRegDraft((prev) => ({
                    ...prev,
                    redirectHostAllowlist: next,
                    restoreDefaultRedirect: false,
                  }));
                }}
                onRestoreDefaults={() => {
                  registrationAction.clearError();
                  setRegDraft((prev) => ({
                    ...prev,
                    redirectHostAllowlist: [...defaultRedirect],
                    restoreDefaultRedirect: true,
                  }));
                }}
              />

              <ActionError error={registrationAction.error} />

              <div className="admin-ai-form-actions">
                <button
                  type="submit"
                  className="primary-button"
                  disabled={registrationAction.pending || !registrationDirty}
                  aria-busy={registrationAction.pending || undefined}
                  data-testid="admin-mcp-registration-save"
                >
                  {registrationAction.pending ? 'Saving…' : 'Save client registration'}
                </button>
                {registrationDirty && (
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={registrationAction.pending}
                    data-testid="admin-mcp-registration-reset"
                    onClick={() => {
                      registrationAction.clearError();
                      setRegDraft(createMCPRegistrationDraft(resource));
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </form>
          </details>
        </div>
      )}

      {disableDialog && (
        <DisableMCPConfirmDialog
          counts={disableDialog.counts}
          countsStale={disableDialog.stale}
          onConfirm={handleConfirmDisableMCP}
          close={() => {
            toggleAction.clearError();
            setDisableDialog(null);
          }}
        />
      )}

      {purgeDialog && (
        <PurgeMCPConfirmDialog
          counts={purgeDialog.counts}
          countsStale={purgeDialog.stale}
          onConfirm={handleConfirmPurgeMCP}
          close={() => {
            toggleAction.clearError();
            setPurgeDialog(null);
          }}
        />
      )}

      {disableTokensDialog && (
        <DisableAccessTokensConfirmDialog
          activeAccessTokens={disableTokensDialog.count}
          countsStale={disableTokensDialog.stale}
          onConfirm={handleConfirmDisableAccessTokens}
          close={() => {
            tokensAction.clearError();
            setDisableTokensDialog(null);
          }}
        />
      )}
    </section>
  );
}

export function AdminAIMCPCard({ userID }: { userID: string }) {
  const queryKey = useMemo(() => ['admin', 'ai', 'mcp', userID] as const, [userID]);
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(adminMCPPath, { signal })),
  });

  if (query.isPending) {
    return (
      <section className="admin-ai-card" aria-labelledby="ai-mcp-title" data-testid="admin-ai-mcp">
        <header className="admin-ai-card-header">
          <div className="admin-ai-card-heading">
            <h2 id="ai-mcp-title">AI assistants (MCP)</h2>
            <p className="muted">Loading MCP settings…</p>
          </div>
        </header>
      </section>
    );
  }

  if (query.isError) {
    return (
      <section className="admin-ai-card" aria-labelledby="ai-mcp-title" data-testid="admin-ai-mcp">
        <header className="admin-ai-card-header">
          <div className="admin-ai-card-heading">
            <h2 id="ai-mcp-title">AI assistants (MCP)</h2>
          </div>
        </header>
        <ActionError error={query.error instanceof Error ? query.error : new Error('Could not load MCP settings.')} />
        <div>
          <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
            Retry
          </button>
        </div>
      </section>
    );
  }

  return (
    <AdminAIMCPCardContent
      resource={query.data}
      onUpdated={(next) => {
        queryClient.setQueryData(queryKey, next);
      }}
      refreshLiveResource={async () => {
        const fresh = requireData(await apiClient.GET(adminMCPPath));
        queryClient.setQueryData(queryKey, fresh);
        return fresh;
      }}
    />
  );
}
