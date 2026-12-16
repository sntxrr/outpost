import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type RefObject, useId, useMemo, useRef, useState } from 'react';
import { ActionError, SubmitButton } from '../account/controls';
import { Dialog } from '../components/ui/dialog';
import { showToast } from '../components/ui/toast';
import { useMailAccounts } from './accounts-query';
import {
  type MailFolder,
  type MailRule,
  type MailRuleAction,
  type MailRuleActionType,
  type MailRuleCondition,
  type MailRuleConditionField,
  type MailRuleConditionOperator,
  type MailRuleMatchMode,
  type MailRuleRunResult,
  useCreateMailRule,
  useMailFolders,
  useRunMailRule,
  useUpdateMailRule,
} from './api';
import './rule-dialog.css';

export interface MailRuleInitialDraft {
  name?: string;
  mail_account_id?: string;
  enabled?: boolean;
  match_mode?: MailRuleMatchMode;
  conditions?: MailRuleCondition[];
  actions?: MailRuleAction[];
  stop_processing?: boolean;
  show_as_view?: boolean;
  view_name?: string;
}

export interface MailRuleDialogProps {
  userID: string;
  /** Existing rule to edit; omit when creating a new rule. */
  rule?: MailRule;
  /** Optional pre-fill values for new rules (e.g. from Mail's "Create rule…" menu). */
  initial?: MailRuleInitialDraft;
  finalFocus?: RefObject<HTMLElement | null>;
  close: () => void;
  onSaved?: (saved: MailRule) => void;
  /** Invoked when saved with "Also apply to existing Inbox messages" checked and preview needs confirmation. */
  onRunPreview?: (saved: MailRule, preview: MailRuleRunResult) => void;
}

export const RULE_FIELD_OPTIONS: readonly { value: MailRuleConditionField; label: string }[] = [
  { value: 'from', label: 'From' },
  { value: 'to_cc', label: 'To or Cc' },
  { value: 'subject', label: 'Subject' },
  { value: 'body', label: 'Body' },
  { value: 'has_attachment', label: 'Has attachment' },
  { value: 'mailing_list', label: 'Mailing list' },
];

export const TEXT_OPERATORS: readonly { value: MailRuleConditionOperator; label: string }[] = [
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'does not contain' },
  { value: 'equals', label: 'equals' },
  { value: 'starts_with', label: 'starts with' },
  { value: 'ends_with', label: 'ends with' },
];

export const ATTACHMENT_OPERATORS: readonly { value: MailRuleConditionOperator; label: string }[] = [
  { value: 'is_true', label: 'is yes' },
  { value: 'is_false', label: 'is no' },
];

export const MAILING_LIST_OPERATORS: readonly { value: MailRuleConditionOperator; label: string }[] = [
  { value: 'is_true', label: 'is any mailing list' },
  { value: 'is_false', label: 'is not a mailing list' },
  ...TEXT_OPERATORS,
];

const FORBIDDEN_MOVE_ROLES = new Set(['snoozed', 'drafts', 'sent']);
const MAX_CONDITIONS = 20;

export function isBooleanOperator(op: MailRuleConditionOperator): boolean {
  return op === 'is_true' || op === 'is_false';
}

export function operatorsForField(
  field: MailRuleConditionField,
): readonly { value: MailRuleConditionOperator; label: string }[] {
  if (field === 'has_attachment') return ATTACHMENT_OPERATORS;
  if (field === 'mailing_list') return MAILING_LIST_OPERATORS;
  return TEXT_OPERATORS;
}

function defaultOperatorForField(field: MailRuleConditionField): MailRuleConditionOperator {
  if (field === 'has_attachment' || field === 'mailing_list') return 'is_true';
  return 'contains';
}

export function isEligibleRuleTargetFolder(folder: MailFolder, accountID: string): boolean {
  return (
    accountID !== '' &&
    folder.account_id === accountID &&
    folder.selectable &&
    !FORBIDDEN_MOVE_ROLES.has(folder.role ?? '')
  );
}

