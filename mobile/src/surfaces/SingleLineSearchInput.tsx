import React, { forwardRef } from 'react';
import {
  Platform,
  StyleSheet,
  TextInput,
  type Insets,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
} from 'react-native';

export type SingleLineSearchInputProps = Omit<TextInputProps, 'multiline' | 'numberOfLines'>;

/**
 * Default vertical hit-slop on iOS so an intrinsically sized single-line
 * `RCTUITextField` centered inside a 40–44pt search row remains tappable across
 * the full row height without stretching the underlying `UITextField` bounds.
 */
const IOS_DEFAULT_HIT_SLOP: Insets = {
  top: 10,
  bottom: 10,
  left: 0,
  right: 0,
};

/**
 * Flattens a single-line input style and drops the properties that push iOS or
 * Android single-line text off center: `lineHeight` (inherited from typography
 * tokens built for multi-line text, it shifts the baseline down and clips glyphs
 * like `@` and `g`), vertical padding, fixed heights, and conflicting vertical
 * alignment overrides.
 */
export function stripSingleLineTextStyle(style: StyleProp<TextStyle>): TextStyle {
  const {
    lineHeight: _lineHeight,
    paddingVertical: _paddingVertical,
    paddingTop: _paddingTop,
    paddingBottom: _paddingBottom,
    height: _height,
    minHeight: _minHeight,
    alignSelf: _alignSelf,
    verticalAlign: _verticalAlign,
    textAlignVertical: _textAlignVertical,
    ...rest
  } = StyleSheet.flatten(style) ?? {};
  return rest;
}

/**
 * Single-line `TextInput` for search boxes and pickers.
 *
 * - On iOS (`RCTUITextField`), keeps the native `UITextField` at its intrinsic
 *   single-line height (`alignSelf: 'center'`) with zero vertical padding so
 *   `placeholderRectForBounds:` (`UITextFieldLabel`) and `editingRectForBounds:`
 *   (`UIFieldEditor`) share identical vertical bounds aligned with the sibling
 *   search icon — eliminating placeholder vs. typed-text vertical drift.
 * - On Android (`EditText`), stretches to fill the row height with
 *   `textAlignVertical: 'center'` and `includeFontPadding: false`.
 */
export const SingleLineSearchInput = forwardRef<
  React.ComponentRef<typeof TextInput>,
  SingleLineSearchInputProps
>(function SingleLineSearchInput({ style, hitSlop, ...rest }, ref) {
  const isIos = Platform.OS === 'ios';

  return (
    <TextInput
      ref={ref}
      autoCorrect={false}
      {...rest}
      multiline={false}
      numberOfLines={isIos ? undefined : 1}
      hitSlop={hitSlop ?? (isIos ? IOS_DEFAULT_HIT_SLOP : undefined)}
      style={[
        styles.input,
        stripSingleLineTextStyle(style),
        isIos ? styles.iosCentered : styles.androidCentered,
      ]}
    />
  );
});

const styles = StyleSheet.create({
  input: {
    flex: 1,
    minWidth: 0,
  },
  iosCentered: {
    alignSelf: 'center',
    paddingTop: 0,
    paddingBottom: 0,
  },
  androidCentered: {
    alignSelf: 'stretch',
    paddingTop: 0,
    paddingBottom: 0,
    textAlignVertical: 'center',
    includeFontPadding: false,
  },
});
