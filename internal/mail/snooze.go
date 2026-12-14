package mail

// Snooze: a conversation leaves the Inbox for the Mail Account's Snoozed
// folder and comes back on its own at a set time.
//
// What happens when things change under a snooze:
//   - Mail moved out of Snoozed or deleted by another client stays where it
//     went. When the wake time comes the job finds nothing left in Snoozed
//     and drops the snooze.
//   - A paused account, or one that needs reconnecting, still wakes on time
//     in Outpost: the mail shows in the Inbox again at once and the move on
//     the server waits until the account works again.
//   - An account with no Inbox folder cannot wake. The wake job retries, and
//     the User can still move the mail by hand.
//   - A server that refuses to create the Snoozed folder fails the snooze
//     with a message asking the User to choose a Snoozed folder in Mail
//     settings. Nothing moves.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Internal move actions: snooze moves mail to the Snoozed folder and
// unsnooze brings it back to the Inbox. Neither is a User action on the
// actions endpoint.
const (
	actionSnooze   = "snooze"
	actionUnsnooze = "unsnooze"

	snoozedFolderName = "Snoozed"
)

// ErrSnoozeTimePassed rejects a wake time that is not in the future.
var ErrSnoozeTimePassed = errors.New("Pick a time in the future.")

// ErrSnoozeServerUnreachable reports that the Snoozed folder could not be
// made because the mail server could not be reached or logged in to.
var ErrSnoozeServerUnreachable = errors.New("Outpost could not reach the mail server to make a Snoozed folder. Try again in a moment.")

// SnoozedFolderCreateError reports a server that would not create the
// Snoozed folder.
type SnoozedFolderCreateError struct {
	Err error
}

func (e *SnoozedFolderCreateError) Error() string {
	return "The mail server would not create a Snoozed folder. Choose one in Mail settings."
}

func (e *SnoozedFolderCreateError) Unwrap() error { return e.Err }

// SnoozeParams names what to snooze and until when.
type SnoozeParams struct {
	MessageIDs      []string
	ConversationIDs []string
	FolderID        string
	View            string
	WakeAt          time.Time
}

// MailSnoozeResult lists the snoozed messages and when they come back.
type MailSnoozeResult struct {
	MessageIDs []string       `json:"message_ids" doc:"Every stored message (msg_...) now snoozed, moved or with a changed wake time."`
	WakeAt     string         `json:"wake_at,omitempty" doc:"When the conversations come back to the Inbox."`
	Moved      []MovedMessage `json:"moved" doc:"Every message the snooze moved into Snoozed, with where it was before, so the snooze can be undone."`
}

// MailSnoozeCounts totals what the Snoozed view lists.
type MailSnoozeCounts struct {
	ConversationCount int64 `json:"conversation_count" doc:"Snoozed conversations, as the Snoozed view lists them with conversations on."`
	MessageCount      int64 `json:"message_count" doc:"Snoozed messages, as the Snoozed view lists them with conversations off."`
}

// wakeSnoozePayload names one snooze and the wake time it was scheduled for.
// A job whose time no longer matches the snooze has nothing to do.
type wakeSnoozePayload struct {
	SnoozeID string `json:"snooze_id"`
	WakeAt   string `json:"wake_at"`
}

func checkTriageIDs(messageIDs, conversationIDs []string) error {
	if len(messageIDs) == 0 && len(conversationIDs) == 0 {
		return fmt.Errorf("%w: name at least one message or conversation", ErrInvalidMessage)
	}
	for _, mid := range messageIDs {
		if !id.IsValid(id.PrefixMessage, mid) {
			return ErrMessageNotFound
		}
	}
	for _, tid := range conversationIDs {
		if !id.IsValid(id.PrefixThread, tid) {
			return ErrConversationNotFound
		}
	}
	return nil
}

func (s *Service) newTriageRun(q *sqlcgen.Queries, ws string) *triageRun {
	return &triageRun{
		s: s, q: q, ws: ws,
		nowStr:   db.FormatTime(s.clock.Now().UTC()),
		touched:  map[string]map[string]bool{},
		folders:  map[string]sqlcgen.MailFolder{},
		resyncs:  map[string]bool{},
		accounts: map[string]bool{},
	}
}

