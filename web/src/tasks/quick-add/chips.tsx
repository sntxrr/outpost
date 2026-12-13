import { Calendar, ContactRound, Hourglass, Link2, X } from 'lucide-react';
import type { TimeFormat } from '../../calendar/dates';
import { formatDueDate, formatTaskTime } from '../api/format';
import { TaskLinkIcon } from '../link-picker';
import type { QuickAddParsedChip } from '../quick-add-parser';
import type {
  TaskQuickAddExtraChip,
  TaskQuickAddPrefillLink,
  TaskQuickAddPrefillWaitingOn,
} from './prefill';
import '../add-to-tasks.css';
import '../link-picker.css';
import '../tasks.css';

/** Deduplicate chips for the preview strip, keeping the first occurrence of each chip. */
export function dedupePreviewChips(chips: readonly QuickAddParsedChip[]): QuickAddParsedChip[] {
  const seen = new Set<string>();
  const out: QuickAddParsedChip[] = [];
  for (const chip of chips) {
    let dedupeKey: string | null = null;
    if (chip.kind === 'tag' && chip.tag) dedupeKey = `tag:${chip.tag}`;
    else if (chip.kind === 'contact') dedupeKey = `contact:${chip.contactId ?? chip.label.toLowerCase()}`;
    else if (chip.kind === 'link') dedupeKey = `link:${chip.linkTarget ?? chip.label.toLowerCase()}`;
    if (dedupeKey) {
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
    }
    out.push(chip);
  }
  return out;
}

export interface QuickAddChipsStripProps {
  today: string;
  timeFormat: TimeFormat;
  parsedDueDate: string | undefined;
  previewChips: readonly QuickAddParsedChip[];
  prefilledDue: { dueDate: string; dueTime?: string } | null;
  prefilledWaitingOn: readonly TaskQuickAddPrefillWaitingOn[];
  prefilledLinks: readonly TaskQuickAddPrefillLink[];
  extraChips: readonly TaskQuickAddExtraChip[] | undefined;
  dismissedExtraChipIDs: readonly string[];
  selectedExtraChipOptions: Readonly<Record<string, string>>;
  onRemovePrefilledDue: () => void;
  onRemovePrefilledWaitingOn: (item: TaskQuickAddPrefillWaitingOn) => void;
  onRemovePrefilledLink: (link: TaskQuickAddPrefillLink) => void;
  onSelectExtraChipOption: (chipID: string, nextValue: string) => void;
  onRemoveExtraChip: (chip: TaskQuickAddExtraChip) => void;
  onRemoveParsedChip: (chip: QuickAddParsedChip) => void;
}

