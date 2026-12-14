import { AlertTriangle, Lock } from 'lucide-react';
import {
  getPermissionCell,
  hasAnyPermittedRead,
  hasMailReadWithMutation,
  hasMutedPermissions,
  isCellDisabledByAdmin,
  MCP_APPS,
  MCP_TIERS,
  readOnlyMCPPermissions,
  setPermissionCell,
  tierAllowedByMaxTier,
  type MCPPermissions,
} from './permissions';
import './mcp.css';

export type MCPPermissionMatrixProps = {
  value: MCPPermissions;
  onChange: (next: MCPPermissions) => void;
  /**
   * Optional Instance Admin ceiling. When provided (User Settings / Consent mode),
   * cells outside the ceiling are disabled and labeled "Disabled by Admin".
   */
  ceiling?: MCPPermissions;
  /** Optional `[mcp] max_tier` cap (Admin mode). Tiers above `maxTier` are disabled. */
  maxTier?: string;
  /** True when `[mcp] max_tier` is locked by config (`Managed by config`). */
  maxTierLocked?: boolean;
  /** True when `[mcp] allow_mail_send` is locked by config (`Managed by config`). */
  allowMailSendLocked?: boolean;
  /** Disables all matrix controls (for example while a save is in flight). */
  disabled?: boolean;
  /**
   * Shows the one-click "Allow Read-only" helper button above the matrix.
   * Defaults to `true`.
   */
  showReadOnlyHelper?: boolean;
  /**
   * Shows the non-blocking warning banner when `Mail: Read` is paired with any
   * Write, Delete, or Send permission. Defaults to `true` when `ceiling` is
   * provided (connection/token/consent mode), `false` in Admin ceiling mode.
   */
  showMailMutationWarning?: boolean;
  /** Accessible caption describing what this matrix configures. */
  label?: string;
  /** Optional test ID for the root container. */
  testID?: string;
};

