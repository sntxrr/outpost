package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/search"
)

const (
	maxMailExcerptBytes     = 1024
	maxMailHeaderBytes      = 1024
	maxMailDraftPreviewSize = 4096
	mailAccountsFetchLimit  = 200
	mailDraftsFetchLimit    = 200
	mailOutboxFetchLimit    = 200

	mailSendNonPollingGuidance = "Staged in Mail Outbox (status=pending_approval) for human review. Tell the User to review and approve, edit, or discard this email in Outpost Mail Outbox. Do NOT poll list_mail_outbox in a loop waiting for approval."
)

func init() {
	registerToolSet(registerMailTools)
}

func registerMailTools(r *ToolRegistrar) {
	deps := r.Deps()

	readAnnotations := func(title string) *sdkmcp.ToolAnnotations {
		return &sdkmcp.ToolAnnotations{
			Title:           title,
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		}
	}

	// 1. list_mail_accounts (Read)
	AddTool(r, ToolSpec{
		Name: "list_mail_accounts",
		App:  "mail",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_mail_accounts",
		Title:       "List Mail Accounts",
		Description: "List connected Mail Accounts in the Workspace together with each account's synced folders (including folder roles and counts) and Sending Identities (including which identities are allowed for send_email/reply_email under this connection).",
		Annotations: readAnnotations("List Mail Accounts"),
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, _ ListMailAccountsInput) (*sdkmcp.CallToolResult, ListMailAccountsOutput, error) {
		return handleListMailAccounts(ctx, deps)
	})

	// 2. list_mail_conversations (Read)
	AddTool(r, ToolSpec{
		Name: "list_mail_conversations",
		App:  "mail",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_mail_conversations",
		Title:       "List Mail Conversations",
		Description: "List Mail conversations in a folder (folder_id) or unified view (all_inboxes, flagged, drafts, sent, all_mail, snoozed), newest first with cursor pagination. External subjects, senders, and snippets are wrapped as untrusted content.",
		Annotations: readAnnotations("List Mail Conversations"),
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListMailConversationsInput) (*sdkmcp.CallToolResult, ListMailConversationsOutput, error) {
		return handleListMailConversations(ctx, deps, in)
	})

	// 3. get_mail_conversation (Read)
	AddTool(r, ToolSpec{
		Name: "get_mail_conversation",
		App:  "mail",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_mail_conversation",
		Title:       "Get Mail Conversation",
		Description: "Get a Mail conversation (thr_...) with its deduplicated messages and linked drafts. Messages whose only copies are in Trash or Spam are omitted unless include_trash is true. External email fields are wrapped as untrusted content.",
		Annotations: readAnnotations("Get Mail Conversation"),
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetMailConversationInput) (*sdkmcp.CallToolResult, GetMailConversationOutput, error) {
		return handleGetMailConversation(ctx, deps, in)
	})

	// 4. get_mail_message (Read)
	AddTool(r, ToolSpec{
		Name: "get_mail_message",
		App:  "mail",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_mail_message",
		Title:       "Get Mail Message",
		Description: "Get a single Mail message (msg_...) returning its plain-text body (or server-stripped plain text extracted from HTML) wrapped as untrusted content, wrapped headers, and attachment metadata only (never attachment bytes or raw HTML). Supports byte-offset chunking via offset and max_bytes.",
		Annotations: readAnnotations("Get Mail Message"),
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetMailMessageInput) (*sdkmcp.CallToolResult, GetMailMessageOutput, error) {
		return handleGetMailMessage(ctx, deps, in)
	})

	// 5. list_mail_drafts (Read)
	AddTool(r, ToolSpec{
		Name: "list_mail_drafts",
		App:  "mail",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_mail_drafts",
		Title:       "List Mail Drafts",
		Description: "List saved Mail drafts in the Workspace (optionally filtered to one Mail Account), most recently updated first, including each draft's ETag and attachment metadata.",
		Annotations: readAnnotations("List Mail Drafts"),
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListMailDraftsInput) (*sdkmcp.CallToolResult, ListMailDraftsOutput, error) {
		return handleListMailDrafts(ctx, deps, in)
	})

	// 6. list_mail_outbox (Read)
	AddTool(r, ToolSpec{
		Name: "list_mail_outbox",
		App:  "mail",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_mail_outbox",
		Title:       "List Mail Outbox",
		Description: "Inspect Mail Outbox entries (including pending_approval, queued, sending, sent, and failed items) with recipient previews, attachment metadata, first-time-recipient warnings, and source attribution. Do not call this tool in a polling loop after send_email or reply_email.",
		Annotations: readAnnotations("List Mail Outbox"),
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListMailOutboxInput) (*sdkmcp.CallToolResult, ListMailOutboxOutput, error) {
		return handleListMailOutbox(ctx, deps, in)
	})

	// 7. create_mail_draft (Write)
	AddTool(r, ToolSpec{
		Name: "create_mail_draft",
		App:  "mail",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_mail_draft",
		Title:       "Create Mail Draft",
		Description: "Create a new Mail draft (drf_...) for a Mail Account. Does not send email or stage Outbox delivery.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Mail Draft",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateMailDraftInput) (*sdkmcp.CallToolResult, MailDraftOutput, error) {
		return handleCreateMailDraft(ctx, deps, in)
	})

	// 8. update_mail_draft (Write)
	AddTool(r, ToolSpec{
		Name: "update_mail_draft",
		App:  "mail",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "update_mail_draft",
		Title:       "Update Mail Draft",
		Description: "Update an existing Mail draft (drf_...). Requires the draft's current etag for optimistic concurrency; omitted optional fields preserve their existing values. On an HTML draft, pass body_html to preserve formatting or explicitly set plain_text=true to convert to plain text.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Update Mail Draft",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in UpdateMailDraftInput) (*sdkmcp.CallToolResult, MailDraftOutput, error) {
		return handleUpdateMailDraft(ctx, deps, in)
	})

	// 9. triage_mail (Write)
	AddTool(r, ToolSpec{
		Name: "triage_mail",
		App:  "mail",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "triage_mail",
		Title:       "Triage Mail",
		Description: "Organize Mail messages or conversations with non-destructive triage actions: archive, move (to custom/inbox/archive folders only; role folders trash, snoozed, drafts, sent, and spam are rejected), mark_read, mark_unread, flag, unflag, pin, unpin, not_spam, snooze (requires future RFC 3339 wake_at), and unsnooze.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Triage Mail",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in TriageMailInput) (*sdkmcp.CallToolResult, TriageMailOutput, error) {
		return handleTriageMail(ctx, deps, in)
	})

	// 10. trash_mail (Delete)
	AddTool(r, ToolSpec{
		Name: "trash_mail",
		App:  "mail",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "trash_mail",
		Title:       "Trash Mail",
		Description: "Move Mail messages or conversations to Trash (soft delete only; permanent deletion/purge is never performed over MCP).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Trash Mail",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in MailTargetInput) (*sdkmcp.CallToolResult, MailActionOutput, error) {
		return handleDeleteActionMail(ctx, deps, mail.ActionTrash, in)
	})

	// 11. mark_mail_spam (Delete)
	AddTool(r, ToolSpec{
		Name: "mark_mail_spam",
		App:  "mail",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "mark_mail_spam",
		Title:       "Mark Mail as Spam",
		Description: "Move Mail messages or conversations to Spam.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Mark Mail as Spam",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in MailTargetInput) (*sdkmcp.CallToolResult, MailActionOutput, error) {
		return handleDeleteActionMail(ctx, deps, mail.ActionSpam, in)
	})

	// 12. send_email (Send)
	AddTool(r, ToolSpec{
		Name: "send_email",
		App:  "mail",
		Tier: "send",
	}, &sdkmcp.Tool{
		Name:        "send_email",
		Title:       "Stage Outbound Email for Approval",
		Description: "Stage an outbound email in the User's Mail Outbox with status pending_approval for explicit browser approval before SMTP delivery. Subject to Mail: Send permission, optional Sending Identity allowlist, and a 25-item pending_approval queue cap. Supports optional idempotency_key for safe retries. After staging, tell the User to review and approve it in Outpost Mail Outbox and STOP — do NOT poll list_mail_outbox in a loop waiting for approval.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Stage Outbound Email for Approval",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in SendEmailInput) (*sdkmcp.CallToolResult, StageEmailOutput, error) {
		return handleSendEmail(ctx, deps, in)
	})

	// 13. reply_email (Send)
	AddTool(r, ToolSpec{
		Name: "reply_email",
		App:  "mail",
		Tier: "send",
	}, &sdkmcp.Tool{
		Name:        "reply_email",
		Title:       "Stage Threaded Email Reply for Approval",
		Description: "Stage a threaded reply to an existing Mail message (msg_...) in the User's Mail Outbox with status pending_approval for explicit browser approval before SMTP delivery. Automatically sets In-Reply-To, References, conversation threading, and default recipients/subject when omitted. Subject to Mail: Send permission, optional Sending Identity allowlist, and a 25-item pending_approval queue cap. Supports optional idempotency_key for safe retries. After staging, tell the User to review and approve it in Outpost Mail Outbox and STOP — do NOT poll list_mail_outbox in a loop waiting for approval.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Stage Threaded Email Reply for Approval",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(true),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ReplyEmailInput) (*sdkmcp.CallToolResult, StageEmailOutput, error) {
		return handleReplyEmail(ctx, deps, in)
	})
}

// --- Input & Output types ---

// ListMailAccountsInput has no required arguments.
type ListMailAccountsInput struct{}

// MailFolderItem describes one synced folder on a Mail Account.
type MailFolderItem struct {
	ID          string `json:"id"`
	AccountID   string `json:"account_id"`
	DisplayName string `json:"display_name"`
	IMAPName    string `json:"imap_name"`
	Role        string `json:"role,omitempty"`
	ParentID    string `json:"parent_id,omitempty"`
	Selectable  bool   `json:"selectable"`
	UnreadCount int64  `json:"unread_count"`
	TotalCount  int64  `json:"total_count"`
}

