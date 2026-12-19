/*
 * DatePicker: shared civil-date picker built from Popover + MiniMonth.
 * Honors User Settings (`date_format`, `weekStart`, `timezone`) reactively,
 * works across Light/Dark modes and all three Surface styles (inset, hybrid,
 * flat), and supports optional quick presets, clear action, min/max bounds,
 * disabled/readOnly states, and inline validation styling.
 */
import { Calendar, X } from 'lucide-react';
import { useId, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { addDays, isDateInRange, isValidCivilDate, nextMonday } from '../../lib/civil-date';
import {
  formatMediumDate,
  getDateTimePreferences,
  subscribeDateTimePreferences,
  todayKey,
  type DateFormat,
  type WeekStart,
} from '../../lib/date-time';
import { MiniMonth } from './mini-month';
import './menu.css';
import { Popover } from './popover';
import './date-picker.css';

export interface DatePickerPreset {
  id?: string;
  label: string;
  /** Civil YYYY-MM-DD date selected by this preset. */
  date: string;
}

export interface DatePickerProps {
  /** Civil YYYY-MM-DD value, or empty string when unset. */
  value: string;
  /** Called with a civil YYYY-MM-DD date, or empty string when cleared. */
  onChange: (nextDate: string) => void;
  /** Accessible label for the control (and default popover/clear labels). */
  label?: string;
  /** Associates the trigger button with an external `<label htmlFor={id}>`. */
  id?: string;
  /** Optional form field name; renders a hidden input carrying the YYYY-MM-DD value. */
  name?: string;
  /** Accessible name for the popover dialog. */
  popoverLabel?: string;
  /** Displayed when `value` is empty. Defaults to `'Select date'`. */
  placeholder?: string;
  /** Optional today override (YYYY-MM-DD). Defaults to today in the user's configured timezone. */
  today?: string;
  /** Optional date format override. Defaults to the user's saved `date_format` preference. */
  dateFormat?: DateFormat;
  /** Optional week start override. Defaults to the user's saved `weekStart` preference. */
  weekStart?: WeekStart;
  /** Optional custom formatter for the trigger label. */
  formatValue?: (date: string, context: { dateFormat: DateFormat; today: string }) => string;
  /** Inclusive minimum selectable civil date (YYYY-MM-DD). */
  min?: string;
  /** Inclusive maximum selectable civil date (YYYY-MM-DD). */
  max?: string;
  /** Quick preset chips shown above the calendar. Pass `true` for Today / Tomorrow / Next week. */
  presets?: boolean | readonly DatePickerPreset[];
  /** Show inline and popover clear controls when a value is set. */
  allowClear?: boolean;
  /** Accessible label for the inline clear button. */
  clearLabel?: string;
  /** Optional data-testid for the inline clear button. */
  clearTestID?: string;
  disabled?: boolean;
  readOnly?: boolean;
  /** Marks the control invalid (`aria-invalid="true"` + error border). */
  invalid?: boolean;
  /** Optional inline validation message rendered below the control with `role="alert"`. */
  error?: string;
  /** Additional `aria-describedby` IDs merged with the error message ID when `error` is set. */
  describedBy?: string;
  /** Explicit `aria-labelledby` IDs for callers pairing custom label elements. */
  labelledBy?: string;
  /** Visual density (`'default'` matches standard form inputs; `'compact'` fits toolbars and dialogs). */
  size?: 'default' | 'compact';
  showWeekNumbers?: boolean;
  showTodayButton?: boolean;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  /** Controlled open state. */
  open?: boolean;
  /** Called when the popover opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Applied as `data-testid` on the trigger button (popover uses `${testID}-popover`). */
  testID?: string;
  className?: string;
  triggerClassName?: string;
  onBlur?: () => void;
}

/** Formats a civil YYYY-MM-DD date for the DatePicker trigger according to `dateFormat`. */
export function formatDatePickerValue(value: string, dateFormat: DateFormat, locale?: string): string {
  if (!isValidCivilDate(value)) return '';
  return formatMediumDate(value, { dateFormat, locale });
}

/** Default quick presets: Today, Tomorrow, and Next week (upcoming Monday). */
export function defaultDatePickerPresets(today: string): DatePickerPreset[] {
  return [
    { id: 'today', label: 'Today', date: today },
    { id: 'tomorrow', label: 'Tomorrow', date: addDays(today, 1) },
    { id: 'next-week', label: 'Next week', date: nextMonday(today) },
  ];
}

/** Resolves whether the DatePicker popover may transition to `requestedOpen`. */
export function resolveDatePickerOpenChange(input: {
  requestedOpen: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}): boolean {
  if (input.requestedOpen && (input.disabled || input.readOnly)) return false;
  return input.requestedOpen;
}

/** Validates a date selection against editable state and inclusive `[min, max]` bounds. */
export function resolveDatePickerSelection(input: {
  candidate: string;
  disabled?: boolean;
  readOnly?: boolean;
  min?: string;
  max?: string;
}): string | null {
  if (input.disabled || input.readOnly) return null;
  if (!isDateInRange(input.candidate, input.min, input.max)) return null;
  return input.candidate;
}

/** Resolves whether clearing the current value is permitted. */
export function canClearDatePicker(input: {
  value: string;
  allowClear?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}): boolean {
  return Boolean(input.allowClear && isValidCivilDate(input.value) && !input.disabled && !input.readOnly);
}

export interface DatePickerPanelProps {
  value: string;
  today: string;
  weekStart: WeekStart;
  dateFormat: DateFormat;
  min?: string;
  max?: string;
  presets?: boolean | readonly DatePickerPreset[];
  allowClear?: boolean;
  showWeekNumbers?: boolean;
  showTodayButton?: boolean;
  tabbableRef?: RefObject<HTMLButtonElement | null>;
  onSelect: (date: string) => void;
  onClear?: () => void;
}

/** Inner panel rendered inside DatePicker's Popover (presets + MiniMonth + optional Clear action). */
export function DatePickerPanel({
  value,
  today,
  weekStart,
  dateFormat,
  min,
  max,
  presets,
  allowClear = false,
  showWeekNumbers = false,
  showTodayButton = false,
  tabbableRef,
  onSelect,
  onClear,
}: DatePickerPanelProps) {
  const selected = isValidCivilDate(value) ? value : '';
  const minBound = min && isValidCivilDate(min) ? min : undefined;
  const maxBound = max && isValidCivilDate(max) ? max : undefined;
  const presetList: readonly DatePickerPreset[] =
    presets === true ? defaultDatePickerPresets(today) : Array.isArray(presets) ? presets : [];

  return (
    <div className="date-picker-panel">
      {presetList.length > 0 && (
        <div className="date-picker-presets" role="group" aria-label="Quick dates">
          {presetList.map((preset) => {
            const presetDisabled = !isDateInRange(preset.date, minBound, maxBound);
            const active = selected === preset.date;
            return (
              <button
                key={preset.id ?? `${preset.label}-${preset.date}`}
                type="button"
                className="secondary-button date-picker-preset"
                data-preset-date={preset.date}
                aria-pressed={active || undefined}
                disabled={presetDisabled}
                onClick={() => {
                  if (presetDisabled) return;
                  onSelect(preset.date);
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}
      <MiniMonth
        date={selected}
        today={today}
        weekStart={weekStart}
        dateFormat={dateFormat}
        min={minBound}
        max={maxBound}
        tabbableRef={tabbableRef}
        showWeekNumbers={showWeekNumbers}
        showTodayButton={showTodayButton}
        onDate={(day) => {
          if (!isDateInRange(day, minBound, maxBound)) return;
          onSelect(day);
        }}
      />
      {allowClear && selected && onClear && (
        <button
          type="button"
          className="menu-item date-picker-popover-clear"
          onClick={onClear}
        >
          Clear date
        </button>
      )}
    </div>
  );
}

export function DatePicker({
  value,
  onChange,
  label,
  id,
  name,
  popoverLabel,
  placeholder = 'Select date',
  today,
  dateFormat,
  weekStart,
  formatValue,
  min,
  max,
  presets,
  allowClear = false,
  clearLabel,
  clearTestID,
  disabled = false,
  readOnly = false,
  invalid = false,
  error,
  describedBy,
  labelledBy,
  size = 'default',
  showWeekNumbers = false,
  showTodayButton = false,
  side = 'bottom',
  align = 'start',
  open,
  onOpenChange,
  testID,
  className,
  triggerClassName,
  onBlur,
}: DatePickerProps) {
  const prefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const pickerId = useId();
  const valueId = useId();
  const errorId = useId();
  const controlRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const activeDayRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef(false);

  const resolvedDateFormat = dateFormat ?? prefs.dateFormat;
  const resolvedWeekStart = weekStart ?? prefs.weekStart;
  const resolvedToday = today && isValidCivilDate(today) ? today : todayKey(prefs);
  const selected = isValidCivilDate(value) ? value : '';
  const minBound = min && isValidCivilDate(min) ? min : undefined;
  const maxBound = max && isValidCivilDate(max) ? max : undefined;
  const interactive = !disabled && !readOnly;
  const isOpen = interactive ? (open ?? uncontrolledOpen) : false;
  openRef.current = isOpen;

  const setOpenState = (next: boolean) => {
    const allowed = resolveDatePickerOpenChange({ requestedOpen: next, disabled, readOnly });
    if (next && !allowed) return;
    openRef.current = allowed;
    if (open === undefined) setUncontrolledOpen(allowed);
    onOpenChange?.(allowed);
  };

  const display = selected
    ? (formatValue
        ? formatValue(selected, { dateFormat: resolvedDateFormat, today: resolvedToday })
        : formatDatePickerValue(selected, resolvedDateFormat)) || selected
    : placeholder;

  const hasError = Boolean(invalid || error);
  const mergedDescribedBy = [describedBy, error ? errorId : undefined].filter(Boolean).join(' ') || undefined;
  const resolvedPopoverLabel = popoverLabel ?? (label ? `Choose ${label.toLowerCase()}` : 'Choose date');
  const resolvedClearLabel = clearLabel ?? (label ? `Clear ${label.toLowerCase()}` : 'Clear date');
  const canClear = canClearDatePicker({ value: selected, allowClear, disabled, readOnly });
  const computedLabelledBy = labelledBy ? `${labelledBy} ${valueId}` : undefined;
  const computedAriaLabel = !labelledBy && label ? `${label}, ${display}` : undefined;

  const handleSelect = (nextDate: string) => {
    const resolved = resolveDatePickerSelection({
      candidate: nextDate,
      disabled,
      readOnly,
      min: minBound,
      max: maxBound,
    });
    if (!resolved) return;
    onChange(resolved);
    setOpenState(false);
  };

  const handleClear = (returnFocusToTrigger: boolean) => {
    if (!canClear) return;
    onChange('');
    if (isOpen) {
      setOpenState(false);
    } else if (returnFocusToTrigger) {
      triggerRef.current?.focus();
    }
  };

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      id={id}
      className={'date-picker-trigger' + (triggerClassName ? ' ' + triggerClassName : '')}
      data-testid={testID}
      data-value={selected}
      data-empty={!selected || undefined}
      data-readonly={readOnly || undefined}
      data-date-picker-id={pickerId}
      aria-label={computedAriaLabel}
      aria-labelledby={computedLabelledBy}
      aria-describedby={mergedDescribedBy}
      aria-invalid={hasError || undefined}
      aria-disabled={readOnly && !disabled ? true : undefined}
      disabled={disabled}
      onBlur={(event) => {
        if (openRef.current) return;
        const nextFocus = event.relatedTarget;
        if (nextFocus instanceof Node && controlRef.current?.contains(nextFocus)) return;
        onBlur?.();
      }}
    >
      <Calendar size={14} className="date-picker-icon" aria-hidden="true" />
      <span id={valueId} className="date-picker-value">{display}</span>
    </button>
  );

  return (
    <div
      className={'date-picker' + (className ? ' ' + className : '')}
      data-size={size}
    >
      <div ref={controlRef} className="date-picker-control">
        <Popover
          label={resolvedPopoverLabel}
          trigger={trigger}
          open={isOpen}
          onOpenChange={(next) => setOpenState(next)}
          side={side}
          align={align}
          initialFocus={activeDayRef}
          testID={testID ? `${testID}-popover` : undefined}
          className="date-picker-popover"
          popupProps={{
            'data-date-picker-popover': 'true',
            'data-date-picker-id': pickerId,
          }}
        >
          <DatePickerPanel
            value={selected}
            today={resolvedToday}
            weekStart={resolvedWeekStart}
            dateFormat={resolvedDateFormat}
            min={minBound}
            max={maxBound}
            presets={presets}
            allowClear={canClear}
            showWeekNumbers={showWeekNumbers}
            showTodayButton={showTodayButton}
            tabbableRef={activeDayRef}
            onSelect={handleSelect}
            onClear={() => handleClear(false)}
          />
        </Popover>
        {canClear && (
          <button
            type="button"
            className="date-picker-clear"
            aria-label={resolvedClearLabel}
            data-testid={clearTestID}
            onClick={() => handleClear(true)}
            onBlur={(event) => {
              if (openRef.current) return;
              const nextFocus = event.relatedTarget;
              if (nextFocus instanceof Node && controlRef.current?.contains(nextFocus)) return;
              onBlur?.();
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {name && <input type="hidden" name={name} value={selected} disabled={disabled} />}
      {error && (
        <p
          id={errorId}
          className="date-picker-error"
          role="alert"
          data-testid={testID ? `${testID}-error` : undefined}
        >
          {error}
        </p>
      )}
    </div>
  );
}
