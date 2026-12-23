export type ShortcutActionId =
  | 'palette.open'
  | 'shell.newMenu'
  | 'shell.create'
  | 'shell.toggleSidebar'
  | 'shell.toggleWorkbench'
  | 'shell.focusFilter'
  | 'shell.cheatSheet'
  | 'shell.undo'
  | 'nav.switchPillar'
  | 'nav.email'
  | 'nav.drive'
  | 'nav.notes'
  | 'nav.calendar'
  | 'calendar.newEvent'
  | 'calendar.today'
  | 'calendar.previous'
  | 'calendar.next'
  | 'calendar.day'
  | 'calendar.week'
  | 'calendar.month'
  | 'calendar.agenda'
  | 'calendar.delete'
  | 'nav.contacts'
  | 'nav.tasks'
  | 'tasks.new'
  | 'tasks.next'
  | 'tasks.previous'
  | 'tasks.complete'
  | 'tasks.archive'
  | 'tasks.trash'
  | 'tasks.snooze'
  | 'tasks.waitingOn'
  | 'contacts.next'
  | 'contacts.previous'
  | 'contacts.new'
  | 'contacts.edit'
  | 'nav.settings'
  | 'nav.admin'
  | 'notes.new'
  | 'notes.trash'
  | 'drive.hiddenFiles'
  | 'drive.details'
  | 'drive.move'
  | 'drive.trash'
  | 'email.reply'
  | 'email.replyAll'
  | 'email.forward'
  | 'mail.next'
  | 'mail.previous'
  | 'mail.archive'
  | 'mail.trash'
  | 'mail.flag'
  | 'mail.toggleRead'
  | 'mail.select'
  | 'mail.move'
  | 'mail.snooze'
  | 'mail.views'
  | 'mail.followUp';

export type SharedShortcutScope = 'Global' | 'Shell' | 'Navigation';
export type PillarShortcutScope = 'Email' | 'Drive' | 'Notes' | 'Calendar' | 'Contacts' | 'Tasks';
export type ShortcutScope = SharedShortcutScope | PillarShortcutScope;

export const shortcutScopes: readonly ShortcutScope[] = [
  'Global',
  'Shell',
  'Navigation',
  'Email',
  'Calendar',
  'Contacts',
  'Tasks',
  'Drive',
  'Notes',
];

export interface ShortcutDefinition<Id extends string = ShortcutActionId> {
  id: Id;
  label: string;
  scope: ShortcutScope;
  description: string;
  binding: string;
  /** Optional passive fallback bindings when the default binding is browser-reserved or aliased. */
  fallbackBindings?: readonly string[];
}

export function isSharedShortcutScope(scope: ShortcutScope): scope is SharedShortcutScope {
  return scope === 'Global' || scope === 'Shell' || scope === 'Navigation';
}

export function scopesConflict(a: ShortcutScope, b: ShortcutScope): boolean {
  return a === b || isSharedShortcutScope(a) || isSharedShortcutScope(b);
}

const pillarScopeByPrefix: readonly (readonly [string, PillarShortcutScope])[] = [
  ['/mail', 'Email'],
  ['/calendar', 'Calendar'],
  ['/contacts', 'Contacts'],
  ['/tasks', 'Tasks'],
  ['/drive', 'Drive'],
  ['/notes', 'Notes'],
];

export function pillarScopeForPath(pathname: string): PillarShortcutScope | null {
  for (const [prefix, scope] of pillarScopeByPrefix) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return scope;
  }
  return null;
}

export function isScopeActive(scope: ShortcutScope, activePillar: PillarShortcutScope | null): boolean {
  return isSharedShortcutScope(scope) || (activePillar !== null && scope === activePillar);
}

/**
 * Single-key mutations that trash or archive items immediately (Email Archive `e`,
 * Email/Tasks Move to Trash `#`, Calendar/Drive/Notes Trash `Delete`). Blocked
 * while the non-modal `?` shortcut card is open so glancing at keys never triggers them.
 */
export const destructiveShortcutActions: ReadonlySet<ShortcutActionId> = new Set([
  'mail.archive',
  'mail.trash',
  'calendar.delete',
  'tasks.archive',
  'tasks.trash',
  'drive.trash',
  'notes.trash',
]);

