import { describe, expect, it } from 'vitest';
import {
  activePillarForPath,
  canPromoteAppEntries,
  isTaskRefQuery,
  matchPromotedAppEntries,
  orderPillarGroups,
  parseSearchQuery,
  resolveSeeAllPillar,
  shouldPromoteTasksGroup,
  shouldQueryPillar,
  type SearchPillar,
} from './search-entries';

describe('search-entries', () => {
  describe('activePillarForPath', () => {
    it('maps pillar paths and subpaths to their SearchPillar', () => {
      expect(activePillarForPath('/mail')).toBe('mail');
      expect(activePillarForPath('/mail/thread/1')).toBe('mail');
      expect(activePillarForPath('/drive')).toBe('drive');
      expect(activePillarForPath('/notes/itm_123')).toBe('notes');
      expect(activePillarForPath('/calendar')).toBe('calendar');
      expect(activePillarForPath('/contacts')).toBe('contacts');
      expect(activePillarForPath('/tasks')).toBe('tasks');
      expect(activePillarForPath('/tasks/T-12')).toBe('tasks');
    });

    it('returns undefined outside the six pillars', () => {
      expect(activePillarForPath('/settings')).toBeUndefined();
      expect(activePillarForPath('/settings/calendar')).toBeUndefined();
      expect(activePillarForPath('/admin')).toBeUndefined();
    });
  });

  describe('parseSearchQuery', () => {
    const allPillars: SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];

    it('parses unscoped queries cleanly', () => {
      expect(parseSearchQuery('  ridgeline ', allPillars)).toEqual({
        term: 'ridgeline ',
        commandsOnly: false,
        createMode: false,
        typedPillar: undefined,
        autoScope: undefined,
        effectiveScope: undefined,
        scopeSource: undefined,
        allowedPillars: undefined,
        operators: [],
        q: 'ridgeline',
      });
    });

    it('detects > command mode and ignores scope while in command mode', () => {
      expect(parseSearchQuery(' > today ', allPillars, 'mail')).toEqual({
        term: '> today ',
        commandsOnly: true,
        createMode: false,
        typedPillar: undefined,
        autoScope: undefined,
        effectiveScope: undefined,
        scopeSource: undefined,
        allowedPillars: undefined,
        operators: [],
        q: 'today',
      });
    });

    it('detects create: at position 0, suppresses search/scoping, and treats mid-query create: as normal search', () => {
      const createParsed = parseSearchQuery('  Create:note Q3 roadmap ', allPillars, 'drive');
      expect(createParsed).toEqual({
        term: 'Create:note Q3 roadmap ',
        commandsOnly: false,
        createMode: true,
        typedPillar: undefined,
        autoScope: undefined,
        effectiveScope: undefined,
        scopeSource: undefined,
        allowedPillars: undefined,
        operators: [],
        q: 'note Q3 roadmap',
      });
      expect(allPillars.some((p) => shouldQueryPillar(createParsed, p, allPillars))).toBe(false);
      expect(resolveSeeAllPillar(createParsed, 'drive', allPillars)).toBeUndefined();

      // `>` command mode takes precedence over `create:`.
      const commandCreate = parseSearchQuery('> create:note', allPillars);
      expect(commandCreate.commandsOnly).toBe(true);
      expect(commandCreate.createMode).toBe(false);

      // Mid-query `create:` is a normal search, never createMode.
      const midQuery = parseSearchQuery('foo create:note', allPillars);
      expect(midQuery.createMode).toBe(false);
      expect(midQuery.q).toBe('foo create:note');
      expect(allPillars.filter((p) => shouldQueryPillar(midQuery, p, allPillars))).toEqual(allPillars);
      expect(resolveSeeAllPillar(midQuery, 'notes', allPillars)).toBe('notes');
    });

    it('detects typed pillar prefixes case-insensitively and only when enabled', () => {
      expect(parseSearchQuery('Drive: file contents', allPillars)).toEqual({
        term: 'Drive: file contents',
        commandsOnly: false,
        createMode: false,
        typedPillar: 'drive',
        autoScope: undefined,
        effectiveScope: 'drive',
        scopeSource: 'typed',
        allowedPillars: ['drive'],
        operators: [],
        q: 'file contents',
      });
      expect(parseSearchQuery('mail:permit', ['drive', 'notes'])).toEqual({
        term: 'mail:permit',
        commandsOnly: false,
        createMode: false,
        typedPillar: undefined,
        autoScope: undefined,
        effectiveScope: undefined,
        scopeSource: undefined,
        allowedPillars: undefined,
        operators: [],
        q: 'mail:permit',
      });
    });

    it('prefers typed pillar prefix over chip scope', () => {
      expect(parseSearchQuery('notes: roadmap', allPillars, 'mail')).toEqual({
        term: 'notes: roadmap',
        commandsOnly: false,
        createMode: false,
        typedPillar: 'notes',
        autoScope: undefined,
        effectiveScope: 'notes',
        scopeSource: 'typed',
        allowedPillars: ['notes'],
        operators: [],
        q: 'roadmap',
      });
    });

    it('auto-scopes pillar-specific operators and transitions cleanly across scope chips', () => {
      // Mail-specific operator auto-scopes when unscoped.
      const mailAuto = parseSearchQuery('from:samira permit', allPillars);
      expect(mailAuto.autoScope).toBe('mail');
      expect(mailAuto.effectiveScope).toBe('mail');
      expect(mailAuto.scopeSource).toBe('auto');
      expect(mailAuto.allowedPillars).toEqual(['mail']);
      expect(resolveSeeAllPillar(mailAuto, 'drive', allPillars)).toBe('mail');

      // Drive-specific operator auto-scopes when unscoped.
      const driveAuto = parseSearchQuery('type:pdf quarterly', allPillars);
      expect(driveAuto.autoScope).toBe('drive');
      expect(driveAuto.effectiveScope).toBe('drive');
      expect(driveAuto.scopeSource).toBe('auto');
      expect(resolveSeeAllPillar(driveAuto, 'mail', allPillars)).toBe('drive');

      // Manual chip scope takes precedence over autoScope, and clearing returns to autoScope.
      const manualOverride = parseSearchQuery('from:samira', allPillars, 'drive');
      expect(manualOverride.effectiveScope).toBe('drive');
      expect(manualOverride.scopeSource).toBe('manual');
      expect(manualOverride.autoScope).toBe('mail');

      // Removing the operator returns unscoped.
      const clearedOp = parseSearchQuery('permit', allPillars);
      expect(clearedOp.effectiveScope).toBeUndefined();
      expect(clearedOp.scopeSource).toBeUndefined();
    });

    it('queries only matching pillars via shouldQueryPillar for exclusive and shared operators', () => {
      const mailOnly = parseSearchQuery('has:attachment', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(mailOnly, p, allPillars))).toEqual(['mail']);

      const driveOnly = parseSearchQuery('ext:pdf', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(driveOnly, p, allPillars))).toEqual(['drive']);

      const trashShared = parseSearchQuery('in:trash invoice', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(trashShared, p, allPillars))).toEqual(['mail', 'tasks', 'drive']);

      const tagShared = parseSearchQuery('tag:alpha', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(tagShared, p, allPillars))).toEqual(['tasks', 'drive', 'notes']);

      const hashTagShared = parseSearchQuery('#project -#archive', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(hashTagShared, p, allPillars))).toEqual(['tasks', 'drive', 'notes']);

      const numericHash = parseSearchQuery('#828', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(numericHash, p, allPillars))).toEqual(allPillars);

      const quotedHash = parseSearchQuery('"#project"', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(quotedHash, p, allPillars))).toEqual(allPillars);

      const tasksOnly = parseSearchQuery('priority:high', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(tasksOnly, p, allPillars))).toEqual(['tasks']);

      const folderShared = parseSearchQuery('folder:Reports', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(folderShared, p, allPillars))).toEqual(['mail', 'drive', 'notes']);

      const plain = parseSearchQuery('beacon', allPillars);
      expect(allPillars.filter((p) => shouldQueryPillar(plain, p, allPillars))).toEqual(allPillars);
    });
  });

  describe('orderPillarGroups', () => {
    const groups: { pillar: SearchPillar; title: string }[] = [
      { pillar: 'mail', title: 'Email' },
      { pillar: 'notes', title: 'Notes' },
      { pillar: 'drive', title: 'Drive' },
      { pillar: 'contacts', title: 'Contacts' },
      { pillar: 'calendar', title: 'Calendar' },
      { pillar: 'tasks', title: 'Tasks' },
    ];

    it('pins the active pillar first while preserving relative order of the rest', () => {
      expect(orderPillarGroups(groups, 'drive').map((g) => g.pillar)).toEqual([
        'drive', 'mail', 'notes', 'contacts', 'calendar', 'tasks',
      ]);
      expect(orderPillarGroups(groups, 'calendar').map((g) => g.pillar)).toEqual([
        'calendar', 'mail', 'notes', 'drive', 'contacts', 'tasks',
      ]);
      expect(orderPillarGroups(groups, 'contacts').map((g) => g.pillar)).toEqual([
        'contacts', 'mail', 'notes', 'drive', 'calendar', 'tasks',
      ]);
      expect(orderPillarGroups(groups, 'tasks').map((g) => g.pillar)).toEqual([
        'tasks', 'mail', 'notes', 'drive', 'contacts', 'calendar',
      ]);
    });

    it('keeps default order with Tasks last when there is no active pillar', () => {
      expect(orderPillarGroups(groups, undefined).map((g) => g.pillar)).toEqual([
        'mail', 'notes', 'drive', 'contacts', 'calendar', 'tasks',
      ]);
    });
  });

  describe('resolveSeeAllPillar', () => {
    const allPillars: SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];

    it('returns the active pillar when typing an unscoped query inside a pillar', () => {
      const parsed = parseSearchQuery('quarterly', allPillars);
      expect(resolveSeeAllPillar(parsed, 'drive', allPillars)).toBe('drive');
    });

    it('prefers effective scope (chip or typed prefix) over the active pillar', () => {
      const scopedByChip = parseSearchQuery('roadmap', allPillars, 'notes');
      expect(resolveSeeAllPillar(scopedByChip, 'drive', allPillars)).toBe('notes');

      const scopedByPrefix = parseSearchQuery('contacts: ridge', allPillars, 'mail');
      expect(resolveSeeAllPillar(scopedByPrefix, 'mail', allPillars)).toBe('contacts');

      const tasksPrefix = parseSearchQuery('Tasks: 12', allPillars, 'drive');
      expect(tasksPrefix.typedPillar).toBe('tasks');
      expect(tasksPrefix.effectiveScope).toBe('tasks');
      expect(tasksPrefix.scopeSource).toBe('typed');
      expect(tasksPrefix.q).toBe('12');
      expect(resolveSeeAllPillar(tasksPrefix, 'drive', allPillars)).toBe('tasks');
    });

    it('does not promote an active pillar excluded by a shared operator', () => {
      const tagQuery = parseSearchQuery('tag:alpha', allPillars);
      expect(resolveSeeAllPillar(tagQuery, 'mail', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(tagQuery, 'drive', allPillars)).toBe('drive');
      expect(resolveSeeAllPillar(tagQuery, 'notes', allPillars)).toBe('notes');

      const hashQuery = parseSearchQuery('#project', allPillars);
      expect(resolveSeeAllPillar(hashQuery, 'calendar', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(hashQuery, 'drive', allPillars)).toBe('drive');
    });

    it('suppresses non-Tasks See all promotion for unscoped T-<digits> queries while keeping explicit scopes', () => {
      expect(resolveSeeAllPillar(parseSearchQuery('T-0', allPillars), 'drive', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('T-01', allPillars), 'drive', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('drive: T-0', allPillars), 'drive', allPillars)).toBe('drive');
      expect(resolveSeeAllPillar(parseSearchQuery('T-0', allPillars, 'drive'), 'drive', allPillars)).toBe('drive');
    });

    it('returns undefined when query is empty, in command mode, outside a pillar, or pillar disabled', () => {
      expect(resolveSeeAllPillar(parseSearchQuery('', allPillars, 'drive'), 'drive', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('> sidebar', allPillars, 'drive'), 'drive', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('ridgeline', allPillars), undefined, allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('permit', ['drive', 'notes']), 'mail', ['drive', 'notes'])).toBeUndefined();
    });
  });

  describe('isTaskRefQuery and shouldPromoteTasksGroup', () => {
    const allPillars: SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];

    it('matches explicit T-<digits> refs including zero-leading partials', () => {
      for (const raw of ['T-0', 't-00', 'T-1', 't-01', 'T-0007', 'T-100', ' T-04 ']) {
        expect(isTaskRefQuery(raw)).toBe(true);
      }
      for (const raw of ['', 'T-', 'T-1a', '12', 'T-1 plumber', 'tasks']) {
        expect(isTaskRefQuery(raw)).toBe(false);
      }
    });

    it('promotes Tasks group for unscoped T-<digits> even without a pinned task hit', () => {
      expect(shouldPromoteTasksGroup(parseSearchQuery('T-0', allPillars), false)).toBe(true);
      expect(shouldPromoteTasksGroup(parseSearchQuery('t-00', allPillars), false)).toBe(true);
      expect(shouldPromoteTasksGroup(parseSearchQuery('T-1', allPillars), false)).toBe(true);
      expect(shouldPromoteTasksGroup(parseSearchQuery('retreat', allPillars), true)).toBe(true);

      // Scoped, command, create, and plain non-ref queries do not override scope.
      expect(shouldPromoteTasksGroup(parseSearchQuery('drive: T-0', allPillars), false)).toBe(false);
      expect(shouldPromoteTasksGroup(parseSearchQuery('T-0', allPillars, 'drive'), false)).toBe(false);
      expect(shouldPromoteTasksGroup(parseSearchQuery('>T-0', allPillars), false)).toBe(false);
      expect(shouldPromoteTasksGroup(parseSearchQuery('create:T-0', allPillars), false)).toBe(false);
      expect(shouldPromoteTasksGroup(parseSearchQuery('retreat', allPillars), false)).toBe(false);
    });
  });

  describe('Spotlight app launcher promotion', () => {
    const allPillars: SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];
    const entries = [
      { id: '/mail', label: 'Mail', appPrefixes: ['mail', 'email'] },
      { id: '/calendar', label: 'Calendar', appPrefixes: ['calendar'] },
      { id: '/contacts', label: 'Contacts', appPrefixes: ['contacts'] },
      { id: '/tasks', label: 'Tasks', appPrefixes: ['tasks'] },
      { id: '/drive', label: 'Drive', appPrefixes: ['drive'] },
      { id: '/notes', label: 'Notes', appPrefixes: ['notes'] },
      { id: 'settings', label: 'User Settings', appPrefixes: ['user settings', 'settings'] },
      { id: 'settings-calendar', label: 'Settings: Calendar' },
      { id: 'settings-control-dav', label: 'Use on other devices' },
      { id: 'admin', label: 'Admin', appPrefixes: ['admin'] },
    ];

    const promotedIds = (raw: string, scope?: SearchPillar, list = entries) =>
      matchPromotedAppEntries(parseSearchQuery(raw, allPillars, scope), list).map((e) => e.id);

    it('promotes matching top-level App destinations strictly by prefix (2+ chars)', () => {
      expect(promotedIds('ma')).toEqual(['/mail']);
      expect(promotedIds('mail')).toEqual(['/mail']);
      expect(promotedIds('em')).toEqual(['/mail']);
      expect(promotedIds('Email')).toEqual(['/mail']);
      expect(promotedIds('ca')).toEqual(['/calendar']);
      expect(promotedIds('cal')).toEqual(['/calendar']);
      expect(promotedIds('Calendar')).toEqual(['/calendar']);
      expect(promotedIds('co')).toEqual(['/contacts']);
      expect(promotedIds('ta')).toEqual(['/tasks']);
      expect(promotedIds('dr')).toEqual(['/drive']);
      expect(promotedIds('no')).toEqual(['/notes']);
      expect(promotedIds('se')).toEqual(['settings']);
      expect(promotedIds('settings')).toEqual(['settings']);
      expect(promotedIds('us')).toEqual(['settings']);
      expect(promotedIds('user settings')).toEqual(['settings']);
      expect(promotedIds('ad')).toEqual(['admin']);
      expect(promotedIds('admin')).toEqual(['admin']);

      // Non-admin list omits Admin.
      const nonAdminEntries = entries.filter((e) => e.id !== 'admin');
      expect(promotedIds('admin', undefined, nonAdminEntries)).toEqual([]);
    });

    it('never promotes on 1 char, reverse prefixes, generic keywords, deeper settings, operators, commands, scopes, or T- refs', () => {
      for (const raw of [
        'm', 'c', 'd', 's',
        'caldav', 'calendar sync', 'mailing', 'driver', 'administrator', 'settings: calendar',
        'schedule', 'files', 'docs', 'people', 'todo',
        'T-', 'T-0', 'T-1', 'T-04',
        '>mail', 'create:note', 'mail:cal', 'tag:mail', 'from:mail', 'in:trash mail', 'is:un',
      ]) {
        expect(promotedIds(raw), `query ${JSON.stringify(raw)}`).toEqual([]);
      }
      // Scoped by chip never promotes apps.
      expect(promotedIds('cal', 'drive')).toEqual([]);
      expect(canPromoteAppEntries(parseSearchQuery('cal', allPillars, 'drive'))).toBe(false);
    });
  });
});
