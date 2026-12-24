package mail

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	maxSourceDisplayBytes = 2 << 20 // 2 MiB JSON cap for the original-source viewer
	maxHeaderPrefixBytes  = 64 << 10
	maxNoListHeadersCache = 4096

	// SortDefault puts pinned mail first in Inbox and All Inboxes, then newest first.
	SortDefault = "default"
	// SortNewest orders strictly newest first by (sort_at, id), ignoring pins.
	SortNewest = "newest"

	pinnedCursorPrefix = "p\x00"
)

var (
	// ErrFolderNotFound indicates no synced folder with the given ID exists in the Workspace.
	ErrFolderNotFound = errors.New("Mail folder not found.")
	// ErrMessageNotFound indicates no synced message with the given ID exists in the Workspace.
	ErrMessageNotFound = errors.New("Mail message not found.")
	// ErrInvalidMessage indicates invalid query parameters or update fields on a mail message request.
	ErrInvalidMessage = errors.New("Invalid mail message request.")
)

// MailFolderResource is the public JSON representation of a synced Mail folder.
type MailFolderResource struct {
	ID             string              `json:"id"`
	AccountID      string              `json:"account_id"`
	IMAPName       string              `json:"imap_name"`
	DisplayName    string              `json:"display_name"`
	Delimiter      string              `json:"delimiter"`
	Role           string              `json:"role,omitempty"`
	DetectedRole   string              `json:"detected_role,omitempty" doc:"Role found from SPECIAL-USE or the folder name, before User overrides."`
	ParentID       string              `json:"parent_id,omitempty" doc:"Parent folder (mfl_...) in the account's folder tree, if any."`
	Selectable     bool                `json:"selectable" doc:"False for folders that only hold other folders (\\Noselect)."`
	UnreadCount    int64               `json:"unread_count"`
	TotalCount     int64               `json:"total_count"`
	LastSyncedAt   string              `json:"last_synced_at,omitempty"`
	POP3TrashUsage *MailPOP3TrashUsage `json:"pop3_trash_usage,omitempty" readOnly:"true" doc:"Read-only combined local Trash and Spam storage usage against the 500 MiB warning cap, set on Trash and Spam folders of POP3 Mail Accounts."`
}

// MailMessageSummary is the compact list-row representation returned by GET /api/v1/mail/messages.
type MailMessageSummary struct {
	ID             string        `json:"id"`
	AccountID      string        `json:"account_id"`
	FolderID       string        `json:"folder_id"`
	ThreadID       string        `json:"thread_id" doc:"Conversation (thr_...) the message belongs to."`
	UID            int64         `json:"uid"`
	Subject        string        `json:"subject"`
	From           *MailAddress  `json:"from,omitempty"`
	To             []MailAddress `json:"to"`
	Snippet        string        `json:"snippet"`
	SentAt         string        `json:"sent_at,omitempty"`
	ReceivedAt     string        `json:"received_at"`
	SortAt         string        `json:"sort_at" doc:"Where the message sorts in lists, newest first: received_at, resurfaced_at, or draft_bumped_at, whichever is latest."`
	ResurfacedAt   string        `json:"resurfaced_at,omitempty" doc:"When the message last came back from Snooze."`
	SnoozedUntil   string        `json:"snoozed_until,omitempty" doc:"When its snoozed conversation comes back to the Inbox. Set on messages in a Snoozed folder."`
	IsRead         bool          `json:"is_read"`
	IsFlagged      bool          `json:"is_flagged"`
	IsPinned       bool          `json:"is_pinned"`
	PinnedAt       string        `json:"pinned_at,omitempty" doc:"When the message was pinned inside Outpost (empty when not pinned)."`
	IsAnswered     bool          `json:"is_answered"`
	IsDraft        bool          `json:"is_draft"`
	HasDraft       bool          `json:"has_draft,omitempty" doc:"True when this message row represents a conversation with at least one saved draft linked to it."`
	DraftID        string        `json:"draft_id,omitempty" doc:"Newest saved draft linked to the conversation (drf_... or msg_...)."`
	DraftSnippet   string        `json:"draft_snippet,omitempty" doc:"Preview of the newest saved draft linked to the conversation."`
	DraftUpdatedAt string        `json:"draft_updated_at,omitempty" doc:"When the newest saved draft linked to the conversation was last edited."`
	HasAttachments bool          `json:"has_attachments"`
	HasHTML        bool          `json:"has_html"`
	SizeBytes      int64         `json:"size_bytes"`
	ETag           string        `json:"etag"`
}

