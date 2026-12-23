import { ArrowLeft, CalendarPlus, Clock, ExternalLink, Maximize2, Minimize2, Minus, Smile, Trash2, X } from 'lucide-react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { apiClient } from '../../api/client';
import { preferencesQuery, useCapabilities } from '../../api/queries';
import { requireData } from '../../api/result';
import { calendarsQuery } from '../../calendar/calendars-query';
import { getInvitationCalendars, resolveInvitationCalendarID } from '../../calendar/event-actions';
import { EmojiPickerPopover } from '../../components/emoji';
import { IconButton } from '../../components/ui/icon-button';
import { closeToast, showToast } from '../../components/ui/toast';
import '../../components/ui/dialog.css';
import type { Item } from '../../drive/listing';
import type { ShareLink } from '../../drive/shares';
import { formatSize } from '../../drive/format-size';
import { useDateTimePreferences } from '../../lib/date-time';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../../lib/overlay-history';
import { isPhoneViewport, useIsPhone } from '../../lib/phone';
import { useMailAccounts } from '../accounts-query';
import { useMailSignatures, type MailSignature } from '../api';
import { formatFollowUpTime } from '../follow-ups-times';
import { undoAndReopen } from '../outbox/outbox';
import { AttachButton, AttachmentChips, messageLimit, SizeWarning, useFileDrop, type PendingUpload } from './attachments';
import {
  attachFromDrive,
  attachmentFromDraft,
  inlineImageFromDraft,
  isBlank,
  isDiscardableNewDraft,
  mergePendingRecipients,
  sendDraft,
  shouldForceSaveDraftOnClose,
  shouldShowPhoneDraftSavedToast,
  uploadAttachment,
  type ComposeFields,
  type DraftRef,
  type DriveAttachOutcome,
  type MailDraftCalendarInvite,
  type MailFollowUpSpec,
} from './drafts';
import { ComposeDriveActions } from './drive-attach';
import { SaveConflict, SaveStatus, useAutosave, useDraft } from './autosave';
import { ComposeEditor, SignatureMenu } from './editor';
import {
  clampExpandedHeight,
  defaultExpandedHeight,
  expandedHeightBounds,
  expandedResizeKeyAction,
  symmetricExpandedHeight,
  type VerticalResizeEdge,
} from './expanded-resize';
import { resolveEmojiPickerFinalFocus } from './compose-emoji';
import { chosenIdentity, defaultFromAccountID, FromPicker, type FromChoice } from './from-picker';
import { cannotSendReason, useMailIdentities, useOwnName } from '../identities';
import { estimateComposeMessageBytes, pinCursor, resolveDefaultInlineImageWidth, type InlineImageSizePreset } from './inline-image';
import { persistInlineImageSize } from './inline-image-pref';
import {
  defaultCalendarInvite,
  hasFilledInviteDetails,
  InviteRemoveWarning,
  InviteStrip,
  validateCalendarInviteForSend,
  type CalendarsLoadState,
} from './invite-strip';
import { hasFormatting, htmlToPlainText, plainTextToHTML, PlainTextBody, PlainTextSwitch, PlainTextWarning, type PlainTextBodyHandle } from './plain-text';
import type { Editor } from '@tiptap/react';
import { QuotedOriginal } from './quoted-original';
import {
  applySignatureHTML,
  applySignatureText,
  matchingSignatureIDHTML,
  matchingSignatureIDText,
  signatureContent,
  signatureOf,
  swapSignatureHTML,
  swapSignatureText,
} from './signature';
import { addressOf, isValidRecipient, RecipientField } from './recipient-field';
import { formatRecipient, type RecipientSuggestion } from './recipient-suggestions';
import {
  candidateDismissKey,
  evaluateSendChecks,
  extractComposeAnalysis,
  extractNamedRecipientCandidates,
  getSessionDismissals,
  isCandidateAlreadyCovered,
  normalizeForRecipientMatch,
  recordSessionDismissal,
  SEND_CHECKS_DEBOUNCE_MS,
} from './send-checks';
import { SendChecksStrip } from './send-checks-strip';
import { SendToast } from './send-toast';
import {
  evaluateSuggestedFollowUp,
  SUGGEST_FOLLOW_UP_DEBOUNCE_MS,
} from './follow-up-suggestion';
import { ScheduleMenu, type FollowUpCustomPromptOptions } from '../scheduled/schedule-menu';
import { scheduledKey } from '../scheduled/scheduled';
import { formatScheduledTime, userTimeZone } from '../time-presets';
import {
  announceSent, hasInlineHost, openCompose, openDraft, resolveComposeMinimized, subscribeDiscardedDrafts, takeUndoRequest, useCompose,
  type ComposeSeed, type ComposeSession, type ReplyKind, type ReplyOrigin,
} from './store';
import { composeSeedFromMailto, MAILTO_HANDLER_PATH, type ParsedMailto } from '../mailto';
import './compose.css';

export type { ComposeFields } from './drafts';

let lastDraftSavedToastID: string | null = null;

function clearDraftSavedToast() {
  if (lastDraftSavedToastID) {
    closeToast(lastDraftSavedToastID);
    lastDraftSavedToastID = null;
  }
}

export function showDraftSavedToast(draftID: string) {
  clearDraftSavedToast();
  lastDraftSavedToastID = showToast({
    message: 'Draft saved',
    action: {
      label: 'Open',
      run: () => {
        lastDraftSavedToastID = null;
        void openDraft(draftID).catch(() => {
          showToast({ message: 'Could not open this draft.', tone: 'error' });
        });
      },
    },
  });
}

function readPendingRecipients(container: HTMLElement | null): Partial<Record<'to' | 'cc' | 'bcc', string>> {
  const pending: Partial<Record<'to' | 'cc' | 'bcc', string>> = {};
  if (!container) return pending;
  for (const input of container.querySelectorAll<HTMLInputElement>('.compose-chip-input input[data-recipient-field]')) {
    const value = input.value.trim();
    if (!value) continue;
    const field = input.dataset.recipientField;
    if (field === 'to' || field === 'cc' || field === 'bcc') {
      pending[field] = value;
    }
  }
  return pending;
}

// Opens the docked composer pre-filled from a parsed RFC 6068 mailto: URI.
export function openMailtoCompose(parsed: ParsedMailto): Promise<boolean> {
  return openCompose({
    ...composeSeedFromMailto(parsed),
    ...(isPhoneViewport() ? { persistOnClose: true } : {}),
  });
}

function initialFields(session: ComposeSession): ComposeFields {
  const { seed } = session;
  const initialInvite = seed.calendarInvite
    ? { ...seed.calendarInvite }
    : seed.startWithInvite
      ? defaultCalendarInvite({ calendarID: '', timezone: userTimeZone(undefined) })
      : null;
  return {
    accountID: seed.accountID ?? '',
    identityID: seed.identityID ?? '',
    to: seed.to ?? [],
    cc: seed.cc ?? [],
    bcc: seed.bcc ?? [],
    subject: seed.subject ?? '',
    bodyHTML: seed.bodyHTML ?? '',
    quoteHTML: seed.quoteHTML ?? '',
    source: seed.reply ? { messageID: seed.reply.messageID, kind: seed.reply.kind } : null,
    attachments: seed.attachments ?? [],
    inlineImages: seed.inlineImages ?? [],
    plainText: seed.plainText ?? null,
    bodyText: seed.bodyText ?? '',
    calendarInvite: initialInvite,
    followUp: seed.followUp ? { ...seed.followUp } : null,
  };
}

// The images a message can show in its body. Other images attach as files.
const inlineImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// What an inline reply hands the docked sheet when the user leaves its
// conversation, minimizes, or expands it, so nothing typed is lost.
function seedFromFields(
  fields: ComposeFields,
  session: ComposeSession,
  draftRef?: DraftRef | null,
  editorSelection?: { from: number; to: number },
): ComposeSeed {
  const { source: _source, ...rest } = fields;
  return {
    ...session.seed,
    ...rest,
    startWithInvite: undefined,
    draft: draftRef ?? undefined,
    editorSelection,
  };
}

const replyTitles: Record<ReplyKind, string> = { reply: 'Reply', reply_all: 'Reply all', forward: 'Forward' };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function formatArmedFollowUpLabel(
  spec: MailFollowUpSpec,
  zone: string,
  dateTimePrefs: ReturnType<typeof useDateTimePreferences>,
): string {
  if (spec.preset === '2d') return 'Follow up in 2 days if no reply';
  if (spec.preset === '3d') return 'Follow up in 3 days if no reply';
  if (spec.preset === '1w') return 'Follow up in 1 week if no reply';
  if (spec.remind_at) {
    const parsed = new Date(spec.remind_at);
    if (!Number.isNaN(parsed.getTime())) {
      return `Follow up ${formatFollowUpTime(parsed, zone, dateTimePrefs)} if no reply`;
    }
  }
  return 'Follow up if no reply';
}

type Status = { text: string; error?: boolean } | null;

