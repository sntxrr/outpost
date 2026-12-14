import { useLocation } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { keyboardLayout, refreshKeyboardLayout } from './keyboard-layout';
export { keyboardLayout } from './keyboard-layout';
import {
  createShortcutMatcher,
  destructiveShortcutActions,
  equivalentStroke,
  isScopeActive,
  isSharedShortcutScope,
  keyboardStrokes,
  parseBinding,
  pillarScopeForPath,
  type PillarShortcutScope,
  type ShortcutActionId,
  type ShortcutDefinition,
  type ShortcutScope,
} from './registry';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const TEXT_ENTRY_TARGET_SELECTOR =
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"]), ' +
  'textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], .cm-editor';

export const SELECT_TARGET_SELECTOR = 'select';

export const WORKBENCH_TARGET_SELECTOR = '[data-workbench]';

export type ShortcutTargetKind = 'none' | 'text' | 'select' | 'workbench';

interface ElementLike {
  isContentEditable?: boolean;
  closest: (selector: string) => unknown;
}

function resolveTargetElement(target: EventTarget | undefined): ElementLike | null {
  if (!target || typeof target !== 'object') return null;
  if ('closest' in target && typeof (target as { closest?: unknown }).closest === 'function') {
    return target as unknown as ElementLike;
  }
  if ('parentElement' in target) {
    const parent = (target as { parentElement?: unknown }).parentElement;
    if (parent && typeof parent === 'object' && 'closest' in parent && typeof (parent as { closest?: unknown }).closest === 'function') {
      return parent as unknown as ElementLike;
    }
  }
  return null;
}

/**
 * True when focus is inside a text-entry control (text inputs, textareas,
 * contenteditable regions, ARIA textboxes/comboboxes, or CodeMirror editors).
 * Excludes native `<select>` dropdowns.
 */
export function isTextEntryTarget(target: EventTarget | undefined): boolean {
  const element = resolveTargetElement(target);
  if (!element) return false;
  return Boolean(element.isContentEditable || element.closest(TEXT_ENTRY_TARGET_SELECTOR));
}

/** True when focus is inside a native `<select>` dropdown control. */
export function isSelectTarget(target: EventTarget | undefined): boolean {
  const element = resolveTargetElement(target);
  return Boolean(element?.closest(SELECT_TARGET_SELECTOR));
}

/** True when focus is inside the Workbench drawer. */
export function isWorkbenchTarget(target: EventTarget | undefined): boolean {
  const element = resolveTargetElement(target);
  return Boolean(element?.closest(WORKBENCH_TARGET_SELECTOR));
}

export function shortcutTargetKind(target: EventTarget | undefined): ShortcutTargetKind {
  if (isTextEntryTarget(target)) return 'text';
  if (isSelectTarget(target)) return 'select';
  if (isWorkbenchTarget(target)) return 'workbench';
  return 'none';
}

export function isEditingTarget(target: EventTarget | undefined): boolean {
  const kind = shortcutTargetKind(target);
  return kind === 'text' || kind === 'select';
}

export interface ShortcutRegistration<Id extends string = ShortcutActionId> {
  order: number;
  definitions: readonly ShortcutDefinition<Id>[];
  activePillar: PillarShortcutScope | null;
  onAction: (action: Id) => void;
}

/**
 * Actions allowed to run even while focus is inside a text-entry target,
 * provided the key press includes a non-Shift modifier (`Alt`, `Ctrl`, or `Meta`)
 * so user-rebound plain-letter chords never hijack typing.
 */
function isEditingAllowedAction(action: string): boolean {
  return (
    action === 'palette.open' ||
    action === 'shell.newMenu' ||
    action === 'shell.toggleSidebar' ||
    action === 'shell.toggleWorkbench' ||
    action.startsWith('nav.')
  );
}

function strokeHasNonShiftModifier(stroke: string): boolean {
  return /^(?:mod|ctrl|meta|alt)\+/u.test(stroke);
}

/**
 * Early-return gate for `onGlobalKeyDown`: inside text-entry targets, skip
 * unmodified or Shift-only keystrokes so typing never touches the coordinator.
 * `<select>` dropdowns do not return early so shell shortcuts pass through.
 */
export function shouldSkipGlobalKeyDownForTarget(
  targetKind: ShortcutTargetKind,
  event: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey'>,
): boolean {
  return targetKind === 'text' && !event.altKey && !event.ctrlKey && !event.metaKey;
}

/**
 * Returns true when a global keydown event must be ignored by the shortcut
 * coordinator, including whenever `AltGraph` is active so European/Polish
 * keyboards (such as AltGr+N -> ń) keep typing accented letters unobstructed.
 */
