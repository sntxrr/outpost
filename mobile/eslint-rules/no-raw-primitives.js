'use strict';

/**
 * Explicit ADR-0038 file allowlist for direct `Modal` imports from `react-native`.
 * Every other screen/component MUST compose `SwipeDismissSheet`, `ActionSheet`,
 * `ConfirmSheet`, `ConflictCompareSheet`, `AsyncImportSheet`,
 * `WritableCalendarPickerSheet`, or `WritableAddressBookPickerSheet`.
 */
const MODAL_ALLOWLIST = new Set([
  'src/surfaces/SwipeDismissSheet.tsx',
  'src/screens/contacts/ContactPhotoCropModal.tsx',
  'src/screens/drive/previews/PreviewFrame.tsx',
  'src/screens/drive/preview-host.tsx',
  'src/mail/MailHtmlReader.tsx',
  'src/tags/TagPicker.tsx',
]);

/**
 * Explicit ADR-0038 file allowlist for `ActionSheetIOS` from `react-native`.
 * Intentionally empty: all action menus must use shared `ActionSheet`.
 */
const ACTION_SHEET_IOS_ALLOWLIST = new Set();

/**
 * Explicit ADR-0038 file-wide allowlist for raw `Alert.alert` calls.
 * Screens must use shared `ConfirmSheet` or `confirmDiscardChanges`.
 */
const ALERT_FILE_ALLOWLIST = new Set([
  'src/shares/trash-impact.ts', // headless/legacy confirmTrashImpactWarning() fallback
]);

/**
 * Explicit ADR-0038 function-scoped allowlist for raw `Alert.alert` calls.
 * Inside `SwipeDismissSheet.tsx`, ONLY `confirmDiscardChanges` may call `Alert.alert`.
 */
const ALERT_FUNCTION_ALLOWLIST = new Map([
  ['src/surfaces/SwipeDismissSheet.tsx', new Set(['confirmDiscardChanges'])],
]);

/**
 * Explicit ADR-0035 / ADR-0038 file allowlist for raw desktop `surface` /
 * `useDesktopSurfaceSync` / `desktopSurface` access (Settings sync boundary only).
 * All UI screens and components must consume `effectiveSurface` (`'phone' | 'flat'`).
 */
const DESKTOP_SURFACE_ALLOWLIST = new Set([
  'src/theme/desktop-surface-sync.tsx',
  'src/theme/provider.tsx',
  'src/core/root-providers.tsx',
  'src/screens/settings/AppearanceScreen.tsx',
  'src/screens/settings/appearance-sync.ts',
  'src/navigation/ShellUserMenu.tsx',
  'src/auth/wipe.ts',
]);

/**
 * Non-desktop-surface `MarkdownEditorSurface` destructuring sites inside
 * `src/markdown-editor/dom-adapters.ts` (`const { surface } = deps` / `config`).
 */
const MARKDOWN_SURFACE_DESTRUCTURE_ALLOWLIST = new Map([
  ['src/markdown-editor/dom-adapters.ts', new Set(['deps', 'config'])],
]);

const DESKTOP_SURFACE_SYNC_EXPORTS = new Set([
  'useDesktopSurfaceSync',
  'DesktopSurfaceSyncProvider',
]);

const DESKTOP_SURFACE_SYNC_PATH_RE = /(?:^|\/)desktop-surface-sync(?:\.[cm]?[jt]sx?)?$/;
const RN_DEEP_LIBRARY_RE = /^react-native\/Libraries\/(Modal|ActionSheetIOS|Alert)(?:\/|$)/;

function stripLeadingMobile(rel) {
  if (rel.startsWith('mobile/src/') || rel.startsWith('mobile/app/')) {
    return rel.slice('mobile/'.length);
  }
  return rel;
}

