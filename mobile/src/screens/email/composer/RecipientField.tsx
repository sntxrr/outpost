import { X } from 'lucide-react-native';
import React, { useEffect, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { SingleLineSearchInput } from '../../../surfaces';
import { useTheme } from '../../../theme';
import type { ComposerRecipientChip, RecipientSuggestion } from './types';

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmailAddress(email: string): boolean {
  return BASIC_EMAIL_RE.test(email.trim());
}

export function parseTypedRecipient(raw: string): ComposerRecipientChip | null {
  const trimmed = raw.trim().replace(/[,;]+$/, '').trim();
  if (!trimmed) return null;
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (angleMatch) {
    const name = (angleMatch[1] ?? '').trim().replace(/^["']|["']$/g, '');
    const email = (angleMatch[2] ?? '').trim();
    if (!email) return null;
    return name ? { email, name } : { email };
  }
  return { email: trimmed };
}

export interface RecipientFieldProps {
  readonly label: string;
  readonly fieldKey: 'to' | 'cc' | 'bcc';
  readonly chips: readonly ComposerRecipientChip[];
  readonly onChange: (next: readonly ComposerRecipientChip[]) => void;
  readonly onSearchSuggestions?: (query: string) => Promise<readonly RecipientSuggestion[]>;
  readonly rightAccessory?: React.ReactNode;
  readonly testID?: string;
}

export function RecipientField({
  label,
  fieldKey,
  chips,
  onChange,
  onSearchSuggestions,
  rightAccessory,
  testID,
}: RecipientFieldProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const [inputText, setInputText] = useState('');
  const [suggestions, setSuggestions] = useState<readonly RecipientSuggestion[]>([]);
  const [focused, setFocused] = useState(false);
  const reqIdRef = useRef(0);

  useEffect(() => {
    const trimmed = inputText.trim();
    if (!trimmed || !onSearchSuggestions) {
      return;
    }
    const reqId = ++reqIdRef.current;
    const timer = setTimeout(() => {
      void onSearchSuggestions(trimmed)
        .then((items) => {
          if (reqId !== reqIdRef.current) return;
          const existing = new Set(chips.map((c) => c.email.trim().toLowerCase()));
          setSuggestions(
            items.filter((item) => !existing.has(item.address.trim().toLowerCase())).slice(0, 6),
          );
        })
        .catch(() => {
          if (reqId === reqIdRef.current) {
            setSuggestions([]);
          }
        });
    }, 150);

    return () => clearTimeout(timer);
  }, [chips, inputText, onSearchSuggestions]);

  const visibleSuggestions = inputText.trim() ? suggestions : [];

  const addChip = (chip: ComposerRecipientChip) => {
    const normalized = chip.email.trim().toLowerCase();
    if (!normalized) return;
    if (chips.some((existing) => existing.email.trim().toLowerCase() === normalized)) {
      setInputText('');
      setSuggestions([]);
      return;
    }
    onChange([...chips, chip]);
    setInputText('');
    setSuggestions([]);
  };

  const commitDraftText = (raw: string) => {
    const parsed = parseTypedRecipient(raw);
    if (parsed) {
      addChip(parsed);
    }
  };

  const handleChangeText = (text: string) => {
    if (/[,;\n]$/.test(text)) {
      commitDraftText(text);
      return;
    }
    setInputText(text);
  };

  const handleRemoveChip = (emailToRemove: string) => {
    onChange(chips.filter((c) => c.email.toLowerCase() !== emailToRemove.toLowerCase()));
  };

  return (
    <View
      testID={testID ?? `composer-field-${fieldKey}`}
      style={[styles.container, { borderBottomColor: colors.borderHairline }]}
    >
      <View style={styles.row}>
        <Text
          numberOfLines={1}
          style={[typography.secondary, styles.label, { color: colors.textMuted }]}
        >
          {label}
        </Text>
        <View style={styles.chipsWrap}>
          {chips.map((chip) => {
            const valid = isValidEmailAddress(chip.email);
            return (
              <View
                key={chip.email.toLowerCase()}
                testID={`composer-chip-${fieldKey}-${chip.email.toLowerCase()}`}
                style={[
                  styles.chip,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: valid ? colors.borderHairline : colors.statusErr,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    typography.caption,
                    styles.chipText,
                    { color: valid ? colors.textPrimary : colors.statusErr },
                  ]}
                >
                  {chip.name ? `${chip.name}` : chip.email}
                </Text>
                <Pressable
                  testID={`composer-chip-remove-${fieldKey}-${chip.email.toLowerCase()}`}
                  onPress={() => handleRemoveChip(chip.email)}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${chip.name || chip.email}`}
                  hitSlop={6}
                  style={styles.chipRemove}
                >
                  <X size={12} color={valid ? colors.textMuted : colors.statusErr} strokeWidth={2} />
                </Pressable>
              </View>
            );
          })}
          <SingleLineSearchInput
            testID={`composer-input-${fieldKey}`}
            value={inputText}
            onChangeText={handleChangeText}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              if (inputText.trim()) {
                commitDraftText(inputText);
              }
            }}
            onSubmitEditing={() => commitDraftText(inputText)}
            placeholder={chips.length === 0 ? 'Add recipients' : ''}
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            returnKeyType="done"
            style={[typography.body, styles.input, { color: colors.textPrimary }]}
            accessibilityLabel={`${label} recipients`}
          />
        </View>
        {rightAccessory ? <View style={styles.accessory}>{rightAccessory}</View> : null}
      </View>

      {focused && visibleSuggestions.length > 0 ? (
        <View
          testID={`composer-suggestions-${fieldKey}`}
          style={[
            styles.dropdown,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.md,
            },
          ]}
        >
          {visibleSuggestions.map((item) => (
            <Pressable
              key={`${item.source}:${item.address}`}
              testID={`composer-suggestion-${fieldKey}-${item.address.toLowerCase()}`}
              onPress={() =>
                addChip({
                  email: item.address,
                  ...(item.name ? { name: item.name } : {}),
                })
              }
              accessibilityRole="button"
              accessibilityLabel={`Add ${item.name ? `${item.name} (${item.address})` : item.address}`}
              style={({ pressed }) => [
                styles.suggestionRow,
                {
                  borderBottomColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <View style={styles.suggestionTextCol}>
                <Text
                  numberOfLines={1}
                  style={[typography.secondary, { color: colors.textPrimary, fontWeight: '500' }]}
                >
                  {item.name || item.address}
                </Text>
                {item.name ? (
                  <Text
                    numberOfLines={1}
                    style={[typography.caption, { color: colors.textMuted }]}
                  >
                    {item.address}
                    {item.organization ? ` · ${item.organization}` : ''}
                  </Text>
                ) : null}
              </View>
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                {item.source === 'contact' ? 'Contact' : 'Recent'}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 6,
    gap: 8,
  },
  label: {
    minWidth: 64,
    flexShrink: 0,
  },
  chipsWrap: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 4,
    maxWidth: '100%',
    gap: 4,
  },
  chipText: {
    maxWidth: 200,
  },
  chipRemove: {
    padding: 2,
  },
  input: {
    flex: 1,
    minWidth: 96,
    minHeight: 32,
    paddingVertical: 4,
  },
  accessory: {
    flexShrink: 0,
  },
  dropdown: {
    marginHorizontal: 14,
    marginBottom: 8,
    borderWidth: 1,
    overflow: 'hidden',
  },
  suggestionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  suggestionTextCol: {
    flex: 1,
    minWidth: 0,
  },
});
