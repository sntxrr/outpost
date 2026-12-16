package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// ErrConversationNotFound indicates no conversation with the given ID has
// messages the User can see in the Workspace.
var ErrConversationNotFound = errors.New("Mail conversation not found.")

// maxParticipants is how many distinct senders a conversation row names.
const maxParticipants = 4

// MailConversationSummary is one row of GET /api/v1/mail/conversations: a
// conversation, shown at the place of its newest message in the folder or view.
type MailConversationSummary struct {
	ID        string `json:"id" doc:"Conversation identifier (thr_...)."`
	AccountID string `json:"account_id"`
	Subject   string `json:"subject" doc:"Subject of the conversation's first message."`
	Snippet   string `json:"snippet" doc:"Preview of the newest message in the folder or view."`
	// From is the sender of the newest message in the folder or view.
	From         *MailAddress  `json:"from,omitempty"`
	Participants []MailAddress `json:"participants" doc:"Distinct senders, oldest first, at most four."`
	MessageCount int64         `json:"message_count" doc:"Messages in the conversation; copies of one message in several folders count once."`
	UnreadCount  int64         `json:"unread_count"`
	IsRead         bool   `json:"is_read" doc:"True when no message in the conversation is unread."`
	IsFlagged      bool   `json:"is_flagged"`
	IsPinned       bool   `json:"is_pinned"`
	PinnedAt       string `json:"pinned_at,omitempty" doc:"When the conversation was last pinned inside Outpost (empty when not pinned)."`
	// HasAttachments is true when any message has an attachment.
	HasAttachments bool   `json:"has_attachments"`
	LatestAt       string `json:"latest_at" doc:"When the newest message in the folder or view arrived."`
	LatestID       string `json:"latest_message_id" doc:"The newest message in the folder or view (msg_...). Pages are keyed on it."`
	SortAt         string `json:"sort_at" doc:"Where the conversation sorts, newest first: latest_at, when it came back from Snooze, or when its linked draft was last edited, whichever is latest."`
	ResurfacedAt   string `json:"resurfaced_at,omitempty" doc:"When the conversation last came back from Snooze."`
	SnoozedUntil   string `json:"snoozed_until,omitempty" doc:"When the conversation comes back to the Inbox, while it is snoozed."`
	CanMoveToInbox bool   `json:"can_move_to_inbox,omitempty" doc:"True in mixed unified views (All Mail, Starred) and Rule-backed Mail Views when the conversation has at least one in-scope message outside the Inbox eligible for move_to_inbox."`
	HasDraft       bool   `json:"has_draft,omitempty" doc:"True when the conversation has at least one saved draft linked to it."`
	DraftCount     int64  `json:"draft_count,omitempty" doc:"Number of deduplicated saved drafts linked to the conversation."`
	DraftID        string `json:"draft_id,omitempty" doc:"Newest saved draft linked to the conversation (drf_... or msg_...)."`
	DraftSnippet   string `json:"draft_snippet,omitempty" doc:"Preview of the newest saved draft linked to the conversation."`
	DraftUpdatedAt string `json:"draft_updated_at,omitempty" doc:"When the newest saved draft linked to the conversation was last edited."`
}

// MailThreadDraftResource is one draft linked to a conversation: either an
// Outpost draft (kind="draft", id="drf_...") or an unowned remote draft synced
// from a provider's Drafts folder (kind="message", id="msg_...").
type MailThreadDraftResource struct {
	ID         string        `json:"id" doc:"Draft identifier (drf_...) for kind=draft or synced message identifier (msg_...) for kind=message."`
	Kind       string        `json:"kind" enum:"draft,message" doc:"Whether this draft lives in Outpost (draft) or is an unowned remote copy in Drafts (message)."`
	SourceKind string        `json:"source_kind" enum:",reply,reply_all,forward" doc:"reply, reply_all, forward, or empty for a remote draft."`
	To         []MailAddress `json:"to" nullable:"false"`
	Cc         []MailAddress `json:"cc" nullable:"false"`
	Subject    string        `json:"subject"`
	Snippet    string        `json:"snippet"`
	UpdatedAt  string        `json:"updated_at"`
}

