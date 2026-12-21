import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, SlidersHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuRadioGroup, MenuRadioIndicator, MenuRadioItem, MenuTrigger } from '../components/ui/menu';
import { savePreferences } from '../settings/save-preferences';
import type { AttachmentDestination, AttachmentSyntax } from './attachment-api';
import type { NotesEditorWidth, NotesLayout, NotesSort } from './api';

export function useNotesPreferences(userID: string) {
  const queryClient = useQueryClient();
  const { data: preferences, error } = useQuery(preferencesQuery(userID));
  const save = useMutation({
    mutationFn: async (patch: components['schemas']['PreferencePatch']) => {
      if (!preferences) return;
      const response = await apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': preferences.etag } }, body: patch,
      });
      await savePreferences(queryClient, userID, response, 'Notes preferences changed in another session. Try again.');
    },
  });
  return {
    layout: preferences?.notes_layout ?? 'compact',
    sort: preferences?.notes_sort ?? 'modified',
    editorWidth: preferences?.notes_editor_width ?? 'standard',
    attachmentDestination: preferences?.notes_attachment_destination ?? { location: 'note_folder' as const },
    attachmentSyntax: preferences?.notes_attachment_syntax ?? 'wiki',
    autoUpdateLinks: preferences?.notes_auto_update_links ?? true,
    attachmentPending: save.isPending,
    setAttachmentDestination: (destination: AttachmentDestination) =>
      save.mutateAsync({ notes_attachment_destination: destination }),
    setAttachmentSyntax: (syntax: AttachmentSyntax) => save.mutate({ notes_attachment_syntax: syntax }),
    templatesFolderID: preferences?.notes_templates_folder_id,
    disabled: !preferences || save.isPending,
    error: save.error ?? error,
    setLayout: (layout: NotesLayout) => save.mutate({ notes_layout: layout }),
    setSort: (sort: NotesSort) => save.mutate({ notes_sort: sort }),
    setEditorWidth: (width: NotesEditorWidth) => save.mutate({ notes_editor_width: width }),
    save: save.mutate,
    /** When the last change saved, for a "Saved" mark; 0 before any. */
    savedAt: save.isSuccess ? save.submittedAt : 0,
    /** The "Saved" count for one preference: non-zero only when it saved last. */
    savedFor: (key: keyof components['schemas']['PreferencePatch']) =>
      save.isSuccess && save.variables && key in save.variables ? save.submittedAt : 0,
    loaded: Boolean(preferences),
  };
}

export function NotesViewMenu({
  prefs,
  showSort = true,
}: {
  prefs: ReturnType<typeof useNotesPreferences>;
  showSort?: boolean;
}) {
  return (
    <Menu side="bottom" label="View options" trigger={
      <MenuTrigger render={<IconButton icon={SlidersHorizontal} label="View options" data-testid="notes-view-menu" />} />
    }>
      {showSort && (
        <MenuRadioGroup value={prefs.sort} onValueChange={(value) => prefs.setSort(value as NotesSort)} aria-label="Sort notes">
          <div aria-hidden="true" className="drive-menu-label">Sort by</div>
          <ViewChoice disabled={prefs.disabled} value="modified">Date edited</ViewChoice>
          <ViewChoice disabled={prefs.disabled} value="created">Date created</ViewChoice>
          <ViewChoice disabled={prefs.disabled} value="name">Title</ViewChoice>
        </MenuRadioGroup>
      )}
      <MenuRadioGroup value={prefs.layout} onValueChange={(value) => prefs.setLayout(value as NotesLayout)} aria-label="Notes layout">
        <div aria-hidden="true" className="drive-menu-label">Layout</div>
        <ViewChoice disabled={prefs.disabled} value="compact">Compact</ViewChoice>
        <ViewChoice disabled={prefs.disabled} value="comfortable">Comfortable</ViewChoice>
      </MenuRadioGroup>
      <MenuRadioGroup value={prefs.editorWidth} onValueChange={(value) => prefs.setEditorWidth(value as NotesEditorWidth)} aria-label="Editor width">
        <div aria-hidden="true" className="drive-menu-label">Editor width</div>
        <ViewChoice disabled={prefs.disabled} value="standard">Standard</ViewChoice>
        <ViewChoice disabled={prefs.disabled} value="wide">Wide</ViewChoice>
        <ViewChoice disabled={prefs.disabled} value="full">Full width</ViewChoice>
      </MenuRadioGroup>
    </Menu>
  );
}

function ViewChoice({ value, disabled, children }: { value: string; disabled: boolean; children: ReactNode }) {
  return <MenuRadioItem value={value} className="menu-item drive-menu-choice" disabled={disabled} closeOnClick>
    <span className="drive-menu-indicator"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
    {children}
  </MenuRadioItem>;
}
