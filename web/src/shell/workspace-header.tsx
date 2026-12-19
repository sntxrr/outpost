/*
 * The Workspace Header: one 56px bar across the top of the window, above the
 * Navigation Rail. The Outpost mark sits on the left, search in the centre,
 * and + New, notifications and the User menu on the right.
 *
 * Search, + New and notifications are slots, each a component in its own
 * file that takes HeaderSlotProps (header-slots.ts). Fill a slot by editing
 * its file; this file stays as it is.
 */
import type { Ref } from 'react';
import { OutpostMark } from './outpost-mark';
import { shellNavigationProps } from './chrome';
import { HeaderNew } from './header-new';
import { HeaderNotifications } from './header-notifications';
import { HeaderSearch } from './header-search';
import type { HeaderSlotProps } from './header-slots';
import type { PhoneScrollSource } from './phone-header-scroll';
import { UserMenu } from './user-menu';
import { WorkbenchToggle } from '../workbench/workbench-stub';
import './workspace-header.css';

export function WorkspaceHeader({
  headerRef,
  phoneHidden = false,
  scrollSource = 'document',
  signingOut,
  signOut,
  ...slot
}: HeaderSlotProps & {
  headerRef?: Ref<HTMLElement>;
  phoneHidden?: boolean;
  scrollSource?: PhoneScrollSource;
  signingOut: boolean;
  signOut: () => void;
}) {
  return (
    <header
      ref={headerRef}
      className="workspace-header"
      data-testid="workspace-header"
      data-phone-hidden={phoneHidden ? 'true' : undefined}
      data-scroll-source={phoneHidden ? scrollSource : undefined}
      {...shellNavigationProps}
    >
      <div className="workspace-header-brand">
        <span className="brand-mark"><OutpostMark size={38} /></span>
        <span className="brand-label">Outpost</span>
      </div>
      <div className="workspace-header-search" data-testid="header-search-slot"><HeaderSearch {...slot} /></div>
      <div className="workspace-header-actions">
        <div className="workspace-header-slot" data-testid="header-new-slot"><HeaderNew {...slot} /></div>
        <div className="workspace-header-slot" data-testid="header-workbench-slot"><WorkbenchToggle {...slot} /></div>
        <div className="workspace-header-slot" data-testid="header-notifications-slot"><HeaderNotifications {...slot} /></div>
        <UserMenu {...slot} signingOut={signingOut} signOut={signOut} />
      </div>
    </header>
  );
}
