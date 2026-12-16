/*
 * Plain names for background job kinds. The raw kind stays visible as small
 * secondary text, so an admin can still match it against the logs.
 */
const JOB_NAMES: Record<string, string> = {
  'auth.send_invite_email': 'Send an invite email',
  'auth.send_password_reset_email': 'Send a password reset email',
  'auth.send_totp_reset_email': 'Send a two-step verification reset email',
  'backup.restore_reconcile': 'Finish a restore',
  'calendar.import': 'Import a calendar',
  'contacts.import': 'Import contacts',
  'drive.index': 'Index a file for search',
  'drive.move': 'Move files',
  'drive.s3_mutation': 'Update stored files',
  'drive.s3_seed': 'Copy files to storage',
  'drive.search.rebuild': 'Rebuild Drive search',
  'drive.thumbnail': 'Make a file preview',
  'embeddings.backfill': 'Build semantic search index',
  'embeddings.drain_dirty': 'Update semantic search index',
  'mail.cleanup_draft': 'Remove a sent draft',
  'mail.delete_messages': 'Delete messages',
  'mail.move_messages': 'Move messages',
  'mail.reconcile_purchases': 'Update Purchases mail view',
  'mail.run_rule': 'Run a mail rule',
  'mail.send': 'Send an email',
  'mail.store_flags': 'Update read and flagged marks',
  'mail.sync_account': 'Sync a mail account',
  'mail.sync_draft': 'Save a draft to the mail server',
  'mail.sync_inbox': 'Sync an inbox',
  'mail.unsubscribe_post': 'Unsubscribe from a mailing list',
  'mail.wake_follow_up': 'Remind about a sent email',
  'mail.wake_snooze': 'Bring back snoozed email',
  'maintenance.auto_archive_tasks': 'Auto-archive finished tasks',
  'maintenance.download_ai_model': 'Download AI model',
  'maintenance.mail_html_text_backfill': 'Extract text from HTML email',
  'maintenance.mail_rule_view_backfill': 'Update a rule mail view',
  'maintenance.mail_search_archive_backfill': 'Index older mail for search',
  'maintenance.mail_search_archive_purge': 'Clear archived mail search text',
  'maintenance.mail_thread_backfill': 'Group mail into conversations',
  'maintenance.mail_views_backfill': 'Organize mail into views',
  'maintenance.manual_backup': 'Back up now',
  'maintenance.poll_calendar_feeds': 'Check calendar subscriptions',
  'maintenance.poll_dav_connections': 'Check connected calendars and contacts',
  'maintenance.poll_mail_accounts': 'Check mail accounts',
  'maintenance.prune_abandoned_uploads': 'Clean up unfinished uploads',
  'maintenance.prune_audit_logs': 'Clean up old audit log entries',
  'maintenance.prune_auth_state': 'Clean up expired sign-ins',
  'maintenance.prune_idempotency_keys': 'Clean up old request records',
  'maintenance.prune_jobs': 'Clean up old background jobs',
  'maintenance.prune_mail_rule_runs': 'Clean up old mail rule runs',
  'maintenance.prune_notification_dismissals': 'Clean up old notification dismissals',
  'maintenance.prune_pre_migration_backups': 'Remove old upgrade backups',
  'maintenance.prune_workspace_changes': 'Clean up old sync history',
  'maintenance.purge_trashed_calendar_events': 'Clean up old trashed calendar events',
  'maintenance.purge_trashed_contacts': 'Clean up old trashed contacts',
  'maintenance.purge_trashed_tasks': 'Clean up old trashed tasks',
  'maintenance.scheduled_backup': 'Scheduled backup',
  'maintenance.sweep_embedding_orphans': 'Clean up unused semantic search vectors',
  'search.reindex': 'Rebuild search',
  'storage.send_warning_email': 'Send a storage warning email',
  'webpush.deliver': 'Send a desktop notification',
  'webpush.poll_calendar_reminders': 'Check calendar reminders',
  'webpush.poll_task_reminders': 'Check task reminders',
};

/**
 * Jobs Outpost schedules itself on a timer. Cancelling one only skips a run,
 * and it comes back on the next tick, so the list offers no Cancel for them.
 */
const RECURRING = new Set([
  'maintenance.auto_archive_tasks',
  'maintenance.poll_calendar_feeds',
  'maintenance.poll_dav_connections',
  'maintenance.poll_mail_accounts',
  'maintenance.prune_abandoned_uploads',
  'maintenance.prune_audit_logs',
  'maintenance.prune_auth_state',
  'maintenance.prune_idempotency_keys',
  'maintenance.prune_jobs',
  'maintenance.prune_mail_rule_runs',
  'maintenance.prune_notification_dismissals',
  'maintenance.prune_pre_migration_backups',
  'maintenance.prune_workspace_changes',
  'maintenance.purge_trashed_calendar_events',
  'maintenance.purge_trashed_contacts',
  'maintenance.purge_trashed_tasks',
  'maintenance.scheduled_backup',
  'maintenance.sweep_embedding_orphans',
  'webpush.poll_calendar_reminders',
  'webpush.poll_task_reminders',
]);

/** A job kind's plain name; an unknown kind shows its raw code. */
export function jobName(kind: string): string {
  return JOB_NAMES[kind] ?? kind;
}

export function isRecurringJob(kind: string): boolean {
  return RECURRING.has(kind);
}
