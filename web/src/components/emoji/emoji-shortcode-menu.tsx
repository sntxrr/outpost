/*
 * Reusable :shortcode: autocomplete listbox component and controller hook.
 *
 * Editor-agnostic (zero @codemirror/* imports) so Mail Composer (TipTap +
 * PlainTextBody) and SignatureEditor can integrate it without pulling
 * CodeMirror into /mail bundles.
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  applySkinTone,
  findShortcodeTrigger,
  getLoadedEmojiDataset,
  loadEmojiDataset,
  loadRecentEmojis,
  loadSkinTone,
  recordRecentEmoji,
  searchEmojiShortcodes,
  type EmojiEntry,
  type EmojiShortcodeMatch,
  type ShortcodeTriggerMatch,
  type SkinTone,
} from './emoji-data';
import '@outpost/notes-editor-core/styles/emoji.css';

export const DEFAULT_SHORTCODE_LIMIT = 8;

/** Returns the deterministic DOM `id` for an option inside an emoji shortcode menu. */
export function emojiShortcodeOptionId(menuId: string, index: number): string {
  return `${menuId}-option-${index}`;
}

export interface EmojiShortcodeMenuProps {
  items: readonly EmojiShortcodeMatch[];
  activeIndex: number;
  skinTone?: SkinTone;
  onSelect: (match: EmojiShortcodeMatch, emoji: string) => void;
  onActiveIndexChange?: (index: number) => void;
  id?: string;
  className?: string;
  style?: CSSProperties;
  testID?: string;
}