// MailIdentityItem describes one Sending Identity on a Mail Account.
type MailIdentityItem struct {
	ID             string `json:"id"`
	AccountID      string `json:"account_id"`
	Email          string `json:"email"`
	DisplayName    string `json:"display_name,omitempty"`
	ReplyTo        string `json:"reply_to,omitempty"`
	IsPrimary      bool   `json:"is_primary"`
	AllowedForSend bool   `json:"allowed_for_send"`
}

// MailAccountItem describes one connected Mail Account with its folders and Sending Identities.
type MailAccountItem struct {
	ID                string             `json:"id"`
	Name              string             `json:"name"`
	Email             string             `json:"email"`
	Provider          string             `json:"provider"`
	Protocol          string             `json:"protocol"`
	HasSMTP           bool               `json:"has_smtp"`
	PlainTextDefault  bool               `json:"plain_text_default"`
	State             string             `json:"state"`
	LastSyncedAt      string             `json:"last_synced_at,omitempty"`
	Folders           []MailFolderItem   `json:"folders"`
	SendingIdentities []MailIdentityItem `json:"sending_identities"`
}

// ListMailAccountsOutput is the structured response for list_mail_accounts.
type ListMailAccountsOutput struct {
	Accounts []MailAccountItem `json:"accounts"`
}

// ListMailConversationsInput defines arguments for list_mail_conversations.
type ListMailConversationsInput struct {
	AccountID string `json:"account_id,omitempty" jsonschema:"Optional Mail Account ID (mac_...) to filter conversations."`
	FolderID  string `json:"folder_id,omitempty" jsonschema:"Optional Mail folder ID (mfl_...) to list. When set, view is ignored."`
	View      string `json:"view,omitempty" jsonschema:"Optional unified view when folder_id is omitted: all_inboxes (default), flagged, drafts, sent, all_mail, or snoozed."`
	Limit     int    `json:"limit,omitempty" jsonschema:"Maximum conversations to return (default 25, max 50)."`
	Cursor    string `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous page."`
}

// MailConversationSummaryItem is one conversation row with untrusted email fields wrapped.
type MailConversationSummaryItem struct {
	ID              string          `json:"id"`
	AccountID       string          `json:"account_id"`
	Subject         UntrustedText   `json:"subject"`
	Snippet         *UntrustedText  `json:"snippet,omitempty"`
	From            *UntrustedText  `json:"from,omitempty"`
	Participants    []UntrustedText `json:"participants"`
	MessageCount    int64           `json:"message_count"`
	UnreadCount     int64           `json:"unread_count"`
	IsRead          bool            `json:"is_read"`
	IsFlagged       bool            `json:"is_flagged"`
	IsPinned        bool            `json:"is_pinned"`
	HasAttachments  bool            `json:"has_attachments"`
	LatestAt        string          `json:"latest_at"`
	LatestMessageID string          `json:"latest_message_id"`
	SnoozedUntil    string          `json:"snoozed_until,omitempty"`
	HasDraft        bool            `json:"has_draft,omitempty"`
	DraftID         string          `json:"draft_id,omitempty"`
	DraftSnippet    *UntrustedText  `json:"draft_snippet,omitempty"`
}

// ListMailConversationsOutput is the structured response for list_mail_conversations.
type ListMailConversationsOutput struct {
	Conversations []MailConversationSummaryItem `json:"conversations"`
	PageMeta
	TruncationMeta
}

// TrimToBudget trims trailing conversations until ListMailConversationsOutput fits within budget.
func (o *ListMailConversationsOutput) TrimToBudget(budget int) bool {
	if o == nil {
		return false
	}
	return trimBudgetLoop(o, budget, &o.TruncationMeta, func() {
		o.HasMore = true
		o.NextCursor = ""
	}, func() bool {
		if len(o.Conversations) == 0 {
			return false
		}
		o.Conversations = o.Conversations[:len(o.Conversations)-1]
		return true
	})
}

// GetMailConversationInput defines arguments for get_mail_conversation.
type GetMailConversationInput struct {
	ConversationID string `json:"conversation_id" jsonschema:"Mail conversation ID (thr_...)."`
	IncludeTrash   bool   `json:"include_trash,omitempty" jsonschema:"Include messages whose only copies are in Trash or Spam (default false)."`
}

// MailConversationMessageItem is one message entry inside get_mail_conversation.
type MailConversationMessageItem struct {
	ID             string          `json:"id"`
	AccountID      string          `json:"account_id"`
	FolderID       string          `json:"folder_id"`
	ThreadID       string          `json:"thread_id"`
	CopyIDs        []string        `json:"copy_ids"`
	Subject        UntrustedText   `json:"subject"`
	From           *UntrustedText  `json:"from,omitempty"`
	To             []UntrustedText `json:"to"`
	Snippet        *UntrustedText  `json:"snippet,omitempty"`
	SentAt         string          `json:"sent_at,omitempty"`
	ReceivedAt     string          `json:"received_at"`
	IsRead         bool            `json:"is_read"`
	IsFlagged      bool            `json:"is_flagged"`
	IsPinned       bool            `json:"is_pinned"`
	IsAnswered     bool            `json:"is_answered"`
	HasAttachments bool            `json:"has_attachments"`
	HasHTML        bool            `json:"has_html"`
	SizeBytes      int64           `json:"size_bytes"`
	ETag           string          `json:"etag"`
}

// MailThreadDraftItem describes a thread-linked draft in get_mail_conversation.
type MailThreadDraftItem struct {
	ID         string          `json:"id"`
	Kind       string          `json:"kind"`
	SourceKind string          `json:"source_kind,omitempty"`
	To         []UntrustedText `json:"to"`
	Cc         []UntrustedText `json:"cc"`
	Subject    UntrustedText   `json:"subject"`
	Snippet    *UntrustedText  `json:"snippet,omitempty"`
	UpdatedAt  string          `json:"updated_at"`
}

// GetMailConversationOutput is the structured response for get_mail_conversation.
type GetMailConversationOutput struct {
	ID        string                        `json:"id"`
	AccountID string                        `json:"account_id"`
	Subject   UntrustedText                 `json:"subject"`
	Messages  []MailConversationMessageItem `json:"messages"`
	Drafts    []MailThreadDraftItem         `json:"drafts"`
	TruncationMeta
}

// TrimToBudget trims oldest trailing messages until GetMailConversationOutput fits within budget.
func (o *GetMailConversationOutput) TrimToBudget(budget int) bool {
	if o == nil {
		return false
	}
	return trimBudgetLoop(o, budget, &o.TruncationMeta, nil, func() bool {
		if len(o.Messages) > 0 {
			o.Messages = o.Messages[:len(o.Messages)-1]
			return true
		}
		if len(o.Drafts) > 0 {
			o.Drafts = o.Drafts[:len(o.Drafts)-1]
			return true
		}
		return false
	})
}

// GetMailMessageInput defines arguments for get_mail_message.
type GetMailMessageInput struct {
	MessageID string `json:"message_id" jsonschema:"Mail message ID (msg_...)."`
	Offset    int    `json:"offset,omitempty" jsonschema:"Optional UTF-8 byte offset into the message body text (default 0)."`
	MaxBytes  int    `json:"max_bytes,omitempty" jsonschema:"Maximum body bytes to return (default 65536, max 262144)."`
}

// MailAttachmentItem exposes attachment metadata only (never bytes or URLs).
type MailAttachmentItem struct {
	ID          string        `json:"id,omitempty"`
	PartID      string        `json:"part_id,omitempty"`
	Filename    UntrustedText `json:"filename"`
	ContentType string        `json:"content_type"`
	SizeBytes   int64         `json:"size_bytes"`
	Inline      bool          `json:"inline"`
}

// GetMailMessageOutput is the structured response for get_mail_message.
type GetMailMessageOutput struct {
	ID             string               `json:"id"`
	AccountID      string               `json:"account_id"`
	FolderID       string               `json:"folder_id"`
	ThreadID       string               `json:"thread_id"`
	MessageID      *UntrustedText       `json:"message_id,omitempty"`
	InReplyTo      *UntrustedText       `json:"in_reply_to,omitempty"`
	References     []UntrustedText      `json:"references"`
	Subject        UntrustedText        `json:"subject"`
	From           *UntrustedText       `json:"from,omitempty"`
	FromList       []UntrustedText      `json:"from_list"`
	To             []UntrustedText      `json:"to"`
	Cc             []UntrustedText      `json:"cc"`
	Bcc            []UntrustedText      `json:"bcc"`
	ReplyTo        []UntrustedText      `json:"reply_to"`
	SentAt         string               `json:"sent_at,omitempty"`
	ReceivedAt     string               `json:"received_at"`
	IsRead         bool                 `json:"is_read"`
	IsFlagged      bool                 `json:"is_flagged"`
	IsPinned       bool                 `json:"is_pinned"`
	IsAnswered     bool                 `json:"is_answered"`
	IsDraft        bool                 `json:"is_draft"`
	HasHTML        bool                 `json:"has_html"`
	HasAttachments bool                 `json:"has_attachments"`
	SizeBytes      int64                `json:"size_bytes"`
	BodySource     string               `json:"body_source"`
	Body           UntrustedText        `json:"body"`
	Attachments    []MailAttachmentItem `json:"attachments"`
	ETag           string               `json:"etag"`
	TruncationMeta
}

// ListMailDraftsInput defines arguments for list_mail_drafts.
type ListMailDraftsInput struct {
	AccountID string `json:"account_id,omitempty" jsonschema:"Optional Mail Account ID (mac_...) to filter drafts."`
	Limit     int    `json:"limit,omitempty" jsonschema:"Maximum drafts to return (default 25, max 50)."`
}

// MailDraftItem is the structured view of one Mail draft.
type MailDraftItem struct {
	ID              string               `json:"id"`
	AccountID       string               `json:"account_id"`
	IdentityID      string               `json:"identity_id,omitempty"`
	To              []UntrustedText      `json:"to"`
	Cc              []UntrustedText      `json:"cc"`
	Bcc             []UntrustedText      `json:"bcc"`
	Subject         UntrustedText        `json:"subject"`
	PlainText       bool                 `json:"plain_text"`
	BodyPreview     *UntrustedText       `json:"body_preview,omitempty"`
	SourceMessageID string               `json:"source_message_id,omitempty"`
	SourceKind      string               `json:"source_kind,omitempty"`
	ThreadID        string               `json:"thread_id,omitempty"`
	Attachments     []MailAttachmentItem `json:"attachments"`
	ETag            string               `json:"etag"`
	CreatedAt       string               `json:"created_at"`
	UpdatedAt       string               `json:"updated_at"`
}

