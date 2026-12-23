import { AlertTriangle, ChevronDown, ChevronUp, Filter, GripVertical, Play, Plus } from 'lucide-react';
import { type CSSProperties, type DragEvent, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { EmptyState } from '../components/ui/empty-state';
import { showToast } from '../components/ui/toast';
import { formatDateTime, useDateTimePreferences } from '../lib/date-time';
import { type AccountDropPlacement, computeAccountReorder, moveAccountByStep } from '../mail/account-order';
import { type MailAccount, useMailAccounts } from '../mail/accounts-query';
import {
  type MailFolder,
  type MailRule,
  useDeleteMailRule,
  useMailFolders,
  useMailRules,
  useReorderMailRules,
  useRunMailRule,
  useUpdateMailRule,
} from '../mail/api';
import { MailRuleDialog } from '../mail/rule-dialog';
import { MailRuleRunDialog, type MailRuleRunPreview } from '../mail/rule-run-dialog';
import {
  effectiveMailRuleViewName,
  summarizeMailRuleCondition,
  summarizeMailRuleOutcome,
} from '../mail/rule-summary';
import '../components/ui/switch-row.css';
import './mail-rules.css';

const MAIL_RULE_DRAG_TYPE = 'application/x-outpost-mail-rule';

function isMailRuleDrag(event: Pick<DragEvent, 'dataTransfer'>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes(MAIL_RULE_DRAG_TYPE);
}

function swatchStyle(color: string): CSSProperties {
  return { '--mail-account-color': color } as CSSProperties;
}

/** Workspace-scoped Mail Rules management section in User Settings → Mail. */
export function MailRules({ userID }: { userID: string }) {
  const rulesQuery = useMailRules(userID);
  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const updateMutation = useUpdateMailRule(userID);
  const deleteMutation = useDeleteMailRule(userID);
  const reorderMutation = useReorderMailRules(userID);
  const previewRunMutation = useRunMailRule(userID);
  const dateTimePrefs = useDateTimePreferences(userID);

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<MailRule | null>(null);
  const [deleting, setDeleting] = useState<MailRule | null>(null);
  const [togglingID, setTogglingID] = useState<string | null>(null);
  const [previewingID, setPreviewingID] = useState<string | null>(null);
  const [runPreview, setRunPreview] = useState<MailRuleRunPreview | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const [dragRuleID, setDragRuleID] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ ruleID: string; placement: AccountDropPlacement } | null>(null);
  const dragRuleIDRef = useRef<string | null>(null);
  const dropTargetRef = useRef<{ ruleID: string; placement: AccountDropPlacement } | null>(null);
  const newButtonRef = useRef<HTMLButtonElement>(null);

  const rules = rulesQuery.data ?? [];
  const ruleIDs = useMemo(() => rules.map((r) => r.id), [rules]);
  const canReorder = rules.length >= 2;

  const accountsByID = useMemo(() => {
    const map = new Map<string, MailAccount>();
    for (const a of accountsQuery.data ?? []) map.set(a.id, a);
    return map;
  }, [accountsQuery.data]);

  const foldersByID = useMemo(() => {
    const map = new Map<string, MailFolder>();
    for (const f of foldersQuery.data ?? []) map.set(f.id, f);
    return map;
  }, [foldersQuery.data]);

  function updateDropTarget(next: { ruleID: string; placement: AccountDropPlacement } | null) {
    dropTargetRef.current = next;
    setDropTarget(next);
  }

  function clearDrag() {
    dragRuleIDRef.current = null;
    setDragRuleID(null);
    updateDropTarget(null);
  }

  function commitOrder(nextIDs: string[], movedID: string) {
    const movedRule = rules.find((r) => r.id === movedID);
    const newPosition = nextIDs.indexOf(movedID) + 1;
    if (movedRule && newPosition > 0) {
      setAnnouncement(`Moved "${movedRule.name}" to position ${newPosition} of ${nextIDs.length}.`);
    }
    reorderMutation.mutate(nextIDs);
  }

  function handleMoveStep(rule: MailRule, delta: -1 | 1) {
    const next = moveAccountByStep(ruleIDs, rule.id, delta);
    if (!next) return;
    commitOrder(next, rule.id);
    const nextIndex = next.indexOf(rule.id);
    const atBoundary = delta === -1 ? nextIndex === 0 : nextIndex === next.length - 1;
    const focusSelector = atBoundary
      ? `[data-rule-id="${CSS.escape(rule.id)}"] [data-step="${delta === -1 ? 'down' : 'up'}"]`
      : `[data-rule-id="${CSS.escape(rule.id)}"] [data-step="${delta === -1 ? 'up' : 'down'}"]`;
    requestAnimationFrame(() => {
      const btn = document.querySelector<HTMLElement>(focusSelector);
      btn?.closest('.mail-rule-item')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      btn?.focus({ preventScroll: true });
    });
  }

  function handleToggleEnabled(rule: MailRule, nextEnabled: boolean) {
    setTogglingID(rule.id);
    updateMutation.mutate(
      { id: rule.id, etag: rule.etag, patch: { enabled: nextEnabled } },
      {
        onSettled: () => setTogglingID((cur) => (cur === rule.id ? null : cur)),
        onSuccess: (saved) => {
          setAnnouncement(`${saved.name} ${saved.enabled ? 'enabled' : 'disabled'}.`);
        },
        onError: (err) => {
          showToast({
            tone: 'error',
            message: `Could not update "${rule.name}"`,
            detail: err instanceof Error ? err.message : undefined,
          });
        },
      },
    );
  }

  function handleRunNowPreview(rule: MailRule) {
    if (previewingID !== null) return;
    setPreviewingID(rule.id);
    previewRunMutation.mutate(
      { id: rule.id, dryRun: true },
      {
        onSettled: () => setPreviewingID((cur) => (cur === rule.id ? null : cur)),
        onSuccess: (result) => {
          setRunPreview({ rule, result });
        },
        onError: (err) => {
          showToast({
            tone: 'error',
            message: `Could not preview "${rule.name}"`,
            detail: err instanceof Error ? err.message : undefined,
          });
        },
      },
    );
  }

  return (
    <section
      id="mail-rules"
      className="settings-group mail-settings-section mail-rules"
      aria-labelledby="mail-rules-title"
      data-testid="mail-rules"
    >
      <div className="settings-group-header">
        <h2 id="mail-rules-title">Rules</h2>
        {rules.length > 0 && (
          <button
            ref={newButtonRef}
            type="button"
            className="secondary-button"
            data-testid="mail-rule-new"
            onClick={() => setCreating(true)}
          >
            <Plus size={15} aria-hidden="true" />New rule
          </button>
        )}
      </div>

      <p className="muted settings-help">
        Automatically file, mark, star, or pin incoming mail. Rules run in priority order from top to bottom.
      </p>

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      {rulesQuery.isPending && <p role="status">Loading mail rules…</p>}
      {rulesQuery.isError && (
        <p role="alert" className="inline-error">Could not load mail rules.</p>
      )}

      {rulesQuery.isSuccess && rules.length === 0 && (
        <EmptyState
          icon={Filter}
          message="No mail rules yet"
          testID="mail-rules-empty"
          detail="Create a rule to organize newsletters, receipts, or important senders automatically."
          action={
            <button
              ref={newButtonRef}
              type="button"
              className="primary-button"
              data-testid="mail-rule-new"
              onClick={() => setCreating(true)}
            >
              <Plus size={15} aria-hidden="true" />New rule
            </button>
          }
        />
      )}

      {rules.length > 0 && (
        <ol className="mail-rules-list" aria-label="Mail rules">
          {rules.map((rule, index) => {
            const account = rule.mail_account_id ? accountsByID.get(rule.mail_account_id) : undefined;
            const dropPos = dropTarget?.ruleID === rule.id ? dropTarget.placement : undefined;
            const isDragging = dragRuleID === rule.id;
            const conditionSummary = rule.conditions.map(summarizeMailRuleCondition).join(' · ');
            const actionSummary = summarizeMailRuleOutcome(rule, foldersByID);
            const ruleViewName = rule.show_as_view ? effectiveMailRuleViewName(rule) : '';
            const lastMatchedLabel = rule.last_matched_at
              ? formatDateTime(rule.last_matched_at, dateTimePrefs, { style: 'short' })
              : '';

            return (
              <li
                key={rule.id}
                className="mail-rule-item"
                data-testid="mail-rule-item"
                data-rule-id={rule.id}
                data-disabled={!rule.enabled ? 'true' : undefined}
                data-dragging={isDragging ? 'true' : undefined}
                data-drop-position={dropPos}
                onDragOver={(e) => {
                  if (!canReorder || !isMailRuleDrag(e)) return;
                  const sourceID =
                    dragRuleIDRef.current ?? dragRuleID ?? e.dataTransfer.getData(MAIL_RULE_DRAG_TYPE);
                  if (!sourceID) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const placement: AccountDropPlacement =
                    e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  const next = computeAccountReorder(ruleIDs, sourceID, rule.id, placement);
                  if (!next) {
                    if (dropTargetRef.current?.ruleID === rule.id) updateDropTarget(null);
                    return;
                  }
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  updateDropTarget({ ruleID: rule.id, placement });
                }}
                onDragLeave={(e) => {
                  if (!isMailRuleDrag(e)) return;
                  if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                  if (dropTargetRef.current?.ruleID === rule.id) updateDropTarget(null);
                }}
                onDrop={(e) => {
                  if (!canReorder || !isMailRuleDrag(e)) return;
                  const sourceID =
                    dragRuleIDRef.current ?? dragRuleID ?? e.dataTransfer.getData(MAIL_RULE_DRAG_TYPE);
                  const remembered =
                    dropTargetRef.current?.ruleID === rule.id ? dropTargetRef.current.placement : undefined;
                  clearDrag();
                  if (!sourceID) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const placement: AccountDropPlacement =
                    e.clientY === 0 && remembered
                      ? remembered
                      : e.clientY < rect.top + rect.height / 2
                        ? 'before'
                        : 'after';
                  const next = computeAccountReorder(ruleIDs, sourceID, rule.id, placement);
                  if (!next) return;
                  e.preventDefault();
                  commitOrder(next, sourceID);
                }}
              >
                <div className="mail-rule-row">
                  <div className="mail-rule-order-controls">
                    <button
                      type="button"
                      className="mail-rule-drag-handle"
                      draggable={canReorder}
                      disabled={!canReorder}
                      aria-label={`Reorder ${rule.name}`}
                      title="Drag or use Alt+Up/Down to reorder"
                      data-testid={`mail-rule-drag-${rule.id}`}
                      onDragStart={(e) => {
                        if (!canReorder) return;
                        dragRuleIDRef.current = rule.id;
                        setDragRuleID(rule.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData(MAIL_RULE_DRAG_TYPE, rule.id);
                        e.dataTransfer.setData('text/plain', rule.name);
                      }}
                      onDragEnd={clearDrag}
                      onKeyDown={(e) => {
                        if (!canReorder || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                        e.preventDefault();
                        handleMoveStep(rule, e.key === 'ArrowUp' ? -1 : 1);
                      }}
                    >
                      <GripVertical size={15} aria-hidden="true" />
                    </button>

                    <div className="mail-rule-step-buttons">
                      <button
                        type="button"
                        className="mail-rule-step-button"
                        data-step="up"
                        disabled={index === 0 || reorderMutation.isPending}
                        aria-label={`Move ${rule.name} up`}
                        onClick={() => handleMoveStep(rule, -1)}
                      >
                        <ChevronUp size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="mail-rule-step-button"
                        data-step="down"
                        disabled={index === rules.length - 1 || reorderMutation.isPending}
                        aria-label={`Move ${rule.name} down`}
                        onClick={() => handleMoveStep(rule, 1)}
                      >
                        <ChevronDown size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className="mail-rule-body">
                    <div className="mail-rule-heading">
                      <span className="mail-rule-name">{rule.name}</span>
                      <span className="mail-rule-badge">
                        {account && (
                          <span
                            className="mail-rule-badge-swatch"
                            style={swatchStyle(account.color)}
                            aria-hidden="true"
                          />
                        )}
                        {rule.mail_account_id === ''
                          ? 'All accounts'
                          : account
                            ? account.name || account.email
                            : 'Removed account'}
                      </span>
                      {rule.show_as_view && (
                        <span className="mail-rule-badge" data-testid="mail-rule-view-badge">
                          View: {ruleViewName}
                        </span>
                      )}
                      {rule.stop_processing && (
                        <span className="mail-rule-badge">Stops processing</span>
                      )}
                      {rule.missing_folder && (
                        <span
                          className="mail-rule-warning"
                          data-testid="mail-rule-missing-folder"
                        >
                          <AlertTriangle size={12} aria-hidden="true" />
                          Missing folder
                        </span>
                      )}
                    </div>

                    <p className="mail-rule-summary">
                      <strong>If {rule.match_mode === 'all' ? 'all' : 'any'}:</strong> {conditionSummary}
                    </p>
                    <p className="mail-rule-summary">
                      <strong>Then:</strong> {actionSummary}
                    </p>
                    <p className="mail-rule-stats" data-testid="mail-rule-stats">
                      {rule.match_count === 0
                        ? 'Never matched'
                        : `Matched ${rule.match_count} ${rule.match_count === 1 ? 'time' : 'times'}${
                            lastMatchedLabel ? ` · Last matched ${lastMatchedLabel}` : ''
                          }`}
                    </p>
                  </div>

                  <div className="mail-rule-controls">
                    <input
                      type="checkbox"
                      role="switch"
                      className="ui-switch"
                      checked={rule.enabled}
                      disabled={togglingID === rule.id}
                      aria-busy={togglingID === rule.id || undefined}
                      aria-label={`Enable ${rule.name}`}
                      onChange={(event) => handleToggleEnabled(rule, event.currentTarget.checked)}
                    />
                    {rule.actions.length > 0 && (
                      <button
                        type="button"
                        className="secondary-button"
                        aria-label={`Run ${rule.name} now`}
                        disabled={previewingID !== null}
                        aria-busy={previewingID === rule.id || undefined}
                        data-testid={`mail-rule-run-${rule.id}`}
                        onClick={() => handleRunNowPreview(rule)}
                      >
                        <Play size={13} aria-hidden="true" />
                        {previewingID === rule.id ? 'Checking…' : 'Run now'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary-button"
                      aria-label={`Edit ${rule.name}`}
                      onClick={() => setEditing(rule)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      aria-label={`Delete ${rule.name} permanently`}
                      onClick={() => {
                        deleteMutation.reset();
                        setDeleting(rule);
                      }}
                    >
                      Delete permanently
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {creating && (
        <MailRuleDialog
          userID={userID}
          finalFocus={newButtonRef}
          close={() => setCreating(false)}
          onSaved={(created) => {
            showToast({ message: `Created rule "${created.name}"` });
          }}
          onRunPreview={(created, result) => {
            setRunPreview({ rule: created, result });
          }}
        />
      )}

      {editing && (
        <MailRuleDialog
          key={editing.id}
          userID={userID}
          rule={editing}
          close={() => setEditing(null)}
          onSaved={(saved) => {
            showToast({ message: `Saved rule "${saved.name}"` });
          }}
          onRunPreview={(saved, result) => {
            setRunPreview({ rule: saved, result });
          }}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title={`Delete "${deleting.name}" permanently?`}
          message={
            deleting.show_as_view
              ? 'Future incoming messages will no longer match this rule, and its Mail View will be removed. Messages already filed are not changed.'
              : 'Future incoming messages will no longer match this rule. Messages already filed are not changed.'
          }
          confirmLabel="Delete rule permanently"
          destructive
          pending={deleteMutation.isPending}
          error={deleteMutation.error?.message}
          close={() => {
            deleteMutation.reset();
            setDeleting(null);
          }}
          onConfirm={() => {
            const target = deleting;
            deleteMutation.mutate(target, {
              onSuccess: () => {
                setDeleting(null);
                showToast({ message: `Deleted rule "${target.name}"` });
              },
            });
          }}
        />
      )}

      {runPreview && (
        <MailRuleRunDialog
          userID={userID}
          preview={runPreview}
          folders={foldersQuery.data}
          close={() => setRunPreview(null)}
          onAnnounce={(msg) => setAnnouncement(`${msg}.`)}
        />
      )}
    </section>
  );
}
