import { useLocation } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

export function normalizeHash(raw?: string): string {
  return (raw ?? '').replace(/^#/, '');
}

export function readLocationKey(state: unknown): string {
  if (!state || typeof state !== 'object') return '';
  const record = state as { __TSR_key?: unknown; key?: unknown };
  if (typeof record.__TSR_key === 'string') return record.__TSR_key;
  if (typeof record.key === 'string') return record.key;
  return '';
}

/**
 * Manages a closed-by-default `<details>` disclosure that auto-opens whenever
 * its anchor hash is targeted via URL load, browser hashchange, or Ctrl+K
 * Settings search (including repeat jumps to the same hash).
 */
export function useHashTargetedDisclosure(anchorID: string) {
  const locationTarget = useLocation({
    select: (location) => `${normalizeHash(location.hash)}:${readLocationKey(location.state)}`,
  });
  const targeted = locationTarget.startsWith(`${anchorID}:`);
  const [open, setOpen] = useState(targeted);

  useEffect(() => {
    if (targeted) setOpen(true);
  }, [targeted, locationTarget]);

  useEffect(() => {
    const onHashChange = () => {
      if (normalizeHash(window.location.hash) === anchorID) {
        setOpen(true);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [anchorID]);

  return [open, setOpen] as const;
}