// ListMailDraftsOutput is the structured response for list_mail_drafts.
type ListMailDraftsOutput struct {
	Drafts  []MailDraftItem `json:"drafts"`
	HasMore bool            `json:"has_more"`
	TruncationMeta
}

// TrimToBudget trims trailing drafts until ListMailDraftsOutput fits within budget.
func (o *ListMailDraftsOutput) TrimToBudget(budget int) bool {
	if o == nil {
		return false
	}
	return trimBudgetLoop(o, budget, &o.TruncationMeta, func() {
		o.HasMore = true
	}, func() bool {
		if len(o.Drafts) == 0 {
			return false
		}
		o.Drafts = o.Drafts[:len(o.Drafts)-1]
		return true
	})
}

// ListMailOutboxInput defines arguments for list_mail_outbox.
type ListMailOutboxInput struct {
	Status string `json:"status,omitempty" jsonschema:"Optional Outbox status filter: pending_approval, queued, sending, sent, or failed."`
	Limit  int    `json:"limit,omitempty" jsonschema:"Maximum Outbox items to return (default 25, max 50)."`
}

// MailOutboxItem is the structured view of one Mail Outbox entry.
type MailOutboxItem struct {
	ID                     string               `json:"id"`
	AccountID              string               `json:"account_id"`
	DraftID                string               `json:"draft_id,omitempty"`
	MessageID              string               `json:"message_id,omitempty"`
	Status                 string               `json:"status"`
	Subject                UntrustedText        `json:"subject"`
	From                   *UntrustedText       `json:"from,omitempty"`
	To                     []UntrustedText      `json:"to"`
	Cc                     []UntrustedText      `json:"cc"`
	Bcc                    []UntrustedText      `json:"bcc"`
	Recipients             []string             `json:"recipients"`
	BodyPreview            *UntrustedText       `json:"body_preview,omitempty"`
	Attachments            []MailAttachmentItem `json:"attachments"`
	FirstTimeRecipients    []string             `json:"first_time_recipients"`
	HasFirstTimeRecipients bool                 `json:"has_first_time_recipients"`
	MCPSourceKind          string               `json:"mcp_source_kind,omitempty"`
	MCPSourceID            string               `json:"mcp_source_id,omitempty"`
	MCPSourceLabel         string               `json:"mcp_source_label,omitempty"`
	MCPSourceRevoked       bool                 `json:"mcp_source_revoked,omitempty"`
	DeliverAt              string               `json:"deliver_at,omitempty"`
	Scheduled              bool                 `json:"scheduled,omitempty"`
	LastError              *UntrustedText       `json:"last_error,omitempty"`
	ETag                   string               `json:"etag"`
	CreatedAt              string               `json:"created_at"`
	UpdatedAt              string               `json:"updated_at"`
}

// ListMailOutboxOutput is the structured response for list_mail_outbox.
type ListMailOutboxOutput struct {
	Items   []MailOutboxItem `json:"items"`
	HasMore bool             `json:"has_more"`
	TruncationMeta
}

// TrimToBudget trims trailing Outbox entries until ListMailOutboxOutput fits within budget.
func (o *ListMailOutboxOutput) TrimToBudget(budget int) bool {
	if o == nil {
		return false
	}
	return trimBudgetLoop(o, budget, &o.TruncationMeta, func() {
		o.HasMore = true
	}, func() bool {
		if len(o.Items) == 0 {
			return false
		}
		o.Items = o.Items[:len(o.Items)-1]
		return true
	})
}

func trimBudgetLoop(out any, budget int, meta *TruncationMeta, onTrim func(), dropOne func() bool) bool {
	if budget <= 0 || meta == nil {
		return false
	}
	origRaw, err := json.Marshal(out)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		meta.TotalBytes = origBytes
		meta.ReturnedBytes = origBytes
		return true
	}
	meta.Truncated = true
	meta.TotalBytes = origBytes
	if onTrim != nil {
		onTrim()
	}
	for dropOne() {
		raw, err := json.Marshal(out)
		if err != nil {
			return false
		}
		meta.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			if finalRaw, ferr := json.Marshal(out); ferr == nil {
				meta.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
	}
	return false
}

// MailAddressInput represents one recipient email address in write/send tools.
type MailAddressInput struct {
	Name    string `json:"name,omitempty" jsonschema:"Optional display name."`
	Address string `json:"address" jsonschema:"Email address."`
}

// CreateMailDraftInput defines arguments for create_mail_draft.
type CreateMailDraftInput struct {
	AccountID       string             `json:"account_id" jsonschema:"Mail Account ID (mac_...) to draft from."`
	IdentityID      string             `json:"identity_id,omitempty" jsonschema:"Optional Sending Identity ID (sid_...) on account_id."`
	To              []MailAddressInput `json:"to,omitempty" jsonschema:"To recipients."`
	Cc              []MailAddressInput `json:"cc,omitempty" jsonschema:"Cc recipients."`
	Bcc             []MailAddressInput `json:"bcc,omitempty" jsonschema:"Bcc recipients."`
	Subject         string             `json:"subject,omitempty" jsonschema:"Draft subject."`
	BodyText        string             `json:"body_text,omitempty" jsonschema:"Plain-text body."`
	BodyHTML        string             `json:"body_html,omitempty" jsonschema:"Optional HTML body (ignored when plain_text is true)."`
	PlainText       *bool              `json:"plain_text,omitempty" jsonschema:"Optional plain-text mode override."`
	SourceMessageID string             `json:"source_message_id,omitempty" jsonschema:"Optional original message ID (msg_...) for a reply or forward draft."`
	SourceKind      string             `json:"source_kind,omitempty" jsonschema:"Required with source_message_id: reply, reply_all, or forward."`
}

// UpdateMailDraftInput defines arguments for update_mail_draft.
type UpdateMailDraftInput struct {
	DraftID    string             `json:"draft_id" jsonschema:"Draft ID (drf_...) to update."`
	ETag       string             `json:"etag" jsonschema:"Required current ETag of the draft for optimistic concurrency."`
	AccountID  string             `json:"account_id,omitempty" jsonschema:"Optional Mail Account ID (mac_...). Omit to keep current account."`
	IdentityID *string            `json:"identity_id,omitempty" jsonschema:"Optional Sending Identity ID (sid_...). Omit to keep current; pass empty string for account default."`
	To         []MailAddressInput `json:"to,omitempty" jsonschema:"Optional replacement To recipients (omit to keep current; pass [] to clear)."`
	Cc         []MailAddressInput `json:"cc,omitempty" jsonschema:"Optional replacement Cc recipients (omit to keep current; pass [] to clear)."`
	Bcc        []MailAddressInput `json:"bcc,omitempty" jsonschema:"Optional replacement Bcc recipients (omit to keep current; pass [] to clear)."`
	Subject    *string            `json:"subject,omitempty" jsonschema:"Optional replacement subject."`
	BodyText   *string            `json:"body_text,omitempty" jsonschema:"Optional replacement plain-text body."`
	BodyHTML   *string            `json:"body_html,omitempty" jsonschema:"Optional replacement HTML body."`
	PlainText  *bool              `json:"plain_text,omitempty" jsonschema:"Optional plain-text mode override."`
}

// MailDraftOutput is the structured response for create_mail_draft and update_mail_draft.
type MailDraftOutput struct {
	Draft MailDraftItem `json:"draft"`
}

// TriageMailInput defines arguments for triage_mail.
type TriageMailInput struct {
	Action              string   `json:"action" jsonschema:"Triage action: archive, move, mark_read, mark_unread, flag, unflag, pin, unpin, not_spam, snooze, or unsnooze."`
	MessageIDs          []string `json:"message_ids,omitempty" jsonschema:"Message IDs (msg_...) to act on."`
	ConversationIDs     []string `json:"conversation_ids,omitempty" jsonschema:"Conversation IDs (thr_...) to act on."`
	FolderID            string   `json:"folder_id,omitempty" jsonschema:"Optional folder ID (mfl_...) scoping conversation_ids."`
	View                string   `json:"view,omitempty" jsonschema:"Optional unified view scoping conversation_ids when folder_id is omitted."`
	DestinationFolderID string   `json:"destination_folder_id,omitempty" jsonschema:"Required for action=move: target folder ID (mfl_...). Role folders trash, snoozed, drafts, sent, and spam are rejected."`
	WakeAt              string   `json:"wake_at,omitempty" jsonschema:"Required for action=snooze: future RFC 3339 timestamp when snoozed conversations return to Inbox."`
	KeepPosition        bool     `json:"keep_position,omitempty" jsonschema:"Optional for action=unsnooze: restore to original list position instead of top of Inbox."`
}

// MailMovedItem records where a moved message came from.
type MailMovedItem struct {
	MessageID    string `json:"message_id"`
	FromFolderID string `json:"from_folder_id"`
	WasUnread    bool   `json:"was_unread"`
	WasFlagged   bool   `json:"was_flagged,omitempty"`
}

// TriageMailOutput is the structured response for triage_mail.
type TriageMailOutput struct {
	Action     string          `json:"action"`
	MessageIDs []string        `json:"message_ids"`
	Moved      []MailMovedItem `json:"moved"`
	WakeAt     string          `json:"wake_at,omitempty"`
}

// MailTargetInput identifies messages and/or conversations for trash_mail and mark_mail_spam.
type MailTargetInput struct {
	MessageIDs      []string `json:"message_ids,omitempty" jsonschema:"Message IDs (msg_...) to act on."`
	ConversationIDs []string `json:"conversation_ids,omitempty" jsonschema:"Conversation IDs (thr_...) to act on."`
	FolderID        string   `json:"folder_id,omitempty" jsonschema:"Optional folder ID (mfl_...) scoping conversation_ids."`
	View            string   `json:"view,omitempty" jsonschema:"Optional unified view scoping conversation_ids when folder_id is omitted."`
}

