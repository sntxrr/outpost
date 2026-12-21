'use strict';

const path = require('node:path');

/**
 * Explicit ADR-0038 file allowlist for direct `Modal` imports from `react-native`.
 * Every other screen/component MUST compose `SwipeDismissSheet`, `ActionSheet`,
 * `ConfirmSheet`, `ConflictCompareSheet`, or `WritableCalendarPickerSheet`.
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
 * Explicit ADR-0038 file allowlist for raw `Alert.alert` calls.
 * Screens must use shared `ConfirmSheet` or `confirmDiscardChanges`.
 */
const ALERT_ALLOWLIST = new Set([
  'src/surfaces/SwipeDismissSheet.tsx', // confirmDiscardChanges()
  'src/shares/trash-impact.ts', // headless/legacy confirmTrashImpactWarning() fallback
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

const DESKTOP_SURFACE_SYNC_EXPORTS = new Set([
  'useDesktopSurfaceSync',
  'DesktopSurfaceSyncProvider',
]);

const DESKTOP_SURFACE_SYNC_PATH_RE = /(?:^|\/)desktop-surface-sync(?:\.[cm]?[jt]sx?)?$/;

function normalizeMobileRelativePath(filename, cwd) {
  if (!filename || typeof filename !== 'string') {
    return '';
  }
  const slashNormalized = filename.replace(/\\/g, '/');

  const mobileMatch = slashNormalized.match(/(?:^|\/)mobile\/((?:src|app)\/.+)$/);
  if (mobileMatch) {
    return mobileMatch[1];
  }

  if (cwd && path.isAbsolute(filename)) {
    const rel = path.relative(cwd, filename).replace(/\\/g, '/');
    if (rel.startsWith('src/') || rel.startsWith('app/')) {
      return rel;
    }
    if (rel.startsWith('mobile/src/') || rel.startsWith('mobile/app/')) {
      return rel.slice('mobile/'.length);
    }
  }

  const directMatch = slashNormalized.match(/^(?:\.\/)?((?:src|app)\/.+)$/);
  if (directMatch) {
    return directMatch[1];
  }

  const fallbackMatch = slashNormalized.match(/\/((?:src|app)\/.+)$/);
  return fallbackMatch ? fallbackMatch[1] : slashNormalized;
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

function isRequireCall(node, expectedSource) {
  const expr = unwrapChain(node);
  if (
    !expr ||
    expr.type !== 'CallExpression' ||
    expr.callee.type !== 'Identifier' ||
    expr.callee.name !== 'require' ||
    expr.arguments.length !== 1
  ) {
    return false;
  }
  const source = getStringLiteralValue(expr.arguments[0]);
  if (typeof expectedSource === 'string') {
    return source === expectedSource;
  }
  if (expectedSource instanceof RegExp) {
    return source !== null && expectedSource.test(source);
  }
  return false;
}

function isUseThemeCall(node) {
  const expr = unwrapChain(node);
  return (
    Boolean(expr) &&
    expr.type === 'CallExpression' &&
    expr.callee.type === 'Identifier' &&
    expr.callee.name === 'useTheme'
  );
}

/**
 * Enforces ADR-0038 (Single Shared Primitive Rule) and ADR-0035 (Native Tablet
 * Flat Architectural lock) across `mobile/src/` and `mobile/app/`:
 * - Bans direct `Modal` and `ActionSheetIOS` imports/access from `react-native`
 *   outside the documented host allowlist.
 * - Bans raw `Alert.alert` calls (direct, aliased, optional-chained, namespace,
 *   or destructured) outside `confirmDiscardChanges` and `trash-impact.ts`.
 * - Bans raw desktop `surface` / `desktopSurface` / `useDesktopSurfaceSync`
 *   access outside the Settings sync boundary.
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
        'Do not import or use React Native `Modal` directly outside the ADR-0038 allowlist. Compose `SwipeDismissSheet`, `ActionSheet`, `ConfirmSheet`, or `WritableCalendarPickerSheet` instead.',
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
    const allowAlert = ALERT_ALLOWLIST.has(relPath);
    const allowDesktopSurface = DESKTOP_SURFACE_ALLOWLIST.has(relPath);

    const rnNamespaceNames = new Set();
    const rnAlertNames = new Set(['Alert']);
    const themeContextVars = new Set();
    const themeObjectVars = new Set();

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

        if (source !== 'react-native' || isTypeOnlyImport) {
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
        if (source && !allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(source)) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
        }
      },

      ImportExpression(node) {
        const source = getStringLiteralValue(node.source);
        if (source && !allowDesktopSurface && DESKTOP_SURFACE_SYNC_PATH_RE.test(source)) {
          context.report({ node, messageId: 'disallowDesktopSurfaceSync' });
        }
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
            for (const prop of node.id.properties) {
              if (prop.type !== 'Property') {
                continue;
              }
              const keyName = getObjectPropertyKeyName(prop);
              if (!keyName) {
                continue;
              }
              checkReactNativeSpecifierName(keyName, prop);
              if (keyName === 'Alert' && prop.value.type === 'Identifier') {
                rnAlertNames.add(prop.value.name);
              }
            }
          }
          return;
        }

        // CommonJS: require('.../desktop-surface-sync')
        if (!allowDesktopSurface && isRequireCall(init, DESKTOP_SURFACE_SYNC_PATH_RE)) {
          context.report({ node: init, messageId: 'disallowDesktopSurfaceSync' });
          return;
        }

        // Destructuring Alert.alert
        if (!allowAlert && isAlertObject(init) && node.id.type === 'ObjectPattern') {
          for (const prop of node.id.properties) {
            if (prop.type === 'Property' && getObjectPropertyKeyName(prop) === 'alert') {
              context.report({ node: prop, messageId: 'disallowAlert' });
            }
          }
        }

        // Destructuring or binding useTheme()
        if (!allowDesktopSurface && isUseThemeCall(init)) {
          if (node.id.type === 'Identifier') {
            themeContextVars.add(node.id.name);
          } else if (node.id.type === 'ObjectPattern') {
            for (const prop of node.id.properties) {
              if (prop.type !== 'Property') {
                continue;
              }
              const keyName = getObjectPropertyKeyName(prop);
              if (keyName === 'surface' || keyName === 'desktopSurface') {
                context.report({ node: prop, messageId: 'disallowRawDesktopSurface' });
              } else if (keyName === 'theme') {
                if (prop.value.type === 'Identifier') {
                  themeObjectVars.add(prop.value.name);
                } else if (prop.value.type === 'ObjectPattern') {
                  for (const nested of prop.value.properties) {
                    if (nested.type === 'Property' && getObjectPropertyKeyName(nested) === 'surface') {
                      context.report({ node: nested, messageId: 'disallowRawDesktopSurface' });
                    }
                  }
                }
              }
            }
          }
        }

        // Destructuring `surface` from a bound theme/context variable
        if (
          !allowDesktopSurface &&
          init.type === 'Identifier' &&
          (themeContextVars.has(init.name) || themeObjectVars.has(init.name)) &&
          node.id.type === 'ObjectPattern'
        ) {
          for (const prop of node.id.properties) {
            if (prop.type === 'Property' && getObjectPropertyKeyName(prop) === 'surface') {
              context.report({ node: prop, messageId: 'disallowRawDesktopSurface' });
            }
          }
        }

        // Destructuring `desktopSurface` from any object outside Settings sync
        if (!allowDesktopSurface && node.id.type === 'ObjectPattern') {
          for (const prop of node.id.properties) {
            if (prop.type === 'Property' && getObjectPropertyKeyName(prop) === 'desktopSurface') {
              if (!isUseThemeCall(init)) {
                context.report({ node: prop, messageId: 'disallowRawDesktopSurface' });
              }
            }
          }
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
        if (!allowAlert && isAlertMethodMember(node)) {
          context.report({ node, messageId: 'disallowAlert' });
          return;
        }

        // Raw desktop surface reads outside Settings sync
        if (!allowDesktopSurface) {
          if (propName === 'desktopSurface') {
            context.report({ node, messageId: 'disallowRawDesktopSurface' });
            return;
          }
          if (propName === 'surface') {
            if (
              isUseThemeCall(obj) ||
              (obj.type === 'Identifier' &&
                (themeContextVars.has(obj.name) || themeObjectVars.has(obj.name))) ||
              (obj.type === 'MemberExpression' &&
                getMemberPropertyName(obj) === 'theme' &&
                obj.object.type === 'Identifier' &&
                themeContextVars.has(obj.object.name))
            ) {
              context.report({ node, messageId: 'disallowRawDesktopSurface' });
            }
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
