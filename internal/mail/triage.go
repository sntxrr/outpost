package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Message actions a User can take from the list or the reader.
const (
	ActionArchive     = "archive"
	ActionTrash       = "trash"
	ActionDelete      = "delete"
	ActionSpam        = "spam"
	ActionNotSpam     = "not_spam"
	ActionMoveToInbox = "move_to_inbox"
	ActionMove        = "move"
	ActionMarkRead    = "mark_read"
	ActionMarkUnread  = "mark_unread"
	ActionFlag        = "flag"
	ActionUnflag      = "unflag"
	ActionPin         = "pin"
	ActionUnpin       = "unpin"
)

// ErrActionNotAllowed rejects an action the folder does not allow, such as
// deleting for good outside Trash and Spam.
var ErrActionNotAllowed = errors.New("This action is not allowed here.")

// ErrMessageMoving rejects a move or delete of a message whose last move has
// not reached the server yet.
var ErrMessageMoving = errors.New("This message is still being moved. Try again in a moment.")

// FolderRoleMissingError reports a Mail Account with no folder for the role
// an action moves mail to.
type FolderRoleMissingError struct {
	Role string
}

func (e *FolderRoleMissingError) Error() string {
	return fmt.Sprintf("This Mail Account has no %s folder. Choose one in Mail settings.", folderRoleTitle(e.Role))
}

func folderRoleTitle(role string) string {
	switch role {
	case RoleArchive:
		return "Archive"
	case RoleTrash:
		return "Trash"
	case RoleSpam:
		return "Spam"
	case RoleInbox:
		return "Inbox"
	case RoleSnoozed:
		return "Snoozed"
	default:
		return role
	}
}

// MessageActionParams names what to act on and how.
type MessageActionParams struct {
	Action               string
	MessageIDs           []string
	ConversationIDs      []string
	FolderID             string
	View                 string
	DestinationFolderID  string
	IsUndo               bool
	RevertMoveHistoryIDs []int64
	SkipMoveHistory      bool
}

// MailMessageActionResult lists the messages an action changed.
type MailMessageActionResult struct {
	MessageIDs []string       `json:"message_ids" doc:"Every stored message (msg_...) the action changed, moved or deleted."`
	Moved      []MovedMessage `json:"moved" doc:"Every message the action moved to another folder, with where it was before, so the action can be undone."`
}

// MovedMessage records where a moved message was before the move.
type MovedMessage struct {
	MessageID     string `json:"message_id" doc:"The stored message (msg_...) that moved. It keeps this ID in its new folder."`
	FromFolderID  string `json:"from_folder_id" doc:"The folder (mfld_...) the message was in before the move."`
	WasUnread     bool   `json:"was_unread" doc:"The message was unread before the move."`
	WasFlagged    bool   `json:"was_flagged,omitempty" doc:"The message was flagged before the move."`
	MoveHistoryID int64  `json:"move_history_id,omitempty" doc:"Recorded mail_move_history entry ID when this move was recorded as a manual move, passed back on Undo."`
}

// triageScope is the folder or unified view the User is looking at.
type triageScope struct {
	folder *sqlcgen.MailFolder
	view   string
}

// holds reports whether a message belongs to the list the User is looking at.
func (sc triageScope) holds(m sqlcgen.MailMessage, role string) bool {
	if sc.folder != nil {
		return m.FolderID == sc.folder.ID
	}
	switch sc.view {
	case ViewAllInboxes:
		return role == RoleInbox
	case ViewFlagged:
		return m.IsFlagged != 0 && !hiddenRole(role)
	case ViewDrafts:
		return role == RoleDrafts
	case ViewSent:
		return role == RoleSent
	case ViewSnoozed:
		return role == RoleSnoozed
	default:
		return !hiddenRole(role)
	}
}

func hiddenRole(role string) bool { return role == RoleTrash || role == RoleSpam }

// filingMarkReadPrefs holds the subset of user_preferences controlling whether
// filing actions mark unread mail as read. Defaults match internal/settings/preferences.go.
type filingMarkReadPrefs struct {
	MailMarkReadOnTrash   bool `json:"mail_mark_read_on_trash"`
	MailMarkReadOnArchive bool `json:"mail_mark_read_on_archive"`
	MailMarkReadOnMove    bool `json:"mail_mark_read_on_move"`
}

func defaultFilingMarkReadPrefs() filingMarkReadPrefs {
	return filingMarkReadPrefs{
		MailMarkReadOnTrash:   true,
		MailMarkReadOnArchive: true,
		MailMarkReadOnMove:    false,
	}
}

// filingMarkReadPrefsTx reads mail_mark_read_on_trash, mail_mark_read_on_archive,
// and mail_mark_read_on_move from the Workspace's user_preferences document.
func filingMarkReadPrefsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (filingMarkReadPrefs, error) {
	prefs := defaultFilingMarkReadPrefs()
	row, err := q.GetPreferences(ctx, workspaceID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return prefs, nil
	case err != nil:
		return prefs, err
	default:
		var doc struct {
			MailMarkReadOnTrash   *bool `json:"mail_mark_read_on_trash"`
			MailMarkReadOnArchive *bool `json:"mail_mark_read_on_archive"`
			MailMarkReadOnMove    *bool `json:"mail_mark_read_on_move"`
		}
		if json.Unmarshal([]byte(row.Document), &doc) == nil {
			if doc.MailMarkReadOnTrash != nil {
				prefs.MailMarkReadOnTrash = *doc.MailMarkReadOnTrash
			}
			if doc.MailMarkReadOnArchive != nil {
				prefs.MailMarkReadOnArchive = *doc.MailMarkReadOnArchive
			}
			if doc.MailMarkReadOnMove != nil {
				prefs.MailMarkReadOnMove = *doc.MailMarkReadOnMove
			}
		}
		return prefs, nil
	}
}

// filingFlagChanges returns whether moving mail with action into a folder of
// destRole marks it read and/or clears its flagged state.
func filingFlagChanges(action, destRole string, prefs filingMarkReadPrefs) (markRead, clearFlag bool) {
	switch {
	case action == ActionSpam || destRole == RoleSpam:
		return true, true
	case action == ActionTrash || destRole == RoleTrash:
		return prefs.MailMarkReadOnTrash, true
	case action == ActionArchive || destRole == RoleArchive:
		return prefs.MailMarkReadOnArchive, false
	case action == ActionNotSpam || action == ActionMoveToInbox || action == actionSnooze || action == actionUnsnooze || destRole == RoleInbox || destRole == RoleSnoozed:
		return false, false
	case action == ActionMove:
		return prefs.MailMarkReadOnMove, false
	default:
		return false, false
	}
}

// triageRow is one stored message an action touches.
type triageRow struct {
	m        sqlcgen.MailMessage
	role     string
	explicit bool
}

// triageRun collects what one action changed, for the change log and the
// count events sent after the transaction.
type triageRun struct {
	s        *Service
	q        *sqlcgen.Queries
	ws       string
	nowStr   string
	changed  []string
	moved    []MovedMessage
	last     wsync.Change
	touched  map[string]map[string]bool // account -> folder IDs
	folders  map[string]sqlcgen.MailFolder
	resyncs  map[string]bool
	accounts map[string]bool
	local    map[string]*sqlcgen.MailAccount // local (POP3) accounts; see pop3_triage.go
	// unseen names messages a move brings back unread, so the move job
	// clears their read flag on the server too.
	unseen map[string]bool
	// enabledViewRules caches workspace enabled rules across messages in a batch.
	enabledViewRulesLoaded bool
	enabledViewRules       []MailRuleResource
}