// MailActionOutput is the structured response for trash_mail and mark_mail_spam.
type MailActionOutput struct {
	Action     string          `json:"action"`
	MessageIDs []string        `json:"message_ids"`
	Moved      []MailMovedItem `json:"moved"`
}

// SendEmailInput defines arguments for send_email.
type SendEmailInput struct {
	AccountID      string             `json:"account_id,omitempty" jsonschema:"Mail Account ID (mac_...) to send from. Optional when identity_id is provided."`
	IdentityID     string             `json:"identity_id,omitempty" jsonschema:"Optional Sending Identity ID (sid_...) to send as. Must be permitted by this connection's Sending Identity allowlist if configured."`
	To             []MailAddressInput `json:"to,omitempty" jsonschema:"To recipients."`
	Cc             []MailAddressInput `json:"cc,omitempty" jsonschema:"Cc recipients."`
	Bcc            []MailAddressInput `json:"bcc,omitempty" jsonschema:"Bcc recipients."`
	Subject        string             `json:"subject" jsonschema:"Email subject line."`
	BodyText       string             `json:"body_text,omitempty" jsonschema:"Plain-text email body."`
	BodyHTML       string             `json:"body_html,omitempty" jsonschema:"Optional HTML email body (sanitized server-side; ignored when plain_text is true)."`
	PlainText      bool               `json:"plain_text,omitempty" jsonschema:"Force text/plain only (ignores body_html)."`
	IdempotencyKey string             `json:"idempotency_key,omitempty" jsonschema:"Optional retry key (max 256 chars) so retried calls return the existing staged Outbox entry without creating duplicates."`
}

// ReplyEmailInput defines arguments for reply_email.
type ReplyEmailInput struct {
	ReplyToMessageID string             `json:"reply_to_message_id" jsonschema:"Original message ID (msg_...) to reply to."`
	ReplyAll         bool               `json:"reply_all,omitempty" jsonschema:"Reply to all recipients instead of only the sender (default false)."`
	IncludeQuote     bool               `json:"include_quote,omitempty" jsonschema:"Include quoted original message in HTML replies (default false)."`
	AccountID        string             `json:"account_id,omitempty" jsonschema:"Optional Mail Account ID (mac_...). Defaults to the original message's account."`
	IdentityID       string             `json:"identity_id,omitempty" jsonschema:"Optional Sending Identity ID (sid_...). Must be permitted by this connection's Sending Identity allowlist if configured."`
	To               []MailAddressInput `json:"to,omitempty" jsonschema:"Optional To recipients override (leave empty to derive from the original message)."`
	Cc               []MailAddressInput `json:"cc,omitempty" jsonschema:"Optional Cc recipients override."`
	Bcc              []MailAddressInput `json:"bcc,omitempty" jsonschema:"Optional Bcc recipients."`
	Subject          string             `json:"subject,omitempty" jsonschema:"Optional subject override (defaults to 'Re: <original subject>')."`
	BodyText         string             `json:"body_text,omitempty" jsonschema:"Plain-text reply body."`
	BodyHTML         string             `json:"body_html,omitempty" jsonschema:"Optional HTML reply body (sanitized server-side; ignored when plain_text is true)."`
	PlainText        bool               `json:"plain_text,omitempty" jsonschema:"Force text/plain only (ignores body_html and include_quote)."`
	IdempotencyKey   string             `json:"idempotency_key,omitempty" jsonschema:"Optional retry key (max 256 chars) so retried calls return the existing staged Outbox entry without creating duplicates."`
}

// StageEmailOutput is the structured response for send_email and reply_email.
type StageEmailOutput struct {
	OutboxID               string          `json:"outbox_id"`
	Status                 string          `json:"status"`
	Created                bool            `json:"created"`
	AccountID              string          `json:"account_id"`
	MessageID              string          `json:"message_id,omitempty"`
	Subject                UntrustedText   `json:"subject"`
	From                   *UntrustedText  `json:"from,omitempty"`
	To                     []UntrustedText `json:"to"`
	Cc                     []UntrustedText `json:"cc"`
	Bcc                    []UntrustedText `json:"bcc"`
	Recipients             []string        `json:"recipients"`
	FirstTimeRecipients    []string        `json:"first_time_recipients"`
	HasFirstTimeRecipients bool            `json:"has_first_time_recipients"`
	MCPSourceKind          string          `json:"mcp_source_kind,omitempty"`
	MCPSourceLabel         string          `json:"mcp_source_label,omitempty"`
	ETag                   string          `json:"etag"`
	CreatedAt              string          `json:"created_at"`
	Guidance               string          `json:"guidance"`
}

// --- Tool Handlers ---

func requireMailSvc(deps Dependencies) (*mail.Service, error) {
	if deps.Mail == nil || deps.Mail() == nil {
		return nil, search.ErrServiceUnavailable
	}
	return deps.Mail(), nil
}

func handleListMailAccounts(ctx context.Context, deps Dependencies) (*sdkmcp.CallToolResult, ListMailAccountsOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, ListMailAccountsOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Read {
		return nil, ListMailAccountsOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, ListMailAccountsOutput{}, err
	}

	var allAccounts []mail.MailAccountResource
	after := ""
	for range 20 {
		page, err := mailSvc.ListAccounts(ctx, principal.WorkspaceID, after, mailAccountsFetchLimit)
		if err != nil {
			return nil, ListMailAccountsOutput{}, mapMailToolError(err)
		}
		allAccounts = append(allAccounts, page.Items...)
		if !page.HasMore || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		after = *page.NextCursor
	}

	folders, err := mailSvc.ListFolders(ctx, principal.WorkspaceID, "")
	if err != nil {
		return nil, ListMailAccountsOutput{}, mapMailToolError(err)
	}
	identities, err := mailSvc.ListIdentities(ctx, principal.WorkspaceID)
	if err != nil {
		return nil, ListMailAccountsOutput{}, mapMailToolError(err)
	}

	foldersByAcct := make(map[string][]MailFolderItem, len(allAccounts))
	for _, f := range folders {
		foldersByAcct[f.AccountID] = append(foldersByAcct[f.AccountID], MailFolderItem{
			ID:          f.ID,
			AccountID:   f.AccountID,
			DisplayName: f.DisplayName,
			IMAPName:    f.IMAPName,
			Role:        f.Role,
			ParentID:    f.ParentID,
			Selectable:  f.Selectable,
			UnreadCount: f.UnreadCount,
			TotalCount:  f.TotalCount,
		})
	}

	hasSMTPByAcct := make(map[string]bool, len(allAccounts))
	for _, acct := range allAccounts {
		hasSMTPByAcct[acct.ID] = acct.HasSMTP
	}

	identsByAcct := make(map[string][]MailIdentityItem, len(allAccounts))
	for _, ident := range identities {
		allowedForSend := grant.Effective.Mail.Send &&
			hasSMTPByAcct[ident.AccountID] &&
			(len(grant.AllowedIdentityIDs) == 0 || slices.Contains(grant.AllowedIdentityIDs, ident.ID))
		identsByAcct[ident.AccountID] = append(identsByAcct[ident.AccountID], MailIdentityItem{
			ID:             ident.ID,
			AccountID:      ident.AccountID,
			Email:          ident.Email,
			DisplayName:    ident.DisplayName,
			ReplyTo:        ident.ReplyTo,
			IsPrimary:      ident.IsPrimary,
			AllowedForSend: allowedForSend,
		})
	}

	items := make([]MailAccountItem, 0, len(allAccounts))
	for _, acct := range allAccounts {
		acctFolders := foldersByAcct[acct.ID]
		if acctFolders == nil {
			acctFolders = []MailFolderItem{}
		}
		acctIdents := identsByAcct[acct.ID]
		if acctIdents == nil {
			acctIdents = []MailIdentityItem{}
		}
		items = append(items, MailAccountItem{
			ID:                acct.ID,
			Name:              acct.Name,
			Email:             acct.Email,
			Provider:          acct.Provider,
			Protocol:          acct.Protocol,
			HasSMTP:           acct.HasSMTP,
			PlainTextDefault:  acct.PlainTextDefault,
			State:             acct.State,
			LastSyncedAt:      acct.LastSyncedAt,
			Folders:           acctFolders,
			SendingIdentities: acctIdents,
		})
	}

	return nil, ListMailAccountsOutput{Accounts: items}, nil
}

