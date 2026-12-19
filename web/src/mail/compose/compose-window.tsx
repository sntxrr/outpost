import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Standalone } from '../../account/standalone';
import { preferencesQuery } from '../../api/queries';
import { APIError } from '../../api/result';
import { applyServerAppearance, useAppearanceSyncEnabled } from '../../appearance/use-appearance';
import { readOverlayHistoryStack } from '../../lib/overlay-history';
import { isPhoneViewport, useIsPhone } from '../../lib/phone';
import { useMailAccounts } from '../accounts-query';
import { useMailIdentities } from '../identities';
import { ComposeSheet, showDraftSavedToast } from './compose-sheet';
import { getDraft } from './drafts';
import { seedFromDraft, type ComposeSession } from './store';
import './compose.css';

let cancelPendingSavedDraftToast: (() => void) | null = null;

function scheduleDraftSavedToastWhenHostMounts(
  draftID: string,
  history: { subscribe: (cb: () => void) => () => void },
) {
  cancelPendingSavedDraftToast?.();
  cancelPendingSavedDraftToast = null;
  if (typeof document === 'undefined') return;
  if (document.querySelector('[data-testid="toast-viewport"]')) {
    showDraftSavedToast(draftID);
    return;
  }
  let settled = false;
  let unsubHistory: (() => void) | null = null;
  const cleanup = () => {
    if (settled) return;
    settled = true;
    observer.disconnect();
    unsubHistory?.();
    unsubHistory = null;
    if (cancelPendingSavedDraftToast === cleanup) {
      cancelPendingSavedDraftToast = null;
    }
  };
  const observer = new MutationObserver(() => {
    if (document.querySelector('[data-testid="toast-viewport"]')) {
      cleanup();
      showDraftSavedToast(draftID);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  unsubHistory = history.subscribe(() => {
    if (document.querySelector('[data-testid="toast-viewport"]')) {
      cleanup();
      showDraftSavedToast(draftID);
      return;
    }
    cleanup();
  });
  cancelPendingSavedDraftToast = cleanup;
}

// A draft popped out of the docked sheet into its own browser window (desktop)
// or visited directly at /compose/$draftId (including full-screen on phone).
export function ComposeWindow({ userID, draftID }: { userID: string; draftID: string }) {
  const router = useRouter();
  const navigate = useNavigate();
  const isPhone = useIsPhone();
  const [isPopoutWindow] = useState(() => typeof window !== 'undefined' && Boolean(window.opener));
  const [finished, setFinished] = useState(false);
  const [leavingToMail, setLeavingToMail] = useState(false);
  const pendingPopUnsubRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    pendingPopUnsubRef.current?.();
    pendingPopUnsubRef.current = null;
  }, []);
  const [isNewSession] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') !== '1') return false;
    // Strip the flag after first read so reloads or reopened history entries
    // treat the draft as a reopened draft rather than a current-session new one.
    params.delete('new');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
    );
    return true;
  });
  // Load accounts and identities in parallel with the draft so signature
  // matching is ready before a popped-out new draft can be closed.
  const accountsQuery = useMailAccounts(userID);
  const identitiesQuery = useMailIdentities(userID);
  const { data, error } = useQuery({
    queryKey: ['mail', 'drafts', draftID],
    queryFn: () => getDraft(draftID),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  // Keep the pop-out window in sync with the user's saved Surface, theme and
  // mode even when opened directly without visiting the Workspace first.
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const appearanceSyncEnabled = useAppearanceSyncEnabled();
  useEffect(() => {
    if (prefs) applyServerAppearance({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface });
  }, [prefs, appearanceSyncEnabled]);

  useEffect(() => {
    document.title = 'New message · Outpost';
  }, []);

  const session = useMemo<ComposeSession | null>(
    () => (data ? { key: 0, seed: seedFromDraft(data), placement: 'docked' } : null),
    [data],
  );

  if (leavingToMail) {
    return null;
  }
  if (finished) {
    return <Standalone title="This message is closed">You can close this window.</Standalone>;
  }
  if (error) {
    const gone = error instanceof APIError && error.status === 404;
    return <Standalone title={gone ? 'This draft is gone' : 'Could not open this draft'}>{gone ? 'It was sent or discarded.' : error.message}</Standalone>;
  }
  const waitingForIdentities = isNewSession && (accountsQuery.isPending || (accountsQuery.isSuccess && identitiesQuery.isPending));
  if (!session || waitingForIdentities) return <Standalone title="Opening draft…" loading />;

  return (
    <ComposeSheet
      userID={userID}
      session={session}
      mode="window"
      isNewSession={isNewSession}
      isPopoutWindow={isPopoutWindow}
      onDone={(result) => {
        if (!isPopoutWindow && (isPhone || isPhoneViewport())) {
          const savedDraftID = result?.savedDraftID ?? null;
          const goToMail = () => {
            void navigate({ to: '/mail', replace: true }).then(() => {
              if (savedDraftID) scheduleDraftSavedToastWhenHostMounts(savedDraftID, router.history);
            });
          };
          // Unmount ComposeSheet first so its useOverlayHistory cleanup cancels
          // any pending rAF re-arm and pops any live overlay entry back to the
          // base /compose/$draftId entry; then replace /compose/$draftId itself
          // with /mail so pressing Back again never loops back into Compose.
          const hasOverlayOnTop = readOverlayHistoryStack(router.history.location.state).length > 0;
          setLeavingToMail(true);
          if (!hasOverlayOnTop) {
            goToMail();
            return;
          }
          pendingPopUnsubRef.current?.();
          const unsub = router.history.subscribe(({ location }) => {
            if (readOverlayHistoryStack(location.state).length === 0) {
              unsub();
              if (pendingPopUnsubRef.current === unsub) pendingPopUnsubRef.current = null;
              goToMail();
            }
          });
          pendingPopUnsubRef.current = unsub;
          return;
        }
        setFinished(true);
        window.close();
      }}
    />
  );
}
