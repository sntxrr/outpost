/*
 * CodeMirror 6 :shortcode: emoji autocomplete extension.
 *
 * Kept in its own module separate from emoji-data.ts so editor-agnostic callers
 * (such as Mail Composer) never pull @codemirror/* into their bundles.
 */
import { completionStatus } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import {
  Facet,
  Prec,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import {
  EditorView,
  showTooltip,
  ViewPlugin,
  type Tooltip,
  type TooltipView,
  type ViewUpdate,
} from '@codemirror/view';
import {
  applySkinTone,
  DEFAULT_SHORTCODE_LIMIT,
  emojiShortcodeOptionId,
  findShortcodeTrigger,
  getLoadedEmojiDataset,
  loadEmojiDataset,
  loadRecentEmojis,
  loadSkinTone,
  recordRecentEmoji,
  searchEmojiShortcodes,
  type EmojiShortcodeMatch,
  type EmojiStorage,
  type ShortcodeTriggerMatch,
  type SkinTone,
} from './emoji-data';
import './emoji.css';

let nextMenuCounter = 0;

/**
 * Optional Facet supplying persistent storage for skin tone and recent emojis
 * without coupling `@outpost/notes-editor-core` to `localStorage`.
 */
export const emojiStorageAdapter = Facet.define<EmojiStorage | null, EmojiStorage | null>({
  combine: (values) => values.find((v) => v !== null) ?? null,
});

export interface EmojiShortcodeExtensionOptions {
  /** Guard returning false inside disabled regions (frontmatter, code blocks, inline code). */
  readonly canComplete?: (state: EditorState, pos: number) => boolean;
  /** Maximum number of candidates shown in the floating menu. */
  readonly limit?: number;
  /** Optional storage adapter for skin tone and recent emojis. */
  readonly storage?: EmojiStorage | null;
}

interface EmojiShortcodeState {
  readonly trigger: ShortcodeTriggerMatch | null;
  readonly items: readonly EmojiShortcodeMatch[];
  readonly activeIndex: number;
  readonly skinTone: SkinTone;
  readonly recentHexcodes: readonly string[];
  readonly dismissedFrom: number | null;
  readonly tooltip: Tooltip | null;
}

const EMPTY_STATE: EmojiShortcodeState = {
  trigger: null,
  items: [],
  activeIndex: 0,
  skinTone: 0,
  recentHexcodes: [],
  dismissedFrom: null,
  tooltip: null,
};

const setEmojiMatches = StateEffect.define<{
  from: number;
  query: string;
  items: readonly EmojiShortcodeMatch[];
  skinTone: SkinTone;
}>();

const setEmojiActiveIndex = StateEffect.define<number>();
const dismissEmojiMenu = StateEffect.define<number | null>();
const closeEmojiMenu = StateEffect.define<null>();

function isTypingOrDeleting(tr: Transaction): boolean {
  return tr.isUserEvent('input.type') || tr.isUserEvent('delete');
}

function detectTriggerInState(
  state: EditorState,
  canComplete: (state: EditorState, pos: number) => boolean,
): ShortcodeTriggerMatch | null {
  if (state.readOnly || !state.selection.main.empty) return null;
  if (completionStatus(state) === 'active') return null;

  const pos = state.selection.main.head;
  // Run the cheap line-local regex first before walking the Lezer syntax tree.
  const line = state.doc.lineAt(pos);
  const local = findShortcodeTrigger(line.text, pos - line.from);
  if (!local) return null;

  if (!canComplete(state, pos)) return null;

  return {
    from: line.from + local.from,
    to: line.from + local.to,
    query: local.query,
    hasTrailingColon: local.hasTrailingColon,
  };
}

function defaultCanComplete(state: EditorState): boolean {
  return !state.readOnly && state.selection.main.empty;
}

/**
 * Inserts a plain UTF-8 emoji into CodeMirror replacing `[from, to]` (or the
 * current main selection when no range is provided) as a single undoable step.
 */
export function insertEmojiInCodeMirror(
  view: EditorView,
  emoji: string,
  range?: { from: number; to: number },
  userEvent = 'input.type',
): void {
  if (view.state.readOnly) return;
  const { from, to } = range ?? view.state.selection.main;
  view.dispatch({
    changes: { from, to, insert: emoji },
    selection: { anchor: from + emoji.length },
    annotations: isolateHistory.of('full'),
    userEvent,
    scrollIntoView: true,
  });
}

const EMPTY_ATTRS: Record<string, string> = {};

export interface EmojiShortcodeExtensionBundle {
  readonly extension: Extension;
  readonly handleKeydown: (event: KeyboardEvent, view: EditorView) => boolean;
  readonly handleBlur: (event: FocusEvent, view: EditorView) => boolean;
}

export function createEmojiShortcodeExtension(
  options: EmojiShortcodeExtensionOptions = {},
): EmojiShortcodeExtensionBundle {
  const canComplete = options.canComplete ?? defaultCanComplete;
  const limit = options.limit ?? DEFAULT_SHORTCODE_LIMIT;
  const optionStorage = options.storage ?? null;
  const menuId = `emoji-shortcode-menu-${++nextMenuCounter}`;

  function resolveStorage(state: EditorState): EmojiStorage | null {
    return optionStorage ?? state.facet(emojiStorageAdapter);
  }

  function applySelection(view: EditorView, index: number): boolean {
    const current = view.state.field(emojiShortcodeField);
    if (!current.trigger || current.items.length === 0) return false;
    const match = current.items[index];
    if (!match) return false;
    const emoji = applySkinTone(match.entry, current.skinTone);
    recordRecentEmoji(match.entry.hexcode, resolveStorage(view.state));
    insertEmojiInCodeMirror(
      view,
      emoji,
      { from: current.trigger.from, to: current.trigger.to },
      'input.complete',
    );
    return true;
  }

  function createTooltipView(view: EditorView): TooltipView {
    const doc = view.dom.ownerDocument;
    const dom = doc.createElement('div');
    dom.id = menuId;
    dom.className = 'emoji-shortcode-menu';
    dom.setAttribute('role', 'listbox');
    dom.setAttribute('aria-label', 'Emoji suggestions');
    dom.dataset.testid = 'emoji-shortcode-menu';

    let lastItems: readonly EmojiShortcodeMatch[] = [];
    let lastActiveIndex = -1;
    let lastSkinTone: SkinTone = 0;

    function render(state: EmojiShortcodeState) {
      const itemsChanged = state.items !== lastItems || state.skinTone !== lastSkinTone;
      if (itemsChanged) {
        lastItems = state.items;
        lastSkinTone = state.skinTone;
        lastActiveIndex = -1;
        dom.replaceChildren();

        state.items.forEach((match, index) => {
          const glyph = applySkinTone(match.entry, state.skinTone);
          const button = doc.createElement('button');
          button.type = 'button';
          button.id = emojiShortcodeOptionId(menuId, index);
          button.setAttribute('role', 'option');
          button.setAttribute('aria-selected', index === state.activeIndex ? 'true' : 'false');
          button.className = 'emoji-shortcode-item';
          button.dataset.emoji = glyph;
          button.dataset.shortcode = match.matchedShortcode;

          const glyphEl = doc.createElement('span');
          glyphEl.className = 'emoji-shortcode-glyph';
          glyphEl.setAttribute('aria-hidden', 'true');
          glyphEl.textContent = glyph;

          const codeEl = doc.createElement('span');
          codeEl.className = 'emoji-shortcode-code';
          codeEl.textContent = `:${match.matchedShortcode}:`;

          const labelEl = doc.createElement('span');
          labelEl.className = 'emoji-shortcode-label';
          labelEl.textContent = match.entry.label;

          button.append(glyphEl, codeEl, labelEl);

          button.addEventListener('mousedown', (event) => {
            event.preventDefault();
          });
          button.addEventListener('mousemove', () => {
            const latest = view.state.field(emojiShortcodeField);
            if (latest.activeIndex !== index) {
              view.dispatch({ effects: setEmojiActiveIndex.of(index) });
            }
          });
          button.addEventListener('click', () => {
            applySelection(view, index);
            view.focus();
          });

          dom.append(button);
        });
      }

      if (state.activeIndex !== lastActiveIndex) {
        lastActiveIndex = state.activeIndex;
        const buttons = dom.querySelectorAll<HTMLButtonElement>('[role="option"]');
        buttons.forEach((button, index) => {
          const selected = index === state.activeIndex;
          button.setAttribute('aria-selected', selected ? 'true' : 'false');
          if (selected) {
            button.scrollIntoView({ block: 'nearest' });
          }
        });
      }
    }

    render(view.state.field(emojiShortcodeField));

    return {
      dom,
      offset: { x: 0, y: 4 },
      update(update: ViewUpdate) {
        const next = update.state.field(emojiShortcodeField);
        if (next.items.length > 0) {
          render(next);
        }
      },
    };
  }

  function makeTooltip(pos: number, existing: Tooltip | null): Tooltip {
    if (existing && existing.pos === pos) return existing;
    return {
      pos,
      above: false,
      strictSide: false,
      create: createTooltipView,
    };
  }

  const emojiShortcodeField = StateField.define<EmojiShortcodeState>({
    create: () => EMPTY_STATE,
    update(value, tr) {
      let next = value;

      for (const effect of tr.effects) {
        if (effect.is(closeEmojiMenu)) {
          return EMPTY_STATE;
        }
        if (effect.is(dismissEmojiMenu)) {
          return {
            ...EMPTY_STATE,
            dismissedFrom: effect.value,
          };
        }
        if (effect.is(setEmojiActiveIndex)) {
          if (next.items.length === 0) continue;
          const clamped = ((effect.value % next.items.length) + next.items.length) % next.items.length;
          next = { ...next, activeIndex: clamped };
        }
        if (effect.is(setEmojiMatches)) {
          const { from, query, items, skinTone } = effect.value;
          if (
            next.trigger
            && next.trigger.from === from
            && next.trigger.query === query
            && next.dismissedFrom !== from
          ) {
            next = {
              ...next,
              items,
              activeIndex: 0,
              skinTone,
              tooltip: items.length > 0 ? makeTooltip(from, next.tooltip) : null,
            };
          }
        }
      }

      if (!tr.docChanged && !tr.selection && completionStatus(tr.state) === completionStatus(tr.startState)) {
        return next;
      }

      const typedOrDeleted = isTypingOrDeleting(tr);
      const wasActive = next.trigger !== null && next.dismissedFrom !== next.trigger.from;

      if (!typedOrDeleted) {
        if (!wasActive) {
          if (next.dismissedFrom !== null) {
            const check = detectTriggerInState(tr.state, canComplete);
            if (!check || check.from !== next.dismissedFrom) return EMPTY_STATE;
          }
          return next;
        }
        if (tr.docChanged) return EMPTY_STATE;
      }

      const trigger = detectTriggerInState(tr.state, canComplete);
      if (!trigger) {
        return EMPTY_STATE;
      }

      if (!typedOrDeleted && next.trigger?.from !== trigger.from) {
        return EMPTY_STATE;
      }

      if (next.dismissedFrom === trigger.from) {
        return {
          ...EMPTY_STATE,
          trigger,
          dismissedFrom: next.dismissedFrom,
        };
      }

      const storage = resolveStorage(tr.state);
      const sameTriggerSession = next.trigger !== null && next.trigger.from === trigger.from;
      const skinTone = sameTriggerSession ? next.skinTone : loadSkinTone(storage);
      const recentHexcodes = sameTriggerSession ? next.recentHexcodes : loadRecentEmojis(storage);

      const loaded = getLoadedEmojiDataset();
      if (!loaded) {
        return {
          trigger,
          items: [],
          activeIndex: 0,
          skinTone,
          recentHexcodes,
          dismissedFrom: null,
          tooltip: null,
        };
      }

      const items = searchEmojiShortcodes(loaded, trigger.query, {
        limit,
        recentHexcodes,
      });
      const sameQuery = sameTriggerSession && next.trigger?.query === trigger.query;
      const activeIndex = sameQuery
        ? Math.min(next.activeIndex, Math.max(0, items.length - 1))
        : 0;

      return {
        trigger,
        items,
        activeIndex,
        skinTone,
        recentHexcodes,
        dismissedFrom: null,
        tooltip: items.length > 0 ? makeTooltip(trigger.from, next.tooltip) : null,
      };
    },
    provide: (field) => [
      showTooltip.from(field, (state) => state.tooltip),
      EditorView.contentAttributes.compute([field], (state): Record<string, string> => {
        const current = state.field(field);
        if (!current.trigger || current.items.length === 0 || current.dismissedFrom === current.trigger.from) {
          return EMPTY_ATTRS;
        }
        return {
          'aria-expanded': 'true',
          'aria-controls': menuId,
          'aria-activedescendant': emojiShortcodeOptionId(menuId, current.activeIndex),
        };
      }),
    ],
  });

  const lazyLoaderPlugin = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private pendingKey: string | null = null;

      constructor(private readonly view: EditorView) {}

      update(update: ViewUpdate) {
        const current = update.state.field(emojiShortcodeField);
        if (!current.trigger || current.dismissedFrom === current.trigger.from) return;
        if (getLoadedEmojiDataset()) return;

        const key = `${current.trigger.from}:${current.trigger.query}`;
        if (this.pendingKey === key) return;
        this.pendingKey = key;

        const expectedFrom = current.trigger.from;

        void loadEmojiDataset()
          .then((dataset) => {
            if (this.destroyed || !this.view.dom.isConnected) return;
            const latest = this.view.state.field(emojiShortcodeField);
            if (
              !latest.trigger
              || latest.trigger.from !== expectedFrom
              || latest.dismissedFrom === expectedFrom
            ) {
              return;
            }
            const items = searchEmojiShortcodes(dataset, latest.trigger.query, {
              limit,
              recentHexcodes: latest.recentHexcodes,
            });
            this.view.dispatch({
              effects: setEmojiMatches.of({
                from: latest.trigger.from,
                query: latest.trigger.query,
                items,
                skinTone: latest.skinTone,
              }),
            });
          })
          .catch(() => {
            this.pendingKey = null;
          });
      }

      destroy() {
        this.destroyed = true;
      }
    },
  );

  function handleBlur(_event: FocusEvent, view: EditorView): boolean {
    const current = view.state.field(emojiShortcodeField);
    if (current.tooltip || current.items.length > 0 || current.trigger !== null) {
      view.dispatch({ effects: closeEmojiMenu.of(null) });
    }
    return false;
  }

  function handleKeydown(event: KeyboardEvent, view: EditorView): boolean {
    if (event.isComposing) return false;
    const current = view.state.field(emojiShortcodeField);
    if (!current.trigger || current.items.length === 0 || current.dismissedFrom === current.trigger.from) {
      return false;
    }

    const hasAnyModifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;

    switch (event.key) {
      case 'ArrowDown':
        if (hasAnyModifier) return false;
        event.preventDefault();
        event.stopPropagation();
        view.dispatch({ effects: setEmojiActiveIndex.of(current.activeIndex + 1) });
        return true;
      case 'ArrowUp':
        if (hasAnyModifier) return false;
        event.preventDefault();
        event.stopPropagation();
        view.dispatch({ effects: setEmojiActiveIndex.of(current.activeIndex - 1) });
        return true;
      case 'Enter':
      case 'Tab':
        if (hasAnyModifier) return false;
        event.preventDefault();
        event.stopPropagation();
        applySelection(view, current.activeIndex);
        return true;
      case 'Escape':
        if (event.metaKey || event.ctrlKey || event.altKey) return false;
        event.preventDefault();
        event.stopPropagation();
        view.dispatch({ effects: dismissEmojiMenu.of(current.trigger.from) });
        return true;
      default:
        return false;
    }
  }

  const keyHandler = Prec.highest(
    EditorView.domEventHandlers({
      blur: handleBlur,
      keydown: handleKeydown,
    }),
  );

  const tooltipClassTheme = EditorView.theme({
    '.cm-tooltip:has(> .emoji-shortcode-menu)': {
      border: 'none',
      backgroundColor: 'transparent',
      boxShadow: 'none',
      padding: '0',
    },
  });

  return {
    extension: [emojiShortcodeField, lazyLoaderPlugin, keyHandler, tooltipClassTheme],
    handleKeydown,
    handleBlur,
  };
}

export function emojiShortcodeExtension(options: EmojiShortcodeExtensionOptions = {}): Extension {
  return createEmojiShortcodeExtension(options).extension;
}
