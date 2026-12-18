/**
 * Typed interfaces for Outpost mobile's deterministic synthetic dataset.
 * Field names intentionally mirror Outpost's `/api/v1` OpenAPI schemas so
 * Stage A screens transition smoothly to real API data in later waves.
 */

export interface SyntheticUserProfile {
  readonly id: string;
  readonly workspace_id: string;
  readonly display_name: string;
  readonly username: string;
  readonly email: string;
  readonly is_admin: boolean;
  readonly status: 'active' | 'suspended';
  readonly instance_label: string;
}

export interface SyntheticMailAddress {
  readonly name: string;
  readonly address: string;
}

export interface SyntheticMailAttachment {
  readonly id: string;
  readonly part_id: string;
  readonly filename: string;
  readonly content_type: string;
  readonly size_bytes: number;
  readonly inline: boolean;
}

export interface SyntheticMailMessage {
  readonly id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly from: SyntheticMailAddress;
  readonly to: readonly SyntheticMailAddress[];
  readonly cc: readonly SyntheticMailAddress[];
  readonly subject: string;
  readonly sent_at: string;
  readonly display_time: string;
  readonly snippet: string;
  readonly body_paragraphs: readonly string[];
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
  readonly attachments: readonly SyntheticMailAttachment[];
}

export interface SyntheticMailThread {
  readonly id: string;
  readonly account_id: string;
  readonly subject: string;
  readonly from: SyntheticMailAddress;
  readonly participants: readonly SyntheticMailAddress[];
  readonly snippet: string;
  readonly latest_at: string;
  readonly sort_at: string;
  readonly display_time: string;
  readonly latest_message_id: string;
  readonly message_count: number;
  readonly unread_count: number;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly is_pinned: boolean;
  readonly has_attachments: boolean;
  readonly has_draft: boolean;
  readonly draft_snippet?: string;
  readonly folder: 'inbox' | 'archive' | 'sent';
  readonly labels: readonly string[];
  readonly messages: readonly SyntheticMailMessage[];
}

export type SyntheticTaskColumnId = 'todo' | 'in_progress' | 'done';
export type SyntheticTaskPriority = 'none' | 'low' | 'medium' | 'high';

export interface SyntheticTaskColumn {
  readonly id: SyntheticTaskColumnId;
  readonly title: string;
  readonly position: number;
}

export interface SyntheticTaskList {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export interface SyntheticTaskSubtask {
  readonly id: string;
  readonly title: string;
  readonly completed: boolean;
}

export interface SyntheticTask {
  readonly id: string;
  readonly task_number: number;
  readonly ref: string;
  readonly title: string;
  readonly description: string;
  readonly column_id: SyntheticTaskColumnId;
  readonly list_id: string;
  readonly list_name: string;
  readonly position: number;
  readonly priority: SyntheticTaskPriority;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly due_label: string | null;
  readonly tags: readonly string[];
  readonly completed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly is_blocked: boolean;
  readonly waiting_on: string | null;
  readonly subtasks: readonly SyntheticTaskSubtask[];
}

export interface SyntheticNoteFolder {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface SyntheticNote {
  readonly id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly note_folder_id: string;
  readonly folder_name: string;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  readonly modified_at: string;
  readonly display_updated: string;
  readonly size_bytes: number;
  readonly preview_markdown: string;
  readonly content: string;
}

export interface SyntheticCalendarEvent {
  readonly id: string;
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly summary: string;
  readonly start: string;
  readonly end: string;
  readonly display_time: string;
  readonly start_zone: string;
  readonly location: string | null;
  readonly all_day: boolean;
}

export interface SyntheticContact {
  readonly id: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly email: string;
  readonly phone: string | null;
  readonly organization: string | null;
  readonly department: string | null;
}

export interface SyntheticDriveItem {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind: 'folder' | 'file';
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly display_size: string;
  readonly modified_at: string;
  readonly display_updated: string;
  readonly starred: boolean;
}

export interface SyntheticWorkbenchData {
  readonly scratchpad: string;
  readonly upcoming_events: readonly SyntheticCalendarEvent[];
  readonly focus_tasks: readonly SyntheticTask[];
}

export interface SyntheticWorkspaceSummary {
  readonly unreadEmailCount: number;
  readonly todayEventCount: number;
  readonly contactCount: number;
  readonly openTaskCount: number;
  readonly driveItemCount: number;
  readonly noteCount: number;
}
