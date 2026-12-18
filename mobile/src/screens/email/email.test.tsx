import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';

import { syntheticMailThreads } from '@/synthetic';
import { ThemeProvider, type PaletteId, type SurfaceStyle } from '@/theme';

import { EmailScreen } from './EmailScreen';

function mockWindow(width: number, height: number) {
  return jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
}

async function renderEmail(
  viewport: { width: number; height: number },
  options: {
    paletteId?: PaletteId;
    mode?: 'light' | 'dark';
    surface?: SurfaceStyle;
  } = {},
) {
  mockWindow(viewport.width, viewport.height);
  return render(
    <ThemeProvider
      initialPaletteId={options.paletteId ?? 'graphite'}
      initialMode={options.mode ?? 'light'}
      initialSurface={options.surface ?? 'inset'}
    >
      <EmailScreen />
    </ThemeProvider>,
  );
}

describe('EmailScreen prototype', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders synthetic threads on phone, drills into thread conversation, expands earlier messages, and navigates back', async () => {
    await renderEmail({ width: 375, height: 667 });

    // Initial filter counts reflect syntheticMailThreads (9 inbox, 3 unread, 3 starred, 1 draft, 0 archive).
    expect(screen.getByTestId('email-filter-count-inbox').props.children).toBe(9);
    expect(screen.getByTestId('email-filter-count-unread').props.children).toBe(3);
    expect(screen.getByTestId('email-filter-count-starred').props.children).toBe(3);
    expect(screen.getByTestId('email-filter-count-drafts').props.children).toBe(1);
    expect(screen.getByTestId('email-filter-count-archive').props.children).toBe(0);

    const firstThread = syntheticMailThreads[0]!;
    expect(screen.getByTestId(`email-row-${firstThread.id}`)).toBeTruthy();
    expect(screen.getByTestId(`email-unread-dot-${firstThread.id}`)).toBeTruthy();
    expect(screen.getByTestId(`email-attachment-icon-${firstThread.id}`)).toBeTruthy();
    expect(screen.getByTestId(`email-count-pill-${firstThread.id}`)).toBeTruthy();

    // Single-pane phone starts on the list pane.
    expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
    expect(screen.queryByTestId('email-screen-detail-pane')).toBeNull();

    // Tap first thread to open its conversation.
    await fireEvent.press(screen.getByTestId(`email-row-${firstThread.id}`));

    expect(screen.queryByTestId('email-screen-list-pane')).toBeNull();
    expect(screen.getByTestId('email-screen-detail-pane')).toBeTruthy();
    expect(screen.getByTestId('email-thread-subject').props.children).toBe(
      firstThread.subject,
    );

    // Latest message is expanded by default; earlier read message expands on press.
    const earlierMessage = firstThread.messages[0]!;
    const earlierToggle = screen.getByTestId(`email-message-toggle-${earlierMessage.id}`);
    expect(earlierToggle.props.accessibilityState).toEqual({ expanded: false });
    await fireEvent.press(earlierToggle);
    expect(
      screen.getByTestId(`email-message-toggle-${earlierMessage.id}`).props
        .accessibilityState,
    ).toEqual({ expanded: true });
    expect(screen.getByTestId('email-attachment-chip-att_01')).toBeTruthy();

    // Back button has accessible label "Back to inbox" and returns to list with unread count decremented.
    const backButton = screen.getByLabelText('Back to inbox');
    await fireEvent.press(backButton);

    expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
    expect(screen.queryByTestId('email-screen-detail-pane')).toBeNull();
    expect(screen.getByTestId('email-filter-count-unread').props.children).toBe(2);
    expect(screen.queryByTestId(`email-unread-dot-${firstThread.id}`)).toBeNull();
  });

  it('renders side-by-side two-pane layout on 1024pt tablet and appends a local reply', async () => {
    await renderEmail({ width: 1024, height: 768 }, { surface: 'inset' });

    expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
    expect(screen.getByTestId('email-screen-detail-pane')).toBeTruthy();
    expect(screen.queryByLabelText('Back to inbox')).toBeNull();

    const secondThread = syntheticMailThreads[1]!;
    await fireEvent.press(screen.getByTestId(`email-row-${secondThread.id}`));
    expect(screen.getByTestId('email-thread-subject').props.children).toBe(
      secondThread.subject,
    );

    // Open inline reply composer and submit a prototype reply.
    await fireEvent.press(screen.getByTestId('email-thread-reply-button'));
    expect(screen.getByTestId('email-reply-composer')).toBeTruthy();
    await fireEvent.changeText(
      screen.getByTestId('email-reply-input'),
      'Looks great on both iPad and phone.',
    );
    await fireEvent.press(screen.getByTestId('email-reply-send'));

    expect(screen.queryByTestId('email-reply-composer')).toBeNull();
    expect(
      screen.getByTestId(`email-message-${secondThread.id}-reply-3`),
    ).toBeTruthy();
    expect(
      screen.getAllByText('Looks great on both iPad and phone.').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('updates state when starring, toggling read/unread, filtering, and archiving with Undo', async () => {
    await renderEmail({ width: 1024, height: 768 });

    const thirdThread = syntheticMailThreads[2]!; // Initially unread, unstarred, inbox
    expect(screen.getByTestId('email-filter-count-starred').props.children).toBe(3);

    // Star third thread -> Starred count becomes 4.
    await fireEvent.press(screen.getByTestId(`email-star-button-${thirdThread.id}`));
    expect(screen.getByTestId('email-filter-count-starred').props.children).toBe(4);

    // Quick-action mark read -> Unread count drops from 3 to 2.
    await fireEvent.press(screen.getByTestId(`email-quick-read-${thirdThread.id}`));
    expect(screen.getByTestId('email-filter-count-unread').props.children).toBe(2);

    // Filter to Starred -> shows 4 threads including thirdThread.
    await fireEvent.press(screen.getByTestId('email-filter-starred'));
    expect(screen.getByTestId(`email-row-${thirdThread.id}`)).toBeTruthy();

    // Switch back to Inbox and archive thirdThread via quick action -> shows Undo banner.
    await fireEvent.press(screen.getByTestId('email-filter-inbox'));
    await fireEvent.press(screen.getByTestId(`email-quick-archive-${thirdThread.id}`));

    expect(screen.queryByTestId(`email-row-${thirdThread.id}`)).toBeNull();
    expect(screen.getByTestId('email-filter-count-inbox').props.children).toBe(8);
    expect(screen.getByTestId('email-filter-count-archive').props.children).toBe(1);
    expect(screen.getByTestId('email-undo-banner')).toBeTruthy();

    // Tap Undo -> thread returns to Inbox and banner closes.
    await fireEvent.press(screen.getByTestId('email-undo-button'));
    expect(screen.getByTestId(`email-row-${thirdThread.id}`)).toBeTruthy();
    expect(screen.getByTestId('email-filter-count-inbox').props.children).toBe(9);
    expect(screen.getByTestId('email-filter-count-archive').props.children).toBe(0);
    expect(screen.queryByTestId('email-undo-banner')).toBeNull();
  });

  it('applies distinct Surface styles on tablet and single edge-to-edge phone look across palettes', async () => {
    const firstId = syntheticMailThreads[0]!.id;

    // Tablet Inset & Cards (Tokyo Night dark)
    const insetView = await renderEmail(
      { width: 1024, height: 768 },
      { paletteId: 'tokyo-night', mode: 'dark', surface: 'inset' },
    );
    const insetPaneStyle = StyleSheet.flatten(
      screen.getByTestId('email-screen-list-pane').props.style,
    );
    const insetRowStyle = StyleSheet.flatten(
      screen.getByTestId(`email-row-${firstId}`).props.style,
    );
    expect(insetPaneStyle.borderRadius).toBe(10);
    expect(insetRowStyle.borderRadius).toBe(10);
    await insetView.unmount();

    // Tablet Inset & Flat (hybrid)
    const hybridView = await renderEmail(
      { width: 1024, height: 768 },
      { paletteId: 'stone', mode: 'light', surface: 'hybrid' },
    );
    expect(screen.getByTestId('email-screen-divider')).toBeTruthy();
    const hybridRowStyle = StyleSheet.flatten(
      screen.getByTestId(`email-row-${firstId}`).props.style,
    );
    expect(hybridRowStyle.borderRadius).toBe(0);
    expect(hybridRowStyle.borderBottomWidth).toBe(1);
    await hybridView.unmount();

    // Tablet Flat Architectural
    const flatView = await renderEmail(
      { width: 1024, height: 768 },
      { paletteId: 'cobalt', mode: 'dark', surface: 'flat' },
    );
    const flatRootStyle = StyleSheet.flatten(
      screen.getByTestId('email-screen').props.style,
    );
    expect(flatRootStyle.margin).toBe(0);
    expect(flatRootStyle.borderRadius).toBe(0);
    await flatView.unmount();

    // Phone ignores saved `inset` Surface style and renders edge-to-edge tight rows.
    const phoneView = await renderEmail(
      { width: 375, height: 667 },
      { paletteId: 'evergreen', mode: 'light', surface: 'inset' },
    );
    const phoneRootStyle = StyleSheet.flatten(
      screen.getByTestId('email-screen').props.style,
    );
    const phoneRowStyle = StyleSheet.flatten(
      screen.getByTestId(`email-row-${firstId}`).props.style,
    );
    expect(phoneRootStyle.margin).toBe(0);
    expect(phoneRowStyle.borderRadius).toBe(0);
    expect(phoneRowStyle.paddingHorizontal).toBe(12);
    await phoneView.unmount();
  });
});
