/**
 * Portable `Pending Changes` queue engine and replay-rule registry (ADR-0036).
 *
 * Kept free of React Native / Expo UI imports so both Expo/RN screens and Node
 * real-server integration tests (`mobile/tests/integration/queue.test.ts`) can
 * import directly from `@/queue` / `../../src/queue`.
 *
 * For the Flat Architectural React Native row component, import
 * `WaitingToSendRow` from `@/queue/WaitingToSendRow`.
 */
export {
  DEFAULT_QUEUE_INITIAL_BACKOFF_MS,
  DEFAULT_QUEUE_MAX_BACKOFF_MS,
  DEFAULT_QUEUE_MAX_CONCURRENCY,
  createPendingChangesEngine,
  type FlushPendingChangesOptions,
  type PendingChangesEngine,
  type PendingChangesEngineOptions,
  type RetryAllPendingChangesOptions,
} from './engine';
export {
  UnregisteredPendingActionError,
  classifyHttpReplayResponse,
  createPendingChangesRegistry,
  registerTestOnlyAction,
} from './registry';
export {
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  ONLINE_ONLY_MAIL_ACTIONS,
  OnlineOnlyMailActionError,
  assertMailActionQueueable,
  confirmExpiredQueuedSend,
  confirmForegroundCalendarInviteSend,
  confirmManualCreateWithoutIdempotency,
  deriveStepIdempotencyKey,
  enqueueMailSnooze,
  enqueueMailTriageAction,
  enqueueOfflineDraftChain,
  enqueueSingleEventInvitationReply,
  isOnlineOnlyMailAction,
  isValidUuid,
  registerMailReplayRules,
  resolveScheduledSendNow,
  resolveScheduledSendReschedule,
  rewriteStagedInlinePlaceholders,
  type EnqueueMailSnoozeInput,
  type EnqueueMailTriageInput,
  type EnqueueOfflineDraftChainInput,
  type EnqueueOfflineDraftChainResult,
  type EnqueueSingleEventInvitationReplyInput,
  type MailDraftAddress,
  type MailDraftAttachmentRefPayload,
  type MailDraftBodyPayload,
  type MailDraftCreatePayload,
  type MailDraftSendPayload,
  type MailDraftUpdatePayload,
  type MailInvitationRespondPayload,
  type MailInvitationResponseStatus,
  type MailPendingAction,
  type MailReplayRulesDeps,
  type MailSnoozePayload,
  type MailTriageActionPayload,
  type MailTriageSimpleAction,
} from './mail-replay-rules';
export type {
  EnqueuePendingActionInput,
  PendingActionReplayRule,
  PendingChangesBackoffConfig,
  PendingChangesCounts,
  PendingChangesEngineState,
  PendingChangesListener,
  PendingChangesRegistry,
  PendingChangesSnapshot,
  PendingReplayContext,
  PendingReplayOutcome,
  QueueAuthSession,
  QueueClock,
  RetryPendingItemOverrides,
} from './types';
