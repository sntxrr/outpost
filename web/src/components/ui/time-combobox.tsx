/*
 * TimeCombobox: shared wall-clock time combobox built on @base-ui/react/combobox
 * with a top-layer Portal + Positioner (flip/shift collision handling).
 *
 * Honors Outpost's 12h/24h preference reactively, shows the full scrollable
 * 15- or 30-minute option list even when pre-filled (auto-scrolling to the
 * active or nearest option), supports optional duration and next-day midnight
 * labels, preserves non-zero seconds via the HH:MM[:SS] value model, commits
 * typed edits only on pick/blur/Enter (ignoring IME composition), and keeps
 * parent popovers/dialogs open when Escape closes the list or reverts a draft.
 */
import { Combobox } from '@base-ui/react/combobox';
import { ChevronDown, X } from 'lucide-react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import {
  buildClockTimeOptions,
  findNearestOptionIndex,
  formatClockTimeValue,
  minutesToClockTime,
  normalizeClockTimeValue,
  parseClockTimeParts,
  partsToClockTimeValue,
  type ClockTimeSuggestion,
} from '../../lib/clock-time';
import {
  getDateTimePreferences,
  subscribeDateTimePreferences,
  type TimeFormat,
} from '../../lib/date-time';
import './time-combobox.css';

export interface TimeComboboxProps {
  /** Canonical `'HH:MM'`, `'HH:MM:SS'` (non-zero seconds only), `'24:00'` (when `allowMidnightEnd`), or `''`. */
  value: string;
  /** Called when a valid time is committed via pick, Enter, blur, or clear. */
  onChange: (nextValue: string) => void;
  /** Accessible label for the input (and default popup/clear labels). */
  label?: string;
  /** Associates the input with an external `<label htmlFor={id}>`. */
  id?: string;
  /** Optional form field name; renders a hidden input carrying the canonical value. */
  name?: string;
  /** Accessible label for the listbox popup. */
  popupLabel?: string;
  /** Displayed when `value` is empty. Defaults to `'Select time'`. */
  placeholder?: string;
  /** Optional clock format override. Defaults to the user's saved `timeFormat` preference. */
  timeFormat?: TimeFormat;
  /** Interval between dropdown options (15 or 30 minutes). Defaults to 30, or 15 when `showDuration` is true. */
  stepMinutes?: 15 | 30;
  /** Inclusive minimum selectable time in minutes (`0..1439`). */
  minMinutes?: number;
  /** Inclusive maximum selectable time in minutes (`0..1440`). */
  maxMinutes?: number;
  /** Reference time in minutes (e.g. event Start time) for context-aware 12h shorthand and duration labels. */
  referenceMinutes?: number;
  /** Show duration labels (`15 min`, `1 hr`, ...) beside each option relative to `referenceMinutes`. */
  showDuration?: boolean;
  /** Allow `24:00` (next-day midnight) and display it as `12:00 AM (+1 day)` / `00:00 (+1 day)`. */
  allowMidnightEnd?: boolean;
  /** Show inline clear button and allow clearing via empty text input. */
  allowClear?: boolean;
  /** Accessible label for the inline clear button. */
  clearLabel?: string;
  /** Optional `data-testid` for the inline clear button. */
  clearTestID?: string;
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  /** Marks the control invalid (`aria-invalid="true"` + `var(--status-err)` border). */
  invalid?: boolean;
  /** External validation error message rendered below the control with `role="alert"`. */
  error?: string;
  /** Notifies parent forms whenever local parse/validity state changes so submission can be blocked. */
  onValidityChange?: (valid: boolean, errorMessage: string) => void;
  /** Additional `aria-describedby` IDs merged with the error message ID when an error is shown. */
  describedBy?: string;
  /** Explicit `aria-labelledby` IDs for callers pairing custom label elements. */
  labelledBy?: string;
  /** Visual density (`'default'` matches standard form inputs; `'compact'` fits toolbars and dialogs). */
  size?: 'default' | 'compact';
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  /** Optional portal container override. Omit to use default top-layer portal. */
  portalContainer?: HTMLElement | null;
  /** Controlled open state. */
  open?: boolean;
  /** Called when the popup opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Applied as `data-testid` on the input (popup uses `${testID}-popup`, error uses `${testID}-error`). */
  testID?: string;
  className?: string;
  inputClassName?: string;
  onBlur?: () => void;
}

