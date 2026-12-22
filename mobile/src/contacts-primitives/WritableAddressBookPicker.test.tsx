import type { OutpostApiClient } from '@outpost/api-client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { AddressBook } from '../screens/contacts/contacts-queries';
import { ThemeProvider } from '../theme';
import {
  WritableAddressBookPicker,
  filterWritableAddressBooks,
} from './WritableAddressBookPicker';

const TEST_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

const SAMPLE_BOOKS: AddressBook[] = [
  {
    id: 'ab_personal',
    slug: 'personal',
    name: 'Personal',
    color: '#3b82f6',
    dav_exposed: true,
    writable: true,
    photos_writable: true,
    contact_count: 12,
  },
  {
    id: 'ab_google',
    slug: 'google-contacts',
    name: 'Google Contacts',
    color: '#10b981',
    dav_exposed: false,
    writable: true,
    photos_writable: false,
    sync_connection_id: 'sync_google_1',
    contact_count: 42,
  },
  {
    id: 'ab_readonly',
    slug: 'company-directory',
    name: 'Company Directory',
    color: '#f59e0b',
    dav_exposed: false,
    writable: false,
    photos_writable: false,
    sync_connection_id: 'sync_ro_1',
    contact_count: 100,
  },
];

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={TEST_METRICS}>
      <ThemeProvider initialMode="light">{ui}</ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('WritableAddressBookPicker (ADR-0038 / #1240)', () => {
  it('filters to writable address books only', () => {
    const writable = filterWritableAddressBooks(SAMPLE_BOOKS);
    expect(writable.map((b) => b.id)).toEqual(['ab_personal', 'ab_google']);
  });

  it('auto-selects default writable book, opens SwipeDismissSheet picker, shows Synced badge, and omits read-only books', async () => {
    const onChange = jest.fn();

    await renderWithProviders(
      <WritableAddressBookPicker
        books={SAMPLE_BOOKS}
        onChange={onChange}
        testID="ab-picker"
      />,
    );

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith('ab_personal', SAMPLE_BOOKS[0]);
    });

    expect(screen.getByTestId('ab-picker-trigger')).toBeTruthy();
    expect(screen.getByText('Personal')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('ab-picker-trigger'));

    expect(screen.getByTestId('ab-picker-sheet')).toBeTruthy();
    expect(screen.getByTestId('ab-picker-option-ab_personal')).toBeTruthy();
    expect(screen.getByTestId('ab-picker-option-ab_google')).toBeTruthy();
    expect(screen.queryByTestId('ab-picker-option-ab_readonly')).toBeNull();
    expect(screen.getByText('Synced')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('ab-picker-option-ab_google'));

    expect(onChange).toHaveBeenCalledWith('ab_google', SAMPLE_BOOKS[1]);
  });

  it('supports optional create-new option for .vcf import destination selection', async () => {
    const onChange = jest.fn();
    const onSelectCreateNew = jest.fn();

    await renderWithProviders(
      <WritableAddressBookPicker
        books={SAMPLE_BOOKS}
        value={null}
        createNewOption={{ label: 'Create new Address Book' }}
        onChange={onChange}
        onSelectCreateNew={onSelectCreateNew}
        testID="ab-picker-new"
      />,
    );

    await fireEvent.press(screen.getByTestId('ab-picker-new-trigger'));
    expect(screen.getByTestId('ab-picker-new-option-create-new')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('ab-picker-new-option-create-new'));
    expect(onSelectCreateNew).toHaveBeenCalledTimes(1);
  });

  it('fetches address books via apiClient and supports retry after a transient failure', async () => {
    const onChange = jest.fn();
    const getMock = jest
      .fn()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({
        data: { items: SAMPLE_BOOKS, next_cursor: null },
        response: new Response(null, { status: 200 }),
      });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithProviders(
      <WritableAddressBookPicker
        apiClient={apiClient}
        onChange={onChange}
        testID="ab-picker-fetch"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('ab-picker-fetch-error')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('ab-picker-fetch-retry'));

    await waitFor(() => {
      expect(screen.getByTestId('ab-picker-fetch-trigger')).toBeTruthy();
    });
    expect(onChange).toHaveBeenCalledWith('ab_personal', SAMPLE_BOOKS[0]);
  });

  it('renders an empty state when no writable address books exist', async () => {
    await renderWithProviders(
      <WritableAddressBookPicker
        books={[SAMPLE_BOOKS[2]!]}
        onChange={jest.fn()}
        testID="ab-picker-empty"
      />,
    );

    expect(screen.getByTestId('ab-picker-empty-empty')).toBeTruthy();
    expect(screen.getByText('No writable Address Book is available.')).toBeTruthy();
  });
});