func (r *triageRun) classifyMessageViews(ctx context.Context, msg sqlcgen.MailMessage, folderRole string) error {
	if !r.enabledViewRulesLoaded {
		rules, err := loadEnabledRulesForViewsTx(ctx, r.q, r.ws)
		if err != nil {
			return err
		}
		r.enabledViewRules = rules
		r.enabledViewRulesLoaded = true
	}
	_, err := r.s.classifyAndSyncMessageViewsWithRulesTx(ctx, r.q, r.ws, msg, folderRole, r.enabledViewRules, r.nowStr)
	return err
}

// ActOnMessages applies an action locally at once, records the change and
// queues the server write in the same transaction.
func (s *Service) ActOnMessages(ctx context.Context, workspaceID, userID string, p MessageActionParams) (MailMessageActionResult, error) {
	switch p.Action {
	case ActionArchive, ActionTrash, ActionDelete, ActionSpam, ActionNotSpam, ActionMoveToInbox, ActionMove,
		ActionMarkRead, ActionMarkUnread, ActionFlag, ActionUnflag, ActionPin, ActionUnpin:
	default:
		return MailMessageActionResult{}, fmt.Errorf("%w: unknown action %q", ErrInvalidMessage, p.Action)
	}
	if len(p.MessageIDs) == 0 && len(p.ConversationIDs) == 0 {
		return MailMessageActionResult{}, fmt.Errorf("%w: name at least one message or conversation", ErrInvalidMessage)
	}
	if p.Action == ActionMove && p.DestinationFolderID == "" {
		return MailMessageActionResult{}, fmt.Errorf("%w: move needs destination_folder_id", ErrInvalidMessage)
	}
	for _, mid := range p.MessageIDs {
		if !id.IsValid(id.PrefixMessage, mid) {
			return MailMessageActionResult{}, ErrMessageNotFound
		}
	}
	for _, tid := range p.ConversationIDs {
		if !id.IsValid(id.PrefixThread, tid) {
			return MailMessageActionResult{}, ErrConversationNotFound
		}
	}

	var run *triageRun
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		run = s.newTriageRun(q, workspaceID)
		scope, err := run.scope(ctx, p)
		if err != nil {
			return err
		}
		rows, err := run.rows(ctx, p, scope)
		if err != nil {
			return err
		}
		switch p.Action {
		case ActionMarkRead, ActionMarkUnread, ActionFlag, ActionUnflag:
			return run.mark(ctx, p.Action, rows, scope)
		case ActionPin, ActionUnpin:
			return run.pin(ctx, p.Action, rows, scope)
		case ActionDelete:
			return run.delete(ctx, rows, scope)
		default:
			return run.move(ctx, p, rows, scope)
		}
	})
	if err != nil {
		return MailMessageActionResult{}, err
	}
	run.publishCounts(ctx)
	if run.last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(run.last)
	}
	return MailMessageActionResult{MessageIDs: run.changed, Moved: run.movedList()}, nil
}

// noteMove remembers where a message was before this run moved it.
func (r *triageRun) noteMove(m sqlcgen.MailMessage, historyID int64) {
	r.moved = append(r.moved, MovedMessage{
		MessageID:     m.ID,
		FromFolderID:  m.FolderID,
		WasUnread:     m.IsRead == 0,
		WasFlagged:    m.IsFlagged != 0,
		MoveHistoryID: historyID,
	})
}

// movedList is never nil, so the result always lists moved messages.
func (r *triageRun) movedList() []MovedMessage {
	if r.moved == nil {
		return []MovedMessage{}
	}
	return r.moved
}

func (r *triageRun) scope(ctx context.Context, p MessageActionParams) (triageScope, error) {
	if p.FolderID == "" {
		return triageScope{view: p.View}, nil
	}
	f, err := r.folder(ctx, p.FolderID)
	if err != nil {
		return triageScope{}, err
	}
	return triageScope{folder: &f}, nil
}

func (r *triageRun) folder(ctx context.Context, folderID string) (sqlcgen.MailFolder, error) {
	if f, ok := r.folders[folderID]; ok {
		return f, nil
	}
	if !id.IsValid(id.PrefixMailFolder, folderID) {
		return sqlcgen.MailFolder{}, ErrFolderNotFound
	}
	f, err := r.q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: r.ws, ID: folderID})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailFolder{}, ErrFolderNotFound
	}
	if err != nil {
		return sqlcgen.MailFolder{}, err
	}
	r.folders[folderID] = f
	return f, nil
}

// rows loads the named messages, then every message of the named
// conversations, each once.
func (r *triageRun) rows(ctx context.Context, p MessageActionParams, sc triageScope) ([]triageRow, error) {
	var out []triageRow
	seen := map[string]bool{}
	if len(p.MessageIDs) > 0 {
		got, err := r.q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{WorkspaceID: r.ws, Ids: p.MessageIDs})
		if err != nil {
			return nil, err
		}
		byID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(got))
		for _, g := range got {
			byID[g.MailMessage.ID] = g
		}
		for _, mid := range p.MessageIDs {
			g, ok := byID[mid]
			if !ok {
				return nil, ErrMessageNotFound
			}
			if seen[mid] {
				continue
			}
			seen[mid] = true
			out = append(out, triageRow{m: g.MailMessage, role: g.FolderRole, explicit: true})
		}
	}
	draftScope := (sc.folder != nil && sc.folder.Role == RoleDrafts) || sc.view == ViewDrafts
	hiddenScope := sc.folder != nil && hiddenRole(sc.folder.Role)
	for _, tid := range p.ConversationIDs {
		thread, err := r.threadRows(ctx, tid)
		if err != nil {
			return nil, err
		}
		for _, row := range thread {
			// Triage on a conversation operates on real messages only and leaves
			// unsent drafts intact in Drafts (unless explicitly scoped to Drafts).
			// In Trash or Spam, trashed/spammed draft copies remain actionable so
			// Restore, Move, and Delete forever still work on them.
			if !draftScope && (row.role == RoleDrafts || (!hiddenScope && row.m.IsDraft != 0)) {
				continue
			}
			if seen[row.m.ID] {
				continue
			}
			seen[row.m.ID] = true
			out = append(out, row)
		}
	}
	return out, nil
}

// threadRows lists a conversation's messages, newest first, following the
// alias a merged conversation leaves behind.
func (r *triageRun) threadRows(ctx context.Context, threadID string) ([]triageRow, error) {
	load := func(tid string) ([]triageRow, error) {
		got, err := r.q.ListMailTriageMessagesByThreads(ctx, sqlcgen.ListMailTriageMessagesByThreadsParams{WorkspaceID: r.ws, ThreadIds: []string{tid}})
		if err != nil {
			return nil, err
		}
		out := make([]triageRow, 0, len(got))
		for _, g := range got {
			out = append(out, triageRow{m: g.MailMessage, role: g.FolderRole})
		}
		return out, nil
	}
	rows, err := load(threadID)
	if err != nil || len(rows) > 0 {
		return rows, err
	}
	target, err := r.q.GetMailThreadAlias(ctx, sqlcgen.GetMailThreadAliasParams{WorkspaceID: r.ws, OldThreadID: threadID})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && target == threadID) {
		return nil, ErrConversationNotFound
	}
	if err != nil {
		return nil, err
	}
	rows, err = load(target)
	if err == nil && len(rows) == 0 {
		return nil, ErrConversationNotFound
	}
	return rows, err
}