export type TimeComboboxCommitResult =
  | { ok: true; value: string }
  | { ok: false; error: string };

export type TimeComboboxKeyAction =
  | 'ignore'
  | 'base-ui-select'
  | 'commit-draft'
  | 'block-submit'
  | 'escape-consume'
  | 'passthrough';

export type TimeComboboxOpenChangeAction =
  | 'revert-and-close'
  | 'clear-draft-and-close'
  | 'commit-draft-and-close'
  | 'suppress-focus-and-close'
  | 'set-open';

export type TimeComboboxInputChangeAction =
  | 'update-draft'
  | 'allow-escape-propagation'
  | 'ignore';

export type TimeComboboxValueChangeAction =
  | 'commit-option'
  | 'allow-escape-propagation'
  | 'ignore';

/** Resolves whether the TimeCombobox popup may transition to `requestedOpen`. */
export function resolveTimeComboboxOpenChange(input: {
  requestedOpen: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  hasOptions?: boolean;
}): boolean {
  if (input.requestedOpen && (input.disabled || input.readOnly || input.hasOptions === false)) {
    return false;
  }
  return input.requestedOpen;
}

/** Routes Base UI's `onOpenChange` reasons for escape revert, item pick, touch outside-press commit, and trigger close. */
export function resolveTimeComboboxOpenChangeAction(input: {
  nextOpen: boolean;
  reason?: string;
  hasDraft: boolean;
}): TimeComboboxOpenChangeAction {
  if (!input.nextOpen) {
    if (input.reason === 'escape-key') return 'revert-and-close';
    if (input.reason === 'item-press') return 'clear-draft-and-close';
    if (input.reason === 'trigger-press') return 'suppress-focus-and-close';
    if ((input.reason === 'outside-press' || input.reason === 'focus-out') && input.hasDraft) {
      return 'commit-draft-and-close';
    }
  }
  return 'set-open';
}

/** Routes Base UI's `onInputValueChange` so only user typing (`input-change`) updates the draft, never post-close `input-clear`. */
export function resolveTimeComboboxInputChange(input: {
  reason?: string;
  open: boolean;
  hasDraft: boolean;
  hasLocalError: boolean;
}): TimeComboboxInputChangeAction {
  if (input.reason === 'escape-key') {
    return !input.open && !input.hasDraft && !input.hasLocalError ? 'allow-escape-propagation' : 'ignore';
  }
  if (input.reason === 'input-change') return 'update-draft';
  return 'ignore';
}

/** Routes Base UI's `onValueChange` so only real option picks (`item-press`) commit values. */
export function resolveTimeComboboxValueChange(input: {
  reason?: string;
  hasOption: boolean;
  interactive: boolean;
  open: boolean;
  hasDraft: boolean;
  hasLocalError: boolean;
}): TimeComboboxValueChangeAction {
  if (input.reason === 'escape-key') {
    return !input.open && !input.hasDraft && !input.hasLocalError ? 'allow-escape-propagation' : 'ignore';
  }
  if (input.reason === 'item-press' && input.hasOption && input.interactive) {
    return 'commit-option';
  }
  return 'ignore';
}

/** True when input blur should commit an in-progress draft and notify `onBlur`. */
export function shouldCommitTimeComboboxOnBlur(input: {
  pointerInPopup: boolean;
  focusInsideControl: boolean;
  focusInsidePopup: boolean;
}): boolean {
  return !input.pointerInPopup && !input.focusInsideControl && !input.focusInsidePopup;
}

