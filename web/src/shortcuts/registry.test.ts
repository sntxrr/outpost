import { describe, expect, it } from 'vitest';
import {
  bindingConflicts,
  configuredShortcuts,
  contextualShortcutGroups,
  createShortcutMatcher,
  deleteLegacyShortcutAliases,
  destructiveShortcutActions,
  keyboardStrokes,
  normalizeShortcutOverrides,
  parseBinding,
  pillarScopeForPath,
  recordedKeyboardStroke,
  scopesConflict,
  shortcutLabel,
  shortcuts,
  validateBindings,
  type ShortcutActionId,
  type ShortcutDefinition,
} from './registry';
import {
  createShortcutCoordinator,
  isEditingTarget,
  isSelectTarget,
  isTextEntryTarget,
  isWorkbenchTarget,
  SELECT_TARGET_SELECTOR,
  shortcutTargetKind,
  shouldIgnoreShortcutKeyEvent,
  shouldSkipGlobalKeyDownForTarget,
  TEXT_ENTRY_TARGET_SELECTOR,
  WORKBENCH_TARGET_SELECTOR,
} from './use-shortcuts';
import { editorDefaultKeymap } from '@outpost/notes-editor-core';

type TestActionId = (typeof shortcuts)[number]['id'] | 'email.replyAll';

const shortcutsWithEmail: readonly ShortcutDefinition<TestActionId>[] = [
  ...shortcuts,
  { id: 'email.replyAll', label: 'Reply all', scope: 'Email', description: 'Reply to all recipients', binding: 'a' },
];

/** A User who set the Go to shortcuts to two-key sequences that start with G. */
const sequences = {
  'nav.email': 'g e', 'nav.drive': 'g d', 'nav.notes': 'g n',
  'nav.calendar': 'g c', 'nav.contacts': 'g k', 'nav.settings': 'g s',
};
const sequenceShortcuts = configuredShortcuts(sequences);
const sequenceShortcutsWithEmail = configuredShortcuts(sequences, shortcutsWithEmail);

describe('workspace shortcuts', () => {
  it('normalizes modifiers and parses two sequential strokes', () => {
    expect(parseBinding(' Shift+Ctrl+K  e ')).toEqual(['ctrl+shift+k', 'e']);
    expect(parseBinding('G E')).toEqual(['g', 'e']);
    expect(parseBinding('g e x')).toBeNull();
    expect(parseBinding('mod+ctrl+k')).toBeNull();
    expect(parseBinding('shift+?')).toBeNull();
    expect(parseBinding('?')).toEqual(['?']);
  });

  it('detects duplicate bindings, chord prefixes and platform modifier overlap', () => {
    expect(bindingConflicts('G E', 'g e')).toBe(true);
    expect(bindingConflicts('g', 'g k')).toBe(true);
    expect(bindingConflicts('g e', 'g k')).toBe(false);
    expect(bindingConflicts('mod+k', 'ctrl+k')).toBe(true);
    expect(bindingConflicts('mod+k', 'meta+k')).toBe(true);
    expect(bindingConflicts('x', 'shift+x')).toBe(false);
  });

  it('uses a saved binding in the workspace and keeps defaults for missing bindings', () => {
    const definitions = configuredShortcuts({ 'nav.notes': 'q n', 'nav.drive': 'invalid' });
    const matcher = createShortcutMatcher(definitions);
    matcher.press('q', 0);
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    expect(matcher.press('alt+shift+n', 500)).toBeNull();
    expect(matcher.press('alt+shift+d', 800)).toEqual({ action: 'nav.drive' });
  });

  it('keeps valid swaps and falls back for conflicting saved bindings', () => {
    const definitions = configuredShortcuts({
      'nav.drive': 'alt+shift+m', 'nav.email': 'alt+shift+d',
      'nav.notes': 'q', 'nav.contacts': 'q', 'nav.settings': 'y s',
    });
    const matcher = createShortcutMatcher(definitions);
    expect(matcher.press('q', 0)).toBeNull();
    expect(matcher.press('alt+shift+d', 200)).toEqual({ action: 'nav.email' });
    expect(matcher.press('alt+shift+m', 300)).toEqual({ action: 'nav.drive' });
    expect(matcher.press('alt+shift+n', 400)).toEqual({ action: 'nav.notes' });
    matcher.press('y', 500);
    expect(matcher.press('s', 600)).toEqual({ action: 'nav.settings' });
  });

  it('reports conflicts against effective defaults and rejects unusable key combinations', () => {
    expect(validateBindings({ 'nav.notes': 'alt+shift+d' })['nav.notes']).toMatch(/conflicts with “Go to Drive”/i);
    expect(validateBindings({ 'nav.notes': 'g' }, sequenceShortcuts)['nav.notes']).toMatch(/conflicts with/i);
    for (const binding of ['mod+w', 'mod+f', 'alt+3']) {
      expect(validateBindings({ 'nav.notes': binding })['nav.notes']).toMatch(/browser or system/i);
    }
    expect(validateBindings({ 'nav.notes': 'q n' })).toEqual({});
  });

  it('matches the registry chord only within the chord window', () => {
    const matcher = createShortcutMatcher(sequenceShortcuts, 'Calendar');
    expect(matcher.press('g', 0)).toEqual({ pending: true });
    expect(matcher.press('n', 250)).toEqual({ action: 'nav.notes' });
    matcher.press('g', 300);
    expect(matcher.press('n', 1500)).toEqual({ action: 'calendar.newEvent' });
  });

  it('cancels an unfinished chord when input editing begins', () => {
    const matcher = createShortcutMatcher(sequenceShortcuts);
    expect(matcher.press('g', 0)).toEqual({ pending: true });
    matcher.reset();
    expect(matcher.press('n', 250)).toBeNull();
    expect(matcher.press('ctrl+k', 251)).toEqual({ action: 'palette.open' });
    expect(matcher.press('meta+k', 252)).toEqual({ action: 'palette.open' });
  });

  it('checks conflicts per pillar while Global, Shell and Navigation conflict with everything', () => {
    expect(scopesConflict('Calendar', 'Email')).toBe(false);
    expect(scopesConflict('Calendar', 'Drive')).toBe(false);
    expect(scopesConflict('Drive', 'Email')).toBe(false);
    expect(scopesConflict('Email', 'Email')).toBe(true);
    expect(scopesConflict('Calendar', 'Calendar')).toBe(true);
    for (const shared of ['Global', 'Shell', 'Navigation'] as const) {
      expect(scopesConflict(shared, 'Calendar')).toBe(true);
      expect(scopesConflict(shared, 'Drive')).toBe(true);
      expect(scopesConflict(shared, 'Email')).toBe(true);
      expect(scopesConflict('Email', shared)).toBe(true);
      expect(scopesConflict(shared, 'Shell')).toBe(true);
    }

    // Calendar and Email can share A; Drive can share Email's R and Calendar's N.
    expect(validateBindings({}, shortcutsWithEmail)).toEqual({});
    expect(validateBindings({ 'drive.details': 'r' }, shortcutsWithEmail)).toEqual({});
    expect(validateBindings({ 'drive.details': 'n' }, shortcutsWithEmail)).toEqual({});

    // Same-pillar conflicts are still rejected.
    const samePillar = validateBindings({ 'email.replyAll': 'r' }, shortcutsWithEmail);
    expect(samePillar['email.replyAll']).toMatch(/conflicts with/i);
    expect(samePillar['email.reply']).toMatch(/conflicts with/i);
    expect(samePillar['calendar.newEvent']).toBeUndefined();

    // Shell and Navigation still conflict with every pillar.
    const shellConflict = validateBindings({ 'shell.toggleSidebar': 'r' }, shortcutsWithEmail);
    expect(shellConflict['shell.toggleSidebar']).toMatch(/conflicts with/i);
    expect(shellConflict['email.reply']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'shell.toggleSidebar': 'n' }, shortcutsWithEmail)['calendar.newEvent']).toMatch(/conflicts with/i);

    const navConflict = validateBindings({ 'nav.notes': 'a' }, shortcutsWithEmail);
    expect(navConflict['nav.notes']).toMatch(/conflicts with/i);
    expect(navConflict['calendar.agenda']).toMatch(/conflicts with/i);
    expect(navConflict['email.replyAll']).toMatch(/conflicts with/i);

    // Pillar shortcuts conflict with Shell and Navigation shortcuts and chord prefixes.
    expect(validateBindings({ 'email.reply': '/' }, shortcutsWithEmail)['email.reply']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'email.reply': 'g' }, sequenceShortcutsWithEmail)['email.reply']).toMatch(/conflicts with/i);
    expect(validateBindings({ 'email.reply': '?' }, shortcutsWithEmail)['email.reply']).toMatch(/conflicts with/i);
  });

  it('keeps cross-pillar overrides in configuredShortcuts and falls back on same-pillar or shared collisions', () => {
    const definitions = configuredShortcuts({
      'drive.details': 'r',
      'email.reply': 'q',
      'calendar.newEvent': 'q',
      'email.replyAll': 'g',
    }, sequenceShortcutsWithEmail);
    const byId = new Map(definitions.map((d) => [d.id, d.binding]));
    expect(byId.get('drive.details')).toBe('r');
    expect(byId.get('email.reply')).toBe('q');
    expect(byId.get('calendar.newEvent')).toBe('q');
    // Collides with Navigation chord prefix `g *` -> falls back to default `a`.
    expect(byId.get('email.replyAll')).toBe('a');
  });

  it('maps pillar paths to scopes and returns null outside pillars', () => {
    expect(pillarScopeForPath('/mail')).toBe('Email');
    expect(pillarScopeForPath('/mail/inbox')).toBe('Email');
    expect(pillarScopeForPath('/drive')).toBe('Drive');
    expect(pillarScopeForPath('/drive/shared')).toBe('Drive');
    expect(pillarScopeForPath('/notes')).toBe('Notes');
    expect(pillarScopeForPath('/notes/itm_123')).toBe('Notes');
    expect(pillarScopeForPath('/calendar')).toBe('Calendar');
    expect(pillarScopeForPath('/contacts')).toBe('Contacts');
    expect(pillarScopeForPath('/settings')).toBeNull();
    expect(pillarScopeForPath('/settings/shortcuts')).toBeNull();
    expect(pillarScopeForPath('/admin')).toBeNull();
    expect(pillarScopeForPath('/mailbox')).toBeNull();
  });

  it('fires Calendar and Email overlapping keys only while that pillar is open', () => {
    const calendarMatcher = createShortcutMatcher(shortcutsWithEmail, 'Calendar');
    expect(calendarMatcher.press('n', 0)).toEqual({ action: 'calendar.newEvent' });
    expect(calendarMatcher.press('a', 100)).toEqual({ action: 'calendar.agenda' });
    expect(calendarMatcher.press('i', 200)).toBeNull();
    expect(calendarMatcher.press('alt+shift+c', 400)).toEqual({ action: 'nav.calendar' });

    const emailMatcher = createShortcutMatcher(shortcutsWithEmail, 'Email');
    expect(emailMatcher.press('c', 0)).toEqual({ action: 'shell.create' });
    expect(emailMatcher.press('r', 50)).toEqual({ action: 'email.reply' });
    expect(emailMatcher.press('a', 100)).toEqual({ action: 'email.replyAll' });
    expect(emailMatcher.press('d', 200)).toBeNull();
    expect(emailMatcher.press('i', 300)).toBeNull();
    expect(emailMatcher.press('alt+shift+c', 500)).toEqual({ action: 'nav.calendar' });

    const driveMatcher = createShortcutMatcher(shortcutsWithEmail, 'Drive');
    expect(driveMatcher.press('i', 0)).toEqual({ action: 'drive.details' });
    expect(driveMatcher.press('v', 50)).toEqual({ action: 'drive.move' });
    expect(driveMatcher.press('c', 100)).toEqual({ action: 'shell.create' });
    expect(driveMatcher.press('r', 150)).toBeNull();
    expect(driveMatcher.press('a', 200)).toBeNull();

    const outsidePillarMatcher = createShortcutMatcher(shortcutsWithEmail);
    expect(outsidePillarMatcher.press('r', 0)).toBeNull();
    expect(outsidePillarMatcher.press('a', 100)).toBeNull();
    expect(outsidePillarMatcher.press('i', 200)).toBeNull();
    expect(outsidePillarMatcher.press('v', 250)).toBeNull();
    expect(outsidePillarMatcher.press('?', 300)).toEqual({ action: 'shell.cheatSheet' });
    expect(outsidePillarMatcher.press('alt+shift+m', 500)).toEqual({ action: 'nav.email' });
  });

  it('coordinates shell chords and pillar single-key shortcuts across registrations', () => {
    const coordinator = createShortcutCoordinator<TestActionId>();
    const fired: string[] = [];
    const shellDefs = sequenceShortcutsWithEmail.filter(({ scope }) => scope === 'Global' || scope === 'Shell' || scope === 'Navigation');
    const driveDefs = configuredShortcuts({ 'drive.details': 'r' }, shortcutsWithEmail).filter(({ scope }) => scope === 'Drive');
    const emailDefs = shortcutsWithEmail.filter(({ scope }) => scope === 'Email');

    const unregShell = coordinator.register({
      order: 1,
      definitions: [...shellDefs, ...emailDefs],
      activePillar: 'Drive',
      onAction: (action) => fired.push('shell:' + action),
    });
    const unregDrive = coordinator.register({
      order: 2,
      definitions: driveDefs,
      activePillar: 'Drive',
      onAction: (action) => fired.push('drive:' + action),
    });

    // Single `r` fires Drive's customized shortcut, not Email's Reply.
    expect(coordinator.dispatch('r', 0, false)).toBe(true);
    expect(fired).toEqual(['drive:drive.details']);

    // Chord `g c` takes precedence over single `c` and dispatches to the shell.
    expect(coordinator.dispatch('g', 100, false)).toBe(true);
    expect(coordinator.dispatch('c', 250, false)).toBe(true);
    expect(fired).toEqual(['drive:drive.details', 'shell:nav.calendar']);

    // While editing text, `palette.open` and `shell.newMenu` fire; single-key shortcuts do not.
    expect(coordinator.dispatch('r', 400, true)).toBe(false);
    expect(coordinator.dispatch('c', 420, true)).toBe(false);
    expect(coordinator.dispatch('ctrl+k', 450, true)).toBe(true);
    expect(coordinator.dispatch('ctrl+alt+n', 460, true)).toBe(true);
    expect(fired).toEqual(['drive:drive.details', 'shell:nav.calendar', 'shell:palette.open', 'shell:shell.newMenu']);

    // Switching to Email lets Email's handler win over an ancestor registration with the same ID.
    unregDrive();
    unregShell();
    fired.length = 0;

    const unregShellEmail = coordinator.register({
      order: 1,
      definitions: [...shellDefs, ...emailDefs],
      activePillar: 'Email',
      onAction: (action) => fired.push('shell:' + action),
    });
    const unregEmail = coordinator.register({
      order: 2,
      definitions: emailDefs,
      activePillar: 'Email',
      onAction: (action) => fired.push('email:' + action),
    });

    expect(coordinator.dispatch('r', 600, false)).toBe(true);
    expect(coordinator.dispatch('a', 700, false)).toBe(true);
    expect(fired).toEqual(['email:email.reply', 'email:email.replyAll']);

    unregEmail();
    unregShellEmail();
  });
});

