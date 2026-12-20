import React, { forwardRef } from 'react';
import {
  StyleSheet,
  TextInput,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
} from 'react-native';

export type SingleLineSearchInputProps = Omit<TextInputProps, 'multiline' | 'numberOfLines'>;

/**
 * Flattens a single-line input style and drops the properties that push iOS single-line
 * text off center: `lineHeight` (inherited from typography tokens built for multi-line
 * text, it shifts the baseline down and clips the bottom of glyphs like `@` and `g`) and
 * vertical padding (the surrounding search box sets the height instead).
 */
export function stripSingleLineTextStyle(style: StyleProp<TextStyle>): TextStyle {
  const {
    lineHeight: _lineHeight,
    paddingVertical: _paddingVertical,
    paddingTop: _paddingTop,
    paddingBottom: _paddingBottom,
    height: _height,
    minHeight: _minHeight,
    ...rest
  } = StyleSheet.flatten(style) ?? {};
  return rest;
}

/**
 * Single-line `TextInput` for search boxes and pickers. It fills the height of its row
 * container and keeps text, placeholder and `@` / `#` glyphs vertically centered with no
 * bottom clipping on iOS or Android, whatever typography token the caller passes.
 */
export const SingleLineSearchInput = forwardRef<React.ComponentRef<typeof TextInput>, SingleLineSearchInputProps>(
  function SingleLineSearchInput({ style, ...rest }, ref) {
    return (
      <TextInput
        ref={ref}
        autoCorrect={false}
        {...rest}
        multiline={false}
        numberOfLines={1}
        style={[styles.input, stripSingleLineTextStyle(style), styles.centered]}
      />
    );
  },
);

const styles = StyleSheet.create({
  input: {
    flex: 1,
    minWidth: 0,
  },
  centered: {
    alignSelf: 'stretch',
    paddingTop: 0,
    paddingBottom: 0,
    textAlignVertical: 'center',
    includeFontPadding: false,
  },
});
