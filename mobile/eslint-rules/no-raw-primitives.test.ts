/** @jest-environment node */
import { Linter } from 'eslint';

import noRawPrimitivesRule from './no-raw-primitives';

function lintCode(code: string, filename: string, cwd = '/repo/mobile') {
  const linter = new Linter({ cwd });
  return linter.verify(
    code,
    [
      {
        files: ['**/*.{js,jsx,ts,tsx}'],
        languageOptions: {
          ecmaVersion: 2022,
          sourceType: 'module',
          parserOptions: {
            ecmaFeatures: { jsx: true },
          },
        },
        plugins: {
          outpost: {
            rules: {
              'no-raw-primitives': noRawPrimitivesRule,
            },
          },
        },
        rules: {
          'outpost/no-raw-primitives': 'error',
        },
      },
    ],
    { filename },
  );
}

describe('outpost/no-raw-primitives ESLint rule (ADR-0038 / #1223)', () => {
  describe('direct Modal imports from react-native', () => {
    it('rejects Modal imports, aliased imports, re-exports, namespace reads/destructuring, deep imports, and require() outside the allowlist', () => {
      const filename = '/repo/mobile/src/screens/example/ExampleScreen.tsx';

      const directImport = lintCode(
        `import { Modal, View } from 'react-native'; export const X = () => <Modal><View /></Modal>;`,
        filename,
      );
      expect(directImport).toHaveLength(1);
      expect(directImport[0]?.ruleId).toBe('outpost/no-raw-primitives');
      expect(directImport[0]?.messageId).toBe('disallowModal');
      expect(directImport[0]?.message).toContain('WritableCalendarPickerSheet');
      expect(directImport[0]?.message).toContain('WritableAddressBookPickerSheet');

      const aliasedImport = lintCode(
        `import { Modal as RNModal } from 'react-native'; export const X = () => <RNModal />;`,
        filename,
      );
      expect(aliasedImport).toHaveLength(1);
      expect(aliasedImport[0]?.messageId).toBe('disallowModal');

      const namespaceUse = lintCode(
        `import * as RN from 'react-native'; export const X = () => <RN.Modal />;`,
        filename,
      );
      expect(namespaceUse).toHaveLength(1);
      expect(namespaceUse[0]?.messageId).toBe('disallowModal');

      const namespaceDestructure = lintCode(
        `import * as RN from 'react-native'; const { Modal } = RN; export const X = () => <Modal />;`,
        filename,
      );
      expect(namespaceDestructure).toHaveLength(1);
      expect(namespaceDestructure[0]?.messageId).toBe('disallowModal');

      const deepImport = lintCode(
        `import Modal from 'react-native/Libraries/Modal/Modal'; export const X = () => <Modal />;`,
        filename,
      );
      expect(deepImport).toHaveLength(1);
      expect(deepImport[0]?.messageId).toBe('disallowModal');

      const deepRequire = lintCode(
        `const Modal = require('react-native/Libraries/Modal/Modal'); export const X = Modal;`,
        filename,
      );
      expect(deepRequire).toHaveLength(1);
      expect(deepRequire[0]?.messageId).toBe('disallowModal');

      const requireUse = lintCode(
        `const { Modal } = require('react-native'); export const X = Modal;`,
        filename,
      );
      expect(requireUse).toHaveLength(1);
      expect(requireUse[0]?.messageId).toBe('disallowModal');

      const reexport = lintCode(
        `export { Modal } from 'react-native';`,
        filename,
      );
      expect(reexport).toHaveLength(1);
      expect(reexport[0]?.messageId).toBe('disallowModal');

      // Windows backslash path outside allowlist must also fail (proving path normalization runs).
      const windowsDisallowed = lintCode(
        `import { Modal } from 'react-native'; export const X = () => <Modal />;`,
        'C:\\repo\\mobile\\src\\screens\\example\\ExampleScreen.tsx',
      );
      expect(windowsDisallowed).toHaveLength(1);
      expect(windowsDisallowed[0]?.messageId).toBe('disallowModal');
    });

    it('allows Modal in every explicitly documented ADR-0038 allowlisted host file and resolves nested cwd paths accurately', () => {
      const allowlistedFiles = [
        '/repo/mobile/src/surfaces/SwipeDismissSheet.tsx',
        '/repo/mobile/src/screens/contacts/ContactPhotoCropModal.tsx',
        '/repo/mobile/src/screens/drive/previews/PreviewFrame.tsx',
        '/repo/mobile/src/screens/drive/preview-host.tsx',
        '/repo/mobile/src/mail/MailHtmlReader.tsx',
        '/repo/mobile/src/tags/TagPicker.tsx',
        // Windows path separator normalization check
        'C:\\repo\\mobile\\src\\surfaces\\SwipeDismissSheet.tsx',
      ];

      for (const file of allowlistedFiles) {
        const messages = lintCode(
          `import { Modal } from 'react-native'; export const X = () => <Modal />;`,
          file,
        );
        expect(messages).toEqual([]);
      }

      // Checkout nested inside a parent directory containing `mobile/src/` resolves against cwd cleanly.
      const nestedAllowed = lintCode(
        `import { Modal } from 'react-native'; export const X = () => <Modal />;`,
        '/work/mobile/src/checkouts/outpost/mobile/src/surfaces/SwipeDismissSheet.tsx',
        '/work/mobile/src/checkouts/outpost/mobile',
      );
      expect(nestedAllowed).toEqual([]);

      const nestedDisallowed = lintCode(
        `import { Modal } from 'react-native'; export const X = () => <Modal />;`,
        '/work/mobile/src/checkouts/outpost/mobile/src/screens/foo/FooScreen.tsx',
        '/work/mobile/src/checkouts/outpost/mobile',
      );
      expect(nestedDisallowed).toHaveLength(1);
      expect(nestedDisallowed[0]?.messageId).toBe('disallowModal');
    });

    it('does not flag unrelated Modal imports from third-party or local modules', () => {
      const messages = lintCode(
        `import { Modal } from './local-helper'; export const X = () => <Modal />;`,
        '/repo/mobile/src/screens/example/ExampleScreen.tsx',
      );
      expect(messages).toEqual([]);
    });
  });

  describe('ActionSheetIOS from react-native', () => {
    it('bans ActionSheetIOS everywhere (imports, namespace access/destructuring, deep imports, and require)', () => {
      const files = [
        '/repo/mobile/src/screens/example/ExampleScreen.tsx',
        '/repo/mobile/src/surfaces/SwipeDismissSheet.tsx',
      ];
      for (const filename of files) {
        const direct = lintCode(
          `import { ActionSheetIOS } from 'react-native'; export const f = () => ActionSheetIOS.showActionSheetWithOptions({}, () => {});`,
          filename,
        );
        expect(direct).toHaveLength(1);
        expect(direct[0]?.messageId).toBe('disallowActionSheetIOS');

        const ns = lintCode(
          `import * as RN from 'react-native'; export const f = () => RN.ActionSheetIOS.showActionSheetWithOptions({}, () => {});`,
          filename,
        );
        expect(ns).toHaveLength(1);
        expect(ns[0]?.messageId).toBe('disallowActionSheetIOS');

        const nsDestructure = lintCode(
          `import * as RN from 'react-native'; const { ActionSheetIOS } = RN; export const f = ActionSheetIOS;`,
          filename,
        );
        expect(nsDestructure).toHaveLength(1);
        expect(nsDestructure[0]?.messageId).toBe('disallowActionSheetIOS');

        const deep = lintCode(
          `import ActionSheetIOS from 'react-native/Libraries/ActionSheetIOS/ActionSheetIOS'; export const f = ActionSheetIOS;`,
          filename,
        );
        expect(deep).toHaveLength(1);
        expect(deep[0]?.messageId).toBe('disallowActionSheetIOS');

        const cjs = lintCode(
          `const { ActionSheetIOS } = require('react-native'); export const f = ActionSheetIOS;`,
          filename,
        );
        expect(cjs).toHaveLength(1);
        expect(cjs[0]?.messageId).toBe('disallowActionSheetIOS');
      }
    });
  });

  describe('raw Alert.alert calls', () => {
    it('rejects direct, aliased, optional-chained, namespace, destructured, callback-passed, and deep-imported Alert.alert outside the allowlist', () => {
      const filename = '/repo/mobile/src/screens/settings/StorageScreen.tsx';

      const direct = lintCode(
        `import { Alert } from 'react-native'; export function confirm() { Alert.alert('Delete?'); }`,
        filename,
      );
      expect(direct).toHaveLength(1);
      expect(direct[0]?.messageId).toBe('disallowAlert');

      const aliased = lintCode(
        `import { Alert as RNAlert } from 'react-native'; export function confirm() { RNAlert.alert('Delete?'); }`,
        filename,
      );
      expect(aliased).toHaveLength(1);
      expect(aliased[0]?.messageId).toBe('disallowAlert');

      const destructured = lintCode(
        `import { Alert } from 'react-native'; const { alert } = Alert; export function confirm() { alert('Delete?'); }`,
        filename,
      );
      expect(destructured).toHaveLength(1);
      expect(destructured[0]?.messageId).toBe('disallowAlert');

      const assigned = lintCode(
        `import { Alert } from 'react-native'; const showAlert = Alert.alert; export function confirm() { showAlert('Delete?'); }`,
        filename,
      );
      expect(assigned).toHaveLength(1);
      expect(assigned[0]?.messageId).toBe('disallowAlert');

      const optionalChain = lintCode(
        `import { Alert } from 'react-native'; export function confirm() { Alert?.alert('Delete?'); }`,
        filename,
      );
      expect(optionalChain).toHaveLength(1);
      expect(optionalChain[0]?.messageId).toBe('disallowAlert');

      const namespace = lintCode(
        `import * as RN from 'react-native'; export function confirm() { RN.Alert.alert('Delete?'); }`,
        filename,
      );
      expect(namespace).toHaveLength(1);
      expect(namespace[0]?.messageId).toBe('disallowAlert');

      const namespaceDestructure = lintCode(
        `import * as RN from 'react-native'; const { Alert: RNAlert } = RN; export function confirm() { RNAlert.alert('Delete?'); }`,
        filename,
      );
      expect(namespaceDestructure).toHaveLength(1);
      expect(namespaceDestructure[0]?.messageId).toBe('disallowAlert');

      const deepImport = lintCode(
        `import Alert from 'react-native/Libraries/Alert/Alert'; export const f = Alert;`,
        filename,
      );
      expect(deepImport).toHaveLength(1);
      expect(deepImport[0]?.messageId).toBe('disallowAlert');

      const cjs = lintCode(
        `const { Alert } = require('react-native'); export function confirm() { Alert.alert('Delete?'); }`,
        filename,
      );
      expect(cjs).toHaveLength(1);
      expect(cjs[0]?.messageId).toBe('disallowAlert');

      const callbackPass = lintCode(
        `import { Alert } from 'react-native'; export function confirm(run) { run(Alert.alert); }`,
        filename,
      );
      expect(callbackPass).toHaveLength(1);
      expect(callbackPass[0]?.messageId).toBe('disallowAlert');
    });

    it('allows Alert.alert ONLY inside confirmDiscardChanges in SwipeDismissSheet.tsx and in shares/trash-impact.ts', () => {
      const allowedTrashImpact = lintCode(
        `import { Alert } from 'react-native'; export function ask() { Alert.alert('Title', 'Body'); }`,
        '/repo/mobile/src/shares/trash-impact.ts',
      );
      expect(allowedTrashImpact).toEqual([]);

      const allowedConfirmDiscard = lintCode(
        `import { Alert } from 'react-native'; export function confirmDiscardChanges() { return new Promise((resolve) => { Alert.alert('Discard?'); resolve(false); }); }`,
        '/repo/mobile/src/surfaces/SwipeDismissSheet.tsx',
      );
      expect(allowedConfirmDiscard).toEqual([]);

      // Alert.alert in SwipeDismissSheet.tsx OUTSIDE confirmDiscardChanges must fail!
      const disallowedElsewhereInSheet = lintCode(
        `import { Alert } from 'react-native'; export function SwipeDismissSheet() { Alert.alert('Oops'); return null; }`,
        '/repo/mobile/src/surfaces/SwipeDismissSheet.tsx',
      );
      expect(disallowedElsewhereInSheet).toHaveLength(1);
      expect(disallowedElsewhereInSheet[0]?.messageId).toBe('disallowAlert');

      // Other Modal-allowlisted files are NOT automatically allowlisted for Alert.alert.
      const disallowedInModalHost = lintCode(
        `import { Alert } from 'react-native'; export function ask() { Alert.alert('Title'); }`,
        '/repo/mobile/src/tags/TagPicker.tsx',
      );
      expect(disallowedInModalHost).toHaveLength(1);
      expect(disallowedInModalHost[0]?.messageId).toBe('disallowAlert');
    });
  });

  describe('raw desktop surface / useDesktopSurfaceSync boundary (ADR-0035 / ADR-0038)', () => {
    it('rejects desktop-surface-sync imports, useDesktopSurfaceSync calls, theme.surface, desktopSurface, and server preferences .surface reads outside Settings sync', () => {
      const filename = '/repo/mobile/src/screens/notes/NotesScreen.tsx';

      const syncImport = lintCode(
        `import { useDesktopSurfaceSync } from '@/theme/desktop-surface-sync'; export function S() { return useDesktopSurfaceSync().desktopSurface; }`,
        filename,
      );
      expect(syncImport.length).toBeGreaterThanOrEqual(1);
      expect(syncImport.some((m) => m.messageId === 'disallowDesktopSurfaceSync')).toBe(true);

      const relImport = lintCode(
        `import { useDesktopSurfaceSync } from '../../theme/desktop-surface-sync'; export const x = useDesktopSurfaceSync;`,
        filename,
      );
      expect(relImport.some((m) => m.messageId === 'disallowDesktopSurfaceSync')).toBe(true);

      const destructuredThemeSurface = lintCode(
        `import { useTheme } from '@/theme'; export function S() { const { surface } = useTheme(); return surface; }`,
        filename,
      );
      expect(destructuredThemeSurface).toHaveLength(1);
      expect(destructuredThemeSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      const memberThemeSurface = lintCode(
        `import { useTheme } from '@/theme'; export function S() { const { theme } = useTheme(); return theme.surface; }`,
        filename,
      );
      expect(memberThemeSurface).toHaveLength(1);
      expect(memberThemeSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      const directCallSurface = lintCode(
        `import { useTheme } from '@/theme'; export function S() { return useTheme().surface; }`,
        filename,
      );
      expect(directCallSurface).toHaveLength(1);
      expect(directCallSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      // Real runtime escape hatch: reading ServerPreferences.surface from preferences queries / hooks
      const optionalPrefsSurface = lintCode(
        `export function S(preferences) { return preferences?.surface; }`,
        filename,
      );
      expect(optionalPrefsSurface).toHaveLength(1);
      expect(optionalPrefsSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      const externalLookupsPrefsSurface = lintCode(
        `export function S() { return useExternalLookupsState().preferences?.surface; }`,
        filename,
      );
      expect(externalLookupsPrefsSurface).toHaveLength(1);
      expect(externalLookupsPrefsSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      const destructuredPrefsSurface = lintCode(
        `export function S(prefs) { const { surface } = prefs; return surface; }`,
        filename,
      );
      expect(destructuredPrefsSurface).toHaveLength(1);
      expect(destructuredPrefsSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      const destructuredWithFallback = lintCode(
        `export function S(preferences) { const { surface = 'flat' } = preferences ?? {}; return surface; }`,
        filename,
      );
      expect(destructuredWithFallback).toHaveLength(1);
      expect(destructuredWithFallback[0]?.messageId).toBe('disallowRawDesktopSurface');

      const desktopSurfaceProp = lintCode(
        `export function S(prefs) { return prefs.desktopSurface; }`,
        filename,
      );
      expect(desktopSurfaceProp).toHaveLength(1);
      expect(desktopSurfaceProp[0]?.messageId).toBe('disallowRawDesktopSurface');

      const nestedThemeSurface = lintCode(
        `import { useTheme } from '@/theme'; export function S() { const { theme: { surface } } = useTheme(); return surface; }`,
        filename,
      );
      expect(nestedThemeSurface).toHaveLength(1);
      expect(nestedThemeSurface[0]?.messageId).toBe('disallowRawDesktopSurface');

      const exportAllSync = lintCode(
        `export * from '../theme/desktop-surface-sync';`,
        filename,
      );
      expect(exportAllSync).toHaveLength(1);
      expect(exportAllSync[0]?.messageId).toBe('disallowDesktopSurfaceSync');
    });

    it('allows effectiveSurface everywhere, dataset.surface DOM writes, MarkdownEditorSurface adapters, and desktop-surface-sync inside the Settings sync boundary', () => {
      const normalScreen = lintCode(
        `import { useTheme } from '@/theme'; export function S() { const { theme, effectiveSurface } = useTheme(); return effectiveSurface === 'flat' ? theme.colors.bgCanvas : theme.colors.bgSubtle; }`,
        '/repo/mobile/src/screens/notes/NotesScreen.tsx',
      );
      expect(normalScreen).toEqual([]);

      const domDatasetWrite = lintCode(
        `export function applyTokens(root, tokens) { root.dataset.surface = tokens.surfaceStyle; }`,
        '/repo/mobile/src/markdown-editor/MarkdownEditorDom.tsx',
      );
      expect(domDatasetWrite).toEqual([]);

      const markdownAdapter = lintCode(
        `export function make(deps, config) { const { surface } = deps; const { surface: cfgSurface } = config; return [surface, cfgSurface]; }`,
        '/repo/mobile/src/markdown-editor/dom-adapters.ts',
      );
      expect(markdownAdapter).toEqual([]);

      // Even inside dom-adapters.ts, reading prefs.surface is still disallowed!
      const prefsLeakInAdapter = lintCode(
        `export function leak(prefs) { return prefs.surface; }`,
        '/repo/mobile/src/markdown-editor/dom-adapters.ts',
      );
      expect(prefsLeakInAdapter).toHaveLength(1);
      expect(prefsLeakInAdapter[0]?.messageId).toBe('disallowRawDesktopSurface');

      const allowlistedSyncFiles = [
        '/repo/mobile/src/theme/desktop-surface-sync.tsx',
        '/repo/mobile/src/theme/provider.tsx',
        '/repo/mobile/src/core/root-providers.tsx',
        '/repo/mobile/src/screens/settings/AppearanceScreen.tsx',
        '/repo/mobile/src/screens/settings/appearance-sync.ts',
        '/repo/mobile/src/navigation/ShellUserMenu.tsx',
        '/repo/mobile/src/auth/wipe.ts',
      ];
      for (const file of allowlistedSyncFiles) {
        const messages = lintCode(
          `import { useDesktopSurfaceSync } from '../theme/desktop-surface-sync'; export function Sync(prefs) { const { desktopSurface } = useDesktopSurfaceSync(); return prefs.surface ?? desktopSurface; }`,
          file,
        );
        expect(messages).toEqual([]);
      }
    });
  });
});
