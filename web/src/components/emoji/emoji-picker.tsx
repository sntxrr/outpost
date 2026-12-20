/*
 * Reusable, lazy-loaded emoji picker popover built on Outpost's <Popover> and
 * semantic theme variables.
 *
 * The emojibase-data JSON dataset is loaded via dynamic import() strictly on
 * first open so initial bundles stay lean.
 */
import {
  Clock,
  Flag,
  Hand,
  Hash,
  Lightbulb,
  PawPrint,
  Plane,
  Search,
  Smile,
  Trophy,
  UtensilsCrossed,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import { Popover } from '../ui/popover';
import {
  applySkinTone,
  EMOJI_CATEGORIES,
  getLoadedEmojiDataset,
  loadEmojiDataset,
  loadRecentEmojis,
  loadSkinTone,
  recordRecentEmoji,
  saveSkinTone,
  searchEmojis,
  SKIN_TONES,
  type EmojiDataset,
  type EmojiEntry,
  type SkinTone,
} from './emoji-data';
import '@outpost/notes-editor-core/styles/emoji.css';

const GRID_COLUMNS = 8;

type TabID = 'recent' | number;

const CATEGORY_ICONS: Readonly<Record<number, LucideIcon>> = {
  0: Smile,
  1: Hand,
  3: PawPrint,
  4: UtensilsCrossed,
  5: Plane,
  6: Trophy,
  7: Lightbulb,
  8: Hash,
  9: Flag,
};

interface CategoryTab {
  readonly id: TabID;
  readonly key: string;
  readonly label: string;
  readonly icon: LucideIcon;
}

const TABS: readonly CategoryTab[] = [
  { id: 'recent', key: 'recent', label: 'Recently used', icon: Clock },
  ...EMOJI_CATEGORIES.map((category) => ({
    id: category.id,
    key: category.key,
    label: category.label,
    icon: CATEGORY_ICONS[category.id] ?? Smile,
  })),
];

export interface EmojiPickerPanelProps {
  /** Called with the UTF-8 emoji string (with active skin tone applied) and entry metadata. */
  onSelect: (emoji: string, entry: EmojiEntry) => void;
  /** Called when the user closes the picker via Escape or after choosing an emoji. */
  onClose?: () => void;
  /** Ref forwarded to the search input for Popover `initialFocus`. */
  searchInputRef?: RefObject<HTMLInputElement | null>;
}

export function EmojiPickerPanel({
  onSelect,
  onClose,
  searchInputRef: externalSearchRef,
}: EmojiPickerPanelProps) {
  const sectionHeadingId = useId();
  const internalSearchRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = externalSearchRef ?? internalSearchRef;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const cellRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const toneRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const [dataset, setDataset] = useState<EmojiDataset | null>(() => getLoadedEmojiDataset());
  const [loadError, setLoadError] = useState(false);
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<TabID>(0);
  const [skinTone, setSkinTone] = useState<SkinTone>(() => loadSkinTone());
  const [recentHexcodes, setRecentHexcodes] = useState<string[]>(() => loadRecentEmojis());
  const [activeIndex, setActiveIndex] = useState(0);
  const [hoveredEntry, setHoveredEntry] = useState<EmojiEntry | null>(null);

  useEffect(() => {
    if (dataset) return;
    let cancelled = false;
    loadEmojiDataset()
      .then((loaded) => {
        if (!cancelled) {
          setDataset(loaded);
          setLoadError(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [dataset]);

  const trimmedQuery = query.trim();

  const items = useMemo<readonly EmojiEntry[]>(() => {
    if (!dataset) return [];
    if (trimmedQuery.length > 0) {
      return searchEmojis(dataset, trimmedQuery, { recentHexcodes, limit: 120 });
    }
    if (activeTab === 'recent') {
      const list: EmojiEntry[] = [];
      for (const hex of recentHexcodes) {
        const entry = dataset.byHexcode.get(hex);
        if (entry) list.push(entry);
      }
      return list;
    }
    return dataset.byGroup.get(activeTab) ?? [];
  }, [activeTab, dataset, recentHexcodes, trimmedQuery]);

  const safeActiveIndex = items.length === 0 ? 0 : Math.min(activeIndex, items.length - 1);

  const rows = useMemo(() => {
    const chunked: EmojiEntry[][] = [];
    for (let i = 0; i < items.length; i += GRID_COLUMNS) {
      chunked.push(items.slice(i, i + GRID_COLUMNS));
    }
    return chunked;
  }, [items]);

  const sectionTitle = useMemo(() => {
    if (trimmedQuery.length > 0) {
      return items.length === 1 ? '1 match' : `${items.length} matches`;
    }
    return TABS.find((tab) => tab.id === activeTab)?.label ?? 'Emojis';
  }, [activeTab, items.length, trimmedQuery]);

  const previewEntry = hoveredEntry ?? items[safeActiveIndex] ?? null;

  const focusCell = useCallback((nextIndex: number) => {
    setActiveIndex(nextIndex);
    const entry = items[nextIndex];
    if (entry) setHoveredEntry(entry);
    const button = cellRefs.current[nextIndex];
    if (button) {
      button.focus();
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [items]);

  const handleSelectEntry = useCallback((entry: EmojiEntry) => {
    const emoji = applySkinTone(entry, skinTone);
    setRecentHexcodes(recordRecentEmoji(entry.hexcode));
    onSelect(emoji, entry);
    onClose?.();
  }, [onClose, onSelect, skinTone]);

  const handleSelectTone = useCallback((tone: SkinTone) => {
    setSkinTone(tone);
    saveSkinTone(tone);
  }, []);

  const handleSelectTab = useCallback((tabId: TabID) => {
    setQuery('');
    setActiveTab(tabId);
    setActiveIndex(0);
    setHoveredEntry(null);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, []);

  const handlePanelKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
    }
  }, [onClose]);

  const handleSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && items.length > 0) {
      event.preventDefault();
      focusCell(0);
      return;
    }
    if (event.key === 'Enter' && trimmedQuery.length > 0 && items.length > 0) {
      const first = items[0];
      if (first) {
        event.preventDefault();
        handleSelectEntry(first);
      }
    }
  }, [focusCell, handleSelectEntry, items, trimmedQuery]);

  const handleTabKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (index + 1) % TABS.length;
        break;
      case 'ArrowLeft':
        nextIndex = (index - 1 + TABS.length) % TABS.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = TABS.length - 1;
        break;
      case 'ArrowDown':
        if (items.length > 0) {
          event.preventDefault();
          focusCell(0);
        }
        return;
      default:
        return;
    }
    const targetTab = TABS[nextIndex];
    if (!targetTab) return;
    event.preventDefault();
    handleSelectTab(targetTab.id);
    tabRefs.current[nextIndex]?.focus();
  }, [focusCell, handleSelectTab, items.length]);

  const handleGridKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.metaKey) return;
    if (items.length === 0) return;

    const current = safeActiveIndex;
    const rowStart = Math.floor(current / GRID_COLUMNS) * GRID_COLUMNS;
    const rowEnd = Math.min(items.length - 1, rowStart + GRID_COLUMNS - 1);

    let nextIndex: number | null = null;
    switch (event.key) {
      case 'ArrowRight':
        if (event.ctrlKey) return;
        if (current + 1 < items.length) nextIndex = current + 1;
        break;
      case 'ArrowLeft':
        if (event.ctrlKey) return;
        if (current - 1 >= 0) nextIndex = current - 1;
        break;
      case 'ArrowDown': {
        if (event.ctrlKey) return;
        const candidate = current + GRID_COLUMNS;
        if (candidate < items.length) {
          nextIndex = candidate;
        } else if (rowStart + GRID_COLUMNS < items.length) {
          // A shorter final row exists below the current column: land on its last item.
          nextIndex = items.length - 1;
        }
        break;
      }
      case 'ArrowUp':
        if (event.ctrlKey) return;
        if (current - GRID_COLUMNS >= 0) {
          nextIndex = current - GRID_COLUMNS;
        } else {
          event.preventDefault();
          searchInputRef.current?.focus();
          return;
        }
        break;
      case 'Home':
        nextIndex = event.ctrlKey ? 0 : rowStart;
        break;
      case 'End':
        nextIndex = event.ctrlKey ? items.length - 1 : rowEnd;
        break;
      default:
        return;
    }

    if (nextIndex === null) return;
    event.preventDefault();
    focusCell(nextIndex);
  }, [focusCell, items.length, safeActiveIndex, searchInputRef]);

  const handleToneKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (index + 1) % SKIN_TONES.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (index - 1 + SKIN_TONES.length) % SKIN_TONES.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = SKIN_TONES.length - 1;
        break;
      default:
        return;
    }
    const target = SKIN_TONES[nextIndex];
    if (!target) return;
    event.preventDefault();
    handleSelectTone(target.tone);
    toneRefs.current[nextIndex]?.focus();
  }, [handleSelectTone]);

  return (
    <div className="emoji-picker" data-testid="emoji-picker" onKeyDown={handlePanelKeyDown}>
      <div className="emoji-picker-search-row">
        <Search size={14} strokeWidth={1.75} className="emoji-picker-search-icon" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          role="searchbox"
          className="emoji-picker-search-input"
          aria-label="Search emojis"
          placeholder="Search emojis…"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
            setHoveredEntry(null);
            if (bodyRef.current) bodyRef.current.scrollTop = 0;
          }}
          onKeyDown={handleSearchKeyDown}
        />
        {query && (
          <button
            type="button"
            className="emoji-picker-search-clear"
            aria-label="Clear emoji search"
            onClick={() => {
              setQuery('');
              setActiveIndex(0);
              setHoveredEntry(null);
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
      </div>

      <div role="tablist" aria-label="Emoji categories" className="emoji-picker-tabs">
        {TABS.map((tab, index) => {
          const Icon = tab.icon;
          const selected = trimmedQuery.length === 0 && activeTab === tab.id;
          return (
            <button
              key={tab.key}
              ref={(el) => { tabRefs.current[index] = el; }}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-label={tab.label}
              title={tab.label}
              tabIndex={selected || (trimmedQuery.length > 0 && index === 0) ? 0 : -1}
              className="emoji-picker-tab"
              data-category={tab.key}
              onClick={() => handleSelectTab(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          );
        })}
      </div>

      <div ref={bodyRef} className="emoji-picker-body">
        {loadError ? (
          <p className="emoji-picker-status" role="alert">Could not load emojis.</p>
        ) : !dataset ? (
          <p className="emoji-picker-status" role="status">Loading emojis…</p>
        ) : items.length === 0 ? (
          <p className="emoji-picker-status" role="status">
            {trimmedQuery.length > 0
              ? 'No matching emojis.'
              : 'No recently used emojis yet.'}
          </p>
        ) : (
          <>
            <p className="emoji-picker-section-title" id={sectionHeadingId}>
              {sectionTitle}
            </p>
            <div
              role="grid"
              aria-labelledby={sectionHeadingId}
              className="emoji-picker-grid"
              onKeyDown={handleGridKeyDown}
            >
              {rows.map((row, rowIndex) => (
                <div key={rowIndex} role="row" className="emoji-picker-row">
                  {row.map((entry, colIndex) => {
                    const flatIndex = rowIndex * GRID_COLUMNS + colIndex;
                    const glyph = applySkinTone(entry, skinTone);
                    const isActive = flatIndex === safeActiveIndex;
                    return (
                      <button
                        key={entry.hexcode}
                        ref={(el) => { cellRefs.current[flatIndex] = el; }}
                        type="button"
                        role="gridcell"
                        className="emoji-picker-cell"
                        tabIndex={isActive ? 0 : -1}
                        aria-label={`${entry.label} :${entry.primaryShortcode}:`}
                        title={`${entry.label} (:${entry.primaryShortcode}:)`}
                        data-emoji={glyph}
                        data-shortcode={entry.primaryShortcode}
                        onFocus={() => {
                          setActiveIndex(flatIndex);
                          setHoveredEntry(entry);
                        }}
                        onMouseEnter={() => setHoveredEntry(entry)}
                        onClick={() => handleSelectEntry(entry)}
                      >
                        {glyph}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="emoji-picker-footer">
        <div className="emoji-picker-preview" aria-live="polite">
          {previewEntry ? (
            <>
              <span className="emoji-picker-preview-glyph" aria-hidden="true">
                {applySkinTone(previewEntry, skinTone)}
              </span>
              <span className="emoji-picker-preview-meta">
                <span className="emoji-picker-preview-label">{previewEntry.label}</span>
                <span className="emoji-picker-preview-code">:{previewEntry.primaryShortcode}:</span>
              </span>
            </>
          ) : (
            <span className="emoji-picker-preview-code">Choose an emoji</span>
          )}
        </div>

        <div role="radiogroup" aria-label="Skin tone" className="emoji-tone-group">
          {SKIN_TONES.map((option, index) => {
            const checked = skinTone === option.tone;
            return (
              <button
                key={option.tone}
                ref={(el) => { toneRefs.current[index] = el; }}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={option.label}
                title={option.label}
                tabIndex={checked ? 0 : -1}
                className="emoji-tone-button"
                data-skin-tone={option.tone}
                onClick={() => handleSelectTone(option.tone)}
                onKeyDown={(event) => handleToneKeyDown(event, index)}
              >
                <span className="emoji-tone-swatch" style={{ background: option.swatch }} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export interface EmojiPickerPopoverProps {
  /** Trigger element (e.g. an <IconButton icon={Smile} label="Insert emoji" />). */
  trigger?: ReactElement;
  /** Optional anchor when controlled without a trigger button. */
  anchor?: DOMRect | Element | (() => DOMRect | Element | null | undefined) | null;
  /** Controlled open state. */
  open?: boolean;
  onOpenChange?: (open: boolean, reason?: string) => void;
  /** Called with the UTF-8 emoji string (with skin tone applied) and entry metadata. */
  onSelect: (emoji: string, entry: EmojiEntry) => void;
  /** Where focus returns when the popover closes (typically the editor). */
  finalFocus?: RefObject<HTMLElement | null> | ((closeType: string) => void | boolean | HTMLElement | null);
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  label?: string;
  testID?: string;
  className?: string;
}

export function EmojiPickerPopover({
  trigger,
  anchor,
  open: controlledOpen,
  onOpenChange,
  onSelect,
  finalFocus,
  side = 'bottom',
  align = 'start',
  label = 'Emoji picker',
  testID = 'emoji-picker-popover',
  className,
}: EmojiPickerPopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  const handleOpenChange = useCallback((next: boolean, reason?: string) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next, reason);
  }, [controlledOpen, onOpenChange]);

  return (
    <Popover
      label={label}
      trigger={trigger}
      anchor={anchor}
      open={isOpen}
      onOpenChange={handleOpenChange}
      side={side}
      align={align}
      initialFocus={searchInputRef}
      finalFocus={finalFocus}
      testID={testID}
      className={className ? `emoji-picker-popover ${className}` : 'emoji-picker-popover'}
    >
      {(close) =>
        isOpen ? (
          <EmojiPickerPanel
            onSelect={onSelect}
            onClose={close}
            searchInputRef={searchInputRef}
          />
        ) : null
      }
    </Popover>
  );
}