/** Resolves whether clearing the current value is permitted. */
export function canClearTimeCombobox(input: {
  value: string;
  draftText?: string;
  allowClear?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}): boolean {
  return Boolean(
    input.allowClear
    && !input.disabled
    && !input.readOnly
    && (Boolean(input.value) || Boolean(input.draftText?.trim())),
  );
}

/** Parses and validates typed TimeCombobox text on commit (`blur` or `Enter`). */
export function commitTimeComboboxText(input: {
  text: string;
  currentValue: string;
  timeFormat: TimeFormat;
  referenceMinutes?: number;
  allowMidnightEnd?: boolean;
  allowClear?: boolean;
  required?: boolean;
  minMinutes?: number;
  maxMinutes?: number;
}): TimeComboboxCommitResult {
  const {
    text,
    currentValue,
    timeFormat,
    referenceMinutes,
    allowMidnightEnd = false,
    allowClear = false,
    required = false,
    minMinutes,
    maxMinutes,
  } = input;

  const trimmed = text.trim();
  if (!trimmed) {
    if (allowClear && !required) return { ok: true, value: '' };
    if (!required && !currentValue) return { ok: true, value: '' };
    return { ok: false, error: 'Enter a time.' };
  }

  const parts = parseClockTimeParts(trimmed, {
    timeFormat,
    referenceMinutes,
    allowMidnightEnd,
  });
  if (!parts) {
    if (!allowMidnightEnd && parseClockTimeParts(trimmed, { timeFormat, referenceMinutes, allowMidnightEnd: true })) {
      return {
        ok: false,
        error:
          timeFormat === '24h'
            ? 'Enter a time between 00:00 and 23:59 (24:00 is not allowed).'
            : 'Enter a time between 12:00 AM and 11:59 PM (24:00 is not allowed).',
      };
    }
    return {
      ok: false,
      error:
        timeFormat === '24h'
          ? 'Enter a valid time (for example 09:00 or 14:30).'
          : 'Enter a valid time (for example 9:00 AM or 2:30 PM).',
    };
  }

  const totalMinutes = parts.hours * 60 + parts.minutes;
  if (minMinutes !== undefined && totalMinutes < minMinutes) {
    const minLabel = formatClockTimeValue(minutesToClockTime(minMinutes), timeFormat);
    return { ok: false, error: `Time must be at or after ${minLabel}.` };
  }
  if (maxMinutes !== undefined && totalMinutes > maxMinutes) {
    const maxLabel = formatClockTimeValue(
      minutesToClockTime(maxMinutes, { allowMidnightEnd }),
      timeFormat,
      { allowMidnightEnd },
    );
    return { ok: false, error: `Time must be at or before ${maxLabel}.` };
  }

  return { ok: true, value: partsToClockTimeValue(parts) };
}

