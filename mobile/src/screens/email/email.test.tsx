import { fireEvent, render, screen, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppShell } from '@/navigation';
import { MailSettingsScreen } from '@/screens/settings/MailSettingsScreen';
import { syntheticMailThreads } from '@/synthetic';
import { ThemeProvider, type PaletteId, type SurfaceStyle } from '@/theme';

import { EmailScreen } from './EmailScreen';
import { resetMailPreferences } from './mail-preferences';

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
  const initialMetrics = {
    frame: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
  };
  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId={options.paletteId ?? 'graphite'}
        initialMode={options.mode ?? 'light'}
        initialSurface={options.surface ?? 'inset'}
      >
        <AppShell activeRoute="email" onNavigate={jest.fn()}>
          <EmailScreen />
        </AppShell>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('EmailScreen prototype', () => {
  afterEach(() => {
    resetMailPreferences();
    jest.restoreAllMocks();
  });

  it('renders synthetic threads on phone with ShellHeader mailbox picker, no redundant filter strip, and drill-in detail', async () => {
    await renderEmail({ width: 375, height: 667 });

    // ShellHeader title slot hosts the active mailbox picker (`Inbox 9 ▾`) with >=44pt touch target.
    const titleSlot = screen.getByTestId('shell-header-title-slot');
    const mailboxPicker = within(titleSlot).getByTestId('email-mailbox-picker');
    expect(StyleSheet.flatten(mailboxPicker.props.style).minHeight).toBeGreaterThanOrEqual(44);
    expect(screen.getByTestId('email-mailbox-picker-count').props.children).toBe(9);
    expect(screen.queryByTestId('shell-header-title')).toBeNull();

    // No redundant filter pill strip under ShellHeader; ShellHeader keeps its bottom hairline.
    expect(screen.queryByTestId('email-filter-bar')).toBeNull();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);

    // Opening the header mailbox picker exposes all 5 mailboxes with live counts (9, 3, 3, 1, 0).
    await fireEvent.press(mailboxPicker);
    expect(screen.getByTestId('email-mailbox-count-inbox').props.children).toBe(9);
    expect(screen.getByTestId('email-mailbox-count-unread').props.children).toBe(3);
    expect(screen.getByTestId('email-mailbox-count-starred').props.children).toBe(3);
    expect(screen.getByTestId('email-mailbox-count-drafts').props.children).toBe(1);
    expect(screen.getByTestId('email-mailbox-count-archive').props.children).toBe(0);
    await fireEvent.press(screen.getByTestId('email-mailbox-picker-backdrop'));

    const firstThread = syntheticMailThreads[0]!;
    expect(screen.getByTestId(`email-row-${firstThread.id}`)).toBeTruthy();
    expect(screen.getByTestId(`email-unread-dot-${firstThread.id}`)).toBeTruthy();
    expect(screen.getByTestId(`email-attachment-icon-${firstThread.id}`)).toBeTruthy();
    expect(screen.getByTestId(`email-count-pill-${firstThread.id}`)).toBeTruthy();

    // Single-pane phone starts on the list pane.
    expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
    expect(screen.queryByTestId('email-screen-detail-pane')).toBeNull();

    // Tap first thread to open its conversation -> ShellHeader restores its bottom hairline above Back bar.
    await fireEvent.press(screen.getByTestId(`email-row-${firstThread.id}`));

    expect(screen.queryByTestId('email-screen-list-pane')).toBeNull();
    expect(screen.getByTestId('email-screen-detail-pane')).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);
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
    expect(screen.queryByTestId(`email-unread-dot-${firstThread.id}`)).toBeNull();

    await fireEvent.press(screen.getByTestId('email-mailbox-picker'));
    expect(screen.getByTestId('email-mailbox-count-unread').props.children).toBe(2);
    await fireEvent.press(screen.getByTestId('email-mailbox-picker-backdrop'));
  });

  it('renders side-by-side two-pane layout on 1024pt tablet and appends a local reply', async () => {
    await renderEmail({ width: 1024, height: 768 }, { surface: 'inset' });

    expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
    expect(screen.getByTestId('email-screen-detail-pane')).toBeTruthy();
    expect(screen.queryByLabelText('Back to inbox')).toBeNull();
    // On 2-pane tablet, ShellHeader keeps its bottom hairline above the split panes.
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);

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

  it('updates state when starring, toggling read/unread, filtering via header picker, and archiving with Undo', async () => {
    await renderEmail({ width: 1024, height: 768 });

    const thirdThread = syntheticMailThreads[2]!; // Initially unread, unstarred, inbox

    // Star third thread -> Starred count becomes 4.
    await fireEvent.press(screen.getByTestId(`email-star-button-${thirdThread.id}`));

    // Quick-action mark read -> Unread count drops from 3 to 2.
    await fireEvent.press(screen.getByTestId(`email-quick-read-${thirdThread.id}`));

    // Filter to Starred via header picker -> shows 4 threads including thirdThread, updates header count.
    await fireEvent.press(screen.getByTestId('email-mailbox-picker'));
    expect(screen.getByTestId('email-mailbox-count-starred').props.children).toBe(4);
    expect(screen.getByTestId('email-mailbox-count-unread').props.children).toBe(2);
    await fireEvent.press(screen.getByTestId('email-mailbox-option-starred'));
    expect(screen.getByTestId(`email-row-${thirdThread.id}`)).toBeTruthy();
    expect(screen.getByTestId('email-mailbox-picker-count').props.children).toBe(4);

    // Switch back to Inbox via header picker.
    await fireEvent.press(screen.getByTestId('email-mailbox-picker'));
    await fireEvent.press(screen.getByTestId('email-mailbox-option-inbox'));
    expect(screen.getByTestId('email-mailbox-picker-count').props.children).toBe(9);

    // Archive thirdThread via quick action -> shows Undo banner and updates mailbox counts.
    await fireEvent.press(screen.getByTestId(`email-quick-archive-${thirdThread.id}`));

    expect(screen.queryByTestId(`email-row-${thirdThread.id}`)).toBeNull();
    expect(screen.getByTestId('email-mailbox-picker-count').props.children).toBe(8);
    expect(screen.getByTestId('email-undo-banner')).toBeTruthy();

    // Open header mailbox picker to confirm Archive count incremented to 1, then switch back.
    await fireEvent.press(screen.getByTestId('email-mailbox-picker'));
    expect(screen.getByTestId('email-mailbox-count-inbox').props.children).toBe(8);
    expect(screen.getByTestId('email-mailbox-count-archive').props.children).toBe(1);
    await fireEvent.press(screen.getByTestId('email-mailbox-option-archive'));
    expect(screen.getByTestId(`email-row-${thirdThread.id}`)).toBeTruthy();

    // Switch back to Inbox via picker and tap Undo -> thread returns to Inbox and banner closes.
    await fireEvent.press(screen.getByTestId('email-mailbox-picker'));
    await fireEvent.press(screen.getByTestId('email-mailbox-option-inbox'));
    await fireEvent.press(screen.getByTestId('email-undo-button'));
    expect(screen.getByTestId(`email-row-${thirdThread.id}`)).toBeTruthy();
    expect(screen.getByTestId('email-mailbox-picker-count').props.children).toBe(9);
    expect(screen.queryByTestId('email-undo-banner')).toBeNull();
  });

  it('controls sender avatar tiles from Mail settings', async () => {
    mockWindow(375, 667);
    const initialMetrics = {
      frame: { x: 0, y: 0, width: 375, height: 667 },
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
    };
    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <EmailScreen />
            <MailSettingsScreen />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    const firstId = syntheticMailThreads[0]!.id;

    // Avatars are shown by default.
    expect(screen.getByTestId(`email-avatar-${firstId}`)).toBeTruthy();

    // Toggling Show sender avatars in Mail settings hides them cleanly.
    await fireEvent.press(screen.getByTestId('mail-settings-avatars-row'));
    expect(screen.queryByTestId(`email-avatar-${firstId}`)).toBeNull();

    // Toggling again brings them back.
    await fireEvent.press(screen.getByTestId('mail-settings-avatars-row'));
    expect(screen.getByTestId(`email-avatar-${firstId}`)).toBeTruthy();
    await view.unmount();
  });

  it('applies unified Flat Architectural on tablets and single edge-to-edge phone look across palettes', async () => {
    const firstId = syntheticMailThreads[0]!.id;

    // Tablet always uses Flat Architectural (even if saved desktop surface is `inset` or `hybrid`).
    for (const [paletteId, mode, surface] of [
      ['tokyo-night', 'dark', 'inset'],
      ['stone', 'light', 'hybrid'],
      ['cobalt', 'dark', 'flat'],
    ] as const) {
      const tabletView = await renderEmail(
        { width: 1024, height: 768 },
        { paletteId, mode, surface },
      );
      const rootStyle = StyleSheet.flatten(
        screen.getByTestId('email-screen').props.style,
      );
      const rowStyle = StyleSheet.flatten(
        screen.getByTestId(`email-row-${firstId}`).props.style,
      );
      expect(screen.getByTestId('email-screen-divider')).toBeTruthy();
      expect(rootStyle.margin).toBe(0);
      expect(rootStyle.borderRadius).toBe(0);
      expect(rowStyle.borderRadius).toBe(0);
      expect(rowStyle.borderBottomWidth).toBe(1);
      await tabletView.unmount();
    }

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