export function MCPPermissionMatrix({
  value,
  onChange,
  ceiling,
  maxTier,
  maxTierLocked = false,
  allowMailSendLocked = false,
  disabled = false,
  showReadOnlyHelper = true,
  showMailMutationWarning,
  label = 'MCP permissions by App and tier',
  testID = 'mcp-permission-matrix',
}: MCPPermissionMatrixProps) {
  const isConnectionMode = ceiling !== undefined;
  const canAllowReadOnly = hasAnyPermittedRead(ceiling, maxTier);
  const showWarning = (showMailMutationWarning ?? isConnectionMode) && hasMailReadWithMutation(value, ceiling);
  const showMutedSummary = isConnectionMode && hasMutedPermissions(ceiling, value);

  function handleAllowReadOnly() {
    onChange(
      readOnlyMCPPermissions({
        ceiling,
        maxTier,
        lockedMailSend: allowMailSendLocked ? value.mail.send : undefined,
      }),
    );
  }

  return (
    <div className="mcp-matrix" data-testid={testID}>
      {showReadOnlyHelper && (
        <div className="mcp-matrix-toolbar">
          <button
            type="button"
            className="secondary-button mcp-readonly-button"
            disabled={disabled || !canAllowReadOnly}
            data-testid="mcp-allow-readonly"
            onClick={handleAllowReadOnly}
          >
            Allow Read-only
          </button>
          <span className="mcp-matrix-toolbar-hint">
            Sets Read across permitted Apps and clears Write, Delete, and Send.
          </span>
        </div>
      )}

      <div className="mcp-matrix-wrap">
        <table className="mcp-matrix-table">
          <caption className="sr-only">{label}</caption>
          <thead>
            <tr>
              <th scope="col" className="mcp-matrix-app-col">
                App
              </th>
              {MCP_TIERS.map((tier) => {
                const tierCapped = !isConnectionMode && Boolean(maxTier && !tierAllowedByMaxTier(tier.key, maxTier));
                return (
                  <th
                    key={tier.key}
                    scope="col"
                    className="mcp-matrix-tier-col"
                    data-locked={tierCapped ? 'true' : undefined}
                  >
                    <span className="mcp-matrix-col-head">
                      <span>{tier.label}</span>
                      {tierCapped && (
                        <Lock
                          size={11}
                          className="mcp-matrix-lock-icon"
                          aria-hidden="true"
                        />
                      )}
                      {tierCapped && (
                        <span className="sr-only">
                          {maxTierLocked ? ' (Managed by config)' : ' (Capped by max_tier)'}
                        </span>
                      )}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {MCP_APPS.map((app) => (
              <tr key={app.key} data-testid={`mcp-row-${app.key}`}>
                <th scope="row" className="mcp-matrix-app-name">
                  {app.label}
                </th>
                {MCP_TIERS.map((tier) => {
                  if (tier.key === 'send' && !app.hasSend) {
                    return (
                      <td key={tier.key} className="mcp-matrix-cell" data-na="true">
                        <span className="mcp-matrix-na" aria-hidden="true">
                          —
                        </span>
                        <span className="sr-only">Not applicable</span>
                      </td>
                    );
                  }

                  const checked = getPermissionCell(value, app.key, tier.key);

                  if (isConnectionMode && isCellDisabledByAdmin(ceiling, app.key, tier.key)) {
                    const mutedGrant = checked;
                    return (
                      <td
                        key={tier.key}
                        className="mcp-matrix-cell"
                        data-disabled-by-admin="true"
                        data-muted-grant={mutedGrant ? 'true' : undefined}
                        data-testid={`mcp-cell-wrap-${app.key}-${tier.key}`}
                      >
                        <div className="mcp-matrix-disabled-cell">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled
                            aria-label={`${app.label}: ${tier.label} (Disabled by Admin)`}
                            data-testid={`mcp-cell-${app.key}-${tier.key}`}
                            onChange={() => {}}
                          />
                          <span className="mcp-matrix-disabled-label">Disabled by Admin</span>
                        </div>
                      </td>
                    );
                  }

                  const cappedByMaxTier = !isConnectionMode && Boolean(maxTier && !tierAllowedByMaxTier(tier.key, maxTier));
                  const lockedByAllowMailSend = !isConnectionMode && app.key === 'mail' && tier.key === 'send' && allowMailSendLocked;
                  const cellLockedByConfig = (cappedByMaxTier && maxTierLocked) || lockedByAllowMailSend;
                  const cellRestricted = cappedByMaxTier || lockedByAllowMailSend;
                  const cellDisabled = disabled || cellRestricted;
                  const cellAriaLabel = cellLockedByConfig
                    ? `${app.label}: ${tier.label} (Managed by config)`
                    : cappedByMaxTier
                      ? `${app.label}: ${tier.label} (Capped by max tier)`
                      : `${app.label}: ${tier.label}`;

                  return (
                    <td
                      key={tier.key}
                      className="mcp-matrix-cell"
                      data-locked={cellRestricted ? 'true' : undefined}
                      data-testid={`mcp-cell-wrap-${app.key}-${tier.key}`}
                    >
                      <label className="mcp-matrix-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={cellDisabled}
                          aria-label={cellAriaLabel}
                          data-testid={`mcp-cell-${app.key}-${tier.key}`}
                          onChange={(event) => {
                            onChange(setPermissionCell(value, app.key, tier.key, event.currentTarget.checked));
                          }}
                        />
                        {cellRestricted && <Lock size={11} className="mcp-matrix-lock-icon" aria-hidden="true" />}
                      </label>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {showMutedSummary && (
        <p className="mcp-muted-summary" role="note" data-testid="mcp-muted-summary">
          Checked permissions marked “Disabled by Admin” stay saved on this connection, but stay blocked until an Admin re-enables them.
        </p>
      )}

      {showWarning && (
        <div className="mcp-warning-banner" role="note" data-testid="mcp-mail-mutation-warning">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="mcp-warning-banner-body">
            <p>
              <strong>Prompt-injection caution:</strong> Combining <strong>Email: Read</strong> with Write, Delete, or
              Send lets an assistant read untrusted incoming email while holding mutating tools.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