// Snooze moves conversations to their account's Snoozed folder until
// p.WakeAt, making the folder first when the account has none. Mail already
// snoozed keeps its place and takes the new wake time.
func (s *Service) Snooze(ctx context.Context, workspaceID, userID string, p SnoozeParams) (MailSnoozeResult, error) {
	if err := checkTriageIDs(p.MessageIDs, p.ConversationIDs); err != nil {
		return MailSnoozeResult{}, err
	}
	if p.WakeAt.IsZero() || !p.WakeAt.After(s.clock.Now()) {
		return MailSnoozeResult{}, ErrSnoozeTimePassed
	}
	wakeStr := db.FormatTime(p.WakeAt.UTC())
	action := MessageActionParams{
		Action:          actionSnooze,
		MessageIDs:      p.MessageIDs,
		ConversationIDs: p.ConversationIDs,
		FolderID:        p.FolderID,
		View:            p.View,
	}

	// The Snoozed folder is made on the server before anything moves, since
	// the move job needs it there.
	accounts, err := s.snoozeAccounts(ctx, workspaceID, userID, action)
	if err != nil {
		return MailSnoozeResult{}, err
	}
	for _, acctID := range accounts {
		if err := s.ensureSnoozedFolder(ctx, workspaceID, acctID); err != nil {
			return MailSnoozeResult{}, err
		}
	}

	var run *triageRun
	var ids []string
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		run = s.newTriageRun(q, workspaceID)
		sc, err := run.scope(ctx, action)
		if err != nil {
			return err
		}
		rows, err := run.rows(ctx, action, sc)
		if err != nil {
			return err
		}
		if err := run.move(ctx, action, rows, sc); err != nil {
			return err
		}
		// Every conversation the User named that now has mail in Snoozed
		// gets the wake time, whether it just moved or was there already.
		var threads []string
		for _, row := range rows {
			if row.m.ThreadID != "" && (row.explicit || sc.holds(row.m, row.role)) && !slices.Contains(threads, row.m.ThreadID) {
				threads = append(threads, row.m.ThreadID)
			}
		}
		if len(threads) == 0 {
			return ErrActionNotAllowed
		}
		snoozed, err := q.ListMailSnoozedThreads(ctx, sqlcgen.ListMailSnoozedThreadsParams{WorkspaceID: workspaceID, ThreadIds: threads})
		if err != nil {
			return err
		}
		if len(snoozed) == 0 {
			return ErrActionNotAllowed
		}
		for _, t := range snoozed {
			if err := s.setSnoozeTx(ctx, q, workspaceID, t.MailAccountID, t.ThreadID, wakeStr, run.nowStr); err != nil {
				return err
			}
			// Mail already in Snoozed did not move, so record it as changed
			// for open tabs to show the new wake time.
			for _, row := range rows {
				if row.m.ThreadID == t.ThreadID && row.role == RoleSnoozed && !slices.Contains(run.changed, row.m.ID) {
					if err := run.record(ctx, row.m.ID, row.m.FolderID, row.m.Version, wsync.OpUpsert); err != nil {
						return err
					}
				}
			}
			for _, row := range rows {
				if row.m.ThreadID == t.ThreadID && !slices.Contains(ids, row.m.ID) &&
					(slices.Contains(run.changed, row.m.ID) || row.role == RoleSnoozed) {
					ids = append(ids, row.m.ID)
				}
			}
		}
		return nil
	})
	if err != nil {
		return MailSnoozeResult{}, err
	}
	run.publishCounts(ctx)
	if run.last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(run.last)
	}
	if ids == nil {
		ids = []string{}
	}
	return MailSnoozeResult{MessageIDs: ids, WakeAt: p.WakeAt.UTC().Format(time.RFC3339), Moved: run.movedList()}, nil
}

// snoozeAccounts lists the accounts whose mail a snooze would move, so their
// Snoozed folders can be made before the move.
func (s *Service) snoozeAccounts(ctx context.Context, workspaceID, userID string, p MessageActionParams) ([]string, error) {
	var out []string
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		run := s.newTriageRun(q, workspaceID)
		sc, err := run.scope(ctx, p)
		if err != nil {
			return err
		}
		rows, err := run.rows(ctx, p, sc)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if (row.explicit || sc.holds(row.m, row.role)) && moveSourceAllowed(actionSnooze, row.role) &&
				!slices.Contains(out, row.m.MailAccountID) {
				out = append(out, row.m.MailAccountID)
			}
		}
		return nil
	})
	return out, err
}

