import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toTaskWaitingOnInputs } from './api/links';
import { linkKey } from './link-picker';
import {
  applyHashSuggestion,
  applyMentionSuggestion,
  applyWikiLinkSuggestion,
  normalizeTag,
  parseQuickAddInput,
  removeQuickAddChips,
  type QuickAddKnownContact,
  type QuickAddParsedChip,
  type QuickAddParserExtension,
} from './quick-add-parser';
import { dedupePreviewChips, QuickAddChipsStrip } from './quick-add/chips';
import {
  cleanPrefilledWaitingTitle,
  initialSelectedExtraChipOptions,
  resolveQuickAddCreateExtras,
  type PickedLinkEntry,
  type QuickAddSubmitPayload,
  type TaskQuickAddExtraChip,
  type TaskQuickAddExtraChipOption,
  type TaskQuickAddPrefill,
  type TaskQuickAddPrefillLink,
  type TaskQuickAddPrefillWaitingOn,
  type TaskQuickAddProps,
} from './quick-add/prefill';
import { resolveTypedTokensOnSubmit } from './quick-add/submit';
import {
  QuickAddSuggestionsPopover,
  useQuickAddSuggestions,
  type QuickAddSuggestion,
} from './quick-add/suggestions';
import './tasks.css';
import './link-picker.css';
import './add-to-tasks.css';

export {
  cleanPrefilledWaitingTitle,
  resolveQuickAddCreateExtras,
  type QuickAddSubmitPayload,
  type TaskQuickAddExtraChip,
  type TaskQuickAddExtraChipOption,
  type TaskQuickAddPrefill,
  type TaskQuickAddPrefillLink,
  type TaskQuickAddPrefillWaitingOn,
  type TaskQuickAddProps,
};

/**
 * Reusable quick-add input for Board Columns, Inbox, and Workbench (#595, #596, #649).
 * Parses `#tag` (with live `GET /api/v1/tags` autocomplete), `@contact` (existing Contacts only),
 * `[[link]]` (cross-Pillar search + recent items), and natural dates/times, rendering removable
 * live preview chips and rejecting token-only input cleanly.
 */
