import type {
  NoteDocument as CoreNoteDocument,
  NoteDraft as CoreNoteDraft,
  NoteRenameResult as CoreNoteRenameResult,
  NoteSaveResult as CoreNoteSaveResult,
  RecoveryAction as CoreRecoveryAction,
  RecoveryAttempt as CoreRecoveryAttempt,
} from '@outpost/notes-editor-core/session';
import type {
  NoteDocument as OpenAPINoteDocument,
  NoteRenameResult as OpenAPINoteRenameResult,
  NoteSaveResult as OpenAPINoteSaveResult,
} from './api';
import type {
  NoteDraft as WebNoteDraft,
  RecoveryAction as WebRecoveryAction,
  RecoveryAttempt as WebRecoveryAttempt,
} from './note-recovery';

// Compile-time schema parity assertions: fail `tsc --noEmit` immediately if
// OpenAPI Note schemas or web recovery draft types ever drift from
// `@outpost/notes-editor-core/session`.
type AssertAssignable<T, _U extends T> = true;
type _CheckNoteDocument = AssertAssignable<CoreNoteDocument, OpenAPINoteDocument>;
type _CheckNoteSaveResult = AssertAssignable<CoreNoteSaveResult, OpenAPINoteSaveResult>;
type _CheckNoteRenameResult = AssertAssignable<CoreNoteRenameResult, OpenAPINoteRenameResult>;
type _CheckNoteDraft = AssertAssignable<CoreNoteDraft, WebNoteDraft>;
type _CheckRecoveryAction = AssertAssignable<CoreRecoveryAction, WebRecoveryAction>;
type _CheckRecoveryAttempt = AssertAssignable<CoreRecoveryAttempt, WebRecoveryAttempt>;
export type _NoteSessionSchemaParity = readonly [
  _CheckNoteDocument,
  _CheckNoteSaveResult,
  _CheckNoteRenameResult,
  _CheckNoteDraft,
  _CheckRecoveryAction,
  _CheckRecoveryAttempt,
];

export {
  createNoteSession,
  threeWayMergeLines,
  type CreateNoteParams,
  type NoteDocument,
  type NoteDraft,
  type NoteLoadingState,
  type NoteLocalDraftState,
  type NoteProblem,
  type NoteRefreshSubscribe,
  type NoteRenameResult,
  type NoteSaveResult,
  type NoteSaveStatus,
  type NoteSession,
  type NoteSessionConnectivity,
  type NoteSessionConnectivityCallbacks,
  type NoteSessionOptions,
  type NoteSessionRecoveryStorage,
  type NoteSessionSnapshot,
  type NoteSessionTimerHandle,
  type NoteSessionTimers,
  type NoteSessionTransport,
  type RecoveryAction,
  type RecoveryAttempt,
  type ThreeWayMergeConflict,
  type ThreeWayMergeResult,
  type ThreeWayMergeSuccess,
} from '@outpost/notes-editor-core/session';
