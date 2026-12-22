import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import {
  getDeviceTimeZone,
  normalizeTimeZone,
  type CalendarResource,
  type MailDraftCalendarInvite,
} from '../../../calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '../../../core';
import type { ComposerEngineHandle } from '../../../mail/composer-engine';
import type { ImageManipulatorAdapter } from '../../../mail/composer-engine/photo-converter';
import {
  openComposer,
  parseMailtoUrl,
  useComposerLauncher,
  useShellMinimizeBar,
  type ComposerSeed,
} from '../../../navigation';
import type { PendingChangesEngine, WaitingMailReminderController } from '../../../queue';
import type { CacheStore } from '../../../storage';
import type { DurableMailStagingStore } from '../../../storage/durable-staging';
import { DriveFilePickerSheet } from '../../drive/DriveFilePickerSheet';
import type { DriveItem } from '../../drive/drive-logic';
import {
  DEFAULT_SMTP_MAX_MESSAGE_BYTES,
  cacheDraftImagePreview,
  createDefaultComposerAttachmentPickers,
  getCachedDraftImagePreviews,
  hydrateDraftInlineImages,
  prepareInlineImageInsert,
  prepareStagedInlineImageForOffline,
  validateAttachmentAgainstLimit,
  validateTotalMessageSize,
  type ComposerAttachmentPickers,
  type PickedLocalFile,
} from './attachment-manager';
import {
  attachDriveFileToDraftOnline,
  attachmentFromApi,
  deleteDraftOnline,
  fetchComposerBootstrapData,
  fetchDraftById,
  fetchRecipientSuggestions,
  fetchReplySeed,
  promoteMessageToDraft,
  queueOfflineDraftOrSend,
  saveDraftOnline,
  sendDraftOnline,
  undoOutboxSendOnline,
  uploadDraftAttachmentOnline,
  type ComposerBootstrapData,
} from './composer-api';
import { ComposerMinimizeBar } from './ComposerMinimizeBar';
import {
  AttachmentSourceModal,
  FollowUpPickerModal,
  IdentityPickerModal,
  ScheduleSendPickerModal,
  SignaturePickerModal,
} from './ComposerPickers';
import {
  evaluateSuggestedFollowUp,
  type FollowUpSuggestion,
} from './follow-up-detector';
import { htmlToPlainText, plainTextToHtml } from './html-text';
import {
  createDefaultCalendarInvite,
  validateDraftCalendarInvite,
} from './InviteStrip';
import { MailComposerSheet } from './MailComposerSheet';
import {
  evaluateSendChecks,
  extractNamedRecipientCandidates,
  normalizeForRecipientMatch,
} from './send-checks';
import {
  applyExplicitSignatureHtml,
  applyExplicitSignatureText,
  assembleDraftBodyHtml,
  convertPlainBodyToRichParts,
  convertRichPartsToPlainBody,
  extractEditableBodyAndSignature,
  resolveIdentityDefaultSignature,
  swapSignatureOnIdentityChangeHtml,
  swapSignatureOnIdentityChangeText,
} from './signature-manager';
import type {
  ComposerAttachmentItem,
  ComposerDraftState,
  ComposerPreferencesSnapshot,
  ComposerPresentationState,
  ComposerRecipientChip,
  ComposerSaveStatus,
  MailAccountResource,
  MailDraftResource,
  MailFollowUpSpec,
  MailIdentityResource,
  MailSignatureResource,
  RecipientSuggestion,
  UndoSendToastState,
} from './types';
import { UndoSendToast } from './UndoSendToast';

export const ONLINE_AUTOSAVE_DEBOUNCE_MS = 2_000;

export interface MailComposerHostProps {
  /** Optional API client override (defaults to CoreRuntime `apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional preloaded accounts/identities/signatures/preferences (also handy in tests). */
  readonly initialBootstrap?: ComposerBootstrapData;
  /** Optional preloaded calendars for the Invite strip. */
  readonly calendars?: readonly CalendarResource[];
  /** Optional offline state override (defaults to CoreRuntime `reachability`). */
  readonly isOfflineOverride?: boolean;
  /** Optional PendingChangesEngine override (defaults to MobileRuntime `queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional DurableMailStagingStore override (defaults to MobileRuntime `mailStagingStore`). */
  readonly stagingStore?: DurableMailStagingStore | null;
  /** Optional CacheStore override (defaults to MobileRuntime `storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional WaitingMailReminderController override. */
  readonly waitingMailReminder?: WaitingMailReminderController | null;
  /** Optional attachment picker adapter for deterministic tests. */
  readonly attachmentPickers?: ComposerAttachmentPickers;
  /** Optional image manipulator adapter for deterministic tests. */
  readonly imageManipulator?: ImageManipulatorAdapter;
  /** Optional recipient suggestion search override for tests. */
  readonly onSearchSuggestions?: (query: string) => Promise<readonly RecipientSuggestion[]>;
  /** Optional autosave debounce override (defaults to 2000ms). */
  readonly autosaveDelayMs?: number;
}

function makeEmptyDraft(
  account?: MailAccountResource,
  identity?: MailIdentityResource,
): ComposerDraftState {
  const plainText = Boolean(account?.plain_text_default);
  const defaultSig = resolveIdentityDefaultSignature(identity, false);
  return {
    localDraftId: `local_drf_${newIdempotencyKey()}`,
    serverDraftId: null,
    etag: null,
    accountId: identity?.account_id ?? account?.id ?? '',
    identityId: identity?.id ?? '',
    mode: 'new',
    sourceMessageId: '',
    sourceKind: '',
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    plainText,
    bodyHtml: '<p></p>',
    signatureHtml: plainText ? null : (defaultSig?.html ?? null),
    signatureId: plainText ? '' : (defaultSig?.id ?? ''),
    bodyText: plainText && defaultSig?.text ? `\n\n-- \n${defaultSig.text}` : '',
    quoteHtml: '',
    attachments: [],
    inlineImages: [],
    previewMap: {},
    calendarInvite: null,
    followUp: null,
    dirty: false,
  };
}

function summarizeRecipients(draft: ComposerDraftState): string {
  const all = [...draft.to, ...draft.cc, ...draft.bcc];
  if (all.length === 0) return '';
  const first = all[0]!;
  const label = first.name || first.email;
  return all.length > 1 ? `${label} +${all.length - 1}` : label;
}

function hasAnyDraftContent(draft: ComposerDraftState): boolean {
  if (draft.to.length > 0 || draft.cc.length > 0 || draft.bcc.length > 0) return true;
  if (draft.subject.trim()) return true;
  if (draft.attachments.length > 0 || draft.inlineImages.length > 0) return true;
  if (draft.calendarInvite || draft.followUp) return true;
  const prose = draft.plainText ? draft.bodyText.trim() : htmlToPlainText(draft.bodyHtml).trim();
  return prose.length > 0;
}

/**
 * Global Wave 1 Email Composer Host mounted inside `AppShell` (`mobile/app/(tabs)/_layout.tsx`).
 *
 * Subscribes to `#1085` `useComposerLauncher`, keeps the Gate 2 pre-warmed Tiptap DOM
 * editor mounted across open / minimize / restore transitions, registers the slim
 * Minimize bar via `#1085` `useShellMinimizeBar`, and surfaces the bottom-center
 * Undo Send toast after online sends.
 */