const pillarGroupTitles: Record<PillarShortcutScope, string> = {
  Email: 'Mail',
  Calendar: 'Calendar',
  Contacts: 'Contacts',
  Tasks: 'Tasks',
  Drive: 'Drive',
  Notes: 'Notes',
};

export interface ContextualShortcutGroup<Id extends string = ShortcutActionId> {
  key: 'pillar' | 'global' | 'navigation';
  title: string;
  pillar?: PillarShortcutScope;
  entries: ShortcutDefinition<Id>[];
}

/**
 * Groups shortcuts for the contextual `?` card: the active Pillar (when inside
 * one), followed by Global (Global + Shell) and Navigation. Unfocused Pillars
 * are omitted so the card stays compact and relevant.
 */
export function contextualShortcutGroups<Id extends string = ShortcutActionId>(
  definitions: readonly ShortcutDefinition<Id>[],
  activePillar: PillarShortcutScope | null,
): ContextualShortcutGroup<Id>[] {
  const groups: ContextualShortcutGroup<Id>[] = [];
  if (activePillar) {
    groups.push({
      key: 'pillar',
      title: pillarGroupTitles[activePillar],
      pillar: activePillar,
      entries: definitions.filter((entry) => entry.scope === activePillar),
    });
  }
  groups.push(
    {
      key: 'global',
      title: 'Global',
      entries: definitions.filter((entry) => entry.scope === 'Global' || entry.scope === 'Shell'),
    },
    {
      key: 'navigation',
      title: 'Navigation',
      entries: definitions.filter((entry) => entry.scope === 'Navigation'),
    },
  );
  return groups;
}