// moveSourceAllowed says whether an action moves a message out of a folder
// with this role. Mail already where the action sends it, and Sent and
// Drafts for archive and spam, stay put.
func moveSourceAllowed(action, role string) bool {
	switch action {
	case ActionArchive:
		return role != RoleArchive && role != RoleSent && role != RoleDrafts
	case ActionTrash:
		return role != RoleTrash
	case ActionSpam:
		return role != RoleSpam && role != RoleSent && role != RoleDrafts
	case ActionNotSpam:
		return role == RoleSpam
	case ActionMoveToInbox:
		return role == RoleTrash || role == RoleArchive || role == ""
	case actionSnooze:
		return role != RoleSnoozed && role != RoleSent && role != RoleDrafts && !hiddenRole(role)
	case actionUnsnooze:
		return role == RoleSnoozed
	default:
		return true
	}
}

func moveDestinationRole(action string) string {
	switch action {
	case ActionArchive:
		return RoleArchive
	case ActionTrash:
		return RoleTrash
	case ActionSpam:
		return RoleSpam
	case ActionNotSpam, ActionMoveToInbox, actionUnsnooze:
		return RoleInbox
	case actionSnooze:
		return RoleSnoozed
	default:
		return ""
	}
}

// destination finds the folder a move sends one account's mail to.
func (r *triageRun) destination(ctx context.Context, p MessageActionParams, accountID string, cache map[string]sqlcgen.MailFolder) (sqlcgen.MailFolder, error) {
	if d, ok := cache[accountID]; ok {
		return d, nil
	}
	var dest sqlcgen.MailFolder
	if p.Action == ActionMove {
		f, err := r.folder(ctx, p.DestinationFolderID)
		if err != nil {
			return sqlcgen.MailFolder{}, err
		}
		// Mail goes into Snoozed only by snoozing it, which sets its wake time.
		if f.MailAccountID != accountID || !f.Selectable || f.Role == RoleSnoozed {
			return sqlcgen.MailFolder{}, ErrActionNotAllowed
		}
		dest = f
	} else {
		role := moveDestinationRole(p.Action)
		folders, err := r.q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: r.ws, MailAccountID: accountID})
		if err != nil {
			return sqlcgen.MailFolder{}, err
		}
		i := slices.IndexFunc(folders, func(f sqlcgen.MailFolder) bool { return f.Role == role && f.Selectable })
		if i < 0 {
			return sqlcgen.MailFolder{}, &FolderRoleMissingError{Role: role}
		}
		dest = folders[i]
	}
	cache[accountID] = dest
	r.folders[dest.ID] = dest
	return dest, nil
}