/** A key press as the browser reports it. `altGraph` is the AltGr key of European keyboards. */
function keyPress(key: string, code: string, held: { alt?: boolean; shift?: boolean; ctrl?: boolean; meta?: boolean; altGraph?: boolean } = {}) {
  return {
    key, code,
    altKey: !!held.alt, shiftKey: !!held.shift, ctrlKey: !!held.ctrl, metaKey: !!held.meta,
    getModifierState: (name: string) => name === 'AltGraph' && !!held.altGraph,
  };
}

/** A keyboard layout as `navigator.keyboard.getLayoutMap()` reports it: physical key code to the character printed on it. */
function layout(keys: Record<string, string>) {
  return { get: (code: string) => keys[code] };
}

describe('Pillar navigation shortcuts', () => {
  it('opens each Pillar and User Settings with Alt+Shift and its letter, and no longer with G', () => {
    const matcher = createShortcutMatcher(shortcuts);
    expect(matcher.press('alt+shift+m', 0)).toEqual({ action: 'nav.email' });
    expect(matcher.press('alt+shift+e', 0)).toBeNull();
    expect(matcher.press('alt+shift+d', 1)).toEqual({ action: 'nav.drive' });
    expect(matcher.press('alt+shift+n', 2)).toEqual({ action: 'nav.notes' });
    expect(matcher.press('alt+shift+c', 3)).toEqual({ action: 'nav.calendar' });
    expect(matcher.press('alt+shift+k', 4)).toEqual({ action: 'nav.contacts' });
    expect(matcher.press('alt+shift+s', 5)).toEqual({ action: 'nav.settings' });
    expect(matcher.press('alt+shift+a', 6)).toEqual({ action: 'nav.admin' });
    expect(matcher.press('g', 7)).toBeNull();
    expect(matcher.press('e', 8)).toBeNull();
    expect(validateBindings({})).toEqual({});
  });

  it('allows nav.admin inside text inputs and select dropdowns when registered for Admin users', () => {
    const fired: ShortcutActionId[] = [];
    const coordinator = createShortcutCoordinator();
    const unregister = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Email',
      onAction: (action) => fired.push(action),
    });

    expect(coordinator.dispatch('alt+shift+a', 10, 'text')).toBe(true);
    expect(coordinator.dispatch('alt+shift+a', 20, 'select')).toBe(true);
    expect(fired).toEqual(['nav.admin', 'nav.admin']);
    unregister();

    // Non-admin users filter nav.admin out of active shortcuts so Alt+Shift+A does nothing.
    const nonAdminFired: ShortcutActionId[] = [];
    const unregisterNonAdmin = coordinator.register({
      order: 1,
      definitions: shortcuts.filter(({ id }) => id !== 'nav.admin'),
      activePillar: 'Email',
      onAction: (action) => nonAdminFired.push(action),
    });
    expect(coordinator.dispatch('alt+shift+a', 30, 'none')).toBe(false);
    expect(nonAdminFired).toEqual([]);
    unregisterNonAdmin();
  });

  it('matches the physical key when macOS Option+Shift types an accented character', () => {
    // What a Mac with a US keyboard reports for Option+Shift and each letter.
    const typed = [
      ['Â', 'KeyM', 'nav.email'], ['Î', 'KeyD', 'nav.drive'], ['˜', 'KeyN', 'nav.notes'],
      ['Ç', 'KeyC', 'nav.calendar'], ['\uf8ff', 'KeyK', 'nav.contacts'], ['Í', 'KeyS', 'nav.settings'],
      ['Å', 'KeyA', 'nav.admin'],
    ] as const;
    const matcher = createShortcutMatcher(shortcuts);
    for (const [key, code, action] of typed) {
      expect(matcher.press(keyboardStrokes(keyPress(key, code, { alt: true, shift: true })), 0)).toEqual({ action });
    }
  });

  it('matches the physical key when macOS Option turns a letter into a dead key', () => {
    // Option+E and Option+N start an accent on a Mac, so the browser reports "Dead".
    const definitions = configuredShortcuts({ 'nav.email': 'alt+e', 'calendar.newEvent': 'mod+alt+o' });
    const matcher = createShortcutMatcher(definitions, 'Calendar');
    expect(matcher.press(keyboardStrokes(keyPress('Dead', 'KeyE', { alt: true })), 0)).toEqual({ action: 'nav.email' });
    expect(matcher.press(keyboardStrokes(keyPress('Dead', 'KeyN', { alt: true, meta: true })), 1)).toEqual({ action: 'shell.newMenu' });
    expect(matcher.press(keyboardStrokes(keyPress('Dead', 'KeyU', { alt: true })), 2)).toBeNull();
  });

  it('reads the letter printed on the key from the keyboard layout, and falls back to the US letter', () => {
    // A French Mac: the key in the US "Q" position prints A, and Option+Shift+A types Æ.
    const french = layout({ KeyQ: 'a', KeyA: 'q' });
    expect(keyboardStrokes(keyPress('Æ', 'KeyQ', { alt: true, shift: true }), french)).toEqual(['alt+shift+æ', 'alt+shift+a']);
    expect(keyboardStrokes(keyPress('Æ', 'KeyQ', { alt: true, shift: true }))).toEqual(['alt+shift+æ', 'alt+shift+q']);

    // A Russian keyboard prints no Latin letter on the key, so the US letter stands in.
    const russian = layout({ KeyM: 'ь', KeyD: 'в' });
    const matcher = createShortcutMatcher(shortcuts);
    expect(matcher.press(keyboardStrokes(keyPress('Ь', 'KeyM', { alt: true, shift: true }), russian), 0)).toEqual({ action: 'nav.email' });
    expect(matcher.press(keyboardStrokes(keyPress('В', 'KeyD', { alt: true, shift: true }), russian), 1)).toEqual({ action: 'nav.drive' });
  });

  it('tries the typed character before the physical key', () => {
    // A German Mac types @ with Option+L.
    const optionL = keyboardStrokes(keyPress('@', 'KeyL', { alt: true }), layout({ KeyL: 'l' }));
    expect(optionL).toEqual(['alt+@', 'alt+l']);
    const both = configuredShortcuts({ 'nav.email': 'alt+@', 'nav.drive': 'alt+l' });
    expect(createShortcutMatcher(both).press(optionL, 0)).toEqual({ action: 'nav.email' });
    const physicalOnly = configuredShortcuts({ 'nav.drive': 'alt+l' });
    expect(createShortcutMatcher(physicalOnly).press(optionL, 0)).toEqual({ action: 'nav.drive' });

    // The second key of a sequence falls back the same way.
    const sequence = createShortcutMatcher(configuredShortcuts({ 'nav.drive': 'q alt+l' }));
    expect(sequence.press('q', 0)).toEqual({ pending: true });
    expect(sequence.press(optionL, 100)).toEqual({ action: 'nav.drive' });
  });

  it('leaves a key press alone when Alt is not held, when it is AltGr, or when it already names its key', () => {
    expect(keyboardStrokes(keyPress('M', 'KeyM', { alt: true, shift: true }))).toEqual(['alt+shift+m']);
    expect(keyboardStrokes(keyPress('e', 'KeyE'))).toEqual(['e']);
    expect(keyboardStrokes(keyPress('é', 'Digit2'))).toEqual(['é']);
    expect(keyboardStrokes(keyPress('?', 'Slash', { shift: true }))).toEqual(['?']);
    expect(keyboardStrokes(keyPress('k', 'KeyK', { ctrl: true }))).toEqual(['ctrl+k']);
    expect(keyboardStrokes(keyPress('ArrowLeft', 'ArrowLeft', { alt: true }))).toEqual(['alt+arrowleft']);
    // AltGr+E types € on a German keyboard. Windows reports AltGr as Ctrl+Alt.
    expect(keyboardStrokes(keyPress('€', 'KeyE', { ctrl: true, alt: true, altGraph: true }))).toEqual(['ctrl+alt+€']);
    const matcher = createShortcutMatcher(configuredShortcuts({ 'nav.email': 'ctrl+alt+e' }));
    expect(matcher.press(keyboardStrokes(keyPress('€', 'KeyE', { ctrl: true, alt: true, altGraph: true })), 0)).toBeNull();
    // Option+Shift+/ types ¿ on a Mac. The layout does not say what Shift makes of a symbol key.
    expect(keyboardStrokes(keyPress('¿', 'Slash', { alt: true, shift: true }))).toEqual(['alt+¿']);
    expect(keyboardStrokes(keyPress('÷', 'Slash', { alt: true }))).toEqual(['alt+÷', 'alt+/']);
  });

  it('records the physical key, so a shortcut set on a Mac reads Alt+Shift+D', () => {
    expect(recordedKeyboardStroke(keyPress('Î', 'KeyD', { alt: true, shift: true }))).toBe('alt+shift+d');
    expect(recordedKeyboardStroke(keyPress('Dead', 'KeyN', { alt: true, meta: true }))).toBe('meta+alt+n');
    expect(recordedKeyboardStroke(keyPress('D', 'KeyD', { alt: true, shift: true }))).toBe('alt+shift+d');
    expect(recordedKeyboardStroke(keyPress('n', 'KeyN'))).toBe('n');
    expect(recordedKeyboardStroke(keyPress('€', 'KeyE', { ctrl: true, alt: true, altGraph: true }))).toBe('ctrl+alt+€');
  });

  it('rejects a shortcut that another one already uses, whichever keys typed it', () => {
    const recorded = recordedKeyboardStroke(keyPress('Î', 'KeyD', { alt: true, shift: true }));
    const errors = validateBindings<ShortcutActionId>({ 'nav.notes': recorded });
    expect(errors['nav.notes']).toBe('Conflicts with “Go to Drive”.');
    expect(errors['nav.drive']).toBe('Conflicts with “Go to Notes”.');
    expect(validateBindings({ 'calendar.today': 'alt+shift+c' })['calendar.today']).toBe('Conflicts with “Go to Calendar”.');
    expect(validateBindings({ 'nav.notes': 'alt+shift+o' })).toEqual({});
    // Swapping two Pillars is fine, and an invalid saved shortcut falls back to its default.
    expect(validateBindings({ 'nav.notes': 'alt+shift+d', 'nav.drive': 'alt+shift+n' })).toEqual({});
    const saved = configuredShortcuts({ 'nav.notes': 'alt+shift+d' });
    expect(saved.find(({ id }) => id === 'nav.notes')?.binding).toBe('alt+shift+n');
  });

  it('binds Ctrl+[ (Toggle App Drawer) and Ctrl+] (Toggle Workbench) with physical bracket matching on European layouts', () => {
    const sidebar = shortcuts.find((entry) => entry.id === 'shell.toggleSidebar');
    const workbench = shortcuts.find((entry) => entry.id === 'shell.toggleWorkbench');
    expect(sidebar?.label).toBe('Toggle App Drawer');
    expect(sidebar?.binding).toBe('ctrl+[');
    expect(workbench?.label).toBe('Toggle Workbench');
    expect(workbench?.binding).toBe('ctrl+]');

    const matcher = createShortcutMatcher(shortcuts);
    // Bare `[` and `]` no longer trigger drawer toggles so typing Markdown brackets works everywhere.
    expect(matcher.press('[', 0)).toBeNull();
    expect(matcher.press(']', 1)).toBeNull();

    // US layout: Ctrl+[ and Ctrl+] match directly.
    expect(matcher.press(keyboardStrokes(keyPress('[', 'BracketLeft', { ctrl: true })), 2)).toEqual({ action: 'shell.toggleSidebar' });
    expect(matcher.press(keyboardStrokes(keyPress(']', 'BracketRight', { ctrl: true })), 3)).toEqual({ action: 'shell.toggleWorkbench' });

    // German layout: BracketLeft is ü, BracketRight is +.
    const german = layout({ BracketLeft: 'ü', BracketRight: '+' });
    expect(keyboardStrokes(keyPress('ü', 'BracketLeft', { ctrl: true }), german)).toEqual(['ctrl+ü', 'ctrl+[']);
    expect(keyboardStrokes(keyPress('+', 'BracketRight', { ctrl: true }), german)).toEqual(['ctrl++', 'ctrl+]']);
    expect(matcher.press(keyboardStrokes(keyPress('ü', 'BracketLeft', { ctrl: true }), german), 4)).toEqual({ action: 'shell.toggleSidebar' });
    expect(matcher.press(keyboardStrokes(keyPress('+', 'BracketRight', { ctrl: true }), german), 5)).toEqual({ action: 'shell.toggleWorkbench' });

    // French AZERTY layout: BracketLeft is Dead (^), BracketRight is $.
    const french = layout({ BracketLeft: '^', BracketRight: '$' });
    expect(matcher.press(keyboardStrokes(keyPress('Dead', 'BracketLeft', { ctrl: true }), french), 6)).toEqual({ action: 'shell.toggleSidebar' });
    expect(matcher.press(keyboardStrokes(keyPress('$', 'BracketRight', { ctrl: true }), french), 7)).toEqual({ action: 'shell.toggleWorkbench' });

    // Nordic layout: BracketLeft is å, BracketRight is Dead (¨).
    const nordic = layout({ BracketLeft: 'å', BracketRight: '¨' });
    expect(matcher.press(keyboardStrokes(keyPress('å', 'BracketLeft', { ctrl: true }), nordic), 8)).toEqual({ action: 'shell.toggleSidebar' });
    expect(matcher.press(keyboardStrokes(keyPress('Dead', 'BracketRight', { ctrl: true }), nordic), 9)).toEqual({ action: 'shell.toggleWorkbench' });

    // AltGraph and Shift+Ctrl+[ (`{`) must not falsely match `ctrl+[`.
    expect(keyboardStrokes(keyPress('ü', 'BracketLeft', { ctrl: true, alt: true, altGraph: true }), german)).toEqual(['ctrl+alt+ü']);
    expect(matcher.press(keyboardStrokes(keyPress('ü', 'BracketLeft', { ctrl: true, alt: true, altGraph: true }), german), 10)).toBeNull();
    expect(keyboardStrokes(keyPress('{', 'BracketLeft', { ctrl: true, shift: true }))).toEqual(['ctrl+{']);
    expect(matcher.press(keyboardStrokes(keyPress('{', 'BracketLeft', { ctrl: true, shift: true })), 11)).toBeNull();
  });

  it('preserves user overrides saved under legacy shell.toggleTaskList for shell.toggleWorkbench', () => {
    const migrated = configuredShortcuts({ 'shell.toggleTaskList': 'alt+w' });
    expect(migrated.find((entry) => entry.id === 'shell.toggleWorkbench')?.binding).toBe('alt+w');
    expect(createShortcutMatcher(migrated).press('alt+w', 0)).toEqual({ action: 'shell.toggleWorkbench' });
    expect(createShortcutMatcher(migrated).press('ctrl+]', 1)).toBeNull();

    // Explicit override under shell.toggleWorkbench wins over legacy shell.toggleTaskList.
    const both = configuredShortcuts({
      'shell.toggleTaskList': 'alt+w',
      'shell.toggleWorkbench': 'alt+b',
    });
    expect(both.find((entry) => entry.id === 'shell.toggleWorkbench')?.binding).toBe('alt+b');

    const mutable: Record<string, string> = { 'shell.toggleTaskList': 'alt+w', 'nav.email': 'g m' };
    deleteLegacyShortcutAliases(mutable, 'shell.toggleWorkbench');
    expect(mutable).toEqual({ 'nav.email': 'g m' });
  });

  it('allows modified nav.* and drawer toggles inside text-entry targets while blocking rebound plain-letter chords and non-allowed actions', () => {
    const coordinator = createShortcutCoordinator();
    const fired: string[] = [];
    const unregister = coordinator.register({
      order: 1, definitions: shortcuts, activePillar: 'Drive', onAction: (action) => fired.push(action),
    });

    // Early-return gate in onGlobalKeyDown lets Alt/Ctrl/Meta through inside text-entry targets
    // and skips unmodified or Shift-only keystrokes.
    expect(shouldSkipGlobalKeyDownForTarget('text', { altKey: false, ctrlKey: false, metaKey: false })).toBe(true);
    expect(shouldSkipGlobalKeyDownForTarget('text', { altKey: true, ctrlKey: false, metaKey: false })).toBe(false);
    expect(shouldSkipGlobalKeyDownForTarget('text', { altKey: false, ctrlKey: true, metaKey: false })).toBe(false);
    expect(shouldSkipGlobalKeyDownForTarget('text', { altKey: false, ctrlKey: false, metaKey: true })).toBe(false);
    // `<select>` dropdowns never hit the text-entry early return.
    expect(shouldSkipGlobalKeyDownForTarget('select', { altKey: false, ctrlKey: false, metaKey: false })).toBe(false);

    // Modified nav.* (including macOS Option+Shift+M -> Â) and Ctrl+[/] fire while editing text.
    const optionShiftM = keyboardStrokes(keyPress('Â', 'KeyM', { alt: true, shift: true }));
    expect(coordinator.dispatch(optionShiftM, 0, 'text')).toBe(true);
    expect(coordinator.dispatch('alt+shift+d', 1, true)).toBe(true);
    expect(coordinator.dispatch('ctrl+[', 2, 'text')).toBe(true);
    expect(coordinator.dispatch('ctrl+]', 3, 'text')).toBe(true);
    // Non-allowed modified Pillar shortcut (`drive.hiddenFiles` = `mod+.`) stays blocked in text fields.
    expect(coordinator.dispatch('ctrl+.', 4, 'text')).toBe(false);
    expect(fired).toEqual(['nav.email', 'nav.drive', 'shell.toggleSidebar', 'shell.toggleWorkbench']);
    unregister();

    // User-rebound plain-letter / Shift-only / two-key chords for nav.* or drawer toggles
    // never hijack typing inside text-entry targets, but still fire outside text fields.
    const customDefs = configuredShortcuts({
      'nav.email': 'g m',
      'shell.toggleSidebar': 'shift+b',
      'shell.toggleWorkbench': 'q',
    });
    const customFired: string[] = [];
    const unregCustom = coordinator.register({
      order: 2, definitions: customDefs, activePillar: 'Notes', onAction: (action) => customFired.push(action),
    });
    expect(coordinator.dispatch('g', 10, 'text')).toBe(false);
    expect(coordinator.dispatch('m', 11, 'text')).toBe(false);
    expect(coordinator.dispatch('shift+b', 12, 'text')).toBe(false);
    expect(coordinator.dispatch('q', 13, 'text')).toBe(false);
    expect(customFired).toEqual([]);

    expect(coordinator.dispatch('g', 20, 'none')).toBe(true);
    expect(coordinator.dispatch('m', 21, 'none')).toBe(true);
    expect(coordinator.dispatch('shift+b', 22, 'none')).toBe(true);
    expect(coordinator.dispatch('q', 23, 'none')).toBe(true);
    expect(customFired).toEqual(['nav.email', 'shell.toggleSidebar', 'shell.toggleWorkbench']);
    unregCustom();
  });

  it('isolates background Pillar shortcuts when focus is inside [data-workbench] while keeping shell toggles active', () => {
    const fakeEl = (matchedSelectors: readonly string[]) => ({
      isContentEditable: false,
      closest: (selector: string) => (matchedSelectors.includes(selector) ? {} : null),
    }) as unknown as EventTarget;

    const workbenchButton = fakeEl([WORKBENCH_TARGET_SELECTOR]);
    const workbenchInput = fakeEl([TEXT_ENTRY_TARGET_SELECTOR, WORKBENCH_TARGET_SELECTOR]);
    expect(isWorkbenchTarget(workbenchButton)).toBe(true);
    expect(shortcutTargetKind(workbenchButton)).toBe('workbench');
    expect(shortcutTargetKind(workbenchInput)).toBe('text');

    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const unregMail = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Email',
      onAction: (action) => fired.push(action),
    });

    // Background Mail shortcuts and Pillar-level `c` never fire while focus is inside Workbench.
    for (const key of ['j', 'k', 'e', '#', 'delete', 'backspace', 'c']) {
      expect(coordinator.dispatch(key, 0, 'workbench')).toBe(false);
    }
    // Shell toggle & nav shortcuts still work from Workbench.
    expect(coordinator.dispatch('ctrl+]', 10, 'workbench')).toBe(true);
    expect(coordinator.dispatch('alt+shift+d', 20, 'workbench')).toBe(true);
    expect(fired).toEqual(['shell.toggleWorkbench', 'nav.drive']);
    unregMail();

    // Background Tasks shortcuts (including Delete and Backspace) never fire while focus is inside Workbench.
    const tasksFired: ShortcutActionId[] = [];
    const unregTasks = coordinator.register({
      order: 2,
      definitions: shortcuts,
      activePillar: 'Tasks',
      onAction: (action) => tasksFired.push(action),
    });
    for (const key of ['j', 'k', 'e', '#', 'delete', 'backspace', 'x']) {
      expect(coordinator.dispatch(key, 30, 'workbench')).toBe(false);
    }
    expect(tasksFired).toEqual([]);
    unregTasks();
  });

  it('splits text-entry targets from <select> dropdowns and passes shell shortcuts through <select> without hijacking Pillar keys', () => {
    const fakeEl = (matchedSelectors: readonly string[], isContentEditable = false) => ({
      isContentEditable,
      closest: (selector: string) => (matchedSelectors.includes(selector) ? {} : null),
    }) as unknown as EventTarget;

    const textInput = fakeEl([TEXT_ENTRY_TARGET_SELECTOR]);
    const editableDiv = fakeEl([], true);
    const selectEl = fakeEl([SELECT_TARGET_SELECTOR]);
    const buttonEl = fakeEl([]);
    const textNodeInSelect = { parentElement: selectEl } as unknown as EventTarget;

    expect(isTextEntryTarget(textInput)).toBe(true);
    expect(isTextEntryTarget(editableDiv)).toBe(true);
    expect(isTextEntryTarget(selectEl)).toBe(false);
    expect(isSelectTarget(selectEl)).toBe(true);
    expect(isSelectTarget(textNodeInSelect)).toBe(true);
    expect(isSelectTarget(textInput)).toBe(false);
    expect(shortcutTargetKind(textInput)).toBe('text');
    expect(shortcutTargetKind(selectEl)).toBe('select');
    expect(shortcutTargetKind(buttonEl)).toBe('none');
    expect(isEditingTarget(textInput)).toBe(true);
    expect(isEditingTarget(selectEl)).toBe(true);
    expect(isEditingTarget(buttonEl)).toBe(false);

    // `<select>` dropdown passes through shared Global/Shell/Navigation shortcuts,
    // while keeping Pillar-specific shortcuts (like Contacts ArrowDown/ArrowUp) blocked.
    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const unreg = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Contacts',
      onAction: (action) => fired.push(action),
    });

    expect(coordinator.dispatch('alt+shift+m', 0, 'select')).toBe(true);
    expect(coordinator.dispatch('ctrl+[', 1, 'select')).toBe(true);
    expect(coordinator.dispatch('ctrl+]', 2, 'select')).toBe(true);
    expect(coordinator.dispatch('?', 3, 'select')).toBe(true);
    expect(coordinator.dispatch('/', 4, 'select')).toBe(true);
    // Pillar keys stay blocked on `<select>` so dropdown navigation keeps working natively.
    expect(coordinator.dispatch('arrowdown', 5, 'select')).toBe(false);
    expect(coordinator.dispatch('arrowup', 6, 'select')).toBe(false);
    expect(coordinator.dispatch('e', 7, 'select')).toBe(false);
    expect(fired).toEqual(['nav.email', 'shell.toggleSidebar', 'shell.toggleWorkbench', 'shell.cheatSheet', 'shell.focusFilter']);
    unreg();

    // User-rebound Navigation chord (`g m`) also passes through on `<select>`.
    const seqFired: ShortcutActionId[] = [];
    const unregSeq = coordinator.register({
      order: 2,
      definitions: sequenceShortcuts,
      activePillar: 'Calendar',
      onAction: (action) => seqFired.push(action),
    });
    expect(coordinator.dispatch('g', 10, 'select')).toBe(true);
    expect(coordinator.dispatch('e', 11, 'select')).toBe(true);
    expect(coordinator.dispatch('arrowleft', 12, 'select')).toBe(false);
    expect(seqFired).toEqual(['nav.email']);
    unregSeq();
  });

  it('excludes Mod-[ and Mod-] (and macOS Shift-Alt-m) from CodeMirror default keymap', () => {
    expect(editorDefaultKeymap.some((binding) => binding.key === 'Mod-[' || binding.key === 'Mod-]')).toBe(false);
    expect(editorDefaultKeymap.some((binding) => binding.mac === 'Shift-Alt-m')).toBe(false);
    // Ordinary editor bindings remain intact.
    expect(editorDefaultKeymap.some((binding) => binding.key === 'Enter')).toBe(true);
  });

  it('writes a shortcut out with its modifier keys named', () => {
    expect(shortcutLabel('alt+shift+m', false)).toBe('Alt+Shift+M');
    expect(shortcutLabel('alt+shift+m', true)).toBe('⌥⇧M');
    expect(shortcutLabel('ctrl+[', false)).toBe('Ctrl+[');
    expect(shortcutLabel('ctrl+[', true)).toBe('⌃[');
    expect(shortcutLabel('ctrl+]', false)).toBe('Ctrl+]');
    expect(shortcutLabel('ctrl+]', true)).toBe('⌃]');
    expect(shortcutLabel('mod+k', false)).toBe('Ctrl+K');
    expect(shortcutLabel('mod+k', true)).toBe('⌘K');
    expect(shortcutLabel('q n', false)).toBe('Q N');
    expect(shortcutLabel('mod++', false)).toBe('Ctrl++');
    expect(shortcutLabel('?', false)).toBe('?');
  });
});