export const shortcuts: readonly ShortcutDefinition[] = [
  { id: 'palette.open', label: 'Search and commands', scope: 'Global', description: 'Open the command palette', binding: 'mod+k' },
  { id: 'shell.newMenu', label: 'Create menu', scope: 'Global', description: 'Open the + New menu from anywhere', binding: 'mod+alt+n' },
  { id: 'shell.cheatSheet', label: 'Keyboard shortcuts', scope: 'Global', description: 'Open the shortcut guide', binding: '?' },
  { id: 'shell.undo', label: 'Undo', scope: 'Global', description: 'Undo the action in the latest notice', binding: 'z' },
  { id: 'shell.create', label: 'New item', scope: 'Shell', description: 'Create a new item in the current app', binding: 'c' },
  { id: 'shell.toggleSidebar', label: 'Toggle App Drawer', scope: 'Shell', description: 'Show or hide the app sidebar', binding: 'ctrl+[' },
  { id: 'shell.toggleWorkbench', label: 'Toggle Workbench', scope: 'Shell', description: 'Show or hide the Workbench drawer', binding: 'ctrl+]' },
  { id: 'shell.focusFilter', label: 'Focus filter', scope: 'Shell', description: 'Focus Workspace search scoped to the current app', binding: '/' },
  { id: 'nav.switchPillar', label: 'Switch app', scope: 'Navigation', description: 'Cycle recently visited apps (hold Shift to go backward)', binding: 'ctrl+`' },
  { id: 'nav.email', label: 'Go to Mail', scope: 'Navigation', description: 'Open Mail', binding: 'alt+shift+m' },
  { id: 'nav.drive', label: 'Go to Drive', scope: 'Navigation', description: 'Open Drive', binding: 'alt+shift+d' },
  { id: 'nav.notes', label: 'Go to Notes', scope: 'Navigation', description: 'Open Notes', binding: 'alt+shift+n' },
  { id: 'nav.calendar', label: 'Go to Calendar', scope: 'Navigation', description: 'Open Calendar', binding: 'alt+shift+c' },
  { id: 'calendar.newEvent', label: 'New event', scope: 'Calendar', description: 'Open the Calendar event form', binding: 'n' },
  { id: 'calendar.today', label: 'Today', scope: 'Calendar', description: 'Jump to today', binding: 't' },
  { id: 'calendar.previous', label: 'Previous period', scope: 'Calendar', description: 'Go to the previous day, week, or month', binding: 'arrowleft' },
  { id: 'calendar.next', label: 'Next period', scope: 'Calendar', description: 'Go to the next day, week, or month', binding: 'arrowright' },
  { id: 'calendar.day', label: 'Day view', scope: 'Calendar', description: 'Show one day', binding: 'd' },
  { id: 'calendar.week', label: 'Week view', scope: 'Calendar', description: 'Show one week', binding: 'w' },
  { id: 'calendar.month', label: 'Month view', scope: 'Calendar', description: 'Show one month', binding: 'm' },
  { id: 'calendar.agenda', label: 'Agenda view', scope: 'Calendar', description: 'Show a chronological list', binding: 'a' },
  { id: 'calendar.delete', label: 'Move to Trash', scope: 'Calendar', description: 'Move the selected event to Trash, with Undo (Backspace works too)', binding: 'delete' },
  { id: 'nav.contacts', label: 'Go to Contacts', scope: 'Navigation', description: 'Open Contacts', binding: 'alt+shift+k' },
  { id: 'nav.tasks', label: 'Go to Tasks', scope: 'Navigation', description: 'Open Tasks', binding: 'alt+shift+t', fallbackBindings: ['alt+shift+o'] },
  { id: 'tasks.new', label: 'New task', scope: 'Tasks', description: 'Add a task to Inbox', binding: 'n' },
  { id: 'tasks.next', label: 'Next task', scope: 'Tasks', description: 'Select the next task on the Board or list', binding: 'j' },
  { id: 'tasks.previous', label: 'Previous task', scope: 'Tasks', description: 'Select the previous task on the Board or list', binding: 'k' },
  { id: 'tasks.complete', label: 'Check off', scope: 'Tasks', description: 'Check off or uncheck the selected task', binding: 'x' },
  { id: 'tasks.archive', label: 'Archive', scope: 'Tasks', description: 'Archive the selected tasks', binding: 'e' },
  { id: 'tasks.trash', label: 'Move to Trash', scope: 'Tasks', description: 'Move the selected tasks to Trash (Delete and Backspace work too)', binding: '#', fallbackBindings: ['delete', 'backspace'] },
  { id: 'tasks.snooze', label: 'Snooze', scope: 'Tasks', description: 'Snooze the selected task', binding: 'b' },
  { id: 'tasks.waitingOn', label: 'Waiting on', scope: 'Tasks', description: 'Add a Waiting On blocker to the selected task', binding: 'w' },
  { id: 'contacts.next', label: 'Next contact', scope: 'Contacts', description: 'Open the next contact in the list', binding: 'arrowdown' },
  { id: 'contacts.previous', label: 'Previous contact', scope: 'Contacts', description: 'Open the previous contact in the list', binding: 'arrowup' },
  { id: 'contacts.new', label: 'New contact', scope: 'Contacts', description: 'Open the new contact form', binding: 'n' },
  { id: 'contacts.edit', label: 'Edit contact', scope: 'Contacts', description: 'Edit the open contact', binding: 'e' },
  { id: 'nav.settings', label: 'Go to User Settings', scope: 'Navigation', description: 'Open User Settings', binding: 'alt+shift+s' },
  { id: 'nav.admin', label: 'Go to Admin', scope: 'Navigation', description: 'Open Admin', binding: 'alt+shift+a' },
  { id: 'notes.new', label: 'New note', scope: 'Notes', description: 'Create a note in the selected folder', binding: 'n' },
  { id: 'notes.trash', label: 'Move to Trash', scope: 'Notes', description: 'Move the selected notes to Trash (Backspace and ⌘⌫ work too)', binding: 'delete', fallbackBindings: ['backspace', 'meta+backspace'] },
  { id: 'drive.hiddenFiles', label: 'Toggle hidden files', scope: 'Drive', description: 'Show or hide dotfiles in Drive', binding: 'mod+.' },
  { id: 'drive.details', label: 'Toggle Details', scope: 'Drive', description: 'Show or hide the Drive item inspector', binding: 'i' },
  { id: 'drive.move', label: 'Move to folder', scope: 'Drive', description: 'Choose a folder to move the selected items to', binding: 'v' },
  { id: 'drive.trash', label: 'Move to Trash', scope: 'Drive', description: 'Move the selected items to Trash (Backspace works too)', binding: 'delete', fallbackBindings: ['backspace'] },
  { id: 'email.reply', label: 'Reply', scope: 'Email', description: 'Reply to the open conversation', binding: 'r' },
  { id: 'email.replyAll', label: 'Reply all', scope: 'Email', description: 'Reply to everyone in the open conversation', binding: 'a' },
  { id: 'email.forward', label: 'Forward', scope: 'Email', description: 'Forward the open conversation’s newest message', binding: 'f' },
  { id: 'mail.next', label: 'Next message', scope: 'Email', description: 'Open the next message in the list', binding: 'j' },
  { id: 'mail.previous', label: 'Previous message', scope: 'Email', description: 'Open the previous message in the list', binding: 'k' },
  { id: 'mail.archive', label: 'Archive', scope: 'Email', description: 'Archive the open or checked messages', binding: 'e' },
  { id: 'mail.trash', label: 'Move to Trash', scope: 'Email', description: 'Move the open or checked messages to Trash (Delete and Backspace work too)', binding: '#', fallbackBindings: ['delete', 'backspace'] },
  { id: 'mail.flag', label: 'Star', scope: 'Email', description: 'Star or unstar the open or checked messages', binding: 's' },
  { id: 'mail.toggleRead', label: 'Mark read or unread', scope: 'Email', description: 'Mark the open or checked messages read, or unread when they are all read', binding: 'u' },
  { id: 'mail.select', label: 'Select message', scope: 'Email', description: 'Check or uncheck the open message', binding: 'x' },
  { id: 'mail.move', label: 'Move to folder', scope: 'Email', description: 'Choose a folder to move the open or checked messages to', binding: 'v' },
  { id: 'mail.snooze', label: 'Snooze', scope: 'Email', description: 'Snooze the open or checked conversations', binding: 'b' },
  { id: 'mail.views', label: 'Mail views', scope: 'Email', description: 'Add or remove the open or checked messages from Mail Views', binding: 'l' },
  { id: 'mail.followUp', label: 'Follow up', scope: 'Email', description: 'Set or edit a follow-up reminder on a sent message', binding: 'h' },
];