func (r *triageRun) move(ctx context.Context, p MessageActionParams, rows []triageRow, sc triageScope) error {
	if p.Action == ActionMove {
		if _, err := r.folder(ctx, p.DestinationFolderID); err != nil {
			return err
		}
	}
	prefs, err := filingMarkReadPrefsTx(ctx, r.q, r.ws)
	if err != nil {
		return err
	}
	dests := map[string]sqlcgen.MailFolder{}
	groups := map[string]*moveJobPayload{}
	var order []string
	var movedThreads []string
	var trashedMsgIDs []string
	var trashedThreadIDs []string
	wantRecordHistory := p.Action == ActionMove && !p.IsUndo && !p.SkipMoveHistory
	historyAccounts := map[string]bool{}
	var undoneMessages []sqlcgen.MailMessage
	for _, row := range rows {
		m := row.m
		if !row.explicit && !sc.holds(m, row.role) {
			continue
		}
		if !moveSourceAllowed(p.Action, row.role) {
			if row.explicit && p.Action == ActionNotSpam {
				return ErrActionNotAllowed
			}
			continue
		}
		dest, err := r.destination(ctx, p, m.MailAccountID, dests)
		if err != nil {
			return err
		}
		if m.FolderID == dest.ID {
			continue
		}
		if m.Uidvalidity == 0 {
			return ErrMessageMoving
		}
		markRead, clearFlag := filingFlagChanges(p.Action, dest.Role, prefs)
		recordThisMove := wantRecordHistory && isRecordableMoveDestRole(dest.Role)
		if local, err := r.localAccount(ctx, m.MailAccountID); err != nil || local != nil {
			var moved bool
			if err == nil {
				moved, err = r.moveLocal(ctx, m, dest, markRead, clearFlag, recordThisMove)
			}
			if err != nil {
				return err
			}
			if moved {
				if recordThisMove {
					historyAccounts[m.MailAccountID] = true
				}
				if p.IsUndo {
					undoneMessages = append(undoneMessages, m)
				}
				if dest.Role == RoleTrash {
					trashedMsgIDs = append(trashedMsgIDs, m.ID)
					if m.ThreadID != "" {
						trashedThreadIDs = append(trashedThreadIDs, m.ThreadID)
					}
				}
			}
			if m.ThreadID != "" {
				movedThreads = append(movedThreads, m.ThreadID)
			}
			continue
		}
		minUID, err := r.q.NextMailPlaceholderUID(ctx, sqlcgen.NextMailPlaceholderUIDParams{WorkspaceID: r.ws, FolderID: dest.ID})
		if err != nil {
			return err
		}
		placeholder := min(minUID, 0) - 1
		n, err := r.q.SetMailMessageLocation(ctx, sqlcgen.SetMailMessageLocationParams{
			FolderID:        dest.ID,
			Uidvalidity:     0,
			Uid:             placeholder,
			UpdatedAt:       r.nowStr,
			WorkspaceID:     r.ws,
			ID:              m.ID,
			FromFolderID:    m.FolderID,
			FromUidvalidity: m.Uidvalidity,
			FromUid:         m.Uid,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			continue
		}
		if !isRuleViewExcludedFolderRole(dest.Role) && m.IsDraft == 0 {
			movedMsg := m
			movedMsg.FolderID = dest.ID
			if err := r.classifyMessageViews(ctx, movedMsg, dest.Role); err != nil {
				return err
			}
		}
		if m.ThreadID != "" {
			movedThreads = append(movedThreads, m.ThreadID)
		}
		if dest.Role == RoleTrash {
			trashedMsgIDs = append(trashedMsgIDs, m.ID)
			if m.ThreadID != "" {
				trashedThreadIDs = append(trashedThreadIDs, m.ThreadID)
			}
		}
		var historyID int64
		if recordThisMove {
			historyID, err = recordManualMoveHistoryTx(ctx, r.q, r.ws, m, dest.ID, r.nowStr)
			if err != nil {
				return err
			}
			historyAccounts[m.MailAccountID] = true
		}
		if p.IsUndo {
			undoneMessages = append(undoneMessages, m)
		}
		r.noteMove(m, historyID)
		version, err := r.applyMoveLocalFlags(ctx, m, markRead, clearFlag)
		if err != nil {
			return err
		}
		key := m.MailAccountID + "|" + m.FolderID + "|" + fmt.Sprint(m.Uidvalidity) + "|" + dest.ID
		g, ok := groups[key]
		if !ok {
			g = &moveJobPayload{
				AccountID:      m.MailAccountID,
				SourceFolderID: m.FolderID,
				UIDValidity:    m.Uidvalidity,
				DestFolderID:   dest.ID,
			}
			groups[key] = g
			order = append(order, key)
		}
		g.Items = append(g.Items, moveJobItem{
			MessageID:       m.ID,
			UID:             m.Uid,
			MessageIDHeader: m.MessageIDHeader,
			PlaceholderUID:  placeholder,
			Seen:            markRead,
			WasUnread:       m.IsRead == 0,
			Unflag:          clearFlag,
			WasFlagged:      m.IsFlagged != 0,
			Unseen:          r.unseen[m.ID],
			MoveHistoryID:   historyID,
		})
		r.touch(m.MailAccountID, m.FolderID, dest.ID)
		if err := r.record(ctx, m.ID, dest.ID, version, wsync.OpUpsert); err != nil {
			return err
		}
	}
	if p.IsUndo && len(undoneMessages) > 0 {
		if err := revertMoveHistoryTx(ctx, r.q, r.ws, undoneMessages, p.RevertMoveHistoryIDs); err != nil {
			return err
		}
	}
	for _, acctID := range sortedKeys(historyAccounts) {
		if err := pruneMoveHistoryForAccountTx(ctx, r.q, r.ws, acctID, r.s.clock.Now().UTC()); err != nil {
			return err
		}
	}
	for _, key := range order {
		if err := r.s.enqueueMoveTx(ctx, r.q, r.ws, KindMoveMessages, groups[key]); err != nil {
			return err
		}
	}
	if len(trashedMsgIDs) > 0 || len(trashedThreadIDs) > 0 {
		var explicitConvIDs []string
		for _, tid := range trashedThreadIDs {
			if slices.Contains(p.ConversationIDs, tid) {
				explicitConvIDs = append(explicitConvIDs, tid)
			}
		}
		if err := r.s.cancelFollowUpsForTrashedOrDeletedTx(ctx, r.q, r.ws, trashedMsgIDs, explicitConvIDs, trashedThreadIDs, r.nowStr); err != nil {
			return err
		}
	}
	if err := syncThreadsDraftBumpTx(ctx, r.q, r.ws, movedThreads); err != nil {
		return err
	}
	return r.refreshCounts(ctx)
}

// applyMoveLocalFlags applies the read and flag updates a move carries (such
// as marking read and clearing flags when moving to Trash or Spam) in one DB
// write without queueing a separate flag job. It returns the message's version
// after the move and any local flag update.
func (r *triageRun) applyMoveLocalFlags(ctx context.Context, m sqlcgen.MailMessage, markRead, clearFlag bool) (int64, error) {
	needRead := markRead && m.IsRead == 0
	needUnflag := clearFlag && m.IsFlagged != 0
	if !needRead && !needUnflag {
		return m.Version + 1, nil
	}
	read := m.IsRead != 0 || needRead
	flagged := m.IsFlagged != 0 && !needUnflag
	flags := decodeStringSlice(m.FlagsJson)
	if needRead {
		flags = setIMAPFlag(flags, string(imap.FlagSeen), true)
	}
	if needUnflag {
		flags = setIMAPFlag(flags, string(imap.FlagFlagged), false)
	}
	raw, err := json.Marshal(flags)
	if err != nil {
		return 0, err
	}
	updated, err := r.q.UpdateMailMessageLocalFlags(ctx, sqlcgen.UpdateMailMessageLocalFlagsParams{
		FlagsJson:   string(raw),
		IsRead:      boolToInt64(read),
		IsFlagged:   boolToInt64(flagged),
		UpdatedAt:   r.nowStr,
		WorkspaceID: r.ws,
		ID:          m.ID,
	})
	if err != nil {
		return 0, err
	}
	return updated.Version, nil
}

// setLocalReadFlag updates a message's local \Seen flag and is_read column
// inside the current triage transaction without queueing a separate flag job.
func (r *triageRun) setLocalReadFlag(ctx context.Context, m sqlcgen.MailMessage, read bool) (sqlcgen.MailMessage, error) {
	flags, err := json.Marshal(setIMAPFlag(decodeStringSlice(m.FlagsJson), string(imap.FlagSeen), read))
	if err != nil {
		return sqlcgen.MailMessage{}, err
	}
	return r.q.UpdateMailMessageLocalFlags(ctx, sqlcgen.UpdateMailMessageLocalFlagsParams{
		FlagsJson:   string(flags),
		IsRead:      boolToInt64(read),
		IsFlagged:   m.IsFlagged,
		UpdatedAt:   r.nowStr,
		WorkspaceID: r.ws,
		ID:          m.ID,
	})
}

func (r *triageRun) delete(ctx context.Context, rows []triageRow, sc triageScope) error {
	if sc.folder == nil && len(rows) > 0 && slices.ContainsFunc(rows, func(row triageRow) bool { return !row.explicit }) {
		// Unified views never show Trash or Spam.
		return ErrActionNotAllowed
	}
	if sc.folder != nil && !hiddenRole(sc.folder.Role) {
		return ErrActionNotAllowed
	}
	groups := map[string]*deleteJobPayload{}
	var order []string
	var deletedMsgIDs []string
	var deletedThreadIDs []string
	for _, row := range rows {
		m := row.m
		if !hiddenRole(row.role) {
			if row.explicit {
				return ErrActionNotAllowed
			}
			continue
		}
		if !row.explicit && !sc.holds(m, row.role) {
			continue
		}
		if m.Uidvalidity == 0 {
			return ErrMessageMoving
		}
		if err := r.q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{WorkspaceID: r.ws, ID: m.ID}); err != nil {
			return err
		}
		deletedMsgIDs = append(deletedMsgIDs, m.ID)
		if m.ThreadID != "" {
			deletedThreadIDs = append(deletedThreadIDs, m.ThreadID)
		}
		if local, err := r.localAccount(ctx, m.MailAccountID); err != nil {
			return err
		} else if local != nil {
			if err := r.s.forgetLocalMessagesTx(ctx, r.q, r.ws, *local, []sqlcgen.MailMessage{m}); err != nil {
				return err
			}
			r.touch(m.MailAccountID, m.FolderID)
			if err := r.record(ctx, m.ID, m.FolderID, 0, wsync.OpDelete); err != nil {
				return err
			}
			continue
		}
		key := m.FolderID + "|" + fmt.Sprint(m.Uidvalidity)
		g, ok := groups[key]
		if !ok {
			g = &deleteJobPayload{AccountID: m.MailAccountID, FolderID: m.FolderID, UIDValidity: m.Uidvalidity}
			groups[key] = g
			order = append(order, key)
		}
		g.Items = append(g.Items, deleteJobItem{MessageID: m.ID, UID: m.Uid})
		r.touch(m.MailAccountID, m.FolderID)
		if err := r.record(ctx, m.ID, m.FolderID, 0, wsync.OpDelete); err != nil {
			return err
		}
	}
	if len(deletedMsgIDs) > 0 || len(deletedThreadIDs) > 0 {
		if err := r.s.cancelFollowUpsForTrashedOrDeletedTx(ctx, r.q, r.ws, deletedMsgIDs, nil, deletedThreadIDs, r.nowStr); err != nil {
			return err
		}
	}
	for _, key := range order {
		if err := r.s.enqueueMoveTx(ctx, r.q, r.ws, KindDeleteMessages, groups[key]); err != nil {
			return err
		}
	}
	return r.refreshCounts(ctx)
}