// MailMessageDetail is the full reading-pane representation returned by GET /api/v1/mail/messages/{id}.
type MailMessageDetail struct {
	MailMessageSummary
	FromList    []MailAddress        `json:"from_list"`
	Cc          []MailAddress        `json:"cc"`
	Bcc         []MailAddress        `json:"bcc"`
	ReplyTo     []MailAddress        `json:"reply_to"`
	MessageID   string               `json:"message_id,omitempty"`
	InReplyTo   string               `json:"in_reply_to,omitempty"`
	References  []string             `json:"references"`
	ListID      string                 `json:"list_id,omitempty" doc:"Normalized RFC 2919 List-Id header when present on the message."`
	Unsubscribe MailMessageUnsubscribe `json:"unsubscribe" doc:"Server-evaluated unsubscribe capability and current per-Mail Account unsubscribe state."`
	FollowUp    *MailActiveFollowUp    `json:"follow_up,omitempty" doc:"Active (pending or due) Follow-up Reminder on this sent message or its conversation, if any."`
	Views       []string               `json:"views,omitempty" doc:"Mail View IDs this active message currently belongs to."`
	Flags       []string               `json:"flags"`
	TextBody    string               `json:"text_body"`
	Attachments []MailAttachmentMeta `json:"attachments"`
	BodyFetched bool                 `json:"body_fetched"`
}

// MailMessageSourceResource returns the parsed RFC 5322 headers and raw source for a message.
type MailMessageSourceResource struct {
	ID        string       `json:"id"`
	Headers   []MailHeader `json:"headers"`
	Raw       string       `json:"raw"`
	Truncated bool         `json:"truncated"`
	SizeBytes int64        `json:"size_bytes"`
}

// ListMessagesParams filters and paginates GET /api/v1/mail/messages.
type ListMessagesParams struct {
	AccountID string
	FolderID  string
	View      string
	Sort      string
	Cursor    string
	Limit     int
}

// UpdateMessageParams updates mutable message flags via PATCH /api/v1/mail/messages/{id}.
type UpdateMessageParams struct {
	IsRead  *bool
	IfMatch string
}

// ListFolders returns all synced folders in workspaceID, optionally filtered to accountID.
func (s *Service) ListFolders(ctx context.Context, workspaceID, accountID string) ([]MailFolderResource, error) {
	accountID = strings.TrimSpace(accountID)
	if accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
			return nil, err
		}
	}
	rows, err := s.store.Queries().ListMailFolders(ctx, sqlcgen.ListMailFoldersParams{
		WorkspaceID: workspaceID,
		AccountID:   accountID,
	})
	if err != nil {
		return nil, err
	}
	var pop3UsageByAcct map[string]*MailPOP3TrashUsage
	if accountID != "" {
		usage, err := pop3TrashUsageForAccountTx(ctx, s.store.Queries(), workspaceID, accountID)
		if err != nil {
			return nil, err
		}
		if usage != nil {
			pop3UsageByAcct = map[string]*MailPOP3TrashUsage{accountID: usage}
		}
	} else {
		pop3UsageByAcct, err = pop3TrashUsageByAccountTx(ctx, s.store.Queries(), workspaceID)
		if err != nil {
			return nil, err
		}
	}
	items := make([]MailFolderResource, 0, len(rows))
	for _, r := range rows {
		it := folderFromRow(r)
		if r.Role == RoleTrash || r.Role == RoleSpam {
			if usage, ok := pop3UsageByAcct[r.MailAccountID]; ok {
				copyUsage := *usage
				it.POP3TrashUsage = &copyUsage
			}
		}
		items = append(items, it)
	}
	assignFolderParents(items)
	return items, nil
}

