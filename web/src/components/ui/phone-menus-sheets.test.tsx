import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { canDismissConfirmDialog, resolveConfirmDirtyState } from './confirm-dialog';
import { Menu, MenuItem, MenuTrigger, resolveMenuOpenState, stripFloatingPositionerProps } from './menu';

describe('Menu controlled state and phone sheet positioner helpers', () => {
  it('resolves controlled vs uncontrolled open state cleanly', () => {
    expect(resolveMenuOpenState(undefined, false)).toBe(false);
    expect(resolveMenuOpenState(undefined, true)).toBe(true);
    expect(resolveMenuOpenState(true, false)).toBe(true);
    expect(resolveMenuOpenState(false, true)).toBe(false);
  });

  it('strips Floating UI inline positioning styles on phone while preserving semantic props', () => {
    const positionerProps = {
      id: 'menu-pos',
      role: 'presentation' as const,
      className: 'menu-sheet-positioner',
      hidden: false,
      style: {
        position: 'absolute' as const,
        top: 0,
        left: 0,
        transform: 'translate3d(120px, 84px, 0px)',
      },
    };

    const openProps = stripFloatingPositionerProps(positionerProps, true);
    expect(openProps.id).toBe('menu-pos');
    expect(openProps.role).toBe('presentation');
    expect(openProps.className).toBe('menu-sheet-positioner');
    expect('style' in openProps).toBe(false);

    const closedProps = stripFloatingPositionerProps(positionerProps, false);
    expect(closedProps.style).toEqual({ pointerEvents: 'none' });
  });

  it('renders Menu trigger with controlled open prop cleanly during SSR', () => {
    const html = renderToStaticMarkup(
      <Menu
        open={false}
        onOpenChange={() => {}}
        label="Row actions"
        trigger={<MenuTrigger className="secondary-button">Actions</MenuTrigger>}
      >
        <MenuItem className="menu-item">Rename</MenuItem>
      </Menu>,
    );
    expect(html).toContain('Actions');
  });
});

describe('ConfirmDialog dirty-guard and busy dismissal rules', () => {
  it('computes explicit dirty state from busy and typeToConfirm typing', () => {
    // Busy always forces dirty protection.
    expect(resolveConfirmDirtyState({ busy: true, typed: '' })).toBe(true);
    expect(resolveConfirmDirtyState({ busy: true, typeToConfirm: 'work', typed: '' })).toBe(true);

    // typeToConfirm tracks whether the user has typed into the confirmation input.
    expect(resolveConfirmDirtyState({ busy: false, typeToConfirm: 'work', typed: '' })).toBe(false);
    expect(resolveConfirmDirtyState({ busy: false, typeToConfirm: 'work', typed: 'w' })).toBe(true);
    expect(resolveConfirmDirtyState({ busy: false, typeToConfirm: 'work', typed: 'work' })).toBe(true);

    // Plain idle confirmation falls back to automatic input/change detection.
    expect(resolveConfirmDirtyState({ busy: false, typed: '' })).toBeUndefined();
  });

  it('blocks all dismissal paths while busy, and blocks accidental gestures only on dirty phone sheets', () => {
    // While busy, every dismiss path (outside tap, swipe, Back, Escape, Cancel) is refused.
    for (const reason of ['outside-press', 'swipe-down', 'back', 'escape-key', 'close-press'] as const) {
      expect(canDismissConfirmDialog({ busy: true, dirty: true, reason, isPhone: true })).toBe(false);
      expect(canDismissConfirmDialog({ busy: true, dirty: false, reason, isPhone: false })).toBe(false);
    }

    // Dirty phone confirm sheet (e.g. typed into typeToConfirm) survives outside tap & swipe-down,
    // while explicit Cancel, Escape, and Back still close cleanly.
    expect(canDismissConfirmDialog({ busy: false, dirty: true, reason: 'outside-press', isPhone: true })).toBe(false);
    expect(canDismissConfirmDialog({ busy: false, dirty: true, reason: 'swipe-down', isPhone: true })).toBe(false);
    expect(canDismissConfirmDialog({ busy: false, dirty: true, reason: 'close-press', isPhone: true })).toBe(true);
    expect(canDismissConfirmDialog({ busy: false, dirty: true, reason: 'escape-key', isPhone: true })).toBe(true);
    expect(canDismissConfirmDialog({ busy: false, dirty: true, reason: 'back', isPhone: true })).toBe(true);

    // Clean phone confirm sheet dismisses on outside tap and swipe-down.
    expect(canDismissConfirmDialog({ busy: false, dirty: false, reason: 'outside-press', isPhone: true })).toBe(true);
    expect(canDismissConfirmDialog({ busy: false, dirty: false, reason: 'swipe-down', isPhone: true })).toBe(true);
  });
});