/** Pure keyboard decision helper for IME-safe Enter commits and layered Escape handling. */
export function resolveTimeComboboxKeyAction(input: {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  open: boolean;
  hasHighlightedOption: boolean;
  hasDraft: boolean;
  hasError: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}): TimeComboboxKeyAction {
  if (input.disabled || input.readOnly) return 'ignore';
  if ((input.isComposing || input.keyCode === 229) && (input.key === 'Enter' || input.key === 'Escape')) {
    return 'ignore';
  }
  if (input.key === 'Enter') {
    if (input.open && input.hasHighlightedOption) return 'base-ui-select';
    if (input.hasDraft) return 'commit-draft';
    if (input.hasError) return 'block-submit';
    return 'passthrough';
  }
  if (input.key === 'Escape') {
    if (input.open || input.hasDraft || input.hasError) return 'escape-consume';
    return 'passthrough';
  }
  return 'passthrough';
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function TimeCombobox({
  value,
  onChange,
  label,
  id,
  name,
  popupLabel,
  placeholder = 'Select time',
  timeFormat,
  stepMinutes,
  minMinutes,
  maxMinutes,
  referenceMinutes,
  showDuration = false,
  allowMidnightEnd = false,
  allowClear = false,
  clearLabel,
  clearTestID,
  required = false,
  disabled = false,
  readOnly = false,
  invalid = false,
  error,
  onValidityChange,
  describedBy,
  labelledBy,
  size = 'default',
  side = 'bottom',
  align = 'start',
  portalContainer,
  open,
  onOpenChange,
  testID,
  className,
  inputClassName,
  onBlur,
}: TimeComboboxProps) {
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const resolvedTimeFormat = timeFormat ?? prefs.timeFormat;
  const comboboxId = useId();
  const errorId = useId();

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [draftText, setDraftText] = useState<string | undefined>(undefined);
  const [localError, setLocalError] = useState('');
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const [inTopLayer, setInTopLayer] = useState(false);
  const [modalDialogEl, setModalDialogEl] = useState<HTMLElement | null>(null);

  const controlRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const highlightedOptionRef = useRef<ClockTimeSuggestion | undefined>(undefined);
  const suppressFocusOpenRef = useRef(false);
  const pointerInPopupRef = useRef(false);
  const prevValueRef = useRef(value);
  const lastValidityRef = useRef<{ valid: boolean; error: string }>({ valid: true, error: '' });

  const normalizedValue = normalizeClockTimeValue(value, { allowMidnightEnd });
  const interactive = !disabled && !readOnly;

  const notifyValidity = (valid: boolean, errorMessage: string) => {
    if (
      lastValidityRef.current.valid === valid
      && lastValidityRef.current.error === errorMessage
    ) {
      return;
    }
    lastValidityRef.current = { valid, error: errorMessage };
    onValidityChange?.(valid, errorMessage);
  };

  // Sync draft/error when parent updates `value` externally.
  useEffect(() => {
    if (prevValueRef.current !== value) {
      prevValueRef.current = value;
      setDraftText(undefined);
      setLocalError('');
      notifyValidity(true, '');
    }
  }, [value]);

  const options = useMemo(
    () =>
      buildClockTimeOptions({
        format: resolvedTimeFormat,
        stepMinutes,
        minMinutes,
        maxMinutes,
        referenceMinutes,
        showDuration,
        allowMidnightEnd,
      }),
    [resolvedTimeFormat, stepMinutes, minMinutes, maxMinutes, referenceMinutes, showDuration, allowMidnightEnd],
  );

  const hasOptions = options.length > 0;
  const isOpen = interactive && hasOptions ? (open ?? uncontrolledOpen) : false;

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === normalizedValue) ?? null,
    [options, normalizedValue],
  );

  const formattedValue = normalizedValue
    ? formatClockTimeValue(normalizedValue, resolvedTimeFormat, { allowMidnightEnd })
    : '';
  const inputDisplay = draftText !== undefined ? draftText : formattedValue;

  const setOpenState = (next: boolean) => {
    const allowed = resolveTimeComboboxOpenChange({
      requestedOpen: next,
      disabled,
      readOnly,
      hasOptions,
    });
    if (next && !allowed) return;
    if (!allowed) highlightedOptionRef.current = undefined;
    if (open === undefined) setUncontrolledOpen(allowed);
    onOpenChange?.(allowed);
  };

  // When rendered inside a native modal <dialog> or Base UI .dialog, portal inside that
  // dialog so the popup stays outside modal inert subtrees and dialog outside-press traps.
  useIsomorphicLayoutEffect(() => {
    if (portalContainer) {
      setModalDialogEl(null);
      return;
    }
    const dialog = controlRef.current?.closest('dialog:modal, .dialog');
    setModalDialogEl(dialog instanceof HTMLElement ? dialog : null);
  }, [isOpen, portalContainer]);

  const resolvedPortalContainer = portalContainer ?? modalDialogEl ?? undefined;

  // Promote the portaled popup to the browser top layer for the full mounted lifetime
  // of `portalEl` (including the 120ms close fade-out) so it renders above modal <dialog>s,
  // Popovers, and overflow containers and never jumps during exit.
  useIsomorphicLayoutEffect(() => {
    if (!portalEl || typeof portalEl.showPopover !== 'function') {
      setInTopLayer(false);
      return;
    }
    portalEl.setAttribute('popover', 'manual');
    try {
      if (!portalEl.matches(':popover-open')) portalEl.showPopover();
    } catch {
      portalEl.removeAttribute('popover');
      setInTopLayer(false);
      return;
    }
    setInTopLayer(true);
    return () => {
      try {
        if (portalEl.matches(':popover-open')) portalEl.hidePopover();
      } catch {
        // Ignore if already disconnected.
      }
      portalEl.removeAttribute('popover');
      setInTopLayer(false);
    };
  }, [portalEl]);

  // Auto-scroll the option list to the active (or nearest) time whenever the popup opens.
  useIsomorphicLayoutEffect(() => {
    if (!isOpen) return;
    const scrollToTarget = () => {
      const list = listRef.current;
      if (!list) return;
      let targetValue = normalizedValue;
      if (draftText !== undefined) {
        const parsedDraft = parseClockTimeParts(draftText, {
          timeFormat: resolvedTimeFormat,
          referenceMinutes,
          allowMidnightEnd,
        });
        if (parsedDraft) targetValue = partsToClockTimeValue(parsedDraft);
      }
      const idx = findNearestOptionIndex(options, targetValue, allowMidnightEnd);
      if (idx < 0) return;
      const item = list.querySelector<HTMLElement>(`[data-option-index="${idx}"]`);
      if (!item) return;
      // Adjust scrollTop directly so only the listbox scrolls (never jumping outer containers).
      list.scrollTop = Math.max(0, item.offsetTop - Math.floor((list.clientHeight - item.offsetHeight) / 2));
    };
    scrollToTarget();
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollToTarget) : 0;
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    };
  }, [isOpen, normalizedValue, options, resolvedTimeFormat, referenceMinutes, allowMidnightEnd]);

  const commitDraft = (rawText: string): boolean => {
    const result = commitTimeComboboxText({
      text: rawText,
      currentValue: normalizedValue,
      timeFormat: resolvedTimeFormat,
      referenceMinutes,
      allowMidnightEnd,
      allowClear,
      required,
      minMinutes,
      maxMinutes,
    });
    if (!result.ok) {
      setDraftText(rawText);
      setLocalError(result.error);
      notifyValidity(false, result.error);
      return false;
    }
    setDraftText(undefined);
    setLocalError('');
    notifyValidity(true, '');
    if (result.value !== normalizedValue) {
      prevValueRef.current = result.value;
      onChange(result.value);
    }
    return true;
  };

  const revertDraftAndClose = () => {
    setDraftText(undefined);
    setLocalError('');
    notifyValidity(true, '');
    setOpenState(false);
  };

  const suppressNextFocusOpen = () => {
    suppressFocusOpenRef.current = true;
    queueMicrotask(() => {
      suppressFocusOpenRef.current = false;
    });
  };

  const handleClear = () => {
    if (!canClearTimeCombobox({ value: normalizedValue, draftText, allowClear, disabled, readOnly })) return;
    setDraftText(undefined);
    setLocalError('');
    notifyValidity(true, '');
    suppressNextFocusOpen();
    setOpenState(false);
    if (normalizedValue !== '') {
      prevValueRef.current = '';
      onChange('');
    }
    inputRef.current?.focus();
  };

  const effectiveError = localError || error || '';
  const hasError = Boolean(invalid || effectiveError);
  const mergedDescribedBy = [describedBy, effectiveError ? errorId : undefined].filter(Boolean).join(' ') || undefined;
  const resolvedPopupLabel = popupLabel ?? (label ? `${label} options` : 'Time options');
  const resolvedClearLabel = clearLabel ?? (label ? `Clear ${label.toLowerCase()}` : 'Clear time');
  const canClear = canClearTimeCombobox({ value: normalizedValue, draftText, allowClear, disabled, readOnly });

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const action = resolveTimeComboboxKeyAction({
      key: event.key,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.keyCode,
      open: isOpen,
      hasHighlightedOption: highlightedOptionRef.current !== undefined,
      hasDraft: draftText !== undefined,
      hasError: Boolean(localError),
      disabled,
      readOnly,
    });

    if (action === 'ignore' || action === 'base-ui-select' || action === 'passthrough') {
      return;
    }

    if (action === 'commit-draft') {
      event.preventDefault();
      const committed = commitDraft(event.currentTarget.value);
      if (committed) {
        setOpenState(false);
      }
      return;
    }

    if (action === 'block-submit') {
      event.preventDefault();
      return;
    }

    if (action === 'escape-consume') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      revertDraftAndClose();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLInputElement>) => {
    const nextFocus = event.relatedTarget;
    const focusInsideControl = nextFocus instanceof Node && Boolean(controlRef.current?.contains(nextFocus));
    const focusInsidePopup = nextFocus instanceof Node && Boolean(popupRef.current?.contains(nextFocus));
    if (
      !shouldCommitTimeComboboxOnBlur({
        pointerInPopup: pointerInPopupRef.current,
        focusInsideControl,
        focusInsidePopup,
      })
    ) {
      return;
    }
    if (draftText !== undefined) {
      commitDraft(event.currentTarget.value);
    }
    onBlur?.();
  };

  return (
    <div
      className={'time-combobox' + (className ? ' ' + className : '')}
      data-size={size}
    >
      <div ref={controlRef} className="time-combobox-control">
        <Combobox.Root<ClockTimeSuggestion>
          items={options}
          filter={null}
          value={selectedOption}
          isItemEqualToValue={(item, val) => item.value === val.value}
          itemToStringLabel={(item) => item.display}
          itemToStringValue={(item) => item.value}
          inputValue={inputDisplay}
          open={isOpen}
          openOnInputClick={interactive && hasOptions}
          disabled={disabled}
          readOnly={readOnly}
          onItemHighlighted={(highlighted) => {
            highlightedOptionRef.current = highlighted;
          }}
          onOpenChange={(nextOpen, details) => {
            const action = resolveTimeComboboxOpenChangeAction({
              nextOpen,
              reason: details.reason,
              hasDraft: draftText !== undefined,
            });
            if (action === 'revert-and-close') {
              revertDraftAndClose();
              return;
            }
            if (action === 'clear-draft-and-close') {
              pointerInPopupRef.current = false;
              suppressNextFocusOpen();
              setDraftText(undefined);
              setLocalError('');
              notifyValidity(true, '');
              setOpenState(false);
              return;
            }
            if (action === 'commit-draft-and-close') {
              if (draftText !== undefined) {
                commitDraft(draftText);
              }
              setOpenState(false);
              return;
            }
            if (action === 'suppress-focus-and-close') {
              suppressNextFocusOpen();
            }
            setOpenState(nextOpen);
          }}
          onInputValueChange={(nextText, details) => {
            const action = resolveTimeComboboxInputChange({
              reason: details.reason,
              open: isOpen,
              hasDraft: draftText !== undefined,
              hasLocalError: Boolean(localError),
            });
            if (action === 'allow-escape-propagation') {
              details.allowPropagation();
              return;
            }
            if (action === 'update-draft') {
              setDraftText(nextText);
              if (localError) {
                setLocalError('');
                notifyValidity(true, '');
              }
            }
          }}
          onValueChange={(nextOption, details) => {
            const action = resolveTimeComboboxValueChange({
              reason: details.reason,
              hasOption: Boolean(nextOption),
              interactive,
              open: isOpen,
              hasDraft: draftText !== undefined,
              hasLocalError: Boolean(localError),
            });
            if (action === 'allow-escape-propagation') {
              details.allowPropagation();
              return;
            }
            if (action !== 'commit-option' || !nextOption) return;
            pointerInPopupRef.current = false;
            suppressNextFocusOpen();
            setDraftText(undefined);
            setLocalError('');
            notifyValidity(true, '');
            setOpenState(false);
            if (nextOption.value !== normalizedValue) {
              prevValueRef.current = nextOption.value;
              onChange(nextOption.value);
            }
          }}
        >
          <Combobox.InputGroup
            className="time-combobox-field"
            data-invalid={hasError || undefined}
            data-disabled={disabled || undefined}
            data-readonly={readOnly || undefined}
          >
            <Combobox.Input
              ref={inputRef}
              id={id}
              type="text"
              inputMode="text"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="done"
              placeholder={placeholder}
              required={required}
              disabled={disabled}
              readOnly={readOnly}
              className={'time-combobox-input' + (inputClassName ? ' ' + inputClassName : '')}
              data-testid={testID}
              data-value={normalizedValue}
              data-time-combobox-id={comboboxId}
              data-time-format={resolvedTimeFormat}
              data-readonly={readOnly || undefined}
              aria-label={!labelledBy ? label : undefined}
              aria-labelledby={labelledBy}
              aria-describedby={mergedDescribedBy}
              aria-invalid={hasError || undefined}
              onFocus={() => {
                if (!interactive || !hasOptions || suppressFocusOpenRef.current || isOpen) return;
                setOpenState(true);
              }}
              onBlur={handleBlur}
              onKeyDown={handleKeyDown}
            />
            <Combobox.Trigger
              type="button"
              className="time-combobox-trigger"
              tabIndex={-1}
              aria-label={label ? `Toggle ${label.toLowerCase()} options` : 'Toggle time options'}
              disabled={!interactive || !hasOptions}
            >
              <ChevronDown size={14} aria-hidden="true" />
            </Combobox.Trigger>
          </Combobox.InputGroup>
          <Combobox.Portal
            ref={setPortalEl}
            container={resolvedPortalContainer}
            className="time-combobox-portal"
          >
            <Combobox.Positioner
              className="time-combobox-positioner"
              side={side}
              align={align}
              sideOffset={4}
              collisionPadding={8}
              collisionAvoidance={{ side: 'flip', align: 'shift' }}
              positionMethod={inTopLayer ? 'fixed' : undefined}
            >
              <Combobox.Popup
                ref={popupRef}
                className="time-combobox-popup"
                aria-label={resolvedPopupLabel}
                data-time-combobox-popup="true"
                data-time-combobox-id={comboboxId}
                data-testid={testID ? `${testID}-popup` : undefined}
                onPointerDown={() => {
                  pointerInPopupRef.current = true;
                }}
                onPointerUp={() => {
                  queueMicrotask(() => {
                    pointerInPopupRef.current = false;
                  });
                }}
                onPointerCancel={() => {
                  pointerInPopupRef.current = false;
                }}
              >
                <Combobox.Empty className="time-combobox-empty">No times available</Combobox.Empty>
                <Combobox.List ref={listRef} className="time-combobox-list">
                  {(option: ClockTimeSuggestion, index: number) => (
                    <Combobox.Item
                      key={option.value}
                      value={option}
                      index={index}
                      className="time-combobox-item"
                      data-time-value={option.value}
                      data-option-index={index}
                      data-next-day={option.nextDay || undefined}
                    >
                      <span className="time-combobox-item-label">{option.display}</span>
                      {option.duration && (
                        <span className="time-combobox-item-duration">{option.duration}</span>
                      )}
                    </Combobox.Item>
                  )}
                </Combobox.List>
              </Combobox.Popup>
            </Combobox.Positioner>
          </Combobox.Portal>
        </Combobox.Root>
        {canClear && (
          <button
            type="button"
            className="time-combobox-clear"
            aria-label={resolvedClearLabel}
            data-testid={clearTestID}
            onClick={handleClear}
            onBlur={(event) => {
              const nextFocus = event.relatedTarget;
              if (nextFocus instanceof Node && controlRef.current?.contains(nextFocus)) return;
              onBlur?.();
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {name && <input type="hidden" name={name} value={normalizedValue} disabled={disabled} />}
      {effectiveError && (
        <p
          id={errorId}
          className="time-combobox-error"
          role="alert"
          data-testid={testID ? `${testID}-error` : undefined}
        >
          {effectiveError}
        </p>
      )}
    </div>
  );
}