// ListMessages returns a keyset-paginated slice of message summaries ordered newest-first
// by (sort_at DESC, id DESC) so new mail arriving mid-scroll never skips or repeats rows.
func (s *Service) ListMessages(ctx context.Context, workspaceID string, params ListMessagesParams) (pagination.Page[MailMessageSummary], error) {
	normLimit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}

	f, err := s.resolveMessageFilter(ctx, workspaceID, params.AccountID, params.FolderID, params.View, params.Sort, params.Cursor)
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, err
	}

	var (
		rows          []sqlcgen.MailMessage
		draftByThread map[string]threadDraftSummary
	)
	attachDrafts := f.folderRole != RoleDrafts && f.view != ViewDrafts && !showsHidden(f.folderRole)
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		var err error
		rows, err = s.listMessageRows(ctx, q, workspaceID, f, int64(normLimit+1))
		if err != nil {
			return err
		}
		if attachDrafts {
			var draftThreads []string
			for _, r := range rows {
				if r.IsDraft == 0 && r.ThreadID != "" && r.DraftBumpedAt != "" {
					draftThreads = append(draftThreads, r.ThreadID)
				}
			}
			if len(draftThreads) > 0 {
				draftByThread, err = listThreadDraftSummariesTx(ctx, tx, workspaceID, draftThreads)
				if err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return pagination.Page[MailMessageSummary]{}, err
	}

	items := make([]MailMessageSummary, 0, len(rows))
	for _, r := range rows {
		sum := messageSummaryFromRow(r)
		if attachDrafts && r.IsDraft == 0 && r.DraftBumpedAt != "" {
			if ds, ok := draftByThread[r.ThreadID]; ok {
				sum.HasDraft = true
				sum.DraftID = ds.DraftID
				sum.DraftSnippet = ds.Snippet
				sum.DraftUpdatedAt = ds.UpdatedAt
			}
		}
		items = append(items, sum)
	}
	if f.listsSnoozed() {
		threadIDs := make([]string, 0, len(items))
		for _, m := range items {
			threadIDs = append(threadIDs, m.ThreadID)
		}
		until, err := s.snoozedUntil(ctx, workspaceID, threadIDs)
		if err != nil {
			return pagination.Page[MailMessageSummary]{}, err
		}
		for i := range items {
			items[i].SnoozedUntil = until[items[i].ThreadID]
		}
	}
	return pagination.BuildPage(items, normLimit, func(m MailMessageSummary) pagination.Cursor {
		return encodeMailCursor(f.pinnedFirst(), m.PinnedAt, m.SortAt, m.ID)
	})
}

// messageFilter is a checked folder or view for a message or conversation list.
type messageFilter struct {
	accountID, folderID, view, sort string
	// folderRole is the role of folderID, empty for a view.
	folderRole                             string
	hasCursor                              bool
	cursorPinnedAt, cursorSortAt, cursorID string
}

// pinnedFirst reports whether this list sorts pinned mail to the top before
// paging: true for an account's Inbox and All Inboxes unless sort=newest.
func (f messageFilter) pinnedFirst() bool {
	if f.sort == SortNewest {
		return false
	}
	if f.folderID != "" {
		return f.folderRole == RoleInbox
	}
	return f.view == ViewAllInboxes
}

func encodeMailCursor(pinnedFirst bool, pinnedAt, sortAt, msgID string) pagination.Cursor {
	if pinnedFirst {
		return pagination.Cursor{
			Timestamp: pinnedCursorPrefix + pinnedAt + "\x00" + sortAt,
			ID:        msgID,
		}
	}
	return pagination.Cursor{Timestamp: sortAt, ID: msgID}
}