export function EmojiShortcodeMenu({
  items,
  activeIndex,
  skinTone = 0,
  onSelect,
  onActiveIndexChange,
  id,
  className,
  style,
  testID = 'emoji-shortcode-menu',
}: EmojiShortcodeMenuProps) {
  const generatedId = useId();
  const menuId = id ?? generatedId;
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    const active = itemRefs.current[activeIndex];
    active?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  if (items.length === 0) return null;

  return (
    <div
      id={menuId}
      role="listbox"
      aria-label="Emoji suggestions"
      className={className ? `emoji-shortcode-menu ${className}` : 'emoji-shortcode-menu'}
      style={style}
      data-testid={testID}
    >
      {items.map((match, index) => {
        const glyph = applySkinTone(match.entry, skinTone);
        const selected = index === activeIndex;
        return (
          <button
            key={match.entry.hexcode}
            id={emojiShortcodeOptionId(menuId, index)}
            ref={(el) => { itemRefs.current[index] = el; }}
            type="button"
            role="option"
            aria-selected={selected}
            className="emoji-shortcode-item"
            data-emoji={glyph}
            data-shortcode={match.matchedShortcode}
            onMouseDown={(event) => {
              // Keep focus inside the host editor when picking with the mouse.
              event.preventDefault();
            }}
            onMouseMove={() => {
              if (index !== activeIndex) onActiveIndexChange?.(index);
            }}
            onClick={() => onSelect(match, glyph)}
          >
            <span className="emoji-shortcode-glyph" aria-hidden="true">{glyph}</span>
            <span className="emoji-shortcode-code">:{match.matchedShortcode}:</span>
            <span className="emoji-shortcode-label">{match.entry.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface UseEmojiShortcodeMenuOptions {
  readonly limit?: number;
  readonly onInsert: (emoji: string, trigger: ShortcodeTriggerMatch, entry: EmojiEntry) => void;
}

export interface UpdateShortcodeMenuOptions {
  /**
   * Pass `false` on selection-only cursor moves so navigating onto existing
   * `:word` text does not pop open the menu. When `false`, an already-open
   * menu stays open only while the caret remains inside the same trigger.
   * Defaults to `true` (user typing / deleting).
   */
  readonly fromInput?: boolean;
}

export interface EmojiShortcodeMenuController {
  readonly menuId: string;
  readonly isOpen: boolean;
  readonly items: readonly EmojiShortcodeMatch[];
  readonly activeIndex: number;
  readonly activeOptionId: string | undefined;
  readonly skinTone: SkinTone;
  readonly trigger: ShortcodeTriggerMatch | null;
  setActiveIndex: (index: number) => void;
  updateFromText: (text: string, cursorPos: number, options?: UpdateShortcodeMenuOptions) => void;
  select: (index?: number) => boolean;
  dismiss: () => void;
  reset: () => void;
  handleKeyDown: (event: KeyboardEvent | ReactKeyboardEvent) => boolean;
}

function isComposingKeyEvent(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  if ('nativeEvent' in event) {
    return Boolean(event.nativeEvent.isComposing);
  }
  return Boolean(event.isComposing);
}

/**
 * Reusable controller hook for plain-text (<textarea>) and rich-text (TipTap)
 * editors integrating <EmojiShortcodeMenu>. Loads emojibase-data lazily only on
 * the first valid :shortcode: trigger.
 */
export function useEmojiShortcodeMenu({
  limit = DEFAULT_SHORTCODE_LIMIT,
  onInsert,
}: UseEmojiShortcodeMenuOptions): EmojiShortcodeMenuController {
  const menuId = useId();
  const [trigger, setTrigger] = useState<ShortcodeTriggerMatch | null>(null);
  const [items, setItems] = useState<readonly EmojiShortcodeMatch[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [skinTone, setSkinTone] = useState<SkinTone>(() => loadSkinTone());

  const triggerRef = useRef<ShortcodeTriggerMatch | null>(null);
  const itemsRef = useRef<readonly EmojiShortcodeMatch[]>([]);
  const activeIndexRef = useRef(0);
  const dismissedFromRef = useRef<number | null>(null);
  const recentsRef = useRef<readonly string[]>([]);
  const onInsertRef = useRef(onInsert);
  onInsertRef.current = onInsert;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearMenu = useCallback((clearDismissed: boolean) => {
    triggerRef.current = null;
    itemsRef.current = [];
    activeIndexRef.current = 0;
    if (clearDismissed) dismissedFromRef.current = null;
    setTrigger(null);
    setItems([]);
    setActiveIndex(0);
  }, []);

  const dismiss = useCallback(() => {
    if (triggerRef.current) {
      dismissedFromRef.current = triggerRef.current.from;
    }
    clearMenu(false);
  }, [clearMenu]);

  const reset = useCallback(() => {
    clearMenu(true);
  }, [clearMenu]);

  const updateFromText = useCallback((
    text: string,
    cursorPos: number,
    options: UpdateShortcodeMenuOptions = {},
  ) => {
    const fromInput = options.fromInput ?? true;
    const match = findShortcodeTrigger(text, cursorPos);
    if (!match) {
      clearMenu(true);
      return;
    }

    const previous = triggerRef.current;
    const continuingSameTrigger = previous !== null && previous.from === match.from;

    // Do not open the menu on caret navigation alone unless already active on this trigger.
    if (!fromInput && !continuingSameTrigger) {
      clearMenu(true);
      return;
    }
    if (dismissedFromRef.current === match.from) {
      clearMenu(false);
      return;
    }

    // Read localStorage preferences once when opening a new trigger rather than on every keystroke.
    if (!continuingSameTrigger) {
      setSkinTone(loadSkinTone());
      recentsRef.current = loadRecentEmojis();
    }

    const previousQuery = previous?.query;
    triggerRef.current = match;
    setTrigger(match);

    const loaded = getLoadedEmojiDataset();
    if (loaded) {
      const nextItems = searchEmojiShortcodes(loaded, match.query, {
        limit,
        recentHexcodes: recentsRef.current,
      });
      itemsRef.current = nextItems;
      setItems(nextItems);
      const nextIndex = previousQuery === match.query
        ? Math.min(activeIndexRef.current, Math.max(0, nextItems.length - 1))
        : 0;
      activeIndexRef.current = nextIndex;
      setActiveIndex(nextIndex);
      return;
    }

    const expectedFrom = match.from;
    void loadEmojiDataset()
      .then((dataset) => {
        if (!mountedRef.current) return;
        const current = triggerRef.current;
        if (!current || current.from !== expectedFrom) return;
        if (dismissedFromRef.current === expectedFrom) return;
        const nextItems = searchEmojiShortcodes(dataset, current.query, {
          limit,
          recentHexcodes: recentsRef.current,
        });
        itemsRef.current = nextItems;
        activeIndexRef.current = 0;
        setItems(nextItems);
        setActiveIndex(0);
      })
      .catch(() => {
        // Leave editor unaffected if dynamic chunk fails to load.
      });
  }, [clearMenu, limit]);

  const select = useCallback((index?: number) => {
    const currentTrigger = triggerRef.current;
    const currentItems = itemsRef.current;
    if (!currentTrigger || currentItems.length === 0) return false;
    const chosenIndex = index ?? activeIndexRef.current;
    const match = currentItems[chosenIndex];
    if (!match) return false;
    const emoji = applySkinTone(match.entry, loadSkinTone());
    recordRecentEmoji(match.entry.hexcode);
    clearMenu(true);
    onInsertRef.current(emoji, currentTrigger, match.entry);
    return true;
  }, [clearMenu]);

  const setActive = useCallback((index: number) => {
    activeIndexRef.current = index;
    setActiveIndex(index);
  }, []);

  const handleKeyDown = useCallback((event: KeyboardEvent | ReactKeyboardEvent): boolean => {
    if (isComposingKeyEvent(event)) return false;
    const currentItems = itemsRef.current;
    if (!triggerRef.current || currentItems.length === 0) return false;

    const hasAnyModifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;

    switch (event.key) {
      case 'ArrowDown': {
        if (hasAnyModifier) return false;
        event.preventDefault();
        event.stopPropagation();
        const next = (activeIndexRef.current + 1) % currentItems.length;
        setActive(next);
        return true;
      }
      case 'ArrowUp': {
        if (hasAnyModifier) return false;
        event.preventDefault();
        event.stopPropagation();
        const next = (activeIndexRef.current - 1 + currentItems.length) % currentItems.length;
        setActive(next);
        return true;
      }
      case 'Enter':
      case 'Tab': {
        if (hasAnyModifier) return false;
        event.preventDefault();
        event.stopPropagation();
        return select(activeIndexRef.current);
      }
      case 'Escape': {
        if (event.metaKey || event.ctrlKey || event.altKey) return false;
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        return true;
      }
      default:
        return false;
    }
  }, [dismiss, select, setActive]);

  const isOpen = trigger !== null && items.length > 0;

  return {
    menuId,
    isOpen,
    items,
    activeIndex,
    activeOptionId: isOpen ? emojiShortcodeOptionId(menuId, activeIndex) : undefined,
    skinTone,
    trigger,
    setActiveIndex: setActive,
    updateFromText,
    select,
    dismiss,
    reset,
    handleKeyDown,
  };
}