export function QuickAddChipsStrip({
  today,
  timeFormat,
  parsedDueDate,
  previewChips,
  prefilledDue,
  prefilledWaitingOn,
  prefilledLinks,
  extraChips,
  dismissedExtraChipIDs,
  selectedExtraChipOptions,
  onRemovePrefilledDue,
  onRemovePrefilledWaitingOn,
  onRemovePrefilledLink,
  onSelectExtraChipOption,
  onRemoveExtraChip,
  onRemoveParsedChip,
}: QuickAddChipsStripProps) {
  const showPrefilledDue = Boolean(prefilledDue && !parsedDueDate);
  const visibleExtraChips = (extraChips ?? []).filter(
    (chip) =>
      !dismissedExtraChipIDs.includes(chip.id) &&
      !(parsedDueDate && chip.omitCreateExtras?.includes('follow')),
  );
  const hasAnyChips =
    previewChips.length > 0 ||
    showPrefilledDue ||
    prefilledWaitingOn.length > 0 ||
    prefilledLinks.length > 0 ||
    visibleExtraChips.length > 0;
  if (!hasAnyChips) return null;

  return (
    <div className="tasks-quick-add-chips" data-testid="tasks-quick-add-chips">
      {showPrefilledDue && prefilledDue && (
        <span
          className="task-chip tasks-quick-add-chip"
          data-kind="due"
          data-prefilled="true"
          data-testid="tasks-quick-add-prefilled-due"
        >
          <Calendar size={11} aria-hidden="true" />
          <span>
            {formatDueDate(prefilledDue.dueDate, today)}
            {prefilledDue.dueTime ? ` ${formatTaskTime(prefilledDue.dueTime, timeFormat)}` : ''}
          </span>
          <button
            type="button"
            className="task-chip-remove"
            aria-label="Remove due date"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onRemovePrefilledDue}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </span>
      )}
      {prefilledWaitingOn.map((item) => {
        const label = item.kind === 'contact' ? `Waiting on @${item.label}` : `Waiting on ${item.label}`;
        return (
          <span
            key={`waiting:${item.kind}:${item.targetID}`}
            className="task-chip tasks-quick-add-chip"
            data-kind="waiting"
            data-prefilled="true"
            data-testid={`tasks-quick-add-waiting-${item.kind}-${item.targetID}`}
          >
            <Hourglass size={11} aria-hidden="true" />
            <span>{label}</span>
            <button
              type="button"
              className="task-chip-remove"
              aria-label={`Remove ${label}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onRemovePrefilledWaitingOn(item)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        );
      })}
      {prefilledLinks.map((link) => (
        <span
          key={`prefill:${link.kind}:${link.targetID}`}
          className="task-chip tasks-quick-add-chip"
          data-kind="link"
          data-link-kind={link.kind}
          data-prefilled="true"
          data-testid={`tasks-quick-add-link-${link.kind}-${link.targetID}`}
        >
          <TaskLinkIcon kind={link.kind} size={11} />
          <span className="tasks-quick-add-chip-label" title={link.title}>{link.title}</span>
          <button
            type="button"
            className="task-chip-remove"
            aria-label={`Remove link to ${link.title}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onRemovePrefilledLink(link)}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </span>
      ))}
      {visibleExtraChips.map((chip) => {
        if (chip.render) {
          return (
            <span key={`extra:${chip.id}`} className="tasks-quick-add-extra-chip" data-extra-chip={chip.id}>
              {chip.render()}
            </span>
          );
        }
        const activeValue = chip.options?.length
          ? (selectedExtraChipOptions[chip.id] ?? chip.defaultOptionValue ?? chip.options[0]!.value)
          : undefined;
        const activeOption = chip.options?.find((opt) => opt.value === activeValue) ?? chip.options?.[0];
        const displayLabel = activeOption?.label ?? chip.label;
        return (
          <span
            key={`extra:${chip.id}`}
            className="task-chip tasks-quick-add-chip"
            data-kind="extra"
            data-extra-chip={chip.id}
            data-testid={`tasks-quick-add-extra-${chip.id}`}
          >
            {chip.options?.length ? (
              <select
                className="tasks-quick-add-chip-select"
                aria-label={chip.ariaLabel ?? chip.label}
                data-testid={`tasks-quick-add-extra-${chip.id}-select`}
                value={activeValue}
                onChange={(event) => onSelectExtraChipOption(chip.id, event.currentTarget.value)}
              >
                {chip.options.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <span>{displayLabel}</span>
            )}
            {chip.removable && (
              <button
                type="button"
                className="task-chip-remove"
                aria-label={`Remove ${displayLabel}`}
                data-testid={`tasks-quick-add-extra-${chip.id}-remove`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onRemoveExtraChip(chip)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            )}
          </span>
        );
      })}
      {previewChips.map((chip) => {
        const label =
          chip.kind === 'due' && chip.dueDate
            ? `${formatDueDate(chip.dueDate, today)}${chip.dueTime ? ` ${formatTaskTime(chip.dueTime, timeFormat)}` : ''}`
            : chip.label;
        return (
          <span
            key={`${chip.kind}:${chip.start}:${chip.label}`}
            className={chip.kind === 'tag' ? 'tag-pill task-chip tasks-quick-add-chip' : 'task-chip tasks-quick-add-chip'}
            data-kind={chip.kind}
          >
            {chip.kind === 'due' && <Calendar size={11} aria-hidden="true" />}
            {chip.kind === 'contact' && <ContactRound size={11} aria-hidden="true" />}
            {chip.kind === 'link' &&
              (chip.linkKind ? (
                <TaskLinkIcon kind={chip.linkKind} size={11} />
              ) : (
                <Link2 size={11} aria-hidden="true" />
              ))}
            <span>{label}</span>
            <button
              type="button"
              className="task-chip-remove"
              aria-label={`Remove ${label}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onRemoveParsedChip(chip)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