// resolveMessageFilter checks the account, folder, view, sort and cursor of a
// list request against workspaceID. With neither a folder nor a view it lists
// All Inboxes; with a folder, the view is ignored.
func (s *Service) resolveMessageFilter(ctx context.Context, workspaceID, accountID, folderID, view, sortMode, cursor string) (messageFilter, error) {
	f := messageFilter{
		accountID: strings.TrimSpace(accountID),
		folderID:  strings.TrimSpace(folderID),
		view:      strings.TrimSpace(view),
		sort:      strings.TrimSpace(sortMode),
	}
	switch f.sort {
	case "", SortDefault, SortNewest:
	default:
		return messageFilter{}, fmt.Errorf("%w: unsupported mail sort %q", ErrInvalidMessage, f.sort)
	}
	if f.accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, f.accountID); err != nil {
			return messageFilter{}, err
		}
	}
	if f.folderID != "" {
		if !id.IsValid(id.PrefixMailFolder, f.folderID) {
			return messageFilter{}, ErrFolderNotFound
		}
		folder, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          f.folderID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return messageFilter{}, ErrFolderNotFound
		}
		if err != nil {
			return messageFilter{}, err
		}
		if f.accountID != "" && folder.MailAccountID != f.accountID {
			return messageFilter{}, ErrFolderNotFound
		}
		f.folderRole = folder.Role
	}
	switch {
	case f.folderID != "":
		f.view = ""
	case f.view == "":
		f.view = ViewAllInboxes
	case !validMailView(f.view):
		return messageFilter{}, fmt.Errorf("%w: unsupported mail view %q", ErrInvalidMessage, f.view)
	}
	if strings.TrimSpace(cursor) != "" {
		c, err := pagination.DecodeCursor(cursor)
		if err != nil || !id.IsValid(id.PrefixMessage, c.ID) {
			return messageFilter{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMessage)
		}
		if f.pinnedFirst() {
			rest, ok := strings.CutPrefix(c.Timestamp, pinnedCursorPrefix)
			if !ok {
				return messageFilter{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMessage)
			}
			pinnedAt, sortAt, ok := strings.Cut(rest, "\x00")
			if !ok || sortAt == "" {
				return messageFilter{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMessage)
			}
			f.cursorPinnedAt = pinnedAt
			f.cursorSortAt = sortAt
		} else {
			if strings.HasPrefix(c.Timestamp, pinnedCursorPrefix) {
				return messageFilter{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMessage)
			}
			f.cursorSortAt = c.Timestamp
		}
		f.hasCursor = true
		f.cursorID = c.ID
	}
	return f, nil
}

// GetMessage loads the full cached details of a single message in workspaceID.
func (s *Service) GetMessage(ctx context.Context, workspaceID, messageID string) (MailMessageDetail, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MailMessageDetail{}, ErrMessageNotFound
	}
	row, err := s.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
		WorkspaceID: workspaceID,
		ID:          messageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return MailMessageDetail{}, ErrMessageNotFound
	}
	if err != nil {
		return MailMessageDetail{}, err
	}
	if row.BodyFetched == 0 {
		// Older than the local-copy window: download the body now.
		if row, err = s.EnsureMessageBody(ctx, workspaceID, messageID); err != nil {
			return MailMessageDetail{}, err
		}
	}
	if row.RawBlobSha256 != "" {
		// Opening a message counts as using its body, so eviction keeps it.
		_ = s.store.WriteQueries().TouchMailBlob(ctx, sqlcgen.TouchMailBlobParams{
			LastAccessedAt: db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:    workspaceID,
			Sha256:         row.RawBlobSha256,
		})
	}
	row = s.backfillMessageListAndAuthHeaders(ctx, workspaceID, row)
	row = s.recheckUnverifiedMessageAuth(ctx, workspaceID, row)
	detail := messageDetailFromRow(row)
	if err := s.enrichMessageDetail(ctx, workspaceID, row, &detail); err != nil {
		return MailMessageDetail{}, err
	}
	return detail, nil
}