describe('contextual ? shortcut card', () => {
  it('shows Global/Navigation shortcuts plus only the active Pillar', () => {
    const mailGroups = contextualShortcutGroups(shortcuts, 'Email');
    expect(mailGroups.map((g) => g.title)).toEqual(['Mail', 'Global', 'Navigation']);
    expect(mailGroups[0]!.entries.some((e) => e.id === 'email.reply')).toBe(true);
    expect(mailGroups[0]!.entries.every((e) => e.scope === 'Email')).toBe(true);
    expect(mailGroups.flatMap((g) => g.entries).some((e) => e.scope === 'Drive' || e.scope === 'Calendar' || e.scope === 'Notes' || e.scope === 'Contacts')).toBe(false);

    const driveGroups = contextualShortcutGroups(shortcuts, 'Drive');
    expect(driveGroups.map((g) => g.title)).toEqual(['Drive', 'Global', 'Navigation']);
    expect(driveGroups[0]!.entries.some((e) => e.id === 'drive.details')).toBe(true);
    expect(driveGroups[0]!.entries.some((e) => e.id === 'drive.move' && e.binding === 'v')).toBe(true);
    expect(destructiveShortcutActions.has('drive.move')).toBe(false);
    expect(driveGroups.flatMap((g) => g.entries).some((e) => e.scope === 'Email' || e.scope === 'Calendar')).toBe(false);

    const settingsGroups = contextualShortcutGroups(shortcuts, null);
    expect(settingsGroups.map((g) => g.title)).toEqual(['Global', 'Navigation']);
    expect(settingsGroups[0]!.entries.some((e) => e.id === 'shell.focusFilter')).toBe(true);
    expect(settingsGroups[1]!.entries.some((e) => e.id === 'nav.settings')).toBe(true);
    expect(settingsGroups.flatMap((g) => g.entries).some((e) => e.scope === 'Email' || e.scope === 'Drive')).toBe(false);
  });

  it('blocks destructive single-key actions while firing safe shortcuts and reporting execution', () => {
    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const completed: ShortcutActionId[] = [];
    let prevented = 0;

    const unregEmail = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Email',
      onAction: (action) => fired.push(action),
    });

    const guard = {
      blockedActions: destructiveShortcutActions,
      onActionDispatched: (action: ShortcutActionId) => completed.push(action),
    };

    // Destructive actions (#/Delete/Backspace trash, e archive) are blocked and never notify completion.
    expect(coordinator.dispatch('#', 0, false, () => { prevented++; }, guard)).toBe(false);
    expect(coordinator.dispatch('delete', 5, false, () => { prevented++; }, guard)).toBe(false);
    expect(coordinator.dispatch('backspace', 8, false, () => { prevented++; }, guard)).toBe(false);
    expect(coordinator.dispatch('e', 10, false, () => { prevented++; }, guard)).toBe(false);
    expect(fired).toEqual([]);
    expect(completed).toEqual([]);
    expect(prevented).toBe(4);

    // Safe shortcuts fire immediately and report completion so the card can close.
    expect(coordinator.dispatch('alt+shift+d', 20, false, () => { prevented++; }, guard)).toBe(true);
    expect(fired).toEqual(['nav.drive']);
    expect(completed).toEqual(['nav.drive']);

    unregEmail();

    // Calendar Delete is blocked too while safe view shortcuts run.
    const unregCalendar = coordinator.register({
      order: 2,
      definitions: shortcuts,
      activePillar: 'Calendar',
      onAction: (action) => fired.push(action),
    });
    expect(coordinator.dispatch('delete', 30, false, () => { prevented++; }, guard)).toBe(false);
    expect(fired).toEqual(['nav.drive']);
    expect(completed).toEqual(['nav.drive']);

    expect(coordinator.dispatch('d', 40, false, () => { prevented++; }, guard)).toBe(true);
    expect(fired).toEqual(['nav.drive', 'calendar.day']);
    expect(completed).toEqual(['nav.drive', 'calendar.day']);
    unregCalendar();

    // Pending first key of a two-key sequence does not trigger completion until the second key lands.
    const unregSeq = coordinator.register({
      order: 3,
      definitions: sequenceShortcuts,
      activePillar: 'Drive',
      onAction: (action) => fired.push(action),
    });
    expect(coordinator.dispatch('g', 50, false, () => { prevented++; }, guard)).toBe(true);
    expect(completed).toEqual(['nav.drive', 'calendar.day']);
    expect(coordinator.dispatch('n', 100, false, () => { prevented++; }, guard)).toBe(true);
    expect(fired).toEqual(['nav.drive', 'calendar.day', 'nav.notes']);
    expect(completed).toEqual(['nav.drive', 'calendar.day', 'nav.notes']);
    unregSeq();
  });
});

