import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  ContactRound,
  Hash,
  Hourglass,
  Mail,
  MessageSquareText,
  SquareCheckBig,
  X,
} from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { apiClient } from '../api/client';
import { useCapabilities } from '../api/queries';
import { APIError, requireData } from '../api/result';
import { useSharedTags } from '../api/tags';
import { ContactAvatar, contactAvatarLook } from '../components/ui/contact-avatar';
import { Dialog } from '../components/ui/dialog';
import { searchContactsRequest } from '../contacts/search';
import { useTasksTimezone } from './api/counts';
import { searchWorkspaceLinks, toTaskWaitingOnInputs, useDismissDeletedBlocker } from './api/links';
import { patchTaskRequest } from './api/mutations';
import { useTask } from './api/queries';
import type { Task, TaskWaitingOn, TaskWaitingOnInput, TaskWaitingOnKind } from './api/types';
import { normalizeTag } from './quick-add-parser';
import './tasks.css';

type WaitingKindTab = 'all' | TaskWaitingOnKind;

const WAITING_KIND_TABS: readonly { value: WaitingKindTab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'task', label: 'Task' },
  { value: 'contact', label: 'Contact' },
  { value: 'email', label: 'Email' },
  { value: 'tag', label: 'Tag' },
  { value: 'text', label: 'Text' },
];

interface WaitingOption {
  key: string;
  kind: TaskWaitingOnKind;
  targetID: string;
  label: string;
  subtitle?: string;
  taskRef?: string;
  photoURL?: string;
}

export function isTaskBlocked(task: Pick<Task, 'is_blocked' | 'waiting_on'>): boolean {
  return Boolean(task.is_blocked) || (task.waiting_on?.length ?? 0) > 0;
}

function formatWaitingError(err: unknown): string {
  if (err instanceof APIError) {
    if (err.code === 'task_dependency_cycle') {
      return 'Can\u2019t add that task: it would create a dependency cycle.';
    }
    return err.message;
  }
  return err instanceof Error ? err.message : 'Could not update Waiting On.';
}

/**
 * Compact bottom "Waiting on…" line on Board Cards (Story 51, 53, 76) and
 * inline indicator on List/Today rows. Shows up to two blockers plus `+N`,
 * greyed deleted Contact chips, and a dismissible "Blocker deleted" chip for
 * trashed Task blockers.
 */