function normalizeMobileRelativePath(filename, cwd) {
  if (!filename || typeof filename !== 'string') {
    return '';
  }
  const slashFilename = filename.replace(/\\/g, '/');

  // Prefer resolving against ESLint's cwd first so nested checkouts under a
  // directory whose path happens to contain `mobile/src/` stay accurate.
  if (cwd && typeof cwd === 'string') {
    const slashCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (slashCwd && slashFilename.startsWith(`${slashCwd}/`)) {
      const rel = stripLeadingMobile(slashFilename.slice(slashCwd.length + 1));
      if (rel.startsWith('src/') || rel.startsWith('app/')) {
        return rel;
      }
    }
  }

  // Direct relative path (`src/...` or `./src/...` or `mobile/src/...`).
  const directRel = stripLeadingMobile(slashFilename.replace(/^\.\//, ''));
  if (directRel.startsWith('src/') || directRel.startsWith('app/')) {
    return directRel;
  }

  // Fallback: match the LAST `/mobile/(src|app)/...` segment.
  const lastMobileMatch = slashFilename.match(/^(?:.*\/)?mobile\/((?:src|app)\/.+)$/);
  if (lastMobileMatch) {
    return lastMobileMatch[1];
  }

  // Final fallback: match the LAST `/(src|app)/...` segment.
  const lastSrcMatch = slashFilename.match(/^(?:.*\/)?((?:src|app)\/.+)$/);
  return lastSrcMatch ? lastSrcMatch[1] : slashFilename;
}

function unwrapChain(node) {
  if (!node) {
    return null;
  }
  return node.type === 'ChainExpression' ? node.expression : node;
}

function getStaticPropertyName(node, computed) {
  if (!node) {
    return null;
  }
  if (!computed && node.type === 'Identifier') {
    return node.name;
  }
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function getMemberPropertyName(memberNode) {
  return getStaticPropertyName(memberNode.property, memberNode.computed);
}

function getObjectPropertyKeyName(propNode) {
  return getStaticPropertyName(propNode.key, propNode.computed);
}

function getStringLiteralValue(node) {
  if (!node) {
    return null;
  }
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function getRequireSource(node) {
  const expr = unwrapChain(node);
  if (
    !expr ||
    expr.type !== 'CallExpression' ||
    expr.callee.type !== 'Identifier' ||
    expr.callee.name !== 'require' ||
    expr.arguments.length !== 1
  ) {
    return null;
  }
  return getStringLiteralValue(expr.arguments[0]);
}

function isRequireCall(node, expectedSource) {
  const source = getRequireSource(node);
  if (source === null) {
    return false;
  }
  if (typeof expectedSource === 'string') {
    return source === expectedSource;
  }
  if (expectedSource instanceof RegExp) {
    return expectedSource.test(source);
  }
  return false;
}

function isDatasetSurfaceWriteTarget(memberNode) {
  const parent = memberNode.parent;
  if (!parent || parent.type !== 'AssignmentExpression' || parent.left !== memberNode) {
    return false;
  }
  const obj = unwrapChain(memberNode.object);
  return Boolean(obj && obj.type === 'MemberExpression' && getMemberPropertyName(obj) === 'dataset');
}

function isInsideNamedFunction(node, allowedNames) {
  let cur = node ? node.parent : null;
  while (cur) {
    if (cur.type === 'FunctionDeclaration' && cur.id && allowedNames.has(cur.id.name)) {
      return true;
    }
    if (cur.type === 'FunctionExpression' || cur.type === 'ArrowFunctionExpression') {
      if (cur.id && allowedNames.has(cur.id.name)) {
        return true;
      }
      if (
        cur.parent &&
        cur.parent.type === 'VariableDeclarator' &&
        cur.parent.id.type === 'Identifier' &&
        allowedNames.has(cur.parent.id.name)
      ) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Enforces ADR-0038 (Single Shared Primitive Rule) and ADR-0035 (Native Tablet
 * Flat Architectural lock) across `mobile/src/` and `mobile/app/`:
 * - Bans direct `Modal` and `ActionSheetIOS` imports/access/deep-imports from
 *   `react-native` outside the documented host allowlist.
 * - Bans raw `Alert.alert` calls/references/destructuring/deep-imports outside
 *   `SwipeDismissSheet.tsx#confirmDiscardChanges` and `shares/trash-impact.ts`.
 * - Bans raw desktop `surface` / `desktopSurface` reads (including from server
 *   preferences objects like `preferences?.surface`) and `useDesktopSurfaceSync`
 *   imports/calls outside the Settings sync boundary.
 */
const noRawPrimitivesRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Enforce ADR-0038 shared UI primitives and ADR-0035 tablet Flat Architectural surface lock across mobile source files (#1223)',
    },
    schema: [],
    messages: {
      disallowModal:
        'Do not import or use React Native `Modal` directly outside the ADR-0038 allowlist. Compose `SwipeDismissSheet`, `ActionSheet`, `ConfirmSheet`, `AsyncImportSheet`, `WritableCalendarPickerSheet`, or `WritableAddressBookPickerSheet` instead.',
      disallowActionSheetIOS:
        'Do not import or use `ActionSheetIOS` directly (ADR-0038). Compose the shared `ActionSheet` primitive from `@/surfaces` instead.',
      disallowAlert:
        'Do not call `Alert.alert` directly outside the ADR-0038 allowlist. Use shared `ConfirmSheet` (or `confirmDiscardChanges` for unsaved-changes guards) instead.',
      disallowDesktopSurfaceSync:
        'Do not import or call `useDesktopSurfaceSync` / `desktop-surface-sync` outside the Settings sync boundary (ADR-0035 / ADR-0038). Consume `effectiveSurface` from `useTheme()` instead.',
      disallowRawDesktopSurface:
        'Do not read raw desktop `surface` or `desktopSurface` outside the Settings sync boundary (ADR-0035 / ADR-0038). Native mobile tablets lock to Flat Architectural; consume `effectiveSurface` from `useTheme()` instead.',
    },
  },

  create(context) {
    const filename =
      typeof context.filename === 'string' ? context.filename : context.getFilename();
    const cwd = typeof context.cwd === 'string' ? context.cwd : undefined;
    const relPath = normalizeMobileRelativePath(filename, cwd);

    const allowModal = MODAL_ALLOWLIST.has(relPath);
    const allowActionSheetIOS = ACTION_SHEET_IOS_ALLOWLIST.has(relPath);
    const allowAlertFile = ALERT_FILE_ALLOWLIST.has(relPath);
    const allowAlertFns = ALERT_FUNCTION_ALLOWLIST.get(relPath) ?? null;
    const allowDesktopSurface = DESKTOP_SURFACE_ALLOWLIST.has(relPath);
    const allowedMarkdownSurfaceInits =
      MARKDOWN_SURFACE_DESTRUCTURE_ALLOWLIST.get(relPath) ?? null;

    const rnNamespaceNames = new Set();
    const rnAlertNames = new Set(['Alert']);

    function isAlertAllowedAt(node) {
      if (allowAlertFile) {
        return true;
      }
      if (allowAlertFns) {
        return isInsideNamedFunction(node, allowAlertFns);
      }
      return false;
    }

    function isAlertObject(node) {
      const expr = unwrapChain(node);
      if (!expr) {
        return false;
      }
      if (expr.type === 'Identifier' && rnAlertNames.has(expr.name)) {
        return true;
      }
      if (expr.type === 'MemberExpression') {
        const propName = getMemberPropertyName(expr);
        if (propName !== 'Alert') {
          return false;
        }
        const obj = unwrapChain(expr.object);
        if (obj && obj.type === 'Identifier' && rnNamespaceNames.has(obj.name)) {
          return true;
        }
        if (isRequireCall(obj, 'react-native')) {
          return true;
        }
      }
      return false;
    }

    function isAlertMethodMember(node) {
      const expr = unwrapChain(node);
      return (
        Boolean(expr) &&
        expr.type === 'MemberExpression' &&
        getMemberPropertyName(expr) === 'alert' &&
        isAlertObject(expr.object)
      );
    }

    function checkReactNativeSpecifierName(name, reportNode) {
      if (name === 'Modal' && !allowModal) {
        context.report({ node: reportNode, messageId: 'disallowModal' });
      } else if (name === 'ActionSheetIOS' && !allowActionSheetIOS) {
        context.report({ node: reportNode, messageId: 'disallowActionSheetIOS' });
      }
    }

    function checkDeepReactNativeLibrary(source, reportNode) {
      const match = RN_DEEP_LIBRARY_RE.exec(source);
      if (!match) {
        return false;
      }
      const kind = match[1];
      if (kind === 'Modal' && !allowModal) {
        context.report({ node: reportNode, messageId: 'disallowModal' });
      } else if (kind === 'ActionSheetIOS' && !allowActionSheetIOS) {
        context.report({ node: reportNode, messageId: 'disallowActionSheetIOS' });
      } else if (kind === 'Alert' && !isAlertAllowedAt(reportNode)) {
        context.report({ node: reportNode, messageId: 'disallowAlert' });
      }
      return true;
    }

    function inspectReactNativeObjectPattern(pattern) {
      for (const prop of pattern.properties) {
        if (prop.type !== 'Property') {
          continue;
        }
        const keyName = getObjectPropertyKeyName(prop);
        if (!keyName) {
          continue;
        }
        checkReactNativeSpecifierName(keyName, prop);
        if (keyName === 'Alert') {
          const target =
            prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (target.type === 'Identifier') {
            rnAlertNames.add(target.name);
          } else if (target.type === 'ObjectPattern') {
            inspectAlertObjectPattern(target);
          }
        }
      }
    }

    function inspectAlertObjectPattern(pattern) {
      for (const prop of pattern.properties) {
        if (
          prop.type === 'Property' &&
          getObjectPropertyKeyName(prop) === 'alert' &&
          !isAlertAllowedAt(prop)
        ) {
          context.report({ node: prop, messageId: 'disallowAlert' });
        }
      }
    }

    function inspectSurfaceDestructuring(pattern, allowMarkdownSurface) {
      for (const prop of pattern.properties) {
        if (prop.type !== 'Property') {
          continue;
        }
        const keyName = getObjectPropertyKeyName(prop);
        if (keyName === 'desktopSurface') {
          context.report({ node: prop, messageId: 'disallowRawDesktopSurface' });
        } else if (keyName === 'surface' && !allowMarkdownSurface) {
          context.report({ node: prop, messageId: 'disallowRawDesktopSurface' });
        }
        const nested =
          prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
        if (nested.type === 'ObjectPattern') {
          inspectSurfaceDestructuring(nested, false);
        }
      }
    }

    return {
      ImportDeclaration(node) {
        const source = getStringLiteralValue(node.source);
        if (!source) {
          return;
        }
        const isTypeOnlyImport = node.importKind === 'type';

        if (!allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(source)) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
          return;
        }

        if (!allowDesktopSurface && !isTypeOnlyImport) {
          for (const spec of node.specifiers) {
            if (
              spec.type === 'ImportSpecifier' &&
              spec.importKind !== 'type' &&
              spec.imported.type === 'Identifier' &&
              DESKTOP_SURFACE_SYNC_EXPORTS.has(spec.imported.name)
            ) {
              context.report({ node: spec, messageId: 'disallowDesktopSurfaceSync' });
            }
          }
        }

        if (isTypeOnlyImport) {
          return;
        }

        if (checkDeepReactNativeLibrary(source, node)) {
          return;
        }

        if (source !== 'react-native') {
          return;
        }

        for (const spec of node.specifiers) {
          if (spec.type === 'ImportNamespaceSpecifier' || spec.type === 'ImportDefaultSpecifier') {
            rnNamespaceNames.add(spec.local.name);
            continue;
          }
          if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
            const importedName =
              spec.imported.type === 'Identifier'
                ? spec.imported.name
                : getStringLiteralValue(spec.imported);
            if (!importedName) {
              continue;
            }
            checkReactNativeSpecifierName(importedName, spec);
            if (importedName === 'Alert' && spec.local.type === 'Identifier') {
              rnAlertNames.add(spec.local.name);
            }
          }
        }
      },

      ExportNamedDeclaration(node) {
        if (!node.source || node.exportKind === 'type') {
          return;
        }
        const source = getStringLiteralValue(node.source);
        if (!source) {
          return;
        }
        if (!allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(source)) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
          return;
        }
        if (checkDeepReactNativeLibrary(source, node)) {
          return;
        }
        if (source === 'react-native') {
          for (const spec of node.specifiers) {
            if (spec.exportKind === 'type') {
              continue;
            }
            const localName =
              spec.local.type === 'Identifier'
                ? spec.local.name
                : getStringLiteralValue(spec.local);
            if (localName) {
              checkReactNativeSpecifierName(localName, spec);
            }
          }
        }
      },

      ExportAllDeclaration(node) {
        if (!node.source || node.exportKind === 'type') {
          return;
        }
        const source = getStringLiteralValue(node.source);
        if (!source) {
          return;
        }
        if (!allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(source)) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
          return;
        }
        checkDeepReactNativeLibrary(source, node);
      },

      ImportExpression(node) {
        const source = getStringLiteralValue(node.source);
        if (!source) {
          return;
        }
        if (!allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(source)) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
          return;
        }
        checkDeepReactNativeLibrary(source, node);
      },

      VariableDeclarator(node) {
        const init = unwrapChain(node.init);
        if (!init) {
          return;
        }

        // CommonJS: require('react-native')
        if (isRequireCall(init, 'react-native')) {
          if (node.id.type === 'Identifier') {
            rnNamespaceNames.add(node.id.name);
          } else if (node.id.type === 'ObjectPattern') {
            inspectReactNativeObjectPattern(node.id);
          }
          return;
        }

        // Destructuring from `import * as RN from 'react-native'` / `const RN = require('react-native')`
        if (init.type === 'Identifier' && rnNamespaceNames.has(init.name)) {
          if (node.id.type === 'ObjectPattern') {
            inspectReactNativeObjectPattern(node.id);
          }
          return;
        }

        // Destructuring Alert.alert
        if (isAlertObject(init) && node.id.type === 'ObjectPattern') {
          inspectAlertObjectPattern(node.id);
        }

        // Raw desktop `surface` / `desktopSurface` destructuring outside Settings sync
        if (!allowDesktopSurface && node.id.type === 'ObjectPattern') {
          const allowMarkdownSurface = Boolean(
            allowedMarkdownSurfaceInits &&
              init.type === 'Identifier' &&
              allowedMarkdownSurfaceInits.has(init.name),
          );
          inspectSurfaceDestructuring(node.id, allowMarkdownSurface);
        }
      },

      MemberExpression(node) {
        const propName = getMemberPropertyName(node);
        if (!propName) {
          return;
        }
        const obj = unwrapChain(node.object);
        if (!obj) {
          return;
        }

        // RN.Modal / RN.ActionSheetIOS / require('react-native').Modal
        if (
          (obj.type === 'Identifier' && rnNamespaceNames.has(obj.name)) ||
          isRequireCall(obj, 'react-native')
        ) {
          checkReactNativeSpecifierName(propName, node);
          return;
        }

        // Raw Alert.alert reference or call (direct, optional-chained, aliased, namespace, callback, .call/.bind)
        if (isAlertMethodMember(node) && !isAlertAllowedAt(node)) {
          context.report({ node, messageId: 'disallowAlert' });
          return;
        }

        // Raw desktop `surface` / `desktopSurface` reads outside Settings sync
        if (!allowDesktopSurface) {
          if (propName === 'desktopSurface') {
            context.report({ node, messageId: 'disallowRawDesktopSurface' });
            return;
          }
          if (propName === 'surface' && !isDatasetSurfaceWriteTarget(node)) {
            context.report({ node, messageId: 'disallowRawDesktopSurface' });
          }
        }
      },

      JSXMemberExpression(node) {
        if (
          node.object.type === 'JSXIdentifier' &&
          rnNamespaceNames.has(node.object.name) &&
          node.property.type === 'JSXIdentifier'
        ) {
          checkReactNativeSpecifierName(node.property.name, node);
        }
      },

      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (!callee) {
          return;
        }

        const reqSource = getRequireSource(node);
        if (reqSource !== null) {
          if (!allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(reqSource)) {
            context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
            return;
          }
          checkDeepReactNativeLibrary(reqSource, node);
          return;
        }

        if (
          !allowDesktopSurface &&
          callee.type === 'Identifier' &&
          callee.name === 'useDesktopSurfaceSync'
        ) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
        }
      },
    };
  },
};

module.exports = noRawPrimitivesRule;