describe('Universal Create shortcuts (Ctrl+Alt+N / ⌘⌥N and unified c)', () => {
  it('binds mod+alt+n and c globally with zero conflicts while keeping quiet n aliases', () => {
    expect(validateBindings({})).toEqual({});
    expect(shortcutLabel('mod+alt+n', false)).toBe('Ctrl+Alt+N');
    expect(shortcutLabel('mod+alt+n', true)).toBe('⌘⌥N');

    for (const pillar of ['Email', 'Drive', 'Notes', 'Calendar', 'Contacts'] as const) {
      const matcher = createShortcutMatcher(shortcuts, pillar);
      expect(matcher.press('c', 0)).toEqual({ action: 'shell.create' });
      expect(matcher.press('ctrl+alt+n', 10)).toEqual({ action: 'shell.newMenu' });
      expect(matcher.press('meta+alt+n', 20)).toEqual({ action: 'shell.newMenu' });
    }

    // Quiet `n` alias remains active in Notes, Calendar, Contacts, and Tasks without conflicting with `c`.
    expect(createShortcutMatcher(shortcuts, 'Notes').press('n', 0)).toEqual({ action: 'notes.new' });
    expect(createShortcutMatcher(shortcuts, 'Calendar').press('n', 0)).toEqual({ action: 'calendar.newEvent' });
    expect(createShortcutMatcher(shortcuts, 'Contacts').press('n', 0)).toEqual({ action: 'contacts.new' });
    expect(createShortcutMatcher(shortcuts, 'Tasks').press('n', 0)).toEqual({ action: 'tasks.new' });
    expect(createShortcutMatcher(shortcuts, 'Email').press('n', 0)).toBeNull();
  });

  it('binds Alt+Shift+T to Go to Tasks with Alt+Shift+O as a passive fallback', () => {
    const matcher = createShortcutMatcher(shortcuts, 'Email');
    expect(matcher.press('alt+shift+t', 0)).toEqual({ action: 'nav.tasks' });
    expect(matcher.press('alt+shift+o', 10)).toEqual({ action: 'nav.tasks' });

    // Customizing another shortcut to alt+shift+o does not conflict and overrides the passive fallback.
    expect(validateBindings({ 'nav.notes': 'alt+shift+o' })).toEqual({});
    const overriddenNotes = configuredShortcuts({ 'nav.notes': 'alt+shift+o' });
    expect(createShortcutMatcher(overriddenNotes, 'Email').press('alt+shift+o', 20)).toEqual({ action: 'nav.notes' });
    expect(createShortcutMatcher(overriddenNotes, 'Email').press('alt+shift+t', 30)).toEqual({ action: 'nav.tasks' });

    // Customizing nav.tasks itself disables the default Alt+Shift+O fallback.
    const overriddenTasks = configuredShortcuts({ 'nav.tasks': 'alt+shift+x' });
    expect(createShortcutMatcher(overriddenTasks, 'Email').press('alt+shift+x', 40)).toEqual({ action: 'nav.tasks' });
    expect(createShortcutMatcher(overriddenTasks, 'Email').press('alt+shift+o', 50)).toBeNull();
  });

  it('matches macOS dead keys for ⌘⌥N even while editing text', () => {
    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const unregister = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Notes',
      onAction: (action) => fired.push(action),
    });

    const macDeadCmdOptN = keyboardStrokes(keyPress('Dead', 'KeyN', { meta: true, alt: true }));
    expect(macDeadCmdOptN).toEqual(['meta+alt+dead', 'meta+alt+n']);
    expect(coordinator.dispatch(macDeadCmdOptN, 0, true)).toBe(true);
    expect(fired).toEqual(['shell.newMenu']);

    // Single-key `c` stays blocked while editing text.
    expect(coordinator.dispatch('c', 10, true)).toBe(false);
    expect(fired).toEqual(['shell.newMenu']);

    // Outside text fields, single-key `c` runs default create.
    expect(coordinator.dispatch('c', 20, false)).toBe(true);
    expect(fired).toEqual(['shell.newMenu', 'shell.create']);
    unregister();
  });

  it('skips Ctrl+Alt+N whenever AltGraph is active so Polish/European keyboards keep typing ń', () => {
    // Polish AltGr+N reports Ctrl+Alt+AltGraph with key "ń" and physical code KeyN.
    const polishAltGrN = keyPress('ń', 'KeyN', { ctrl: true, alt: true, altGraph: true });
    expect(keyboardStrokes(polishAltGrN)).toEqual(['ctrl+alt+ń']);
    expect(createShortcutMatcher(shortcuts, 'Email').press(keyboardStrokes(polishAltGrN), 0)).toBeNull();

    // Global keydown guard ignores every AltGraph key press outright, even if event.key were "n".
    expect(shouldIgnoreShortcutKeyEvent({
      defaultPrevented: false,
      isComposing: false,
      repeat: false,
      getModifierState: (name) => name === 'AltGraph',
    })).toBe(true);

    // Non-AltGraph Ctrl+Alt+N is NOT ignored and matches `shell.newMenu`.
    expect(shouldIgnoreShortcutKeyEvent({
      defaultPrevented: false,
      isComposing: false,
      repeat: false,
      getModifierState: () => false,
    })).toBe(false);
    expect(createShortcutMatcher(shortcuts, 'Email').press(
      keyboardStrokes(keyPress('n', 'KeyN', { ctrl: true, alt: true })),
      0,
    )).toEqual({ action: 'shell.newMenu' });
  });
});