export function shortcutBinding(action: ShortcutActionId, definitions = shortcuts): string {
  return definitions.find(({ id }) => id === action)?.binding ?? '';
}

const modifiers = ['mod', 'ctrl', 'meta', 'alt', 'shift'];
const printableSymbol = /^[\p{P}\p{S}]$/u;
const namedKey = /^(?:arrow(?:up|down|left|right)|f(?:[1-9]|1[0-2])|escape|enter|backspace|delete|space|tab|home|end|pageup|pagedown)$/u;

export function parseBinding(binding: string): string[] | null {
  const strokes = binding.trim().toLowerCase().split(/\s+/u);
  if (strokes.length > 2) return null;
  const normalized: string[] = [];
  for (const stroke of strokes) {
    const parts = stroke.split('+');
    const key = parts.pop() ?? '';
    const keys = new Set(parts);
    if ((!/^[a-z0-9\p{P}\p{S}]$/u.test(key) && !namedKey.test(key)) ||
        keys.size !== parts.length || parts.some((part) => !modifiers.includes(part)) ||
        (keys.has('mod') && (keys.has('ctrl') || keys.has('meta'))) ||
        (keys.has('shift') && printableSymbol.test(key))) return null;
    normalized.push([...modifiers.filter((part) => keys.has(part)), key].join('+'));
  }
  return normalized;
}

export function equivalentStroke(a: string, b: string): boolean {
  const expand = (stroke: string) => stroke.startsWith('mod+')
    ? [stroke.replace('mod+', 'ctrl+'), stroke.replace('mod+', 'meta+')]
    : [stroke];
  return expand(a).some((candidate) => expand(b).includes(candidate));
}

export function bindingConflicts(a: string, b: string): boolean {
  const first = parseBinding(a);
  const second = parseBinding(b);
  if (!first || !second) return false;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  return shorter.every((stroke, index) => equivalentStroke(stroke, longer[index]!));
}