export function WaitingLine({
  task,
  variant = 'card',
  pendingDismiss = false,
  onDismissDeletedBlocker,
}: {
  task: Task;
  variant?: 'card' | 'row';
  pendingDismiss?: boolean;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
}) {
  const blockers = task.waiting_on ?? [];
  if (blockers.length === 0) return null;

  // Prioritize deleted task blockers into the first two visible slots so
  // "Blocker deleted" + Dismiss is always reachable directly on the Card.
  const deletedTasks = blockers.filter((b) => b.kind === 'task' && b.status === 'deleted');
  const others = blockers.filter((b) => !(b.kind === 'task' && b.status === 'deleted'));
  const ordered = [...deletedTasks, ...others];
  const visible = ordered.slice(0, 2);
  const extraCount = ordered.length - visible.length;

  return (
    <div
      className={variant === 'row' ? 'tasks-row-waiting' : 'task-waiting'}
      data-testid={variant === 'row' ? `tasks-row-waiting-${task.ref}` : `task-waiting-${task.ref}`}
    >
      <Hourglass size={variant === 'row' ? 11 : 12} aria-hidden="true" className="task-waiting-icon" />
      <span className="task-waiting-body">
        <span className="task-waiting-prefix">Waiting on </span>
        {visible.map((blocker, idx) => (
          <Fragment key={`${blocker.kind}:${blocker.target_id}`}>
            {idx > 0 && <span className="task-waiting-sep" aria-hidden="true"> · </span>}
            {blocker.kind === 'task' && blocker.status === 'deleted' ? (
              <span
                className="task-waiting-inline-deleted"
                data-deleted-blocker="true"
                data-testid={`task-waiting-deleted-blocker-${task.ref}`}
                title={blocker.task_ref ? `${blocker.task_ref} · ${blocker.label}` : blocker.label}
              >
                <span>Blocker deleted</span>
                {onDismissDeletedBlocker && (
                  <button
                    type="button"
                    className="task-waiting-inline-dismiss"
                    data-selection-ignore=""
                    data-testid={`task-waiting-dismiss-btn-${task.ref}`}
                    disabled={pendingDismiss}
                    aria-label="Dismiss deleted blocker"
                    onClick={(event) => {
                      event.stopPropagation();
                      onDismissDeletedBlocker(task, blocker);
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    Dismiss
                  </button>
                )}
              </span>
            ) : blocker.kind === 'contact' && blocker.status === 'deleted' ? (
              <span
                className="task-waiting-inline-deleted"
                data-deleted-contact="true"
                data-testid={`task-waiting-deleted-contact-${task.ref}`}
                title="Deleted contact"
              >
                {blocker.label}
              </span>
            ) : blocker.kind === 'email' && blocker.status === 'deleted' ? (
              <span
                className="task-waiting-inline-deleted"
                data-deleted-email="true"
                data-testid={`task-waiting-deleted-email-${task.ref}`}
                title="Deleted email"
              >
                {blocker.label}
              </span>
            ) : blocker.kind === 'task' ? (
              <span className="task-waiting-item" title={blocker.label}>
                {blocker.task_ref || blocker.label}
              </span>
            ) : blocker.kind === 'email' ? (
              <span className="task-waiting-item task-waiting-item-email" title={blocker.label}>
                <Mail size={10} aria-hidden="true" className="task-waiting-item-icon" />
                {blocker.label}
              </span>
            ) : blocker.kind === 'tag' ? (
              <span className="task-waiting-item">#{blocker.label}</span>
            ) : (
              <span className="task-waiting-item">{blocker.label}</span>
            )}
          </Fragment>
        ))}
        {extraCount > 0 && <span className="task-waiting-more"> +{extraCount}</span>}
      </span>
    </div>
  );
}

function WaitingChipIcon({ kind }: { kind: TaskWaitingOnKind }) {
  switch (kind) {
    case 'task':
      return <SquareCheckBig size={11} aria-hidden="true" />;
    case 'contact':
      return <ContactRound size={11} aria-hidden="true" />;
    case 'email':
      return <Mail size={11} aria-hidden="true" />;
    case 'tag':
      return <Hash size={11} aria-hidden="true" />;
    case 'text':
      return <MessageSquareText size={11} aria-hidden="true" />;
  }
}

function flattenBoardTasks(items: readonly Task[]): Task[] {
  const out: Task[] = [];
  for (const t of items) {
    out.push(t);
    for (const sub of t.subtasks ?? []) {
      if (!sub.deleted_at && !sub.archived_at) {
        out.push(sub);
      }
    }
  }
  return out;
}

/**
 * Inline Waiting On editor used in the Task dialog right column (`task-dialog.tsx`)
 * and inside `WaitingOnDialog` (opened from right-click "Waiting on…" or `w`).
 */
export function TaskWaitingOnEditor({
  userID,
  task,
  disabled = false,
  inputRef: externalInputRef,
  autoOpen = false,
  onSaveWaitingOn,
  onDismissDeletedBlocker,
  onOpenBlocker,
}: {
  userID: string;
  task: Task;
  disabled?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
  autoOpen?: boolean;
  onSaveWaitingOn: (next: TaskWaitingOnInput[]) => Promise<void>;
  onDismissDeletedBlocker: (targetID: string) => Promise<void>;
  onOpenBlocker?: (blocker: TaskWaitingOn) => void | Promise<void>;
}) {
  const timezone = useTasksTimezone(userID);
  const { data: capabilities } = useCapabilities(userID);
  const emailAllowed = capabilities
    ? capabilities.features.mail !== false && (capabilities.capabilities?.includes('task_waiting_on_email') ?? true)
    : true;
  const visibleTabs = useMemo(
    () => (emailAllowed ? WAITING_KIND_TABS : WAITING_KIND_TABS.filter((item) => item.value !== 'email')),
    [emailAllowed],
  );
  const listboxID = useId();
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const inputRef = externalInputRef ?? internalInputRef;

  const [tab, setTab] = useState<WaitingKindTab>('all');
  const activeTab: WaitingKindTab = tab === 'email' && !emailAllowed ? 'all' : tab;
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [open, setOpen] = useState(autoOpen);
  const [activeIndex, setActiveIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 120);
    return () => clearTimeout(timer);
  }, [query]);

  // Clear stale errors when switching task.
  useEffect(() => {
    setErrorMsg(null);
  }, [task.id]);

  const blockers = task.waiting_on ?? [];
  const existingKeys = useMemo(
    () => new Set(blockers.map((b) => `${b.kind}:${b.target_id}`)),
    [blockers],
  );

  // Prefix-aware routing when in "All" mode: @ searches Contacts only, # searches Tags only.
  const effectiveMode: WaitingKindTab = useMemo(() => {
    if (activeTab !== 'all') return activeTab;
    if (query.startsWith('@')) return 'contact';
    if (query.startsWith('#')) return 'tag';
    return 'all';
  }, [activeTab, query]);

  const strippedQuery = useMemo(() => {
    const q = debouncedQuery;
    if (effectiveMode === 'contact') return q.replace(/^@+/, '').trim();
    if (effectiveMode === 'tag') return q.replace(/^#+/, '').trim();
    return q;
  }, [debouncedQuery, effectiveMode]);

  const wantsTasks = open && !disabled && (effectiveMode === 'all' || effectiveMode === 'task');
  const wantsContacts = open && !disabled && (effectiveMode === 'all' || effectiveMode === 'contact');
  const wantsEmails = open && !disabled && emailAllowed && (effectiveMode === 'all' || effectiveMode === 'email');
  const wantsTags = open && !disabled && (effectiveMode === 'all' || effectiveMode === 'tag');

  // Browse active Board tasks when input is empty; search Tasks when typing.
  const boardTasksQuery = useQuery({
    queryKey: ['tasks', userID, 'waiting-picker-board', timezone],
    enabled: wantsTasks && strippedQuery.length === 0,
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const page = requireData(
        await apiClient.GET('/api/v1/tasks', {
          signal,
          params: { query: { view: 'board', timezone, limit: 50 } },
        }),
      );
      return flattenBoardTasks(page.items ?? []);
    },
  });

  const searchTasksQuery = useQuery({
    queryKey: ['tasks', userID, 'waiting-picker-search', timezone, strippedQuery],
    enabled: wantsTasks && strippedQuery.length > 0,
    staleTime: 10_000,
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET('/api/v1/tasks/search', {
          signal,
          params: { query: { q: strippedQuery, timezone, limit: 10 } },
        }),
      ),
  });

  const browseContactsQuery = useQuery({
    queryKey: ['tasks', userID, 'waiting-picker-contacts-browse'],
    enabled: wantsContacts && strippedQuery.length === 0,
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const books = requireData(await apiClient.GET('/api/v1/address-books', { signal }));
      const collected: Array<{ id: string; name: string; subtitle?: string; photoURL?: string }> = [];
      for (const book of (books.items ?? []).slice(0, 3)) {
        const page = requireData(
          await apiClient.GET('/api/v1/address-books/{id}/contacts', {
            signal,
            params: { path: { id: book.id }, query: { limit: 8 } },
          }),
        );
        for (const c of page.items ?? []) {
          const fullName = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
          const name = c.display_name?.trim() || fullName || c.organization || c.email || 'Unnamed contact';
          collected.push({
            id: c.id,
            name,
            subtitle: c.email && c.email !== name ? c.email : c.organization || undefined,
            photoURL: c.photo_url,
          });
          if (collected.length >= 8) return collected;
        }
      }
      return collected;
    },
  });

  const searchContactsQuery = useQuery({
    queryKey: ['tasks', userID, 'waiting-picker-contacts-search', strippedQuery],
    enabled: wantsContacts && strippedQuery.length > 0,
    staleTime: 10_000,
    queryFn: async ({ signal }) =>
      searchContactsRequest({ q: strippedQuery, limit: 8 }, signal),
  });

  const browseEmailsQuery = useQuery({
    queryKey: ['tasks', userID, 'waiting-picker-emails-browse'],
    enabled: wantsEmails && strippedQuery.length === 0,
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const page = requireData(
        await apiClient.GET('/api/v1/mail/messages', {
          signal,
          params: { query: { view: 'all_inboxes', limit: 8 } },
        }),
      );
      const collected: Array<{ id: string; subject: string; subtitle?: string }> = [];
      for (const msg of page.items ?? []) {
        if (msg.is_draft || msg.id.startsWith('drf_')) continue;
        const sender = msg.from?.name?.trim() || msg.from?.address?.trim();
        collected.push({
          id: msg.id,
          subject: msg.subject?.trim() || '(No subject)',
          subtitle: sender || undefined,
        });
      }
      return collected;
    },
  });

  const searchEmailsQuery = useQuery({
    queryKey: ['tasks', userID, 'waiting-picker-emails-search', timezone, strippedQuery],
    enabled: wantsEmails && strippedQuery.length > 0,
    staleTime: 10_000,
    queryFn: async ({ signal }) =>
      searchWorkspaceLinks({ q: strippedQuery, kinds: ['email'], limit: 8, timezone }, signal),
  });

  const sharedTagsQuery = useSharedTags(userID, strippedQuery, {
    enabled: wantsTags,
    limit: 8,
  });

  const options = useMemo<WaitingOption[]>(() => {
    if (!open || disabled) return [];
    const out: WaitingOption[] = [];

    if (wantsTasks) {
      if (strippedQuery.length > 0) {
        for (const hit of searchTasksQuery.data?.items ?? []) {
          if (hit.id === task.id) continue;
          if (hit.archived_at || hit.deleted_at) continue;
          if (hit.is_done && !hit.has_recurrence) continue;
          if (existingKeys.has(`task:${hit.id}`)) continue;
          out.push({
            key: `task:${hit.id}`,
            kind: 'task',
            targetID: hit.id,
            label: hit.title,
            taskRef: hit.ref,
            subtitle: hit.column_name,
          });
        }
      } else {
        for (const cand of (boardTasksQuery.data ?? []).slice(0, 12)) {
          if (cand.id === task.id) continue;
          if (cand.completed_at && !cand.has_recurrence) continue;
          if (existingKeys.has(`task:${cand.id}`)) continue;
          out.push({
            key: `task:${cand.id}`,
            kind: 'task',
            targetID: cand.id,
            label: cand.title,
            taskRef: cand.ref,
          });
        }
      }
    }

    if (wantsContacts) {
      if (strippedQuery.length > 0) {
        for (const hit of searchContactsQuery.data?.items ?? []) {
          if (existingKeys.has(`contact:${hit.id}`)) continue;
          const name = hit.name_highlight?.text?.trim() || hit.emails?.[0] || 'Unnamed contact';
          out.push({
            key: `contact:${hit.id}`,
            kind: 'contact',
            targetID: hit.id,
            label: name,
            subtitle: hit.emails?.[0] && hit.emails[0] !== name ? hit.emails[0] : hit.organization || undefined,
            photoURL: hit.photo_url,
          });
        }
      } else {
        for (const c of (browseContactsQuery.data ?? []).slice(0, 6)) {
          if (existingKeys.has(`contact:${c.id}`)) continue;
          out.push({
            key: `contact:${c.id}`,
            kind: 'contact',
            targetID: c.id,
            label: c.name,
            subtitle: c.subtitle,
            photoURL: c.photoURL,
          });
        }
      }
    }

    if (wantsEmails) {
      if (strippedQuery.length > 0) {
        for (const hit of searchEmailsQuery.data?.mail ?? []) {
          if (hit.is_draft || hit.id.startsWith('drf_')) continue;
          if (existingKeys.has(`email:${hit.id}`)) continue;
          const sender = hit.from?.name?.trim() || hit.from?.address?.trim();
          out.push({
            key: `email:${hit.id}`,
            kind: 'email',
            targetID: hit.id,
            label: hit.subject?.trim() || hit.subject_highlight?.text?.trim() || '(No subject)',
            subtitle: [sender, hit.folder_name].filter(Boolean).join(' · ') || undefined,
          });
        }
      } else {
        const limit = effectiveMode === 'email' ? 8 : 4;
        for (const m of (browseEmailsQuery.data ?? []).slice(0, limit)) {
          if (existingKeys.has(`email:${m.id}`)) continue;
          out.push({
            key: `email:${m.id}`,
            kind: 'email',
            targetID: m.id,
            label: m.subject,
            subtitle: m.subtitle,
          });
        }
      }
    }

    if (wantsTags) {
      const seenTags = new Set<string>();
      for (const t of sharedTagsQuery.data ?? []) {
        if (existingKeys.has(`tag:${t.path}`)) continue;
        seenTags.add(t.path);
        out.push({
          key: `tag:${t.path}`,
          kind: 'tag',
          targetID: t.path,
          label: t.path,
          subtitle: t.count > 0 ? `${t.count}` : undefined,
        });
      }
      const normTyped = normalizeTag(query.replace(/^#+/, ''));
      if (
        normTyped &&
        !existingKeys.has(`tag:${normTyped}`) &&
        !seenTags.has(normTyped) &&
        (effectiveMode === 'tag' || query.startsWith('#'))
      ) {
        out.push({
          key: `tag:${normTyped}`,
          kind: 'tag',
          targetID: normTyped,
          label: normTyped,
          subtitle: 'Use tag',
        });
      }
    }

    const rawText = query.trim();
    const allowFreeText =
      rawText.length > 0 &&
      (effectiveMode === 'text' ||
        (effectiveMode === 'all' && !rawText.startsWith('@') && !rawText.startsWith('#')));
    if (allowFreeText && !existingKeys.has(`text:${rawText}`)) {
      out.push({
        key: `text:${rawText}`,
        kind: 'text',
        targetID: rawText,
        label: rawText,
        subtitle: 'Free text note',
      });
    }

    return out;
  }, [
    boardTasksQuery.data,
    browseContactsQuery.data,
    browseEmailsQuery.data,
    disabled,
    effectiveMode,
    existingKeys,
    open,
    query,
    searchContactsQuery.data?.items,
    searchEmailsQuery.data?.mail,
    searchTasksQuery.data?.items,
    sharedTagsQuery.data,
    strippedQuery.length,
    task.id,
    wantsContacts,
    wantsEmails,
    wantsTags,
    wantsTasks,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, tab, options.length, open]);

  const addBlocker = useCallback(
    async (opt: WaitingOption) => {
      if (disabled || savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      setErrorMsg(null);
      const current = toTaskWaitingOnInputs(blockers);
      const nextItem: TaskWaitingOnInput =
        opt.kind === 'text'
          ? { kind: 'text', target_id: opt.label, label: opt.label }
          : { kind: opt.kind, target_id: opt.targetID };
      try {
        await onSaveWaitingOn([...current, nextItem]);
        setQuery('');
        setActiveIndex(0);
      } catch (err) {
        setErrorMsg(formatWaitingError(err));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [blockers, disabled, onSaveWaitingOn],
  );

  const removeBlocker = useCallback(
    async (target: TaskWaitingOn) => {
      if (disabled || savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      setErrorMsg(null);
      const remaining = blockers.filter(
        (b) => !(b.kind === target.kind && b.target_id === target.target_id),
      );
      try {
        await onSaveWaitingOn(toTaskWaitingOnInputs(remaining));
      } catch (err) {
        setErrorMsg(formatWaitingError(err));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [blockers, disabled, onSaveWaitingOn],
  );

  const dismissBlocker = useCallback(
    async (target: TaskWaitingOn) => {
      if (disabled || savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      setErrorMsg(null);
      try {
        await onDismissDeletedBlocker(target.target_id);
      } catch (err) {
        setErrorMsg(formatWaitingError(err));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [disabled, onDismissDeletedBlocker],
  );

  const popupVisible = open && !disabled && (options.length > 0 || strippedQuery.length > 0);
  const clampedIndex = options.length > 0 ? Math.min(activeIndex, options.length - 1) : 0;
  const activeOption = options[clampedIndex];

  return (
    <div className="task-waiting-editor" data-testid="task-waiting-editor">
      {blockers.length > 0 ? (
        <div className="task-dialog-chips task-waiting-chips" data-testid="task-waiting-chips">
          {blockers.map((blocker) => {
            const isDeletedTask = blocker.kind === 'task' && blocker.status === 'deleted';
            const isDeletedContact = blocker.kind === 'contact' && blocker.status === 'deleted';
            const isDeletedEmail = blocker.kind === 'email' && blocker.status === 'deleted';
            const canOpenEmail = blocker.kind === 'email' && blocker.status !== 'deleted' && Boolean(onOpenBlocker);
            const chipText = isDeletedTask
              ? 'Blocker deleted'
              : blocker.kind === 'task'
                ? `${blocker.task_ref ?? ''}${blocker.label ? ` · ${blocker.label}` : ''}`
                : blocker.kind === 'tag'
                  ? `#${blocker.label}`
                  : blocker.label;
            return (
              <span
                key={`${blocker.kind}:${blocker.target_id}`}
                className="task-chip task-waiting-chip"
                data-kind={blocker.kind}
                data-status={blocker.status}
                data-deleted={blocker.status === 'deleted' ? 'true' : undefined}
                data-testid={`task-waiting-chip-${blocker.kind}-${blocker.task_ref ?? blocker.target_id}`}
                title={
                  isDeletedTask
                    ? `Blocker deleted (${blocker.task_ref ? `${blocker.task_ref} · ` : ''}${blocker.label})`
                    : isDeletedContact
                      ? `Deleted contact: ${blocker.label}`
                      : isDeletedEmail
                        ? `Deleted email: ${blocker.label}`
                        : blocker.kind === 'task'
                          ? `${blocker.task_ref ?? ''} ${blocker.label}`.trim()
                          : blocker.label
                }
              >
                {canOpenEmail ? (
                  <button
                    type="button"
                    className="task-waiting-chip-open"
                    aria-label={`Open email: ${blocker.label}`}
                    data-testid={`task-waiting-open-email-${blocker.target_id}`}
                    onClick={() => void onOpenBlocker?.(blocker)}
                  >
                    <WaitingChipIcon kind={blocker.kind} />
                    <span className="task-waiting-chip-label">{chipText}</span>
                  </button>
                ) : (
                  <>
                    <WaitingChipIcon kind={blocker.kind} />
                    <span className="task-waiting-chip-label">{chipText}</span>
                  </>
                )}
                {!disabled &&
                  (isDeletedTask ? (
                    <button
                      type="button"
                      className="task-waiting-dismiss"
                      aria-label={`Dismiss deleted blocker ${blocker.task_ref ? `${blocker.task_ref} ` : ''}${blocker.label}`.trim()}
                      data-testid={`task-waiting-dismiss-${blocker.task_ref ?? blocker.target_id}`}
                      disabled={saving}
                      onClick={() => void dismissBlocker(blocker)}
                    >
                      Dismiss
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="task-chip-remove"
                      aria-label={`Remove blocker ${blocker.kind === 'tag' ? '#' : ''}${blocker.label}`}
                      data-testid={`task-waiting-remove-${blocker.kind}-${blocker.task_ref ?? blocker.target_id}`}
                      disabled={saving}
                      onClick={() => void removeBlocker(blocker)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  ))}
              </span>
            );
          })}
        </div>
      ) : (
        disabled && <span className="task-dialog-none">Nothing</span>
      )}

      {!disabled && (
        <div className="task-waiting-picker">
          <div className="task-tag-input-wrap">
            <input
              ref={inputRef}
              type="text"
              className="task-tag-input"
              value={query}
              readOnly={saving}
              aria-busy={saving || undefined}
              placeholder={
                activeTab === 'task'
                  ? 'Search tasks by title or T- number…'
                  : activeTab === 'contact'
                    ? 'Search existing contacts…'
                    : activeTab === 'email'
                      ? 'Search emails by subject or sender…'
                      : activeTab === 'tag'
                        ? 'Search or type #tag…'
                        : activeTab === 'text'
                          ? 'Type what you’re waiting on…'
                          : emailAllowed
                            ? 'Add task, @contact, email, #tag, or text…'
                            : 'Add task, @contact, #tag, or text…'
              }
              aria-label="Add Waiting On blocker"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={popupVisible}
              aria-controls={popupVisible ? listboxID : undefined}
              aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
              data-testid="task-waiting-input"
              onFocus={() => setOpen(true)}
              onBlur={(event) => {
                // Keep open when focus moves to kind tabs inside the picker.
                if (event.currentTarget.closest('.task-waiting-picker')?.contains(event.relatedTarget as Node | null)) {
                  return;
                }
                if (!autoOpen) setOpen(false);
              }}
              onChange={(event) => {
                if (savingRef.current) return;
                setQuery(event.target.value);
                setOpen(true);
                setErrorMsg(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  if (options.length > 0) {
                    event.preventDefault();
                    setActiveIndex((i) => (i + 1) % options.length);
                  }
                  return;
                }
                if (event.key === 'ArrowUp') {
                  if (options.length > 0) {
                    event.preventDefault();
                    setActiveIndex((i) => (i - 1 + options.length) % options.length);
                  }
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (activeOption) {
                    void addBlocker(activeOption);
                  }
                  return;
                }
                if (event.key === 'Escape' && open && !autoOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpen(false);
                }
              }}
            />
          </div>

          {open && (
            <div className="task-waiting-panel">
              <div className="task-waiting-tabs" role="group" aria-label="Filter blocker kind">
                {visibleTabs.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={activeTab === item.value}
                    className="task-waiting-tab"
                    data-testid={`task-waiting-tab-${item.value}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setTab(item.value);
                      inputRef.current?.focus();
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {popupVisible && (
                <ul
                  id={listboxID}
                  role="listbox"
                  aria-label="Waiting On suggestions"
                  className="task-waiting-suggestions"
                  data-testid="task-waiting-suggestions"
                >
                  {options.length === 0 ? (
                    <li className="task-waiting-empty" role="status">
                      {effectiveMode === 'contact'
                        ? 'No matching contacts'
                        : effectiveMode === 'email'
                          ? 'No matching emails'
                          : effectiveMode === 'task'
                            ? 'No matching tasks'
                            : 'No matches'}
                    </li>
                  ) : (
                    options.map((opt, idx) => (
                      <li
                        key={opt.key}
                        id={`${listboxID}-${opt.key}`}
                        role="option"
                        aria-selected={idx === clampedIndex}
                        className="task-waiting-option"
                        data-kind={opt.kind}
                        data-testid={`task-waiting-option-${opt.kind}-${opt.taskRef ?? opt.targetID}`}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          void addBlocker(opt);
                        }}
                        onMouseEnter={() => setActiveIndex(idx)}
                      >
                        {opt.kind === 'contact' ? (
                          <ContactAvatar
                            src={opt.photoURL}
                            size={20}
                            {...contactAvatarLook(opt.targetID, opt.label)}
                          />
                        ) : (
                          <WaitingChipIcon kind={opt.kind} />
                        )}
                        {opt.taskRef && <span className="task-waiting-opt-ref">{opt.taskRef}</span>}
                        <span className="task-waiting-opt-label">
                          {opt.kind === 'tag'
                            ? `#${opt.label}`
                            : opt.kind === 'text'
                              ? `Wait on “${opt.label}”`
                              : opt.label}
                        </span>
                        {opt.subtitle && <span className="task-waiting-opt-meta">{opt.subtitle}</span>}
                      </li>
                    ))
                  )}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <p className="task-waiting-error" role="alert" data-testid="task-waiting-error">
          {errorMsg}
        </p>
      )}
    </div>
  );
}

/**
 * Modal "Waiting on…" picker opened from a Card/row right-click menu or the `w`
 * keyboard shortcut (Stories 44 & 50).
 */
export function WaitingOnDialog({
  userID,
  task,
  close,
}: {
  userID: string;
  task: Task;
  close: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const timezone = useTasksTimezone(userID);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { data: freshTask } = useTask(userID, task.id);
  const activeTask = freshTask ?? task;
  const dismissDeletedBlocker = useDismissDeletedBlocker(userID);

  const handleOpenBlocker = useCallback(
    (blocker: TaskWaitingOn) => {
      if (blocker.kind !== 'email' || blocker.status === 'deleted') return;
      close();
      void navigate({ to: '/mail', search: { message: blocker.target_id } });
    },
    [close, navigate],
  );

  const handleSaveWaitingOn = useCallback(
    async (next: TaskWaitingOnInput[]) => {
      const updated = await patchTaskRequest(activeTask.id, activeTask.etag, { waiting_on: next }, timezone);
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (prev) => (prev && prev.id === updated.id ? { ...updated, subtasks: updated.subtasks ?? prev.subtasks } : prev),
      );
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
    },
    [activeTask.etag, activeTask.id, queryClient, timezone, userID],
  );

  const handleDismissDeletedBlocker = useCallback(
    async (targetID: string) => {
      await dismissDeletedBlocker.mutateAsync({
        task: activeTask,
        targetID,
      });
    },
    [activeTask, dismissDeletedBlocker],
  );

  return (
    <Dialog
      title={`Waiting on · ${activeTask.ref}`}
      testID="tasks-waiting-dialog"
      close={close}
      initialFocus={inputRef}
    >
      <div className="tasks-waiting-modal">
        <p className="tasks-waiting-modal-subtitle">{activeTask.title}</p>
        <TaskWaitingOnEditor
          userID={userID}
          task={activeTask}
          inputRef={inputRef}
          autoOpen
          onSaveWaitingOn={handleSaveWaitingOn}
          onDismissDeletedBlocker={handleDismissDeletedBlocker}
          onOpenBlocker={handleOpenBlocker}
        />
      </div>
    </Dialog>
  );
}