describe('Tasks Pillar shortcuts (Stories 4, 42, 44)', () => {
  it('registers all customizable Tasks shortcuts with zero default conflicts and Delete/Backspace fallbacks for trash', () => {
    expect(validateBindings({})).toEqual({});
    const tasksTrash = shortcuts.find((entry) => entry.id === 'tasks.trash');
    expect(tasksTrash?.binding).toBe('#');
    expect(tasksTrash?.fallbackBindings).toEqual(['delete', 'backspace']);
    expect(tasksTrash?.description).toMatch(/Delete/i);
    expect(tasksTrash?.description).toMatch(/Backspace/i);

    const matcher = createShortcutMatcher(shortcuts, 'Tasks');
    expect(matcher.press('n', 0)).toEqual({ action: 'tasks.new' });
    expect(matcher.press('j', 10)).toEqual({ action: 'tasks.next' });
    expect(matcher.press('k', 20)).toEqual({ action: 'tasks.previous' });
    expect(matcher.press('x', 30)).toEqual({ action: 'tasks.complete' });
    expect(matcher.press('e', 40)).toEqual({ action: 'tasks.archive' });
    expect(matcher.press('#', 50)).toEqual({ action: 'tasks.trash' });
    expect(matcher.press('delete', 60)).toEqual({ action: 'tasks.trash' });
    expect(matcher.press('backspace', 65)).toEqual({ action: 'tasks.trash' });
    expect(matcher.press('b', 70)).toEqual({ action: 'tasks.snooze' });
    expect(matcher.press('w', 80)).toEqual({ action: 'tasks.waitingOn' });

    // Tasks shortcuts do not leak into other Pillars and do not conflict with Mail/Calendar keys.
    expect(createShortcutMatcher(shortcuts, 'Drive').press('x', 90)).toBeNull();
    expect(createShortcutMatcher(shortcuts, 'Drive').press('b', 100)).toBeNull();
    expect(createShortcutMatcher(shortcuts, 'Email').press('b', 110)).toEqual({ action: 'mail.snooze' });
    expect(createShortcutMatcher(shortcuts, 'Email').press('h', 120)).toEqual({ action: 'mail.followUp' });
    expect(createShortcutMatcher(shortcuts, 'Drive').press('h', 130)).toBeNull();
    expect(createShortcutMatcher(shortcuts, 'Tasks').press('h', 140)).toBeNull();
    expect(validateBindings({ 'mail.followUp': 'g' })).toEqual({});
    expect(
      createShortcutMatcher(configuredShortcuts({ 'mail.followUp': 'g' }), 'Email').press('g', 150),
    ).toEqual({ action: 'mail.followUp' });
  });

  it('supports multi-fallback bindings for mail.trash and tasks.trash while keeping primary-only conflicts, ? card display, and full override clearing', () => {
    const navTasks = shortcuts.find((entry) => entry.id === 'nav.tasks');
    const mailTrash = shortcuts.find((entry) => entry.id === 'mail.trash');
    expect(navTasks?.fallbackBindings).toEqual(['alt+shift+o']);
    expect(mailTrash?.binding).toBe('#');
    expect(mailTrash?.fallbackBindings).toEqual(['delete', 'backspace']);

    const mailMatcher = createShortcutMatcher(shortcuts, 'Email');
    expect(mailMatcher.press('#', 0)).toEqual({ action: 'mail.trash' });
    expect(mailMatcher.press('delete', 10)).toEqual({ action: 'mail.trash' });
    expect(mailMatcher.press('backspace', 20)).toEqual({ action: 'mail.trash' });
    expect(createShortcutMatcher(shortcuts, 'Contacts').press('backspace', 30)).toBeNull();
    expect(createShortcutMatcher(shortcuts, 'Contacts').press('delete', 40)).toBeNull();
    expect(createShortcutMatcher(shortcuts, null).press('delete', 45)).toBeNull();

    // Primary-only conflict checking: rebinding another action to a fallback key does not conflict
    // and claims only that fallback key, leaving remaining fallbacks active.
    expect(validateBindings({ 'mail.archive': 'delete' })).toEqual({});
    expect(validateBindings({ 'mail.archive': 'backspace' })).toEqual({});
    const claimedDelete = configuredShortcuts({ 'mail.archive': 'delete' });
    const claimedDeleteMatcher = createShortcutMatcher(claimedDelete, 'Email');
    expect(claimedDeleteMatcher.press('delete', 50)).toEqual({ action: 'mail.archive' });
    expect(claimedDeleteMatcher.press('backspace', 60)).toEqual({ action: 'mail.trash' });
    expect(claimedDeleteMatcher.press('#', 70)).toEqual({ action: 'mail.trash' });

    // A primary chord starting with a fallback key claims that prefix so the single-key fallback never hijacks the chord.
    const claimedPrefix = configuredShortcuts({ 'mail.archive': 'delete a' });
    const claimedPrefixMatcher = createShortcutMatcher(claimedPrefix, 'Email');
    expect(claimedPrefixMatcher.press('delete', 80)).toEqual({ pending: true });
    expect(claimedPrefixMatcher.press('a', 90)).toEqual({ action: 'mail.archive' });
    expect(claimedPrefixMatcher.press('backspace', 100)).toEqual({ action: 'mail.trash' });

    // Customizing mail.trash clears ALL default fallbacks (both Delete and Backspace).
    const customMailTrash = configuredShortcuts({ 'mail.trash': 'shift+delete' });
    const customMailDef = customMailTrash.find((entry) => entry.id === 'mail.trash');
    expect(customMailDef?.binding).toBe('shift+delete');
    expect(customMailDef?.fallbackBindings).toBeUndefined();
    const customMailMatcher = createShortcutMatcher(customMailTrash, 'Email');
    expect(customMailMatcher.press('shift+delete', 110)).toEqual({ action: 'mail.trash' });
    expect(customMailMatcher.press('#', 120)).toBeNull();
    expect(customMailMatcher.press('delete', 130)).toBeNull();
    expect(customMailMatcher.press('backspace', 140)).toBeNull();

    // Saving the same primary binding keeps default fallbacks intact.
    const samePrimary = configuredShortcuts({ 'mail.trash': '#' });
    expect(samePrimary.find((entry) => entry.id === 'mail.trash')?.fallbackBindings).toEqual(['delete', 'backspace']);

    // Contextual ? card continues showing the primary binding `#`.
    const mailGroups = contextualShortcutGroups(shortcuts, 'Email');
    expect(mailGroups[0]!.entries.find((e) => e.id === 'mail.trash')?.binding).toBe('#');

    // Text-entry and <select> targets block mail.trash and tasks.trash Delete/Backspace fallbacks.
    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const unregMail = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Email',
      onAction: (action) => fired.push(action),
    });
    expect(coordinator.dispatch('delete', 150, 'text')).toBe(false);
    expect(coordinator.dispatch('backspace', 160, 'text')).toBe(false);
    expect(coordinator.dispatch('delete', 170, 'select')).toBe(false);
    expect(coordinator.dispatch('backspace', 180, 'select')).toBe(false);
    expect(coordinator.dispatch('delete', 190, 'none')).toBe(true);
    expect(coordinator.dispatch('backspace', 200, 'none')).toBe(true);
    expect(fired).toEqual(['mail.trash', 'mail.trash']);
    unregMail();

    // Shared-scope multi-fallback chord prefixes pass through `<select>` dropdowns.
    const sharedChordDefs: ShortcutDefinition<'nav.tasks'>[] = [
      {
        id: 'nav.tasks',
        label: 'Go to Tasks',
        scope: 'Navigation',
        description: 'Open Tasks',
        binding: 'alt+shift+t',
        fallbackBindings: ['g t', 'y t'],
      },
    ];
    const sharedCoordinator = createShortcutCoordinator<'nav.tasks'>();
    const sharedFired: 'nav.tasks'[] = [];
    const unregShared = sharedCoordinator.register({
      order: 1,
      definitions: sharedChordDefs,
      activePillar: 'Tasks',
      onAction: (action) => sharedFired.push(action),
    });
    expect(sharedCoordinator.dispatch('y', 210, 'select')).toBe(true);
    expect(sharedCoordinator.dispatch('t', 220, 'select')).toBe(true);
    expect(sharedFired).toEqual(['nav.tasks']);
    unregShared();
  });

  it('supports customizing Tasks shortcuts with same-pillar conflict detection and destructive guard', () => {
    // Conflict within Tasks is caught; conflict with another Pillar is allowed.
    expect(validateBindings({ 'tasks.complete': 'e' })['tasks.complete']).toMatch(/conflicts with “Archive”/i);
    expect(validateBindings({ 'tasks.complete': 'r' })).toEqual({});

    const customized = configuredShortcuts({ 'tasks.complete': 'd', 'tasks.trash': 'shift+delete' });
    const matcher = createShortcutMatcher(customized, 'Tasks');
    expect(matcher.press('d', 0)).toEqual({ action: 'tasks.complete' });
    expect(matcher.press('x', 10)).toBeNull();
    expect(matcher.press('shift+delete', 20)).toEqual({ action: 'tasks.trash' });
    // Customizing tasks.trash clears all default passive fallbacks (Delete and Backspace).
    expect(matcher.press('#', 25)).toBeNull();
    expect(matcher.press('delete', 30)).toBeNull();
    expect(matcher.press('backspace', 35)).toBeNull();

    // Contextual ? card lists Tasks shortcuts when inside Tasks.
    const groups = contextualShortcutGroups(shortcuts, 'Tasks');
    expect(groups.map((g) => g.title)).toEqual(['Tasks', 'Global', 'Navigation']);
    expect(groups[0]!.entries.map((e) => e.id)).toEqual(
      expect.arrayContaining([
        'tasks.new',
        'tasks.next',
        'tasks.previous',
        'tasks.complete',
        'tasks.archive',
        'tasks.trash',
        'tasks.snooze',
        'tasks.waitingOn',
      ]),
    );

    // Destructive actions (archive, trash including Delete and Backspace fallbacks) are guarded while ? is open.
    expect(destructiveShortcutActions.has('tasks.archive')).toBe(true);
    expect(destructiveShortcutActions.has('tasks.trash')).toBe(true);
    expect(destructiveShortcutActions.has('tasks.complete')).toBe(false);
    expect(destructiveShortcutActions.has('tasks.snooze')).toBe(false);

    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const unregTasks = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Tasks',
      onAction: (action) => fired.push(action),
    });
    const guard = { blockedActions: destructiveShortcutActions };
    expect(coordinator.dispatch('#', 40, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('delete', 50, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('backspace', 60, 'none', undefined, guard)).toBe(false);
    expect(fired).toEqual([]);
    unregTasks();
  });
});