// Keep essential keyboard navigation and common browser/system actions available.
const reservedKey = /^(?:tab|escape|enter|space|f[1-9]|f1[0-2])$/u;
const browserShortcut = /^(?:mod|ctrl|meta)\+(?:shift\+)?[0-9acdfghjlnopqrstuvwxz]$/u;
const systemShortcut = /^alt\+(?:[0-9]|arrowleft|arrowright)$/u;

function isReserved(stroke: string) {
  const key = stroke.split('+').at(-1)!;
  return reservedKey.test(key) || browserShortcut.test(stroke) || systemShortcut.test(stroke);
}

function conflictingShortcut<Id extends string>(
  definition: ShortcutDefinition<Id>,
  definitions: readonly ShortcutDefinition<Id>[],
) {
  return definitions.find((other) =>
    other.id !== definition.id &&
    scopesConflict(definition.scope, other.scope) &&
    bindingConflicts(definition.binding, other.binding),
  );
}

/**
 * Legacy shortcut action IDs mapped to their current canonical IDs so saved
 * user overrides survive action renames without breaking muscle memory.
 */
export const SHORTCUT_ID_ALIASES: Readonly<Record<string, ShortcutActionId>> = {
  'shell.toggleTaskList': 'shell.toggleWorkbench',
};

/**
 * Retired shortcut action IDs removed from the registry that may still exist
 * in legacy server-saved user preference overrides.
 */
export const RETIRED_SHORTCUT_IDS: ReadonlySet<string> = new Set([
  'shell.toggleRail',
]);

/**
 * Resolves legacy shortcut IDs in a saved overrides map to their canonical IDs
 * and drops retired shortcut IDs that no longer exist in the registry.
 * Explicit overrides on the canonical ID always take precedence over aliases.
 */
export function normalizeShortcutOverrides(
  overrides?: Record<string, string>,
): Record<string, string> | undefined {
  if (!overrides) return undefined;
  let normalized: Record<string, string> | undefined;
  for (const retiredID of RETIRED_SHORTCUT_IDS) {
    if (retiredID in overrides) {
      normalized ??= { ...overrides };
      delete normalized[retiredID];
    }
  }
  for (const [legacyID, canonicalID] of Object.entries(SHORTCUT_ID_ALIASES)) {
    const legacyBinding = overrides[legacyID];
    if (legacyBinding && !overrides[canonicalID]) {
      normalized ??= { ...overrides };
      normalized[canonicalID] = legacyBinding;
    }
  }
  return normalized ?? overrides;
}

/**
 * Removes any legacy alias keys that map to `canonicalID` (as well as any
 * retired shortcut IDs) from a mutable overrides record before saving updated
 * shortcut preferences.
 */
export function deleteLegacyShortcutAliases(
  bindings: Record<string, string>,
  canonicalID: ShortcutActionId,
): void {
  for (const [legacyID, targetID] of Object.entries(SHORTCUT_ID_ALIASES)) {
    if (targetID === canonicalID) {
      delete bindings[legacyID];
    }
  }
  for (const retiredID of RETIRED_SHORTCUT_IDS) {
    delete bindings[retiredID];
  }
}

export function configuredShortcuts<Id extends string = ShortcutActionId>(
  overrides?: Record<string, string>,
  base: readonly ShortcutDefinition<Id>[] = shortcuts as readonly ShortcutDefinition<Id>[],
): readonly ShortcutDefinition<Id>[] {
  const effectiveOverrides = normalizeShortcutOverrides(overrides);
  if (!effectiveOverrides) return base;
  let definitions = base.map((definition) => {
    const binding = parseBinding(effectiveOverrides[definition.id] ?? '');
    if (binding && !binding.some(isReserved)) {
      const normalized = binding.join(' ');
      return {
        ...definition,
        binding: normalized,
        fallbackBindings: normalized === definition.binding ? definition.fallbackBindings : undefined,
      };
    }
    return definition;
  });
  // Older clients can write preferences without checking collisions. Resolve
  // them together so a valid swap between two shortcuts still works.
  for (;;) {
    const resolved = definitions.map((definition, index) =>
      conflictingShortcut(definition, definitions) ? base[index]! : definition,
    );
    if (resolved.every((definition, index) => definition === definitions[index])) return resolved;
    definitions = resolved;
  }
}

