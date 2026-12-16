import { BookUser, Clock, TriangleAlert, X } from 'lucide-react';
import { useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useDateTimePreferences } from '../../lib/date-time';
import { formatScheduledTime } from '../time-presets';
import type { RecipientSuggestion } from './recipient-suggestions';
import type { SendCheck } from './send-checks';
import './send-checks.css';

interface MissingRecipientPickerProps {
  candidateName: string;
  matches: readonly RecipientSuggestion[];
  disabled?: boolean;
  onPick: (match: RecipientSuggestion) => void;
}

function MissingRecipientPicker({ candidateName, matches, disabled, onPick }: MissingRecipientPickerProps) {
  const menuID = useId();
  const headingID = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);

  const items = () =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);

  const close = () => {
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
      return;
    }
    const list = items();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = (at + 1) % list.length;
    else if (event.key === 'ArrowUp') next = (at - 1 + list.length) % list.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = list.length - 1;
    else if (event.key === 'Tab') close();
    if (next >= 0) {
      event.preventDefault();
      list[next]?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="secondary-button compose-send-check-action"
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={disabled}
        popoverTarget={menuID}
        data-testid="compose-send-check-add-picker"
      >
        Add {candidateName}…
      </button>
      <div
        ref={menuRef}
        id={menuID}
        popover="auto"
        className="compose-send-check-picker"
        onToggle={(event) => {
          const opened = event.newState === 'open';
          setExpanded(opened);
          if (opened) {
            queueMicrotask(() => items()[0]?.focus());
          }
        }}
      >
        <p id={headingID} className="compose-send-check-picker-heading">
          Add {candidateName} to Cc
        </p>
        <div role="menu" aria-labelledby={headingID} onKeyDown={onMenuKeyDown}>
          {matches.map((item) => {
            const Icon = item.source === 'contact' ? BookUser : Clock;
            return (
              <button
                key={item.address}
                type="button"
                role="menuitem"
                className="compose-send-check-picker-item"
                onClick={() => {
                  close();
                  onPick(item);
                }}
              >
                <Icon size={14} aria-hidden="true" className="compose-send-check-picker-icon" />
                <span className="compose-send-check-picker-text">
                  {item.name && <span className="compose-send-check-picker-name">{item.name}</span>}
                  <span className="compose-send-check-picker-address">{item.address}</span>
                </span>
                <span className="compose-send-check-picker-source">
                  {item.source === 'contact' ? item.address_book || 'Contact' : 'Recent'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}

export interface SendChecksStripProps {
  checks: readonly SendCheck[];
  paused: boolean;
  zone: string;
  disabled?: boolean;
  stripRef: RefObject<HTMLDivElement | null>;
  onAttachFile: () => void;
  onAddRecipientToCc: (match: RecipientSuggestion) => void;
  onAddSubject: () => void;
  onEditMessage: () => void;
  onPickAnotherTime: () => void;
  onDismiss: (dismissKey: string) => void;
}

function dismissAriaLabel(check: SendCheck): string {
  switch (check.kind) {
    case 'forgotten_attachment':
      return 'Dismiss forgotten attachment check';
    case 'missing_recipient':
      return `Dismiss missing recipient check for ${check.candidateName}`;
    case 'empty_subject':
      return 'Dismiss empty subject check';
    case 'relative_day_schedule':
      return 'Dismiss scheduled date check';
  }
}

export function SendChecksStrip({
  checks,
  paused,
  zone,
  disabled,
  stripRef,
  onAttachFile,
  onAddRecipientToCc,
  onAddSubject,
  onEditMessage,
  onPickAnotherTime,
  onDismiss,
}: SendChecksStripProps) {
  const dateTimePrefs = useDateTimePreferences();

  const describeCheck = (check: SendCheck): string => {
    if (check.kind === 'forgotten_attachment') {
      return 'You mentioned an attachment, but no file is attached.';
    }
    if (check.kind === 'missing_recipient') {
      if (check.matches.length === 1) {
        const only = check.matches[0]!;
        return `You mentioned adding ${check.candidateName} (${only.address}), who isn't a recipient yet.`;
      }
      return `You mentioned adding ${check.candidateName}, who isn't a recipient yet.`;
    }
    if (check.kind === 'empty_subject') {
      return 'This message has no subject.';
    }
    const when = formatScheduledTime(check.deliverAt, zone, dateTimePrefs);
    return `Your message says "${check.matchedPhrase}", but it's scheduled for ${when}.`;
  };

  // Keep an empty polite live region mounted at all times so screen readers
  // reliably announce the first live check as soon as it appears.
  const announcement = checks.map(describeCheck).join(' ');

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {checks.length > 0 && (
        <div
          ref={stripRef}
          tabIndex={-1}
          role="region"
          aria-label="Send checks"
          className="compose-send-checks"
          data-paused={paused ? '' : undefined}
          data-testid="compose-send-checks"
        >
          <ul className="compose-send-checks-list">
            {checks.map((check) => {
              const message = describeCheck(check);
              let actions = null;

              if (check.kind === 'forgotten_attachment') {
                actions = (
                  <button
                    type="button"
                    className="secondary-button compose-send-check-action"
                    disabled={disabled}
                    onClick={onAttachFile}
                  >
                    Attach file
                  </button>
                );
              } else if (check.kind === 'missing_recipient') {
                if (check.matches.length === 1) {
                  const only = check.matches[0]!;
                  actions = (
                    <button
                      type="button"
                      className="secondary-button compose-send-check-action"
                      disabled={disabled}
                      onClick={() => onAddRecipientToCc(only)}
                    >
                      Add {check.candidateName} to Cc
                    </button>
                  );
                } else {
                  actions = (
                    <MissingRecipientPicker
                      candidateName={check.candidateName}
                      matches={check.matches}
                      disabled={disabled}
                      onPick={onAddRecipientToCc}
                    />
                  );
                }
              } else if (check.kind === 'empty_subject') {
                actions = (
                  <button
                    type="button"
                    className="secondary-button compose-send-check-action"
                    disabled={disabled}
                    onClick={onAddSubject}
                  >
                    Add subject
                  </button>
                );
              } else if (check.kind === 'relative_day_schedule') {
                actions = (
                  <>
                    <button
                      type="button"
                      className="secondary-button compose-send-check-action"
                      disabled={disabled}
                      onClick={onEditMessage}
                    >
                      Edit message
                    </button>
                    <button
                      type="button"
                      className="secondary-button compose-send-check-action"
                      disabled={disabled}
                      onClick={onPickAnotherTime}
                    >
                      Pick another time
                    </button>
                  </>
                );
              }

              return (
                <li
                  key={check.dismissKey}
                  className="compose-send-check"
                  data-check={check.kind}
                  data-testid={`compose-send-check-${check.kind}`}
                >
                  <TriangleAlert size={14} aria-hidden="true" className="compose-send-check-icon" />
                  <p className="compose-send-check-text">{message}</p>
                  <div className="compose-send-check-actions">
                    {actions}
                    <button
                      type="button"
                      className="icon-button compose-send-check-dismiss"
                      aria-label={dismissAriaLabel(check)}
                      title="Dismiss"
                      disabled={disabled}
                      onClick={() => onDismiss(check.dismissKey)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}