export function shouldIgnoreShortcutKeyEvent(
  event: Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'repeat'> & {
    getModifierState?: (key: string) => boolean;
  },
): boolean {
  return Boolean(event.defaultPrevented || event.isComposing || event.repeat || event.getModifierState?.('AltGraph'));
}

export function createShortcutCoordinator<Id extends string = ShortcutActionId>() {
  const registrations = new Set<ShortcutRegistration<Id>>();
  let handlers = new Map<Id, (action: Id) => void>();
  let scopes = new Map<Id, ShortcutScope>();
  let sharedChordPrefixes: string[] = [];
  let matcher = createShortcutMatcher<Id>([], null);

  function rebuild() {
    const sorted = [...registrations].sort((a, b) => a.order - b.order);
    const activeDefinitions = new Map<Id, ShortcutDefinition<Id>>();
    const nextHandlers = new Map<Id, (action: Id) => void>();
    const nextScopes = new Map<Id, ShortcutScope>();
    let activePillar: PillarShortcutScope | null = null;
    for (const registration of sorted) {
      if (registration.activePillar !== null) activePillar = registration.activePillar;
      for (const definition of registration.definitions) {
        if (!isScopeActive(definition.scope, registration.activePillar)) continue;
        activeDefinitions.set(definition.id, definition);
        nextHandlers.set(definition.id, registration.onAction);
        nextScopes.set(definition.id, definition.scope);
      }
    }
    const nextSharedChordPrefixes: string[] = [];
    for (const definition of activeDefinitions.values()) {
      if (!isSharedShortcutScope(definition.scope)) continue;
      for (const raw of [definition.binding, ...(definition.fallbackBindings ?? [])]) {
        if (!raw) continue;
        const parsed = parseBinding(raw);
        if (parsed && parsed.length > 1) nextSharedChordPrefixes.push(parsed[0]!);
      }
    }
    handlers = nextHandlers;
    scopes = nextScopes;
    sharedChordPrefixes = nextSharedChordPrefixes;
    matcher = createShortcutMatcher([...activeDefinitions.values()], activePillar);
  }

  return {
    get size() {
      return registrations.size;
    },
    register(registration: ShortcutRegistration<Id>) {
      registrations.add(registration);
      rebuild();
      return () => {
        registrations.delete(registration);
        rebuild();
      };
    },
    reset() {
      matcher.reset();
    },
    /** `strokes` is one key press: a stroke, or what `keyboardStrokes()` returned for it. */
    dispatch(
      strokes: string | readonly string[],
      now: number,
      editing: boolean | ShortcutTargetKind,
      beforeAction?: () => void,
      options?: {
        blockedActions?: ReadonlySet<Id>;
        onActionDispatched?: (action: Id) => void;
      },
    ): boolean {
      const targetKind: ShortcutTargetKind =
        editing === true ? 'text' : editing === false ? 'none' : editing;
      const candidates = typeof strokes === 'string' ? [strokes] : strokes;
      if (targetKind === 'text') {
        matcher.reset();
        if (!candidates.some(strokeHasNonShiftModifier)) return false;
      }
      const match = matcher.press(strokes, now);
      if (!match) return false;
      if (targetKind === 'text' && (!('action' in match) || !isEditingAllowedAction(match.action))) {
        matcher.reset();
        return false;
      }
      if (targetKind === 'select' || targetKind === 'workbench') {
        if ('action' in match) {
          const scope = scopes.get(match.action);
          if (!scope || !isSharedShortcutScope(scope) || (targetKind === 'workbench' && match.action === 'shell.create')) {
            matcher.reset();
            return false;
          }
        } else if (!sharedChordPrefixes.some((prefix) => candidates.some((candidate) => equivalentStroke(prefix, candidate)))) {
          matcher.reset();
          return false;
        }
      }
      if ('action' in match && options?.blockedActions?.has(match.action)) {
        beforeAction?.();
        return false;
      }
      beforeAction?.();
      if ('action' in match) {
        handlers.get(match.action)?.(match.action);
        options?.onActionDispatched?.(match.action);
      }
      return true;
    },
  };
}

interface ShortcutGuard {
  blockedActions: ReadonlySet<ShortcutActionId>;
  onAction: (action: ShortcutActionId) => void;
}

const globalCoordinator = createShortcutCoordinator<ShortcutActionId>();
let activeShortcutGuard: ShortcutGuard | null = null;
let nextOrder = 0;

