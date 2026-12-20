import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useState, type ComponentRef } from 'react';
import {
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type PanResponderInstance,
} from 'react-native';

import { useTheme } from '@/theme';

import { ALPHABET_LETTERS, type ContactIndexSection } from './contacts-queries';

export interface AlphabetRailProps {
  /** Populated letter sections returned by `/api/v1/contacts/index` or `/api/v1/address-books/{id}/contacts/index`. */
  readonly sections: readonly ContactIndexSection[];
  /** Currently active letter bucket highlighted on the rail. */
  readonly activeLetter?: string | null;
  /** Invoked whenever the user taps or scrubs onto a populated letter bucket. */
  readonly onSelectLetter: (letter: string, section: ContactIndexSection) => void;
  /** Optional callback to jump back to the top of the directory (`↑`). */
  readonly onJumpToTop?: () => void;
  /** Disables interaction (e.g. while empty or loading). */
  readonly disabled?: boolean;
  readonly testID?: string;
}

/**
 * Pure coordinate-to-letter mapper for scrubbing the 27-slot `A–Z #` rail.
 */
export function resolveRailLetterAtY(
  y: number,
  railHeight: number,
  letters: readonly string[] = ALPHABET_LETTERS,
): string {
  if (letters.length === 0) {
    return '#';
  }
  if (railHeight <= 0 || !Number.isFinite(y)) {
    return letters[0]!;
  }
  const clamped = Math.max(0, Math.min(railHeight - 0.001, y));
  const index = Math.min(
    letters.length - 1,
    Math.max(0, Math.floor((clamped / railHeight) * letters.length)),
  );
  return letters[index]!;
}

interface AlphabetScrubOptions {
  readonly disabled: boolean;
  readonly sectionsByLetter: ReadonlyMap<string, ContactIndexSection>;
  readonly onSelect: (letter: string, section: ContactIndexSection) => void;
  readonly onScrubLetterChange: (letter: string | null) => void;
}

class AlphabetRailScrubController {
  node: ComponentRef<typeof View> | null = null;
  railTop = 0;
  railHeight = 0;
  lastScrubLetter: string | null = null;
  options: AlphabetScrubOptions;
  readonly panResponder: PanResponderInstance;

  constructor(options: AlphabetScrubOptions) {
    this.options = options;
    this.panResponder = PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_evt, gestureState) =>
        !this.options.disabled &&
        this.railHeight > 0 &&
        Math.abs(gestureState.dy) >= 4 &&
        Math.abs(gestureState.dy) >= Math.abs(gestureState.dx),
      onPanResponderGrant: (_evt, gestureState) => {
        this.handleMoveY(gestureState.moveY || gestureState.y0);
      },
      onPanResponderMove: (_evt, gestureState) => {
        this.handleMoveY(gestureState.moveY);
      },
      onPanResponderRelease: () => {
        this.lastScrubLetter = null;
        this.options.onScrubLetterChange(null);
      },
      onPanResponderTerminate: () => {
        this.lastScrubLetter = null;
        this.options.onScrubLetterChange(null);
      },
    });
  }

  setOptions(options: AlphabetScrubOptions): void {
    this.options = options;
  }

  setNode(node: ComponentRef<typeof View> | null): void {
    this.node = node;
  }

  updateBounds(height: number): void {
    if (height > 0) {
      this.railHeight = height;
    }
    this.node?.measureInWindow?.((_x: number, y: number, _w: number, measuredHeight: number) => {
      if (measuredHeight > 0) {
        this.railTop = y;
        this.railHeight = measuredHeight;
      }
    });
  }

  private handleMoveY(pageY: number): void {
    if (this.options.disabled || this.railHeight <= 0) {
      return;
    }
    const localY = pageY - this.railTop;
    const letter = resolveRailLetterAtY(localY, this.railHeight);
    if (letter === this.lastScrubLetter) {
      return;
    }
    this.lastScrubLetter = letter;
    this.options.onScrubLetterChange(letter);
    const section = this.options.sectionsByLetter.get(letter);
    if (section) {
      void Haptics.selectionAsync().catch(() => undefined);
      this.options.onSelect(letter, section);
    }
  }
}

/**
 * Native right-edge scrubbable `A–Z #` letter rail with `expo-haptics` selection ticks.
 */