export function MailComposerHost({
  apiClient: providedApiClient,
  initialBootstrap,
  calendars,
  isOfflineOverride,
  queueEngine: providedQueueEngine,
  stagingStore: providedStagingStore,
  cacheStore: providedCacheStore,
  waitingMailReminder: providedWaitingReminder,
  attachmentPickers: providedPickers,
  imageManipulator,
  onSearchSuggestions: providedSearchSuggestions,
  autosaveDelayMs = ONLINE_AUTOSAVE_DEBOUNCE_MS,
}: MailComposerHostProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);

  const apiClient = providedApiClient !== undefined ? providedApiClient : (coreRuntime?.apiClient ?? null);
  const queueEngine = providedQueueEngine !== undefined ? providedQueueEngine : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    providedStagingStore !== undefined ? providedStagingStore : (mobileRuntime?.mailStagingStore ?? null);
  const cacheStore =
    providedCacheStore !== undefined ? providedCacheStore : (mobileRuntime?.storage?.cache ?? null);
  const waitingMailReminder =
    providedWaitingReminder !== undefined
      ? providedWaitingReminder
      : (mobileRuntime?.waitingMailReminder ?? null);

  const isOffline =
    isOfflineOverride !== undefined
      ? isOfflineOverride
      : coreRuntime?.reachability.status === 'offline';

  const authState = coreRuntime?.authSession.state;
  const instanceUrl = authState?.status === 'signed_in' ? authState.instanceUrl : null;
  const resolveAccessToken = useCallback(async (): Promise<string | null> => {
    const raw = await Promise.resolve(coreRuntime?.authSession.getAccessToken());
    return raw ?? null;
  }, [coreRuntime]);
  const ownName = mobileRuntime?.userProfile?.displayName ?? '';

  const pickers = useMemo(
    () => providedPickers ?? createDefaultComposerAttachmentPickers(),
    [providedPickers],
  );

  const [accounts, setAccounts] = useState<readonly MailAccountResource[]>(
    initialBootstrap?.accounts ?? [],
  );
  const [identities, setIdentities] = useState<readonly MailIdentityResource[]>(
    initialBootstrap?.identities ?? [],
  );
  const [signatures, setSignatures] = useState<readonly MailSignatureResource[]>(
    initialBootstrap?.signatures ?? [],
  );
  const [preferences, setPreferences] = useState<ComposerPreferencesSnapshot>(
    initialBootstrap?.preferences ?? {},
  );

  const [presentation, setPresentation] = useState<ComposerPresentationState>('closed');
  const [hasMountedSheet, setHasMountedSheet] = useState<boolean>(false);
  const pendingEditorDraftRef = useRef<ComposerDraftState | null>(null);
  const [draft, setDraft] = useState<ComposerDraftState>(() =>
    makeEmptyDraft(initialBootstrap?.accounts[0], initialBootstrap?.identities[0]),
  );
  const [saveStatus, setSaveStatus] = useState<ComposerSaveStatus>('idle');
  const [sendError, setSendError] = useState<string | null>(null);
  const [sizeError, setSizeError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const [identityPickerOpen, setIdentityPickerOpen] = useState(false);
  const [signaturePickerOpen, setSignaturePickerOpen] = useState(false);
  const [schedulePickerOpen, setSchedulePickerOpen] = useState(false);
  const [followUpPickerOpen, setFollowUpPickerOpen] = useState(false);
  const [attachPickerOpen, setAttachPickerOpen] = useState(false);
  const [driveFilePickerOpen, setDriveFilePickerOpen] = useState(false);
  const [attachingFromDrive, setAttachingFromDrive] = useState(false);
  const [driveAttachError, setDriveAttachError] = useState<string | null>(null);
  const attachingFromDriveRef = useRef(false);
  const attachedDriveItemIdsRef = useRef<Set<string>>(new Set());

  const [dismissedChecks, setDismissedChecks] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedFollowUpSuggest, setDismissedFollowUpSuggest] = useState(false);
  const [candidateSuggestions, setCandidateSuggestions] = useState<
    ReadonlyMap<string, readonly RecipientSuggestion[]>
  >(() => new Map());
  const [pendingSendConfirm, setPendingSendConfirm] = useState<{
    readonly phase: 'send' | 'schedule';
    readonly deliverAt?: Date;
  } | null>(null);
  const [undoToast, setUndoToast] = useState<UndoSendToastState | null>(null);

  const editorRef = useRef<ComposerEngineHandle | null>(null);
  const draftRef = useRef<ComposerDraftState>(draft);
  const handleAttachFileRef = useRef<((picked: PickedLocalFile | null) => Promise<void>) | null>(
    null,
  );
  const createKeyRef = useRef<string>(newIdempotencyKey());
  const bootstrapLoadedRef = useRef<boolean>(Boolean(initialBootstrap));
  const bootstrapRef = useRef({ accounts, identities, signatures, preferences });

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    bootstrapRef.current = { accounts, identities, signatures, preferences };
  }, [accounts, identities, signatures, preferences]);

  const zone = normalizeTimeZone(preferences.calendar_timezone, getDeviceTimeZone());

  const ensureBootstrap = useCallback(async (): Promise<ComposerBootstrapData> => {
    // Refresh accounts, identities, signatures, and preferences on composer open
    // whenever online (preserving explicit `initialBootstrap` injection for tests).
    if (initialBootstrap || !apiClient || isOffline) {
      return bootstrapRef.current;
    }
    try {
      const data = await fetchComposerBootstrapData(apiClient);
      bootstrapLoadedRef.current = true;
      setAccounts(data.accounts);
      setIdentities(data.identities);
      setSignatures(data.signatures);
      setPreferences(data.preferences);
      bootstrapRef.current = data;
      return data;
    } catch {
      return bootstrapRef.current;
    }
  }, [apiClient, initialBootstrap, isOffline]);

  const loadDraftIntoEditor = useCallback((nextDraft: ComposerDraftState) => {
    if (!nextDraft.plainText) {
      pendingEditorDraftRef.current = nextDraft;
      if (!editorRef.current) {
        return;
      }
      const dims: Record<string, { naturalWidth: number; naturalHeight: number }> = {};
      for (const img of nextDraft.inlineImages) {
        if (img.contentUrl && img.width && img.height) {
          dims[img.contentUrl] = { naturalWidth: img.width, naturalHeight: img.height };
        }
      }
      editorRef.current.loadDraft({
        draftKey: nextDraft.serverDraftId ?? nextDraft.localDraftId,
        html: nextDraft.bodyHtml || '<p></p>',
        previewMap: { ...nextDraft.previewMap },
        imageDimensions: dims,
      });
      pendingEditorDraftRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (hasMountedSheet && editorRef.current && pendingEditorDraftRef.current) {
      loadDraftIntoEditor(pendingEditorDraftRef.current);
    }
  }, [hasMountedSheet, loadDraftIntoEditor, presentation]);

  const streamDraftInlineImages = useCallback(
    (draftLocalId: string, bodyHtml: string) => {
      if (!bodyHtml || !instanceUrl) return;
      void (async () => {
        const accessToken = await resolveAccessToken();
        if (!accessToken || draftRef.current.localDraftId !== draftLocalId) return;
        await hydrateDraftInlineImages({
          bodyHtml,
          instanceUrl,
          accessToken,
          onImageHydrated: (canonicalUrl, dataUrl) => {
            if (draftRef.current.localDraftId !== draftLocalId) return;
            editorRef.current?.updatePreviewMap({ [canonicalUrl]: dataUrl });
            setDraft((prev) =>
              prev.localDraftId === draftLocalId
                ? {
                    ...prev,
                    previewMap: {
                      ...prev.previewMap,
                      [canonicalUrl]: dataUrl,
                    },
                  }
                : prev,
            );
          },
        });
      })();
    },
    [instanceUrl, resolveAccessToken],
  );

  const hydrateAndLoadServerDraft = useCallback(
    (
      serverDraft: MailDraftResource,
      sigs: readonly MailSignatureResource[],
    ): ComposerDraftState => {
      const extracted = extractEditableBodyAndSignature(serverDraft.body_html ?? '', sigs);
      // Immediately populate any already-cached inline images synchronously so the
      // draft opens on frame 0 without blocking on network image downloads.
      const { previewMap } = getCachedDraftImagePreviews(extracted.bodyHtml, instanceUrl);
      const allAtts = (serverDraft.attachments ?? []).map(attachmentFromApi);
      const nextDraft: ComposerDraftState = {
        localDraftId: `local_${serverDraft.id}`,
        serverDraftId: serverDraft.id,
        etag: serverDraft.etag,
        accountId: serverDraft.account_id,
        identityId: serverDraft.identity_id,
        mode: serverDraft.source_kind ? serverDraft.source_kind : 'draft',
        sourceMessageId: serverDraft.source_message_id ?? '',
        sourceKind: serverDraft.source_kind ?? '',
        to: (serverDraft.to ?? []).map((a) => ({ email: a.address, ...(a.name ? { name: a.name } : {}) })),
        cc: (serverDraft.cc ?? []).map((a) => ({ email: a.address, ...(a.name ? { name: a.name } : {}) })),
        bcc: (serverDraft.bcc ?? []).map((a) => ({ email: a.address, ...(a.name ? { name: a.name } : {}) })),
        subject: serverDraft.subject ?? '',
        plainText: Boolean(serverDraft.plain_text),
        bodyHtml: extracted.bodyHtml || '<p></p>',
        signatureHtml: extracted.signatureHtml,
        signatureId: extracted.signatureId,
        bodyText: serverDraft.body_text ?? '',
        quoteHtml: serverDraft.quote_html ?? '',
        attachments: allAtts.filter((a) => !a.inline),
        inlineImages: allAtts.filter((a) => a.inline),
        previewMap,
        calendarInvite: serverDraft.calendar_invite ?? null,
        followUp: serverDraft.follow_up ?? null,
        dirty: false,
      };
      return nextDraft;
    },
    [instanceUrl],
  );

  // Launch handler wired to #1085 global composer bus.
  const handleLaunch = useCallback(
    (seed: ComposerSeed) => {
      void (async () => {
        const boot = await ensureBootstrap();
        createKeyRef.current = newIdempotencyKey();
        setSendError(null);
        setSizeError(null);
        setPendingSendConfirm(null);
        setDismissedChecks(new Set());
        setDismissedFollowUpSuggest(false);
        setSaveStatus('idle');

        // 0. Local queued ("Waiting to send") draft — restore full durable payload and
        // staged attachments BEFORE cancelling the queued send so nothing is lost.
        if (seed.localDraftId) {
          const payload = seed.localDraftPayload ?? {};
          const parseAddrs = (raw: unknown): ComposerRecipientChip[] => {
            if (!Array.isArray(raw)) return [];
            const chips: ComposerRecipientChip[] = [];
            for (const entry of raw) {
              if (!entry || typeof entry !== 'object') continue;
              const obj = entry as Record<string, unknown>;
              const email =
                typeof obj.address === 'string'
                  ? obj.address.trim()
                  : typeof obj.email === 'string'
                    ? obj.email.trim()
                    : '';
              if (!email) continue;
              const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
              chips.push(name ? { email, name } : { email });
            }
            return chips;
          };

          const rawAccountId =
            typeof payload.account_id === 'string' && payload.account_id
              ? payload.account_id
              : seed.accountId;
          const rawIdentityId =
            typeof payload.identity_id === 'string' && payload.identity_id
              ? payload.identity_id
              : seed.identityId;
          const targetIdentity =
            (rawIdentityId ? boot.identities.find((i) => i.id === rawIdentityId) : undefined) ??
            (rawAccountId
              ? boot.identities.find((i) => i.account_id === rawAccountId && i.is_primary) ??
                boot.identities.find((i) => i.account_id === rawAccountId)
              : undefined) ??
            boot.identities[0];
          const targetAccount =
            boot.accounts.find((a) => a.id === (rawAccountId ?? targetIdentity?.account_id)) ??
            boot.accounts[0];

          const plainText = Boolean(payload.plain_text);
          const rawBodyHtml = typeof payload.body_html === 'string' ? payload.body_html : '';
          const extracted = extractEditableBodyAndSignature(rawBodyHtml, boot.signatures);
          const stagedRows = stagingStore
            ? await stagingStore.listStagedAttachmentsForDraft(seed.localDraftId).catch(() => [])
            : [];
          const stagedAttachments: ComposerAttachmentItem[] = stagedRows
            .filter((row) => !row.isInline)
            .map((row) => ({
              id: row.id,
              localStagedId: row.id,
              filename: row.filename,
              contentType: row.contentType,
              sizeBytes: row.byteSize,
              inline: false,
            }));
          const stagedInline: ComposerAttachmentItem[] = stagedRows
            .filter((row) => row.isInline)
            .map((row) => ({
              id: row.id,
              localStagedId: row.id,
              filename: row.filename,
              contentType: row.contentType,
              sizeBytes: row.byteSize,
              inline: true,
              contentUrl: row.serverContentUrl ?? row.placeholderId ?? undefined,
              width: row.width,
              height: row.height,
            }));

          const link = stagingStore
            ? await stagingStore.getDraftLink(seed.localDraftId).catch(() => null)
            : null;

          const nextDraft: ComposerDraftState = {
            localDraftId: seed.localDraftId,
            serverDraftId: link?.serverDraftId ?? null,
            etag: link?.etag ?? null,
            accountId: targetAccount?.id ?? rawAccountId ?? '',
            identityId: targetIdentity?.id ?? rawIdentityId ?? '',
            mode: 'draft',
            sourceMessageId:
              typeof payload.source_message_id === 'string' ? payload.source_message_id : '',
            sourceKind:
              payload.source_kind === 'reply' ||
              payload.source_kind === 'reply_all' ||
              payload.source_kind === 'forward'
                ? payload.source_kind
                : '',
            to: parseAddrs(payload.to),
            cc: parseAddrs(payload.cc),
            bcc: parseAddrs(payload.bcc),
            subject: typeof payload.subject === 'string' ? payload.subject : (seed.subject ?? ''),
            plainText,
            bodyHtml: extracted.bodyHtml || '<p></p>',
            signatureHtml: plainText ? null : extracted.signatureHtml,
            signatureId: plainText ? '' : extracted.signatureId,
            bodyText: typeof payload.body_text === 'string' ? payload.body_text : '',
            quoteHtml: typeof payload.quote_html === 'string' ? payload.quote_html : '',
            attachments: stagedAttachments,
            inlineImages: stagedInline,
            previewMap: {},
            calendarInvite:
              payload.calendar_invite && typeof payload.calendar_invite === 'object'
                ? (payload.calendar_invite as MailDraftCalendarInvite)
                : null,
            followUp:
              payload.follow_up && typeof payload.follow_up === 'object'
                ? (payload.follow_up as MailFollowUpSpec)
                : null,
            dirty: true,
          };

          setDraft(nextDraft);
          setHasMountedSheet(true);
          setPresentation('open');
          loadDraftIntoEditor(nextDraft);

          // Cancel the queued send record AFTER hydrating composer so it won't auto-send
          // while editing (keeping localDraftId and staged attachment files intact).
          if (seed.pendingSendChangeId && queueEngine) {
            await queueEngine.discardItem(seed.pendingSendChangeId).catch(() => undefined);
          }
          return;
        }

        // 1. Existing server draft (or IMAP msg_... draft promoted via POST /messages/{id}/draft)
        if (seed.draftId && apiClient && !isOffline) {
          try {
            const loaded = seed.draftId.startsWith('msg_')
              ? await promoteMessageToDraft(apiClient, seed.draftId)
              : await fetchDraftById(apiClient, seed.draftId);
            if (loaded) {
              const nextDraft = hydrateAndLoadServerDraft(loaded, boot.signatures);
              setDraft(nextDraft);
              draftRef.current = nextDraft;
              setHasMountedSheet(true);
              setPresentation('open');
              loadDraftIntoEditor(nextDraft);
              streamDraftInlineImages(nextDraft.localDraftId, nextDraft.bodyHtml);
              return;
            }
          } catch {
            // Fall through to seed-constructed draft.
          }
        }

        // 2. Reply / Reply All / Forward via server reply-seed
        if (
          seed.messageId &&
          (seed.mode === 'reply' || seed.mode === 'reply_all' || seed.mode === 'forward') &&
          apiClient &&
          !isOffline
        ) {
          try {
            const replySeed = await fetchReplySeed(apiClient, seed.messageId, seed.mode, zone);
            if (replySeed) {
              const targetAccount = boot.accounts.find((a) => a.id === replySeed.account_id);
              const plainText = Boolean(targetAccount?.plain_text_default);
              const extracted = extractEditableBodyAndSignature(
                replySeed.body_html ?? '',
                boot.signatures,
                replySeed.reply_signature_id || undefined,
              );
              const nextDraft: ComposerDraftState = {
                localDraftId: `local_drf_${newIdempotencyKey()}`,
                serverDraftId: null,
                etag: null,
                accountId: replySeed.account_id,
                identityId: replySeed.identity_id,
                mode: seed.mode,
                sourceMessageId: replySeed.source_message_id,
                sourceKind: replySeed.source_kind,
                to: (replySeed.to ?? []).map((a) => ({ email: a.address, ...(a.name ? { name: a.name } : {}) })),
                cc: (replySeed.cc ?? []).map((a) => ({ email: a.address, ...(a.name ? { name: a.name } : {}) })),
                bcc: [],
                subject: replySeed.subject ?? '',
                plainText,
                bodyHtml: extracted.bodyHtml || '<p></p>',
                signatureHtml: plainText ? null : extracted.signatureHtml,
                signatureId: plainText ? '' : extracted.signatureId,
                bodyText: replySeed.body_text ?? '',
                quoteHtml: replySeed.quote_html ?? '',
                attachments: (replySeed.attachments ?? []).map((att) => ({
                  id: `fwd_${att.part_id}`,
                  sourcePartId: att.part_id,
                  filename: att.filename,
                  contentType: att.content_type,
                  sizeBytes: att.size_bytes,
                  inline: false,
                })),
                inlineImages: [],
                previewMap: {},
                calendarInvite: null,
                followUp: null,
                dirty: false,
              };
              setDraft(nextDraft);
              setHasMountedSheet(true);
              setPresentation('open');
              loadDraftIntoEditor(nextDraft);
              return;
            }
          } catch {
            // Fall through to local seed.
          }
        }

        // 3. New message / Contacts / mailto: seed — honor mail_startup_account_id when set
        const startupAccountId =
          boot.preferences.mail_startup_account_id &&
          boot.accounts.some((a) => a.id === boot.preferences.mail_startup_account_id)
            ? boot.preferences.mail_startup_account_id
            : undefined;
        const preferredAccountId = seed.accountId ?? startupAccountId;
        const targetIdentity =
          (seed.identityId ? boot.identities.find((i) => i.id === seed.identityId) : undefined) ??
          (preferredAccountId
            ? boot.identities.find((i) => i.account_id === preferredAccountId && i.is_primary) ??
              boot.identities.find((i) => i.account_id === preferredAccountId)
            : undefined) ??
          boot.identities[0];
        const targetAccount =
          boot.accounts.find((a) => a.id === (preferredAccountId ?? targetIdentity?.account_id)) ??
          boot.accounts[0];

        const base = makeEmptyDraft(targetAccount, targetIdentity);
        const seededHtml = seed.bodyHtml
          ? extractEditableBodyAndSignature(seed.bodyHtml, boot.signatures)
          : seed.body
            ? { bodyHtml: plainTextToHtml(seed.body), signatureHtml: base.signatureHtml, signatureId: base.signatureId }
            : null;
        const nextDraft: ComposerDraftState = {
          ...base,
          mode: seed.mode ?? 'new',
          to: seed.to ? [...seed.to] : [],
          cc: seed.cc ? [...seed.cc] : [],
          bcc: seed.bcc ? [...seed.bcc] : [],
          subject: seed.subject ?? '',
          bodyHtml: seededHtml ? seededHtml.bodyHtml : base.bodyHtml,
          signatureHtml: seededHtml ? seededHtml.signatureHtml : base.signatureHtml,
          signatureId: seededHtml ? seededHtml.signatureId : base.signatureId,
          bodyText: seed.body !== undefined ? seed.body : base.bodyText,
          dirty: Boolean(
            seed.to?.length ||
              seed.cc?.length ||
              seed.bcc?.length ||
              seed.subject ||
              seed.body ||
              seed.bodyHtml ||
              seed.attachments?.length,
          ),
        };
        draftRef.current = nextDraft;
        setDraft(nextDraft);
        setHasMountedSheet(true);
        setPresentation('open');
        loadDraftIntoEditor(nextDraft);
        if (seed.attachments && seed.attachments.length > 0) {
          for (const attachment of seed.attachments) {
            await handleAttachFileRef.current?.(attachment);
          }
        }
      })();
    },
    [
      apiClient,
      ensureBootstrap,
      hydrateAndLoadServerDraft,
      isOffline,
      loadDraftIntoEditor,
      queueEngine,
      stagingStore,
      streamDraftInlineImages,
      zone,
    ],
  );

  useComposerLauncher(handleLaunch);

  const searchSuggestions = useCallback(
    async (query: string): Promise<readonly RecipientSuggestion[]> => {
      if (providedSearchSuggestions) {
        return providedSearchSuggestions(query);
      }
      if (!apiClient || isOffline) {
        return [];
      }
      return fetchRecipientSuggestions(apiClient, query);
    },
    [apiClient, isOffline, providedSearchSuggestions],
  );

  // Lookup candidate names mentioned in newly written body for `missing_recipient` Send check.
  useEffect(() => {
    if (presentation !== 'open' || preferences.mail_send_checks_enabled === false) {
      return;
    }
    const prose = draft.plainText ? draft.bodyText : htmlToPlainText(draft.bodyHtml);
    const candidates = extractNamedRecipientCandidates(prose);
    if (candidates.length === 0) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      void Promise.all(
        candidates.map(async (name) => {
          const key = normalizeForRecipientMatch(name);
          const items = await searchSuggestions(name);
          return [key, items] as const;
        }),
      ).then((entries) => {
        if (cancelled) return;
        setCandidateSuggestions((prev) => {
          const next = new Map(prev);
          for (const [k, v] of entries) {
            next.set(k, v);
          }
          return next;
        });
      });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [draft.bodyHtml, draft.bodyText, draft.plainText, preferences.mail_send_checks_enabled, presentation, searchSuggestions]);

  // 2-second online autosave
  const persistDraftNow = useCallback(
    async (
      currentDraft: ComposerDraftState,
      options?: { readonly force?: boolean },
    ): Promise<ComposerDraftState> => {
      if (!options?.force && !hasAnyDraftContent(currentDraft)) {
        return currentDraft;
      }

      if (isOffline || !apiClient) {
        if (queueEngine && stagingStore) {
          await queueOfflineDraftOrSend({
            engine: queueEngine,
            stagingStore,
            draft: currentDraft,
            send: false,
          });
          setSaveStatus('offline_saved');
        }
        return { ...currentDraft, dirty: false };
      }

      setSaveStatus('saving');
      try {
        const saved = await saveDraftOnline({
          apiClient,
          draft: currentDraft,
          idempotencyKey: createKeyRef.current,
          queryClient,
        });
        const updated: ComposerDraftState = {
          ...currentDraft,
          serverDraftId: saved.id,
          etag: saved.etag,
          dirty: false,
        };
        setDraft((prev) =>
          prev.localDraftId === currentDraft.localDraftId
            ? { ...prev, serverDraftId: saved.id, etag: saved.etag, dirty: false }
            : prev,
        );
        setSaveStatus('saved');
        return updated;
      } catch {
        setSaveStatus('error');
        return currentDraft;
      }
    },
    [apiClient, isOffline, queryClient, queueEngine, stagingStore],
  );

  useEffect(() => {
    if (presentation !== 'open' || !draft.dirty) return;
    const timer = setTimeout(() => {
      void persistDraftNow(draftRef.current);
    }, autosaveDelayMs);
    return () => clearTimeout(timer);
  }, [
    autosaveDelayMs,
    draft.accountId,
    draft.attachments,
    draft.bcc,
    draft.bodyHtml,
    draft.bodyText,
    draft.calendarInvite,
    draft.cc,
    draft.dirty,
    draft.followUp,
    draft.identityId,
    draft.inlineImages,
    draft.plainText,
    draft.quoteHtml,
    draft.signatureHtml,
    draft.signatureId,
    draft.subject,
    draft.to,
    persistDraftNow,
    presentation,
  ]);

  // Undo Send Toast 1-second countdown timer
  useEffect(() => {
    if (!undoToast) return;
    const delayMs = undoToast.secondsRemaining <= 0 ? 0 : 1_000;
    const timer = setTimeout(() => {
      setUndoToast((prev) =>
        prev && prev.secondsRemaining > 1
          ? { ...prev, secondsRemaining: prev.secondsRemaining - 1 }
          : null,
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [undoToast]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.id === draft.accountId) ?? accounts[0],
    [accounts, draft.accountId],
  );

  const existingRecipients = useMemo(
    () =>
      [...draft.to, ...draft.cc, ...draft.bcc].map((c) =>
        c.name ? `${c.name} <${c.email}>` : c.email,
      ),
    [draft.bcc, draft.cc, draft.to],
  );

  const fullBodyHtmlForChecks = useMemo(
    () => assembleDraftBodyHtml(draft.bodyHtml, draft.signatureHtml),
    [draft.bodyHtml, draft.signatureHtml],
  );

  const sendChecks = useMemo(
    () =>
      evaluateSendChecks({
        enabled: preferences.mail_send_checks_enabled !== false,
        phase: pendingSendConfirm?.phase ?? 'live',
        plain: draft.plainText,
        bodyHTML: fullBodyHtmlForChecks,
        bodyText: draft.bodyText,
        subject: draft.subject,
        existingRecipients,
        ownIdentities: identities,
        ownName,
        accountEmail: activeAccount?.email,
        hasRegularAttachments: draft.attachments.some((a) => !a.inline),
        hasPendingUploads: draft.attachments.some((a) => a.uploading),
        hasFilledCalendarInvite: Boolean(draft.calendarInvite),
        suggestionsByCandidate: candidateSuggestions,
        dismissedKeys: dismissedChecks,
        deliverAt: pendingSendConfirm?.deliverAt,
        zone,
      }),
    [
      activeAccount?.email,
      candidateSuggestions,
      dismissedChecks,
      draft.attachments,
      draft.bodyText,
      draft.calendarInvite,
      draft.plainText,
      draft.subject,
      existingRecipients,
      fullBodyHtmlForChecks,
      identities,
      ownName,
      pendingSendConfirm?.deliverAt,
      pendingSendConfirm?.phase,
      preferences.mail_send_checks_enabled,
      zone,
    ],
  );

  const followUpSuggestion: FollowUpSuggestion | null = useMemo(
    () =>
      evaluateSuggestedFollowUp({
        enabled: preferences.mail_suggest_follow_up !== false,
        armed: draft.followUp !== null,
        dismissed: dismissedFollowUpSuggest,
        plain: draft.plainText,
        bodyHTML: fullBodyHtmlForChecks,
        bodyText: draft.bodyText,
        zone,
      }),
    [
      dismissedFollowUpSuggest,
      draft.bodyText,
      draft.followUp,
      draft.plainText,
      fullBodyHtmlForChecks,
      preferences.mail_suggest_follow_up,
      zone,
    ],
  );

  // Handlers
  const handleSelectIdentity = useCallback(
    (nextIdentity: MailIdentityResource) => {
      setDraft((prev) => {
        const oldIdentity = identities.find((i) => i.id === prev.identityId);
        const isReplyOrForward = prev.mode === 'reply' || prev.mode === 'reply_all' || prev.mode === 'forward';
        const oldDefault = resolveIdentityDefaultSignature(oldIdentity, isReplyOrForward);
        const nextDefault = resolveIdentityDefaultSignature(nextIdentity, isReplyOrForward);
        const targetAccount = accounts.find((a) => a.id === nextIdentity.account_id);

        // Validate attachment sizes against the new account's smtp_max_message_bytes
        if (targetAccount) {
          const sizeCheck = validateTotalMessageSize({
            attachments: prev.attachments,
            inlineImages: prev.inlineImages,
            plainText: prev.plainText,
            bodyHtml: prev.bodyHtml,
            bodyText: prev.bodyText,
            quoteHtml: prev.quoteHtml,
            smtpMaxMessageBytes: targetAccount.smtp_max_message_bytes,
          });
          setSizeError(sizeCheck.ok ? null : sizeCheck.errorMessage);
        }

        if (prev.plainText) {
          const nextBodyText = swapSignatureOnIdentityChangeText(
            prev.bodyText,
            oldDefault,
            nextDefault,
          );
          return {
            ...prev,
            accountId: nextIdentity.account_id,
            identityId: nextIdentity.id,
            bodyText: nextBodyText,
            dirty: true,
          };
        }

        const swapped = swapSignatureOnIdentityChangeHtml({
          currentSignatureHtml: prev.signatureHtml,
          currentSignatureId: prev.signatureId,
          oldDefault,
          nextDefault,
        });
        return {
          ...prev,
          accountId: nextIdentity.account_id,
          identityId: nextIdentity.id,
          signatureHtml: swapped.signatureHtml,
          signatureId: swapped.signatureId,
          dirty: true,
        };
      });
    },
    [accounts, identities],
  );

  const handleSelectSignature = useCallback((sig: MailSignatureResource | null) => {
    setDraft((prev) => {
      if (prev.plainText) {
        return {
          ...prev,
          bodyText: applyExplicitSignatureText(prev.bodyText, sig),
          signatureId: sig ? sig.id : '',
          dirty: true,
        };
      }
      const next = applyExplicitSignatureHtml(sig);
      return {
        ...prev,
        signatureHtml: next.signatureHtml,
        signatureId: next.signatureId,
        dirty: true,
      };
    });
  }, []);

  const handleTogglePlainText = useCallback(() => {
    setDraft((prev) => {
      if (!prev.plainText) {
        const activeSig = prev.signatureId
          ? signatures.find((s) => s.id === prev.signatureId) ?? null
          : null;
        const plain = convertRichPartsToPlainBody(prev.bodyHtml, activeSig, prev.signatureHtml);
        return {
          ...prev,
          plainText: true,
          bodyText: plain,
          dirty: true,
        };
      }
      const rich = convertPlainBodyToRichParts(prev.bodyText, signatures);
      const nextDraft: ComposerDraftState = {
        ...prev,
        plainText: false,
        bodyHtml: rich.bodyHtml,
        signatureHtml: rich.signatureHtml,
        signatureId: rich.signatureId,
        dirty: true,
      };
      loadDraftIntoEditor(nextDraft);
      return nextDraft;
    });
  }, [loadDraftIntoEditor, signatures]);

  const handleQuoteInline = useCallback(() => {
    setDraft((prev) => {
      if (!prev.quoteHtml.trim()) return prev;
      if (prev.plainText) {
        const quotedLines = htmlToPlainText(prev.quoteHtml)
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n');
        return {
          ...prev,
          bodyText: `${prev.bodyText.trimEnd()}\n\n${quotedLines}`,
          quoteHtml: '',
          dirty: true,
        };
      }
      const mergedHtml = `${prev.bodyHtml}<blockquote>${prev.quoteHtml}</blockquote>`;
      const nextDraft: ComposerDraftState = {
        ...prev,
        bodyHtml: mergedHtml,
        quoteHtml: '',
        dirty: true,
      };
      loadDraftIntoEditor(nextDraft);
      return nextDraft;
    });
  }, [loadDraftIntoEditor]);

  const handleAttachFile = useCallback(
    async (picked: PickedLocalFile | null) => {
      if (!picked) return;
      const current = draftRef.current;
      const sizeCheck = validateAttachmentAgainstLimit({
        candidateFilename: picked.filename,
        candidateSizeBytes: picked.sizeBytes,
        existingAttachments: current.attachments,
        inlineImages: current.inlineImages,
        plainText: current.plainText,
        bodyHtml: current.bodyHtml,
        bodyText: current.bodyText,
        quoteHtml: current.quoteHtml,
        smtpMaxMessageBytes: activeAccount?.smtp_max_message_bytes ?? 25 * 1024 * 1024,
      });
      if (!sizeCheck.ok) {
        setSizeError(sizeCheck.errorMessage);
        return;
      }
      setSizeError(null);

      const bytes = await pickers.readFileBytes(picked.uri);
      const accessToken = await resolveAccessToken();
      if (isOffline || !apiClient || !instanceUrl || !accessToken) {
        if (stagingStore) {
          const staged = await stagingStore.stageAttachment({
            draftLocalKey: current.localDraftId,
            filename: picked.filename,
            contentType: picked.mimeType,
            bytes,
            isInline: false,
          });
          const item: ComposerAttachmentItem = {
            id: staged.id,
            localStagedId: staged.id,
            filename: staged.filename,
            contentType: staged.contentType,
            sizeBytes: staged.byteSize,
            inline: false,
          };
          setDraft((prev) => ({
            ...prev,
            attachments: [...prev.attachments, item],
            dirty: true,
          }));
        }
        return;
      }

      const persisted = current.serverDraftId
        ? current
        : await persistDraftNow(current, { force: true });
      if (!persisted.serverDraftId) {
        setSendError('Could not create draft for attachment upload.');
        return;
      }

      const tempId = `uploading_${newIdempotencyKey()}`;
      setDraft((prev) => ({
        ...prev,
        attachments: [
          ...prev.attachments,
          {
            id: tempId,
            filename: picked.filename,
            contentType: picked.mimeType,
            sizeBytes: bytes.byteLength || picked.sizeBytes,
            inline: false,
            uploading: true,
          },
        ],
      }));

      try {
        const uploaded = await uploadDraftAttachmentOnline({
          instanceUrl,
          accessToken,
          draftId: persisted.serverDraftId,
          filename: picked.filename,
          contentType: picked.mimeType,
          bytes,
          inline: false,
        });
        setDraft((prev) => ({
          ...prev,
          attachments: prev.attachments.map((att) =>
            att.id === tempId ? attachmentFromApi(uploaded) : att,
          ),
          dirty: true,
        }));
      } catch (err) {
        setDraft((prev) => ({
          ...prev,
          attachments: prev.attachments.filter((att) => att.id !== tempId),
        }));
        setSizeError(err instanceof Error ? err.message : 'Failed to upload attachment.');
      }
    },
    [activeAccount?.smtp_max_message_bytes, apiClient, instanceUrl, isOffline, persistDraftNow, pickers, resolveAccessToken, stagingStore],
  );
  useEffect(() => {
    handleAttachFileRef.current = handleAttachFile;
  }, [handleAttachFile]);

  const handleAttachFromDrive = useCallback(
    async (files: readonly DriveItem[]) => {
      if (files.length === 0) {
        setDriveFilePickerOpen(false);
        return;
      }
      if (attachingFromDriveRef.current) {
        return;
      }
      if (isOffline || !apiClient) {
        setDriveAttachError('Connect to attach files from Drive.');
        return;
      }
      attachingFromDriveRef.current = true;
      setAttachingFromDrive(true);
      setDriveAttachError(null);
      setSizeError(null);
      try {
        const current = draftRef.current;
        const persisted = current.serverDraftId
          ? current
          : await persistDraftNow(current, { force: true });
        if (!persisted.serverDraftId) {
          setDriveAttachError('Could not create draft for Drive attachment.');
          return;
        }
        const attachedThisSession = attachedDriveItemIdsRef.current;
        let attachedCount = files.filter((f) => attachedThisSession.has(f.id)).length;
        for (const file of files) {
          if (attachedThisSession.has(file.id)) {
            continue;
          }
          const outcome = await attachDriveFileToDraftOnline({
            apiClient,
            draftId: persisted.serverDraftId,
            itemId: file.id,
          });
          if (outcome.kind === 'too_large') {
            const prefix =
              attachedCount > 0 ? `Attached ${attachedCount} of ${files.length} files. ` : '';
            setDriveAttachError(`${prefix}${outcome.detail}`);
            return;
          }
          attachedThisSession.add(file.id);
          attachedCount += 1;
          const added = attachmentFromApi(outcome.attachment);
          setDraft((prev) => ({
            ...prev,
            attachments: [...prev.attachments, added],
            dirty: true,
          }));
        }
        attachedDriveItemIdsRef.current.clear();
        setDriveFilePickerOpen(false);
        setDriveAttachError(null);
      } catch (err) {
        const attachedCount = files.filter((f) => attachedDriveItemIdsRef.current.has(f.id)).length;
        const prefix =
          attachedCount > 0 ? `Attached ${attachedCount} of ${files.length} files. ` : '';
        const detail =
          err instanceof Error ? err.message : 'Could not attach file from Drive.';
        setDriveAttachError(`${prefix}${detail}`);
      } finally {
        attachingFromDriveRef.current = false;
        setAttachingFromDrive(false);
      }
    },
    [apiClient, isOffline, persistDraftNow],
  );

  const handleInsertInlineImage = useCallback(
    async (source: 'camera' | 'library') => {
      try {
        const picked =
          source === 'camera'
            ? await pickers.pickPhotoFromCamera()
            : await pickers.pickPhotoFromLibrary();
        if (!picked) return;

        const current = draftRef.current;
        const converted = await prepareInlineImageInsert(
          {
            uri: picked.uri,
            mimeType: picked.mimeType,
            fileName: picked.filename,
            width: picked.width,
            height: picked.height,
          },
          {
            sizePreference: preferences.mail_inline_image_size ?? 'large',
            adapter: imageManipulator,
          },
        );

        const bytes = await pickers.readFileBytes(converted.uploadUri);
        const accessToken = await resolveAccessToken();
        const sizeCheck = validateAttachmentAgainstLimit({
          candidateFilename: converted.fileName,
          candidateSizeBytes: bytes.byteLength || picked.sizeBytes,
          existingAttachments: current.attachments,
          inlineImages: current.inlineImages,
          plainText: current.plainText,
          bodyHtml: current.bodyHtml,
          bodyText: current.bodyText,
          quoteHtml: current.quoteHtml,
          smtpMaxMessageBytes: activeAccount?.smtp_max_message_bytes ?? 25 * 1024 * 1024,
        });
        if (!sizeCheck.ok) {
          setSizeError(sizeCheck.errorMessage);
          return;
        }
        setSizeError(null);

        if (isOffline || !apiClient || !instanceUrl || !accessToken) {
          if (stagingStore) {
            const staged = await prepareStagedInlineImageForOffline({
              stagingStore,
              draftLocalKey: current.localDraftId,
              converted,
              bytes,
            });
            editorRef.current?.insertInlineImage({
              src: staged.canonicalSrc,
              previewDataUrl: staged.previewDataUrl,
              alt: converted.fileName,
              width: converted.initialDisplayWidth,
              naturalWidth: converted.naturalWidth,
              naturalHeight: converted.naturalHeight,
            });
            setDraft((prev) => ({
              ...prev,
              inlineImages: [...prev.inlineImages, staged.attachmentItem],
              previewMap: {
                ...prev.previewMap,
                [staged.canonicalSrc]: staged.previewDataUrl,
              },
              dirty: true,
            }));
          }
          return;
        }

        const persisted = current.serverDraftId
          ? current
          : await persistDraftNow(current, { force: true });
        if (!persisted.serverDraftId) {
          setSendError('Could not create draft for inline photo upload.');
          return;
        }

        const uploaded = await uploadDraftAttachmentOnline({
          instanceUrl,
          accessToken,
          draftId: persisted.serverDraftId,
          filename: converted.fileName,
          contentType: converted.mimeType,
          bytes,
          inline: true,
        });

        cacheDraftImagePreview(instanceUrl, uploaded.content_url, converted.previewDataUrl);

        editorRef.current?.insertInlineImage({
          src: uploaded.content_url,
          previewDataUrl: converted.previewDataUrl,
          alt: converted.fileName,
          width: converted.initialDisplayWidth,
          naturalWidth: uploaded.width ?? converted.naturalWidth,
          naturalHeight: uploaded.height ?? converted.naturalHeight,
        });

        setDraft((prev) => ({
          ...prev,
          inlineImages: [...prev.inlineImages, attachmentFromApi(uploaded)],
          previewMap: {
            ...prev.previewMap,
            [uploaded.content_url]: converted.previewDataUrl,
          },
          dirty: true,
        }));
      } catch (err) {
        setSizeError(err instanceof Error ? err.message : 'Failed to insert inline photo.');
      }
    },
    [
      activeAccount,
      apiClient,
      imageManipulator,
      instanceUrl,
      isOffline,
      persistDraftNow,
      pickers,
      preferences,
      resolveAccessToken,
      stagingStore,
    ],
  );

  const executeSend = useCallback(
    async (deliverAt?: Date) => {
      const current = draftRef.current;
      const latestHtml = current.plainText
        ? current.bodyHtml
        : (await editorRef.current?.flushHtml()) ?? current.bodyHtml;
      const finalDraft: ComposerDraftState = { ...current, bodyHtml: latestHtml };

      const inviteError = validateDraftCalendarInvite(finalDraft.calendarInvite);
      if (inviteError) {
        setSendError(inviteError);
        return;
      }

      const sizeCheck = validateTotalMessageSize({
        attachments: finalDraft.attachments,
        inlineImages: finalDraft.inlineImages,
        plainText: finalDraft.plainText,
        bodyHtml: finalDraft.bodyHtml,
        bodyText: finalDraft.bodyText,
        quoteHtml: finalDraft.quoteHtml,
        smtpMaxMessageBytes: activeAccount?.smtp_max_message_bytes ?? 25 * 1024 * 1024,
      });
      if (!sizeCheck.ok) {
        setSizeError(sizeCheck.errorMessage);
        return;
      }

      setSending(true);
      setSendError(null);
      setPendingSendConfirm(null);

      try {
        if (isOffline || !apiClient) {
          if (!queueEngine || !stagingStore) {
            setSendError('Pending Changes is unavailable.');
            return;
          }
          await queueOfflineDraftOrSend({
            engine: queueEngine,
            stagingStore,
            waitingMailReminder,
            draft: finalDraft,
            send: true,
            deliverAt: deliverAt ? deliverAt.toISOString() : null,
          });
          setPresentation('closed');
          setSaveStatus('idle');
          return;
        }

        const saved = await persistDraftNow(finalDraft);
        if (!saved.serverDraftId) {
          setSendError('Could not save draft before sending.');
          return;
        }

        const outbox = await sendDraftOnline({
          apiClient,
          draftId: saved.serverDraftId,
          etag: saved.etag,
          deliverAt: deliverAt ? deliverAt.toISOString() : null,
          followUp: saved.followUp,
          queryClient,
        });

        setPresentation('closed');
        setSaveStatus('idle');

        const undoSeconds = preferences.mail_undo_send_seconds ?? 5;
        if (undoSeconds > 0 && !deliverAt) {
          setUndoToast({
            outboxId: outbox.id,
            subject: saved.subject,
            recipientsSummary: summarizeRecipients(saved),
            secondsRemaining: undoSeconds,
            totalSeconds: undoSeconds,
            scheduledDeliverAt: null,
          });
        }
      } catch (err) {
        setSendError(err instanceof Error ? err.message : 'Failed to send message.');
      } finally {
        setSending(false);
      }
    },
    [
      activeAccount?.smtp_max_message_bytes,
      apiClient,
      isOffline,
      persistDraftNow,
      preferences.mail_undo_send_seconds,
      queryClient,
      queueEngine,
      stagingStore,
      waitingMailReminder,
    ],
  );

  const attemptSend = useCallback(
    (phase: 'send' | 'schedule', deliverAt?: Date) => {
      const current = draftRef.current;
      const inviteError = validateDraftCalendarInvite(current.calendarInvite);
      if (inviteError) {
        setSendError(inviteError);
        return;
      }
      const blockingChecks = evaluateSendChecks({
        enabled: preferences.mail_send_checks_enabled !== false,
        phase,
        plain: current.plainText,
        bodyHTML: assembleDraftBodyHtml(current.bodyHtml, current.signatureHtml),
        bodyText: current.bodyText,
        subject: current.subject,
        existingRecipients,
        ownIdentities: identities,
        ownName,
        accountEmail: activeAccount?.email,
        hasRegularAttachments: current.attachments.some((a) => !a.inline),
        hasPendingUploads: current.attachments.some((a) => a.uploading),
        hasFilledCalendarInvite: Boolean(current.calendarInvite),
        suggestionsByCandidate: candidateSuggestions,
        dismissedKeys: dismissedChecks,
        deliverAt,
        zone,
      });

      if (blockingChecks.length > 0) {
        setPendingSendConfirm({ phase, deliverAt });
        return;
      }

      void executeSend(deliverAt);
    },
    [
      activeAccount?.email,
      candidateSuggestions,
      dismissedChecks,
      executeSend,
      existingRecipients,
      identities,
      ownName,
      preferences.mail_send_checks_enabled,
      zone,
    ],
  );

  const handleUndoSend = useCallback(async () => {
    if (!undoToast || !apiClient) return;
    const targetOutboxId = undoToast.outboxId;
    setUndoToast(null);
    try {
      const restored = await undoOutboxSendOnline({
        apiClient,
        outboxId: targetOutboxId,
        queryClient,
      });
      const nextDraft = hydrateAndLoadServerDraft(restored, signatures);
      setDraft(nextDraft);
      draftRef.current = nextDraft;
      setPresentation('open');
      loadDraftIntoEditor(nextDraft);
      streamDraftInlineImages(nextDraft.localDraftId, nextDraft.bodyHtml);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Could not undo send.');
    }
  }, [
    apiClient,
    hydrateAndLoadServerDraft,
    loadDraftIntoEditor,
    queryClient,
    signatures,
    streamDraftInlineImages,
    undoToast,
  ]);

  const handleCloseComposer = useCallback(() => {
    const current = draftRef.current;
    if (current.dirty && hasAnyDraftContent(current)) {
      void persistDraftNow(current);
    }
    setPresentation('closed');
  }, [persistDraftNow]);

  const handleDiscardDraft = useCallback(() => {
    const current = draftRef.current;
    if (current.serverDraftId && apiClient && !isOffline) {
      void deleteDraftOnline({
        apiClient,
        draftId: current.serverDraftId,
        queryClient,
      }).catch(() => undefined);
    }
    if (stagingStore) {
      void stagingStore.cleanupDraftStaging(current.localDraftId).catch(() => undefined);
    }
    setPresentation('closed');
    setSaveStatus('idle');
    setDraft(makeEmptyDraft(accounts[0], identities[0]));
  }, [accounts, apiClient, identities, isOffline, queryClient, stagingStore]);

  const minimizeBarNode = useMemo(
    () =>
      presentation === 'minimized' ? (
        <ComposerMinimizeBar
          subject={draft.subject}
          recipientsSummary={summarizeRecipients(draft)}
          saveStatus={saveStatus}
          isOffline={isOffline}
          onRestore={() => setPresentation('open')}
          onDiscard={handleCloseComposer}
        />
      ) : null,
    [draft, handleCloseComposer, isOffline, presentation, saveStatus],
  );

  useShellMinimizeBar(minimizeBarNode);

  return (
    <>
      {hasMountedSheet ? (
        <MailComposerSheet
        presentation={presentation}
        modalSubsheetOpen={
          identityPickerOpen ||
          signaturePickerOpen ||
          schedulePickerOpen ||
          followUpPickerOpen ||
          attachPickerOpen ||
          driveFilePickerOpen
        }
        draft={draft}
        accounts={accounts}
        identities={identities}
        preferences={preferences}
        calendars={calendars}
        apiClient={apiClient}
        queryClient={queryClient}
        instanceUrl={instanceUrl}
        isOffline={isOffline}
        saveStatus={saveStatus}
        sendError={sendError}
        sizeError={sizeError}
        sending={sending}
        zone={zone}
        sendChecks={sendChecks}
        pendingSendConfirmPhase={pendingSendConfirm?.phase ?? null}
        followUpSuggestion={followUpSuggestion}
        editorRef={editorRef}
        onMinimize={() => setPresentation('minimized')}
        onClose={handleCloseComposer}
        onDiscard={handleDiscardDraft}
        onOpenIdentityPicker={() => setIdentityPickerOpen(true)}
        onChangeTo={(to) => setDraft((prev) => ({ ...prev, to, dirty: true }))}
        onChangeCc={(cc) => setDraft((prev) => ({ ...prev, cc, dirty: true }))}
        onChangeBcc={(bcc) => setDraft((prev) => ({ ...prev, bcc, dirty: true }))}
        onSearchSuggestions={searchSuggestions}
        onChangeSubject={(subject) => setDraft((prev) => ({ ...prev, subject, dirty: true }))}
        onTogglePlainText={handleTogglePlainText}
        onBodyHtmlChange={(bodyHtml) => setDraft((prev) => ({ ...prev, bodyHtml, dirty: true }))}
        onBodyTextChange={(bodyText) => setDraft((prev) => ({ ...prev, bodyText, dirty: true }))}
        onOpenSignaturePicker={() => setSignaturePickerOpen(true)}
        onRemoveSignature={() => handleSelectSignature(null)}
        onQuoteInline={handleQuoteInline}
        onRemoveQuote={() => setDraft((prev) => ({ ...prev, quoteHtml: '', dirty: true }))}
        onOpenAttachPicker={() => setAttachPickerOpen(true)}
        onInsertInlinePhoto={() => void handleInsertInlineImage('library')}
        onRemoveAttachment={(id) => {
          const target = draftRef.current.attachments.find((att) => att.id === id);
          if (target?.localStagedId && stagingStore) {
            void stagingStore.deleteStagedAttachment(target.localStagedId).catch(() => undefined);
          }
          setDraft((prev) => ({
            ...prev,
            attachments: prev.attachments.filter((att) => att.id !== id),
            dirty: true,
          }));
        }}
        onToggleInvite={() =>
          setDraft((prev) => ({
            ...prev,
            calendarInvite: prev.calendarInvite ? null : createDefaultCalendarInvite(preferences),
            dirty: true,
          }))
        }
        onChangeInvite={(calendarInvite: MailDraftCalendarInvite) =>
          setDraft((prev) => ({ ...prev, calendarInvite, dirty: true }))
        }
        onRemoveInvite={() =>
          setDraft((prev) => ({ ...prev, calendarInvite: null, dirty: true }))
        }
        onOpenSchedulePicker={() => setSchedulePickerOpen(true)}
        onOpenFollowUpPicker={() => setFollowUpPickerOpen(true)}
        onAcceptFollowUpSuggestion={(suggestion) => {
          setDraft((prev) => ({
            ...prev,
            followUp: { remind_at: suggestion.remindAt.toISOString() },
            dirty: true,
          }));
        }}
        onDismissFollowUpSuggestion={() => setDismissedFollowUpSuggest(true)}
        onAddMissingRecipient={(suggestion) => {
          setDraft((prev) => ({
            ...prev,
            cc: [
              ...prev.cc,
              { email: suggestion.address, ...(suggestion.name ? { name: suggestion.name } : {}) },
            ],
            dirty: true,
          }));
        }}
        onDismissSendCheck={(dismissKey) => {
          setDismissedChecks((prev) => {
            const next = new Set(prev);
            next.add(dismissKey);
            return next;
          });
        }}
        onPressSend={() => attemptSend('send')}
        onConfirmSendAnyway={() => void executeSend(pendingSendConfirm?.deliverAt)}
        onCancelSendConfirm={() => setPendingSendConfirm(null)}
        onComposeMailto={(url) => {
          const parsed = parseMailtoUrl(url);
          if (parsed) {
            openComposer(parsed);
          }
        }}
      />
      ) : null}

      <IdentityPickerModal
        visible={identityPickerOpen}
        identities={identities}
        accounts={accounts}
        selectedIdentityId={draft.identityId}
        selectedAccountId={draft.accountId}
        onSelect={handleSelectIdentity}
        onClose={() => setIdentityPickerOpen(false)}
      />

      <SignaturePickerModal
        visible={signaturePickerOpen}
        signatures={signatures}
        selectedSignatureId={draft.signatureId}
        onSelect={handleSelectSignature}
        onClose={() => setSignaturePickerOpen(false)}
      />

      <ScheduleSendPickerModal
        visible={schedulePickerOpen}
        zone={zone}
        onSchedule={(deliverAt) => attemptSend('schedule', deliverAt)}
        onClose={() => setSchedulePickerOpen(false)}
      />

      <FollowUpPickerModal
        visible={followUpPickerOpen}
        value={draft.followUp}
        zone={zone}
        onChange={(followUp: MailFollowUpSpec | null) =>
          setDraft((prev) => ({ ...prev, followUp, dirty: true }))
        }
        onClose={() => setFollowUpPickerOpen(false)}
      />

      <AttachmentSourceModal
        visible={attachPickerOpen}
        plainText={draft.plainText}
        isOffline={isOffline}
        onPickCameraInline={() => void handleInsertInlineImage('camera')}
        onPickLibraryInline={() => void handleInsertInlineImage('library')}
        onPickLibraryAttachment={() =>
          void pickers.pickPhotoFromLibrary().then((file) => handleAttachFile(file))
        }
        onPickDrive={() => {
          attachedDriveItemIdsRef.current.clear();
          setDriveAttachError(null);
          setDriveFilePickerOpen(true);
        }}
        onPickDocument={() =>
          void pickers.pickDocument().then((file) => handleAttachFile(file))
        }
        onClose={() => setAttachPickerOpen(false)}
      />

      <DriveFilePickerSheet
        visible={driveFilePickerOpen}
        title="Attach from Drive"
        confirmLabel="Attach"
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        maxFileBytes={activeAccount?.smtp_max_message_bytes ?? DEFAULT_SMTP_MAX_MESSAGE_BYTES}
        busy={attachingFromDrive}
        errorMessage={driveAttachError}
        onConfirm={(files) => void handleAttachFromDrive(files)}
        onDismiss={() => {
          if (!attachingFromDriveRef.current) {
            attachedDriveItemIdsRef.current.clear();
            setDriveFilePickerOpen(false);
            setDriveAttachError(null);
          }
        }}
        testID="composer-drive-file-picker"
      />

      <UndoSendToast
        toast={undoToast}
        onUndo={() => void handleUndoSend()}
        onDismiss={() => setUndoToast(null)}
      />
    </>
  );
}
