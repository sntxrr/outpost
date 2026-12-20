import { fireEvent, render, screen } from '@testing-library/react-native';
import React, { createRef } from 'react';
import { StyleSheet, TextInput } from 'react-native';

import { typography } from '@/theme';

import { SingleLineSearchInput, stripSingleLineTextStyle } from './SingleLineSearchInput';

describe('SingleLineSearchInput', () => {
  it('drops the multi-line lineHeight and vertical padding that clip single-line iOS text', () => {
    expect(typography.body.lineHeight).toBeGreaterThan(0);
    const stripped = stripSingleLineTextStyle([
      typography.body,
      { paddingVertical: 8, minHeight: 40, color: '#123456' },
    ]);
    expect(stripped.lineHeight).toBeUndefined();
    expect(stripped.paddingVertical).toBeUndefined();
    expect(stripped.minHeight).toBeUndefined();
    // Font metrics and color survive.
    expect(stripped.fontSize).toBe(typography.body.fontSize);
    expect(stripped.fontFamily).toBe(typography.body.fontFamily);
    expect(stripped.color).toBe('#123456');
  });

  it('renders a single-line input that fills its row and stays vertically centered', async () => {
    const onChangeText = jest.fn();
    const ref = createRef<React.ComponentRef<typeof TextInput>>();
    await render(
      <SingleLineSearchInput
        ref={ref}
        testID="search"
        value=""
        onChangeText={onChangeText}
        placeholder="Search @people"
        style={[typography.body, { paddingVertical: 6, color: '#111111' }]}
      />,
    );

    const input = screen.getByTestId('search');
    const style = StyleSheet.flatten(input.props.style);
    expect(input.props.multiline).toBe(false);
    expect(input.props.numberOfLines).toBe(1);
    expect(style.lineHeight).toBeUndefined();
    expect(style.paddingTop).toBe(0);
    expect(style.paddingBottom).toBe(0);
    expect(style.alignSelf).toBe('stretch');
    expect(style.textAlignVertical).toBe('center');
    expect(style.color).toBe('#111111');
    expect(ref.current).not.toBeNull();

    await fireEvent.changeText(input, '@maya');
    expect(onChangeText).toHaveBeenCalledWith('@maya');
  });
});
