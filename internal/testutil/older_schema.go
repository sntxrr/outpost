package testutil

import (
	"context"
	"database/sql"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
)

// An upgrade test starts today's Instance on an older schema
// (MigrationsBefore), adds data through it, then upgrades. Today's Instance
// cannot start without the columns its startup code reads, and a real older
// database does not have the ones a later migration adds. startupColumns
// lists those columns. The harness lends each one to an older database while
// today's code runs on it, and takes it back before the upgrade, so the
// migration that really adds it runs against the schema an older release left.
//
// Add an entry when a migration adds a column that the Instance needs to
// start, or that most tests touch while they add data (the job queue, sign-in).
// A missing entry shows up as "no such column" in every upgrade test.
var startupColumns = []startupColumn{
	// Every job query reads these.
	{table: "jobs", column: "cancel_requested_at", definition: "TEXT",
		tableFrom: "crypto_jobs_sync_audit", columnFrom: "admin_jobs"},
	{table: "jobs", column: "cleared_at", definition: "TEXT",
		tableFrom: "crypto_jobs_sync_audit", columnFrom: "admin_jobs_cleared_at"},
	// Mail sync and list queries read these.
	{table: "mail_messages", column: "pre_move_modseq", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_messages", columnFrom: "mail_message_move_modseq"},
	{table: "mail_messages", column: "move_modseq_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_message_move_modseq"},
	{table: "mail_messages", column: "pinned_at", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_pin"},
	{table: "mail_messages", column: "auth_dmarc_pass", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (auth_dmarc_pass IN (0, 1))",
		tableFrom: "mail_messages", columnFrom: "mail_auth_results"},
	{table: "mail_messages", column: "auth_bimi_selector", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_auth_results"},
	{table: "mail_messages", column: "auth_sender_verified", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (auth_sender_verified IN (0, 1))",
		tableFrom: "mail_messages", columnFrom: "calendar_auto_apply_mail_invites"},
	{table: "mail_messages", column: "draft_bumped_at", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_thread_drafts_bump"},
	{table: "mail_messages", column: "list_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_rules"},
	{table: "mail_messages", column: "list_unsubscribe", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_rules"},
	{table: "mail_messages", column: "list_unsubscribe_post", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_unsubscribes"},
	{table: "mail_messages", column: "list_unsubscribe_dkim_ok", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (list_unsubscribe_dkim_ok IN (0, 1))",
		tableFrom: "mail_messages", columnFrom: "mail_unsubscribes"},
	{table: "mail_messages", column: "list_key", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_unsubscribes"},
	{table: "mail_messages", column: "auto_submitted_kind", definition: "TEXT NOT NULL DEFAULT 'none' CHECK (auto_submitted_kind IN ('none', 'auto_replied', 'auto_generated', 'bulk'))",
		tableFrom: "mail_messages", columnFrom: "mail_unsubscribes"},
	{table: "mail_messages", column: "has_calendar_invite", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (has_calendar_invite IN (0, 1))",
		tableFrom: "mail_messages", columnFrom: "mail_views"},
	{table: "mail_messages", column: "view_override_key", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_messages", columnFrom: "mail_views"},
	{table: "mail_messages", column: "purchase_base_score", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_messages", columnFrom: "mail_purchases"},
	{table: "mail_messages", column: "shipping_base_score", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_messages", columnFrom: "mail_purchases"},
	{table: "mail_messages", column: "purchase_kind", definition: "TEXT NOT NULL DEFAULT 'none' CHECK (purchase_kind IN ('none', 'receipt', 'shipping'))",
		tableFrom: "mail_messages", columnFrom: "mail_purchases"},
	{table: "mail_drafts", column: "thread_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_thread_drafts_id"},
	{table: "mail_drafts", column: "calendar_invite_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_draft_calendar_invites"},
	{table: "mail_drafts", column: "follow_up_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_follow_ups"},
	{table: "mail_drafts", column: "remote_account_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_folder_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_uidvalidity", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_uid", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "remote_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_drafts", column: "pending_sync_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "calendar_event_state", definition: "TEXT NOT NULL DEFAULT 'none' CHECK (calendar_event_state IN ('none', 'pending', 'created', 'skipped'))",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_draft_calendar_invites"},
	{table: "mail_outbox", column: "calendar_event_ical", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_draft_calendar_invites"},
	{table: "mail_outbox", column: "remote_draft_account_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_folder", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_uidvalidity", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_uid", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "remote_draft_pending_message_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_drafts_sync"},
	{table: "mail_outbox", column: "mcp_source_kind", definition: "TEXT NOT NULL DEFAULT '' CHECK (mcp_source_kind IN ('', 'connection', 'token'))",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_outbox_pending_approval"},
	{table: "mail_outbox", column: "mcp_source_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_outbox_pending_approval"},
	{table: "mail_outbox", column: "mcp_source_label", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_outbox_pending_approval"},
	{table: "mail_outbox", column: "follow_up_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_drafts_outbox", columnFrom: "mail_follow_ups"},
	{table: "mail_identities", column: "new_signature_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_identities", columnFrom: "mail_signatures"},
	{table: "mail_identities", column: "reply_signature_id", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_identities", columnFrom: "mail_signatures"},
	{table: "mail_rules", column: "show_as_view", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (show_as_view IN (0, 1))",
		tableFrom: "mail_rules", columnFrom: "mail_rule_views"},
	{table: "mail_rules", column: "view_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "mail_rules", columnFrom: "mail_rule_views"},
	// Every Contact read sorts or returns by them. A plain stand-in is
	// enough while an older schema is populated; the real keys come with
	// the upgrade.
	{table: "contacts", column: "sort_first", definition: "TEXT COLLATE NOCASE GENERATED ALWAYS AS (coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)) VIRTUAL",
		tableFrom: "local_contacts", columnFrom: "contact_sort_keys"},
	{table: "contacts", column: "sort_last", definition: "TEXT COLLATE NOCASE GENERATED ALWAYS AS (coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)) VIRTUAL",
		tableFrom: "local_contacts", columnFrom: "contact_sort_keys"},
	// Mail Account listing and creation read and write the per-Workspace sort order.
	{table: "mail_accounts", column: "sort_position", definition: "INTEGER NOT NULL DEFAULT 0",
		tableFrom: "mail_accounts", columnFrom: "mail_account_order"},
	// Web Push subscription reads and writes read this browser time-zone column.
	{table: "push_subscriptions", column: "timezone", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "web_push", columnFrom: "calendar_reminder_pushes"},
	// Every Task read and write selects this recurrence anchor column.
	{table: "tasks", column: "recurrence_anchor_date", definition: "TEXT",
		tableFrom: "tasks_core", columnFrom: "task_completion_history"},
	// Every Task read and write selects this event-following timezone column.
	{table: "tasks", column: "follow_timezone", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "tasks_core", columnFrom: "tasks_follow_event"},
	// MCP opt-in and OAuth 2.1 table extensions read during auth/OAuth queries.
	{table: "users", column: "mcp_enabled", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (mcp_enabled IN (0, 1))",
		tableFrom: "auth_users_sessions", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "redirect_uris_json", definition: "TEXT NOT NULL DEFAULT '[]'",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "purpose", definition: "TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp'))",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "registration_type", definition: "TEXT NOT NULL DEFAULT 'builtin' CHECK (registration_type IN ('builtin', 'cimd', 'dcr'))",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "client_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "client_uri", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "logo_uri", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "metadata_origin", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "grant_types_json", definition: `TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]'`,
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "created_at", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "approved_at", definition: "TEXT",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_clients", column: "last_used_at", definition: "TEXT",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_approvals", column: "purpose", definition: "TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp'))",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_approvals", column: "resource", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_approvals", column: "cimd_metadata_json", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_approvals", column: "selected_permissions_json", definition: "TEXT NOT NULL DEFAULT '{}'",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_approvals", column: "allowed_identity_ids_json", definition: "TEXT NOT NULL DEFAULT '[]'",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_approvals", column: "display_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_auth_codes", column: "purpose", definition: "TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp'))",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_auth_codes", column: "resource", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_auth_codes", column: "permissions_json", definition: "TEXT NOT NULL DEFAULT '{}'",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_auth_codes", column: "allowed_identity_ids_json", definition: "TEXT NOT NULL DEFAULT '[]'",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_auth_codes", column: "display_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_families", column: "purpose", definition: "TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api', 'mcp'))",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	{table: "oauth_families", column: "resource", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mcp_core"},
	// Mobile OAuth family metadata columns read/written during OAuth flows.
	{table: "oauth_approvals", column: "device_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_approvals", column: "device_platform", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_approvals", column: "app_version", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_auth_codes", column: "device_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_auth_codes", column: "device_platform", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_auth_codes", column: "app_version", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_families", column: "created_at", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_families", column: "device_name", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_families", column: "device_platform", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_families", column: "app_version", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_families", column: "last_seen_at", definition: "TEXT",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	{table: "oauth_families", column: "last_client_ip", definition: "TEXT NOT NULL DEFAULT ''",
		tableFrom: "oidc_oauth", columnFrom: "mobile_oauth_families"},
	// Mobile refresh retry columns on oauth_tokens read/written during OAuth auth, refresh, and pruning.
	{table: "oauth_tokens", column: "retry_attempt_id", definition: "TEXT",
		tableFrom: "oidc_oauth", columnFrom: "mobile_refresh_retry"},
	{table: "oauth_tokens", column: "parent_refresh_hash", definition: "TEXT",
		tableFrom: "oidc_oauth", columnFrom: "mobile_refresh_retry"},
	// Drive content SHA-256 and last-modified attribution columns on drive_items read/written during startup and Drive ops.
	{table: "drive_items", column: "content_sha256", definition: "TEXT",
		tableFrom: "local_drive", columnFrom: "drive_content_sha256_and_attribution"},
	{table: "drive_items", column: "last_modified_device_name", definition: "TEXT",
		tableFrom: "local_drive", columnFrom: "drive_content_sha256_and_attribution"},
	{table: "drive_items", column: "last_modified_source", definition: "TEXT CHECK (last_modified_source IS NULL OR last_modified_source IN ('drive', 'mobile', 'desktop', 'web', 'mcp', 'server', 'external'))",
		tableFrom: "local_drive", columnFrom: "drive_content_sha256_and_attribution"},
}

// startupTables is the same loan for whole tables. Creating an account gives
// the new Workspace a Calendar and an Address Book, so today's sign-up code
// writes to both tables. A database from before either existed has neither.
// The harness lends each as the migration that creates it first made it, and
// drops it before the upgrade, with its rows and the change-log entries that
// name them. That matches a real older database: its Workspaces had no
// Calendar or Address Book, and the migration creates the table empty.
var startupTables = []startupTable{
	{table: "calendars", from: "calendar", resourceType: "calendar",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, slug TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, UNIQUE (workspace_id, slug))"},
	{table: "address_books", from: "local_contacts", resourceType: "address_book",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, slug TEXT NOT NULL, UNIQUE (workspace_id, slug))"},
	{table: "push_subscriptions", from: "web_push",
		definition: "(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, session_id TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL, keys_cipher TEXT NOT NULL, device_label TEXT NOT NULL DEFAULT '', timezone TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, last_used_at TEXT, UNIQUE(workspace_id, endpoint))"},
	{table: "task_counters", from: "tasks_core",
		definition: "(workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, next_number INTEGER NOT NULL DEFAULT 1)"},
	{table: "task_columns", from: "tasks_core", resourceType: "column",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', position TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"},
	{table: "tasks", from: "tasks_core", resourceType: "task",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, task_number INTEGER NOT NULL, parent_id TEXT, column_id TEXT NOT NULL, previous_column_id TEXT, position TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'none', due_date TEXT, due_time TEXT, scheduled_due_date TEXT, scheduled_due_time TEXT, start_date TEXT, recurrence_freq TEXT, recurrence_interval INTEGER NOT NULL DEFAULT 1, recurrence_weekdays TEXT NOT NULL DEFAULT '', show_days_before_due INTEGER, return_date TEXT, reminder_kind TEXT NOT NULL DEFAULT 'none', reminder_offset_minutes INTEGER, reminder_time TEXT, follow_kind TEXT NOT NULL DEFAULT '', follow_event_id TEXT, follow_event_uid TEXT, follow_contact_id TEXT, follow_show_days_before INTEGER, follow_event_deleted INTEGER NOT NULL DEFAULT 0, completed_at TEXT, archived_at TEXT, deleted_at TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, recurrence_anchor_date TEXT, follow_timezone TEXT NOT NULL DEFAULT '', UNIQUE (workspace_id, task_number))"},
	{table: "mail_draft_remote_deletes", from: "mail_drafts_sync",
		definition: "(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE, folder_name TEXT NOT NULL, uidvalidity INTEGER NOT NULL DEFAULT 0, uid INTEGER NOT NULL DEFAULT 0, message_id_header TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)"},
	{table: "mail_signatures", from: "mail_signatures",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, body_html TEXT NOT NULL DEFAULT '', body_text TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (workspace_id, id))"},
	{table: "mail_rules", from: "mail_rules",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE, position INTEGER NOT NULL, match_mode TEXT NOT NULL CHECK (match_mode IN ('all', 'any')), conditions_json TEXT NOT NULL, actions_json TEXT NOT NULL, stop_processing BOOLEAN NOT NULL DEFAULT FALSE, match_count INTEGER NOT NULL DEFAULT 0, last_matched_at TEXT, version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, show_as_view INTEGER NOT NULL DEFAULT 0 CHECK (show_as_view IN (0, 1)), view_name TEXT NOT NULL DEFAULT '')"},
	{table: "mail_unsubscribes", from: "mail_unsubscribes", resourceType: "mail_unsubscribe",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE, list_key TEXT NOT NULL, display_label TEXT NOT NULL DEFAULT '', method TEXT NOT NULL CHECK (method IN ('one_click_post', 'mailto', 'manual_web')), status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')), unsubscribed_at TEXT NOT NULL DEFAULT '', target_url TEXT NOT NULL DEFAULT '', outbox_id TEXT NOT NULL DEFAULT '', job_id TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (workspace_id, mail_account_id, list_key))"},
	{table: "mail_view_memberships", from: "mail_views", resourceType: "mail_view",
		definition: "(workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, view_id TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE, source TEXT NOT NULL CHECK (source IN ('auto', 'manual_add', 'manual_remove')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (workspace_id, view_id, message_id))"},
	{table: "mail_view_overrides", from: "mail_views",
		definition: "(workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE, view_id TEXT NOT NULL, view_override_key TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('manual_add', 'manual_remove')), updated_at TEXT NOT NULL, PRIMARY KEY (workspace_id, mail_account_id, view_id, view_override_key))"},
	{table: "mail_views_backfill_state", from: "mail_views",
		definition: "(mail_account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed')), processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0), cursor_received_at TEXT NOT NULL DEFAULT '', cursor_message_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '')"},
	{table: "mail_vips", from: "mail_vips", resourceType: "mail_vip",
		definition: "(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, contact_id TEXT, email_address TEXT, created_at TEXT NOT NULL, CHECK ((contact_id IS NOT NULL AND contact_id <> '' AND email_address IS NULL) OR (email_address IS NOT NULL AND email_address <> '' AND contact_id IS NULL)))"},
	{table: "mail_account_auth_filters", from: "mail_auth_filter_learning",
		definition: "(workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, mail_account_id TEXT NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE, trusted_authserv_id TEXT NOT NULL DEFAULT '', learned_at TEXT NOT NULL DEFAULT '', recent_top_authserv_json TEXT NOT NULL DEFAULT '[]', candidate_authserv_id TEXT NOT NULL DEFAULT '', agreement_count INTEGER NOT NULL DEFAULT 0 CHECK (agreement_count >= 0), agreed_domains_json TEXT NOT NULL DEFAULT '[]', seen_messages_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL, PRIMARY KEY (workspace_id, mail_account_id))"},
	{table: "mobile_pairing_codes", from: "mobile_pairing",
		definition: "(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, auth_generation INTEGER NOT NULL, code_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)"},
}

type startupTable struct {
	table      string
	definition string
	// from is the migration that creates the table.
	from string
	// resourceType is what the Workspace change log calls a row of the table.
	resourceType string
}

type startupColumn struct {
	table      string
	column     string
	definition string
	// tableFrom is the migration that creates the table, and columnFrom the
	// one that adds the column.
	tableFrom  string
	columnFrom string
}

type colVersion struct {
	col     startupColumn
	version int64
}

type tableVersion struct {
	table   startupTable
	version int64
}

// LendStartupColumns prepares an older-schema SQLite database in dataDir for
// today's code to run against fsys, lending columns/tables added by later
// migrations and taking them back once fsys includes those migrations.
func LendStartupColumns(t testing.TB, dataDir string, fsys fs.FS, clk clock.Clock) {
	t.Helper()
	lendStartupColumns(t, dataDir, fsys, clk)
}

// lendStartupColumns makes the database in dataDir fit for today's Instance
// to start on the migrations in fsys. For an older schema it applies the
// migrations and lends the startup columns and tables. For the full schema it
// takes back anything lent earlier, so the upgrade adds it for real.
func lendStartupColumns(t testing.TB, dataDir string, fsys fs.FS, clk clock.Clock) {
	t.Helper()
	if fsys == nil {
		fsys = db.MigrationsFS()
	}
	stems, err := migrationStems(fsys)
	if err != nil {
		// Not a migrations folder the harness understands: the Instance
		// reports what is wrong with it.
		return
	}

	var (
		takeBackCols   []colVersion
		lendCols       []startupColumn
		takeBackTables []tableVersion
		lendTables     []startupTable
	)
	for _, col := range startupColumns {
		if version, ok := stems[col.columnFrom]; ok {
			takeBackCols = append(takeBackCols, colVersion{col: col, version: version})
		} else if _, ok := stems[col.tableFrom]; ok {
			lendCols = append(lendCols, col)
		}
	}
	for _, table := range startupTables {
		if version, ok := stems[table.from]; ok {
			takeBackTables = append(takeBackTables, tableVersion{table: table, version: version})
		} else {
			lendTables = append(lendTables, table)
		}
	}

	if len(takeBackCols) > 0 || len(takeBackTables) > 0 {
		path := filepath.Join(dataDir, "outpost.db")
		if _, err := os.Stat(path); err == nil {
			takeBackAll(t, path, takeBackCols, takeBackTables)
		}
	}

	if len(lendCols) > 0 || len(lendTables) > 0 {
		lendAll(t, dataDir, fsys, clk, lendCols, lendTables)
	}
}

func takeBackAll(t testing.TB, dbPath string, cols []colVersion, tables []tableVersion) {
	t.Helper()
	ctx := context.Background()
	conn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return // The Instance reports it.
	}
	defer func() { _ = conn.Close() }()

	// Query applied versions once instead of opening SQLite per column/table.
	rows, err := conn.QueryContext(ctx, "SELECT version_id FROM goose_db_version WHERE is_applied = 1")
	if err != nil {
		return // No goose_db_version yet, or unreadable DB.
	}
	applied := make(map[int64]bool)
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			_ = rows.Close()
			t.Fatalf("testutil: scan applied migration version: %v", err)
		}
		applied[v] = true
	}
	_ = rows.Close()

	for _, item := range cols {
		if applied[item.version] {
			continue // The real migration added the column.
		}
		has, err := hasColumn(ctx, conn, item.col)
		if err != nil || !has {
			continue
		}
		if _, err := conn.ExecContext(ctx, fmt.Sprintf("ALTER TABLE %s DROP COLUMN %s", item.col.table, item.col.column)); err != nil {
			t.Fatalf("testutil: take back %s.%s before the upgrade: %v", item.col.table, item.col.column, err)
		}
	}

	for _, item := range tables {
		if applied[item.version] {
			continue // The real migration created the table.
		}
		var exists int
		if err := conn.QueryRowContext(ctx,
			"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", item.table.table,
		).Scan(&exists); err != nil || exists == 0 {
			continue
		}
		if item.table.resourceType != "" {
			if _, err := conn.ExecContext(ctx, "DELETE FROM workspace_changes WHERE resource_type = ?", item.table.resourceType); err != nil {
				t.Fatalf("testutil: take back the %s changes before the upgrade: %v", item.table.resourceType, err)
			}
		}
		if _, err := conn.ExecContext(ctx, "DROP TABLE "+item.table.table); err != nil {
			t.Fatalf("testutil: take back %s before the upgrade: %v", item.table.table, err)
		}
	}
}

func lendAll(t testing.TB, dataDir string, fsys fs.FS, clk clock.Clock, cols []startupColumn, tables []startupTable) {
	t.Helper()
	ctx := context.Background()
	dbPath := filepath.Join(dataDir, "outpost.db")
	if _, err := os.Stat(dbPath); os.IsNotExist(err) {
		// Seed a cached snapshot for this older migration subset when possible;
		// invalid migration fixtures fall through to store.Migrate below.
		_ = dbtest.TrySeedMigratedDBForFS(dataDir, fsys)
	}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, MigrationsFS: fsys, Clock: clk})
	if err != nil {
		return // The Instance reports it.
	}
	defer func() { _ = store.Close() }()
	// The Instance would run these migrations at start. Running them once here
	// catches any unseeded or failing migration and leaves the Instance nothing to do.
	if err := store.Migrate(ctx); err != nil {
		return // A test of a failing migration: the Instance reports it.
	}
	for _, col := range cols {
		has, err := hasColumn(ctx, store.Writer(), col)
		if err != nil {
			t.Fatalf("testutil: inspect %s.%s: %v", col.table, col.column, err)
		}
		if has {
			continue
		}
		ddl := fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", col.table, col.column, col.definition)
		if _, err := store.Writer().ExecContext(ctx, ddl); err != nil {
			t.Fatalf("testutil: lend %s.%s to the older schema: %v", col.table, col.column, err)
		}
	}
	for _, table := range tables {
		ddl := fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s %s", table.table, table.definition)
		if _, err := store.Writer().ExecContext(ctx, ddl); err != nil {
			t.Fatalf("testutil: lend %s to the older schema: %v", table.table, err)
		}
	}
}

// hasColumn uses table_xinfo, which also lists generated columns.
func hasColumn(ctx context.Context, conn *sql.DB, col startupColumn) (bool, error) {
	var n int
	err := conn.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM pragma_table_xinfo(?) WHERE name = ?", col.table, col.column,
	).Scan(&n)
	return n > 0, err
}

// migrationStems returns the migrations in fsys: each name, without its
// number and extension, and its version.
func migrationStems(fsys fs.FS) (map[string]int64, error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, err
	}
	stems := make(map[string]int64, len(entries))
	for _, entry := range entries {
		number, stem, ok := strings.Cut(strings.TrimSuffix(entry.Name(), ".sql"), "_")
		if !ok {
			return nil, fmt.Errorf("migration %q has no number prefix", entry.Name())
		}
		version, err := strconv.ParseInt(number, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("migration %q: %w", entry.Name(), err)
		}
		stems[stem] = version
	}
	return stems, nil
}