// enrichMessageDetail populates derived reading-pane state (unsubscribe,
// follow-up reminder, view memberships, and active thread draft summary) on a
// MailMessageDetail returned by GetMessage or UpdateMessage.
func (s *Service) enrichMessageDetail(ctx context.Context, workspaceID string, row sqlcgen.MailMessage, detail *MailMessageDetail) error {
	unsub, err := s.evaluateMessageUnsubscribe(ctx, workspaceID, row)
	if err != nil {
		return err
	}
	detail.Unsubscribe = unsub
	if activeFU, ferr := s.activeFollowUpForMessageTx(ctx, s.store.Queries(), workspaceID, row); ferr != nil {
		return ferr
	} else {
		detail.FollowUp = activeFU
	}
	if viewMap, verr := activeViewsForMessagesTx(ctx, s.store.Queries(), workspaceID, []string{row.ID}); verr != nil {
		return verr
	} else {
		folderRole := ""
		if f, ferr := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: row.FolderID}); ferr == nil {
			folderRole = f.Role
		}
		if verr := appendLiveVIPViewsTx(ctx, s.store.Queries(), workspaceID, viewMap, []vipMessageCandidate{{
			messageID:   row.ID,
			fromAddress: row.FromAddress,
			folderRole:  folderRole,
			isDraft:     row.IsDraft != 0,
		}}); verr != nil {
			return verr
		}
		if len(viewMap[row.ID]) > 0 {
			detail.Views = viewMap[row.ID]
		}
	}
	if row.IsDraft == 0 && row.ThreadID != "" && row.DraftBumpedAt != "" {
		var draftByThread map[string]threadDraftSummary
		if err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
			var derr error
			draftByThread, derr = listThreadDraftSummariesTx(ctx, tx, workspaceID, []string{row.ThreadID})
			return derr
		}); err != nil {
			return err
		}
		if ds, ok := draftByThread[row.ThreadID]; ok {
			detail.HasDraft = true
			detail.DraftID = ds.DraftID
			detail.DraftSnippet = ds.Snippet
			detail.DraftUpdatedAt = ds.UpdatedAt
		}
	}
	return nil
}

// UpdateMessage commits local flag updates (currently read/unread) and enqueues
// a durable IMAP UID STORE write-back job in the same SQLite transaction.
func (s *Service) UpdateMessage(ctx context.Context, workspaceID, userID, messageID string, params UpdateMessageParams) (MailMessageDetail, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MailMessageDetail{}, ErrMessageNotFound
	}
	if params.IsRead == nil {
		return MailMessageDetail{}, fmt.Errorf("%w: provide at least one field to update", ErrInvalidMessage)
	}

	var (
		detail     MailMessageDetail
		updatedRow sqlcgen.MailMessage
		change     wsync.Change
		acctID     string
		folder     sqlcgen.MailFolder
		hasFold    bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          messageID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}

		currentETag := mailMessageETag(existing.ID, existing.Version)
		if params.IfMatch != "" && !etagMatches(params.IfMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}

		wantRead := *params.IsRead
		flags := decodeStringSlice(existing.FlagsJson)
		flags = setIMAPFlag(flags, string(imap.FlagSeen), wantRead)
		flagsJSON, err := json.Marshal(flags)
		if err != nil {
			return err
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		updated, err := q.UpdateMailMessageReadState(ctx, sqlcgen.UpdateMailMessageReadStateParams{
			IsRead:      boolToInt64(wantRead),
			FlagsJson:   string(flagsJSON),
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          messageID,
		})
		if err != nil {
			return err
		}
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          updated.FolderID,
		}); err != nil {
			return err
		}
		if f, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          updated.FolderID,
		}); err == nil {
			acctID = updated.MailAccountID
			folder = f
			hasFold = true
		}

		updatedRow = updated
		detail = messageDetailFromRow(updated)
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_message",
			ResourceID:   updated.ID,
			ParentID:     updated.FolderID,
			Op:           wsync.OpUpsert,
			ETag:         detail.ETag,
		})
		if err != nil {
			return err
		}
		change = ch

		// A local (POP3) account's read state lives only in Outpost.
		local, err := localAccountTx(ctx, q, workspaceID, existing.MailAccountID)
		if err != nil {
			return err
		}
		if s.jobs != nil && !local {
			// The write-back stores only if the message is unchanged on the
			// server since the mod-sequence this change was based on.
			var base int64
			if existing.Uidvalidity != 0 {
				f, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: existing.FolderID})
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				base = max(existing.Modseq, f.HighestModseq)
			}
			pendingPriors, err := pendingFlagPriorsTx(ctx, q, workspaceID, map[string]bool{existing.ID: true})
			if err != nil {
				return err
			}
			pend, hasPending := pendingPriors[existing.ID]
			prior := priorFlagsWithPending(existing.FlagsJson, existing.IsRead != 0, existing.IsFlagged != 0, wantRead != (existing.IsRead != 0), false, pend, hasPending)
			payload, err := json.Marshal(storeFlagsPayload{
				MessageID: updated.ID,
				Items: []storeFlagsItem{{
					MessageID:       updated.ID,
					FolderID:        existing.FolderID,
					BaseUIDValidity: existing.Uidvalidity,
					BaseModSeq:      base,
					PriorFlags:      prior,
				}},
			})
			if err != nil {
				return err
			}
			if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
				WorkspaceID: workspaceID,
				Pool:        jobs.PoolIO,
				Kind:        KindStoreFlags,
				DedupeKey:   fmt.Sprintf("%s:%s:%d", KindStoreFlags, updated.ID, updated.Version),
				Payload:     payload,
				MaxAttempts: flagJobMaxAttempts + triageSpareAttempts,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return MailMessageDetail{}, err
	}
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	if hasFold && s.sse != nil {
		viewCounts, _ := s.listViewCounts(ctx, workspaceID)
		s.sse.PublishMailCountsUpdated(workspaceID, sse.MailCountsUpdatedEvent{
			AccountID: acctID,
			Folders: []sse.MailFolderCounts{{
				FolderID:    folder.ID,
				UnreadCount: folder.UnreadCount,
				TotalCount:  folder.TotalCount,
			}},
			Views: viewCounts,
		})
	}
	if err := s.enrichMessageDetail(ctx, workspaceID, updatedRow, &detail); err != nil {
		return MailMessageDetail{}, err
	}
	return detail, nil
}