export function TaskQuickAdd({
  userID,
  today,
  timeFormat = '12h',
  placeholder,
  ariaLabel,
  initialValue = '',
  prefill = null,
  autoFocus = true,
  inputRef,
  testID = 'tasks-quick-add-input',
  className,
  extensions,
  onSubmit,
  onPrefillConsumed,
  onClose,
}: TaskQuickAddProps) {
  const effectiveInitialValue = prefill?.title ?? initialValue;
  const localRef = useRef<HTMLInputElement>(null);
  const effectiveRef = inputRef ?? localRef;
  const pendingSelectionRef = useRef<number | null>(null);
  const pendingFocusAfterSubmitRef = useRef(false);
  const submitAbortRef = useRef<AbortController | null>(null);
  const listboxID = useId();

  useEffect(() => () => {
    submitAbortRef.current?.abort();
  }, []);

  const [value, setValue] = useState(effectiveInitialValue);
  const [caret, setCaret] = useState(effectiveInitialValue.length);
  const [submitting, setSubmitting] = useState(false);
  const [focusAfterSubmitTick, setFocusAfterSubmitTick] = useState(0);
  const [focused, setFocused] = useState(autoFocus);
  const [hasTyped, setHasTyped] = useState(!effectiveInitialValue);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [tokenOnlyNotice, setTokenOnlyNotice] = useState(false);
  const [pickedContacts, setPickedContacts] = useState<QuickAddKnownContact[]>([]);
  const [pickedLinks, setPickedLinks] = useState<PickedLinkEntry[]>([]);
  const [prefilledLinks, setPrefilledLinks] = useState<TaskQuickAddPrefillLink[]>(() =>
    prefill?.links ? [...prefill.links] : [],
  );
  const [prefilledWaitingOn, setPrefilledWaitingOn] = useState<TaskQuickAddPrefillWaitingOn[]>(() =>
    prefill?.waitingOn ? [...prefill.waitingOn] : [],
  );
  const [prefilledDue, setPrefilledDue] = useState<{ dueDate: string; dueTime?: string } | null>(() =>
    prefill?.dueDate ? { dueDate: prefill.dueDate, dueTime: prefill.dueTime } : null,
  );
  const [dismissedExtraChipIDs, setDismissedExtraChipIDs] = useState<string[]>([]);
  const [selectedExtraChipOptions, setSelectedExtraChipOptions] = useState<Record<string, string>>(() =>
    initialSelectedExtraChipOptions(prefill),
  );

  useEffect(() => {
    const nextInitial = prefill?.title ?? initialValue;
    setValue(nextInitial);
    setCaret(nextInitial.length);
    setHasTyped(!nextInitial);
    setTokenOnlyNotice(false);
    setDismissedKey(null);
    setPickedContacts([]);
    setPickedLinks([]);
    setPrefilledLinks(prefill?.links ? [...prefill.links] : []);
    setPrefilledWaitingOn(prefill?.waitingOn ? [...prefill.waitingOn] : []);
    setPrefilledDue(prefill?.dueDate ? { dueDate: prefill.dueDate, dueTime: prefill.dueTime } : null);
    setDismissedExtraChipIDs([]);
    setSelectedExtraChipOptions(initialSelectedExtraChipOptions(prefill));
  }, [initialValue, prefill]);

  const pickedLinksByLower = useMemo(() => {
    const map = new Map<string, PickedLinkEntry>();
    for (const entry of pickedLinks) {
      map.set(entry.label.trim().toLowerCase(), entry);
    }
    return map;
  }, [pickedLinks]);

  const effectiveExtensions = useMemo<QuickAddParserExtension>(() => {
    const mergedKnownContacts = [
      ...(extensions?.knownContacts ?? []),
      ...pickedContacts,
    ];
    return {
      knownContacts: mergedKnownContacts,
      parseContact: extensions?.parseContact,
      parseLink: (rawInner: string) => {
        const ext = extensions?.parseLink?.(rawInner);
        if (ext) return ext;
        const match = pickedLinksByLower.get(rawInner.trim().toLowerCase());
        if (!match) return null;
        return {
          label: match.label,
          linkTarget: linkKey(match.kind, match.targetId),
          linkKind: match.kind,
          targetId: match.targetId,
        };
      },
    };
  }, [extensions, pickedContacts, pickedLinksByLower]);

  const parsed = useMemo(
    () => parseQuickAddInput(value, { today, extensions: effectiveExtensions }),
    [effectiveExtensions, today, value],
  );

  const { activeTrigger, triggerKey, suggestions, popupOpen } = useQuickAddSuggestions({
    userID,
    value,
    caret,
    focused,
    hasTyped,
    dismissedKey,
  });

  useEffect(() => {
    setActiveIndex(0);
  }, [triggerKey, suggestions.length]);

  const previewChips = useMemo(() => dedupePreviewChips(parsed.chips), [parsed.chips]);

  const applySuggestion = (option: QuickAddSuggestion) => {
    if (!activeTrigger) return;
    let next: { value: string; caret: number };
    if (option.kind === 'tag' && activeTrigger.mode === 'tag') {
      next = applyHashSuggestion(value, activeTrigger.trigger, option.path);
    } else if (option.kind === 'contact' && activeTrigger.mode === 'contact') {
      setPickedContacts((prev) =>
        prev.some((c) => c.id === option.id) ? prev : [...prev, { id: option.id, label: option.name }],
      );
      next = applyMentionSuggestion(value, activeTrigger.trigger, option.name);
    } else if (option.kind === 'link' && activeTrigger.mode === 'link') {
      const displayTitle = option.displayTitle;
      setPickedLinks((prev) =>
        prev.some((l) => l.kind === option.candidate.kind && l.targetId === option.candidate.targetID)
          ? prev
          : [
              ...prev,
              {
                kind: option.candidate.kind,
                targetId: option.candidate.targetID,
                label: displayTitle,
              },
            ],
      );
      next = applyWikiLinkSuggestion(value, activeTrigger.trigger, displayTitle);
    } else {
      return;
    }

    setValue(next.value);
    setCaret(next.caret);
    setDismissedKey(null);
    setTokenOnlyNotice(false);
    pendingSelectionRef.current = next.caret;
  };

  useLayoutEffect(() => {
    const targetCaret = pendingSelectionRef.current;
    if (targetCaret === null) return;
    pendingSelectionRef.current = null;
    const el = effectiveRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(targetCaret, targetCaret);
    }
  }, [effectiveRef, value]);

  // Restore focus synchronously once React commits `disabled={false}` after a
  // submit settles, so re-focusing never races ahead of commit in a rAF tick.
  useLayoutEffect(() => {
    if (!pendingFocusAfterSubmitRef.current || submitting) return;
    pendingFocusAfterSubmitRef.current = false;
    const el = effectiveRef.current;
    if (!el || !el.isConnected || el.disabled) return;
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement || active === el) {
      el.focus();
    }
  }, [effectiveRef, focusAfterSubmitTick, submitting]);

  const scheduleFocusAfterSubmit = () => {
    pendingFocusAfterSubmitRef.current = true;
    setFocusAfterSubmitTick((n) => n + 1);
  };

  const handleRemoveChip = (chip: QuickAddParsedChip) => {
    let targets: QuickAddParsedChip[];
    if (chip.kind === 'tag' && chip.tag) {
      targets = parsed.chips.filter((c) => c.kind === 'tag' && c.tag === chip.tag);
    } else if (chip.kind === 'contact') {
      targets = parsed.chips.filter(
        (c) => c.kind === 'contact' && (c.contactId ?? c.label) === (chip.contactId ?? chip.label),
      );
    } else if (chip.kind === 'link') {
      targets = parsed.chips.filter(
        (c) => c.kind === 'link' && (c.linkTarget ?? c.label) === (chip.linkTarget ?? chip.label),
      );
    } else {
      targets = [chip];
    }
    const nextValue = removeQuickAddChips(value, targets);
    setValue(nextValue);
    setCaret(nextValue.length);
    setTokenOnlyNotice(false);
    requestAnimationFrame(() => effectiveRef.current?.focus());
  };

  const handleFormSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !value.trim()) return;
    if (parsed.tokenOnly) {
      setTokenOnlyNotice(true);
      scheduleFocusAfterSubmit();
      return;
    }
    setSubmitting(true);
    setTokenOnlyNotice(false);
    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;
    try {
      const { result, resolvedLinks, bareSyntaxTokenOnly } = await resolveTypedTokensOnSubmit({
        rawValue: value,
        today,
        signal: controller.signal,
        parsedChips: parsed.chips,
        pickedContacts,
        pickedLinksByLower,
        prefilledLinks,
        prefilledWaitingOn,
        extensions,
      });
      if (controller.signal.aborted) return;
      const cleanedTitle = cleanPrefilledWaitingTitle(result.title, prefilledWaitingOn);
      if (result.tokenOnly || bareSyntaxTokenOnly || !cleanedTitle) {
        setTokenOnlyNotice(true);
        scheduleFocusAfterSubmit();
        return;
      }
      const waitingOn = toTaskWaitingOnInputs(
        prefilledWaitingOn.map((item) => ({
          kind: item.kind,
          target_id: item.targetID,
          label: item.label,
        })),
      );
      const effectiveDueDate = result.dueDate ?? prefilledDue?.dueDate;
      const effectiveDueTime = result.dueDate ? result.dueTime : prefilledDue?.dueTime;
      const effectiveDismissedExtraChipIDs = result.dueDate
        ? Array.from(
            new Set([
              ...dismissedExtraChipIDs,
              ...(prefill?.extraChips ?? [])
                .filter((chip) => chip.omitCreateExtras?.includes('follow'))
                .map((chip) => chip.id),
            ]),
          )
        : dismissedExtraChipIDs;
      const resolvedExtras = resolveQuickAddCreateExtras(
        prefill,
        effectiveDismissedExtraChipIDs,
        selectedExtraChipOptions,
      );
      const ok = await onSubmit({
        title: cleanedTitle,
        tags: result.tags,
        dueDate: effectiveDueDate,
        dueTime: effectiveDueTime,
        contacts: result.contacts,
        links: result.links,
        resolvedLinks,
        waitingOn,
        createExtras: resolvedExtras,
        raw: value,
      });
      if (controller.signal.aborted) return;
      if (ok) {
        setValue('');
        setCaret(0);
        setHasTyped(true);
        setPickedContacts([]);
        setPickedLinks([]);
        setPrefilledLinks([]);
        setPrefilledWaitingOn([]);
        setPrefilledDue(null);
        setDismissedExtraChipIDs([]);
        setSelectedExtraChipOptions({});
        setDismissedKey(null);
        onPrefillConsumed?.();
      }
      scheduleFocusAfterSubmit();
    } finally {
      setSubmitting(false);
    }
  };

  const activeOption = popupOpen ? suggestions[Math.min(activeIndex, suggestions.length - 1)] : undefined;

  return (
    <form
      className={className ? `tasks-quick-add ${className}` : 'tasks-quick-add'}
      onSubmit={(event) => void handleFormSubmit(event)}
    >
      <div className="tasks-quick-add-field">
        <input
          ref={effectiveRef}
          type="text"
          autoFocus={autoFocus}
          value={value}
          disabled={submitting}
          placeholder={placeholder}
          aria-label={ariaLabel}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={popupOpen}
          aria-controls={popupOpen ? listboxID : undefined}
          aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
          data-testid={testID}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            // Let option mousedown run before closing.
            setFocused(false);
          }}
          onChange={(event) => {
            const nextVal = event.target.value;
            setValue(nextVal);
            setCaret(event.target.selectionStart ?? nextVal.length);
            setHasTyped(true);
            setTokenOnlyNotice(false);
            setDismissedKey(null);
          }}
          onSelect={(event) => {
            setCaret(event.currentTarget.selectionStart ?? value.length);
          }}
          onKeyUp={(event) => {
            setCaret(event.currentTarget.selectionStart ?? value.length);
          }}
          onKeyDown={(event) => {
            if (popupOpen) {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                event.stopPropagation();
                setActiveIndex((idx) => (idx + 1) % suggestions.length);
                return;
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                event.stopPropagation();
                setActiveIndex((idx) => (idx - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if ((event.key === 'Enter' || event.key === 'Tab') && activeOption) {
                // When pressing Enter and the typed #tag already matches the highlighted
                // suggestion verbatim, let the form submit the card on that first Enter.
                const exactTypedTag =
                  event.key === 'Enter' &&
                  activeTrigger?.mode === 'tag' &&
                  activeOption.kind === 'tag' &&
                  normalizeTag(activeTrigger.trigger.prefix) === activeOption.path;
                if (!exactTypedTag) {
                  event.preventDefault();
                  event.stopPropagation();
                  applySuggestion(activeOption);
                  return;
                }
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setDismissedKey(triggerKey);
                return;
              }
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onClose?.();
            }
          }}
        />
        {popupOpen && (
          <QuickAddSuggestionsPopover
            listboxID={listboxID}
            mode={activeTrigger?.mode}
            suggestions={suggestions}
            activeIndex={activeIndex}
            onSelect={applySuggestion}
            onHoverIndex={setActiveIndex}
          />
        )}
      </div>

      <QuickAddChipsStrip
        today={today}
        timeFormat={timeFormat}
        parsedDueDate={parsed.dueDate}
        previewChips={previewChips}
        prefilledDue={prefilledDue}
        prefilledWaitingOn={prefilledWaitingOn}
        prefilledLinks={prefilledLinks}
        extraChips={prefill?.extraChips}
        dismissedExtraChipIDs={dismissedExtraChipIDs}
        selectedExtraChipOptions={selectedExtraChipOptions}
        onRemovePrefilledDue={() => {
          setPrefilledDue(null);
          const followChipIDs = (prefill?.extraChips ?? [])
            .filter((chip) => chip.omitCreateExtras?.includes('follow'))
            .map((chip) => chip.id);
          if (followChipIDs.length > 0) {
            setDismissedExtraChipIDs((prev) => Array.from(new Set([...prev, ...followChipIDs])));
          }
          requestAnimationFrame(() => effectiveRef.current?.focus());
        }}
        onRemovePrefilledWaitingOn={(item) => {
          setPrefilledWaitingOn((prev) =>
            prev.filter((entry) => !(entry.kind === item.kind && entry.targetID === item.targetID)),
          );
          requestAnimationFrame(() => effectiveRef.current?.focus());
        }}
        onRemovePrefilledLink={(link) => {
          setPrefilledLinks((prev) =>
            prev.filter((entry) => !(entry.kind === link.kind && entry.targetID === link.targetID)),
          );
          requestAnimationFrame(() => effectiveRef.current?.focus());
        }}
        onSelectExtraChipOption={(chipID, nextValue) => {
          setSelectedExtraChipOptions((prev) => ({ ...prev, [chipID]: nextValue }));
        }}
        onRemoveExtraChip={(chip) => {
          setDismissedExtraChipIDs((prev) => [...prev, chip.id]);
          chip.onRemove?.();
          requestAnimationFrame(() => effectiveRef.current?.focus());
        }}
        onRemoveParsedChip={handleRemoveChip}
      />

      {tokenOnlyNotice && (
        <p className="tasks-quick-add-hint" role="status" data-testid="tasks-quick-add-token-only">
          Add a task title before saving.
        </p>
      )}
    </form>
  );
}