function folderOptionLabel(folder: MailFolder): string {
  if (folder.imap_name && folder.delimiter && folder.imap_name.includes(folder.delimiter)) {
    return folder.imap_name.split(folder.delimiter).join(' / ');
  }
  return folder.display_name || folder.imap_name;
}

interface ConditionDraft {
  key: number;
  field: MailRuleConditionField;
  operator: MailRuleConditionOperator;
  value: string;
}

/**
 * Reusable dialog for creating and editing a Mail Rule.
 * Accepts optional `initial` pre-fill props so Mail's "Create rule…" menu can
 * open it pre-populated with a message's sender, mailing list, or account.
 */
export function MailRuleDialog({
  userID,
  rule,
  initial,
  finalFocus,
  close,
  onSaved,
  onRunPreview,
}: MailRuleDialogProps) {
  const formID = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const nextCondKey = useRef(1);

  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const createMutation = useCreateMailRule(userID);
  const updateMutation = useUpdateMailRule(userID);
  const previewRunMutation = useRunMailRule(userID);

  const [initialETag] = useState(rule?.etag ?? '');
  const [name, setName] = useState(rule?.name ?? initial?.name ?? '');
  const [mailAccountID, setMailAccountID] = useState(
    rule?.mail_account_id ?? initial?.mail_account_id ?? '',
  );
  const [matchMode, setMatchMode] = useState<MailRuleMatchMode>(
    rule?.match_mode ?? initial?.match_mode ?? 'all',
  );
  const [conditions, setConditions] = useState<ConditionDraft[]>(() => {
    const seed = rule?.conditions ?? initial?.conditions;
    if (seed && seed.length > 0) {
      return seed.map((c) => ({
        key: nextCondKey.current++,
        field: c.field,
        operator: c.operator,
        value: c.value ?? '',
      }));
    }
    return [
      {
        key: nextCondKey.current++,
        field: 'from',
        operator: 'contains',
        value: '',
      },
    ];
  });

  const initialActions = rule?.actions ?? initial?.actions ?? [];
  const [selectedActions, setSelectedActions] = useState<Record<MailRuleActionType, boolean>>(() => {
    const set = new Set(initialActions.map((a) => a.type));
    return {
      move_to_folder: set.has('move_to_folder'),
      archive: set.has('archive'),
      trash: set.has('trash'),
      mark_read: set.has('mark_read'),
      star: set.has('star'),
      pin: set.has('pin'),
    };
  });
  const [moveFolderID, setMoveFolderID] = useState<string>(
    () => initialActions.find((a) => a.type === 'move_to_folder')?.folder_id ?? '',
  );
  const [stopProcessing, setStopProcessing] = useState<boolean>(
    rule?.stop_processing ?? initial?.stop_processing ?? false,
  );
  const [showAsView, setShowAsView] = useState<boolean>(
    rule?.show_as_view ?? initial?.show_as_view ?? false,
  );
  const [viewName, setViewName] = useState<string>(
    rule?.view_name ?? initial?.view_name ?? '',
  );
  const [applyExisting, setApplyExisting] = useState(false);
  const [validationError, setValidationError] = useState<Error | null>(null);

  const accounts = accountsQuery.data ?? [];
  const allFolders = foldersQuery.data ?? [];

  const accountIsMissing =
    mailAccountID !== '' &&
    accountsQuery.isSuccess &&
    !accounts.some((a) => a.id === mailAccountID);

  const eligibleFolders = useMemo(
    () => allFolders.filter((f) => isEligibleRuleTargetFolder(f, mailAccountID)),
    [allFolders, mailAccountID],
  );

  const folderIsMissing =
    selectedActions.move_to_folder &&
    moveFolderID !== '' &&
    foldersQuery.isSuccess &&
    !eligibleFolders.some((f) => f.id === moveFolderID);

  const effectiveMoveFolderID =
    foldersQuery.isPending
      ? moveFolderID
      : eligibleFolders.some((f) => f.id === moveFolderID)
        ? moveFolderID
        : '';

  const waitingOnFolders =
    selectedActions.move_to_folder && mailAccountID !== '' && !accountIsMissing && foldersQuery.isPending;

  const hasMoveAction =
    selectedActions.move_to_folder || selectedActions.archive || selectedActions.trash;
  const hasAnyInboxAction =
    hasMoveAction || selectedActions.mark_read || selectedActions.star || selectedActions.pin;

  const pending = createMutation.isPending || updateMutation.isPending || previewRunMutation.isPending;
  const serverError = createMutation.error ?? updateMutation.error;
  const displayError = validationError ?? (serverError instanceof Error ? serverError : null);

  function clearErrors() {
    if (validationError) setValidationError(null);
    if (createMutation.error) createMutation.reset();
    if (updateMutation.error) updateMutation.reset();
  }

  function handleAccountChange(nextAccountID: string) {
    clearErrors();
    setMailAccountID(nextAccountID);
    if (nextAccountID !== mailAccountID) {
      setMoveFolderID('');
    }
  }

  function handleConditionFieldChange(key: number, field: MailRuleConditionField) {
    clearErrors();
    const validOps = operatorsForField(field);
    setConditions((prev) =>
      prev.map((c) => {
        if (c.key !== key) return c;
        const keepOp = validOps.some((o) => o.value === c.operator);
        const nextOp = keepOp ? c.operator : defaultOperatorForField(field);
        return {
          ...c,
          field,
          operator: nextOp,
          value: isBooleanOperator(nextOp) ? '' : c.value,
        };
      }),
    );
  }

  function handleConditionOperatorChange(key: number, operator: MailRuleConditionOperator) {
    clearErrors();
    setConditions((prev) =>
      prev.map((c) =>
        c.key === key
          ? { ...c, operator, value: isBooleanOperator(operator) ? '' : c.value }
          : c,
      ),
    );
  }

  function handleConditionValueChange(key: number, nextValue: string) {
    clearErrors();
    setConditions((prev) => prev.map((c) => (c.key === key ? { ...c, value: nextValue } : c)));
  }

  function addCondition() {
    if (conditions.length >= MAX_CONDITIONS) return;
    clearErrors();
    setConditions((prev) => [
      ...prev,
      { key: nextCondKey.current++, field: 'from', operator: 'contains', value: '' },
    ]);
  }

  function removeCondition(key: number) {
    if (conditions.length <= 1) return;
    clearErrors();
    setConditions((prev) => prev.filter((c) => c.key !== key));
  }

  function toggleAction(type: MailRuleActionType, checked: boolean) {
    clearErrors();
    setSelectedActions((prev) => ({ ...prev, [type]: checked }));
    if (type === 'move_to_folder') {
      if (checked && mailAccountID === '' && accounts.length === 1) {
        setMailAccountID(accounts[0]!.id);
      }
      if (!checked) {
        setMoveFolderID('');
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError(new Error('Enter a name for the rule.'));
      nameRef.current?.focus();
      return;
    }

    if (accountIsMissing) {
      setValidationError(new Error('The previously selected account was removed. Choose another account or All accounts.'));
      return;
    }

    const moveCount =
      (selectedActions.move_to_folder ? 1 : 0) +
      (selectedActions.archive ? 1 : 0) +
      (selectedActions.trash ? 1 : 0);
    if (moveCount > 1) {
      setValidationError(new Error('Choose at most one filing action (Move to folder, Archive, or Trash).'));
      return;
    }
    if (selectedActions.pin && moveCount > 0) {
      setValidationError(new Error('Pin to Inbox cannot be combined with Move to folder, Archive, or Trash.'));
      return;
    }

    const builtConditions: MailRuleCondition[] = [];
    for (let i = 0; i < conditions.length; i++) {
      const c = conditions[i]!;
      if (isBooleanOperator(c.operator)) {
        builtConditions.push({ field: c.field, operator: c.operator });
      } else {
        const trimmedVal = c.value.trim();
        if (!trimmedVal) {
          setValidationError(new Error(`Enter a value for condition ${i + 1}.`));
          return;
        }
        builtConditions.push({ field: c.field, operator: c.operator, value: trimmedVal });
      }
    }

    const builtActions: MailRuleAction[] = [];
    if (selectedActions.move_to_folder) {
      if (!mailAccountID) {
        setValidationError(new Error('Choose a specific mail account to move messages to a folder.'));
        return;
      }
      if (!effectiveMoveFolderID) {
        setValidationError(new Error('Choose a destination folder for Move to folder.'));
        return;
      }
      builtActions.push({ type: 'move_to_folder', folder_id: effectiveMoveFolderID });
    }
    if (selectedActions.archive) builtActions.push({ type: 'archive' });
    if (selectedActions.trash) builtActions.push({ type: 'trash' });
    if (selectedActions.mark_read) builtActions.push({ type: 'mark_read' });
    if (selectedActions.star) builtActions.push({ type: 'star' });
    if (selectedActions.pin) builtActions.push({ type: 'pin' });

    if (builtActions.length === 0 && !showAsView) {
      setValidationError(new Error('Choose at least one action or check "Show matching mail as a view".'));
      return;
    }

    const trimmedViewName = showAsView ? viewName.trim() : '';

    setValidationError(null);

    const isEdit = Boolean(rule);
    const shouldPreviewInboxRun = applyExisting && builtActions.length > 0;
    const handleAfterSave = (saved: MailRule) => {
      if (!shouldPreviewInboxRun) {
        onSaved?.(saved);
        close();
        return;
      }
      previewRunMutation.mutate(
        { id: saved.id, dryRun: true },
        {
          onSuccess: (preview) => {
            if (preview.matched_count === 0 && !preview.truncated) {
              showToast({
                message: isEdit
                  ? `Saved rule "${saved.name}" · No existing Inbox messages matched`
                  : `Created rule "${saved.name}" · No existing Inbox messages matched`,
              });
              close();
              return;
            }
            onSaved?.(saved);
            onRunPreview?.(saved, preview);
            close();
          },
          onError: (err) => {
            showToast({
              tone: 'error',
              message: isEdit
                ? `Saved rule "${saved.name}", but could not check Inbox`
                : `Created rule "${saved.name}", but could not check Inbox`,
              detail: err instanceof Error ? err.message : undefined,
            });
            close();
          },
        },
      );
    };

    if (rule) {
      updateMutation.mutate(
        {
          id: rule.id,
          etag: initialETag,
          patch: {
            name: trimmedName,
            mail_account_id: mailAccountID,
            match_mode: matchMode,
            conditions: builtConditions,
            actions: builtActions,
            stop_processing: stopProcessing,
            show_as_view: showAsView,
            view_name: trimmedViewName,
          },
        },
        {
          onSuccess: handleAfterSave,
        },
      );
    } else {
      createMutation.mutate(
        {
          name: trimmedName,
          mail_account_id: mailAccountID,
          enabled: initial?.enabled ?? true,
          match_mode: matchMode,
          conditions: builtConditions,
          actions: builtActions,
          stop_processing: stopProcessing,
          show_as_view: showAsView,
          view_name: trimmedViewName,
        },
        {
          onSuccess: handleAfterSave,
        },
      );
    }
  }

  // Never disable an already-checked box so a prefilled conflict can always be unchecked.
  const moveDisabled =
    !selectedActions.move_to_folder &&
    (selectedActions.archive || selectedActions.trash || selectedActions.pin);
  const archiveDisabled =
    !selectedActions.archive &&
    (selectedActions.move_to_folder || selectedActions.trash || selectedActions.pin);
  const trashDisabled =
    !selectedActions.trash &&
    (selectedActions.move_to_folder || selectedActions.archive || selectedActions.pin);
  const pinDisabled = !selectedActions.pin && hasMoveAction;

  return (
    <Dialog
      title={rule ? 'Edit mail rule' : 'Create mail rule'}
      testID="mail-rule-dialog"
      close={close}
      initialFocus={nameRef}
      finalFocus={finalFocus}
    >
      <form
        className="mail-rule-dialog-form"
        data-testid="mail-rule-form"
        noValidate
        onSubmit={handleSubmit}
      >
        <div className="mail-rule-dialog-row">
          <div className="account-field">
            <label htmlFor={`${formID}-name`}>Rule name</label>
            <input
              ref={nameRef}
              id={`${formID}-name`}
              name="name"
              type="text"
              autoComplete="off"
              maxLength={100}
              required
              value={name}
              placeholder="e.g. Receipts, Newsletters"
              onChange={(event) => {
                clearErrors();
                setName(event.currentTarget.value);
              }}
            />
          </div>

          <div className="account-field">
            <label htmlFor={`${formID}-account`}>Account</label>
            <select
              id={`${formID}-account`}
              name="mail_account_id"
              data-testid="mail-rule-account-select"
              aria-invalid={accountIsMissing ? 'true' : undefined}
              value={mailAccountID}
              onChange={(event) => handleAccountChange(event.currentTarget.value)}
            >
              <option value="">All accounts</option>
              {accountIsMissing && (
                <option value={mailAccountID} disabled>
                  Removed account
                </option>
              )}
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name && account.name !== account.email
                    ? `${account.name} (${account.email})`
                    : account.email}
                </option>
              ))}
            </select>
            {accountIsMissing && (
              <p className="mail-rule-warning-text" data-testid="mail-rule-dialog-missing-account">
                <AlertTriangle size={14} aria-hidden="true" />
                This account was removed. Choose another account or All accounts.
              </p>
            )}
          </div>
        </div>

        <section className="mail-rule-section" aria-labelledby={`${formID}-conditions-title`}>
          <div className="mail-rule-section-header">
            <h3 id={`${formID}-conditions-title`} className="mail-rule-section-title">
              Conditions
            </h3>
            <label className="mail-rule-match-toggle">
              <span>Match</span>
              <select
                aria-label="Match mode"
                data-testid="mail-rule-match-mode"
                value={matchMode}
                onChange={(event) => {
                  clearErrors();
                  setMatchMode(event.currentTarget.value as MailRuleMatchMode);
                }}
              >
                <option value="all">all conditions</option>
                <option value="any">any condition</option>
              </select>
            </label>
          </div>

          <div className="mail-rule-conditions" data-testid="mail-rule-conditions">
            {conditions.map((cond, index) => {
              const ops = operatorsForField(cond.field);
              const boolOp = isBooleanOperator(cond.operator);
              return (
                <div
                  key={cond.key}
                  className="mail-rule-condition-row"
                  data-boolean={boolOp ? 'true' : undefined}
                  data-testid="mail-rule-condition-row"
                >
                  <select
                    aria-label={`Condition ${index + 1} field`}
                    value={cond.field}
                    onChange={(event) =>
                      handleConditionFieldChange(cond.key, event.currentTarget.value as MailRuleConditionField)
                    }
                  >
                    {RULE_FIELD_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label={`Condition ${index + 1} operator`}
                    value={cond.operator}
                    onChange={(event) =>
                      handleConditionOperatorChange(
                        cond.key,
                        event.currentTarget.value as MailRuleConditionOperator,
                      )
                    }
                  >
                    {ops.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>

                  {!boolOp && (
                    <input
                      type="text"
                      aria-label={`Condition ${index + 1} value`}
                      maxLength={500}
                      value={cond.value}
                      placeholder={
                        cond.field === 'from'
                          ? 'sender@example.com'
                          : cond.field === 'mailing_list'
                            ? 'list-id.example.com'
                            : 'Value to match'
                      }
                      onChange={(event) =>
                        handleConditionValueChange(cond.key, event.currentTarget.value)
                      }
                    />
                  )}

                  <button
                    type="button"
                    className="icon-button"
                    disabled={conditions.length <= 1}
                    aria-label={`Remove condition ${index + 1}`}
                    onClick={() => removeCondition(cond.key)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>

          <div>
            <button
              type="button"
              className="secondary-button"
              data-testid="mail-rule-add-condition"
              disabled={conditions.length >= MAX_CONDITIONS}
              onClick={addCondition}
            >
              <Plus size={14} aria-hidden="true" />Add condition
            </button>
          </div>
        </section>

        <section className="mail-rule-section" aria-labelledby={`${formID}-actions-title`}>
          <h3 id={`${formID}-actions-title`} className="mail-rule-section-title">
            Actions
          </h3>
          <div className="mail-rule-actions-grid" data-testid="mail-rule-actions">
            <div className="mail-rule-action-row">
              <label
                className="mail-rule-action-check"
                data-disabled={moveDisabled ? 'true' : undefined}
              >
                <input
                  type="checkbox"
                  checked={selectedActions.move_to_folder}
                  disabled={moveDisabled}
                  data-testid="mail-rule-action-move_to_folder"
                  onChange={(event) => toggleAction('move_to_folder', event.currentTarget.checked)}
                />
                <span>Move to folder</span>
              </label>

              {selectedActions.move_to_folder && (
                <div className="mail-rule-folder-picker">
                  {mailAccountID === '' ? (
                    <p className="mail-rule-hint" data-testid="mail-rule-move-needs-account">
                      Select a specific account above to choose a destination folder.
                    </p>
                  ) : (
                    <>
                      <select
                        aria-label="Destination folder"
                        data-testid="mail-rule-folder-select"
                        value={effectiveMoveFolderID}
                        disabled={foldersQuery.isPending || eligibleFolders.length === 0}
                        onChange={(event) => {
                          clearErrors();
                          setMoveFolderID(event.currentTarget.value);
                        }}
                      >
                        <option value="">
                          {foldersQuery.isPending
                            ? 'Loading folders…'
                            : eligibleFolders.length === 0
                              ? 'No eligible folders'
                              : 'Choose a folder…'}
                        </option>
                        {eligibleFolders.map((folder) => (
                          <option key={folder.id} value={folder.id}>
                            {folderOptionLabel(folder)}
                          </option>
                        ))}
                      </select>
                      {(rule?.missing_folder || folderIsMissing) && !effectiveMoveFolderID && (
                        <p className="mail-rule-warning-text" data-testid="mail-rule-dialog-missing-folder">
                          <AlertTriangle size={14} aria-hidden="true" />
                          The previous target folder is missing. Choose another folder.
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <label
              className="mail-rule-action-check"
              data-disabled={archiveDisabled ? 'true' : undefined}
            >
              <input
                type="checkbox"
                checked={selectedActions.archive}
                disabled={archiveDisabled}
                data-testid="mail-rule-action-archive"
                onChange={(event) => toggleAction('archive', event.currentTarget.checked)}
              />
              <span>Archive</span>
            </label>

            <label
              className="mail-rule-action-check"
              data-disabled={trashDisabled ? 'true' : undefined}
            >
              <input
                type="checkbox"
                checked={selectedActions.trash}
                disabled={trashDisabled}
                data-testid="mail-rule-action-trash"
                onChange={(event) => toggleAction('trash', event.currentTarget.checked)}
              />
              <span>Move to Trash</span>
            </label>

            <label className="mail-rule-action-check">
              <input
                type="checkbox"
                checked={selectedActions.mark_read}
                data-testid="mail-rule-action-mark_read"
                onChange={(event) => toggleAction('mark_read', event.currentTarget.checked)}
              />
              <span>Mark as read</span>
            </label>

            <label className="mail-rule-action-check">
              <input
                type="checkbox"
                checked={selectedActions.star}
                data-testid="mail-rule-action-star"
                onChange={(event) => toggleAction('star', event.currentTarget.checked)}
              />
              <span>Star</span>
            </label>

            <label
              className="mail-rule-action-check"
              data-disabled={pinDisabled ? 'true' : undefined}
            >
              <input
                type="checkbox"
                checked={selectedActions.pin}
                disabled={pinDisabled}
                data-testid="mail-rule-action-pin"
                onChange={(event) => toggleAction('pin', event.currentTarget.checked)}
              />
              <span>Pin to Inbox</span>
            </label>

            <p className="mail-rule-hint">
              A rule can use at most one filing action (Move, Archive, or Trash). Pin stays in Inbox
              and cannot be combined with a filing action.
            </p>
          </div>
        </section>

        <section className="mail-rule-section" aria-labelledby={`${formID}-view-title`}>
          <h3 id={`${formID}-view-title`} className="mail-rule-section-title">
            Mail view
          </h3>
          <div className="mail-rule-view-block">
            <label className="mail-rule-action-check">
              <input
                type="checkbox"
                name="show_as_view"
                checked={showAsView}
                disabled={pending}
                data-testid="mail-rule-show-as-view"
                onChange={(event) => {
                  clearErrors();
                  setShowAsView(event.currentTarget.checked);
                }}
              />
              <span>Show matching mail as a view</span>
            </label>

            {showAsView && (
              <div className="mail-rule-view-name-field">
                <label htmlFor={`${formID}-view-name`}>
                  View name <span className="mail-rule-optional">(optional)</span>
                </label>
                <input
                  id={`${formID}-view-name`}
                  name="view_name"
                  type="text"
                  autoComplete="off"
                  maxLength={100}
                  disabled={pending}
                  data-testid="mail-rule-view-name"
                  aria-describedby={`${formID}-view-help`}
                  value={viewName}
                  placeholder={name.trim() || 'Same as rule name'}
                  onChange={(event) => {
                    clearErrors();
                    setViewName(event.currentTarget.value);
                  }}
                />
                <p id={`${formID}-view-help`} className="mail-rule-hint">
                  Appears under Views in Mail and shows matching mail in your Inbox, plus mail in the
                  folder this rule moves it to. Existing mail is added without changing your Inbox.
                </p>
              </div>
            )}
          </div>
        </section>

        <div className="mail-rule-options">
          <label className="mail-rule-action-check">
            <input
              type="checkbox"
              checked={stopProcessing}
              disabled={pending}
              data-testid="mail-rule-stop-processing"
              onChange={(event) => {
                clearErrors();
                setStopProcessing(event.currentTarget.checked);
              }}
            />
            <span>Stop processing more rules when this rule matches</span>
          </label>

          {hasAnyInboxAction && (
            <label className="mail-rule-action-check">
              <input
                type="checkbox"
                checked={applyExisting}
                disabled={pending}
                data-testid="mail-rule-apply-existing"
                onChange={(event) => {
                  clearErrors();
                  setApplyExisting(event.currentTarget.checked);
                }}
              />
              <span>Also apply to existing Inbox messages</span>
            </label>
          )}
        </div>

        <ActionError error={displayError} />

        <div className="mail-rule-dialog-footer">
          <button type="button" className="secondary-button" disabled={pending} onClick={close}>
            Cancel
          </button>
          <SubmitButton pending={pending} disabled={waitingOnFolders}>
            {previewRunMutation.isPending ? 'Checking Inbox…' : rule ? 'Save rule' : 'Create rule'}
          </SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}
