import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../../lib/date-time';
import {
  canClearTimeCombobox,
  commitTimeComboboxText,
  resolveTimeComboboxInputChange,
  resolveTimeComboboxKeyAction,
  resolveTimeComboboxOpenChange,
  resolveTimeComboboxOpenChangeAction,
  resolveTimeComboboxValueChange,
  shouldCommitTimeComboboxOnBlur,
  TimeCombobox,
} from './time-combobox';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('TimeCombobox state transitions', () => {
  it('blocks opening when disabled, readOnly, or option list is empty while allowing close', () => {
    expect(resolveTimeComboboxOpenChange({ requestedOpen: true })).toBe(true);
    expect(resolveTimeComboboxOpenChange({ requestedOpen: false })).toBe(false);
    expect(resolveTimeComboboxOpenChange({ requestedOpen: true, disabled: true })).toBe(false);
    expect(resolveTimeComboboxOpenChange({ requestedOpen: true, readOnly: true })).toBe(false);
    expect(resolveTimeComboboxOpenChange({ requestedOpen: false, readOnly: true })).toBe(false);
    expect(resolveTimeComboboxOpenChange({ requestedOpen: true, hasOptions: false })).toBe(false);
    expect(resolveTimeComboboxOpenChange({ requestedOpen: false, hasOptions: false })).toBe(false);
  });

  it('routes Base UI open, input, value, and blur events safely across escape, item-press, touch outside-press, and post-close input-clear', () => {
    // onOpenChange routing
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: false, reason: 'escape-key', hasDraft: true })).toBe('revert-and-close');
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: false, reason: 'item-press', hasDraft: true })).toBe('clear-draft-and-close');
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: false, reason: 'trigger-press', hasDraft: false })).toBe('suppress-focus-and-close');
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: false, reason: 'outside-press', hasDraft: true })).toBe('commit-draft-and-close');
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: false, reason: 'focus-out', hasDraft: true })).toBe('commit-draft-and-close');
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: false, reason: 'outside-press', hasDraft: false })).toBe('set-open');
    expect(resolveTimeComboboxOpenChangeAction({ nextOpen: true, reason: 'input-press', hasDraft: false })).toBe('set-open');

    // onInputValueChange routing: ignores Base UI's post-close 'input-clear', allows Escape propagation only when closed and clean
    expect(resolveTimeComboboxInputChange({ reason: 'input-change', open: true, hasDraft: false, hasLocalError: false })).toBe('update-draft');
    expect(resolveTimeComboboxInputChange({ reason: 'input-clear', open: false, hasDraft: false, hasLocalError: false })).toBe('ignore');
    expect(resolveTimeComboboxInputChange({ reason: 'escape-key', open: false, hasDraft: false, hasLocalError: false })).toBe('allow-escape-propagation');
    expect(resolveTimeComboboxInputChange({ reason: 'escape-key', open: false, hasDraft: true, hasLocalError: false })).toBe('ignore');
    expect(resolveTimeComboboxInputChange({ reason: 'escape-key', open: true, hasDraft: false, hasLocalError: false })).toBe('ignore');

    // onValueChange routing: commits only interactive item-press selections, never input-clear or escape-key
    expect(resolveTimeComboboxValueChange({ reason: 'item-press', hasOption: true, interactive: true, open: true, hasDraft: false, hasLocalError: false })).toBe('commit-option');
    expect(resolveTimeComboboxValueChange({ reason: 'item-press', hasOption: true, interactive: false, open: true, hasDraft: false, hasLocalError: false })).toBe('ignore');
    expect(resolveTimeComboboxValueChange({ reason: 'input-clear', hasOption: false, interactive: true, open: true, hasDraft: true, hasLocalError: false })).toBe('ignore');
    expect(resolveTimeComboboxValueChange({ reason: 'escape-key', hasOption: false, interactive: true, open: false, hasDraft: false, hasLocalError: false })).toBe('allow-escape-propagation');
    expect(resolveTimeComboboxValueChange({ reason: 'escape-key', hasOption: false, interactive: true, open: false, hasDraft: false, hasLocalError: true })).toBe('ignore');

    // onBlur guard: skips internal focus moves or active pointerdown inside popup
    expect(shouldCommitTimeComboboxOnBlur({ pointerInPopup: false, focusInsideControl: false, focusInsidePopup: false })).toBe(true);
    expect(shouldCommitTimeComboboxOnBlur({ pointerInPopup: true, focusInsideControl: false, focusInsidePopup: false })).toBe(false);
    expect(shouldCommitTimeComboboxOnBlur({ pointerInPopup: false, focusInsideControl: true, focusInsidePopup: false })).toBe(false);
    expect(shouldCommitTimeComboboxOnBlur({ pointerInPopup: false, focusInsideControl: false, focusInsidePopup: true })).toBe(false);
  });

  it('allows clearing only when allowClear is enabled, control is editable, and a value or draft exists', () => {
    expect(canClearTimeCombobox({ value: '14:30', allowClear: true })).toBe(true);
    expect(canClearTimeCombobox({ value: '', draftText: '2pm', allowClear: true })).toBe(true);
    expect(canClearTimeCombobox({ value: '', draftText: '   ', allowClear: true })).toBe(false);
    expect(canClearTimeCombobox({ value: '14:30', allowClear: false })).toBe(false);
    expect(canClearTimeCombobox({ value: '14:30', allowClear: true, disabled: true })).toBe(false);
    expect(canClearTimeCombobox({ value: '14:30', allowClear: true, readOnly: true })).toBe(false);
  });

  it('commits valid 12h/24h/context-aware/seconds inputs and rejects invalid or disallowed 24:00 inputs', () => {
    // 12h context-aware shorthand: "4:30" after 2:00 PM -> 16:30.
    expect(
      commitTimeComboboxText({
        text: '4:30',
        currentValue: '15:00',
        timeFormat: '12h',
        referenceMinutes: 840,
      }),
    ).toEqual({ ok: true, value: '16:30' });

    // Non-zero seconds preserved; zero seconds stripped.
    expect(
      commitTimeComboboxText({
        text: '2:30:15 PM',
        currentValue: '14:00',
        timeFormat: '12h',
      }),
    ).toEqual({ ok: true, value: '14:30:15' });
    expect(
      commitTimeComboboxText({
        text: '14:30:00',
        currentValue: '14:00',
        timeFormat: '24h',
      }),
    ).toEqual({ ok: true, value: '14:30' });

    // 24:00 and (+1 day) rejected when allowMidnightEnd is false (Start time).
    const rejected24 = commitTimeComboboxText({
      text: '24:00',
      currentValue: '23:00',
      timeFormat: '24h',
      allowMidnightEnd: false,
    });
    expect(rejected24.ok).toBe(false);
    if (!rejected24.ok) expect(rejected24.error).toContain('24:00');

    const rejectedNextDay = commitTimeComboboxText({
      text: '12:00 AM (+1 day)',
      currentValue: '23:00',
      timeFormat: '12h',
      allowMidnightEnd: false,
    });
    expect(rejectedNextDay.ok).toBe(false);

    // 24:00 and (+1 day) accepted when allowMidnightEnd is true (End time).
    expect(
      commitTimeComboboxText({
        text: '12:00 AM (+1 day)',
        currentValue: '23:30',
        timeFormat: '12h',
        allowMidnightEnd: true,
      }),
    ).toEqual({ ok: true, value: '24:00' });
    expect(
      commitTimeComboboxText({
        text: '00:00 (+1 day)',
        currentValue: '23:30',
        timeFormat: '24h',
        allowMidnightEnd: true,
      }),
    ).toEqual({ ok: true, value: '24:00' });

    // Invalid free text produces a clear error.
    const bad = commitTimeComboboxText({
      text: 'not a time',
      currentValue: '10:00',
      timeFormat: '12h',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('9:00 AM');

    // Empty input clears when allowClear && !required, otherwise errors when required or non-clearable.
    expect(
      commitTimeComboboxText({
        text: '   ',
        currentValue: '10:00',
        timeFormat: '12h',
        allowClear: true,
      }),
    ).toEqual({ ok: true, value: '' });
    expect(
      commitTimeComboboxText({
        text: '',
        currentValue: '10:00',
        timeFormat: '12h',
        allowClear: false,
        required: true,
      }).ok,
    ).toBe(false);

    // Min/max bounds validation.
    const tooEarly = commitTimeComboboxText({
      text: '08:00',
      currentValue: '10:00',
      timeFormat: '24h',
      minMinutes: 9 * 60,
    });
    expect(tooEarly.ok).toBe(false);
    const tooLate = commitTimeComboboxText({
      text: '18:00',
      currentValue: '10:00',
      timeFormat: '24h',
      maxMinutes: 17 * 60,
    });
    expect(tooLate.ok).toBe(false);
  });

  it('handles Enter, IME composition, and layered Escape actions without closing parent overlays prematurely', () => {
    // IME composition ignores Enter and Escape completely.
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Enter',
        isComposing: true,
        open: true,
        hasHighlightedOption: true,
        hasDraft: true,
        hasError: false,
      }),
    ).toBe('ignore');
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Enter',
        keyCode: 229,
        open: false,
        hasHighlightedOption: false,
        hasDraft: true,
        hasError: false,
      }),
    ).toBe('ignore');
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Escape',
        isComposing: true,
        open: true,
        hasHighlightedOption: false,
        hasDraft: true,
        hasError: false,
      }),
    ).toBe('ignore');

    // Enter with open highlighted option delegates to Base UI item selection (never submits form).
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Enter',
        open: true,
        hasHighlightedOption: true,
        hasDraft: false,
        hasError: false,
      }),
    ).toBe('base-ui-select');

    // Enter with uncommitted draft commits typed edit (and blocks form submit).
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Enter',
        open: true,
        hasHighlightedOption: false,
        hasDraft: true,
        hasError: false,
      }),
    ).toBe('commit-draft');

    // Enter with active error blocks form submit.
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Enter',
        open: false,
        hasHighlightedOption: false,
        hasDraft: false,
        hasError: true,
      }),
    ).toBe('block-submit');

    // Enter when closed, valid, and clean passes through to allow form submission.
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Enter',
        open: false,
        hasHighlightedOption: false,
        hasDraft: false,
        hasError: false,
      }),
    ).toBe('passthrough');

    // Escape consumes while popup is open, while a draft is in progress, or while an error is shown.
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Escape',
        open: true,
        hasHighlightedOption: false,
        hasDraft: false,
        hasError: false,
      }),
    ).toBe('escape-consume');
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Escape',
        open: false,
        hasHighlightedOption: false,
        hasDraft: true,
        hasError: false,
      }),
    ).toBe('escape-consume');
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Escape',
        open: false,
        hasHighlightedOption: false,
        hasDraft: false,
        hasError: true,
      }),
    ).toBe('escape-consume');

    // Escape passes through to parent popover/dialog once popup is closed and field is clean.
    expect(
      resolveTimeComboboxKeyAction({
        key: 'Escape',
        open: false,
        hasHighlightedOption: false,
        hasDraft: false,
        hasError: false,
      }),
    ).toBe('passthrough');
  });
});

