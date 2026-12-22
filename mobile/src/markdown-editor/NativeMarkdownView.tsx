import * as Haptics from 'expo-haptics';
import { Check } from 'lucide-react-native';
import React, { useMemo } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

import { useOpenExternalLink } from '@/navigation/external-link';
import { useTheme } from '@/theme';

import {
  flattenNativeInlineText,
  parseNativeMarkdownBlocks,
  toggleChecklistAtLine,
  type NativeMarkdownBlock,
  type NativeMarkdownInlineNode,
} from './markdown-parser';

export interface NativeMarkdownViewProps {
  readonly markdown: string;
  readonly placeholder?: string;
  readonly editableCheckboxes?: boolean;
  readonly onChangeMarkdown?: (nextMarkdown: string) => void;
  readonly onToggleCheckbox?: (
    lineIndex: number,
    nextChecked: boolean,
    nextMarkdown: string,
  ) => void;
  readonly onPressNoteLink?: (target: string, alias?: string) => void;
  readonly onPressTaskLink?: (ref: string, alias?: string) => void;
  readonly onPressExternalLink?: (href: string) => void;
  readonly onPressTag?: (tag: string) => void;
  readonly onPressBody?: () => void;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

const HEADING_SIZES: Record<1 | 2 | 3 | 4 | 5 | 6, number> = {
  1: 21,
  2: 18,
  3: 16,
  4: 15,
  5: 14,
  6: 13.5,
};

const BULLET_GLYPHS = ['•', '◦', '▪'] as const;

/**
 * Native React Native Markdown renderer (zero WebView) for read-only and
 * checkbox-interactive Task descriptions inside scrolling forms.
 */
export function NativeMarkdownView({
  markdown,
  placeholder = 'Add description…',
  editableCheckboxes = true,
  onChangeMarkdown,
  onToggleCheckbox,
  onPressNoteLink,
  onPressTaskLink,
  onPressExternalLink,
  onPressTag,
  onPressBody,
  style,
  testID = 'native-markdown-view',
}: NativeMarkdownViewProps) {
  const { theme } = useTheme();
  const { colors, fontFamilies, radii, spacing } = theme;
  const openExternal = useOpenExternalLink();

  const blocks = useMemo(() => parseNativeMarkdownBlocks(markdown), [markdown]);
  const checkboxesInteractive =
    editableCheckboxes && Boolean(onToggleCheckbox || onChangeMarkdown);

  const handleToggleLine = (lineIndex: number, currentChecked: boolean) => {
    if (!checkboxesInteractive) return;
    void Haptics.selectionAsync().catch(() => undefined);
    const nextMarkdown = toggleChecklistAtLine(markdown, lineIndex);
    const nextChecked = !currentChecked;
    onToggleCheckbox?.(lineIndex, nextChecked, nextMarkdown);
    onChangeMarkdown?.(nextMarkdown);
  };

  const handleOpenExternal = (href: string) => {
    if (onPressExternalLink) {
      onPressExternalLink(href);
      return;
    }
    void openExternal(href).catch(() => undefined);
  };

  const renderInlineNodes = (
    nodes: readonly NativeMarkdownInlineNode[],
    keyPrefix: string,
    inheritedStyle?: TextStyle,
  ): React.ReactNode =>
    nodes.map((node, index) => {
      const key = `${keyPrefix}-${index}`;
      switch (node.kind) {
        case 'text':
          return (
            <Text key={key} style={inheritedStyle}>
              {node.text}
            </Text>
          );
        case 'bold': {
          const boldStyle: TextStyle = {
            ...inheritedStyle,
            fontFamily: fontFamilies.sans.bold,
          };
          return (
            <Text key={key} style={boldStyle}>
              {renderInlineNodes(node.children, key, boldStyle)}
            </Text>
          );
        }
        case 'italic':
          return (
            <Text key={key} style={[inheritedStyle, styles.italic]}>
              {renderInlineNodes(node.children, key, inheritedStyle)}
            </Text>
          );
        case 'strike':
          return (
            <Text
              key={key}
              style={[inheritedStyle, styles.strike, { color: colors.textMuted }]}
            >
              {renderInlineNodes(node.children, key, inheritedStyle)}
            </Text>
          );
        case 'highlight':
          return (
            <Text
              key={key}
              style={[inheritedStyle, { backgroundColor: colors.accentSoft }]}
            >
              {renderInlineNodes(node.children, key, inheritedStyle)}
            </Text>
          );
        case 'code':
          return (
            <Text
              key={key}
              style={[
                inheritedStyle,
                styles.inlineCode,
                {
                  fontFamily: fontFamilies.mono.regular,
                  backgroundColor: colors.bgCode,
                  color: colors.textPrimary,
                },
              ]}
            >
              {node.text}
            </Text>
          );
        case 'noteLink':
          return (
            <Text
              key={key}
              testID={`native-md-note-link-${node.target}`}
              accessibilityRole="link"
              accessibilityLabel={`Open note ${node.label}`}
              onPress={() => onPressNoteLink?.(node.target, node.alias)}
              style={[inheritedStyle, styles.link, { color: colors.accentText }]}
            >
              {node.label}
            </Text>
          );
        case 'taskLink':
          return (
            <Text
              key={key}
              testID={`native-md-task-link-${node.ref}`}
              accessibilityRole="link"
              accessibilityLabel={`Open task ${node.ref}`}
              onPress={() => onPressTaskLink?.(node.ref, node.alias)}
              style={[inheritedStyle, styles.link, { color: colors.accentText }]}
            >
              {node.label}
            </Text>
          );
        case 'externalLink':
          return (
            <Text
              key={key}
              testID={`native-md-external-link-${node.href}`}
              accessibilityRole="link"
              accessibilityLabel={`Open link ${node.label}`}
              onPress={() => handleOpenExternal(node.href)}
              style={[inheritedStyle, styles.link, { color: colors.accentText }]}
            >
              {node.label}
            </Text>
          );
        case 'tag':
          return (
            <Text
              key={key}
              testID={`native-md-tag-${node.tag}`}
              accessibilityRole={onPressTag ? 'button' : undefined}
              onPress={onPressTag ? () => onPressTag(node.tag) : undefined}
              style={[
                inheritedStyle,
                styles.tagPill,
                {
                  fontFamily: fontFamilies.sans.medium,
                  color: colors.accentText,
                  backgroundColor: colors.accentSoft,
                },
              ]}
            >
              #{node.tag}
            </Text>
          );
      }
    });

  const renderBlock = (block: NativeMarkdownBlock) => {
    const baseTextStyle: TextStyle = {
      fontFamily: fontFamilies.sans.regular,
      fontSize: 15,
      lineHeight: 22,
      color: colors.textPrimary,
    };

    switch (block.kind) {
      case 'heading': {
        const fontSize = HEADING_SIZES[block.level];
        const headingStyle: TextStyle = {
          fontFamily:
            block.level <= 2 ? fontFamilies.sans.bold : fontFamilies.sans.semibold,
          fontSize,
          lineHeight: Math.round(fontSize * 1.32),
          color: colors.textPrimary,
        };
        return (
          <Text
            key={`h-${block.lineIndex}`}
            accessibilityRole="header"
            style={[headingStyle, block.level <= 2 && styles.headingSpacing]}
          >
            {renderInlineNodes(block.children, `h-${block.lineIndex}`, headingStyle)}
          </Text>
        );
      }

      case 'blank':
        return (
          <View
            key={`blank-${block.lineIndex}`}
            testID={`native-md-blank-${block.lineIndex}`}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            // Each blank line is one empty body line; the block gap already separates neighbors.
            style={{ height: block.lines * (baseTextStyle.lineHeight ?? 22) }}
          />
        );

      case 'paragraph':
        return (
          <Text key={`p-${block.lineIndex}`} style={baseTextStyle}>
            {renderInlineNodes(block.children, `p-${block.lineIndex}`, baseTextStyle)}
          </Text>
        );

      case 'bullet': {
        const glyph = BULLET_GLYPHS[block.depth % BULLET_GLYPHS.length] ?? '•';
        return (
          <View
            key={`ul-${block.lineIndex}`}
            style={[styles.listRow, { paddingLeft: block.depth * 18 }]}
          >
            <Text
              style={[styles.listMarker, { color: colors.textSecondary }]}
              accessibilityElementsHidden
            >
              {glyph}
            </Text>
            <Text style={[baseTextStyle, styles.listText]}>
              {renderInlineNodes(block.children, `ul-${block.lineIndex}`, baseTextStyle)}
            </Text>
          </View>
        );
      }

      case 'ordered':
        return (
          <View
            key={`ol-${block.lineIndex}`}
            style={[styles.listRow, { paddingLeft: block.depth * 18 }]}
          >
            <Text
              style={[styles.orderedMarker, { color: colors.textSecondary }]}
              accessibilityElementsHidden
            >
              {block.ordinal}
            </Text>
            <Text style={[baseTextStyle, styles.listText]}>
              {renderInlineNodes(block.children, `ol-${block.lineIndex}`, baseTextStyle)}
            </Text>
          </View>
        );

      case 'checkbox': {
        const labelStyle: TextStyle = block.checked
          ? { ...baseTextStyle, color: colors.textMuted, textDecorationLine: 'line-through' }
          : baseTextStyle;
        const itemText = flattenNativeInlineText(block.children) || 'Checklist item';
        return (
          <View
            key={`cb-${block.lineIndex}`}
            style={[styles.listRow, { paddingLeft: block.depth * 18 }]}
          >
            <Pressable
              testID={`native-md-checkbox-${block.lineIndex}`}
              disabled={!checkboxesInteractive}
              onPress={() => handleToggleLine(block.lineIndex, block.checked)}
              hitSlop={9}
              accessibilityRole="checkbox"
              accessibilityState={{
                checked: block.checked,
                disabled: !checkboxesInteractive,
              }}
              accessibilityLabel={`${itemText}, ${block.checked ? 'completed' : 'not completed'}`}
              style={[
                styles.checkboxTouch,
                {
                  borderColor: block.checked ? colors.accent : colors.borderStrong,
                  backgroundColor: block.checked ? colors.accent : 'transparent',
                  borderRadius: radii.xs,
                },
              ]}
            >
              {block.checked ? (
                <Check size={14} color={colors.accentFg} strokeWidth={2.6} />
              ) : null}
            </Pressable>
            <Text style={[labelStyle, styles.listText]}>
              {renderInlineNodes(block.children, `cb-${block.lineIndex}`, labelStyle)}
            </Text>
          </View>
        );
      }

      case 'blockquote': {
        const quoteStyle: TextStyle = {
          ...baseTextStyle,
          color: colors.textSecondary,
        };
        return (
          <View
            key={`q-${block.lineIndex}`}
            style={[
              styles.blockquote,
              {
                borderLeftColor: colors.borderStrong,
                marginLeft: Math.max(0, block.depth - 1) * 12,
              },
            ]}
          >
            <Text style={quoteStyle}>
              {renderInlineNodes(block.children, `q-${block.lineIndex}`, quoteStyle)}
            </Text>
          </View>
        );
      }

      case 'codeBlock':
        return (
          <View
            key={`code-${block.lineIndex}`}
            style={[
              styles.codeBlock,
              {
                backgroundColor: colors.bgCode,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                padding: spacing.sm,
              },
            ]}
          >
            <Text
              style={[
                styles.codeBlockText,
                {
                  fontFamily: fontFamilies.mono.regular,
                  color: colors.textPrimary,
                },
              ]}
            >
              {block.code}
            </Text>
          </View>
        );

      case 'hr':
        return (
          <View
            key={`hr-${block.lineIndex}`}
            style={[styles.hr, { backgroundColor: colors.borderHairline }]}
          />
        );
    }
  };

  if (blocks.length === 0) {
    const emptyContent = (
      <View testID={testID} style={[styles.container, style]}>
        <Text
          style={{
            fontFamily: fontFamilies.sans.regular,
            fontSize: 15,
            lineHeight: 22,
            color: colors.textMuted,
          }}
        >
          {placeholder}
        </Text>
      </View>
    );
    return onPressBody ? (
      <Pressable
        testID={`${testID}-body-pressable`}
        onPress={onPressBody}
        accessibilityRole="button"
        accessibilityLabel={placeholder}
      >
        {emptyContent}
      </Pressable>
    ) : (
      emptyContent
    );
  }

  const content = (
    <View testID={testID} style={[styles.container, { gap: spacing.xs }, style]}>
      {blocks.map(renderBlock)}
    </View>
  );

  if (!onPressBody) {
    return content;
  }

  return (
    <Pressable
      testID={`${testID}-body-pressable`}
      accessible={false}
      onPress={onPressBody}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  headingSpacing: {
    marginTop: 4,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  listMarker: {
    width: 16,
    textAlign: 'center',
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '700',
  },
  orderedMarker: {
    minWidth: 20,
    fontSize: 14,
    lineHeight: 22,
    fontVariant: ['tabular-nums'],
  },
  listText: {
    flex: 1,
  },
  checkboxTouch: {
    width: 22,
    height: 22,
    marginTop: 1,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
  },
  blockquote: {
    borderLeftWidth: 3,
    paddingLeft: 10,
    paddingVertical: 2,
  },
  codeBlock: {
    borderWidth: 1,
  },
  codeBlockText: {
    fontSize: 13,
    lineHeight: 19,
  },
  hr: {
    height: 1,
    marginVertical: 6,
  },
  italic: {
    fontStyle: 'italic',
  },
  strike: {
    textDecorationLine: 'line-through',
  },
  inlineCode: {
    fontSize: 13.5,
  },
  link: {
    textDecorationLine: 'underline',
  },
  tagPill: {
    fontSize: 13.5,
  },
});