describe('Pillar switcher shortcut (nav.switchPillar)', () => {
  it('registers nav.switchPillar in Navigation with Backquote physical-key fallback and keeps Tab reserved', () => {
    const entry = shortcuts.find((item) => item.id === 'nav.switchPillar');
    expect(entry).toEqual({
      id: 'nav.switchPillar',
      label: 'Switch app',
      scope: 'Navigation',
      description: 'Cycle recently visited apps (hold Shift to go backward)',
      binding: 'ctrl+`',
    });
    expect(validateBindings({})).toEqual({});

    // Tab remains reserved so user-recorded shortcuts never trap keyboard focus traversal.
    for (const tabBinding of ['tab', 'shift+tab', 'ctrl+tab', 'ctrl+shift+tab']) {
      expect(validateBindings({ 'nav.switchPillar': tabBinding })['nav.switchPillar']).toMatch(/browser or system/i);
    }

    const matcher = createShortcutMatcher(shortcuts, 'Email');
    // US layout Ctrl+` matches directly.
    expect(matcher.press(keyboardStrokes(keyPress('`', 'Backquote', { ctrl: true })), 0)).toEqual({ action: 'nav.switchPillar' });

    // German layout: Backquote prints ^ (Dead).
    const german = layout({ Backquote: '^' });
    expect(keyboardStrokes(keyPress('Dead', 'Backquote', { ctrl: true }), german)).toEqual(['ctrl+dead', 'ctrl+`']);
    expect(matcher.press(keyboardStrokes(keyPress('Dead', 'Backquote', { ctrl: true }), german), 1)).toEqual({ action: 'nav.switchPillar' });
    expect(recordedKeyboardStroke(keyPress('Dead', 'Backquote', { ctrl: true }), german)).toBe('ctrl+`');

    // French AZERTY layout: Backquote prints ².
    const french = layout({ Backquote: '²' });
    expect(keyboardStrokes(keyPress('²', 'Backquote', { ctrl: true }), french)).toEqual(['ctrl+²', 'ctrl+`']);
    expect(matcher.press(keyboardStrokes(keyPress('²', 'Backquote', { ctrl: true }), french), 2)).toEqual({ action: 'nav.switchPillar' });

    // AltGraph and Shift+Ctrl+Backquote (~) do not falsely match `ctrl+` in the base matcher.
    expect(keyboardStrokes(keyPress('²', 'Backquote', { ctrl: true, alt: true, altGraph: true }), french)).toEqual(['ctrl+alt+²']);
    expect(matcher.press(keyboardStrokes(keyPress('²', 'Backquote', { ctrl: true, alt: true, altGraph: true }), french), 3)).toBeNull();
    expect(keyboardStrokes(keyPress('~', 'Backquote', { ctrl: true, shift: true }))).toEqual(['ctrl+~']);
    expect(matcher.press(keyboardStrokes(keyPress('~', 'Backquote', { ctrl: true, shift: true })), 4)).toBeNull();

    // Two-key chord overrides for nav.switchPillar flow through the shared coordinator
    // (single-stroke nav.switchPillar text/<select> handling is covered in pillar-switcher.test.ts).
    const chordDefs = configuredShortcuts({ 'nav.switchPillar': 'g p' });
    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const unregister = coordinator.register({
      order: 1,
      definitions: chordDefs,
      activePillar: 'Notes',
      onAction: (action) => fired.push(action),
    });
    expect(coordinator.dispatch('g', 10, 'text')).toBe(false);
    expect(coordinator.dispatch('g', 20, 'select')).toBe(true);
    expect(coordinator.dispatch('p', 30, 'select')).toBe(true);
    expect(fired).toEqual(['nav.switchPillar']);
    unregister();
  });
});

