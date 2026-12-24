// Package auditaction holds the plain-English label for every action code the
// server writes to the audit log. The Admin audit log shows these labels; the
// raw codes stay in the API and in exports.
//
// Every code written anywhere in the server needs an entry here.
// TestEveryAuditActionHasALabel fails when one is missing.
package auditaction

import "strings"

var labels = map[string]string{
	// Admin actions.
	"admin.ai_embeddings_settings_updated":      "Changed semantic search settings",
	"admin.ai_embeddings_tested":                "Tested semantic search connection",
	"admin.ai_model_deleted":                    "Deleted an AI model file",
	"admin.ai_model_download_started":           "Started downloading an AI model",
	"admin.external_lookups_disabled":           "Turned off optional external lookups",
	"admin.external_lookups_enabled":            "Turned on optional external lookups",
	"admin.general_settings_updated":            "Changed general settings",
	"admin.invite_created":                      "Created an invite",
	"admin.invite_email_failed":                 "Could not email an invite link",
	"admin.invite_email_sent":                   "Emailed an invite link",
	"admin.invite_renewed":                      "Renewed an invite",
	"admin.invite_revoked":                      "Cancelled an invite",
	"admin.job_cancelled":                       "Cancelled a background job",
	"admin.job_cleared":                         "Cleared a failed background job",
	"admin.job_retried":                         "Retried a background job",
	"admin.jobs_cleared":                        "Cleared all failed background jobs",
	"admin.master_key_backup_confirmed":         "Confirmed the master key backup",
	"admin.master_key_exported":                 "Downloaded the master key",
	"admin.mcp_config_enforced":                 "Applied AI assistant configuration locks",
	"admin.mcp_disabled":                        "Turned off AI assistants (MCP)",
	"admin.mcp_enabled":                         "Turned on AI assistants (MCP)",
	"admin.mcp_permissions_updated":             "Changed AI assistant permission limits",
	"admin.mcp_settings_updated":                "Changed AI assistant settings",
	"admin.mobile_push_disabled":                "Turned off mobile push notifications",
	"admin.mobile_push_enabled":                 "Turned on mobile push notifications",
	"admin.oidc_settings_updated":               "Changed single sign-on settings",
	"admin.oidc_tested":                         "Passed a single sign-on test sign-in",
	"admin.password_reset_email_failed":         "Could not email a password reset link",
	"admin.password_reset_email_sent":           "Emailed a password reset link",
	"admin.password_reset_issued":               "Made a password reset link",
	"admin.role_granted":                        "Made someone an admin",
	"admin.role_revoked":                        "Removed someone's admin role",
	"admin.search_reindex_queued":               "Queued a search rebuild",
	"admin.share_expiry_policy_updated":         "Changed how long share links last",
	"admin.sharing_paused":                      "Paused share links",
	"admin.sharing_resumed":                     "Turned share links back on",
	"admin.smtp_settings_updated":               "Changed email delivery settings",
	"admin.storage_default_threshold_updated":   "Changed the default storage warning",
	"admin.storage_settings_updated":            "Changed where files are stored",
	"admin.totp_reset_email_failed":             "Could not email a two-step verification reset link",
	"admin.totp_reset_email_sent":               "Emailed a two-step verification reset link",
	"admin.totp_reset_issued":                   "Made a two-step verification reset link",
	"admin.user_created":                        "Created a user",
	"admin.user_deleted":                        "Deleted a user",
	"admin.user_share_links_revoked":            "Turned off someone's share links",
	"admin.user_suspended":                      "Suspended a user",
	"admin.user_unsuspended":                    "Let a suspended user back in",
	"admin.web_push_disabled":                   "Turned off Web Push notifications",
	"admin.web_push_enabled":                    "Turned on Web Push notifications",
	"admin.workspace_storage_threshold_updated": "Changed someone's storage warning",
	"admin.workspace_storage_updated":           "Changed where someone's files are stored",

	// Sign-in and account security.
	"auth.app_password_created":                      "Created an app password",
	"auth.app_password_renamed":                      "Renamed an app password",
	"auth.app_password_revoked":                      "Revoked an app password",
	"auth.app_passwords_revoked_master_key_loss":     "App passwords revoked after master key recovery",
	"auth.app_passwords_revoked_master_key_rotation": "App passwords revoked after a master key change",
	"auth.drive_device_wipe_queued":                  "Queued a remote wipe for an Outpost Drive device",
	"auth.invite_accepted":                           "Accepted an invite",
	"auth.login":                                     "Signed in",
	"auth.login_blocked":                             "Sign-in blocked",
	"auth.login_failed":                              "Sign-in failed",
	"auth.login_rate_limited":                        "Too many sign-in attempts",
	"auth.logout":                                    "Signed out",
	"auth.mfa_failed":                                "Wrong verification code",
	"auth.mobile_pairing_created":                    "Created a mobile pairing code",
	"auth.mobile_pairing_redeemed":                   "Paired a mobile device",
	"auth.oauth_family_revoked":                      "Signed out an app",
	"auth.oauth_refresh_reused":                      "Stopped a reused app sign-in",
	"auth.oidc_admin_synced":                         "Admin role updated by single sign-on",
	"auth.oidc_linked":                               "Linked a single sign-on account",
	"auth.oidc_provisioned":                          "Joined through single sign-on",
	"auth.oidc_unlinked":                             "Unlinked a single sign-on account",
	"auth.password_changed":                          "Changed their password",
	"auth.password_reset":                            "Reset their password with a link",
	"auth.password_reset_requested":                  "Requested a password reset",
	"auth.recovery_code_used":                        "Used a recovery code",
	"auth.session_revoked":                           "Signed out a device",
	"auth.setup":                                     "Set up the server",
	"auth.step_up":                                   "Confirmed it was them",
	"auth.step_up_failed":                            "Could not confirm it was them",
	"auth.totp_disabled":                             "Turned off two-step verification",
	"auth.totp_enabled":                              "Turned on two-step verification",
	"auth.totp_recovery_regenerated":                 "Made new recovery codes",
	"auth.totp_reset":                                "Reset two-step verification with a link",
	"auth.totp_reset_master_key_loss":                "Two-step verification reset after master key recovery",
	"auth.user_registered":                           "Signed up",

	// Backups.
	"backup.created":  "Made a backup",
	"backup.restored": "Restored a backup",

	// Command line on the server.
	"cli.break_glass_disable_totp":   "Turned off two-step verification from the command line",
	"cli.break_glass_enable_hybrid":  "Turned password sign-in back on from the command line",
	"cli.break_glass_reset_password": "Reset a password from the command line",
	"cli.keys_reset_unreadable":      "Cleared secrets the master key could not read",
	"cli.keys_rotate":                "Changed the master key",
	"cli.search_reindex":             "Rebuilt search from the command line",

	// AI assistants (MCP).
	"mcp.auth_rate_limited":                  "Too many AI assistant sign-in attempts",
	"mcp.client_registered":                  "Registered an AI assistant client",
	"mcp.connection_created":                 "Connected an AI assistant",
	"mcp.connection_renamed":                 "Renamed an AI assistant connection",
	"mcp.connection_revoked":                 "Revoked an AI assistant connection",
	"mcp.connection_updated":                 "Changed AI assistant permissions",
	"mcp.disabled":                           "Turned off AI assistants (MCP)",
	"mcp.enabled":                            "Turned on AI assistants (MCP)",
	"mcp.outbox_approved":                    "Approved an AI-staged email",
	"mcp.outbox_discarded":                   "Discarded an AI-staged email",
	"mcp.outbox_edited":                      "Opened an AI-staged email as a draft",
	"mcp.outbox_queued":                      "AI assistant staged an email for approval",
	"mcp.token_created":                      "Created an MCP access token",
	"mcp.token_renamed":                      "Renamed an MCP access token",
	"mcp.token_revoked":                      "Revoked an MCP access token",
	"mcp.token_updated":                      "Changed MCP access token permissions",
	"mcp.tokens_revoked_master_key_loss":     "MCP access tokens revoked after master key recovery",
	"mcp.tokens_revoked_master_key_rotation": "MCP access tokens revoked after a master key change",

	// Share links.
	"share.created": "Made a share link",
	"share.revoked": "Turned off a share link",
	"share.updated": "Changed a share link",
}

// Label is the plain-English label for an audit action code. A code with no
// entry reads as its words, so an old or unknown code still shows.
func Label(code string) string {
	if label, ok := labels[code]; ok {
		return label
	}
	words := code
	if _, rest, ok := strings.Cut(code, "."); ok && rest != "" {
		words = rest
	}
	words = strings.TrimSpace(strings.NewReplacer("_", " ", ".", " ").Replace(words))
	if words == "" {
		return code
	}
	return strings.ToUpper(words[:1]) + words[1:]
}

// Known reports whether code has a written label.
func Known(code string) bool {
	_, ok := labels[code]
	return ok
}