export function validateBindings<Id extends string = ShortcutActionId>(
  overrides: Partial<Record<Id, string>>,
  base: readonly ShortcutDefinition<Id>[] = shortcuts as readonly ShortcutDefinition<Id>[],
) {
  const errors: Partial<Record<Id, string>> = {};
  const definitions = base.map((definition) => ({
    ...definition, binding: overrides[definition.id] ?? definition.binding,
  }));
  for (const definition of definitions) {
    const strokes = parseBinding(definition.binding);
    if (!strokes) {
      errors[definition.id] = 'Enter a key or a two-key chord. Type symbols such as ? directly.';
    } else if (strokes.some(isReserved)) {
      errors[definition.id] = 'This key combination is reserved for the browser or system.';
    } else {
      const conflict = conflictingShortcut(definition, definitions);
      if (conflict) errors[definition.id] = 'Conflicts with “' + conflict.label + '”.';
    }
  }
  return errors;
}

export function createShortcutMatcher<Id extends string = ShortcutActionId>(
  definitions: readonly ShortcutDefinition<Id>[],
  activePillar: PillarShortcutScope | null = null,
) {
  const bindings = definitions.flatMap(({ id, scope, binding }) => {
    if (!isScopeActive(scope, activePillar)) return [];
    const strokes = parseBinding(binding);
    return strokes ? [{ id, first: strokes[0]!, second: strokes[1] }] : [];
  });
  // Add passive fallback bindings (e.g. Alt+Shift+O for Go to Tasks, Delete/Backspace for Trash)
  // only when no active binding already claims that key stroke (or conflicts as a chord prefix).
  for (const { id, scope, fallbackBindings } of definitions) {
    if (!fallbackBindings?.length || !isScopeActive(scope, activePillar)) continue;
    for (const fallbackBinding of fallbackBindings) {
      const strokes = parseBinding(fallbackBinding);
      if (!strokes) continue;
      const claimed = bindings.some((b) =>
        equivalentStroke(b.first, strokes[0]!) &&
        (!b.second || !strokes[1] || equivalentStroke(b.second, strokes[1])),
      );
      if (!claimed) {
        bindings.push({ id, first: strokes[0]!, second: strokes[1] });
      }
    }
  }
  let pending: { stroke: string; expiresAt: number } | undefined;

  return {
    reset() { pending = undefined; },
    /**
     * Takes one key press. `strokes` is what `keyboardStrokes()` returned for
     * it: the first stroke that a binding uses wins, so the character the key
     * typed is tried before the physical key.
     */
    press(strokes: string | readonly string[], now: number): { action: Id } | { pending: true } | null {
      const candidates = typeof strokes === 'string' ? [strokes] : strokes;
      const prefix = pending;
      pending = undefined;
      if (prefix && now < prefix.expiresAt) {
        for (const stroke of candidates) {
          const chord = bindings.find(({ first, second }) =>
            second && equivalentStroke(first, prefix.stroke) && equivalentStroke(second, stroke));
          if (chord) return { action: chord.id };
        }
      }
      for (const stroke of candidates) {
        const matching = bindings.filter(({ first }) => equivalentStroke(first, stroke));
        const single = matching.find(({ second }) => !second);
        if (single) return { action: single.id };
        if (matching.length) {
          pending = { stroke, expiresAt: now + 1000 };
          return { pending: true };
        }
      }
      return null;
    },
  };
}

/** The parts of a `KeyboardEvent` that decide which shortcut a key press is. */
export interface KeyPress {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  getModifierState?: (key: string) => boolean;
}

/**
 * The keyboard layout in use: a physical key's `code` to the character printed
 * on it. Chromium's `navigator.keyboard.getLayoutMap()` resolves to one.
 */
export interface KeyboardLayout {
  get(code: string): string | undefined;
}

// What each key prints on a US keyboard, for when the layout is unknown or
// its key is not one a binding can name (a Cyrillic letter, for example).
const usPunctuation: Record<string, string> = {
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';',
  Quote: '\'', Backquote: '`', Comma: ',', Period: '.', Slash: '/',
};