describe('Drive and Notes Trash shortcuts (drive.trash, notes.trash)', () => {
  it('registers drive.trash and notes.trash with platform-safe defaults (meta+backspace, never mod+backspace)', () => {
    expect(validateBindings({})).toEqual({});

    const driveTrash = shortcuts.find((entry) => entry.id === 'drive.trash');
    const notesTrash = shortcuts.find((entry) => entry.id === 'notes.trash');
    expect(driveTrash).toMatchObject({
      id: 'drive.trash',
      label: 'Move to Trash',
      scope: 'Drive',
      binding: 'delete',
      fallbackBindings: ['backspace'],
    });
    expect(notesTrash).toMatchObject({
      id: 'notes.trash',
      label: 'Move to Trash',
      scope: 'Notes',
      binding: 'delete',
      fallbackBindings: ['backspace', 'meta+backspace'],
    });
    // Explicitly meta+backspace (never mod+backspace) so Ctrl+Backspace stays word-delete on Windows/Linux.
    expect(notesTrash?.fallbackBindings).not.toContain('mod+backspace');

    const driveMatcher = createShortcutMatcher(shortcuts, 'Drive');
    expect(driveMatcher.press('delete', 0)).toEqual({ action: 'drive.trash' });
    expect(driveMatcher.press('backspace', 10)).toEqual({ action: 'drive.trash' });
    expect(driveMatcher.press('meta+backspace', 20)).toBeNull();
    expect(driveMatcher.press('ctrl+backspace', 30)).toBeNull();

    const notesMatcher = createShortcutMatcher(shortcuts, 'Notes');
    expect(notesMatcher.press('delete', 40)).toEqual({ action: 'notes.trash' });
    expect(notesMatcher.press('backspace', 50)).toEqual({ action: 'notes.trash' });
    expect(notesMatcher.press(keyboardStrokes(keyPress('Backspace', 'Backspace', { meta: true })), 60)).toEqual({ action: 'notes.trash' });
    expect(notesMatcher.press(keyboardStrokes(keyPress('Backspace', 'Backspace', { ctrl: true })), 70)).toBeNull();
  });

  it('clears all default fallbacks on custom override while letting another same-pillar action claim one fallback', () => {
    const customDrive = configuredShortcuts({ 'drive.trash': 'shift+delete' });
    expect(customDrive.find((entry) => entry.id === 'drive.trash')?.fallbackBindings).toBeUndefined();
    const customDriveMatcher = createShortcutMatcher(customDrive, 'Drive');
    expect(customDriveMatcher.press('shift+delete', 0)).toEqual({ action: 'drive.trash' });
    expect(customDriveMatcher.press('delete', 10)).toBeNull();
    expect(customDriveMatcher.press('backspace', 20)).toBeNull();

    const customNotes = configuredShortcuts({ 'notes.trash': '#' });
    expect(customNotes.find((entry) => entry.id === 'notes.trash')?.fallbackBindings).toBeUndefined();
    const customNotesMatcher = createShortcutMatcher(customNotes, 'Notes');
    expect(customNotesMatcher.press('#', 30)).toEqual({ action: 'notes.trash' });
    expect(customNotesMatcher.press('delete', 40)).toBeNull();
    expect(customNotesMatcher.press('backspace', 50)).toBeNull();
    expect(customNotesMatcher.press('meta+backspace', 60)).toBeNull();

    // Primary-only conflict checks allow rebinding another same-pillar action to a fallback key.
    expect(validateBindings({ 'drive.details': 'backspace' })).toEqual({});
    const driveClaimed = createShortcutMatcher(configuredShortcuts({ 'drive.details': 'backspace' }), 'Drive');
    expect(driveClaimed.press('backspace', 70)).toEqual({ action: 'drive.details' });
    expect(driveClaimed.press('delete', 80)).toEqual({ action: 'drive.trash' });

    expect(validateBindings({ 'notes.new': 'backspace' })).toEqual({});
    const notesClaimed = createShortcutMatcher(configuredShortcuts({ 'notes.new': 'backspace' }), 'Notes');
    expect(notesClaimed.press('backspace', 90)).toEqual({ action: 'notes.new' });
    expect(notesClaimed.press('delete', 100)).toEqual({ action: 'notes.trash' });
    expect(notesClaimed.press('meta+backspace', 110)).toEqual({ action: 'notes.trash' });
  });

  it('includes drive.trash and notes.trash in the ? card, blocks them via destructiveShortcutActions, and blocks meta+backspace in text fields', () => {
    expect(destructiveShortcutActions.has('drive.trash')).toBe(true);
    expect(destructiveShortcutActions.has('notes.trash')).toBe(true);

    const driveGroups = contextualShortcutGroups(shortcuts, 'Drive');
    expect(driveGroups[0]!.entries.filter((e) => e.id === 'drive.trash')).toHaveLength(1);
    expect(driveGroups[0]!.entries.find((e) => e.id === 'drive.trash')?.binding).toBe('delete');
    const notesGroups = contextualShortcutGroups(shortcuts, 'Notes');
    expect(notesGroups[0]!.entries.filter((e) => e.id === 'notes.trash')).toHaveLength(1);
    expect(notesGroups[0]!.entries.find((e) => e.id === 'notes.trash')?.binding).toBe('delete');

    const coordinator = createShortcutCoordinator();
    const fired: ShortcutActionId[] = [];
    const guard = { blockedActions: destructiveShortcutActions };

    const unregDrive = coordinator.register({
      order: 1,
      definitions: shortcuts,
      activePillar: 'Drive',
      onAction: (action) => fired.push(action),
    });
    expect(coordinator.dispatch('delete', 0, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('backspace', 10, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('delete', 20, 'none')).toBe(true);
    expect(coordinator.dispatch('backspace', 30, 'none')).toBe(true);
    expect(fired).toEqual(['drive.trash', 'drive.trash']);
    unregDrive();

    fired.length = 0;
    const unregNotes = coordinator.register({
      order: 2,
      definitions: shortcuts,
      activePillar: 'Notes',
      onAction: (action) => fired.push(action),
    });
    // Even with the Meta modifier, notes.trash stays blocked inside text-entry targets.
    expect(coordinator.dispatch('meta+backspace', 40, 'text')).toBe(false);
    expect(coordinator.dispatch('delete', 50, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('backspace', 60, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('meta+backspace', 70, 'none', undefined, guard)).toBe(false);
    expect(coordinator.dispatch('delete', 80, 'none')).toBe(true);
    expect(coordinator.dispatch('backspace', 90, 'none')).toBe(true);
    expect(coordinator.dispatch('meta+backspace', 100, 'none')).toBe(true);
    expect(fired).toEqual(['notes.trash', 'notes.trash', 'notes.trash']);
    unregNotes();

    // Custom override for notes.trash stays blocked by destructiveShortcutActions while ? is open.
    fired.length = 0;
    const unregCustomNotes = coordinator.register({
      order: 3,
      definitions: configuredShortcuts({ 'notes.trash': '#' }),
      activePillar: 'Notes',
      onAction: (action) => fired.push(action),
    });
    expect(coordinator.dispatch('#', 110, 'none', undefined, guard)).toBe(false);
    expect(fired).toEqual([]);
    unregCustomNotes();
  });

  it('registers mail.views as customizable l in Email scope without conflicts', () => {
    const def = shortcuts.find((entry) => entry.id === 'mail.views');
    expect(def).toMatchObject({
      id: 'mail.views',
      scope: 'Email',
      binding: 'l',
    });
    expect(validateBindings({})).toEqual({});

    const emailMatcher = createShortcutMatcher(shortcuts, 'Email');
    expect(emailMatcher.press('l', 0)).toEqual({ action: 'mail.views' });

    const driveMatcher = createShortcutMatcher(shortcuts, 'Drive');
    expect(driveMatcher.press('l', 0)).toBeNull();

    const customEmailMatcher = createShortcutMatcher(configuredShortcuts({ 'mail.views': 'g v' }), 'Email');
    expect(customEmailMatcher.press('l', 0)).toBeNull();
    expect(customEmailMatcher.press('g', 10)).toEqual({ pending: true });
    expect(customEmailMatcher.press('v', 100)).toEqual({ action: 'mail.views' });
  });

  it('removes shell.toggleRail and gracefully ignores legacy saved shell.toggleRail overrides', () => {
    expect(shortcuts.some((entry) => (entry.id as string) === 'shell.toggleRail')).toBe(false);
    expect(createShortcutMatcher(shortcuts).press('\\', 0)).toBeNull();
    // Backslash is now free to assign to another shortcut without conflict.
    expect(validateBindings({ 'shell.toggleSidebar': '\\' })).toEqual({});

    const rawOverrides: Record<string, string> = {
      'shell.toggleRail': 'alt+r',
      'nav.notes': 'g n',
    };
    const normalized = normalizeShortcutOverrides(rawOverrides);
    expect(normalized).toEqual({ 'nav.notes': 'g n' });
    expect(rawOverrides).toEqual({ 'shell.toggleRail': 'alt+r', 'nav.notes': 'g n' });

    // Legacy saved shell.toggleRail overrides never produce a ghost shortcut or conflict with active shortcuts.
    const definitions = configuredShortcuts({
      'shell.toggleRail': 'alt+r',
      'shell.toggleSidebar': 'alt+r',
    });
    expect(definitions.some((entry) => (entry.id as string) === 'shell.toggleRail')).toBe(false);
    expect(definitions.find((entry) => entry.id === 'shell.toggleSidebar')?.binding).toBe('alt+r');
    expect(createShortcutMatcher(definitions).press('alt+r', 0)).toEqual({ action: 'shell.toggleSidebar' });

    const mutable: Record<string, string> = { 'shell.toggleRail': 'alt+r', 'nav.email': 'g m' };
    deleteLegacyShortcutAliases(mutable, 'shell.toggleSidebar');
    expect(mutable).toEqual({ 'nav.email': 'g m' });
  });
});