// GetMessageSource reads the raw RFC 5322 message from the zstd content-addressed
// blob store and returns both parsed headers and the original raw source text.
func (s *Service) GetMessageSource(ctx context.Context, workspaceID, messageID string) (MailMessageSourceResource, error) {
	// messageRow downloads the body when it is not stored.
	row, raw, err := s.messageRow(ctx, workspaceID, messageID)
	if err != nil {
		return MailMessageSourceResource{}, err
	}

	parsed, _ := ParseMIME(raw)
	headers := parsed.Headers
	if headers == nil {
		headers = []MailHeader{}
	}

	truncated := false
	displayBytes := raw
	if len(displayBytes) > maxSourceDisplayBytes {
		displayBytes = displayBytes[:maxSourceDisplayBytes]
		truncated = true
	}

	return MailMessageSourceResource{
		ID:        row.ID,
		Headers:   headers,
		Raw:       string(displayBytes),
		Truncated: truncated,
		SizeBytes: int64(len(raw)),
	}, nil
}

func folderFromRow(r sqlcgen.MailFolder) MailFolderResource {
	return MailFolderResource{
		ID:           r.ID,
		AccountID:    r.MailAccountID,
		IMAPName:     r.ImapName,
		DisplayName:  r.DisplayName,
		Delimiter:    r.Delimiter,
		Role:         r.Role,
		DetectedRole: r.DetectedRole,
		Selectable:   r.Selectable,
		UnreadCount:  r.UnreadCount,
		TotalCount:   r.TotalCount,
		LastSyncedAt: r.LastSyncedAt,
	}
}