export function AlphabetRail({
  sections,
  activeLetter = null,
  onSelectLetter,
  onJumpToTop,
  disabled = false,
  testID = 'alphabet-rail',
}: AlphabetRailProps) {
  const { theme } = useTheme();
  const { colors, radii } = theme;
  const [scrubLetter, setScrubLetter] = useState<string | null>(null);

  const sectionsByLetter = useMemo(() => {
    const map = new Map<string, ContactIndexSection>();
    for (const section of sections) {
      const normalized = section.letter.trim().toUpperCase() || '#';
      if (!map.has(normalized)) {
        map.set(normalized, section);
      }
    }
    return map;
  }, [sections]);

  const [controller] = useState(
    () =>
      new AlphabetRailScrubController({
        disabled,
        sectionsByLetter,
        onSelect: onSelectLetter,
        onScrubLetterChange: setScrubLetter,
      }),
  );

  useEffect(() => {
    controller.setOptions({
      disabled,
      sectionsByLetter,
      onSelect: onSelectLetter,
      onScrubLetterChange: setScrubLetter,
    });
  }, [controller, disabled, onSelectLetter, sectionsByLetter]);

  const setContainerNode = useCallback(
    (node: ComponentRef<typeof View> | null) => {
      controller.setNode(node);
    },
    [controller],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      controller.updateBounds(event.nativeEvent.layout.height);
    },
    [controller],
  );

  const handleLetterPress = useCallback(
    (letter: string) => {
      if (disabled) {
        return;
      }
      const section = sectionsByLetter.get(letter);
      if (!section) {
        return;
      }
      void Haptics.selectionAsync().catch(() => undefined);
      onSelectLetter(letter, section);
    },
    [disabled, onSelectLetter, sectionsByLetter],
  );

  const highlighted = scrubLetter ?? activeLetter;

  return (
    <View style={styles.railWrapper} pointerEvents="box-none">
      {scrubLetter ? (
        <View
          testID={`${testID}-callout`}
          pointerEvents="none"
          style={[
            styles.callout,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
              borderRadius: radii.md,
            },
          ]}
        >
          <Text style={[styles.calloutText, { color: colors.accentText }]}>{scrubLetter}</Text>
        </View>
      ) : null}

      <View
        ref={setContainerNode}
        testID={testID}
        accessibilityLabel="Alphabet index rail"
        onLayout={handleLayout}
        style={styles.rail}
        {...controller.panResponder.panHandlers}
      >
        {onJumpToTop ? (
          <Pressable
            testID={`${testID}-top`}
            disabled={disabled}
            onPress={() => {
              if (disabled) return;
              void Haptics.selectionAsync().catch(() => undefined);
              onJumpToTop();
            }}
            accessibilityRole="button"
            accessibilityLabel="Jump to top"
            hitSlop={{ left: 6, right: 6, top: 2, bottom: 1 }}
            style={styles.letterSlot}
          >
            <Text style={[styles.letterText, { color: colors.accentText, fontWeight: '700' }]}>
              ↑
            </Text>
          </Pressable>
        ) : null}
        {ALPHABET_LETTERS.map((letter) => {
          const section = sectionsByLetter.get(letter);
          const isPopulated = Boolean(section);
          const isActive = highlighted === letter && isPopulated;

          return (
            <Pressable
              key={letter}
              testID={`${testID}-letter-${letter}`}
              disabled={disabled || !isPopulated}
              onPress={() => handleLetterPress(letter)}
              accessibilityRole="button"
              accessibilityLabel={`Jump to ${letter}`}
              accessibilityState={{
                disabled: disabled || !isPopulated,
                selected: isActive,
              }}
              hitSlop={{ left: 6, right: 6, top: 1, bottom: 1 }}
              style={[
                styles.letterSlot,
                isActive && {
                  backgroundColor: colors.selectionBg,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text
                style={[
                  styles.letterText,
                  {
                    color: isActive
                      ? colors.accentText
                      : isPopulated
                        ? colors.textSecondary
                        : colors.textMuted,
                    opacity: isPopulated ? 1 : 0.4,
                    fontWeight: isActive ? '700' : '600',
                  },
                ]}
              >
                {letter}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  railWrapper: {
    position: 'absolute',
    top: 4,
    right: 2,
    bottom: 4,
    justifyContent: 'center',
    alignItems: 'flex-end',
    zIndex: 12,
  },
  rail: {
    width: 24,
    paddingVertical: 4,
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 1,
  },
  letterSlot: {
    width: 20,
    minHeight: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  letterText: {
    fontSize: 10,
    lineHeight: 12,
  },
  callout: {
    position: 'absolute',
    right: 32,
    top: '44%',
    width: 44,
    height: 44,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calloutText: {
    fontSize: 20,
    fontWeight: '700',
  },
});
