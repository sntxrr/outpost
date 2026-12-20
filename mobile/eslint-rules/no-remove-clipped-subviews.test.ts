/** @jest-environment node */
import { Linter } from 'eslint';

import noRemoveClippedSubviewsRule from './no-remove-clipped-subviews';

function lintJsx(code: string) {
  const linter = new Linter();
  return linter.verify(code, [
    {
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
            'no-remove-clipped-subviews': noRemoveClippedSubviewsRule,
          },
        },
      },
      rules: {
        'outpost/no-remove-clipped-subviews': 'error',
      },
    },
  ]);
}

describe('outpost/no-remove-clipped-subviews ESLint rule (#1103)', () => {
  it('allows removeClippedSubviews={false} on FlatList, SectionList, VirtualizedList, and Animated.FlatList', () => {
    const messages = lintJsx(`
      export function Lists() {
        return (
          <>
            <FlatList data={[]} renderItem={() => null} removeClippedSubviews={false} />
            <SectionList sections={[]} renderItem={() => null} removeClippedSubviews={false} />
            <VirtualizedList data={[]} getItemCount={() => 0} getItem={() => null} renderItem={() => null} removeClippedSubviews={false} />
            <Animated.FlatList data={[]} renderItem={() => null} removeClippedSubviews={false} />
            <ScrollView><View /></ScrollView>
          </>
        );
      }
    `);
    expect(messages).toEqual([]);
  });

  it('rejects omitted removeClippedSubviews on RN virtualized lists because Android defaults it to true', () => {
    const messages = lintJsx(`
      export function Lists() {
        return (
          <>
            <FlatList data={[]} renderItem={() => null} />
            <SectionList sections={[]} renderItem={() => null} />
            <VirtualizedList data={[]} getItemCount={() => 0} getItem={() => null} renderItem={() => null} />
            <Animated.SectionList sections={[]} renderItem={() => null} />
          </>
        );
      }
    `);
    expect(messages).toHaveLength(4);
    for (const msg of messages) {
      expect(msg.ruleId).toBe('outpost/no-remove-clipped-subviews');
      expect(msg.message).toContain('removeClippedSubviews={false}');
    }
  });

  it('rejects shorthand, true, or dynamic removeClippedSubviews on virtualized lists and other views', () => {
    const messages = lintJsx(`
      export function Lists({ flag }) {
        return (
          <>
            <FlatList data={[]} renderItem={() => null} removeClippedSubviews />
            <SectionList sections={[]} renderItem={() => null} removeClippedSubviews={true} />
            <FlatList data={[]} renderItem={() => null} removeClippedSubviews={flag} />
            <ScrollView removeClippedSubviews />
            <View removeClippedSubviews={true} />
          </>
        );
      }
    `);
    expect(messages).toHaveLength(5);
    for (const msg of messages) {
      expect(msg.ruleId).toBe('outpost/no-remove-clipped-subviews');
    }
  });

  it('catches aliased virtualized list imports and JSX spreads placed after removeClippedSubviews={false}', () => {
    const violations = lintJsx(`
      import { FlatList as RNFlatList, SectionList as RNSectionList } from 'react-native';

      export function Lists(props) {
        return (
          <>
            <RNFlatList data={[]} renderItem={() => null} />
            <RNSectionList sections={[]} renderItem={() => null} removeClippedSubviews={true} />
            <FlatList data={[]} renderItem={() => null} removeClippedSubviews={false} {...props} />
          </>
        );
      }
    `);
    expect(violations).toHaveLength(3);
    for (const msg of violations) {
      expect(msg.ruleId).toBe('outpost/no-remove-clipped-subviews');
    }

    const validSpreadBeforeFalse = lintJsx(`
      import { FlatList as RNFlatList } from 'react-native';

      export function Lists(props) {
        return <RNFlatList {...props} removeClippedSubviews={false} />;
      }
    `);
    expect(validSpreadBeforeFalse).toEqual([]);
  });
});