describe('TimeCombobox markup', () => {
  it('honors stored 12h/24h preferences, exposes canonical data-value, and supports prop override', () => {
    setDateTimePreferences({ timeFormat: '12h' });
    const html12 = renderToStaticMarkup(
      <TimeCombobox value="14:30" label="Start time" testID="start-time" onChange={() => {}} />,
    );
    expect(html12).toContain('role="combobox"');
    expect(html12).toContain('data-testid="start-time"');
    expect(html12).toContain('data-value="14:30"');
    expect(html12).toContain('data-time-format="12h"');
    expect(html12).toContain('data-time-combobox-id="');
    expect(html12).toMatch(/value="2:30\sPM"/);

    setDateTimePreferences({ timeFormat: '24h' });
    const html24 = renderToStaticMarkup(
      <TimeCombobox value="14:30" label="Start time" onChange={() => {}} />,
    );
    expect(html24).toContain('data-time-format="24h"');
    expect(html24).toContain('value="14:30"');

    // Explicit prop overrides stored preference.
    const overrideHtml = renderToStaticMarkup(
      <TimeCombobox value="14:30" timeFormat="12h" label="Start time" onChange={() => {}} />,
    );
    expect(overrideHtml).toContain('data-time-format="12h"');
    expect(overrideHtml).toMatch(/value="2:30\sPM"/);
  });

  it('displays seconds only when non-zero and formats next-day midnight (+1 day)', () => {
    const withSeconds = renderToStaticMarkup(
      <TimeCombobox value="09:30:15" timeFormat="24h" label="Start" onChange={() => {}} />,
    );
    expect(withSeconds).toContain('data-value="09:30:15"');
    expect(withSeconds).toContain('value="09:30:15"');

    const withZeroSeconds = renderToStaticMarkup(
      <TimeCombobox value="09:30:00" timeFormat="24h" label="Start" onChange={() => {}} />,
    );
    expect(withZeroSeconds).toContain('data-value="09:30"');
    expect(withZeroSeconds).toContain('value="09:30"');

    const midnight12 = renderToStaticMarkup(
      <TimeCombobox value="24:00" timeFormat="12h" allowMidnightEnd label="End" onChange={() => {}} />,
    );
    expect(midnight12).toContain('data-value="24:00"');
    expect(midnight12).toContain('value="12:00 AM (+1 day)"');

    const midnight24 = renderToStaticMarkup(
      <TimeCombobox value="24:00" timeFormat="24h" allowMidnightEnd label="End" onChange={() => {}} />,
    );
    expect(midnight24).toContain('data-value="24:00"');
    expect(midnight24).toContain('value="00:00 (+1 day)"');
  });

  it('links validation error via aria-invalid, aria-describedby, and role="alert"', () => {
    const html = renderToStaticMarkup(
      <TimeCombobox
        value="10:00"
        label="End time"
        testID="end-time"
        describedBy="end-hint"
        error="End time must be after start time."
        onChange={() => {}}
      />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('data-invalid="true"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="end-time-error"');
    expect(html).toContain('End time must be after start time.');

    const errorIdMatch = html.match(/id="([^"]+)" class="time-combobox-error"/);
    expect(errorIdMatch).not.toBeNull();
    expect(html).toContain(`aria-describedby="end-hint ${errorIdMatch![1]}"`);

    const invalidOnly = renderToStaticMarkup(
      <TimeCombobox value="10:00" label="End time" invalid onChange={() => {}} />,
    );
    expect(invalidOnly).toContain('aria-invalid="true"');
    expect(invalidOnly).not.toContain('role="alert"');
  });

  it('renders clear button, hidden form input, disabled/readOnly states, and compact size cleanly', () => {
    const withClear = renderToStaticMarkup(
      <TimeCombobox
        value="09:00"
        name="due_time"
        label="Due time"
        size="compact"
        allowClear
        clearTestID="clear-due-time"
        onChange={() => {}}
      />,
    );
    expect(withClear).toContain('data-size="compact"');
    expect(withClear).toContain('data-testid="clear-due-time"');
    expect(withClear).toContain('aria-label="Clear due time"');
    expect(withClear).toContain('type="hidden"');
    expect(withClear).toContain('name="due_time"');
    expect(withClear).toContain('value="09:00"');

    const disabledHtml = renderToStaticMarkup(
      <TimeCombobox value="09:00" label="Due time" allowClear disabled onChange={() => {}} />,
    );
    expect(disabledHtml).toContain('disabled=""');
    expect(disabledHtml).not.toContain('time-combobox-clear');

    const readOnlyHtml = renderToStaticMarkup(
      <TimeCombobox value="09:00" label="Due time" allowClear readOnly onChange={() => {}} />,
    );
    expect(readOnlyHtml).toContain('readonly=""');
    expect(readOnlyHtml).toContain('data-readonly="true"');
    expect(readOnlyHtml).not.toContain('time-combobox-clear');
  });
});