func handleListMailConversations(ctx context.Context, deps Dependencies, in ListMailConversationsInput) (*sdkmcp.CallToolResult, ListMailConversationsOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, ListMailConversationsOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Read {
		return nil, ListMailConversationsOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, ListMailConversationsOutput{}, err
	}

	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListMailConversationsOutput{}, err
	}

	page, err := mailSvc.ListConversations(ctx, principal.WorkspaceID, mail.ListConversationsParams{
		AccountID: strings.TrimSpace(in.AccountID),
		FolderID:  strings.TrimSpace(in.FolderID),
		View:      strings.TrimSpace(in.View),
		Cursor:    strings.TrimSpace(in.Cursor),
		Limit:     limit,
	})
	if err != nil {
		return nil, ListMailConversationsOutput{}, mapMailToolError(err)
	}

	items := make([]MailConversationSummaryItem, 0, len(page.Items))
	for _, c := range page.Items {
		subj, _ := TruncateTextUTF8(c.Subject, maxMailHeaderBytes)
		item := MailConversationSummaryItem{
			ID:              c.ID,
			AccountID:       c.AccountID,
			Subject:         WrapUntrustedText("email_subject", subj),
			From:            wrapMailAddressPtr(c.From),
			Participants:    wrapMailAddressList(c.Participants),
			MessageCount:    c.MessageCount,
			UnreadCount:     c.UnreadCount,
			IsRead:          c.IsRead,
			IsFlagged:       c.IsFlagged,
			IsPinned:        c.IsPinned,
			HasAttachments:  c.HasAttachments,
			LatestAt:        c.LatestAt,
			LatestMessageID: c.LatestID,
			SnoozedUntil:    c.SnoozedUntil,
			HasDraft:        c.HasDraft,
			DraftID:         c.DraftID,
		}
		if c.Snippet != "" {
			ex, _ := TruncateTextUTF8(c.Snippet, maxMailExcerptBytes)
			wrapped := WrapUntrustedText("email_excerpt", ex)
			item.Snippet = &wrapped
		}
		if c.DraftSnippet != "" {
			ex, _ := TruncateTextUTF8(c.DraftSnippet, maxMailExcerptBytes)
			wrapped := WrapUntrustedText("email_excerpt", ex)
			item.DraftSnippet = &wrapped
		}
		items = append(items, item)
	}

	out := ListMailConversationsOutput{
		Conversations: items,
		PageMeta: PageMeta{
			HasMore: page.HasMore,
		},
	}
	if page.NextCursor != nil {
		out.NextCursor = *page.NextCursor
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleGetMailConversation(ctx context.Context, deps Dependencies, in GetMailConversationInput) (*sdkmcp.CallToolResult, GetMailConversationOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, GetMailConversationOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Read {
		return nil, GetMailConversationOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, GetMailConversationOutput{}, err
	}

	convID := strings.TrimSpace(in.ConversationID)
	if convID == "" {
		return nil, GetMailConversationOutput{}, NewToolInputError("conversation_id is required")
	}

	conv, err := mailSvc.GetConversation(ctx, principal.WorkspaceID, convID, in.IncludeTrash)
	if err != nil {
		return nil, GetMailConversationOutput{}, mapMailToolError(err)
	}

	msgs := make([]MailConversationMessageItem, 0, len(conv.Messages))
	for _, m := range conv.Messages {
		copyIDs := m.CopyIDs
		if copyIDs == nil {
			copyIDs = []string{}
		}
		subj, _ := TruncateTextUTF8(m.Subject, maxMailHeaderBytes)
		item := MailConversationMessageItem{
			ID:             m.ID,
			AccountID:      m.AccountID,
			FolderID:       m.FolderID,
			ThreadID:       m.ThreadID,
			CopyIDs:        copyIDs,
			Subject:        WrapUntrustedText("email_subject", subj),
			From:           wrapMailAddressPtr(m.From),
			To:             wrapMailAddressList(m.To),
			SentAt:         m.SentAt,
			ReceivedAt:     m.ReceivedAt,
			IsRead:         m.IsRead,
			IsFlagged:      m.IsFlagged,
			IsPinned:       m.IsPinned,
			IsAnswered:     m.IsAnswered,
			HasAttachments: m.HasAttachments,
			HasHTML:        m.HasHTML,
			SizeBytes:      m.SizeBytes,
			ETag:           m.ETag,
		}
		if m.Snippet != "" {
			ex, _ := TruncateTextUTF8(m.Snippet, maxMailExcerptBytes)
			wrapped := WrapUntrustedText("email_excerpt", ex)
			item.Snippet = &wrapped
		}
		msgs = append(msgs, item)
	}

	drafts := make([]MailThreadDraftItem, 0, len(conv.Drafts))
	for _, d := range conv.Drafts {
		subj, _ := TruncateTextUTF8(d.Subject, maxMailHeaderBytes)
		item := MailThreadDraftItem{
			ID:         d.ID,
			Kind:       d.Kind,
			SourceKind: d.SourceKind,
			To:         wrapMailAddressList(d.To),
			Cc:         wrapMailAddressList(d.Cc),
			Subject:    WrapUntrustedText("email_subject", subj),
			UpdatedAt:  d.UpdatedAt,
		}
		if d.Snippet != "" {
			ex, _ := TruncateTextUTF8(d.Snippet, maxMailExcerptBytes)
			wrapped := WrapUntrustedText("email_excerpt", ex)
			item.Snippet = &wrapped
		}
		drafts = append(drafts, item)
	}

	convSubj, _ := TruncateTextUTF8(conv.Subject, maxMailHeaderBytes)
	out := GetMailConversationOutput{
		ID:        conv.ID,
		AccountID: conv.AccountID,
		Subject:   WrapUntrustedText("email_subject", convSubj),
		Messages:  msgs,
		Drafts:    drafts,
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleGetMailMessage(ctx context.Context, deps Dependencies, in GetMailMessageInput) (*sdkmcp.CallToolResult, GetMailMessageOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, GetMailMessageOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Read {
		return nil, GetMailMessageOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, GetMailMessageOutput{}, err
	}

	msgID := strings.TrimSpace(in.MessageID)
	if msgID == "" {
		return nil, GetMailMessageOutput{}, NewToolInputError("message_id is required")
	}
	if in.Offset < 0 {
		return nil, GetMailMessageOutput{}, NewToolInputError("offset must be a non-negative integer")
	}
	if in.MaxBytes < 0 {
		return nil, GetMailMessageOutput{}, NewToolInputError("max_bytes must be a positive integer")
	}

	detail, err := mailSvc.GetMessage(ctx, principal.WorkspaceID, msgID)
	if err != nil {
		return nil, GetMailMessageOutput{}, mapMailToolError(err)
	}

	bodyText := detail.TextBody
	bodySource := "plain_text"
	if strings.TrimSpace(bodyText) == "" && detail.HasHTML {
		if htmlRes, herr := mailSvc.GetMessageHTML(ctx, principal.WorkspaceID, msgID, false); herr == nil {
			if stripped := stripHTMLToText(htmlRes.HTML); stripped != "" {
				bodyText = stripped
				bodySource = "html_stripped"
			}
		}
	}
	if strings.TrimSpace(bodyText) == "" {
		bodySource = "empty"
	}

	chunk, truncMeta := SliceTextUTF8(bodyText, in.Offset, in.MaxBytes)

	refs := make([]UntrustedText, 0, len(detail.References))
	for _, r := range detail.References {
		if wrapped := wrapMailHeaderPtr(r); wrapped != nil {
			refs = append(refs, *wrapped)
		}
	}
	atts := make([]MailAttachmentItem, 0, len(detail.Attachments))
	for _, a := range detail.Attachments {
		atts = append(atts, MailAttachmentItem{
			ID:          a.ID,
			PartID:      a.PartID,
			Filename:    wrapMailHeaderText(a.Filename),
			ContentType: a.ContentType,
			SizeBytes:   a.SizeBytes,
			Inline:      a.Inline,
		})
	}

	subj, _ := TruncateTextUTF8(detail.Subject, maxMailHeaderBytes)
	out := GetMailMessageOutput{
		ID:             detail.ID,
		AccountID:      detail.AccountID,
		FolderID:       detail.FolderID,
		ThreadID:       detail.ThreadID,
		MessageID:      wrapMailHeaderPtr(detail.MessageID),
		InReplyTo:      wrapMailHeaderPtr(detail.InReplyTo),
		References:     refs,
		Subject:        WrapUntrustedText("email_subject", subj),
		From:           wrapMailAddressPtr(detail.From),
		FromList:       wrapMailAddressList(detail.FromList),
		To:             wrapMailAddressList(detail.To),
		Cc:             wrapMailAddressList(detail.Cc),
		Bcc:            wrapMailAddressList(detail.Bcc),
		ReplyTo:        wrapMailAddressList(detail.ReplyTo),
		SentAt:         detail.SentAt,
		ReceivedAt:     detail.ReceivedAt,
		IsRead:         detail.IsRead,
		IsFlagged:      detail.IsFlagged,
		IsPinned:       detail.IsPinned,
		IsAnswered:     detail.IsAnswered,
		IsDraft:        detail.IsDraft,
		HasHTML:        detail.HasHTML,
		HasAttachments: detail.HasAttachments,
		SizeBytes:      detail.SizeBytes,
		BodySource:     bodySource,
		Body:           WrapUntrustedText("email_body", chunk),
		Attachments:    atts,
		ETag:           detail.ETag,
		TruncationMeta: truncMeta,
	}
	return nil, out, nil
}

func handleListMailDrafts(ctx context.Context, deps Dependencies, in ListMailDraftsInput) (*sdkmcp.CallToolResult, ListMailDraftsOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, ListMailDraftsOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Read {
		return nil, ListMailDraftsOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, ListMailDraftsOutput{}, err
	}

	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListMailDraftsOutput{}, err
	}
	accountID := strings.TrimSpace(in.AccountID)
	if accountID != "" {
		if _, err := mailSvc.GetAccount(ctx, principal.WorkspaceID, accountID); err != nil {
			return nil, ListMailDraftsOutput{}, mapMailToolError(err)
		}
	}

	fetchLimit := limit + 1
	if accountID != "" {
		fetchLimit = mailDraftsFetchLimit
	}
	rawDrafts, err := mailSvc.ListDrafts(ctx, principal.WorkspaceID, fetchLimit)
	if err != nil {
		return nil, ListMailDraftsOutput{}, mapMailToolError(err)
	}

	filtered := make([]MailDraftItem, 0, min(len(rawDrafts), limit))
	hasMore := false
	for _, d := range rawDrafts {
		if accountID != "" && d.AccountID != accountID {
			continue
		}
		if len(filtered) >= limit {
			hasMore = true
			break
		}
		filtered = append(filtered, shapeMailDraftItem(d))
	}
	if !hasMore && accountID != "" && len(rawDrafts) >= mailDraftsFetchLimit {
		hasMore = true
	}

	out := ListMailDraftsOutput{
		Drafts:  filtered,
		HasMore: hasMore,
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleListMailOutbox(ctx context.Context, deps Dependencies, in ListMailOutboxInput) (*sdkmcp.CallToolResult, ListMailOutboxOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, ListMailOutboxOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Read {
		return nil, ListMailOutboxOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, ListMailOutboxOutput{}, err
	}

	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListMailOutboxOutput{}, err
	}
	statusFilter := strings.TrimSpace(in.Status)
	if statusFilter != "" {
		switch statusFilter {
		case mail.OutboxPendingApproval, mail.OutboxQueued, mail.OutboxSending, mail.OutboxSent, mail.OutboxFailed:
		default:
			return nil, ListMailOutboxOutput{}, NewToolInputErrorf("invalid status %q; valid statuses are pending_approval, queued, sending, sent, failed", statusFilter)
		}
	}

	entries, err := mailSvc.ListOutbox(ctx, principal.WorkspaceID, mailOutboxFetchLimit)
	if err != nil {
		return nil, ListMailOutboxOutput{}, mapMailToolError(err)
	}

	items := make([]MailOutboxItem, 0, min(len(entries), limit))
	hasMore := false
	for _, e := range entries {
		if statusFilter != "" && e.Status != statusFilter {
			continue
		}
		if len(items) >= limit {
			hasMore = true
			break
		}
		items = append(items, shapeMailOutboxItem(e))
	}
	if !hasMore && statusFilter != "" && len(entries) >= mailOutboxFetchLimit {
		hasMore = true
	}

	out := ListMailOutboxOutput{
		Items:   items,
		HasMore: hasMore,
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleCreateMailDraft(ctx context.Context, deps Dependencies, in CreateMailDraftInput) (*sdkmcp.CallToolResult, MailDraftOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, MailDraftOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Write {
		return nil, MailDraftOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, MailDraftOutput{}, err
	}

	accountID := strings.TrimSpace(in.AccountID)
	if accountID == "" {
		return nil, MailDraftOutput{}, NewToolInputError("account_id is required")
	}
	srcMsgID := strings.TrimSpace(in.SourceMessageID)
	srcKind := strings.TrimSpace(in.SourceKind)
	if (srcMsgID != "") != (srcKind != "") {
		return nil, MailDraftOutput{}, NewToolInputError("source_message_id and source_kind must both be provided together")
	}

	plainText := in.PlainText
	if plainText == nil {
		if strings.TrimSpace(in.BodyHTML) == "" && strings.TrimSpace(in.BodyText) != "" {
			plainText = BoolPtr(true)
		} else if strings.TrimSpace(in.BodyHTML) != "" {
			plainText = BoolPtr(false)
		}
	}

	draft, err := mailSvc.CreateDraft(ctx, principal.WorkspaceID, principal.UserID, mail.DraftParams{
		AccountID:       accountID,
		IdentityID:      strings.TrimSpace(in.IdentityID),
		To:              toMailAddresses(in.To),
		Cc:              toMailAddresses(in.Cc),
		Bcc:             toMailAddresses(in.Bcc),
		Subject:         in.Subject,
		BodyHTML:        in.BodyHTML,
		BodyText:        in.BodyText,
		PlainText:       plainText,
		SourceMessageID: srcMsgID,
		SourceKind:      srcKind,
	})
	if err != nil {
		return nil, MailDraftOutput{}, mapMailToolError(err)
	}
	return nil, MailDraftOutput{Draft: shapeMailDraftItem(draft)}, nil
}

func handleUpdateMailDraft(ctx context.Context, deps Dependencies, in UpdateMailDraftInput) (*sdkmcp.CallToolResult, MailDraftOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, MailDraftOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Write {
		return nil, MailDraftOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, MailDraftOutput{}, err
	}

	draftID := strings.TrimSpace(in.DraftID)
	if draftID == "" {
		return nil, MailDraftOutput{}, NewToolInputError("draft_id is required")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" || etag == "*" || strings.Contains(etag, ",") {
		return nil, MailDraftOutput{}, NewToolInputError("etag is required and must match the draft's current ETag")
	}

	existing, err := mailSvc.GetDraft(ctx, principal.WorkspaceID, draftID)
	if err != nil {
		return nil, MailDraftOutput{}, mapMailToolError(err)
	}

	params := mail.DraftParams{
		AccountID:  existing.AccountID,
		IdentityID: existing.IdentityID,
		To:         existing.To,
		Cc:         existing.Cc,
		Bcc:        existing.Bcc,
		Subject:    existing.Subject,
		BodyHTML:   existing.BodyHTML,
		QuoteHTML:  existing.QuoteHTML,
		BodyText:   existing.BodyText,
	}
	if acctID := strings.TrimSpace(in.AccountID); acctID != "" {
		if acctID != existing.AccountID && in.IdentityID == nil {
			params.IdentityID = ""
		}
		params.AccountID = acctID
	}
	if in.IdentityID != nil {
		params.IdentityID = strings.TrimSpace(*in.IdentityID)
	}
	if in.To != nil {
		params.To = toMailAddresses(in.To)
	}
	if in.Cc != nil {
		params.Cc = toMailAddresses(in.Cc)
	}
	if in.Bcc != nil {
		params.Bcc = toMailAddresses(in.Bcc)
	}
	if in.Subject != nil {
		params.Subject = *in.Subject
	}
	if in.BodyText != nil {
		params.BodyText = *in.BodyText
	}
	if in.BodyHTML != nil {
		params.BodyHTML = *in.BodyHTML
	}
	if in.PlainText != nil {
		params.PlainText = in.PlainText
		if *in.PlainText && in.BodyHTML == nil {
			params.BodyHTML = ""
		}
	} else if in.BodyHTML != nil && strings.TrimSpace(*in.BodyHTML) != "" {
		params.PlainText = BoolPtr(false)
	} else if in.BodyText != nil && (in.BodyHTML == nil || strings.TrimSpace(*in.BodyHTML) == "") {
		if !existing.PlainText {
			return nil, MailDraftOutput{}, NewToolInputError("this draft uses HTML formatting; provide body_html to preserve formatting, or explicitly set plain_text=true to convert it to plain text")
		}
		params.PlainText = BoolPtr(true)
		params.BodyHTML = ""
	}

	updated, err := mailSvc.UpdateDraft(ctx, principal.WorkspaceID, principal.UserID, draftID, etag, params)
	if err != nil {
		return nil, MailDraftOutput{}, mapMailToolError(err)
	}
	return nil, MailDraftOutput{Draft: shapeMailDraftItem(updated)}, nil
}

func isForbiddenTriageMoveRole(role string) bool {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case mail.RoleTrash, mail.RoleSnoozed, mail.RoleDrafts, mail.RoleSent, mail.RoleSpam:
		return true
	default:
		return false
	}
}

func handleTriageMail(ctx context.Context, deps Dependencies, in TriageMailInput) (*sdkmcp.CallToolResult, TriageMailOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, TriageMailOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Write {
		return nil, TriageMailOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, TriageMailOutput{}, err
	}

	action := strings.TrimSpace(in.Action)
	switch action {
	case mail.ActionArchive, mail.ActionMove, mail.ActionMarkRead, mail.ActionMarkUnread,
		mail.ActionFlag, mail.ActionUnflag, mail.ActionPin, mail.ActionUnpin,
		mail.ActionNotSpam, "snooze", "unsnooze":
	case mail.ActionTrash:
		return nil, TriageMailOutput{}, NewToolInputError("triage_mail does not support action \"trash\"; use trash_mail (requires Mail: Delete)")
	case mail.ActionSpam:
		return nil, TriageMailOutput{}, NewToolInputError("triage_mail does not support action \"spam\"; use mark_mail_spam (requires Mail: Delete)")
	case mail.ActionDelete:
		return nil, TriageMailOutput{}, NewToolInputError("permanent mail deletion is not allowed over MCP; use trash_mail to move mail to Trash")
	default:
		return nil, TriageMailOutput{}, NewToolInputErrorf("unsupported triage_mail action %q; valid actions are archive, move, mark_read, mark_unread, flag, unflag, pin, unpin, not_spam, snooze, unsnooze", action)
	}

	if len(in.MessageIDs) == 0 && len(in.ConversationIDs) == 0 {
		return nil, TriageMailOutput{}, NewToolInputError("provide at least one message_id or conversation_id")
	}

	if action == "snooze" {
		rawWake := strings.TrimSpace(in.WakeAt)
		if rawWake == "" {
			return nil, TriageMailOutput{}, NewToolInputError("wake_at (RFC 3339 future timestamp) is required for snooze")
		}
		wakeAt, perr := time.Parse(time.RFC3339Nano, rawWake)
		if perr != nil {
			return nil, TriageMailOutput{}, NewToolInputError("wake_at must be a valid RFC 3339 timestamp")
		}
		res, err := mailSvc.Snooze(ctx, principal.WorkspaceID, principal.UserID, mail.SnoozeParams{
			MessageIDs:      in.MessageIDs,
			ConversationIDs: in.ConversationIDs,
			FolderID:        strings.TrimSpace(in.FolderID),
			View:            strings.TrimSpace(in.View),
			WakeAt:          wakeAt,
		})
		if err != nil {
			return nil, TriageMailOutput{}, mapMailToolError(err)
		}
		return nil, TriageMailOutput{
			Action:     action,
			MessageIDs: nonNilStrings(res.MessageIDs),
			Moved:      shapeMovedItems(res.Moved),
			WakeAt:     res.WakeAt,
		}, nil
	}

	if action == "unsnooze" {
		res, err := mailSvc.Unsnooze(ctx, principal.WorkspaceID, principal.UserID, mail.UnsnoozeParams{
			MessageIDs:      in.MessageIDs,
			ConversationIDs: in.ConversationIDs,
			KeepPosition:    in.KeepPosition,
		})
		if err != nil {
			return nil, TriageMailOutput{}, mapMailToolError(err)
		}
		return nil, TriageMailOutput{
			Action:     action,
			MessageIDs: nonNilStrings(res.MessageIDs),
			Moved:      shapeMovedItems(res.Moved),
		}, nil
	}

	destFolderID := strings.TrimSpace(in.DestinationFolderID)
	if action == mail.ActionMove {
		if destFolderID == "" {
			return nil, TriageMailOutput{}, NewToolInputError("destination_folder_id is required for action \"move\"")
		}
		folders, err := mailSvc.ListFolders(ctx, principal.WorkspaceID, "")
		if err != nil {
			return nil, TriageMailOutput{}, mapMailToolError(err)
		}
		var destFolder *mail.MailFolderResource
		for i := range folders {
			if folders[i].ID == destFolderID {
				destFolder = &folders[i]
				break
			}
		}
		if destFolder == nil {
			return nil, TriageMailOutput{}, NewToolInputError(mail.ErrFolderNotFound.Error())
		}
		if isForbiddenTriageMoveRole(destFolder.Role) {
			return nil, TriageMailOutput{}, forbiddenMoveRoleError(destFolder.Role)
		}
	}

	res, err := mailSvc.ActOnMessages(ctx, principal.WorkspaceID, principal.UserID, mail.MessageActionParams{
		Action:              action,
		MessageIDs:          in.MessageIDs,
		ConversationIDs:     in.ConversationIDs,
		FolderID:            strings.TrimSpace(in.FolderID),
		View:                strings.TrimSpace(in.View),
		DestinationFolderID: destFolderID,
		SkipMoveHistory:     true,
	})
	if err != nil {
		return nil, TriageMailOutput{}, mapMailToolError(err)
	}
	return nil, TriageMailOutput{
		Action:     action,
		MessageIDs: nonNilStrings(res.MessageIDs),
		Moved:      shapeMovedItems(res.Moved),
	}, nil
}

func forbiddenMoveRoleError(role string) error {
	switch role {
	case mail.RoleTrash:
		return NewToolInputError("triage_mail move cannot target role folder \"trash\"; use trash_mail (requires Mail: Delete)")
	case mail.RoleSpam:
		return NewToolInputError("triage_mail move cannot target role folder \"spam\"; use mark_mail_spam (requires Mail: Delete)")
	case mail.RoleSnoozed:
		return NewToolInputError("triage_mail move cannot target role folder \"snoozed\"; use triage_mail action \"snooze\" with wake_at")
	default:
		return NewToolInputErrorf("triage_mail move cannot target role folder %q", role)
	}
}

func handleDeleteActionMail(ctx context.Context, deps Dependencies, action string, in MailTargetInput) (*sdkmcp.CallToolResult, MailActionOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, MailActionOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Delete {
		return nil, MailActionOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, MailActionOutput{}, err
	}
	if len(in.MessageIDs) == 0 && len(in.ConversationIDs) == 0 {
		return nil, MailActionOutput{}, NewToolInputError("provide at least one message_id or conversation_id")
	}
	res, err := mailSvc.ActOnMessages(ctx, principal.WorkspaceID, principal.UserID, mail.MessageActionParams{
		Action:          action,
		MessageIDs:      in.MessageIDs,
		ConversationIDs: in.ConversationIDs,
		FolderID:        strings.TrimSpace(in.FolderID),
		View:            strings.TrimSpace(in.View),
	})
	if err != nil {
		return nil, MailActionOutput{}, mapMailToolError(err)
	}
	return nil, MailActionOutput{
		Action:     action,
		MessageIDs: nonNilStrings(res.MessageIDs),
		Moved:      shapeMovedItems(res.Moved),
	}, nil
}

func handleSendEmail(ctx context.Context, deps Dependencies, in SendEmailInput) (*sdkmcp.CallToolResult, StageEmailOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, StageEmailOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Send {
		return nil, StageEmailOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, StageEmailOutput{}, err
	}

	to := toMailAddresses(in.To)
	cc := toMailAddresses(in.Cc)
	bcc := toMailAddresses(in.Bcc)
	if len(to) == 0 && len(cc) == 0 && len(bcc) == 0 {
		return nil, StageEmailOutput{}, NewToolInputError("provide at least one recipient in to, cc, or bcc")
	}

	staged, created, err := mailSvc.StageMCPOutbox(ctx, mail.StageMCPOutboxInput{
		WorkspaceID:        principal.WorkspaceID,
		UserID:             principal.UserID,
		AccountID:          strings.TrimSpace(in.AccountID),
		IdentityID:         strings.TrimSpace(in.IdentityID),
		AllowedIdentityIDs: grant.AllowedIdentityIDs,
		To:                 to,
		Cc:                 cc,
		Bcc:                bcc,
		Subject:            in.Subject,
		BodyText:           in.BodyText,
		BodyHTML:           in.BodyHTML,
		PlainText:          in.PlainText,
		IdempotencyKey:     strings.TrimSpace(in.IdempotencyKey),
		SourceKind:         string(principal.MCPCredentialKind),
		SourceID:           principal.MCPCredentialID,
		SourceLabel:        grant.CredentialLabel,
	})
	if err != nil {
		return nil, StageEmailOutput{}, mapMailToolError(err)
	}
	return nil, shapeStageEmailOutput(staged, created, true), nil
}

func handleReplyEmail(ctx context.Context, deps Dependencies, in ReplyEmailInput) (*sdkmcp.CallToolResult, StageEmailOutput, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, StageEmailOutput{}, NewToolInputError("unauthenticated")
	}
	grant, ok := GrantFromContext(ctx)
	if !ok || !grant.Effective.Mail.Send {
		return nil, StageEmailOutput{}, auth.ErrMCPPermissionDenied
	}
	mailSvc, err := requireMailSvc(deps)
	if err != nil {
		return nil, StageEmailOutput{}, err
	}

	replyToMsgID := strings.TrimSpace(in.ReplyToMessageID)
	if replyToMsgID == "" {
		return nil, StageEmailOutput{}, NewToolInputError("reply_to_message_id is required")
	}

	staged, created, err := mailSvc.StageMCPOutbox(ctx, mail.StageMCPOutboxInput{
		WorkspaceID:        principal.WorkspaceID,
		UserID:             principal.UserID,
		AccountID:          strings.TrimSpace(in.AccountID),
		IdentityID:         strings.TrimSpace(in.IdentityID),
		AllowedIdentityIDs: grant.AllowedIdentityIDs,
		To:                 toMailAddresses(in.To),
		Cc:                 toMailAddresses(in.Cc),
		Bcc:                toMailAddresses(in.Bcc),
		Subject:            in.Subject,
		BodyText:           in.BodyText,
		BodyHTML:           in.BodyHTML,
		PlainText:          in.PlainText,
		ReplyToMessageID:   replyToMsgID,
		ReplyAll:           in.ReplyAll,
		IncludeQuote:       in.IncludeQuote,
		IdempotencyKey:     strings.TrimSpace(in.IdempotencyKey),
		SourceKind:         string(principal.MCPCredentialKind),
		SourceID:           principal.MCPCredentialID,
		SourceLabel:        grant.CredentialLabel,
	})
	if err != nil {
		return nil, StageEmailOutput{}, mapMailToolError(err)
	}
	// Do not echo derived subject/recipients back to a Send-only connection that lacks Mail:Read.
	return nil, shapeStageEmailOutput(staged, created, grant.Effective.Mail.Read), nil
}

// --- Shaping & Utility Helpers ---

func formatMailAddress(a mail.MailAddress) string {
	name := strings.TrimSpace(a.Name)
	addr := strings.TrimSpace(a.Address)
	switch {
	case name != "" && addr != "":
		return fmt.Sprintf("%s <%s>", name, addr)
	case addr != "":
		return addr
	default:
		return name
	}
}

func wrapMailHeaderText(s string) UntrustedText {
	trunc, _ := TruncateTextUTF8(s, maxMailHeaderBytes)
	return WrapUntrustedText("email_header", trunc)
}

func wrapMailHeaderPtr(s string) *UntrustedText {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	wrapped := wrapMailHeaderText(s)
	return &wrapped
}

func wrapMailAddressPtr(a *mail.MailAddress) *UntrustedText {
	if a == nil {
		return nil
	}
	s := formatMailAddress(*a)
	if s == "" {
		return nil
	}
	trunc, _ := TruncateTextUTF8(s, maxMailHeaderBytes)
	wrapped := WrapUntrustedText("email_header", trunc)
	return &wrapped
}

func wrapMailAddressList(addrs []mail.MailAddress) []UntrustedText {
	out := make([]UntrustedText, 0, len(addrs))
	for _, a := range addrs {
		s := formatMailAddress(a)
		if s == "" {
			continue
		}
		trunc, _ := TruncateTextUTF8(s, maxMailHeaderBytes)
		out = append(out, WrapUntrustedText("email_header", trunc))
	}
	return out
}

func toMailAddresses(in []MailAddressInput) []mail.MailAddress {
	if len(in) == 0 {
		return []mail.MailAddress{}
	}
	out := make([]mail.MailAddress, 0, len(in))
	for _, a := range in {
		out = append(out, mail.MailAddress{
			Name:    a.Name,
			Address: a.Address,
		})
	}
	return out
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func shapeMovedItems(in []mail.MovedMessage) []MailMovedItem {
	out := make([]MailMovedItem, 0, len(in))
	for _, m := range in {
		out = append(out, MailMovedItem{
			MessageID:    m.MessageID,
			FromFolderID: m.FromFolderID,
			WasUnread:    m.WasUnread,
			WasFlagged:   m.WasFlagged,
		})
	}
	return out
}

func shapeMailDraftItem(d mail.MailDraftResource) MailDraftItem {
	atts := make([]MailAttachmentItem, 0, len(d.Attachments))
	for _, a := range d.Attachments {
		atts = append(atts, MailAttachmentItem{
			ID:          a.ID,
			Filename:    wrapMailHeaderText(a.Filename),
			ContentType: a.ContentType,
			SizeBytes:   a.SizeBytes,
			Inline:      a.Inline,
		})
	}

	previewRaw := d.BodyText
	if !d.PlainText && strings.TrimSpace(d.BodyHTML) != "" {
		previewRaw = stripHTMLToText(d.BodyHTML)
	}
	var preview *UntrustedText
	if strings.TrimSpace(previewRaw) != "" {
		trunc, _ := TruncateTextUTF8(previewRaw, maxMailDraftPreviewSize)
		wrapped := WrapUntrustedText("email_body", trunc)
		preview = &wrapped
	}

	subj, _ := TruncateTextUTF8(d.Subject, maxMailHeaderBytes)
	return MailDraftItem{
		ID:              d.ID,
		AccountID:       d.AccountID,
		IdentityID:      d.IdentityID,
		To:              wrapMailAddressList(d.To),
		Cc:              wrapMailAddressList(d.Cc),
		Bcc:             wrapMailAddressList(d.Bcc),
		Subject:         WrapUntrustedText("email_subject", subj),
		PlainText:       d.PlainText,
		BodyPreview:     preview,
		SourceMessageID: d.SourceMessageID,
		SourceKind:      d.SourceKind,
		ThreadID:        d.ThreadID,
		Attachments:     atts,
		ETag:            d.ETag,
		CreatedAt:       d.CreatedAt,
		UpdatedAt:       d.UpdatedAt,
	}
}

func shapeMailOutboxItem(e mail.MailOutboxResource) MailOutboxItem {
	atts := make([]MailAttachmentItem, 0, len(e.Attachments))
	for _, a := range e.Attachments {
		atts = append(atts, MailAttachmentItem{
			Filename:    wrapMailHeaderText(a.Filename),
			ContentType: a.ContentType,
			SizeBytes:   a.SizeBytes,
			Inline:      a.Inline,
		})
	}

	previewRaw := e.BodyText
	if strings.TrimSpace(previewRaw) == "" && strings.TrimSpace(e.BodyHTML) != "" {
		previewRaw = stripHTMLToText(e.BodyHTML)
	}
	if strings.TrimSpace(previewRaw) == "" {
		previewRaw = e.Snippet
	}
	var preview *UntrustedText
	if strings.TrimSpace(previewRaw) != "" {
		trunc, _ := TruncateTextUTF8(previewRaw, maxMailDraftPreviewSize)
		wrapped := WrapUntrustedText("email_body", trunc)
		preview = &wrapped
	}

	var lastErr *UntrustedText
	if strings.TrimSpace(e.LastError) != "" {
		trunc, _ := TruncateTextUTF8(e.LastError, maxMailExcerptBytes)
		wrapped := WrapUntrustedText("email_header", trunc)
		lastErr = &wrapped
	}

	subj, _ := TruncateTextUTF8(e.Subject, maxMailHeaderBytes)
	return MailOutboxItem{
		ID:                     e.ID,
		AccountID:              e.AccountID,
		DraftID:                e.DraftID,
		MessageID:              e.MessageID,
		Status:                 e.Status,
		Subject:                WrapUntrustedText("email_subject", subj),
		From:                   wrapMailAddressPtr(e.From),
		To:                     wrapMailAddressList(e.To),
		Cc:                     wrapMailAddressList(e.Cc),
		Bcc:                    wrapMailAddressList(e.Bcc),
		Recipients:             nonNilStrings(e.Recipients),
		BodyPreview:            preview,
		Attachments:            atts,
		FirstTimeRecipients:    nonNilStrings(e.FirstTimeRecipients),
		HasFirstTimeRecipients: e.HasFirstTimeRecipients,
		MCPSourceKind:          e.MCPSourceKind,
		MCPSourceID:            e.MCPSourceID,
		MCPSourceLabel:         e.MCPSourceLabel,
		MCPSourceRevoked:       e.MCPSourceRevoked,
		DeliverAt:              e.DeliverAt,
		Scheduled:              e.Scheduled,
		LastError:              lastErr,
		ETag:                   e.ETag,
		CreatedAt:              e.CreatedAt,
		UpdatedAt:              e.UpdatedAt,
	}
}

func shapeStageEmailOutput(e mail.MailOutboxResource, created, includeDerivedMetadata bool) StageEmailOutput {
	out := StageEmailOutput{
		OutboxID:            e.ID,
		Status:              e.Status,
		Created:             created,
		AccountID:           e.AccountID,
		Subject:             WrapUntrustedText("email_subject", ""),
		To:                  []UntrustedText{},
		Cc:                  []UntrustedText{},
		Bcc:                 []UntrustedText{},
		Recipients:          []string{},
		FirstTimeRecipients: []string{},
		MCPSourceKind:       e.MCPSourceKind,
		MCPSourceLabel:      e.MCPSourceLabel,
		ETag:                e.ETag,
		CreatedAt:           e.CreatedAt,
		Guidance:            mailSendNonPollingGuidance,
	}
	if !includeDerivedMetadata {
		return out
	}
	subj, _ := TruncateTextUTF8(e.Subject, maxMailHeaderBytes)
	out.MessageID = e.MessageID
	out.Subject = WrapUntrustedText("email_subject", subj)
	out.From = wrapMailAddressPtr(e.From)
	out.To = wrapMailAddressList(e.To)
	out.Cc = wrapMailAddressList(e.Cc)
	out.Bcc = wrapMailAddressList(e.Bcc)
	out.Recipients = nonNilStrings(e.Recipients)
	out.FirstTimeRecipients = nonNilStrings(e.FirstTimeRecipients)
	out.HasFirstTimeRecipients = e.HasFirstTimeRecipients
	return out
}

// mapMailToolError translates safe domain/validation errors from internal/mail
// into ToolInputError so mapToolError surfaces them to MCP callers without
// leaking unexpected internal or SQL errors.
func mapMailToolError(err error) error {
	if err == nil {
		return nil
	}
	var conflict *mail.VersionConflictError
	if errors.As(err, &conflict) {
		return NewToolInputErrorf("version conflict: resource was modified by another request (current_etag=%s)", conflict.CurrentETag)
	}
	var missingRole *mail.FolderRoleMissingError
	if errors.As(err, &missingRole) {
		return NewToolInputError(missingRole.Error())
	}
	var snoozeCreate *mail.SnoozedFolderCreateError
	if errors.As(err, &snoozeCreate) {
		return NewToolInputError(snoozeCreate.Error())
	}
	switch {
	case errors.Is(err, mail.ErrAccountNotFound),
		errors.Is(err, mail.ErrFolderNotFound),
		errors.Is(err, mail.ErrConversationNotFound),
		errors.Is(err, mail.ErrMessageNotFound),
		errors.Is(err, mail.ErrDraftNotFound),
		errors.Is(err, mail.ErrOutboxNotFound),
		errors.Is(err, mail.ErrIdentityNotFound),
		errors.Is(err, mail.ErrIdentityRemoved),
		errors.Is(err, mail.ErrIdentityNotAllowed),
		errors.Is(err, mail.ErrOutboxApprovalLimitReached),
		errors.Is(err, mail.ErrIdempotencyConflict),
		errors.Is(err, mail.ErrInvalidMessage),
		errors.Is(err, mail.ErrInvalidDraft),
		errors.Is(err, mail.ErrInvalidCompose),
		errors.Is(err, mail.ErrActionNotAllowed),
		errors.Is(err, mail.ErrMessageMoving),
		errors.Is(err, mail.ErrSMTPNotConfigured),
		errors.Is(err, mail.ErrMessageTooLarge),
		errors.Is(err, mail.ErrSnoozeTimePassed),
		errors.Is(err, mail.ErrSnoozeServerUnreachable),
		errors.Is(err, mail.ErrMessageBodyUnavailable):
		return NewToolInputError(err.Error())
	case errors.Is(err, mail.ErrIfMatchRequired):
		return NewToolInputError("etag is required")
	case errors.Is(err, mail.ErrInvalidIdempotencyKey):
		return NewToolInputError("invalid idempotency_key: must be valid UTF-8, at most 256 characters, with no control characters")
	case errors.Is(err, mail.ErrUnauthenticated):
		return NewToolInputError("unauthenticated")
	default:
		return err
	}
}

var htmlStripSkippedTags = map[atom.Atom]bool{
	atom.Script:   true,
	atom.Style:    true,
	atom.Noscript: true,
	atom.Head:     true,
	atom.Title:    true,
	atom.Iframe:   true,
	atom.Object:   true,
	atom.Embed:    true,
	atom.Svg:      true,
	atom.Template: true,
}

var htmlStripBlockTags = map[atom.Atom]bool{
	atom.Address:    true,
	atom.Article:    true,
	atom.Aside:      true,
	atom.Blockquote: true,
	atom.Div:        true,
	atom.Dl:         true,
	atom.Dt:         true,
	atom.Dd:         true,
	atom.Fieldset:   true,
	atom.Figcaption: true,
	atom.Figure:     true,
	atom.Footer:     true,
	atom.Form:       true,
	atom.H1:         true,
	atom.H2:         true,
	atom.H3:         true,
	atom.H4:         true,
	atom.H5:         true,
	atom.H6:         true,
	atom.Header:     true,
	atom.Hr:         true,
	atom.Li:         true,
	atom.Main:       true,
	atom.Nav:        true,
	atom.Ol:         true,
	atom.P:          true,
	atom.Pre:        true,
	atom.Section:    true,
	atom.Table:      true,
	atom.Tr:         true,
	atom.Ul:         true,
}

// stripHTMLToText extracts normalized plain text from an HTML email body or
// fragment, dropping scripts/styles/head/svg and preserving block line breaks.
func stripHTMLToText(rawHTML string) string {
	if strings.TrimSpace(rawHTML) == "" {
		return ""
	}
	doc, err := html.Parse(strings.NewReader(rawHTML))
	if err != nil {
		return ""
	}
	var b strings.Builder
	var walk func(n *html.Node, depth int)
	walk = func(n *html.Node, depth int) {
		if n == nil || depth > 256 {
			return
		}
		switch n.Type {
		case html.TextNode:
			b.WriteString(n.Data)
		case html.ElementNode:
			if htmlStripSkippedTags[n.DataAtom] {
				return
			}
			if n.DataAtom == atom.Br {
				b.WriteByte('\n')
				return
			}
			if n.DataAtom == atom.Td || n.DataAtom == atom.Th {
				if b.Len() > 0 {
					b.WriteByte(' ')
				}
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					walk(c, depth+1)
				}
				return
			}
			isBlock := htmlStripBlockTags[n.DataAtom]
			if isBlock && b.Len() > 0 {
				b.WriteByte('\n')
			}
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c, depth+1)
			}
			if isBlock {
				b.WriteByte('\n')
			}
		default:
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c, depth+1)
			}
		}
	}
	walk(doc, 0)

	raw := strings.ReplaceAll(strings.ReplaceAll(strings.ToValidUTF8(b.String(), ""), "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(raw, "\n")
	cleaned := make([]string, 0, len(lines))
	prevBlank := false
	for _, line := range lines {
		line = strings.Join(strings.Fields(strings.ReplaceAll(line, "\u00a0", " ")), " ")
		if line == "" {
			if len(cleaned) == 0 || prevBlank {
				continue
			}
			prevBlank = true
			cleaned = append(cleaned, "")
			continue
		}
		prevBlank = false
		cleaned = append(cleaned, line)
	}
	for len(cleaned) > 0 && cleaned[len(cleaned)-1] == "" {
		cleaned = cleaned[:len(cleaned)-1]
	}
	return strings.Join(cleaned, "\n")
}