// MailConversation is the reading-pane view of GET /api/v1/mail/conversations/{id}.
type MailConversation struct {
	ID        string `json:"id"`
	AccountID string `json:"account_id"`
	Subject   string `json:"subject"`
	// Messages lists each non-draft message once, newest first.
	Messages []MailConversationMessage `json:"messages"`
	// Drafts lists deduplicated thread-linked drafts, newest first.
	Drafts []MailThreadDraftResource `json:"drafts" nullable:"false" doc:"Deduplicated drafts linked to this conversation, newest first."`
	// FollowUp is the active (pending or due) Follow-up Reminder on this conversation, if any.
	FollowUp *MailActiveFollowUp `json:"follow_up,omitempty" doc:"Active (pending or due) Follow-up Reminder on this conversation, if any."`
	// Views lists the Mail View IDs this conversation currently belongs to.
	Views []string `json:"views,omitempty" doc:"Mail View IDs this conversation currently belongs to (union across its active messages)."`
}

// MailConversationMessage is one message of a conversation. Its fields come
// from the copy in the Inbox, else the copy in Sent, else any copy; IsRead,
// IsFlagged, and IsSent cover every copy.
type MailConversationMessage struct {
	MailMessageSummary
	CopyIDs []string `json:"copy_ids" doc:"Every stored copy of this message (msg_...), one per folder it is in."`
	IsSent  bool     `json:"is_sent" doc:"True when any stored copy sits in Sent, or when From matches a Mail Account email or Sending Identity in the Workspace and the message does not exist exclusively in Spam."`
	Views   []string `json:"views,omitempty" doc:"Mail View IDs this message currently belongs to (union across its active copies)."`
}

// ListConversationsParams filters and paginates GET /api/v1/mail/conversations.
type ListConversationsParams struct {
	AccountID string
	FolderID  string
	View      string
	Cursor    string
	Limit     int
}