// setSnoozeTx records a conversation's wake time and schedules its wake job,
// cancelling the job for any earlier time.
func (s *Service) setSnoozeTx(ctx context.Context, q *sqlcgen.Queries, ws, accountID, threadID, wakeStr, nowStr string) error {
	prev, err := q.GetMailSnoozeByThread(ctx, sqlcgen.GetMailSnoozeByThreadParams{WorkspaceID: ws, ThreadID: threadID})
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return err
	case prev.WakeAt == wakeStr:
		return nil
	default:
		if err := s.cancelWakeTx(ctx, q, prev); err != nil {
			return err
		}
	}
	snzID, err := id.New(id.PrefixMailSnooze)
	if err != nil {
		return err
	}
	sn, err := q.UpsertMailSnooze(ctx, sqlcgen.UpsertMailSnoozeParams{
		ID:            snzID,
		WorkspaceID:   ws,
		MailAccountID: accountID,
		ThreadID:      threadID,
		WakeAt:        wakeStr,
		CreatedAt:     nowStr,
		UpdatedAt:     nowStr,
	})
	if err != nil {
		return err
	}
	return s.scheduleWakeTx(ctx, q, sn)
}

func wakeJobKey(sn sqlcgen.MailSnooze) string {
	return KindWakeSnooze + ":" + sn.ID + ":" + sn.WakeAt
}

// scheduleWakeTx queues the job that wakes a snooze at its wake time. The
// job lives in the jobs table, so it survives a restart, and a time that
// passed while the Instance was down runs as soon as it is back.
func (s *Service) scheduleWakeTx(ctx context.Context, q *sqlcgen.Queries, sn sqlcgen.MailSnooze) error {
	if s.jobs == nil {
		return nil
	}
	runAt, err := time.Parse(db.TimestampFormat, sn.WakeAt)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(wakeSnoozePayload{SnoozeID: sn.ID, WakeAt: sn.WakeAt})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: sn.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindWakeSnooze,
		DedupeKey:   wakeJobKey(sn),
		Payload:     raw,
		MaxAttempts: wakeJobMaxAttempts,
		RunAt:       runAt,
	})
	return err
}

func (s *Service) cancelWakeTx(ctx context.Context, q *sqlcgen.Queries, sn sqlcgen.MailSnooze) error {
	if s.jobs == nil {
		return nil
	}
	return s.jobs.CancelQueuedTx(ctx, q, sn.WorkspaceID, wakeJobKey(sn))
}

// UnsnoozeParams names snoozed mail to bring back now.
type UnsnoozeParams struct {
	MessageIDs      []string
	ConversationIDs []string
	// KeepPosition leaves the mail where it sorted before it was snoozed,
	// for undoing a snooze, instead of at the top of the Inbox.
	KeepPosition bool
}