// markTargets picks the messages a mark or flag action changes. Named
// messages are taken as they are. A conversation is read or unflagged as a
// whole; marking it unread or flagging it changes its newest message.
func markTargets(action string, rows []triageRow, sc triageScope) []sqlcgen.MailMessage {
	var out []sqlcgen.MailMessage
	showHidden := sc.folder != nil && hiddenRole(sc.folder.Role)
	threads := map[string][]sqlcgen.MailMessage{}
	var threadOrder []string
	for _, row := range rows {
		if row.explicit {
			out = append(out, row.m)
			continue
		}
		if hiddenRole(row.role) && !showHidden {
			continue
		}
		if _, ok := threads[row.m.ThreadID]; !ok {
			threadOrder = append(threadOrder, row.m.ThreadID)
		}
		threads[row.m.ThreadID] = append(threads[row.m.ThreadID], row.m) // newest first
	}
	for _, tid := range threadOrder {
		msgs := threads[tid]
		switch action {
		case ActionMarkRead, ActionUnflag:
			out = append(out, msgs...)
		default:
			newest := copyKey(msgs[0].ID, msgs[0].MessageIDHeader)
			for _, m := range msgs {
				if copyKey(m.ID, m.MessageIDHeader) == newest {
					out = append(out, m)
				}
			}
		}
	}
	return out
}

// pendingFlagPrior records which \Seen and \Flagged values appear in pending
// store_flags jobs' PriorFlags for one message.
type pendingFlagPrior struct {
	hasSeenTrue, hasSeenFalse       bool
	hasFlaggedTrue, hasFlaggedFalse bool
}