// ListConversations returns the conversations with a message in a folder or
// view, newest first, keyset-paginated on the newest such message. Messages in
// Trash and Spam count only when the folder itself is Trash or Spam.
func (s *Service) ListConversations(ctx context.Context, workspaceID string, params ListConversationsParams) (pagination.Page[MailConversationSummary], error) {
	limit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[MailConversationSummary]{}, errors.Join(ErrInvalidMessage, err)
	}
	f, err := s.resolveMessageFilter(ctx, workspaceID, params.AccountID, params.FolderID, params.View, "", params.Cursor)
	if err != nil {
		return pagination.Page[MailConversationSummary]{}, err
	}
	var (
		heads          []conversationHead
		threadIDs      []string
		byThread       = map[string][]sqlcgen.ListMailConversationStatsRow{}
		draftByThread  map[string]threadDraftSummary
		canMoveToInbox map[string]bool
	)
	checkMoveToInbox := f.folderID == "" && (f.view == ViewAllMail || f.view == ViewFlagged)
	attachDrafts := f.folderRole != RoleDrafts && f.view != ViewDrafts && !showsHidden(f.folderRole)
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		var err error
		heads, err = s.listConversationHeadRows(ctx, q, workspaceID, f, int64(limit+1))
		if err != nil {
			return err
		}
		threadIDs = make([]string, 0, len(heads))
		for _, h := range heads {
			if h.row.ThreadID != "" {
				threadIDs = append(threadIDs, h.row.ThreadID)
			}
		}
		for _, chunk := range chunks(threadIDs) {
			rows, err := q.ListMailConversationStats(ctx, sqlcgen.ListMailConversationStatsParams{
				WorkspaceID:   workspaceID,
				ThreadIds:     chunk,
				IncludeHidden: boolToInt64(showsHidden(f.folderRole)),
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				byThread[r.ThreadID] = append(byThread[r.ThreadID], r)
			}
		}
		if attachDrafts && len(threadIDs) > 0 {
			draftByThread, err = listThreadDraftSummariesTx(ctx, tx, workspaceID, threadIDs)
			if err != nil {
				return err
			}
		}
		if checkMoveToInbox && len(threadIDs) > 0 {
			sc := triageScope{view: f.view}
			canMoveToInbox = map[string]bool{}
			for _, chunk := range chunks(threadIDs) {
				triageRows, err := q.ListMailTriageMessagesByThreads(ctx, sqlcgen.ListMailTriageMessagesByThreadsParams{
					WorkspaceID: workspaceID,
					ThreadIds:   chunk,
				})
				if err != nil {
					return err
				}
				for _, r := range triageRows {
					if sc.holds(r.MailMessage, r.FolderRole) && moveSourceAllowed(ActionMoveToInbox, r.FolderRole) {
						canMoveToInbox[r.MailMessage.ThreadID] = true
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return pagination.Page[MailConversationSummary]{}, err
	}
	items := make([]MailConversationSummary, 0, len(heads))
	for _, h := range heads {
		stats := byThread[h.row.ThreadID]
		item := conversationSummary(h.row, stats)
		if checkMoveToInbox {
			item.CanMoveToInbox = canMoveToInbox[h.row.ThreadID]
		}
		if attachDrafts && (h.row.IsDraft == 0 || len(stats) > 0) {
			if ds, ok := draftByThread[h.row.ThreadID]; ok {
				item.HasDraft = true
				item.DraftCount = ds.Count
				item.DraftID = ds.DraftID
				item.DraftSnippet = ds.Snippet
				item.DraftUpdatedAt = ds.UpdatedAt
			}
		}
		items = append(items, item)
	}
	if f.listsSnoozed() {
		until, err := s.snoozedUntil(ctx, workspaceID, threadIDs)
		if err != nil {
			return pagination.Page[MailConversationSummary]{}, err
		}
		for i := range items {
			items[i].SnoozedUntil = until[items[i].ID]
		}
	}
	return pagination.BuildPage(items, limit, func(c MailConversationSummary) pagination.Cursor {
		return encodeMailCursor(f.pinnedFirst(), c.PinnedAt, c.SortAt, c.LatestID)
	})
}

// GetConversation returns every non-draft message of a conversation once,
// newest first, along with any deduplicated drafts linked to the conversation.
// Messages whose only copies are in Trash or Spam are left out unless
// includeTrash is set.
func (s *Service) GetConversation(ctx context.Context, workspaceID, threadID string, includeTrash bool) (MailConversation, error) {
	if !id.IsValid(id.PrefixThread, threadID) {
		return MailConversation{}, ErrConversationNotFound
	}
	var (
		rows           []sqlcgen.ListMailConversationMessagesRow
		ownAddrs       map[string]bool
		drafts         []MailThreadDraftResource
		draftAccountID string
		activeFollowUp *MailActiveFollowUp
		viewsByMsg     map[string][]string
	)
	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		var err error
		rows, err = q.ListMailConversationMessages(ctx, sqlcgen.ListMailConversationMessagesParams{
			WorkspaceID:   workspaceID,
			ThreadIds:     []string{threadID},
			IncludeHidden: boolToInt64(includeTrash),
		})
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			// The conversation may have merged into another one since the link
			// was made; its old ID then names the one it joined.
			target, aerr := q.GetMailThreadAlias(ctx, sqlcgen.GetMailThreadAliasParams{
				WorkspaceID: workspaceID, OldThreadID: threadID,
			})
			if aerr != nil && !errors.Is(aerr, sql.ErrNoRows) {
				return aerr
			}
			if aerr == nil && target != "" && target != threadID {
				threadID = target
				rows, err = q.ListMailConversationMessages(ctx, sqlcgen.ListMailConversationMessagesParams{
					WorkspaceID:   workspaceID,
					ThreadIds:     []string{threadID},
					IncludeHidden: boolToInt64(includeTrash),
				})
				if err != nil {
					return err
				}
			}
		}
		drafts, draftAccountID, err = listConversationDraftsTx(ctx, tx, workspaceID, threadID)
		if err != nil {
			return err
		}
		if len(rows) == 0 && len(drafts) == 0 {
			return ErrConversationNotFound
		}
		if len(rows) > 0 {
			ownAddrs, err = workspaceOwnAddressesTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			msgIDs := make([]string, 0, len(rows))
			vipCandidates := make([]vipMessageCandidate, 0, len(rows))
			for _, r := range rows {
				msgIDs = append(msgIDs, r.MailMessage.ID)
				vipCandidates = append(vipCandidates, vipMessageCandidate{
					messageID:   r.MailMessage.ID,
					fromAddress: r.MailMessage.FromAddress,
					folderRole:  r.FolderRole,
					isDraft:     r.MailMessage.IsDraft != 0,
				})
			}
			viewsByMsg, err = activeViewsForMessagesTx(ctx, q, workspaceID, msgIDs)
			if err != nil {
				return err
			}
			if err := appendLiveVIPViewsTx(ctx, q, workspaceID, viewsByMsg, vipCandidates); err != nil {
				return err
			}
		}
		activeFollowUp, err = s.activeFollowUpForThreadTx(ctx, q, workspaceID, threadID)
		if err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return MailConversation{}, err
	}

	type group struct {
		best        sqlcgen.MailMessage
		bestRank    int
		copies      []string
		unread      bool
		flagged     bool
		pinnedAt    string
		hasSentCopy bool
		ownNonSpam  bool
	}
	var order []string
	groups := map[string]*group{}
	for _, r := range rows { // newest first
		m := r.MailMessage
		if m.IsDraft != 0 || r.FolderRole == RoleDrafts {
			continue
		}
		key := copyKey(m.ID, m.MessageIDHeader)
		g, ok := groups[key]
		rank := copyRank(r.FolderRole)
		if !ok {
			g = &group{best: m, bestRank: rank}
			groups[key] = g
			order = append(order, key)
		} else if rank < g.bestRank {
			g.best, g.bestRank = m, rank
		}
		g.copies = append(g.copies, m.ID)
		g.unread = g.unread || m.IsRead == 0
		g.flagged = g.flagged || m.IsFlagged != 0
		if m.PinnedAt > g.pinnedAt {
			g.pinnedAt = m.PinnedAt
		}
		if r.FolderRole == RoleSent {
			g.hasSentCopy = true
		}
		if r.FolderRole != RoleSpam && isOwnSender(m.FromAddress, ownAddrs) {
			g.ownNonSpam = true
		}
	}
	if len(order) == 0 && len(drafts) == 0 {
		return MailConversation{}, ErrConversationNotFound
	}
	// Newest first by the copy each message shows, so the time on screen and
	// the order agree even when a newer copy sits in another folder.
	sort.SliceStable(order, func(i, j int) bool {
		a, b := groups[order[i]].best, groups[order[j]].best
		if a.ReceivedAt != b.ReceivedAt {
			return a.ReceivedAt > b.ReceivedAt
		}
		return a.ID > b.ID
	})
	accountID := draftAccountID
	if len(rows) > 0 {
		accountID = rows[0].MailMessage.MailAccountID
	}
	conv := MailConversation{
		ID:        threadID,
		AccountID: accountID,
		Messages:  make([]MailConversationMessage, 0, len(order)),
		Drafts:    drafts,
		FollowUp:  activeFollowUp,
	}
	if conv.Drafts == nil {
		conv.Drafts = []MailThreadDraftResource{}
	}
	var convViews []string
	for _, key := range order {
		g := groups[key]
		sum := messageSummaryFromRow(g.best)
		sum.IsRead = !g.unread
		sum.IsFlagged = g.flagged
		sum.PinnedAt = g.pinnedAt
		sum.IsPinned = g.pinnedAt != ""
		var msgViews []string
		for _, copyID := range g.copies {
			msgViews = append(msgViews, viewsByMsg[copyID]...)
		}
		msgViews = sortMailViewIDs(msgViews)
		convViews = append(convViews, msgViews...)
		conv.Messages = append(conv.Messages, MailConversationMessage{
			MailMessageSummary: sum,
			CopyIDs:            g.copies,
			IsSent:             g.hasSentCopy || g.ownNonSpam,
			Views:              msgViews,
		})
	}
	conv.Views = sortMailViewIDs(convViews)
	if len(conv.Messages) > 0 {
		conv.Subject = conv.Messages[len(conv.Messages)-1].Subject
	} else if len(conv.Drafts) > 0 {
		conv.Subject = conv.Drafts[0].Subject
	}
	return conv, nil
}

// workspaceOwnAddressesTx returns the lowercased set of email addresses owned
// by the Workspace across every Mail Account and Sending Identity.
func workspaceOwnAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]bool, error) {
	own, err := ownAddressesTx(ctx, q, workspaceID, "")
	if err != nil {
		return nil, err
	}
	accounts, err := q.ListAllMailAccounts(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	for _, acct := range accounts {
		if addr := strings.ToLower(strings.TrimSpace(acct.Email)); addr != "" {
			own[addr] = true
		}
	}
	return own, nil
}

// listConversationDraftsTx returns deduplicated local Outpost drafts and
// unowned remote IMAP drafts linked to threadID (resolving mail_thread_aliases
// on read as defense-in-depth), ordered newest first, plus the account ID of
// the newest draft (used when a conversation holds only drafts).
func listConversationDraftsTx(ctx context.Context, tx *sql.Tx, workspaceID, threadID string) ([]MailThreadDraftResource, string, error) {
	const threadDraftsSQL = `
WITH thread_drafts (kind, id, account_id, source_kind, to_json, cc_json, subject, snippet, updated_at) AS (
    SELECT 'draft', d.id, d.mail_account_id, d.source_kind, d.to_json, d.cc_json, d.subject, d.snippet, d.updated_at
    FROM mail_drafts d
    WHERE d.workspace_id = ?
      AND d.thread_id <> ''
      AND (
          d.thread_id = ?
          OR EXISTS (
              SELECT 1 FROM mail_thread_aliases a
              WHERE a.workspace_id = d.workspace_id
                AND a.old_thread_id = d.thread_id
                AND a.thread_id = ?
          )
      )
    UNION ALL
    SELECT 'message', m.id, m.mail_account_id, '', m.to_json, m.cc_json, m.subject, m.snippet, m.received_at
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = ?
      AND f.role = 'drafts'
      AND (
          m.thread_id = ?
          OR EXISTS (
              SELECT 1 FROM mail_thread_aliases a
              WHERE a.workspace_id = m.workspace_id
                AND a.old_thread_id = m.thread_id
                AND a.thread_id = ?
          )
      )` + unownedRemoteDraftWhere + `
)
SELECT kind, id, account_id, source_kind, to_json, cc_json, subject, snippet, updated_at
FROM thread_drafts
ORDER BY updated_at DESC, id DESC`

	rows, err := tx.QueryContext(ctx, threadDraftsSQL, workspaceID, threadID, threadID, workspaceID, threadID, threadID)
	if err != nil {
		return nil, "", fmt.Errorf("list conversation drafts: %w", err)
	}
	defer rows.Close()

	out := []MailThreadDraftResource{}
	firstAccountID := ""
	for rows.Next() {
		var (
			item      MailThreadDraftResource
			accountID string
			toJSON    string
			ccJSON    string
		)
		if err := rows.Scan(&item.Kind, &item.ID, &accountID, &item.SourceKind, &toJSON, &ccJSON, &item.Subject, &item.Snippet, &item.UpdatedAt); err != nil {
			return nil, "", err
		}
		if firstAccountID == "" {
			firstAccountID = accountID
		}
		item.To = decodeAddressList(toJSON)
		item.Cc = decodeAddressList(ccJSON)
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	return out, firstAccountID, nil
}

// threadDraftSummary holds the deduplicated list-row draft metadata for one
// canonical conversation thread_id.
type threadDraftSummary struct {
	Count     int64
	DraftID   string
	Snippet   string
	UpdatedAt string
}

// listThreadDraftSummariesTx fetches deduplicated draft counts and newest-draft
// metadata for a batch of canonical threadIDs (combining mail_drafts and
// unowned remote mail_messages in RoleDrafts, resolving mail_thread_aliases).
func listThreadDraftSummariesTx(ctx context.Context, tx *sql.Tx, workspaceID string, threadIDs []string) (map[string]threadDraftSummary, error) {
	unique := dedupeStrings(threadIDs)
	out := make(map[string]threadDraftSummary)
	if len(unique) == 0 {
		return out, nil
	}
	const batchChunkSize = 150
	for len(unique) > 0 {
		n := min(len(unique), batchChunkSize)
		chunk := unique[:n]
		unique = unique[n:]

		placeholders := strings.Repeat(",?", len(chunk))[1:]
		query := fmt.Sprintf(`
WITH thread_drafts (canonical_thread_id, id, snippet, updated_at) AS (
    SELECT COALESCE(a.thread_id, d.thread_id), d.id, d.snippet, d.updated_at
    FROM mail_drafts d
    LEFT JOIN mail_thread_aliases a
        ON a.workspace_id = d.workspace_id
       AND a.old_thread_id = d.thread_id
    WHERE d.workspace_id = ?
      AND d.thread_id <> ''
      AND (
          d.thread_id IN (%s)
          OR a.thread_id IN (%s)
      )
    UNION ALL
    SELECT COALESCE(a.thread_id, m.thread_id), m.id, m.snippet, m.received_at
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    LEFT JOIN mail_thread_aliases a
        ON a.workspace_id = m.workspace_id
       AND a.old_thread_id = m.thread_id
    WHERE m.workspace_id = ?
      AND f.role = 'drafts'
      AND m.thread_id <> ''
      AND (
          m.thread_id IN (%s)
          OR a.thread_id IN (%s)
      )`+unownedRemoteDraftWhere+`
)
SELECT canonical_thread_id, id, snippet, updated_at
FROM thread_drafts
ORDER BY canonical_thread_id ASC, updated_at DESC, id DESC`, placeholders, placeholders, placeholders, placeholders)

		args := make([]any, 0, 2+4*len(chunk))
		args = append(args, workspaceID)
		for _, tid := range chunk {
			args = append(args, tid)
		}
		for _, tid := range chunk {
			args = append(args, tid)
		}
		args = append(args, workspaceID)
		for _, tid := range chunk {
			args = append(args, tid)
		}
		for _, tid := range chunk {
			args = append(args, tid)
		}

		rows, err := tx.QueryContext(ctx, query, args...)
		if err != nil {
			return nil, fmt.Errorf("list thread draft summaries: %w", err)
		}
		for rows.Next() {
			var tid, draftID, snippet, updatedAt string
			if err := rows.Scan(&tid, &draftID, &snippet, &updatedAt); err != nil {
				rows.Close()
				return nil, err
			}
			cur, exists := out[tid]
			if !exists {
				out[tid] = threadDraftSummary{
					Count:     1,
					DraftID:   draftID,
					Snippet:   snippet,
					UpdatedAt: updatedAt,
				}
			} else {
				cur.Count++
				out[tid] = cur
			}
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func conversationSummary(head sqlcgen.MailMessage, stats []sqlcgen.ListMailConversationStatsRow) MailConversationSummary {
	headSum := messageSummaryFromRow(head)
	c := MailConversationSummary{
		ID:             head.ThreadID,
		AccountID:      head.MailAccountID,
		Subject:        head.Subject,
		Snippet:        head.Snippet,
		From:           headSum.From,
		Participants:   []MailAddress{},
		IsFlagged:      head.IsFlagged != 0,
		IsPinned:       head.PinnedAt != "",
		PinnedAt:       head.PinnedAt,
		HasAttachments: head.HasAttachments != 0,
		LatestAt:       head.ReceivedAt,
		LatestID:       head.ID,
		SortAt:         headSum.SortAt,
		ResurfacedAt:   head.ResurfacedAt,
	}
	if len(stats) == 0 {
		// A message not yet in a conversation stands alone.
		c.MessageCount = 1
		if head.IsRead == 0 {
			c.UnreadCount = 1
		}
		if c.From != nil {
			c.Participants = append(c.Participants, *c.From)
		}
		c.IsRead = c.UnreadCount == 0
		return c
	}
	if stats[0].Subject != "" {
		c.Subject = stats[0].Subject
	}
	unread := map[string]bool{}
	seenSender := map[string]bool{}
	for _, r := range stats { // oldest first
		key := copyKey(r.ID, r.MessageIDHeader)
		if _, ok := unread[key]; !ok {
			unread[key] = false
		}
		if r.IsRead == 0 {
			unread[key] = true
		}
		c.IsFlagged = c.IsFlagged || r.IsFlagged != 0
		if r.PinnedAt > c.PinnedAt {
			c.PinnedAt = r.PinnedAt
		}
		c.HasAttachments = c.HasAttachments || r.HasAttachments != 0
		sender := strings.ToLower(r.FromAddress)
		if sender == "" {
			sender = r.FromName
		}
		if sender != "" && !seenSender[sender] && len(c.Participants) < maxParticipants {
			seenSender[sender] = true
			c.Participants = append(c.Participants, MailAddress{Name: r.FromName, Address: r.FromAddress})
		}
	}
	c.IsPinned = c.PinnedAt != ""
	c.MessageCount = int64(len(unread))
	for _, u := range unread {
		if u {
			c.UnreadCount++
		}
	}
	c.IsRead = c.UnreadCount == 0
	return c
}

// copyKey groups the copies of one message: copies share a Message-ID. A
// message with none stands alone.
func copyKey(rowID, messageIDHeader string) string {
	if k := strings.TrimSpace(messageIDHeader); k != "" {
		return "h:" + k
	}
	return "r:" + rowID
}

// copyRank orders the copies of a message by which to show: the Inbox copy,
// then the Sent copy, then any other.
func copyRank(folderRole string) int {
	switch folderRole {
	case RoleInbox:
		return 0
	case RoleSent:
		return 1
	case RoleTrash, RoleSpam:
		return 3
	default:
		return 2
	}
}

// showsHidden reports whether a folder with this role shows Trash and Spam copies.
func showsHidden(folderRole string) bool {
	return folderRole == RoleTrash || folderRole == RoleSpam
}