function onGlobalKeyDown(event: KeyboardEvent) {
  if (shouldIgnoreShortcutKeyEvent(event)) return;
  if (event.key === 'Alt') refreshKeyboardLayout();
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
  if (document.querySelector('.dialog[data-open], dialog[open]:not([data-draft-editor]), [data-pillar-switcher]')) {
    globalCoordinator.reset();
    return;
  }
  const targetKind = shortcutTargetKind(event.composedPath()[0]);
  if (shouldSkipGlobalKeyDownForTarget(targetKind, event)) {
    globalCoordinator.reset();
    return;
  }
  const strokes = keyboardStrokes(event, keyboardLayout());
  const guard = activeShortcutGuard;
  globalCoordinator.dispatch(
    strokes,
    performance.now(),
    targetKind,
    () => event.preventDefault(),
    guard ? { blockedActions: guard.blockedActions, onActionDispatched: guard.onAction } : undefined,
  );
}

/**
 * Guards live shortcuts while the non-modal `?` shortcut card is open:
 * blocks destructive single-key mutations (registered via
 * `destructiveShortcutActions`, plus a capture guard on bare Delete,
 * Backspace, and ⌘⌫) and notifies `onSafeAction` whenever a safe shortcut
 * executes so the card can close immediately.
 */
export function useShortcutCardGuard(active: boolean, onSafeAction: (action: ShortcutActionId) => void) {
  const onSafeActionRef = useRef(onSafeAction);
  useIsomorphicLayoutEffect(() => {
    onSafeActionRef.current = onSafeAction;
  }, [onSafeAction]);

  useIsomorphicLayoutEffect(() => {
    if (!active) return;
    const guard: ShortcutGuard = {
      blockedActions: destructiveShortcutActions,
      onAction: (action) => onSafeActionRef.current(action),
    };
    activeShortcutGuard = guard;
    const blockDirectDelete = (event: KeyboardEvent) => {
      if (event.isComposing || isEditingTarget(event.composedPath()[0])) return;
      if (document.querySelector('.dialog[data-open], dialog[open]')) return;
      const isDelete = event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      const isBackspace = event.key === 'Backspace' && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (!isDelete && !isBackspace) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', blockDirectDelete, true);
    return () => {
      window.removeEventListener('keydown', blockDirectDelete, true);
      if (activeShortcutGuard === guard) activeShortcutGuard = null;
    };
  }, [active]);
}

function resetGlobalCoordinator() {
  globalCoordinator.reset();
}

function attachGlobalListeners() {
  refreshKeyboardLayout();
  window.addEventListener('keydown', onGlobalKeyDown);
  window.addEventListener('blur', resetGlobalCoordinator);
  document.addEventListener('focusin', resetGlobalCoordinator);
}

function detachGlobalListeners() {
  window.removeEventListener('keydown', onGlobalKeyDown);
  window.removeEventListener('blur', resetGlobalCoordinator);
  document.removeEventListener('focusin', resetGlobalCoordinator);
}

export function useShortcuts(
  onAction: (action: ShortcutActionId) => void,
  paused: boolean,
  definitions: readonly ShortcutDefinition[],
  activePillar?: PillarShortcutScope | null,
  options?: { priority?: boolean },
) {
  // A priority registration wins its bindings over every ordinary one, even
  // one that mounts later (the toast host's Undo key, for example).
  const [order] = useState(() => ++nextOrder + (options?.priority ? 1e9 : 0));
  const onActionRef = useRef(onAction);
  useIsomorphicLayoutEffect(() => {
    onActionRef.current = onAction;
  }, [onAction]);
  const pathname = useLocation({ select: (location) => location.pathname });
  const pillar = activePillar === undefined ? pillarScopeForPath(pathname) : activePillar;
  // Single-stroke `nav.switchPillar` bindings are coordinated directly by
  // PillarSwitcher so forward/Shift-reverse, held-modifier repeat taps, and
  // modifier-release commit work cleanly without competing preventDefault calls.
  // Two-key chord overrides (e.g. `g p`) still flow through the shared coordinator.
  const registeredDefinitions = useMemo(
    () => definitions.filter((definition) => {
      if (definition.id !== 'nav.switchPillar') return true;
      const parsed = parseBinding(definition.binding);
      return Boolean(parsed && parsed.length > 1);
    }),
    [definitions],
  );

  useIsomorphicLayoutEffect(() => {
    if (paused) return;
    const wasEmpty = globalCoordinator.size === 0;
    const unregister = globalCoordinator.register({
      order,
      definitions: registeredDefinitions,
      activePillar: pillar,
      onAction: (action) => onActionRef.current(action),
    });
    if (wasEmpty) attachGlobalListeners();
    return () => {
      unregister();
      if (globalCoordinator.size === 0) detachGlobalListeners();
    };
  }, [order, paused, registeredDefinitions, pillar]);
}
