'use strict';

const VIRTUALIZED_LIST_NAMES = new Set([
  'FlatList',
  'SectionList',
  'VirtualizedList',
]);

function getJsxElementLeafName(nameNode) {
  if (!nameNode) {
    return null;
  }
  if (nameNode.type === 'JSXIdentifier') {
    return nameNode.name;
  }
  if (nameNode.type === 'JSXMemberExpression') {
    return getJsxElementLeafName(nameNode.property);
  }
  return null;
}

function isExplicitBooleanFalse(attr) {
  if (!attr || attr.type !== 'JSXAttribute' || !attr.value) {
    return false;
  }
  if (attr.value.type !== 'JSXExpressionContainer') {
    return false;
  }
  const expr = attr.value.expression;
  return expr && expr.type === 'Literal' && expr.value === false;
}

/**
 * Prevents Android Fabric `ReactClippingViewManager` `IndexOutOfBoundsException`
 * crashes (#1103):
 * - Every RN virtualized list (`FlatList`, `SectionList`, `VirtualizedList`,
 *   including aliased imports) MUST explicitly set `removeClippedSubviews={false}`
 *   after any JSX prop spreads (`FlatList` defaults `removeClippedSubviews` to
 *   `true` on Android when omitted, and requiring an explicit `false` across all
 *   RN virtualized lists prevents regressions).
 * - No JSX element may enable `removeClippedSubviews` (shorthand, `{true}`, or
 *   dynamic expression).
 */
const noRemoveClippedSubviewsRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow enabling removeClippedSubviews and require removeClippedSubviews={false} on React Native virtualized lists (#1103)',
    },
    schema: [],
    messages: {
      requireExplicitFalse:
        'Explicitly pass removeClippedSubviews={false} on <{{name}}>; FlatList defaults removeClippedSubviews to true on Android, and disabling it across all RN virtualized lists avoids Fabric ReactClippingViewManager crashes (#1103).',
      disallowSpreadAfterFalse:
        'Place removeClippedSubviews={false} after any JSX spread attributes on <{{name}}> so spread props cannot re-enable subview clipping (#1103).',
      disallowEnabledOnList:
        'Do not enable removeClippedSubviews on <{{name}}>; pass removeClippedSubviews={false} to avoid Android Fabric ReactClippingViewManager crashes (#1103).',
      disallowEnabled:
        'Do not enable removeClippedSubviews; Android Fabric ReactClippingViewManager throws IndexOutOfBoundsException during view updates (#1103).',
    },
  },
  create(context) {
    const aliasedVirtualizedLists = new Set();

    return {
      ImportDeclaration(node) {
        for (const specifier of node.specifiers) {
          if (
            specifier.type === 'ImportSpecifier' &&
            specifier.imported &&
            specifier.imported.type === 'Identifier' &&
            VIRTUALIZED_LIST_NAMES.has(specifier.imported.name) &&
            specifier.local &&
            specifier.local.type === 'Identifier'
          ) {
            aliasedVirtualizedLists.add(specifier.local.name);
          }
        }
      },

      JSXOpeningElement(node) {
        const leafName = getJsxElementLeafName(node.name);
        const isVirtualizedList =
          leafName !== null &&
          (VIRTUALIZED_LIST_NAMES.has(leafName) ||
            (node.name.type === 'JSXIdentifier' && aliasedVirtualizedLists.has(leafName)));

        const removeClippedAttrs = node.attributes.filter(
          (attr) =>
            attr.type === 'JSXAttribute' &&
            attr.name &&
            attr.name.type === 'JSXIdentifier' &&
            attr.name.name === 'removeClippedSubviews',
        );
        const lastRemoveClippedAttr =
          removeClippedAttrs.length > 0 ? removeClippedAttrs[removeClippedAttrs.length - 1] : null;

        if (isVirtualizedList) {
          if (!lastRemoveClippedAttr) {
            context.report({
              node,
              messageId: 'requireExplicitFalse',
              data: { name: leafName },
            });
            return;
          }
          if (!isExplicitBooleanFalse(lastRemoveClippedAttr)) {
            context.report({
              node: lastRemoveClippedAttr,
              messageId: 'disallowEnabledOnList',
              data: { name: leafName },
            });
            return;
          }
          const attrIndex = node.attributes.indexOf(lastRemoveClippedAttr);
          const trailingSpread = node.attributes
            .slice(attrIndex + 1)
            .find((attr) => attr.type === 'JSXSpreadAttribute');
          if (trailingSpread) {
            context.report({
              node: trailingSpread,
              messageId: 'disallowSpreadAfterFalse',
              data: { name: leafName },
            });
          }
          return;
        }

        for (const attr of removeClippedAttrs) {
          if (!isExplicitBooleanFalse(attr)) {
            context.report({
              node: attr,
              messageId: 'disallowEnabled',
            });
          }
        }
      },
    };
  },
};

module.exports = noRemoveClippedSubviewsRule;
