/**
 * Long-press gestures for the sandboxed Markdown editor web view.
 *
 * - Long-press a `#tag` pill → search that tag.
 * - Long-press an Item Link pill → native Edit / Copy menu.
 *
 * A plain tap keeps doing what it did before (Item Links open, tags place the
 * cursor). The press is cancelled when the finger moves (scrolling), and the
 * click that follows a completed long-press is swallowed so the link does not
 * also open.
 */

export const LONG_PRESS_MS = 480;
export const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

export type LongPressTarget =
  | { readonly kind: 'tag'; readonly tag: string }
  | {
      readonly kind: 'item-link';
      readonly uri: string;
      readonly label: string;
      readonly element: HTMLElement;
    };

export interface LongPressTimers {
  readonly set: (fn: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
}

const defaultTimers: LongPressTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Finds the tag or Item Link pill under an event target, if any. */
export function findLongPressTarget(
  start: EventTarget | null,
  resolveItemLinkUri: (element: HTMLElement) => string | null,
): LongPressTarget | null {
  const element = start instanceof Element ? start : start instanceof Node ? start.parentElement : null;
  if (!element) return null;
  const tag = element.closest<HTMLElement>('.cm-styled-tag[data-tag]');
  if (tag?.dataset.tag) return { kind: 'tag', tag: tag.dataset.tag };
  const link = element.closest<HTMLElement>('.cm-styled-item-link');
  if (link) {
    const uri = resolveItemLinkUri(link);
    if (!uri) return null;
    const label =
      link.querySelector<HTMLElement>('.cm-styled-item-link-trigger')?.textContent?.trim() ??
      link.textContent?.trim() ??
      '';
    return { kind: 'item-link', uri, label, element: link };
  }
  return null;
}

export interface LongPressOptions {
  readonly onLongPress: (target: LongPressTarget) => void;
  readonly resolveItemLinkUri: (element: HTMLElement) => string | null;
  readonly timers?: LongPressTimers;
  readonly delayMs?: number;
}

/** Installs long-press handling on `root`; returns a disposer. */
export function installLongPress(root: HTMLElement, options: LongPressOptions): () => void {
  const timers = options.timers ?? defaultTimers;
  const delayMs = options.delayMs ?? LONG_PRESS_MS;
  let timer: unknown = null;
  let startX = 0;
  let startY = 0;
  let suppressClickUntilNextPress = false;

  const cancel = () => {
    if (timer !== null) {
      timers.clear(timer);
      timer = null;
    }
  };

  const fire = (target: LongPressTarget) => {
    timer = null;
    suppressClickUntilNextPress = true;
    options.onLongPress(target);
  };

  const onTouchStart = (event: TouchEvent) => {
    cancel();
    suppressClickUntilNextPress = false;
    if (event.touches.length !== 1) return;
    const target = findLongPressTarget(event.target, options.resolveItemLinkUri);
    if (!target) return;
    const touch = event.touches[0]!;
    startX = touch.clientX;
    startY = touch.clientY;
    timer = timers.set(() => fire(target), delayMs);
  };

  const onTouchMove = (event: TouchEvent) => {
    if (timer === null) return;
    const touch = event.touches[0];
    if (!touch) return;
    if (
      Math.abs(touch.clientX - startX) > LONG_PRESS_MOVE_TOLERANCE_PX ||
      Math.abs(touch.clientY - startY) > LONG_PRESS_MOVE_TOLERANCE_PX
    ) {
      cancel();
    }
  };

  const onTouchEnd = (event: TouchEvent) => {
    cancel();
    // Stop the synthetic mouse/click sequence so the pill does not also open.
    // With it stopped no click follows, so the next real click (a trackpad on
    // iPad, say) must not be swallowed.
    if (suppressClickUntilNextPress && event.cancelable) {
      event.preventDefault();
      suppressClickUntilNextPress = false;
    }
  };

  const onClick = (event: MouseEvent) => {
    if (!suppressClickUntilNextPress) return;
    suppressClickUntilNextPress = false;
    event.preventDefault();
    event.stopPropagation();
  };

  // iOS and Android raise `contextmenu` for a long-press on some elements; treat
  // it as the same gesture and keep the system text menu off the pill.
  const onContextMenu = (event: MouseEvent) => {
    const target = findLongPressTarget(event.target, options.resolveItemLinkUri);
    if (!target) return;
    event.preventDefault();
    if (timer !== null || !suppressClickUntilNextPress) {
      cancel();
      fire(target);
    }
  };

  root.addEventListener('touchstart', onTouchStart, { passive: true });
  root.addEventListener('touchmove', onTouchMove, { passive: true });
  root.addEventListener('touchend', onTouchEnd);
  root.addEventListener('touchcancel', cancel);
  root.addEventListener('click', onClick, true);
  root.addEventListener('contextmenu', onContextMenu);

  return () => {
    cancel();
    root.removeEventListener('touchstart', onTouchStart);
    root.removeEventListener('touchmove', onTouchMove);
    root.removeEventListener('touchend', onTouchEnd);
    root.removeEventListener('touchcancel', cancel);
    root.removeEventListener('click', onClick, true);
    root.removeEventListener('contextmenu', onContextMenu);
  };
}
