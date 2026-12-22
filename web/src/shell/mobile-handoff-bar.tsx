import { useLocation } from '@tanstack/react-router';
import { Smartphone, X } from 'lucide-react';
import { useState } from 'react';
import { IconButton } from '../components/ui/icon-button';
import {
  buildAndroidIntentUrl,
  dismissAndroidHandoff,
  isAndroidHandoffDismissed,
  isAndroidMobileBrowser,
  isMobileHandoffPath,
} from '../lib/mobile-app';
import './mobile-handoff-bar.css';

interface MobileHandoffBarProps {
  /** Override User-Agent for deterministic unit tests. */
  userAgent?: string;
  /** Override current Instance origin for deterministic unit tests. */
  origin?: string;
  /** Override localStorage for deterministic unit tests. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

/**
 * Compact, dismissible Android mobile-web "Open in Outpost" top bar rendered
 * only on signed-in Workspace routes in Android mobile/tablet browsers.
 * Updates its Chrome `intent://` link live as the router navigates.
 */
export function MobileHandoffBar({ userAgent, origin, storage }: MobileHandoffBarProps = {}) {
  const { pathname, searchStr } = useLocation({
    select: (location) => ({ pathname: location.pathname, searchStr: location.searchStr }),
  });
  const [dismissed, setDismissed] = useState<boolean>(() => isAndroidHandoffDismissed(storage));

  if (dismissed) return null;
  if (!isAndroidMobileBrowser(userAgent)) return null;
  if (!isMobileHandoffPath(pathname)) return null;

  const resolvedOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  if (!resolvedOrigin) return null;

  const intentHref = buildAndroidIntentUrl({
    origin: resolvedOrigin,
    pathAndQuery: `${pathname}${searchStr}`,
  });

  const handleDismiss = () => {
    dismissAndroidHandoff(storage);
    setDismissed(true);
    if (typeof document !== 'undefined') {
      document.getElementById('workspace-main')?.focus();
    }
  };

  return (
    <aside
      className="shell-notice mobile-handoff-bar"
      aria-label="Open in Outpost"
      data-testid="android-handoff-bar"
    >
      <span className="mobile-handoff-icon" aria-hidden="true">
        <Smartphone size={16} />
      </span>
      <div className="mobile-handoff-copy">
        <strong className="mobile-handoff-title">Outpost</strong>
        <span className="mobile-handoff-subtitle">Continue in the Android app</span>
      </div>
      <div className="mobile-handoff-actions">
        <a
          href={intentHref}
          className="primary-button mobile-handoff-open"
          data-testid="android-handoff-open"
        >
          Open in Outpost
        </a>
        <IconButton
          icon={X}
          size={16}
          label="Dismiss Open in Outpost banner"
          className="mobile-handoff-dismiss"
          data-testid="android-handoff-dismiss"
          onClick={handleDismiss}
        />
      </div>
    </aside>
  );
}