// Unsnooze brings snoozed conversations back to the Inbox now. They keep
// their read state and sort to the top, as a wake on time does, unless
// KeepPosition asks for them back in their old place.
func (s *Service) Unsnooze(ctx context.Context, workspaceID, userID string, p UnsnoozeParams) (MailMessageActionResult, error) {
	if err := checkTriageIDs(p.MessageIDs, p.ConversationIDs); err != nil {
		return MailMessageActionResult{}, err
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
		rows, err := run.rows(ctx, MessageActionParams{MessageIDs: p.MessageIDs, ConversationIDs: p.ConversationIDs}, triageScope{})
		if err != nil {
			return err
		}
		type target struct{ threadID, accountID string }
		var targets []target
		var loose []triageRow
		for _, row := range rows {
			if row.role != RoleSnoozed {
				continue
			}
			if row.m.ThreadID == "" {
				row.explicit = true
				loose = append(loose, row)
				continue
			}
			t := target{row.m.ThreadID, row.m.MailAccountID}
			if !slices.Contains(targets, t) {
				targets = append(targets, t)
			}
		}
		if len(targets) == 0 && len(loose) == 0 {
			return ErrActionNotAllowed
		}
		for _, t := range targets {
			if err := run.wakeThread(ctx, t.threadID, t.accountID, false, !p.KeepPosition); err != nil {
				return err
			}
		}
		if len(loose) > 0 {
			if err := run.move(ctx, MessageActionParams{Action: actionUnsnooze}, loose, triageScope{}); err != nil {
				return err
			}
			if !p.KeepPosition {
				for _, row := range loose {
					if err := run.resurface(ctx, row.m.ID); err != nil {
						return err
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return MailMessageActionResult{}, err
	}
	run.publishCounts(ctx)
	if run.last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(run.last)
	}
	return MailMessageActionResult{MessageIDs: uniqueStrings(run.changed), Moved: run.movedList()}, nil
}

// wakeThread moves a conversation's mail in Snoozed back to the Inbox,
// stamps its newest message so it sorts to the top, and ends its snooze. With unread set the
// newest message comes back unread, here and on the server.
func (r *triageRun) wakeThread(ctx context.Context, threadID, accountID string, unread, resurface bool) error {
	sn, err := r.q.GetMailSnoozeByThread(ctx, sqlcgen.GetMailSnoozeByThreadParams{WorkspaceID: r.ws, ThreadID: threadID})
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return err
	default:
		if err := r.s.cancelWakeTx(ctx, r.q, sn); err != nil {
			return err
		}
		if err := r.q.DeleteMailSnooze(ctx, sqlcgen.DeleteMailSnoozeParams{WorkspaceID: r.ws, ID: sn.ID}); err != nil {
			return err
		}
	}
	all, err := r.threadRows(ctx, threadID)
	if errors.Is(err, ErrConversationNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	var rows []triageRow
	for _, row := range all {
		if row.role == RoleSnoozed && row.m.MailAccountID == accountID {
			row.explicit = true
			rows = append(rows, row)
		}
	}
	if len(rows) == 0 {
		return nil
	}
	// threadRows lists newest first.
	newest := rows[0].m
	// The server is told to clear the read flag even when Outpost has the
	// message unread, since another client may have read it since.
	if unread {
		r.unseen = map[string]bool{newest.ID: true}
		defer func() { r.unseen = nil }()
	}
	if err := r.move(ctx, MessageActionParams{Action: actionUnsnooze}, rows, triageScope{}); err != nil {
		return err
	}
	if unread && newest.IsRead != 0 {
		if err := r.markUnreadLocally(ctx, newest.ID); err != nil {
			return err
		}
	}
	// Only the newest message is stamped: the conversation sorts by it and
	// shows it, and older messages keep their place inside it.
	if resurface {
		if err := r.resurface(ctx, newest.ID); err != nil {
			return err
		}
		if err := syncThreadDraftBumpTx(ctx, r.q, r.ws, threadID); err != nil {
			return err
		}
	}
	return r.refreshCounts(ctx)
}

// markUnreadLocally clears a message's read flag in Outpost only. The move
// job that brings it back clears it on the server.
func (r *triageRun) markUnreadLocally(ctx context.Context, messageID string) error {
	m, err := r.q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: r.ws, ID: messageID})
	if err != nil {
		return err
	}
	updated, err := r.setLocalReadFlag(ctx, m, false)
	if err != nil {
		return err
	}
	r.touch(updated.MailAccountID, updated.FolderID)
	return r.record(ctx, updated.ID, updated.FolderID, updated.Version, wsync.OpUpsert)
}

// resurface stamps a message that came back from Snooze, so lists sort it
// by the time it came back.
func (r *triageRun) resurface(ctx context.Context, messageID string) error {
	updated, err := r.q.SetMailMessageResurfaced(ctx, sqlcgen.SetMailMessageResurfacedParams{
		ResurfacedAt: r.nowStr,
		UpdatedAt:    r.nowStr,
		WorkspaceID:  r.ws,
		ID:           messageID,
	})
	if err != nil {
		return err
	}
	return r.record(ctx, updated.ID, updated.FolderID, updated.Version, wsync.OpUpsert)
}

// SnoozeCounts totals the mail in every Snoozed folder of the Workspace.
func (s *Service) SnoozeCounts(ctx context.Context, workspaceID string) (MailSnoozeCounts, error) {
	row, err := s.store.Queries().CountMailSnoozedMail(ctx, workspaceID)
	if err != nil {
		return MailSnoozeCounts{}, err
	}
	return MailSnoozeCounts{ConversationCount: row.ConversationCount, MessageCount: row.MessageCount}, nil
}

// snoozedUntil returns each snoozed conversation's wake time, keyed by
// thread ID, for the rows of a Snoozed list.
func (s *Service) snoozedUntil(ctx context.Context, workspaceID string, threadIDs []string) (map[string]string, error) {
	out := map[string]string{}
	var ids []string
	for _, t := range threadIDs {
		if t != "" && !slices.Contains(ids, t) {
			ids = append(ids, t)
		}
	}
	for _, chunk := range chunks(ids) {
		rows, err := s.store.Queries().ListMailSnoozesByThreads(ctx, sqlcgen.ListMailSnoozesByThreadsParams{WorkspaceID: workspaceID, ThreadIds: chunk})
		if err != nil {
			return nil, err
		}
		for _, sn := range rows {
			at, err := time.Parse(db.TimestampFormat, sn.WakeAt)
			if err != nil {
				continue
			}
			out[sn.ThreadID] = at.UTC().Format(time.RFC3339)
		}
	}
	return out, nil
}

// ensureSnoozedFolder makes sure an account has a folder with the Snoozed
// role, creating "Snoozed" on the server when it has none. The new folder
// is stored and mapped like any listed folder, and the next folder sync
// finds it by name.
func (s *Service) ensureSnoozedFolder(ctx context.Context, workspaceID, accountID string) error {
	q := s.store.Queries()
	folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: accountID})
	if err != nil {
		return err
	}
	if slices.ContainsFunc(folders, func(f sqlcgen.MailFolder) bool { return f.Role == RoleSnoozed && f.Selectable }) {
		return nil
	}
	overrides, err := q.ListMailFolderRoleOverrides(ctx, sqlcgen.ListMailFolderRoleOverridesParams{WorkspaceID: workspaceID, MailAccountID: accountID})
	if err != nil {
		return err
	}
	if slices.ContainsFunc(overrides, func(o sqlcgen.ListMailFolderRoleOverridesRow) bool { return o.Role == RoleSnoozed }) {
		// The User chose no Snoozed folder, or one that is gone.
		return &FolderRoleMissingError{Role: RoleSnoozed}
	}
	local, err := localAccountTx(ctx, q, workspaceID, accountID)
	if err != nil {
		return err
	}
	if local {
		return s.ensureLocalSnoozedFolder(ctx, workspaceID, accountID) // POP3: no server to create it on
	}

	sess, ctx, closeFn, err := s.openTriageSession(ctx, workspaceID, accountID)
	if err != nil {
		return errors.Join(ErrSnoozeServerUnreachable, err)
	}
	if sess == nil {
		return ErrAccountNotFound
	}
	defer closeFn()
	c := sess.client

	delim := ""
	if i := slices.IndexFunc(folders, func(f sqlcgen.MailFolder) bool { return isInboxName(f.ImapName) }); i >= 0 {
		delim = folders[i].Delimiter
	}
	// Some servers only allow folders under INBOX.
	names := []string{snoozedFolderName}
	if delim != "" {
		names = append(names, "INBOX"+delim+snoozedFolderName)
	}
	var created string
	var createErr error
	for _, name := range names {
		if err := c.Create(name, nil).Wait(); err != nil {
			createErr = err
			// It may exist already, made by another device since the last sync.
			if exists, lerr := mailboxExists(sess, name); lerr == nil && exists {
				created = name
				break
			}
			continue
		}
		created = name
		break
	}
	if created == "" {
		return &SnoozedFolderCreateError{Err: createErr}
	}
	_ = c.Subscribe(created).Wait()
	_, err = s.storeListedFolders(ctx, sess.acct, folders, []listedFolder{{
		IMAPName:   created,
		Delimiter:  delim,
		Selectable: true,
	}}, false)
	return err
}

func mailboxExists(sess *triageSession, name string) (bool, error) {
	list, err := sess.client.List("", name, nil).Collect()
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(list, func(d *imap.ListData) bool {
		return strings.EqualFold(d.Mailbox, name) && folderSelectable(d.Attrs)
	}), nil
}

func uniqueStrings(in []string) []string {
	out := make([]string, 0, len(in))
	for _, v := range in {
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	return out
}

// listsSnoozed reports whether a list shows snoozed mail, whose rows carry
// their wake time.
func (f messageFilter) listsSnoozed() bool {
	return f.view == ViewSnoozed || f.folderRole == RoleSnoozed
}
