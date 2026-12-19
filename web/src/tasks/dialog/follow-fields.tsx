import { useId, useRef, type ReactNode } from 'react';
import { Dialog } from '../../components/ui/dialog';
import type { TaskFollow } from '../api/types';
import { FOLLOW_DIALOG_LEAD_OPTIONS, followDetachPrompt, formatFollowLead } from '../follow';
import './dialog.css';

export function FollowLeadField({
  follow,
  disabled = false,
  onChange,
  footer,
}: {
  follow: TaskFollow;
  disabled?: boolean;
  onChange: (days: number) => void;
  footer?: ReactNode;
}) {
  const selectID = useId();
  const currentDays = follow.show_days_before ?? 0;
  const hasCustom =
    currentDays > 0 && !FOLLOW_DIALOG_LEAD_OPTIONS.some((opt) => opt.days === currentDays);

  return (
    <div className="task-field" data-testid="task-follow-lead-field">
      <label className="task-field-label" htmlFor={selectID}>
        Show on Board from
      </label>
      <select
        id={selectID}
        aria-label="Show on Board from"
        data-testid="task-dialog-follow-lead"
        disabled={disabled}
        value={String(currentDays)}
        onChange={(event) => {
          const parsed = Number.parseInt(event.currentTarget.value, 10);
          if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 365) {
            onChange(parsed);
          }
        }}
      >
        {FOLLOW_DIALOG_LEAD_OPTIONS.map((opt) => (
          <option key={opt.days} value={String(opt.days)}>
            {opt.label}
          </option>
        ))}
        {hasCustom && (
          <option value={String(currentDays)}>{formatFollowLead(currentDays)}</option>
        )}
      </select>
      {footer}
    </div>
  );
}

export function FollowDetachConfirmDialog({
  follow,
  onCancel,
  onProceed,
}: {
  follow: TaskFollow;
  onCancel: () => void;
  onProceed: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const prompt = followDetachPrompt(follow);
  const targetKindWord = follow.kind === 'birthday' ? 'birthday' : 'event';

  return (
    <Dialog
      title={prompt}
      testID="task-follow-detach-dialog"
      close={onCancel}
      initialFocus={cancelRef}
    >
      <div className="task-follow-detach-body">
        <p className="task-follow-detach-message">
          This task will use your date and won’t move if the {targetKindWord} changes. The {targetKindWord} itself won’t be changed.
        </p>
        <div className="task-follow-detach-actions">
          <button
            ref={cancelRef}
            type="button"
            className="secondary-button"
            data-testid="task-follow-detach-cancel"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            data-testid="task-follow-detach-proceed"
            onClick={onProceed}
          >
            Proceed
          </button>
        </div>
      </div>
    </Dialog>
  );
}