// pendingFlagPriorsTx reads the PriorFlags carried by queued or running
// mail.store_flags jobs in ws for messages in targetIDs, so a second flag
// action queued before the first reaches IMAP does not treat the first
// action's unapplied flag as a server conflict (for example Undo calling
// mark_unread immediately followed by flag). Unrelated jobs are skipped before
// JSON decoding when the target batch is small.
func pendingFlagPriorsTx(ctx context.Context, q *sqlcgen.Queries, ws string, targetIDs map[string]bool) (map[string]pendingFlagPrior, error) {
	if len(targetIDs) == 0 {
		return nil, nil
	}
	rows, err := q.ListPendingMailFlagWrites(ctx, sql.NullString{String: ws, Valid: true})
	if err != nil {
		return nil, err
	}
	var quickIDs []string
	if len(targetIDs) <= 8 {
		quickIDs = make([]string, 0, len(targetIDs))
		for mid := range targetIDs {
			quickIDs = append(quickIDs, mid)
		}
	}
	out := make(map[string]pendingFlagPrior)
	for _, r := range rows {
		if len(quickIDs) > 0 {
			matched := false
			for _, mid := range quickIDs {
				if strings.Contains(r.PayloadJson, mid) {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		var p storeFlagsPayload
		if json.Unmarshal([]byte(r.PayloadJson), &p) != nil {
			continue
		}
		for _, it := range p.Items {
			if it.FolderID == "" || !targetIDs[it.MessageID] {
				continue
			}
			fp := flagPairOf(it.PriorFlags)
			cur := out[it.MessageID]
			if fp.seen {
				cur.hasSeenTrue = true
			} else {
				cur.hasSeenFalse = true
			}
			if fp.flagged {
				cur.hasFlaggedTrue = true
			} else {
				cur.hasFlaggedFalse = true
			}
			out[it.MessageID] = cur
		}
	}
	return out, nil
}

// priorFlagsWithPending builds the PriorFlags baseline for a new store_flags
// item. For the flag this action leaves untouched, if a pending store_flags job
// still has an unapplied change on that flag, prior carries the pre-change
// server value so the new job reconciles both flags instead of misreading the
// unapplied server flag as another device's conflict.
//
// Trade-off: on a non-CONDSTORE server, if an older unrelated store_flags job
// is stuck in retry backoff while a newer job already changed the untouched
// flag and another device then changed it back, inheriting the stuck job's
// prior causes this job to treat the untouched flag as intended and overwrite
// the other device's change. On CONDSTORE servers, mod-sequence checks still
// detect the other device's newer change and let the server win.
func priorFlagsWithPending(flagsJSON string, origRead, origFlagged, changingRead, changingFlagged bool, pend pendingFlagPrior, hasPending bool) []string {
	prior := storedFlags(flagsJSON)
	if !hasPending {
		return prior
	}
	if !changingRead {
		if origRead && pend.hasSeenFalse {
			prior = setIMAPFlag(prior, string(imap.FlagSeen), false)
		} else if !origRead && pend.hasSeenTrue {
			prior = setIMAPFlag(prior, string(imap.FlagSeen), true)
		}
	}
	if !changingFlagged {
		if origFlagged && pend.hasFlaggedFalse {
			prior = setIMAPFlag(prior, string(imap.FlagFlagged), false)
		} else if !origFlagged && pend.hasFlaggedTrue {
			prior = setIMAPFlag(prior, string(imap.FlagFlagged), true)
		}
	}
	return prior
}

func (r *triageRun) mark(ctx context.Context, action string, rows []triageRow, sc triageScope) error {
	targets := markTargets(action, rows, sc)
	var (
		pendingPriors map[string]pendingFlagPrior
		loadedPending bool
	)
	targetIDs := make(map[string]bool, len(targets))
	for _, m := range targets {
		targetIDs[m.ID] = true
	}
	jobsByAccount := map[string]*storeFlagsPayload{}
	var order []string
	for _, m := range targets {
		origRead, origFlagged := m.IsRead != 0, m.IsFlagged != 0
		read, flagged := origRead, origFlagged
		switch action {
		case ActionMarkRead:
			read = true
		case ActionMarkUnread:
			read = false
		case ActionFlag:
			flagged = true
		case ActionUnflag:
			flagged = false
		}
		if read == origRead && flagged == origFlagged {
			continue
		}
		local, err := r.localAccount(ctx, m.MailAccountID)
		if err != nil {
			return err
		}
		var prior []string
		if local == nil && r.s.jobs != nil {
			if !loadedPending {
				pendingPriors, err = pendingFlagPriorsTx(ctx, r.q, r.ws, targetIDs)
				if err != nil {
					return err
				}
				loadedPending = true
			}
			pend, hasPending := pendingPriors[m.ID]
			prior = priorFlagsWithPending(m.FlagsJson, origRead, origFlagged, read != origRead, flagged != origFlagged, pend, hasPending)
		}
		flags := setIMAPFlag(setIMAPFlag(decodeStringSlice(m.FlagsJson), string(imap.FlagSeen), read), string(imap.FlagFlagged), flagged)
		flagsJSON, err := json.Marshal(flags)
		if err != nil {
			return err
		}
		updated, err := r.q.UpdateMailMessageLocalFlags(ctx, sqlcgen.UpdateMailMessageLocalFlagsParams{
			FlagsJson:   string(flagsJSON),
			IsRead:      boolToInt64(read),
			IsFlagged:   boolToInt64(flagged),
			UpdatedAt:   r.nowStr,
			WorkspaceID: r.ws,
			ID:          m.ID,
		})
		if err != nil {
			return err
		}
		if local == nil {
			var base int64
			if m.Uidvalidity != 0 {
				f, err := r.folder(ctx, m.FolderID)
				if err != nil {
					return err
				}
				base = max(m.Modseq, f.HighestModseq)
			}
			pl, ok := jobsByAccount[m.MailAccountID]
			if !ok {
				pl = &storeFlagsPayload{}
				jobsByAccount[m.MailAccountID] = pl
				order = append(order, m.MailAccountID)
			}
			pl.Items = append(pl.Items, storeFlagsItem{MessageID: m.ID, FolderID: m.FolderID, BaseUIDValidity: m.Uidvalidity, BaseModSeq: base, PriorFlags: prior})
		}
		r.touch(m.MailAccountID, m.FolderID)
		if err := r.record(ctx, updated.ID, updated.FolderID, updated.Version, wsync.OpUpsert); err != nil {
			return err
		}
	}
	for _, acct := range order {
		if err := r.s.enqueueStoreFlagsTx(ctx, r.q, r.ws, *jobsByAccount[acct]); err != nil {
			return err
		}
	}
	return r.refreshCounts(ctx)
}

// pinTargets picks the messages a pin or unpin action changes. Named messages
// are taken as they are. Pinning a conversation pins its newest message in the
// current folder/view (preferring an Inbox copy when multiple copies share a
// Message-ID) unless the conversation is already pinned. Unpinning a
// conversation clears the pin on every message in the conversation.
func pinTargets(action string, rows []triageRow, sc triageScope) []sqlcgen.MailMessage {
	var out []sqlcgen.MailMessage
	showHidden := sc.folder != nil && hiddenRole(sc.folder.Role)
	threads := map[string][]triageRow{}
	var threadOrder []string
	for _, row := range rows {
		if row.explicit {
			if (action == ActionPin && row.m.PinnedAt == "") || (action == ActionUnpin && row.m.PinnedAt != "") {
				out = append(out, row.m)
			}
			continue
		}
		if _, ok := threads[row.m.ThreadID]; !ok {
			threadOrder = append(threadOrder, row.m.ThreadID)
		}
		threads[row.m.ThreadID] = append(threads[row.m.ThreadID], row) // newest first
	}
	for _, tid := range threadOrder {
		trows := threads[tid]
		if action == ActionUnpin {
			for _, row := range trows {
				if row.m.PinnedAt != "" {
					out = append(out, row.m)
				}
			}
			continue
		}
		var visible []triageRow
		for _, row := range trows {
			if hiddenRole(row.role) && !showHidden {
				continue
			}
			visible = append(visible, row)
		}
		if len(visible) == 0 {
			continue
		}
		if slices.ContainsFunc(visible, func(r triageRow) bool { return r.m.PinnedAt != "" }) {
			continue
		}
		var inScope []triageRow
		for _, row := range visible {
			if sc.holds(row.m, row.role) {
				inScope = append(inScope, row)
			}
		}
		candidates := inScope
		if len(candidates) == 0 {
			candidates = visible
		}
		newestKey := copyKey(candidates[0].m.ID, candidates[0].m.MessageIDHeader)
		best := candidates[0]
		bestRank := copyRank(best.role)
		for _, row := range candidates[1:] {
			if copyKey(row.m.ID, row.m.MessageIDHeader) != newestKey {
				continue
			}
			if rank := copyRank(row.role); rank < bestRank {
				best = row
				bestRank = rank
			}
		}
		out = append(out, best.m)
	}
	return out
}

// pin sets or clears Outpost's Workspace-local pinned_at timestamp. Pin never
// touches IMAP flags and never enqueues a server write-back job.
func (r *triageRun) pin(ctx context.Context, action string, rows []triageRow, sc triageScope) error {
	pinnedAt := ""
	if action == ActionPin {
		pinnedAt = r.nowStr
	}
	for _, m := range pinTargets(action, rows, sc) {
		updated, err := r.q.UpdateMailMessagePinnedAt(ctx, sqlcgen.UpdateMailMessagePinnedAtParams{
			PinnedAt:    pinnedAt,
			UpdatedAt:   r.nowStr,
			WorkspaceID: r.ws,
			ID:          m.ID,
		})
		if err != nil {
			return err
		}
		if err := r.record(ctx, updated.ID, updated.FolderID, updated.Version, wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

func (r *triageRun) touch(accountID string, folderIDs ...string) {
	set, ok := r.touched[accountID]
	if !ok {
		set = map[string]bool{}
		r.touched[accountID] = set
	}
	for _, f := range folderIDs {
		set[f] = true
	}
}

func (r *triageRun) record(ctx context.Context, messageID, folderID string, version int64, op wsync.Op) error {
	in := wsync.AppendInput{
		WorkspaceID:  r.ws,
		Pillar:       "mail",
		ResourceType: "mail_message",
		ResourceID:   messageID,
		ParentID:     folderID,
		Op:           op,
	}
	if op == wsync.OpUpsert {
		in.ETag = mailMessageETag(messageID, version)
	}
	ch, err := wsync.AppendChangeTx(ctx, r.q, r.s.clock, in)
	if err != nil {
		return err
	}
	r.last = ch
	r.changed = append(r.changed, messageID)
	return nil
}

// refreshCounts recounts every folder the action touched and records each
// as changed.
func (r *triageRun) refreshCounts(ctx context.Context) error {
	return refreshTouchedFolders(ctx, r.q, r.s.clock, r.ws, r.nowStr, r.touched, func(ch wsync.Change) { r.last = ch })
}

func refreshTouchedFolders(ctx context.Context, q *sqlcgen.Queries, clk clock.Clock, ws, nowStr string, touched map[string]map[string]bool, onChange func(wsync.Change)) error {
	for accountID, set := range touched {
		for _, folderID := range sortedKeys(set) {
			if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{UpdatedAt: nowStr, WorkspaceID: ws, ID: folderID}); err != nil {
				return err
			}
			ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID:  ws,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   folderID,
				ParentID:     accountID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			onChange(ch)
		}
	}
	return nil
}

func sortedKeys(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func (r *triageRun) publishCounts(ctx context.Context) {
	r.s.publishTouchedCounts(ctx, r.ws, r.touched)
}

// publishTouchedCounts sends one mail.counts_updated event per account with
// the current counts of the folders an action or job touched.
func (s *Service) publishTouchedCounts(ctx context.Context, ws string, touched map[string]map[string]bool) {
	if s.sse == nil {
		return
	}
	viewCounts, _ := s.listViewCounts(ctx, ws)
	for accountID, set := range touched {
		var counts []sse.MailFolderCounts
		for _, folderID := range sortedKeys(set) {
			f, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: folderID})
			if err != nil {
				continue
			}
			counts = append(counts, sse.MailFolderCounts{FolderID: f.ID, UnreadCount: f.UnreadCount, TotalCount: f.TotalCount})
		}
		if len(counts) > 0 {
			s.sse.PublishMailCountsUpdated(ws, sse.MailCountsUpdatedEvent{
				AccountID: accountID,
				Folders:   counts,
				Views:     viewCounts,
			})
		}
	}
}

// enqueueMoveTx queues a move or delete job. Each job carries its own
// messages, so it has a unique key.
func (s *Service) enqueueMoveTx(ctx context.Context, q *sqlcgen.Queries, ws, kind string, payload any) error {
	if s.jobs == nil {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	key, err := id.New(id.PrefixJob)
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: ws,
		Pool:        jobs.PoolIO,
		Kind:        kind,
		DedupeKey:   kind + ":" + key,
		Payload:     raw,
		MaxAttempts: moveJobMaxAttempts + triageSpareAttempts,
	})
	return err
}

// enqueueStoreFlagsTx queues one flag write-back for a batch of messages.
func (s *Service) enqueueStoreFlagsTx(ctx context.Context, q *sqlcgen.Queries, ws string, payload storeFlagsPayload) error {
	if s.jobs == nil || len(payload.Items) == 0 {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	key, err := id.New(id.PrefixJob)
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: ws,
		Pool:        jobs.PoolIO,
		Kind:        KindStoreFlags,
		DedupeKey:   KindStoreFlags + ":batch:" + key,
		Payload:     raw,
		MaxAttempts: flagJobMaxAttempts + triageSpareAttempts,
	})
	return err
}

// ruleMessageActionSpec describes the aggregated Mail Rule actions to apply to
// one message inside a per-message skip-and-report batch. MoveDest is non-nil
// when the message should move to another folder; Pin is ignored when moving.
type ruleMessageActionSpec struct {
	Message  sqlcgen.MailMessage
	MarkRead bool
	Star     bool
	Pin      bool
	MoveDest *sqlcgen.MailFolder
}

// ruleMessageApplyResult reports the per-message outcome of applyRuleActions.
type ruleMessageApplyResult struct {
	Applied bool
	Skipped bool
	Moved   bool
}

// applyRuleLocalFlags writes the desired read and flagged state for one
// message in a single DB update.
func (r *triageRun) applyRuleLocalFlags(ctx context.Context, m sqlcgen.MailMessage, read, flagged bool) (sqlcgen.MailMessage, error) {
	flags := decodeStringSlice(m.FlagsJson)
	flags = setIMAPFlag(flags, string(imap.FlagSeen), read)
	flags = setIMAPFlag(flags, string(imap.FlagFlagged), flagged)
	raw, err := json.Marshal(flags)
	if err != nil {
		return sqlcgen.MailMessage{}, err
	}
	return r.q.UpdateMailMessageLocalFlags(ctx, sqlcgen.UpdateMailMessageLocalFlagsParams{
		FlagsJson:   string(raw),
		IsRead:      boolToInt64(read),
		IsFlagged:   boolToInt64(flagged),
		UpdatedAt:   r.nowStr,
		WorkspaceID: r.ws,
		ID:          m.ID,
	})
}

// applyRuleActions applies aggregated Mail Rule actions per message without
// aborting the batch when an individual message is currently mid-move
// (Uidvalidity == 0) or moved concurrently before this transaction ran.
// IMAP messages queue standard durable move/flag write-back jobs; POP3
// accounts apply locally with fresh local UIDs.
func (r *triageRun) applyRuleActions(ctx context.Context, specs []ruleMessageActionSpec) ([]ruleMessageApplyResult, error) {
	results := make([]ruleMessageApplyResult, len(specs))
	if len(specs) == 0 {
		return results, nil
	}

	flagTargetIDs := make(map[string]bool)
	for _, spec := range specs {
		m := spec.Message
		if m.Uidvalidity == 0 {
			continue
		}
		moving := spec.MoveDest != nil && spec.MoveDest.ID != m.FolderID
		needRead := spec.MarkRead && m.IsRead == 0
		needStar := spec.Star && m.IsFlagged == 0
		if (moving && needStar) || (!moving && (needRead || needStar)) {
			flagTargetIDs[m.ID] = true
		}
	}

	var (
		pendingPriors map[string]pendingFlagPrior
		loadedPending bool
	)
	loadPendingPriors := func() error {
		if loadedPending {
			return nil
		}
		var err error
		pendingPriors, err = pendingFlagPriorsTx(ctx, r.q, r.ws, flagTargetIDs)
		if err != nil {
			return err
		}
		loadedPending = true
		return nil
	}

	moveGroups := map[string]*moveJobPayload{}
	var moveOrder []string
	flagJobsByAccount := map[string]*storeFlagsPayload{}
	var flagOrder []string
	var movedThreads []string
	var bumpedThreads []string
	nextLocalUIDs := map[string]int64{}
	nextPlaceholderUIDs := map[string]int64{}

	allocLocalUID := func(folderID string) (int64, error) {
		if uid, ok := nextLocalUIDs[folderID]; ok {
			nextLocalUIDs[folderID] = uid + 1
			return uid, nil
		}
		uid, err := r.q.NextLocalMailUID(ctx, sqlcgen.NextLocalMailUIDParams{
			WorkspaceID: r.ws,
			FolderID:    folderID,
		})
		if err != nil {
			return 0, err
		}
		nextLocalUIDs[folderID] = uid + 1
		return uid, nil
	}

	allocPlaceholderUID := func(folderID string) (int64, error) {
		if uid, ok := nextPlaceholderUIDs[folderID]; ok {
			nextPlaceholderUIDs[folderID] = uid - 1
			return uid, nil
		}
		minUID, err := r.q.NextMailPlaceholderUID(ctx, sqlcgen.NextMailPlaceholderUIDParams{
			WorkspaceID: r.ws,
			FolderID:    folderID,
		})
		if err != nil {
			return 0, err
		}
		placeholder := min(minUID, 0) - 1
		nextPlaceholderUIDs[folderID] = placeholder - 1
		return placeholder, nil
	}

	enqueueFlagItem := func(accountID string, item storeFlagsItem) {
		pl, ok := flagJobsByAccount[accountID]
		if !ok {
			pl = &storeFlagsPayload{}
			flagJobsByAccount[accountID] = pl
			flagOrder = append(flagOrder, accountID)
		}
		pl.Items = append(pl.Items, item)
	}

	for i, spec := range specs {
		m := spec.Message
		if m.Uidvalidity == 0 {
			results[i] = ruleMessageApplyResult{Skipped: true}
			continue
		}
		local, err := r.localAccount(ctx, m.MailAccountID)
		if err != nil {
			return nil, err
		}

		origRead, origFlagged := m.IsRead != 0, m.IsFlagged != 0
		wantRead := origRead || spec.MarkRead
		wantFlagged := origFlagged || spec.Star
		needRead := wantRead && !origRead
		needStar := wantFlagged && !origFlagged
		moving := spec.MoveDest != nil && spec.MoveDest.ID != m.FolderID

		if moving {
			dest := *spec.MoveDest
			if local != nil {
				uid, err := allocLocalUID(dest.ID)
				if err != nil {
					return nil, err
				}
				n, err := r.q.SetMailMessageLocation(ctx, sqlcgen.SetMailMessageLocationParams{
					FolderID:        dest.ID,
					Uidvalidity:     localUIDValidity,
					Uid:             uid,
					UpdatedAt:       r.nowStr,
					WorkspaceID:     r.ws,
					ID:              m.ID,
					FromFolderID:    m.FolderID,
					FromUidvalidity: m.Uidvalidity,
					FromUid:         m.Uid,
				})
				if err != nil {
					return nil, err
				}
				if n == 0 {
					results[i] = ruleMessageApplyResult{Skipped: true}
					continue
				}
				if m.IsDraft == 0 && !isRuleViewExcludedFolderRole(dest.Role) {
					movedRow := m
					movedRow.FolderID = dest.ID
					if verr := r.classifyMessageViews(ctx, movedRow, dest.Role); verr != nil {
						return nil, verr
					}
				}
				version := m.Version + 1
				if needRead || needStar {
					updated, err := r.applyRuleLocalFlags(ctx, m, wantRead, wantFlagged)
					if err != nil {
						return nil, err
					}
					version = updated.Version
				}
				if m.ThreadID != "" {
					movedThreads = append(movedThreads, m.ThreadID)
					if m.DraftBumpedAt != "" {
						bumpedThreads = append(bumpedThreads, m.ThreadID)
					}
				}
				r.touch(m.MailAccountID, m.FolderID, dest.ID)
				if err := r.record(ctx, m.ID, dest.ID, version, wsync.OpUpsert); err != nil {
					return nil, err
				}
				results[i] = ruleMessageApplyResult{Applied: true, Moved: true}
				continue
			}

			var prior []string
			if needStar && r.s.jobs != nil {
				if err := loadPendingPriors(); err != nil {
					return nil, err
				}
				pend, hasPending := pendingPriors[m.ID]
				prior = priorFlagsWithPending(m.FlagsJson, origRead, origFlagged, needRead, needStar, pend, hasPending)
			}

			placeholder, err := allocPlaceholderUID(dest.ID)
			if err != nil {
				return nil, err
			}
			n, err := r.q.SetMailMessageLocation(ctx, sqlcgen.SetMailMessageLocationParams{
				FolderID:        dest.ID,
				Uidvalidity:     0,
				Uid:             placeholder,
				UpdatedAt:       r.nowStr,
				WorkspaceID:     r.ws,
				ID:              m.ID,
				FromFolderID:    m.FolderID,
				FromUidvalidity: m.Uidvalidity,
				FromUid:         m.Uid,
			})
			if err != nil {
				return nil, err
			}
			if n == 0 {
				results[i] = ruleMessageApplyResult{Skipped: true}
				continue
			}
			if m.IsDraft == 0 && !isRuleViewExcludedFolderRole(dest.Role) {
				movedRow := m
				movedRow.FolderID = dest.ID
				if verr := r.classifyMessageViews(ctx, movedRow, dest.Role); verr != nil {
					return nil, verr
				}
			}
			version := m.Version + 1
			if needRead || needStar {
				updated, err := r.applyRuleLocalFlags(ctx, m, wantRead, wantFlagged)
				if err != nil {
					return nil, err
				}
				version = updated.Version
			}
			if m.ThreadID != "" {
				movedThreads = append(movedThreads, m.ThreadID)
				if m.DraftBumpedAt != "" {
					bumpedThreads = append(bumpedThreads, m.ThreadID)
				}
			}

			key := m.MailAccountID + "|" + m.FolderID + "|" + fmt.Sprint(m.Uidvalidity) + "|" + dest.ID
			g, ok := moveGroups[key]
			if !ok {
				g = &moveJobPayload{
					AccountID:      m.MailAccountID,
					SourceFolderID: m.FolderID,
					UIDValidity:    m.Uidvalidity,
					DestFolderID:   dest.ID,
				}
				moveGroups[key] = g
				moveOrder = append(moveOrder, key)
			}
			g.Items = append(g.Items, moveJobItem{
				MessageID:       m.ID,
				UID:             m.Uid,
				MessageIDHeader: m.MessageIDHeader,
				PlaceholderUID:  placeholder,
				Seen:            spec.MarkRead,
				WasUnread:       !origRead,
				Unflag:          false,
				WasFlagged:      origFlagged,
			})
			if needStar {
				// Queue with destination FolderID and BaseUIDValidity == 0 (matching mark()
				// for an in-flight move) so wakePendingFlagWritesTx wakes this flag write
				// immediately once settleMove finishes.
				enqueueFlagItem(m.MailAccountID, storeFlagsItem{
					MessageID:       m.ID,
					FolderID:        dest.ID,
					BaseUIDValidity: 0,
					BaseModSeq:      0,
					PriorFlags:      prior,
				})
			}
			r.touch(m.MailAccountID, m.FolderID, dest.ID)
			if err := r.record(ctx, m.ID, dest.ID, version, wsync.OpUpsert); err != nil {
				return nil, err
			}
			results[i] = ruleMessageApplyResult{Applied: true, Moved: true}
			continue
		}

		// Staying in the current folder: apply flag changes and/or Workspace-local pin.
		version := m.Version
		changed := false
		if needRead || needStar {
			var (
				prior      []string
				baseModSeq int64
			)
			if local == nil && r.s.jobs != nil {
				if err := loadPendingPriors(); err != nil {
					return nil, err
				}
				pend, hasPending := pendingPriors[m.ID]
				prior = priorFlagsWithPending(m.FlagsJson, origRead, origFlagged, needRead, needStar, pend, hasPending)
				srcFolder, err := r.folder(ctx, m.FolderID)
				if err != nil {
					return nil, err
				}
				baseModSeq = max(m.Modseq, srcFolder.HighestModseq)
			}
			updated, err := r.applyRuleLocalFlags(ctx, m, wantRead, wantFlagged)
			if err != nil {
				return nil, err
			}
			version = updated.Version
			changed = true
			if local == nil {
				enqueueFlagItem(m.MailAccountID, storeFlagsItem{
					MessageID:       m.ID,
					FolderID:        m.FolderID,
					BaseUIDValidity: m.Uidvalidity,
					BaseModSeq:      baseModSeq,
					PriorFlags:      prior,
				})
			}
			r.touch(m.MailAccountID, m.FolderID)
		}
		if spec.Pin && m.PinnedAt == "" {
			updated, err := r.q.UpdateMailMessagePinnedAt(ctx, sqlcgen.UpdateMailMessagePinnedAtParams{
				PinnedAt:    r.nowStr,
				UpdatedAt:   r.nowStr,
				WorkspaceID: r.ws,
				ID:          m.ID,
			})
			if err != nil {
				return nil, err
			}
			version = updated.Version
			changed = true
		}
		if changed {
			if err := r.record(ctx, m.ID, m.FolderID, version, wsync.OpUpsert); err != nil {
				return nil, err
			}
		}
		results[i] = ruleMessageApplyResult{Applied: true}
	}

	for _, key := range moveOrder {
		if err := r.s.enqueueMoveTx(ctx, r.q, r.ws, KindMoveMessages, moveGroups[key]); err != nil {
			return nil, err
		}
	}
	for _, acct := range flagOrder {
		if err := r.s.enqueueStoreFlagsTx(ctx, r.q, r.ws, *flagJobsByAccount[acct]); err != nil {
			return nil, err
		}
	}
	if len(movedThreads) > 0 {
		hasDrafts, err := r.q.WorkspaceHasAnyMailDrafts(ctx, r.ws)
		if err != nil {
			return nil, err
		}
		targetThreads := bumpedThreads
		if hasDrafts != 0 {
			targetThreads = movedThreads
		}
		if len(targetThreads) > 0 {
			if err := syncThreadsDraftBumpTx(ctx, r.q, r.ws, targetThreads); err != nil {
				return nil, err
			}
		}
	}
	return results, nil
}
