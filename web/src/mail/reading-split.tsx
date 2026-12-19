import {
  useLayoutEffect,
  useRef,
  type ReactNode,
} from 'react';
import type { components } from '../api/schema';
import { SplitPane } from '../components/ui/split-pane';
import { PHONE_MEDIA_QUERY, isPhoneViewport, useIsPhone } from '../lib/phone';
import './reading-split.css';

export type MailLayout = components['schemas']['Preferences']['mail_layout'];

/** On a phone viewport the list and the reader stack, whatever the layout. */
export const STACKED_QUERY = PHONE_MEDIA_QUERY;

const limits = {
  right_split: { listMin: 16, readerMin: 22, defaultSize: '20rem' },
  bottom_split: { listMin: 8, readerMin: 10, defaultSize: '40%' },
} as const;

type SplitLayout = keyof typeof limits;

function isSplit(layout: MailLayout): layout is SplitLayout {
  return layout === 'right_split' || layout === 'bottom_split';
}

export function isStackedViewport(): boolean {
  return isPhoneViewport();
}

/** True on a phone viewport, where Mail shows one screen at a time. */
export function useStackedViewport(): boolean {
  return useIsPhone();
}

/**
 * The Email work surface: a message list and a reader.
 *
 * - `right_split` and `bottom_split` show both panes with a separator the User
 *   can drag, or focus and move with the arrow keys. Sizes are remembered per
 *   layout in this browser.
 * - `list` shows one pane at a time: the list, then the reader once `reading`
 *   is true. On a phone viewport every layout behaves this way.
 *
 * Mount anything that belongs beside the list (a conversation view, a docked
 * reply composer) inside `reader`; it fills the pane and gets the pane's height
 * as a size container named `mail-reader`.
 */
export function MailReadingSplit({
  layout,
  reading,
  list,
  reader,
}: {
  layout: MailLayout;
  /** True when the reader has something to show. Drives the stacked flow. */
  reading: boolean;
  list: ReactNode;
  reader: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);

  const splitLayout = isSplit(layout) ? layout : null;
  const activeLimits = splitLayout ? limits[splitLayout] : limits.right_split;

  // In the one-pane flow, move focus with the view: into the reader when a
  // message opens, and back to where the User was in the list when it closes.
  const lastListFocusRef = useRef<HTMLElement | null>(null);
  const wasReadingRef = useRef(reading);
  useLayoutEffect(() => {
    const wasReading = wasReadingRef.current;
    wasReadingRef.current = reading;
    if (wasReading === reading) return;
    if (layout !== 'list' && !isStackedViewport()) return;
    const active = document.activeElement as HTMLElement | null;
    if (reading) {
      if (active && listRef.current?.contains(active)) {
        lastListFocusRef.current = active;
        readerRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    // The reader's content (and the Back button with it) may already be gone,
    // which leaves focus on the body.
    if (!active || active === document.body || readerRef.current?.contains(active)) {
      const previous = lastListFocusRef.current;
      if (previous?.isConnected && listRef.current?.contains(previous)) previous.focus();
      else listRef.current?.focus({ preventScroll: true });
    }
  }, [layout, reading]);

  return (
    <SplitPane
      orientation={splitLayout === 'bottom_split' ? 'horizontal' : 'vertical'}
      resizable={splitLayout !== null}
      storageKey={splitLayout ? `outpost.mail.split.${splitLayout}` : undefined}
      minPrimaryRem={activeLimits.listMin}
      minSecondaryRem={activeLimits.readerMin}
      defaultSize={activeLimits.defaultSize}
      separatorLabel="Resize message list"
      className="mail-split"
      primaryClassName="mail-split-pane mail-split-list"
      secondaryClassName="mail-split-pane mail-split-reader"
      separatorClassName="mail-split-separator"
      primaryRef={listRef}
      secondaryRef={readerRef}
      paneTabIndex={-1}
      testID="mail-split"
      dataAttributes={{
        'data-layout': layout,
        'data-reading': reading ? 'true' : 'false',
      }}
      primary={list}
      secondary={reader}
    />
  );
}