func messageSummaryFromRow(r sqlcgen.MailMessage) MailMessageSummary {
	var from *MailAddress
	if r.FromAddress != "" || r.FromName != "" {
		from = &MailAddress{Name: r.FromName, Address: r.FromAddress}
	}
	return MailMessageSummary{
		ID:             r.ID,
		AccountID:      r.MailAccountID,
		FolderID:       r.FolderID,
		ThreadID:       r.ThreadID,
		UID:            r.Uid,
		Subject:        r.Subject,
		From:           from,
		To:             decodeAddressSlice(r.ToJson),
		Snippet:        r.Snippet,
		SentAt:         r.SentAt,
		ReceivedAt:     r.ReceivedAt,
		SortAt:         firstNonEmpty(r.SortAt, r.ReceivedAt),
		ResurfacedAt:   r.ResurfacedAt,
		IsRead:         r.IsRead != 0,
		IsFlagged:      r.IsFlagged != 0,
		IsPinned:       r.PinnedAt != "",
		PinnedAt:       r.PinnedAt,
		IsAnswered:     r.IsAnswered != 0,
		IsDraft:        r.IsDraft != 0,
		HasAttachments: r.HasAttachments != 0,
		HasHTML:        r.HasHtml != 0,
		SizeBytes:      r.SizeBytes,
		ETag:           mailMessageETag(r.ID, r.Version),
	}
}

func messageDetailFromRow(r sqlcgen.MailMessage) MailMessageDetail {
	return MailMessageDetail{
		MailMessageSummary: messageSummaryFromRow(r),
		FromList:           decodeAddressSlice(r.FromJson),
		Cc:                 decodeAddressSlice(r.CcJson),
		Bcc:                decodeAddressSlice(r.BccJson),
		ReplyTo:            decodeAddressSlice(r.ReplyToJson),
		MessageID:          r.MessageIDHeader,
		InReplyTo:          r.InReplyTo,
		References:         decodeStringSlice(r.ReferencesJson),
		ListID:             r.ListID,
		Flags:              decodeStringSlice(r.FlagsJson),
		TextBody:           r.TextBody,
		Attachments:        decodeAttachmentSlice(r.AttachmentsJson),
		BodyFetched:        r.BodyFetched != 0,
	}
}

func mailMessageETag(messageID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, messageID, version)
}

func decodeAddressSlice(raw string) []MailAddress {
	if raw == "" || raw == "[]" {
		return []MailAddress{}
	}
	var out []MailAddress
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []MailAddress{}
	}
	return out
}

func decodeStringSlice(raw string) []string {
	if raw == "" || raw == "[]" {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func decodeAttachmentSlice(raw string) []MailAttachmentMeta {
	if raw == "" || raw == "[]" {
		return []MailAttachmentMeta{}
	}
	var out []MailAttachmentMeta
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []MailAttachmentMeta{}
	}
	return out
}

func setIMAPFlag(flags []string, flag string, present bool) []string {
	out := make([]string, 0, len(flags)+1)
	found := false
	for _, f := range flags {
		if strings.EqualFold(f, flag) {
			if present && !found {
				out = append(out, flag)
				found = true
			}
			continue
		}
		out = append(out, f)
	}
	if present && !found {
		out = append(out, flag)
	}
	slices.Sort(out)
	return out
}

func boolToInt64(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

func (s *Service) hasNoListHeaders(sha string) bool {
	s.noListHeadersMu.Lock()
	defer s.noListHeadersMu.Unlock()
	_, ok := s.noListHeaders[sha]
	return ok
}

func (s *Service) rememberNoListHeaders(sha string) {
	s.noListHeadersMu.Lock()
	defer s.noListHeadersMu.Unlock()
	if s.noListHeaders == nil || len(s.noListHeaders) >= maxNoListHeadersCache {
		s.noListHeaders = make(map[string]struct{}, 64)
	}
	s.noListHeaders[sha] = struct{}{}
}

// readRawHeaderBlock reads only the RFC 5322 header section from r, stopping
// at the first empty line (\r\n or \n) or maxBytes so message bodies and
// attachments are never decompressed.
func readRawHeaderBlock(r io.Reader, maxBytes int64) []byte {
	br := bufio.NewReader(io.LimitReader(r, maxBytes))
	var out bytes.Buffer
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			out.Write(line)
			if bytes.Equal(line, []byte("\r\n")) || bytes.Equal(line, []byte("\n")) {
				break
			}
		}
		if err != nil {
			break
		}
	}
	return out.Bytes()
}