/** The character printed on a physical key, or undefined for a key with none (Enter, an arrow). */
export function physicalKey(code: string, layout?: KeyboardLayout): string | undefined {
  const printed = layout?.get(code)?.toLowerCase();
  if (printed && /^[!-~]$/u.test(printed)) return printed;
  return /^Key[A-Z]$/u.test(code) ? code.slice(3).toLowerCase()
    : /^Digit[0-9]$/u.test(code) ? code.slice(5)
    : usPunctuation[code];
}

function stroke(event: KeyPress, key: string): string {
  return [
    event.ctrlKey && 'ctrl',
    event.metaKey && 'meta',
    event.altKey && 'alt',
    event.shiftKey && !printableSymbol.test(key) && 'shift',
    key,
  ].filter(Boolean).join('+');
}

const physicalCtrlSymbolKeys: Record<string, string> = {
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
};

/**
 * The strokes one key press can stand for, in the order the matcher tries
 * them. The first is the character the key typed (`event.key`).
 *
 * - While Ctrl is held on physical `BracketLeft` / `BracketRight` / `Backquote`
 *   (without Shift or AltGr), a second stroke names the US symbol (`[` / `]` /
 *   `` ` ``) so `ctrl+[`, `ctrl+]` and `ctrl+\`` work on European layouts
 *   (German/French/Nordic).
 * - While Alt is held, that character is often not the one printed on the key:
 *   macOS Option turns E into a dead key and Shift+Option+D into Î. So a second
 *   stroke names the physical key (`event.code`, read through the keyboard
 *   layout), and `alt+shift+d` matches whatever Option made of it.
 *
 * AltGr gets no second stroke. It is how European keyboards type @, € and [,
 * and Windows reports it as Ctrl+Alt, so its character is the one that counts.
 */
export function keyboardStrokes(event: KeyPress, layout?: KeyboardLayout): string[] {
  const key = event.key === ' ' ? 'space' : event.key.toLowerCase();
  const typed = stroke(event, key);
  if (event.getModifierState?.('AltGraph')) return [typed];
  const physicalSymbol = event.ctrlKey && !event.shiftKey ? physicalCtrlSymbolKeys[event.code] : undefined;
  if (physicalSymbol) {
    const physical = stroke(event, physicalSymbol);
    return physical === typed ? [typed] : [typed, physical];
  }
  // A named key (Enter, ArrowLeft) is the same key whatever Alt does to letters.
  const character = [...key].length === 1 || key === 'dead' || key === 'unidentified';
  if (!event.altKey || !character) return [typed];
  const printed = physicalKey(event.code, layout);
  // Shift with a symbol key types a different symbol, which the layout does not tell us.
  if (!printed || (event.shiftKey && printableSymbol.test(printed))) return [typed];
  const physical = stroke(event, printed);
  return physical === typed ? [typed] : [typed, physical];
}

/**
 * The stroke to save when the User records this key press as a shortcut: the
 * physical key when Alt changed what it typed, so the shortcut reads Alt+Shift+D
 * and not Alt+Î.
 */
export function recordedKeyboardStroke(event: KeyPress, layout?: KeyboardLayout): string {
  return keyboardStrokes(event, layout).at(-1)!;
}

const windowsModifiers: Record<string, string> = { mod: 'Ctrl+', ctrl: 'Ctrl+', meta: 'Meta+', alt: 'Alt+', shift: 'Shift+' };
const appleModifiers: Record<string, string> = { mod: '⌘', ctrl: '⌃', meta: '⌘', alt: '⌥', shift: '⇧' };

/** A binding as one short piece of text: `Alt+Shift+E`, or `⌥⇧E` on a Mac. */
export function shortcutLabel(binding: string, apple = /Mac|iPhone|iPad/u.test(navigator.platform)): string {
  const names = apple ? appleModifiers : windowsModifiers;
  return binding.split(' ').map((stroke) => {
    const parts = stroke.split('+');
    let label = '';
    while (parts.length > 1 && names[parts[0]!]) label += names[parts.shift()!];
    return label + parts.join('+').toUpperCase();
  }).join(' ');
}