// The composer. Docked, it is a non-modal popover dialog in the bottom-right
// corner of the workspace shell, so the rest of the app stays usable beside
// it and it stays open when the user switches pillars. Inline, a reply sits
// above the message it answers. Popped out, the same form fills
// its own browser window.
export function ComposeSheet({
  userID, session, mode = 'docked', isNewSession, isPopoutWindow = false, onDone, onInlineMount,
}: {
  userID: string;
  session: ComposeSession;
  mode?: 'docked' | 'inline' | 'window';
  isNewSession?: boolean;
  isPopoutWindow?: boolean;
  onDone?: (result?: { savedDraftID?: string | null }) => void;
  onInlineMount?: (key: number) => void;
}) {
  const isReopenedDraft = isNewSession !== undefined ? !isNewSession : session.seed.draft !== undefined;
  const isPhone = useIsPhone();
  const pathname = useLocation({ select: (location) => location.pathname });
  const storedView = useCompose((s) => s.view);
  const setView = useCompose((s) => s.setView);
  const expandedHeight = useCompose((s) => s.expandedHeight);
  const setExpandedHeight = useCompose((s) => s.setExpandedHeight);
  const closeSession = useCompose((s) => s.close);
  const setFlush = useCompose((s) => s.setFlush);
  const setSending = useCompose((s) => s.setSending);
  const dock = useCompose((s) => s.dock);
  const setCapture = useCompose((s) => s.setCapture);
  const setActiveDraftID = useCompose((s) => s.setActiveDraftID);
  const setDraftStatus = useCompose((s) => s.setDraftStatus);
  const view = mode === 'docked' ? storedView : mode;
  const minimized = mode === 'docked' && resolveComposeMinimized(storedView, isPhone);
  const done = useCallback(
    (result?: { savedDraftID?: string | null }) => (onDone ? onDone(result) : closeSession(session.key)),
    [onDone, closeSession, session.key],
  );
  useEffect(() => {
    clearDraftSavedToast();
  }, []);
  useEffect(() => {
    if (isPhone && mode === 'docked' && storedView === 'minimized') {
      setView('docked');
    }
  }, [isPhone, mode, setView, storedView]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const windowRef = useRef<HTMLElement>(null);
  const toInputRef = useRef<HTMLInputElement>(null);
  const subjectInputRef = useRef<HTMLInputElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const scheduleOpenMenuRef = useRef<(() => void) | null>(null);
  const followUpCustomRef = useRef<((options?: FollowUpCustomPromptOptions) => void) | null>(null);
  const checkStripRef = useRef<HTMLDivElement>(null);
  const insertedShareURLsRef = useRef<Set<string>>(new Set());
  const sheetID = useId();
  const titleID = useId();
  const bodyLabelID = useId();

  // Symmetric vertical resize for desktop/tablet expanded mode.
  const readViewportMetrics = useCallback(() => {
    if (typeof window === 'undefined') return { height: 900, remPx: 16 };
    const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    return { height: window.innerHeight || 900, remPx };
  }, []);
  const [viewportMetrics, setViewportMetrics] = useState(readViewportMetrics);
  const [resizingEdge, setResizingEdge] = useState<VerticalResizeEdge | null>(null);
  const resizingRef = useRef(false);
  const resizePointerIDRef = useRef<number | null>(null);
  const resizeEdgeRef = useRef<VerticalResizeEdge | null>(null);
  const resizeStartYRef = useRef(0);
  const resizeStartHeightRef = useRef(0);
  const resizePrevFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (isPhone || mode !== 'docked' || view !== 'expanded') return undefined;
    const onResize = () => setViewportMetrics(readViewportMetrics());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [isPhone, mode, readViewportMetrics, view]);
  useEffect(() => {
    if (view !== 'expanded' && resizingRef.current) {
      resizingRef.current = false;
      resizePointerIDRef.current = null;
      resizeEdgeRef.current = null;
      resizePrevFocusRef.current = null;
      setResizingEdge(null);
    }
  }, [view]);
  const expandedBounds = useMemo(
    () => expandedHeightBounds(viewportMetrics.height, viewportMetrics.remPx),
    [viewportMetrics.height, viewportMetrics.remPx],
  );
  const effectiveExpandedHeight = expandedHeight === null
    ? defaultExpandedHeight(viewportMetrics.height, viewportMetrics.remPx)
    : clampExpandedHeight(expandedHeight, viewportMetrics.height, viewportMetrics.remPx);
  const handleResizePointerDown = useCallback((edge: VerticalResizeEdge, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || resizingRef.current) return;
    event.preventDefault();
    const activeEl = document.activeElement;
    resizePrevFocusRef.current =
      activeEl instanceof HTMLElement
      && dialogRef.current?.contains(activeEl)
      && !activeEl.classList.contains('compose-resize-handle')
        ? activeEl
        : null;
    const { height: vh, remPx } = readViewportMetrics();
    const measured = dialogRef.current?.getBoundingClientRect().height;
    const startHeight = measured && measured > 0
      ? measured
      : (expandedHeight ?? defaultExpandedHeight(vh, remPx));
    resizePointerIDRef.current = event.pointerId;
    resizeEdgeRef.current = edge;
    resizeStartYRef.current = event.clientY;
    resizeStartHeightRef.current = startHeight;
    resizingRef.current = true;
    setResizingEdge(edge);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in unit tests may not have an active pointer ID.
    }
  }, [expandedHeight, readViewportMetrics]);
  const handleResizePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizingRef.current || !resizeEdgeRef.current) return;
    if (resizePointerIDRef.current !== null && event.pointerId !== resizePointerIDRef.current) return;
    const { height: vh, remPx } = readViewportMetrics();
    const deltaY = event.clientY - resizeStartYRef.current;
    const raw = symmetricExpandedHeight(resizeEdgeRef.current, resizeStartHeightRef.current, deltaY);
    setExpandedHeight(clampExpandedHeight(raw, vh, remPx));
  }, [readViewportMetrics, setExpandedHeight]);
  const finishResize = useCallback((event?: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizingRef.current) return;
    if (event && resizePointerIDRef.current !== null && event.pointerId !== resizePointerIDRef.current) return;
    resizingRef.current = false;
    resizePointerIDRef.current = null;
    resizeEdgeRef.current = null;
    setResizingEdge(null);
    const prevFocus = resizePrevFocusRef.current;
    resizePrevFocusRef.current = null;
    if (prevFocus && prevFocus.isConnected) {
      prevFocus.focus({ preventScroll: true });
    }
  }, []);
  const handleResizeKeyDown = useCallback((edge: VerticalResizeEdge, event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { height: vh, remPx } = readViewportMetrics();
    const bounds = expandedHeightBounds(vh, remPx);
    const measured = dialogRef.current?.getBoundingClientRect().height;
    const currentHeight = expandedHeight !== null
      ? clampExpandedHeight(expandedHeight, vh, remPx)
      : Math.round(measured && measured > 0 ? measured : defaultExpandedHeight(vh, remPx));
    const result = expandedResizeKeyAction(event.key, {
      edge,
      current: currentHeight,
      bounds,
      shiftKey: event.shiftKey,
    });
    if (!result.handled) return;
    event.preventDefault();
    event.stopPropagation();
    setExpandedHeight(result.next);
  }, [expandedHeight, readViewportMetrics, setExpandedHeight]);
  const accounts = useMailAccounts(userID).data;
  const sendable = (accounts ?? []).filter((account) => account.has_smtp);

  const [fields, setFields] = useState<ComposeFields>(() => initialFields(session));
  const [showCc, setShowCc] = useState(fields.cc.length > 0);
  const [showBcc, setShowBcc] = useState(fields.bcc.length > 0);
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState(false);
  // Quoting inline rewrites the body, so the editor starts over from it.
  const [editorKey, setEditorKey] = useState(0);
  const sendingNow = useRef(false);
  const closingNow = useRef(false);
  const closeFailed = useRef(false);
  const editorRef = useRef<Editor | null>(null);
  const plainBodyRef = useRef<PlainTextBodyHandle | null>(null);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const uploadsCountRef = useRef(0);
  uploadsCountRef.current = uploads.length;
  const uploading = useRef(0);
  // The cancel function of each upload still on its way, by upload key.
  // Closing the composer cancels them: nothing is left to show the file.
  const cancelUploads = useRef(new Map<string, () => void>());
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    const cancels = cancelUploads.current;
    return () => {
      live.current = false;
      for (const cancel of cancels.values()) cancel();
      cancels.clear();
    };
  }, []);
  const capabilities = useCapabilities(userID).data;
  const queryClient = useQueryClient();
  const prefsQuery = useQuery(preferencesQuery(userID));
  const prefs = prefsQuery.data;
  const prefsSettled = prefsQuery.isSuccess || prefsQuery.isError;
  const inlineImagePrefRef = useRef<InlineImageSizePreset>(prefs?.mail_inline_image_size ?? 'large');
  useEffect(() => {
    if (prefs?.mail_inline_image_size) {
      inlineImagePrefRef.current = prefs.mail_inline_image_size;
    }
  }, [prefs?.mail_inline_image_size]);
  const handlePickInlineImagePreset = useCallback((preset: InlineImageSizePreset) => {
    inlineImagePrefRef.current = preset;
    void persistInlineImageSize(queryClient, userID, preset);
  }, [queryClient, userID]);
  const calendarsQueryResult = useQuery(calendarsQuery(userID));
  const calendarsState: CalendarsLoadState = calendarsQueryResult.isSuccess
    ? 'ready'
    : calendarsQueryResult.isError
      ? 'error'
      : 'loading';
  const localWritableCalendars = useMemo(
    () => getInvitationCalendars(calendarsQueryResult.data ?? []),
    [calendarsQueryResult.data],
  );
  const defaultInviteCalendarID = useMemo(
    () => resolveInvitationCalendarID(calendarsQueryResult.data ?? [], { defaultID: prefs?.calendar_default_id }),
    [calendarsQueryResult.data, prefs?.calendar_default_id],
  );
  const zone = userTimeZone(prefs?.calendar_timezone);
  const timeFormat = prefs?.calendar_time_format;
  const dateTimePrefs = useDateTimePreferences(userID);
  const maxFileBytes = capabilities?.limits.max_simple_upload_bytes ?? 0;
  // Set while the User is asked to confirm that plain text drops formatting.
  const [plainWarning, setPlainWarning] = useState<{ images: boolean } | null>(null);
  // Set while the User is asked to confirm removing an invite with filled details.
  const [removeInviteWarning, setRemoveInviteWarning] = useState(false);
  const inviteToggleRef = useRef<HTMLButtonElement>(null);
  const inviteRemoveBtnRef = useRef<HTMLButtonElement>(null);
  const inviteBaselineRef = useRef<MailDraftCalendarInvite | null>(
    session.seed.startWithInvite && !session.seed.calendarInvite ? fields.calendarInvite : null,
  );
  const inviteTimingErrorRef = useRef<string | null>(null);
  const handleInviteTimingValidity = useCallback((error: string | null) => {
    inviteTimingErrorRef.current = error;
  }, []);
  const userEditedInviteRef = useRef(false);
  const syncedStartWithInviteRef = useRef(!session.seed.startWithInvite || session.seed.calendarInvite !== undefined);
  // A reply or reopened draft keeps the account it started from. If that
  // account cannot send or is no longer connected, it stays chosen and the
  // User picks another one themselves, so a message never goes out from an
  // address they did not pick.
  const identities = useMailIdentities(userID).data;
  const signatures = useMailSignatures(userID).data ?? [];
  const [preferredSignatureID, setPreferredSignatureID] = useState<string | undefined>(session.seed.replySignatureID);
  const ownName = useOwnName();
  // A paused account (waiting to be reconnected) cannot send either.
  const cannotSend = (accounts ?? []).find((option) => option.id === fields.accountID && cannotSendReason(option) !== '');
  const missingAccount = accounts !== undefined && fields.accountID !== '' && !accounts.some(({ id }) => id === fields.accountID);
  const accountID = fields.accountID !== ''
    ? fields.accountID
    : prefsSettled
      ? defaultFromAccountID(accounts, prefs?.mail_startup_account_id, identities)
      : '';
  const chosenAccount = (accounts ?? []).find(({ id }) => id === accountID);
  const account = chosenAccount && cannotSendReason(chosenAccount) === '' ? chosenAccount : undefined;
  // Until the User switches, a message starts in its account's default.
  const plain = fields.plainText ?? chosenAccount?.plain_text_default ?? false;
  const plainRef = useRef(plain);
  plainRef.current = plain;
  const needsAccountChoice = (cannotSend !== undefined || missingAccount) && sendable.length > 0;
  // An inline reply keeps From and Subject behind a small toggle so the
  // conversation stays in view; they show by themselves when From needs a choice.
  const [showMeta, setShowMeta] = useState(mode !== 'inline');
  const metaShown = showMeta || needsAccountChoice || cannotSend !== undefined || missingAccount;
  const accountNote = cannotSend
    ? cannotSend.has_smtp
      ? `${cannotSend.name} is paused until you reconnect it in Settings → Mail. Choose another address to send from.`
      : `${cannotSend.name} cannot send mail. Choose the account to send from.`
    : missingAccount
      ? 'The original account is no longer available. Choose the account to send from.'
      : '';
  const resolvedCalendarInvite = useMemo<MailDraftCalendarInvite | null>(() => {
    if (!fields.calendarInvite) return null;
    if (calendarsState !== 'ready') return fields.calendarInvite;
    const currentID = fields.calendarInvite.calendar_id ?? '';
    const valid = currentID !== '' && localWritableCalendars.some((cal) => cal.id === currentID);
    if (valid) return fields.calendarInvite;
    return { ...fields.calendarInvite, calendar_id: defaultInviteCalendarID };
  }, [calendarsState, defaultInviteCalendarID, fields.calendarInvite, localWritableCalendars]);

  useEffect(() => {
    if (calendarsState !== 'ready' || !prefsSettled || !fields.calendarInvite) return;
    if (!syncedStartWithInviteRef.current) {
      syncedStartWithInviteRef.current = true;
      if (!userEditedInviteRef.current) {
        const next = defaultCalendarInvite({ calendarID: defaultInviteCalendarID, timezone: zone });
        inviteBaselineRef.current = next;
        setFields((prev) => (prev.calendarInvite ? { ...prev, calendarInvite: next } : prev));
        return;
      }
    }
    const currentID = fields.calendarInvite.calendar_id ?? '';
    const valid = currentID !== '' && localWritableCalendars.some((cal) => cal.id === currentID);
    if (!valid && currentID !== defaultInviteCalendarID) {
      setFields((prev) => {
        if (!prev.calendarInvite) return prev;
        const nextInvite = { ...prev.calendarInvite, calendar_id: defaultInviteCalendarID };
        if (!userEditedInviteRef.current && inviteBaselineRef.current) {
          inviteBaselineRef.current = { ...inviteBaselineRef.current, calendar_id: defaultInviteCalendarID };
        }
        return { ...prev, calendarInvite: nextInvite };
      });
    }
  }, [calendarsState, defaultInviteCalendarID, fields.calendarInvite, localWritableCalendars, prefsSettled, zone]);

  const current = useMemo(
    () => ({ ...fields, accountID, calendarInvite: resolvedCalendarInvite }),
    [accountID, fields, resolvedCalendarInvite],
  );
  // Handlers read the latest fields through this ref, so a save started by a
  // shortcut or by another sheet opening never stores a stale copy.
  const latest = useRef(current);
  latest.current = current;
  const activeSignature = signatureOf(chosenIdentity(identities, current), current.source !== null);
  const activeSignatureRef = useRef(activeSignature);
  activeSignatureRef.current = activeSignature;
  const handleDraftRefChange = useCallback(
    (ref: DraftRef | null) => {
      if (mode !== 'window') setActiveDraftID(session.key, ref?.id ?? null);
    },
    [mode, session.key, setActiveDraftID],
  );
  const draft = useDraft(session.key, session.seed.draft, fields, activeSignature, handleDraftRefChange);
  const autosaveWithInviteGuard = useCallback((nextFields: ComposeFields) => {
    if (
      session.seed.startWithInvite &&
      !session.seed.calendarInvite &&
      !userEditedInviteRef.current &&
      !draft.currentRef() &&
      isBlank({ ...nextFields, calendarInvite: null }, activeSignatureRef.current)
    ) {
      return;
    }
    draft.autosave(nextFields);
  }, [draft, session.seed.calendarInvite, session.seed.startWithInvite]);
  useAutosave(current, autosaveWithInviteGuard);
  useEffect(() => {
    if (mode !== 'window') return undefined;
    return subscribeDiscardedDrafts(({ draftIDs, messageIDs }) => {
      const openDraftID = draft.currentRef()?.id ?? session.seed.draft?.id ?? null;
      const openMessageID = session.seed.sourceDraftMessageID ?? null;
      const matchedDraft = openDraftID !== null && Boolean(draftIDs?.includes(openDraftID));
      const matchedMessage = openMessageID !== null && Boolean(messageIDs?.includes(openMessageID));
      if (!matchedDraft && !matchedMessage) return;
      draft.markDiscarded();
      done();
    });
  }, [done, draft, mode, session.seed.draft?.id, session.seed.sourceDraftMessageID]);
  useEffect(() => {
    if (mode === 'window') return;
    const hasDraft = !isBlank(current, activeSignature);
    const hasUnsaved = hasDraft && (
      draft.isUnsaved(current, activeSignature) ||
      draft.state.kind === 'saving' ||
      draft.state.kind === 'conflict' ||
      Boolean(status?.error)
    );
    setDraftStatus(session.key, hasDraft, hasUnsaved);
  }, [activeSignature, current, draft, mode, session.key, setDraftStatus, status?.error]);
  // One key per version of the message: a retried send of the same text
  // reuses it, so the server returns the first Outbox entry instead of
  // sending again.
  const sendKey = useRef<{ key: string; snapshot: string } | null>(null);

  // Remember what opened a fresh docked composer so closing an untouched draft
  // on Escape returns focus there instead of dropping it on document.body.
  const openerRef = useRef<HTMLElement | null>(
    mode === 'docked' && !session.movedFromInline && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  // Focus To on a fresh open (or when explicitly expanding a forward/reply
  // without recipients) unless a reply with recipients is going straight to
  // the body; never steal focus when an inline reply/forward passively docks
  // on navigation or minimizes.
  const shouldAutoFocusOnMount = !minimized && (!session.movedFromInline || view === 'expanded');
  const focusBodyOnMount = shouldAutoFocusOnMount && session.seed.reply !== undefined && fields.to.length > 0;
  const focusToOnMount = useRef(shouldAutoFocusOnMount && !focusBodyOnMount);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.matches(':popover-open')) dialog.showPopover();
  }, []);
  useEffect(() => {
    if (!focusToOnMount.current) return;
    toInputRef.current?.focus();
  }, []);

  // Inline, the reply scrolls into view above the message it answers,
  // keeping the top of that message on screen below it.
  const inlineRef = useRef<HTMLElement>(null);

  const isBlankNewDraft = useCallback((root?: HTMLElement | null) => {
    const container = root ?? (mode === 'window' ? windowRef.current : mode === 'inline' ? inlineRef.current : dialogRef.current);
    const hasUncommittedRecipients = Array.from(
      container?.querySelectorAll<HTMLInputElement>('.compose-chip-input input') ?? [],
    ).some((input) => input.value.trim().length > 0);
    const untouchedStartWithInvite =
      Boolean(session.seed.startWithInvite) &&
      !session.seed.calendarInvite &&
      !userEditedInviteRef.current;
    return isDiscardableNewDraft({
      isReopenedDraft,
      isReplyOrForward: session.seed.reply !== undefined || latest.current.source !== null,
      fields: untouchedStartWithInvite ? { ...latest.current, calendarInvite: null } : latest.current,
      signature: activeSignatureRef.current,
      hasUncommittedRecipients,
      hasUploads: uploadsCountRef.current > 0 || uploading.current > 0,
    });
  }, [isReopenedDraft, mode, session.seed.calendarInvite, session.seed.reply, session.seed.startWithInvite]);

  useEffect(() => {
    if (mode === 'window') return undefined;
    setFlush(async () => {
      let discarding = isBlankNewDraft();
      try {
        if (discarding) {
          await draft.discard();
          if (isBlankNewDraft()) return;
          // The user typed while the empty draft was being deleted: resume and save it.
          discarding = false;
          draft.resume();
        }
        await draft.save(latest.current);
        // Store anything typed while the first save was on its way.
        await draft.save(latest.current);
      } catch (error) {
        setStatus({
          text: discarding
            ? `${errorText(error)} This draft could not be discarded, so it is still open.`
            : `${errorText(error)} This message was not saved, so it is still open.`,
          error: true,
        });
        throw error;
      }
    });
    return () => setFlush(null);
  }, [draft, isBlankNewDraft, mode, setFlush]);

  const readCurrentSelection = useCallback((): { from: number; to: number } | undefined => {
    if (plainRef.current) {
      const el = plainBodyRef.current?.getElement();
      if (el) return { from: el.selectionStart ?? el.value.length, to: el.selectionEnd ?? el.value.length };
      return undefined;
    }
    const editor = editorRef.current;
    if (editor && !editor.isDestroyed) {
      return { from: editor.state.selection.from, to: editor.state.selection.to };
    }
    return undefined;
  }, []);

  // Leaving the conversation moves an inline reply to the docked sheet with
  // what was typed. The store ignores this once the message is closed, sent
  // or replaced.
  const mounted = useRef(false);
  useEffect(() => {
    if (mode !== 'inline') return undefined;
    mounted.current = true;
    onInlineMount?.(session.key);
    return () => {
      mounted.current = false;
      const selection = readCurrentSelection();
      queueMicrotask(() => {
        if (!mounted.current) dock(session.key, seedFromFields(latest.current, session, draft.currentRef(), selection));
      });
    };
  }, [dock, draft, mode, onInlineMount, readCurrentSelection, session]);

  useEffect(() => {
    if (mode === 'inline') inlineRef.current?.scrollIntoView({ block: 'nearest' });
  }, [mode]);

  // Docked, the sheet hands over what was typed if its reply goes back
  // inline when the user returns to the conversation.
  useEffect(() => {
    if (mode !== 'docked') return undefined;
    const capture = () => seedFromFields(latest.current, session, draft.currentRef(), readCurrentSelection());
    setCapture(capture);
    return () => {
      if (useCompose.getState().capture === capture) setCapture(null);
    };
  }, [draft, mode, readCurrentSelection, session, setCapture]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden' && !isBlankNewDraft()) {
        void draft.save(latest.current).catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [draft, isBlankNewDraft]);

  // If the user closes a popped-out new composer via the browser window's own
  // close button or Cmd+W while it is still blank/signature-only, discard the
  // server draft created by Pop out using a keepalive DELETE.
  useEffect(() => {
    if (mode !== 'window') return undefined;
    const onPageHide = () => {
      if (sendingNow.current || closingNow.current || !isBlankNewDraft()) return;
      draft.discardKeepalive();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [draft, isBlankNewDraft, mode]);

  const update = useCallback((patch: Partial<ComposeFields>) => {
    setFields((value) => ({ ...value, ...patch }));
    setStatus((value) => (value?.error ? null : value));
  }, []);

  // Pin the resolved default account once accounts, identities and preferences
  // are known, and insert its signature for a new message. Keeping the chosen
  // account in fields prevents sidebar reordering or background preference
  // refreshes from silently changing From mid-composition. A reply's signature
  // comes from the server, and a reopened draft keeps what it holds.
  const signed = useRef(session.seed.draft !== undefined || session.seed.reply !== undefined);
  useEffect(() => {
    if (signed.current || identities === undefined || accounts === undefined) return;
    if (fields.accountID === '' && !prefsSettled) return;
    signed.current = true;
    const resolvedAccountID = fields.accountID !== ''
      ? fields.accountID
      : defaultFromAccountID(accounts, prefs?.mail_startup_account_id, identities);
    const signature = resolvedAccountID
      ? signatureOf(chosenIdentity(identities, { accountID: resolvedAccountID, identityID: fields.identityID }), false)
      : undefined;
    if (!resolvedAccountID && !signature) return;
    setFields((current) => {
      if (fields.accountID === '' && current.accountID !== '') return current;
      const nextAccountID = current.accountID !== '' ? current.accountID : resolvedAccountID;
      if (nextAccountID === current.accountID && !signature) return current;
      return {
        ...current,
        accountID: nextAccountID,
        ...(signature
          ? {
              bodyHTML: swapSignatureHTML(current.bodyHTML, undefined, signature),
              bodyText: swapSignatureText(current.bodyText, undefined, signature),
            }
          : {}),
      };
    });
    if (signature) {
      setPreferredSignatureID(signature.id);
      setEditorKey((key) => key + 1);
    }
  }, [identities, accounts, fields.accountID, fields.identityID, prefsSettled, prefs?.mail_startup_account_id]);

  // Changing From keeps everything typed and the plain/HTML mode, and swaps
  // the old identity's signature for the new one's while the User has not
  // edited it (signature.ts).
  const changeFrom = useCallback((next: FromChoice) => {
    const value = latest.current;
    const reply = value.source !== null;
    const before = signatureOf(chosenIdentity(identities, value), reply);
    const after = signatureOf(chosenIdentity(identities, next), reply);
    const patch: Partial<ComposeFields> = { accountID: next.accountID, identityID: next.identityID, plainText: plainRef.current };
    let swapped = false;
    if (plainRef.current) {
      patch.bodyText = swapSignatureText(value.bodyText, before, after);
      swapped = patch.bodyText !== value.bodyText;
    } else {
      patch.bodyHTML = swapSignatureHTML(value.bodyHTML, before, after);
      swapped = patch.bodyHTML !== value.bodyHTML;
      if (swapped) setEditorKey((key) => key + 1);
    }
    if (swapped) setPreferredSignatureID(after?.id);
    update(patch);
  }, [identities, update]);

  // Explicit signature pick from the Insert signature menu: replaces any
  // existing signature block in place (or inserts above the quote), or removes
  // it when sig is null ("No signature").
  const selectSignature = useCallback((sig: MailSignature | null) => {
    const value = latest.current;
    const next = sig && sig.body_html ? signatureContent(sig) : null;
    setPreferredSignatureID(next?.id);
    if (plainRef.current) {
      const bodyText = applySignatureText(value.bodyText, next);
      if (bodyText !== value.bodyText || (value.plainText === null && value.bodyHTML !== '')) {
        update(value.plainText === null && value.bodyHTML !== ''
          ? { bodyText, bodyHTML: '' }
          : { bodyText });
      }
      return;
    }
    const bodyHTML = applySignatureHTML(value.bodyHTML, next);
    if (bodyHTML !== value.bodyHTML || (value.plainText === null && value.bodyText !== '')) {
      const editor = editorRef.current;
      let storedHTML = bodyHTML;
      if (bodyHTML !== value.bodyHTML) {
        if (editor && !editor.isDestroyed) {
          editor.commands.setContent(bodyHTML, { emitUpdate: false });
          storedHTML = editor.isEmpty ? '' : editor.getHTML();
        } else {
          setEditorKey((key) => key + 1);
        }
      }
      update(value.plainText === null && value.bodyText !== ''
        ? { bodyHTML: storedHTML, bodyText: '' }
        : { bodyHTML: storedHTML });
    }
  }, [update]);

  const sendChecksEnabled = prefs?.mail_send_checks_enabled ?? true;
  const suggestFollowUpEnabled = prefsSettled && (prefs?.mail_suggest_follow_up ?? true);
  const [dismissedChecks, setDismissedChecks] = useState<Set<string>>(() => getSessionDismissals(session.key));
  const dismissedChecksRef = useRef(dismissedChecks);
  dismissedChecksRef.current = dismissedChecks;
  const suggestFollowUpDismissed = dismissedChecks.has('suggest_follow_up');
  const [pausedSend, setPausedSend] = useState<null | { kind: 'send' } | { kind: 'schedule'; deliverAt: Date }>(null);
  const pausedSendRef = useRef(pausedSend);
  pausedSendRef.current = pausedSend;
  const [pauseFocusTick, setPauseFocusTick] = useState(0);
  const [debouncedBody, setDebouncedBody] = useState(() => ({
    plain,
    bodyHTML: fields.bodyHTML,
    bodyText: fields.bodyText,
  }));
  const [debouncedFollowUpBody, setDebouncedFollowUpBody] = useState(() => ({
    plain,
    bodyHTML: fields.bodyHTML,
    bodyText: fields.bodyText,
  }));

  useEffect(() => {
    if (!sendChecksEnabled) {
      setPausedSend(null);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setDebouncedBody({ plain, bodyHTML: fields.bodyHTML, bodyText: fields.bodyText });
    }, SEND_CHECKS_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [sendChecksEnabled, plain, fields.bodyHTML, fields.bodyText]);

  useEffect(() => {
    if (!suggestFollowUpEnabled || fields.followUp !== null || suggestFollowUpDismissed) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setDebouncedFollowUpBody({ plain, bodyHTML: fields.bodyHTML, bodyText: fields.bodyText });
    }, SUGGEST_FOLLOW_UP_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [suggestFollowUpEnabled, fields.followUp, suggestFollowUpDismissed, plain, fields.bodyHTML, fields.bodyText]);

  const suggestedFollowUp = useMemo(
    () =>
      evaluateSuggestedFollowUp({
        enabled: suggestFollowUpEnabled,
        armed: fields.followUp !== null,
        dismissed: suggestFollowUpDismissed,
        plain: debouncedFollowUpBody.plain,
        bodyHTML: debouncedFollowUpBody.bodyHTML,
        bodyText: debouncedFollowUpBody.bodyText,
        zone,
      }),
    [
      debouncedFollowUpBody.bodyHTML,
      debouncedFollowUpBody.bodyText,
      debouncedFollowUpBody.plain,
      fields.followUp,
      suggestFollowUpDismissed,
      suggestFollowUpEnabled,
      zone,
    ],
  );

  const draftEditResetInitialized = useRef(false);
  useEffect(() => {
    if (!draftEditResetInitialized.current) {
      draftEditResetInitialized.current = true;
      return;
    }
    setPausedSend(null);
  }, [
    fields.accountID,
    fields.identityID,
    fields.to,
    fields.cc,
    fields.bcc,
    fields.subject,
    fields.bodyHTML,
    fields.bodyText,
    fields.quoteHTML,
    fields.attachments,
    fields.inlineImages,
    fields.plainText,
    fields.calendarInvite,
    fields.followUp,
    uploads.length,
  ]);

  useEffect(() => {
    if (pauseFocusTick === 0) return;
    checkStripRef.current?.focus();
  }, [pauseFocusTick]);

  const existingRecipients = useMemo(
    () => [...fields.to, ...fields.cc, ...fields.bcc],
    [fields.to, fields.cc, fields.bcc],
  );
  const ownIdentitiesList = useMemo(() => identities ?? [], [identities]);

  const debouncedAnalysis = useMemo(
    () =>
      sendChecksEnabled
        ? extractComposeAnalysis({
            plain: debouncedBody.plain,
            bodyHTML: debouncedBody.bodyHTML,
            bodyText: debouncedBody.bodyText,
            insertedShareURLs: insertedShareURLsRef.current,
          })
        : { text: '', hasInlineImage: false, hasDriveShareLink: false },
    [sendChecksEnabled, debouncedBody.plain, debouncedBody.bodyHTML, debouncedBody.bodyText],
  );

  const liveRecipientCandidates = useMemo(() => {
    if (!sendChecksEnabled || !debouncedAnalysis.text) return [];
    return extractNamedRecipientCandidates(debouncedAnalysis.text)
      .filter(
        (name) =>
          !dismissedChecks.has(candidateDismissKey(name)) &&
          !isCandidateAlreadyCovered(name, existingRecipients, ownIdentitiesList, ownName, account?.email),
      )
      .slice(0, 5);
  }, [sendChecksEnabled, debouncedAnalysis.text, dismissedChecks, existingRecipients, ownIdentitiesList, ownName, account?.email]);

  const recipientSuggestionQueries = useQueries({
    queries: liveRecipientCandidates.map((candidateName) => ({
      queryKey: ['mail', userID, 'recipient-suggestions', candidateName] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const page = requireData(
          await apiClient.GET('/api/v1/mail/recipient-suggestions', {
            params: { query: { q: candidateName, limit: 20 } },
            signal,
          }),
        );
        return page.items;
      },
      staleTime: 30_000,
      retry: false,
    })),
  });

  const liveSuggestionsByCandidate = useMemo(() => {
    const map = new Map<string, readonly RecipientSuggestion[]>();
    liveRecipientCandidates.forEach((name, idx) => {
      const data = recipientSuggestionQueries[idx]?.data;
      if (data !== undefined) {
        map.set(normalizeForRecipientMatch(name), data);
      }
    });
    return map;
  }, [liveRecipientCandidates, recipientSuggestionQueries]);

  const hasPendingUploads = useMemo(() => uploads.some((u) => !u.error), [uploads]);
  const hasFilledCalendarInvite = useMemo(
    () => current.calendarInvite !== null && hasFilledInviteDetails(current.calendarInvite, inviteBaselineRef.current),
    [current.calendarInvite],
  );
  // Cheap raw-string gate before touching DOMParser so routine typing never
  // reparses the body on every keystroke, while inserting an inline image or
  // Drive Share Link still clears a live forgotten-attachment banner immediately.
  const currentBodyAttachmentSatisfied = useMemo(() => {
    if (!sendChecksEnabled) return false;
    const hasShareURLHint = insertedShareURLsRef.current.size > 0;
    if (plain) {
      if (!hasShareURLHint && !/\/s\/[A-Za-z0-9_-]{4,}/u.test(fields.bodyText)) return false;
    } else {
      if (!hasShareURLHint && !/<img\b/iu.test(fields.bodyHTML) && !/\/s\/[A-Za-z0-9_-]{4,}/u.test(fields.bodyHTML)) {
        return false;
      }
    }
    const immediate = extractComposeAnalysis({
      plain,
      bodyHTML: fields.bodyHTML,
      bodyText: fields.bodyText,
      insertedShareURLs: insertedShareURLsRef.current,
    });
    return immediate.hasInlineImage || immediate.hasDriveShareLink;
  }, [sendChecksEnabled, plain, fields.bodyHTML, fields.bodyText]);

  const readCachedSuggestionsForText = useCallback(
    (
      text: string,
      recipients: readonly string[],
      dismissed: ReadonlySet<string>,
      accountEmail?: string,
    ): Map<string, readonly RecipientSuggestion[]> => {
      const map = new Map<string, readonly RecipientSuggestion[]>();
      const candidates = extractNamedRecipientCandidates(text)
        .filter(
          (name) =>
            !dismissed.has(candidateDismissKey(name)) &&
            !isCandidateAlreadyCovered(name, recipients, ownIdentitiesList, ownName, accountEmail),
        )
        .slice(0, 5);
      for (const candidateName of candidates) {
        const cached = queryClient.getQueryData<RecipientSuggestion[]>([
          'mail',
          userID,
          'recipient-suggestions',
          candidateName,
        ]);
        if (cached !== undefined) {
          map.set(normalizeForRecipientMatch(candidateName), cached);
        }
      }
      return map;
    },
    [ownIdentitiesList, ownName, queryClient, userID],
  );

  const visibleSendChecks = useMemo(() => {
    if (!sendChecksEnabled) return [];
    if (pausedSend) {
      const immediate = extractComposeAnalysis({
        plain,
        bodyHTML: fields.bodyHTML,
        bodyText: fields.bodyText,
        insertedShareURLs: insertedShareURLsRef.current,
      });
      const suggestions = readCachedSuggestionsForText(
        immediate.text,
        existingRecipients,
        dismissedChecks,
        account?.email,
      );
      for (const [k, v] of liveSuggestionsByCandidate) {
        if (!suggestions.has(k)) suggestions.set(k, v);
      }
      return evaluateSendChecks({
        enabled: true,
        phase: pausedSend.kind,
        plain,
        bodyHTML: fields.bodyHTML,
        bodyText: fields.bodyText,
        subject: fields.subject,
        existingRecipients,
        ownIdentities: ownIdentitiesList,
        ownName,
        accountEmail: account?.email,
        hasRegularAttachments: fields.attachments.length > 0,
        hasPendingUploads,
        hasFilledCalendarInvite,
        insertedShareURLs: insertedShareURLsRef.current,
        suggestionsByCandidate: suggestions,
        dismissedKeys: dismissedChecks,
        deliverAt: pausedSend.kind === 'schedule' ? pausedSend.deliverAt : undefined,
        zone,
      });
    }
    return evaluateSendChecks({
      enabled: true,
      phase: 'live',
      plain: debouncedBody.plain,
      bodyHTML: debouncedBody.bodyHTML,
      bodyText: debouncedBody.bodyText,
      subject: fields.subject,
      existingRecipients,
      ownIdentities: ownIdentitiesList,
      ownName,
      accountEmail: account?.email,
      hasRegularAttachments: fields.attachments.length > 0 || currentBodyAttachmentSatisfied,
      hasPendingUploads,
      hasFilledCalendarInvite,
      insertedShareURLs: insertedShareURLsRef.current,
      suggestionsByCandidate: liveSuggestionsByCandidate,
      dismissedKeys: dismissedChecks,
      zone,
    });
  }, [
    account?.email,
    currentBodyAttachmentSatisfied,
    debouncedBody.bodyHTML,
    debouncedBody.bodyText,
    debouncedBody.plain,
    dismissedChecks,
    existingRecipients,
    fields.attachments.length,
    fields.bodyHTML,
    fields.bodyText,
    fields.subject,
    hasFilledCalendarInvite,
    hasPendingUploads,
    liveSuggestionsByCandidate,
    ownIdentitiesList,
    ownName,
    pausedSend,
    plain,
    readCachedSuggestionsForText,
    sendChecksEnabled,
    zone,
  ]);

  useEffect(() => {
    if (pausedSend && visibleSendChecks.length === 0) {
      setPausedSend(null);
    }
  }, [pausedSend, visibleSendChecks.length]);

  const send = useCallback(async (
    deliverAt?: Date,
    bypassChecks = false,
    followUpOverride?: MailFollowUpSpec | null,
  ) => {
    if (sendingNow.current || draft.state.kind === 'conflict') return;
    const rawMessage = latest.current;
    const effectiveFollowUp = followUpOverride !== undefined ? followUpOverride : rawMessage.followUp;
    const message: ComposeFields = followUpOverride !== undefined
      ? { ...rawMessage, followUp: followUpOverride }
      : rawMessage;
    const recipients = [...message.to, ...message.cc, ...message.bcc];
    const invalid = recipients.find((entry) => !isValidRecipient(entry));
    if (!account) {
      return setStatus({
        text: accountNote || 'Add an account that can send mail in Settings → Mail.',
        error: true,
      });
    }
    if (uploading.current > 0) return setStatus({ text: 'Wait for the files to finish attaching.', error: true });
    if (invalid) return setStatus({ text: `${invalid} is not an email address.`, error: true });
    if (message.calendarInvite) {
      if (inviteTimingErrorRef.current) {
        return setStatus({ text: inviteTimingErrorRef.current, error: true });
      }
      const inviteError = validateCalendarInviteForSend(message.calendarInvite, {
        to: message.to,
        cc: message.cc,
        localWritableCalendars,
        calendarsState,
      });
      if (inviteError) return setStatus({ text: inviteError, error: true });
    } else if (recipients.length === 0) {
      return setStatus({ text: 'Add at least one recipient.', error: true });
    }
    if (effectiveFollowUp?.remind_at) {
      const remindMs = Date.parse(effectiveFollowUp.remind_at);
      if (deliverAt && (!Number.isFinite(remindMs) || remindMs <= deliverAt.getTime())) {
        const scheduledLabel = formatScheduledTime(deliverAt, zone, dateTimePrefs);
        const reason = `Your follow-up reminder is before the scheduled send time (${scheduledLabel}). Pick a later follow-up time or clear it to schedule.`;
        if (followUpCustomRef.current) {
          followUpCustomRef.current({
            minAfter: deliverAt,
            reason,
            onConfirm: (nextSpec) => {
              update({ followUp: nextSpec });
              void send(deliverAt, bypassChecks, nextSpec);
            },
          });
        } else {
          setStatus({ text: reason, error: true });
        }
        return;
      }
      if (!deliverAt && (!Number.isFinite(remindMs) || remindMs <= Date.now())) {
        const reason = 'Your follow-up reminder time has already passed. Pick a future follow-up time or clear it to send.';
        if (followUpCustomRef.current) {
          followUpCustomRef.current({
            reason,
            onConfirm: (nextSpec) => {
              update({ followUp: nextSpec });
              void send(undefined, bypassChecks, nextSpec);
            },
          });
        } else {
          setStatus({ text: reason, error: true });
        }
        return;
      }
    }
    if (!bypassChecks && sendChecksEnabled) {
      const phase = deliverAt ? 'schedule' : 'send';
      const immediate = extractComposeAnalysis({
        plain: plainRef.current,
        bodyHTML: message.bodyHTML,
        bodyText: message.bodyText,
        insertedShareURLs: insertedShareURLsRef.current,
      });
      const checks = evaluateSendChecks({
        enabled: true,
        phase,
        plain: plainRef.current,
        bodyHTML: message.bodyHTML,
        bodyText: message.bodyText,
        subject: message.subject,
        existingRecipients: recipients,
        ownIdentities: ownIdentitiesList,
        ownName,
        accountEmail: account.email,
        hasRegularAttachments: message.attachments.length > 0,
        hasPendingUploads: false,
        hasFilledCalendarInvite:
          message.calendarInvite !== null &&
          hasFilledInviteDetails(message.calendarInvite, inviteBaselineRef.current),
        insertedShareURLs: insertedShareURLsRef.current,
        suggestionsByCandidate: readCachedSuggestionsForText(
          immediate.text,
          recipients,
          dismissedChecksRef.current,
          account.email,
        ),
        dismissedKeys: dismissedChecksRef.current,
        deliverAt,
        zone,
      });
      if (checks.length > 0) {
        setDebouncedBody({ plain: plainRef.current, bodyHTML: message.bodyHTML, bodyText: message.bodyText });
        setPausedSend(deliverAt ? { kind: 'schedule', deliverAt } : { kind: 'send' });
        setPauseFocusTick((tick) => tick + 1);
        return;
      }
    }
    setPausedSend(null);
    sendingNow.current = true;
    // Docked or inline, the sheet closes at once and the toast takes over; a
    // send the server never takes reopens the message from the toast.
    const docked = mode !== 'window';
    const scheduled = deliverAt !== undefined;
    const origin: ReplyOrigin | undefined = mode === 'inline' && session.seed.reply?.threadID
      ? { placement: 'inline', threadID: session.seed.reply.threadID }
      : undefined;
    const sendID = crypto.randomUUID();
    const since = Date.now();
    if (docked) {
      setSending({ kind: 'submitting', sendID, undo: false, scheduled, origin });
      done();
    } else {
      setBusy(true);
      setStatus({ text: scheduled ? 'Scheduling…' : 'Sending…' });
    }
    let saved: DraftRef | null = draft.currentRef();
    try {
      saved = await draft.save(message, true);
      if (!saved) throw new Error('This draft could not be saved.');
      const snapshot = JSON.stringify({ message, deliverAt: deliverAt?.toISOString() ?? '' });
      if (sendKey.current?.snapshot !== snapshot) sendKey.current = { key: crypto.randomUUID(), snapshot };
      const entry = await sendDraft(saved, sendKey.current.key, deliverAt);
      if (scheduled) {
        void queryClient.invalidateQueries({ queryKey: scheduledKey(userID) });
        void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
      }
      if (!docked) {
        if (isPhone && !isPopoutWindow) {
          setSending(
            scheduled
              ? { kind: 'scheduled', outboxID: entry.id, deliverAt: entry.deliver_at }
              : { kind: 'outbox', outboxID: entry.id, since },
          );
        } else {
          announceSent(entry.id, scheduled ? entry.deliver_at : undefined);
        }
        done();
        return;
      }
      const notice = useCompose.getState().sending;
      const ours = notice?.kind === 'submitting' && notice.sendID === sendID;
      if (takeUndoRequest(sendID)) {
        const fallback = scheduled
          ? ({ kind: 'scheduled', outboxID: entry.id, deliverAt: entry.deliver_at, origin } as const)
          : ({ kind: 'outbox', outboxID: entry.id, since, origin } as const);
        if (ours) setSending(fallback);
        await undoAndReopen(entry.id, origin).then(
          () => {
            if (scheduled) void queryClient.invalidateQueries({ queryKey: scheduledKey(userID) });
            if (ours) setSending(null);
          },
          // Too late to take back: show where the message is instead.
          () => setSending(fallback),
        );
        return;
      }
      // A newer send's toast stays up; this one is in the Outbox if it fails.
      if (ours) {
        setSending(
          scheduled
            ? { kind: 'scheduled', outboxID: entry.id, deliverAt: entry.deliver_at, origin }
            : { kind: 'outbox', outboxID: entry.id, since, origin },
        );
      }
    } catch (error) {
      takeUndoRequest(sendID);
      if (error instanceof Error && /calendar not found/iu.test(error.message)) {
        void queryClient.invalidateQueries({ queryKey: ['calendar', userID, 'calendars'] });
      }
      if (docked) {
        setSending({
          kind: 'error',
          text: errorText(error),
          seed: { ...seedFromFields(message, session), draft: saved ?? undefined },
          origin,
        });
      } else {
        setStatus({ text: errorText(error), error: true });
      }
    } finally {
      sendingNow.current = false;
      if (!docked) setBusy(false);
    }
  }, [account, accountNote, calendarsState, dateTimePrefs, done, draft, isPhone, isPopoutWindow, localWritableCalendars, mode, ownIdentitiesList, ownName, queryClient, readCachedSuggestionsForText, sendChecksEnabled, session, setSending, update, userID, zone]);

  const handlePrimarySubmit = useCallback(() => {
    const paused = pausedSendRef.current;
    if (paused?.kind === 'schedule') {
      if (paused.deliverAt.getTime() <= Date.now()) {
        setPausedSend(null);
        setStatus({ text: 'That scheduled time has passed. Pick another time.', error: true });
        return;
      }
      void send(paused.deliverAt, true);
      return;
    }
    if (paused?.kind === 'send') {
      void send(undefined, true);
      return;
    }
    void send();
  }, [send]);

  const schedule = useCallback((deliverAt: Date) => {
    void send(deliverAt);
  }, [send]);

  const restoreFocusAfterCheckRemoval = useCallback(() => {
    requestAnimationFrame(() => {
      const strip = checkStripRef.current;
      if (strip?.isConnected) {
        const nextControl = strip.querySelector<HTMLElement>('button:not(:disabled)');
        (nextControl ?? strip).focus();
        return;
      }
      sendButtonRef.current?.focus();
    });
  }, []);

  const handleCheckAttachFile = useCallback(() => {
    attachInputRef.current?.click();
  }, []);

  const handleCheckAddRecipientToCc = useCallback((match: RecipientSuggestion) => {
    const formatted = formatRecipient(match);
    setShowCc(true);
    setFields((value) => {
      const addr = match.address.toLowerCase();
      if (value.cc.some((entry) => addressOf(entry).toLowerCase() === addr)) return value;
      return { ...value, cc: [...value.cc, formatted] };
    });
    setStatus((value) => (value?.error ? null : value));
    restoreFocusAfterCheckRemoval();
  }, [restoreFocusAfterCheckRemoval]);

  const handleCheckAddSubject = useCallback(() => {
    setPausedSend(null);
    if (!metaShown) setShowMeta(true);
    requestAnimationFrame(() => subjectInputRef.current?.focus());
  }, [metaShown]);

  const handleCheckEditMessage = useCallback(() => {
    setPausedSend(null);
    if (plainRef.current) {
      plainBodyRef.current?.getElement()?.focus();
    } else {
      editorRef.current?.commands.focus();
    }
  }, []);

  const handleCheckPickAnotherTime = useCallback(() => {
    setPausedSend(null);
    requestAnimationFrame(() => scheduleOpenMenuRef.current?.());
  }, []);

  const handleCheckDismiss = useCallback((dismissKey: string) => {
    setDismissedChecks(recordSessionDismissal(session.key, dismissKey));
    restoreFocusAfterCheckRemoval();
  }, [restoreFocusAfterCheckRemoval, session.key]);

  const close = useCallback(async () => {
    if (closingNow.current) return;
    // A file still uploading is added to this sheet only, so it waits.
    if (uploading.current > 0) return setStatus({ text: 'Wait for the files to finish attaching.', error: true });
    const container = mode === 'window' ? windowRef.current : mode === 'inline' ? inlineRef.current : dialogRef.current;
    let discarding = isBlankNewDraft(container);
    const hadStored = draft.hasStoredOrSaving();
    closingNow.current = true;
    try {
      let savedRef: DraftRef | null = null;
      if (discarding) {
        await draft.discard();
        if (!isBlankNewDraft(container)) {
          // The user typed while the empty draft was being deleted: keep the
          // composer open and save their new content instead of closing.
          discarding = false;
          draft.resume();
          const resumedFields = mergePendingRecipients(latest.current, readPendingRecipients(container));
          await draft.save(resumedFields, true);
          return;
        }
        if (hadStored) {
          void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
        }
      } else {
        const pendingBefore = readPendingRecipients(container);
        const initialLatest = latest.current;
        const effectiveFields = mergePendingRecipients(initialLatest, pendingBefore);
        const isReplyOrForward = session.seed.reply !== undefined || effectiveFields.source !== null;
        const forceSave = shouldForceSaveDraftOnClose({
          isPhone,
          isReopenedDraft,
          isReplyOrForward,
          persistOnClose: session.seed.persistOnClose,
          fields: effectiveFields,
          signature: activeSignatureRef.current,
        });
        savedRef = await draft.save(effectiveFields, forceSave);
        const pendingAfter = readPendingRecipients(container);
        if (
          latest.current !== initialLatest ||
          pendingAfter.to !== pendingBefore.to ||
          pendingAfter.cc !== pendingBefore.cc ||
          pendingAfter.bcc !== pendingBefore.bcc
        ) {
          const latestAfterSave = mergePendingRecipients(latest.current, pendingAfter);
          const second = await draft.save(latestAfterSave, forceSave);
          if (second) savedRef = second;
        }
        if (savedRef) {
          void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
        }
      }
      const notifySaved = shouldShowPhoneDraftSavedToast({ isPhone, discarded: discarding, savedDraftID: savedRef?.id });
      if (notifySaved && mode !== 'window') {
        showDraftSavedToast(savedRef!.id);
      }
      done(notifySaved ? { savedDraftID: savedRef!.id } : undefined);
    } catch (error) {
      const retryVerb = isPhone ? 'Go back' : 'Close';
      setStatus({
        text: discarding
          ? `${errorText(error)} ${retryVerb} again to leave without discarding.`
          : `${errorText(error)} ${retryVerb} again to leave without saving.`,
        error: true,
      });
      closeFailed.current = true;
    } finally {
      closingNow.current = false;
    }
  }, [done, draft, isBlankNewDraft, isPhone, isReopenedDraft, mode, queryClient, session.seed.persistOnClose, session.seed.reply, userID]);

  const discard = useCallback(async () => {
    try {
      await draft.discard();
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
      done();
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    }
  }, [done, draft, queryClient, userID]);

  const dismissNestedOverlay = useCallback((): boolean => {
    const root = mode === 'window' ? windowRef.current : mode === 'inline' ? inlineRef.current : dialogRef.current;
    if (!root) return false;
    const openDialogs = root.querySelectorAll<HTMLDialogElement>('dialog[open]');
    if (openDialogs.length > 0) {
      openDialogs[openDialogs.length - 1]!.close();
      return true;
    }
    // Only light-dismiss auto popovers here so React-controlled manual popovers
    // (such as emoji shortcode menus or inline image bars) never get hidden
    // without updating their React state.
    const openPopovers = root.querySelectorAll<HTMLElement>('[popover="auto"]:popover-open, [popover=""]:popover-open');
    if (openPopovers.length > 0) {
      try {
        openPopovers[openPopovers.length - 1]!.hidePopover();
      } catch {
        // Ignore if already closed.
      }
      return true;
    }
    return false;
  }, [mode]);

  const handleHistoryBack = useCallback((): boolean | void => {
    if (dismissNestedOverlay()) return false;
    if (sendingNow.current || closingNow.current) return false;
    if (closeFailed.current) {
      done();
      return;
    }
    if (uploading.current > 0) {
      setStatus({ text: 'Wait for the files to finish attaching.', error: true });
      return false;
    }
    void close();
  }, [close, dismissNestedOverlay, done]);

  useOverlayHistory({
    open: isPhone && (mode === 'docked' || (mode === 'window' && !isPopoutWindow)) && pathname !== MAILTO_HANDLER_PATH,
    onClose: handleHistoryBack,
    phoneOnly: true,
  });

  const changeView = useCallback((next: 'docked' | 'minimized' | 'expanded') => {
    // Returning to 'docked' while on the reply's conversation re-attaches inline
    // and remounts the sheet; refuse while uploads are still in flight so they
    // are never silently cancelled.
    if (
      next === 'docked'
      && uploading.current > 0
      && session.seed.reply?.threadID
      && hasInlineHost(session.seed.reply.threadID)
    ) {
      setStatus({ text: 'Wait for the files to finish attaching.', error: true });
      return;
    }
    setView(next);
    if (next === 'minimized') void draft.save(latest.current).catch(() => undefined);
  }, [draft, session.seed.reply?.threadID, setView]);

  const popOut = useCallback(async () => {
    if (uploading.current > 0) return setStatus({ text: 'Wait for the files to finish attaching.', error: true });
    // Open the window inside the click so the browser allows it, then point it
    // at the draft once that is stored.
    // Open at >= 768px so the popped-out window stays on the tablet/desktop
    // overlay scale rather than falling into the phone breakpoint.
    const popup = window.open('', `outpost-compose-${session.key}`, 'popup,width=800,height=720');
    try {
      const saved = await draft.save(latest.current, true);
      if (!saved) throw new Error('Choose an account that can send mail first.');
      if (!popup) throw new Error('Your browser blocked the new window. Allow pop-ups for Outpost and try again.');
      const isNewMessage = !isReopenedDraft && session.seed.reply === undefined && latest.current.source === null;
      popup.location.href = `/compose/${saved.id}${isNewMessage ? '?new=1' : ''}`;
      done();
    } catch (error) {
      popup?.close();
      setStatus({ text: errorText(error), error: true });
    }
  }, [done, draft, isReopenedDraft, session.key, session.seed.reply]);

  function handleEscape(root: HTMLElement | null): boolean {
    // Nested popovers or modal dialogs (Schedule send, Drive picker, Emoji picker) own their Escape.
    if (root?.querySelector(':popover-open, dialog[open]') || document.querySelector('.emoji-picker-popover')) {
      return false;
    }
    if (plainWarning) {
      setPlainWarning(null);
      return true;
    }
    if (removeInviteWarning) {
      setRemoveInviteWarning(false);
      (inviteRemoveBtnRef.current ?? inviteToggleRef.current)?.focus();
      return true;
    }
    if (isPhone) {
      if (closeFailed.current) done();
      else void close();
      return true;
    }
    if (mode === 'window' || minimized) return false;
    if (mode === 'inline') {
      if (uploading.current > 0) {
        setStatus({ text: 'Wait for the files to finish attaching.', error: true });
        return true;
      }
      void draft.save(latest.current).catch(() => undefined);
      dock(session.key, seedFromFields(latest.current, session, draft.currentRef(), readCurrentSelection()), 'minimized');
      return true;
    }
    if (isBlankNewDraft(root)) {
      const opener = openerRef.current;
      const finish = () => {
        done();
        if (opener && opener !== document.body && opener.isConnected) {
          opener.focus({ preventScroll: true });
        }
      };
      if (draft.hasStoredOrSaving()) {
        if (closingNow.current) return true;
        closingNow.current = true;
        void draft.discard().then(
          () => {
            closingNow.current = false;
            if (!isBlankNewDraft(root)) {
              draft.resume();
              void draft.save(latest.current).catch(() => undefined);
              return;
            }
            finish();
          },
          (error) => {
            closingNow.current = false;
            setStatus({ text: errorText(error), error: true });
          },
        );
      } else {
        void draft.discard().catch(() => undefined);
        finish();
      }
    } else {
      changeView('minimized');
    }
    return true;
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      handlePrimarySubmit();
      return;
    }
    if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (handleEscape(event.currentTarget)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
  }

  // upload stores files on the draft, saving it first if it is new. A file
  // becomes a chip, or an image in the body, once the server has it.
  const upload = useCallback(async (files: File[], inline: boolean) => {
    const items = files.map((file) => ({ file, key: crypto.randomUUID() }));
    const tooBig = (file: File) => maxFileBytes > 0 && file.size > maxFileBytes;
    const setUpload = (key: string, patch: Partial<PendingUpload>) =>
      setUploads((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));
    setUploads((list) => [...list, ...items.map(({ file, key }) => ({
      key, filename: file.name, sizeBytes: file.size, loaded: 0,
      error: tooBig(file) ? `Larger than the ${formatSize(maxFileBytes)} a file can be.` : undefined,
    }))]);
    const sending = items.filter(({ file }) => !tooBig(file));
    if (sending.length === 0) return;
    uploading.current += sending.length;
    // Pasted or dropped images go where the cursor is now, in order, once
    // all of them are stored.
    const insert = inline && editorRef.current ? pinCursor(editorRef.current) : null;
    const images: ({ src: string; alt: string; width: number | null } | null)[] = sending.map(() => null);
    let waiting = sending.length;
    const settle = () => {
      waiting -= 1;
      if (waiting === 0) insert?.(editorRef.current, images.filter((image) => image !== null));
    };
    let ref: DraftRef | null = null;
    try {
      ref = await draft.save(latest.current, true);
      if (!ref) throw new Error('Choose an account that can send mail first.');
    } catch (error) {
      uploading.current -= sending.length;
      for (const { key } of sending) setUpload(key, { error: errorText(error) });
      insert?.(null, []);
      return;
    }
    // The composer closed while the draft was saving.
    if (!live.current) return;
    const draftID = ref.id;
    sending.forEach(({ file, key }, index) => {
      const cancel = uploadAttachment(draftID, file, inline, (loaded) => setUpload(key, { loaded }), (outcome) => {
        cancelUploads.current.delete(key);
        uploading.current -= 1;
        if (outcome.kind === 'error') {
          setUpload(key, { error: outcome.detail });
          settle();
          return;
        }
        setUploads((list) => list.filter((item) => item.key !== key));
        const stored = outcome.attachment;
        if (inline) {
          const inlineMeta = inlineImageFromDraft(stored);
          setFields((value) => ({
            ...value, inlineImages: [...value.inlineImages, inlineMeta],
          }));
          images[index] = {
            src: stored.content_url,
            alt: '',
            width: resolveDefaultInlineImageWidth(inlineImagePrefRef.current, inlineMeta.width),
          };
          settle();
        } else {
          setFields((value) => ({ ...value, attachments: [...value.attachments, attachmentFromDraft(stored)] }));
        }
      });
      cancelUploads.current.set(key, cancel);
    });
  }, [draft, maxFileBytes]);
  const addFiles = useCallback((files: File[]) => void upload(files, false), [upload]);
  const addImages = useCallback((files: File[]) => {
    const showable = files.filter((file) => !plainRef.current && inlineImageTypes.has(file.type));
    const others = files.filter((file) => !showable.includes(file));
    if (showable.length > 0) void upload(showable, true);
    if (others.length > 0) void upload(others, false);
  }, [upload]);
  const drop = useFileDrop(addFiles);

  const removeAttachment = useCallback((index: number) => {
    setFields((value) => ({ ...value, attachments: value.attachments.filter((_, i) => i !== index) }));
  }, []);

  const setPlainText = useCallback((next: boolean, confirmed = false) => {
    const value = latest.current;
    if (next === plainRef.current) return;
    if (next && !confirmed && hasFormatting(value.bodyHTML)) {
      setPlainWarning({ images: /<img\b/u.test(value.bodyHTML) });
      return;
    }
    setPlainWarning(null);
    setFields((current) => (next
      ? { ...current, plainText: true, bodyText: htmlToPlainText(current.bodyHTML), bodyHTML: '' }
      : { ...current, plainText: false, bodyHTML: plainTextToHTML(current.bodyText), bodyText: '' }));
    if (!next) setEditorKey((key) => key + 1);
  }, []);

  const { messageBytes, hasEstimatedInlineImages, regularEncodedBytes, inlineRawBytes } = useMemo(
    () => estimateComposeMessageBytes({
      attachments: fields.attachments,
      inlineImages: fields.inlineImages,
      uploads,
      plain,
      bodyHTML: fields.bodyHTML,
      bodyText: fields.bodyText,
      quoteHTML: fields.quoteHTML,
    }),
    [fields.attachments, fields.bodyHTML, fields.bodyText, fields.inlineImages, fields.quoteHTML, plain, uploads],
  );
  const limitBytes = messageLimit(account?.smtp_max_message_bytes, maxFileBytes);

  const attachDriveItem = useCallback(async (item: Item): Promise<DriveAttachOutcome> => {
    uploading.current += 1;
    try {
      const ref = await draft.save(latest.current, true);
      if (!ref) throw new Error('Choose an account that can send mail first.');
      const outcome = await attachFromDrive(ref.id, item.id);
      if (outcome.kind === 'attached') {
        setFields((value) => ({ ...value, attachments: [...value.attachments, attachmentFromDraft(outcome.attachment)] }));
      }
      return outcome;
    } finally {
      uploading.current -= 1;
    }
  }, [draft]);

  const insertShareLink = useCallback((link: ShareLink) => {
    if (!link.url) return;
    insertedShareURLsRef.current.add(link.url);
    const displayName = link.label || link.item_name || link.url;
    if (plainRef.current) {
      const entry = displayName === link.url ? link.url : `${displayName} <${link.url}>`;
      setFields((value) => {
        const before = value.bodyText;
        const sep = before === '' || /\s$/u.test(before) ? '' : '\n';
        return { ...value, bodyText: `${before}${sep}${entry}` };
      });
      return;
    }
    const editor = editorRef.current;
    if (editor && !editor.isDestroyed && (editor.isActive('codeBlock') || editor.isActive('code'))) {
      // Code drops link marks, so write the address out where it can be read.
      const entry = displayName === link.url ? link.url : `${displayName} <${link.url}>`;
      editor.chain().focus().insertContent({ type: 'text', text: `${entry} ` }).run();
      return;
    }
    if (editor && !editor.isDestroyed) {
      editor
        .chain()
        .focus()
        .insertContent([
          { type: 'text', text: displayName, marks: [{ type: 'link', attrs: { href: link.url } }] },
          { type: 'text', text: ' ' },
        ])
        .run();
      return;
    }
    const escapedURL = link.url.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const escapedLabel = displayName.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    setFields((value) => ({ ...value, bodyHTML: `${value.bodyHTML}<p><a href="${escapedURL}">${escapedLabel}</a></p>` }));
  }, []);

  // In plain text the quote joins the text, its quoted lines marked "> ".
  const quoteInline = useCallback(() => {
    if (plain) {
      setFields((value) => ({
        ...value, quoteHTML: '',
        bodyText: [value.bodyText.trimEnd(), htmlToPlainText(value.quoteHTML)].filter(Boolean).join('\n\n'),
      }));
      return;
    }
    setFields((value) => ({ ...value, bodyHTML: `${value.bodyHTML || '<p></p>'}${value.quoteHTML}`, quoteHTML: '' }));
    setEditorKey((value) => value + 1);
  }, [plain]);

  const clearCalendarInvite = useCallback((restoreFocus = false) => {
    setRemoveInviteWarning(false);
    inviteBaselineRef.current = null;
    inviteTimingErrorRef.current = null;
    userEditedInviteRef.current = false;
    update({ calendarInvite: null });
    if (restoreFocus) {
      queueMicrotask(() => inviteToggleRef.current?.focus());
    }
  }, [update]);

  const cancelRemoveInvite = useCallback(() => {
    setRemoveInviteWarning(false);
    queueMicrotask(() => (inviteRemoveBtnRef.current ?? inviteToggleRef.current)?.focus());
  }, []);

  const requestRemoveInvite = useCallback(() => {
    const active = latest.current.calendarInvite;
    if (!active) return;
    if (hasFilledInviteDetails(active, inviteBaselineRef.current)) {
      setRemoveInviteWarning(true);
      return;
    }
    clearCalendarInvite();
  }, [clearCalendarInvite]);

  const toggleCalendarInvite = useCallback(() => {
    if (latest.current.calendarInvite) {
      requestRemoveInvite();
      return;
    }
    const next = defaultCalendarInvite({ calendarID: defaultInviteCalendarID, timezone: zone });
    inviteBaselineRef.current = next;
    userEditedInviteRef.current = false;
    setRemoveInviteWarning(false);
    if (!metaShown) setShowMeta(true);
    update({ calendarInvite: next });
  }, [defaultInviteCalendarID, metaShown, requestRemoveInvite, update, zone]);

  const updateCalendarInvite = useCallback((next: MailDraftCalendarInvite) => {
    userEditedInviteRef.current = true;
    setRemoveInviteWarning(false);
    update({ calendarInvite: next });
  }, [update]);

  const matchedSignatureID = useMemo(() => {
    const preferred = preferredSignatureID ?? activeSignature?.id;
    return plain
      ? matchingSignatureIDText(fields.bodyText, signatures, preferred)
      : matchingSignatureIDHTML(fields.bodyHTML, signatures, preferred);
  }, [activeSignature?.id, fields.bodyHTML, fields.bodyText, plain, preferredSignatureID, signatures]);

  const signatureMenu = (
    <SignatureMenu
      signatures={signatures}
      activeSignatureID={matchedSignatureID}
      disabled={busy}
      variant={plain ? 'footer' : 'toolbar'}
      onSelect={selectSignature}
    />
  );

  const replyKind = session.seed.reply?.kind;
  const title = mode === 'inline' && replyKind
    ? replyTitles[replyKind]
    : fields.subject.trim() || (replyKind ? replyTitles[replyKind] : current.calendarInvite ? 'New meeting invite' : 'New message');

  const sendControl = (
    <div className="compose-send-split">
      <button
        ref={sendButtonRef}
        type="button"
        className="primary-button"
        title={`${pausedSend?.kind === 'schedule' ? 'Schedule anyway' : pausedSend?.kind === 'send' ? 'Send anyway' : 'Send'} (${/Mac|iPhone|iPad/u.test(navigator.platform) ? '⌘↵' : 'Ctrl+Enter'})`}
        disabled={!account || busy || draft.state.kind === 'conflict'}
        data-send-anyway={pausedSend ? pausedSend.kind : undefined}
        onClick={handlePrimarySubmit}
      >
        {pausedSend?.kind === 'schedule' ? 'Schedule anyway' : pausedSend?.kind === 'send' ? 'Send anyway' : 'Send'}
      </button>
      <ScheduleMenu
        variant="split"
        zone={zone}
        followUp={fields.followUp}
        disabled={!account || busy || draft.state.kind === 'conflict'}
        openMenuRef={scheduleOpenMenuRef}
        openFollowUpCustomRef={followUpCustomRef}
        onSchedule={schedule}
        onFollowUpChange={(next) => update({ followUp: next })}
      />
    </div>
  );

  const header = isPhone ? (
    <header className={`compose-header ${PHONE_OVERLAY_CLASSES.pageBar}`}>
      <button
        type="button"
        className="icon-button phone-page-back"
        aria-label="Back"
        title="Back"
        data-testid="compose-back"
        onClick={() => { if (closeFailed.current) done(); else void close(); }}
      >
        <ArrowLeft size={18} aria-hidden="true" />
      </button>
      <h2 id={titleID} className="compose-title">
        <span className="compose-title-text">{title}</span>
      </h2>
      {sendControl}
    </header>
  ) : (
    <header className="compose-header">
      <h2 id={titleID} className="compose-title">
        {mode !== 'docked' ? <span className="compose-title-text">{title}</span> : (
          <button type="button" className="compose-title-button" aria-expanded={!minimized}
            onClick={() => changeView(minimized ? 'docked' : 'minimized')}>
            {title}
          </button>
        )}
      </h2>
      <div className="compose-header-actions">
        {mode === 'docked' && (
          <>
            <button type="button" className="icon-button" aria-label={minimized ? 'Restore' : 'Minimize'}
              title={minimized ? 'Restore' : 'Minimize'} onClick={() => changeView(minimized ? 'docked' : 'minimized')}>
              <Minus size={15} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button" aria-label={view === 'expanded' ? 'Shrink' : 'Expand'}
              title={view === 'expanded' ? 'Shrink' : 'Expand'} onClick={() => changeView(view === 'expanded' ? 'docked' : 'expanded')}>
              {view === 'expanded' ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            </button>
          </>
        )}
        {mode === 'inline' && (
          <>
            <button
              type="button"
              className="icon-button"
              aria-label="Minimize"
              title="Minimize"
              onClick={() => {
                if (uploading.current > 0) {
                  setStatus({ text: 'Wait for the files to finish attaching.', error: true });
                  return;
                }
                void draft.save(latest.current).catch(() => undefined);
                dock(session.key, seedFromFields(latest.current, session, draft.currentRef(), readCurrentSelection()), 'minimized');
              }}
            >
              <Minus size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Expand"
              title="Expand"
              onClick={() => {
                if (uploading.current > 0) {
                  setStatus({ text: 'Wait for the files to finish attaching.', error: true });
                  return;
                }
                dock(session.key, seedFromFields(latest.current, session, draft.currentRef(), readCurrentSelection()), 'expanded');
              }}
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          </>
        )}
        {mode !== 'window' && (
          <button type="button" className="icon-button" aria-label="Pop out" title="Pop out" onClick={() => void popOut()}>
            <ExternalLink size={14} aria-hidden="true" />
          </button>
        )}
        <button type="button" className="icon-button" aria-label="Close" title="Close"
          onClick={() => { if (closeFailed.current) done(); else void close(); }}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </header>
  );

  const form = (
    <div className="compose-form" hidden={minimized} {...drop.handlers}>
      <div className="compose-field" hidden={!metaShown}>
        <label className="compose-field-label" htmlFor={`${titleID}-from`}>From</label>
        <FromPicker id={`${titleID}-from`} accounts={accounts ?? []} identities={identities} ownName={ownName}
          choice={{ accountID, identityID: fields.identityID }} cannotSend={cannotSend} missingAccount={missingAccount}
          describedBy={needsAccountChoice ? `${titleID}-from-note` : undefined}
          onChange={changeFrom} />
      </div>
      {needsAccountChoice && (
        <p id={`${titleID}-from-note`} className="compose-from-note">
          {accountNote}
        </p>
      )}
      <RecipientField
        userID={userID}
        label="To"
        values={fields.to}
        onChange={(to) => update({ to })}
        autoFocus={focusToOnMount.current}
        inputRef={toInputRef}
        trailing={(
          <span className="compose-copy-toggles">
            {!showCc && <button type="button" className="compose-copy-toggle" onClick={() => setShowCc(true)}>Cc</button>}
            {!showBcc && <button type="button" className="compose-copy-toggle" onClick={() => setShowBcc(true)}>Bcc</button>}
            {!metaShown && <button type="button" className="compose-copy-toggle" onClick={() => setShowMeta(true)}>From / Subject</button>}
          </span>
        )}
      />
      {showCc && <RecipientField userID={userID} label="Cc" values={fields.cc} onChange={(cc) => update({ cc })} autoFocus={fields.cc.length === 0} />}
      {showBcc && <RecipientField userID={userID} label="Bcc" values={fields.bcc} onChange={(bcc) => update({ bcc })} autoFocus={fields.bcc.length === 0} />}
      <div className="compose-field" hidden={!metaShown}>
        <label className="compose-field-label" htmlFor={`${titleID}-subject`}>Subject</label>
        <input ref={subjectInputRef} id={`${titleID}-subject`} className="compose-subject" type="text" value={fields.subject}
          onChange={(event) => update({ subject: event.target.value })} />
      </div>
      <span id={bodyLabelID} className="sr-only">Message</span>
      {draft.state.kind === 'conflict' && (
        <SaveConflict gone={draft.state.gone}
          onKeepMine={() => void draft.keepMine(latest.current).then((kept) => {
            setFields((value) => ({ ...value, attachments: kept.attachments, inlineImages: kept.inlineImages, bodyHTML: kept.bodyHTML }));
            if (kept.bodyHTML !== latest.current.bodyHTML) setEditorKey((k) => k + 1);
            closeFailed.current = false;
            setStatus(null);
          }, (error) => setStatus({ text: errorText(error), error: true }))}
          onLoadTheirs={() => void draft.loadTheirs().then((theirs) => {
            if (!theirs) return;
            setFields(theirs);
            setShowCc(theirs.cc.length > 0);
            setShowBcc(theirs.bcc.length > 0);
            setRemoveInviteWarning(false);
            inviteBaselineRef.current = null;
            userEditedInviteRef.current = false;
            setEditorKey((k) => k + 1);
            closeFailed.current = false;
            setStatus(null);
          }, (error) => setStatus({ text: errorText(error), error: true }))} />
      )}
      {plainWarning && (
        <PlainTextWarning images={plainWarning.images} onConfirm={() => setPlainText(true, true)}
          onCancel={() => setPlainWarning(null)} />
      )}
      {removeInviteWarning && (
        <InviteRemoveWarning onConfirm={() => clearCalendarInvite(true)} onCancel={cancelRemoveInvite} />
      )}
      {current.calendarInvite && (
        <InviteStrip
          invite={current.calendarInvite}
          calendars={localWritableCalendars}
          calendarsState={calendarsState}
          defaultTimezone={zone}
          timeFormat={timeFormat}
          recurrenceKey={editorKey}
          disabled={busy}
          removeButtonRef={inviteRemoveBtnRef}
          onRetryCalendars={() => void calendarsQueryResult.refetch()}
          onTimingValidityChange={handleInviteTimingValidity}
          onChange={updateCalendarInvite}
          onRemove={requestRemoveInvite}
        />
      )}
      {plain ? (
        <PlainTextBody ref={plainBodyRef} value={fields.bodyText} initialSelection={session.seed.editorSelection} labelledBy={bodyLabelID}
          autoFocus={focusBodyOnMount}
          onChange={(bodyText) => update(latest.current.plainText === null && latest.current.bodyHTML !== ''
            ? { bodyText, bodyHTML: '' }
            : { bodyText })} onSubmit={handlePrimarySubmit} />
      ) : (
        <ComposeEditor key={editorKey} initialHTML={fields.bodyHTML} initialSelection={session.seed.editorSelection} labelledBy={bodyLabelID}
          autoFocus={focusBodyOnMount}
          onChange={(bodyHTML) => update(latest.current.plainText === null && latest.current.bodyText !== ''
            ? { bodyHTML, bodyText: '' }
            : { bodyHTML })} onSubmit={handlePrimarySubmit}
          onEscape={() => handleEscape(mode === 'inline' ? inlineRef.current : dialogRef.current)}
          onImages={addImages} onReady={(editor) => { editorRef.current = editor; }}
          inlineImages={fields.inlineImages}
          onPickInlineImagePreset={handlePickInlineImagePreset}
          toolbarTrailing={signatureMenu} />
      )}
      {fields.quoteHTML && (
        <QuotedOriginal html={fields.quoteHTML} forward={replyKind === 'forward'} onQuoteInline={quoteInline}
          onRemove={() => update({ quoteHTML: '' })} />
      )}
      <AttachmentChips attachments={fields.attachments} uploads={uploads} onRemove={removeAttachment}
        onDismissUpload={(key) => setUploads((list) => list.filter((upload) => upload.key !== key))} />
      <SizeWarning
        messageBytes={messageBytes}
        limitBytes={limitBytes}
        estimated={hasEstimatedInlineImages}
        regularEncodedBytes={regularEncodedBytes}
        inlineRawBytes={inlineRawBytes}
      />
      <SendChecksStrip
        checks={visibleSendChecks}
        paused={pausedSend !== null}
        zone={zone}
        disabled={busy}
        stripRef={checkStripRef}
        onAttachFile={handleCheckAttachFile}
        onAddRecipientToCc={handleCheckAddRecipientToCc}
        onAddSubject={handleCheckAddSubject}
        onEditMessage={handleCheckEditMessage}
        onPickAnotherTime={handleCheckPickAnotherTime}
        onDismiss={handleCheckDismiss}
      />
      {fields.followUp ? (
        <div className="compose-follow-up-bar" data-testid="compose-follow-up-bar">
          <span className="compose-follow-up-pill" data-testid="compose-follow-up-pill">
            <button
              type="button"
              className="compose-follow-up-pill-trigger"
              disabled={busy}
              onClick={() => scheduleOpenMenuRef.current?.()}
            >
              <Clock size={13} aria-hidden="true" />
              <span>{formatArmedFollowUpLabel(fields.followUp, zone, dateTimePrefs)}</span>
            </button>
            <button
              type="button"
              className="compose-follow-up-pill-remove"
              data-testid="compose-follow-up-remove"
              aria-label="Remove follow-up reminder"
              title="Remove follow-up reminder"
              disabled={busy}
              onClick={() => update({ followUp: null })}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        </div>
      ) : suggestedFollowUp ? (
        <div
          className="compose-follow-up-suggestion"
          role="status"
          data-testid="compose-follow-up-suggestion"
          data-suggestion-kind={suggestedFollowUp.kind}
        >
          <Clock size={13} aria-hidden="true" className="compose-follow-up-suggestion-icon" />
          <span className="compose-follow-up-suggestion-text">
            Follow up {formatFollowUpTime(suggestedFollowUp.remindAt, zone, dateTimePrefs)} if no reply?
          </span>
          <div className="compose-follow-up-suggestion-actions">
            <button
              type="button"
              className="secondary-button compose-follow-up-suggestion-set"
              data-testid="compose-follow-up-suggestion-set"
              disabled={busy}
              onClick={() => update({ followUp: { remind_at: suggestedFollowUp.remindAt.toISOString() } })}
            >
              Set
            </button>
            <button
              type="button"
              className="icon-button compose-follow-up-suggestion-dismiss"
              data-testid="compose-follow-up-suggestion-dismiss"
              aria-label="Dismiss follow-up suggestion"
              title="Dismiss"
              disabled={busy}
              onClick={() => setDismissedChecks(recordSessionDismissal(session.key, 'suggest_follow_up'))}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}
      <footer className="compose-footer">
        {!isPhone && sendControl}
        <div className="compose-attach-actions">
          <AttachButton onFiles={addFiles} disabled={busy} inputRef={attachInputRef} />
          <ComposeDriveActions
            userID={userID}
            disabled={busy}
            maxFileBytes={maxFileBytes}
            messageBytes={messageBytes}
            regularEncodedBytes={regularEncodedBytes}
            inlineRawBytes={inlineRawBytes}
            limitBytes={limitBytes}
            onAttachDriveItem={attachDriveItem}
            onInsertShareLink={insertShareLink}
          />
          <button
            ref={inviteToggleRef}
            type="button"
            className="icon-button compose-invite-toggle"
            aria-label="Add invite"
            title="Add invite"
            aria-pressed={current.calendarInvite !== null}
            disabled={busy}
            data-testid="compose-invite-toggle"
            onClick={toggleCalendarInvite}
          >
            <CalendarPlus size={15} aria-hidden="true" />
          </button>
          {plain && (
            <EmojiPickerPopover
              label="Insert emoji"
              side="top"
              align="start"
              finalFocus={() => resolveEmojiPickerFinalFocus(plainBodyRef.current?.getElement() ?? null)}
              onOpenChange={(open) => {
                if (open) plainBodyRef.current?.closeShortcodeMenu();
              }}
              onSelect={(emoji) => plainBodyRef.current?.insertText(emoji)}
              trigger={
                <IconButton
                  icon={Smile}
                  label="Insert emoji"
                  size={15}
                  disabled={busy}
                  data-testid="compose-insert-emoji"
                  onMouseDown={(event) => {
                    if (event.button === 0) event.preventDefault();
                  }}
                />
              }
            />
          )}
          {plain && signatureMenu}
        </div>
        <PlainTextSwitch checked={plain} onChange={(next) => setPlainText(next)} disabled={busy} />
        <span className="compose-status" role="status" data-error={status?.error ? '' : undefined}>
          {status?.text ?? <SaveStatus state={draft.state} />}
        </span>
        <button type="button" className="icon-button" aria-label="Discard draft" title="Discard draft"
          disabled={busy} onClick={() => void discard()}>
          <Trash2 size={15} aria-hidden="true" />
        </button>
      </footer>
    </div>
  );

  if (mode === 'window') {
    return (
      <main ref={windowRef} className="compose-sheet" data-view="window" data-testid="compose-sheet" data-dropping={drop.over ? '' : undefined} aria-labelledby={titleID} onKeyDown={onKeyDown}>
        {header}
        {form}
      </main>
    );
  }
  if (mode === 'inline') {
    return (
      <section ref={inlineRef} className="compose-sheet" data-view="inline" data-testid="compose-sheet" data-dropping={drop.over ? '' : undefined} aria-labelledby={titleID} onKeyDown={onKeyDown}>
        {header}
        {form}
      </section>
    );
  }
  const expandedDialogStyle: CSSProperties | undefined =
    !isPhone && view === 'expanded' && expandedHeight !== null
      ? ({ '--compose-expanded-height': `${effectiveExpandedHeight}px` } as CSSProperties)
      : undefined;
  const showExpandedResizeHandles = !isPhone && view === 'expanded';
  const renderResizeHandle = (edge: VerticalResizeEdge) => (
    <div
      className="compose-resize-handle"
      role="separator"
      tabIndex={0}
      aria-label={edge === 'top' ? 'Resize composer top edge' : 'Resize composer bottom edge'}
      aria-controls={sheetID}
      aria-orientation="horizontal"
      aria-valuemin={expandedBounds.min}
      aria-valuemax={expandedBounds.max}
      aria-valuenow={effectiveExpandedHeight}
      aria-valuetext={`${effectiveExpandedHeight} pixels`}
      title="Drag to resize. Double-click to reset."
      data-edge={edge}
      data-active={resizingEdge === edge ? 'true' : undefined}
      data-testid={edge === 'top' ? 'compose-resize-top' : 'compose-resize-bottom'}
      onPointerDown={(event) => handleResizePointerDown(edge, event)}
      onPointerMove={handleResizePointerMove}
      onPointerUp={finishResize}
      onPointerCancel={finishResize}
      onLostPointerCapture={finishResize}
      onDoubleClick={() => setExpandedHeight(null)}
      onKeyDown={(event) => handleResizeKeyDown(edge, event)}
    />
  );

  return (
    <dialog
      ref={dialogRef}
      id={sheetID}
      popover="manual"
      tabIndex={-1}
      className="compose-sheet"
      data-view={view}
      data-resizing={resizingEdge ? 'true' : undefined}
      data-testid="compose-sheet"
      data-dropping={drop.over ? '' : undefined}
      aria-labelledby={titleID}
      style={expandedDialogStyle}
      onKeyDown={onKeyDown}
    >
      {showExpandedResizeHandles && renderResizeHandle('top')}
      {header}
      {form}
      {showExpandedResizeHandles && renderResizeHandle('bottom')}
    </dialog>
  );
}

// ComposeHost lives in the workspace shell and renders the open message when
// it is docked. An inline reply is rendered by its conversation (reply.tsx).
// The unified `c` shortcut is owned by the workspace shell (`shell.create`).
export function ComposeHost({ userID }: { userID: string }) {
  const session = useCompose((s) => s.session);
  const sending = useCompose((s) => s.sending);

  return (
    <>
      {session?.placement === 'docked' && <ComposeSheet key={session.key} userID={userID} session={session} />}
      {sending && (
        <SendToast
          key={
            sending.kind === 'outbox' || sending.kind === 'scheduled'
              ? sending.outboxID
              : sending.kind === 'submitting'
                ? sending.sendID
                : 'error'
          }
          userID={userID}
          notice={sending}
        />
      )}
    </>
  );
}
