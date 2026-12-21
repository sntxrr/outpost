import { fireEvent, render, screen } from '@testing-library/react-native';
import React, { createRef } from 'react';
import { Platform, StyleSheet, TextInput } from 'react-native';

import { typography } from '@/theme';

import { SingleLineSearchInput, stripSingleLineTextStyle } from './SingleLineSearchInput';

describe('SingleLineSearchInput', () => {
  const originalPlatformOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', {
      configurable: true,
      value: originalPlatformOS,
    });
  });

  it('drops multi-line lineHeight, vertical padding, fixed heights, and conflicting alignment overrides', () => {
    expect(typography.body.lineHeight).toBeGreaterThan(0);
    const stripped = stripSingleLineTextStyle([
      typography.body,
      {
        paddingVertical: 8,
        minHeight: 40,
        height: 44,
        alignSelf: 'stretch',
        verticalAlign: 'top',
        textAlignVertical: 'top',
        color: '#123456',
      },
    ]);
    expect(stripped.lineHeight).toBeUndefined();
    expect(stripped.paddingVertical).toBeUndefined();
    expect(stripped.minHeight).toBeUndefined();
    expect(stripped.height).toBeUndefined();
    expect(stripped.alignSelf).toBeUndefined();
    expect(stripped.verticalAlign).toBeUndefined();
    expect(stripped.textAlignVertical).toBeUndefined();
    // Font metrics and color survive.
    expect(stripped.fontSize).toBe(typography.body.fontSize);
    expect(stripped.fontFamily).toBe(typography.body.fontFamily);
    expect(stripped.color).toBe('#123456');
  });

  it('keeps iOS RCTUITextField at natural single-line centered bounds so placeholder and typed text align identically', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    const onChangeText = jest.fn();
    const ref = createRef<React.ComponentRef<typeof TextInput>>();

    await render(
      <SingleLineSearchInput
        ref={ref}
        testID="search-ios"
        value=""
        onChangeText={onChangeText}
        placeholder="Search @people"
        style={[typography.body, { paddingVertical: 6, alignSelf: 'stretch', color: '#111111' }]}
      />,
    );

    const input = screen.getByTestId('search-ios');
    const style = StyleSheet.flatten(input.props.style);
    expect(input.props.multiline).toBe(false);
    expect(input.props.numberOfLines).toBeUndefined();
    expect(input.props.hitSlop).toEqual({ top: 10, bottom: 10, left: 0, right: 0 });
    expect(style.lineHeight).toBeUndefined();
    expect(style.paddingTop).toBe(0);
    expect(style.paddingBottom).toBe(0);
    expect(style.alignSelf).toBe('center');
    expect(style.color).toBe('#111111');
    expect(ref.current).not.toBeNull();

    await fireEvent.changeText(input, '@maya');
    expect(onChangeText).toHaveBeenCalledWith('@maya');
  });

  it('stretches and vertically centers Android single-line EditText without extra font padding', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });

    await render(
      <SingleLineSearchInput
        testID="search-android"
        value=""
        onChangeText={jest.fn()}
        placeholder="Search notes"
        style={[typography.body, { paddingVertical: 6, color: '#222222' }]}
      />,
    );

    const input = screen.getByTestId('search-android');
    const style = StyleSheet.flatten(input.props.style);
    expect(input.props.multiline).toBe(false);
    expect(input.props.numberOfLines).toBe(1);
    expect(style.lineHeight).toBeUndefined();
    expect(style.paddingTop).toBe(0);
    expect(style.paddingBottom).toBe(0);
    expect(style.alignSelf).toBe('stretch');
    expect(style.textAlignVertical).toBe('center');
    expect(style.includeFontPadding).toBe(false);
    expect(style.color).toBe('#222222');
  });
});
