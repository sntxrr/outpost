import type { OutpostApiClient } from '@outpost/api-client';
import React from 'react';

import type { DriveFolderHref } from '@/navigation';
import type { PendingChangesEngine } from '@/queue/engine';
import type { CacheStore, DurableNotesStagingStore } from '@/storage';
import type { SharedTag } from '@/tags';

import { NoteEditorPane, type NotesEditorPreferences } from './NoteEditorPane';
import { ScratchpadView, type NotesNoticeAction } from './ScratchpadView';
import type { NoteShareActions } from './note-share';
import type { NoteFolder, NoteListItem } from './notes-queries';

/**
 * What the detail side of Notes shows. The Notes list and App Drawer only decide
 * the target; `NotesScreen`'s `renderDetailPane` can still replace the whole detail.
 */
export type NotesDetailTarget =
  | { readonly kind: 'note'; readonly noteId: string; readonly note: NoteListItem | null }
  | { readonly kind: 'new'; readonly parent: NoteFolder | null }
  | { readonly kind: 'scratchpad' };

export interface NotesDetailSlotProps {
  readonly target: NotesDetailTarget;
  /** Changes only when another Note (or `+ New`) is opened, not when `+ New` gets its ID. */
  readonly editorKey: string;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly queueEngine: PendingChangesEngine | null;
  readonly notesStagingStore: DurableNotesStagingStore | null;
  readonly isOffline: boolean;
  /** `true` on tablets where the list stays beside the detail. */
  readonly isTwoPane: boolean;
  readonly preferences: NotesEditorPreferences;
  /** `folders[0]` is the Notes folder. */
  readonly folders: readonly NoteFolder[];
  /** Return to the list (phones). */
  readonly onBack: () => void;
  /** Open another Note in the detail (e.g. after creating one). */
  readonly onOpenNote: (noteId: string) => void;
  /** A `+ New` Note now exists; the detail keeps its editor. */
  readonly onCreated: (noteId: string) => void;
  readonly onListsChanged: () => void;
  readonly onTogglePin: (note: NoteListItem) => void;
  readonly onDelete: (note: NoteListItem) => void;
  readonly onMove: (note: NoteListItem, folder: NoteFolder) => void | Promise<unknown>;
  readonly onFilterTag: (tag: string) => void;
  readonly tagSuggestions?: readonly SharedTag[];
  readonly notify: (message: string, isError?: boolean, action?: NotesNoticeAction) => void;
  readonly shareActions?: NoteShareActions;
  readonly navigateToHref?: (href: DriveFolderHref) => void;
}

/** Live detail: the Note editor for a Note or `+ New`, and the `Scratchpad`. */
export function NotesDetailPane(props: NotesDetailSlotProps) {
  const { target } = props;
  if (target.kind === 'scratchpad') {
    return (
      <ScratchpadView
        apiClient={props.apiClient}
        queueEngine={props.queueEngine}
        notesStagingStore={props.notesStagingStore}
        isOffline={props.isOffline}
        editorWidth={props.preferences.editorWidth}
        onOpenNote={props.onOpenNote}
        onFilterTag={props.onFilterTag}
        notify={props.notify}
        copyText={props.shareActions?.copyText}
      />
    );
  }
  return (
    <NoteEditorPane
      key={props.editorKey}
      target={target}
      apiClient={props.apiClient}
      cacheStore={props.cacheStore}
      queueEngine={props.queueEngine}
      notesStagingStore={props.notesStagingStore}
      isOffline={props.isOffline}
      preferences={props.preferences}
      folders={props.folders}
      onOpenNote={props.onOpenNote}
      onCreated={props.onCreated}
      onListsChanged={props.onListsChanged}
      onTogglePin={props.onTogglePin}
      onDelete={props.onDelete}
      onMove={props.onMove}
      onFilterTag={props.onFilterTag}
      tagSuggestions={props.tagSuggestions}
      notify={props.notify}
      shareActions={props.shareActions}
      navigateToHref={props.navigateToHref}
    />
  );
}
