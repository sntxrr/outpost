package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindMoveMessages moves messages between folders on the IMAP server with
	// UID MOVE, or COPY, STORE \Deleted and EXPUNGE where MOVE is missing.
	KindMoveMessages = "mail.move_messages"
	// KindDeleteMessages deletes messages for good from Trash or Spam on the
	// IMAP server.
	KindDeleteMessages = "mail.delete_messages"

	moveJobMaxAttempts = 10
	flagJobMaxAttempts = 20
	// deleteUIDBatchSize bounds how many UIDs one UID SEARCH / STORE / EXPUNGE
	// command carries so emptying a large Trash or Spam folder never exceeds
	// server command-line limits.
	deleteUIDBatchSize = 500
	// triageSpareAttempts are attempts a triage job keeps beyond its last real
	// try. The job manager fails a job whose last attempt was cut off (a
	// restart, a lost lease) without running its handler again, so without
	// them nothing would put the local copy back in line with the server.
	triageSpareAttempts = 2
	triageJobBudget     = 2 * time.Minute
)

// finalTriageAttempt reports whether this attempt is the job's last real try.
// The spare attempts after it only run when that try was cut off.
func finalTriageAttempt(job jobs.Job) bool {
	return job.Attempts >= job.MaxAttempts-triageSpareAttempts
}

// giveUp ends a triage job after its last real try, so the spare attempts
// stay unused.
func giveUp(job jobs.Job, err error) error {
	if err != nil && finalTriageAttempt(job) {
		return jobs.Permanent(err)
	}
	return err
}

// moveJobItem is one message a move job carries: where it was on the server,
// and the placeholder position it waits at in the destination until the
// server names its new UID.
type moveJobItem struct {
	MessageID       string `json:"message_id"`
	UID             int64  `json:"uid"`
	MessageIDHeader string `json:"message_id_header,omitempty"`
	PlaceholderUID  int64  `json:"placeholder_uid"`
	// Seen sets the message's read flag once it is in the destination (or on
	// the source beforehand for empty-Message-ID items), for mail filed with
	// mark-as-read enabled.
	Seen bool `json:"seen,omitempty"`
	// WasUnread records whether the message was unread before the move, so a
	// failed move that restores the message restores its unread state too.
	WasUnread bool `json:"was_unread,omitempty"`
	// Unflag clears the message's flagged state once it is in the destination,
	// for mail moved to Trash or Spam.
	Unflag bool `json:"unflag,omitempty"`
	// WasFlagged records whether the message was flagged before the move, so a
	// failed move that restores the message restores its flagged state too.
	WasFlagged bool `json:"was_flagged,omitempty"`
	// Unseen clears the message's read flag once it is in the destination,
	// for mail that comes back from Snooze unread.
	Unseen bool `json:"unseen,omitempty"`
	// MoveHistoryID records the mail_move_history row created for a manual move
	// so a permanent server-side failure rollback can delete it cleanly.
	MoveHistoryID int64 `json:"move_history_id,omitempty"`
}

// moveJobPayload moves messages from one folder to another in one account.
// The source UIDs are only valid under UIDValidity.
type moveJobPayload struct {
	AccountID      string        `json:"account_id"`
	SourceFolderID string        `json:"source_folder_id"`
	UIDValidity    int64         `json:"uidvalidity"`
	DestFolderID   string        `json:"dest_folder_id"`
	Items          []moveJobItem `json:"items"`
}

// moveJobProgress is what a move job saves across attempts so retries keep
// track of copied UIDs, pre-move CONDSTORE mod-sequences, and any source UIDs
// pre-flagged for empty-Message-ID items. DestUIDNext is the destination's
// UIDNEXT before the first copy: every copy the job made has a UID at or above
// it. Copied holds the new UID of each message the server named in COPYUID.
type moveJobProgress struct {
	DestUIDValidity     uint32            `json:"dest_uidvalidity,omitempty"`
	DestUIDNext         uint32            `json:"dest_uidnext,omitempty"`
	Copied              map[string]uint32 `json:"copied,omitempty"`
	PreMoveModSeq       map[string]uint64 `json:"pre_move_modseq,omitempty"`
	PreFlaggedSeen      map[string]bool   `json:"pre_flagged_seen,omitempty"`
	PreFlaggedUnflag    map[string]bool   `json:"pre_flagged_unflag,omitempty"`
	PreFlagBeforeModSeq map[string]uint64 `json:"pre_flag_before_modseq,omitempty"`
	PreFlagAfterModSeq  map[string]uint64 `json:"pre_flag_after_modseq,omitempty"`
}

// moveAttemptState carries pre-flag tracking and rollback results between
// moveMessagesWithState and runMoveMessagesJob so final-attempt rollback works
// whether the failure happened before or after opening/closing the IMAP conn.
type moveAttemptState struct {
	seen               map[string]bool
	unflag             map[string]bool
	beforeModSeq       map[string]uint64
	afterModSeq        map[string]uint64
	restoredModSeq     map[string]uint64
	rolledBackOnServer bool
}

// moveFlagMeta passes pre-flag and rollback MODSEQ bounds to settleMove so
// Outpost's own pre-move source STORE or rollback STORE is never mistaken for
// another client's change, while real third-party changes remain detected.
type moveFlagMeta struct {
	beforeModSeq   map[string]uint64
	afterModSeq    map[string]uint64
	restoredModSeq map[string]uint64
}

func (p moveJobProgress) save(ctx context.Context, rc jobs.RunContext) error {
	if rc.UpdateProgress == nil {
		return nil
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return rc.UpdateProgress(ctx, raw)
}

type deleteJobItem struct {
	MessageID string `json:"message_id"`
	UID       int64  `json:"uid"`
}

// deleteJobPayload deletes messages for good from one folder.
type deleteJobPayload struct {
	AccountID   string          `json:"account_id"`
	FolderID    string          `json:"folder_id"`
	UIDValidity int64           `json:"uidvalidity"`
	Items       []deleteJobItem `json:"items"`
}

// storeFlagsItem is one message a flag write-back carries. PriorFlags are the
// message's flags before the User's change, and BaseModSeq the mod-sequence
// Outpost had seen when the User made it, valid only under BaseUIDValidity.
// An item with no FolderID was queued before #312 and writes \Seen only.
type storeFlagsItem struct {
	MessageID       string   `json:"message_id"`
	FolderID        string   `json:"folder_id,omitempty"`
	BaseUIDValidity int64    `json:"base_uidvalidity,omitempty"`
	BaseModSeq      int64    `json:"base_modseq,omitempty"`
	PriorFlags      []string `json:"prior_flags,omitempty"`
}

func (s *Service) registerTriageJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindMoveMessages, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runMoveMessagesJob)); err != nil {
		return err
	}
	return mgr.Register(KindDeleteMessages, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runDeleteMessagesJob))
}

// lockMessages holds the per-message write-back locks for every ID, taken in
// a fixed order so two jobs never wait on each other.
func (s *Service) lockMessages(ids []string) func() {
	sorted := slices.Clone(ids)
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)
	unlocks := make([]func(), 0, len(sorted))
	for _, mid := range sorted {
		unlocks = append(unlocks, s.lockMessageFlagSync(mid))
	}
	return func() {
		for i := len(unlocks) - 1; i >= 0; i-- {
			unlocks[i]()
		}
	}
}

// triageSession is a logged-in IMAP connection for a triage job.
type triageSession struct {
	client *imapclient.Client
	conn   net.Conn
	acct   sqlcgen.GetMailAccountForSyncRow
}

// openTriageSession waits for the account's command connection, then
// connects and logs in to one Mail Account. The returned context carries the
// job's time budget, which starts once the connection is ours, so a long
// sync ahead in the queue never uses it up; use it for the session's work.
// closeFn logs out and gives the connection back. It returns a nil session
// when the account or its User is gone, so the job has nothing left to do.
func (s *Service) openTriageSession(ctx context.Context, workspaceID, accountID string) (_ *triageSession, _ context.Context, closeFn func(), err error) {
	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, accountID)
	releaseSlot, err := s.acquireCommandSlot(opCtx, accountID)
	if err != nil {
		stopOp()
		return nil, ctx, nil, err
	}
	ctx, cancel := context.WithTimeout(opCtx, triageJobBudget)
	defer func() {
		if closeFn == nil {
			cancel()
			releaseSlot()
			stopOp()
		}
	}()
	// The account and User are read once the connection is ours, so a User
	// suspended or an account changed while this waited is seen.
	acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ctx, nil, nil
	}
	if err != nil {
		return nil, ctx, nil, err
	}
	if acct.UserStatus != "active" || isLocalAccount(acct.Protocol) {
		return nil, ctx, nil, nil
	}
	if acct.CredentialCipher == "" || acct.State == accountStatePaused {
		// Keep the job queued while the User reconnects the Mail Account.
		return nil, ctx, nil, ErrMailAccountNeedsReconnect
	}
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return nil, ctx, nil, err
	}
	client, conn, err := s.DialIMAP(ctx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	if err != nil {
		return nil, ctx, nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	logout := func() {
		stopWatch()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		_ = client.Logout().Wait()
		_ = client.Close()
	}
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		logout()
		// A refused password pauses the account; a throttle or outage keeps
		// the job retrying.
		return nil, ctx, nil, s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
	}
	return &triageSession{client: client, conn: conn, acct: acct}, ctx, func() {
		logout()
		cancel()
		releaseSlot()
		stopOp()
	}, nil
}

// presentUIDs returns which of uids the selected mailbox still holds.
func presentUIDs(c *imapclient.Client, uids []imap.UID) (map[imap.UID]bool, error) {
	out := map[imap.UID]bool{}
	if len(uids) == 0 {
		return out, nil
	}
	var set imap.UIDSet
	set.AddNum(uids...)
	data, err := c.UIDSearch(&imap.SearchCriteria{UID: []imap.UIDSet{set}}, nil).Wait()
	if err != nil {
		return nil, fmt.Errorf("imap uid search: %w", err)
	}
	for _, uid := range data.AllUIDs() {
		out[uid] = true
	}
	return out, nil
}

// expungeOwn removes the messages Outpost marked \Deleted in the selected
// mailbox. Without UID EXPUNGE, other messages a different client marked
// \Deleted lose the mark for the one EXPUNGE and get it back straight after
// (RFC 4315, section 1), so mail that client meant to keep until it
// expunges is never removed.
func expungeOwn(c *imapclient.Client, uids imap.UIDSet) error {
	if c.Caps().Has(imap.CapUIDPlus) {
		if err := c.UIDExpunge(uids).Close(); err != nil {
			return fmt.Errorf("imap uid expunge: %w", err)
		}
		return nil
	}
	data, err := c.UIDSearch(&imap.SearchCriteria{Flag: []imap.Flag{imap.FlagDeleted}}, nil).Wait()
	if err != nil {
		return fmt.Errorf("imap search deleted: %w", err)
	}
	var others imap.UIDSet
	for _, uid := range data.AllUIDs() {
		if !uids.Contains(uid) {
			others.AddNum(uid)
		}
	}
	if len(others) > 0 {
		if err := c.Store(others, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
			return fmt.Errorf("imap store -\\Deleted: %w", err)
		}
	}
	expErr := c.Expunge().Close()
	if len(others) > 0 {
		if err := markDeleted(c, others); err != nil {
			return errors.Join(expErr, err)
		}
	}
	if expErr != nil {
		return fmt.Errorf("imap expunge: %w", expErr)
	}
	return nil
}

func markDeleted(c *imapclient.Client, uids imap.UIDSet) error {
	if err := c.Store(uids, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		return fmt.Errorf("imap store \\Deleted: %w", err)
	}
	return nil
}

// destLoc is where the server put a moved message, and its mod-sequence there
// on CONDSTORE servers.
type destLoc struct {
	uidValidity uint32
	uid         imap.UID
	modSeq      uint64
}

// maxMoveModSeqHops bounds the move history kept on a message row so the JSON
// column stays small; a flag write-back queued more than 16 moves earlier
// falls back to the destination mod-sequence guard.
const maxMoveModSeqHops = 16

// moveModSeqHop records one completed server move's change counters: what
// Outpost knew before the move, what the server held in the source right
// before moving the message, and what mod-sequence the message got in the
// destination. Flag write-backs queued before the move use this chain to tell
// whether another device changed the message before or between moves.
type moveModSeqHop struct {
	FromFolderID    string `json:"from_folder_id"`
	FromUIDValidity int64  `json:"from_uidvalidity"`
	FromUID         int64  `json:"from_uid"`
	FromKnownModSeq int64  `json:"from_known_modseq,omitempty"`
	PreMoveModSeq   int64  `json:"pre_move_modseq,omitempty"`
	DestFolderID    string `json:"dest_folder_id"`
	DestUIDValidity int64  `json:"dest_uidvalidity"`
	DestUID         int64  `json:"dest_uid"`
	DestModSeq      int64  `json:"dest_modseq,omitempty"`
}

func parseMoveModSeqHops(raw string) []moveModSeqHop {
	if raw == "" {
		return nil
	}
	var hops []moveModSeqHop
	if err := json.Unmarshal([]byte(raw), &hops); err != nil {
		return nil
	}
	return hops
}

func appendMoveModSeqHop(raw string, hop moveModSeqHop) string {
	hops := append(parseMoveModSeqHops(raw), hop)
	if len(hops) > maxMoveModSeqHops {
		hops = hops[len(hops)-maxMoveModSeqHops:]
	}
	b, err := json.Marshal(hops)
	if err != nil {
		return raw
	}
	return string(b)
}

// moveHistoryModified reports whether a flag write-back queued before or
// during one or more moves is already superseded by a server change observed
// right before any of those moves left its source folder.
func moveHistoryModified(item storeFlagsItem, row sqlcgen.MailMessage) bool {
	hops := parseMoveModSeqHops(row.MoveModseqJson)
	if len(hops) == 0 {
		return false
	}
	// Find the first hop that moved the message away from the state item was
	// based on.
	start := -1
	inFlight := false
	switch {
	case item.BaseUIDValidity == 0:
		// Queued while the message sat as a placeholder in item.FolderID; the
		// move whose destination is item.FolderID was in flight.
		for i := len(hops) - 1; i >= 0; i-- {
			if hops[i].DestFolderID == item.FolderID {
				start = i
				inFlight = true
				break
			}
		}
	case item.FolderID == row.FolderID && item.BaseUIDValidity == row.Uidvalidity:
		// Same folder and UIDVALIDITY as today: only check hops if the item's
		// base predates a round-trip move that landed back here.
		last := hops[len(hops)-1]
		if item.BaseModSeq > 0 && last.DestFolderID == row.FolderID && last.DestUIDValidity == row.Uidvalidity && last.DestModSeq > 0 && item.BaseModSeq < last.DestModSeq {
			for i := len(hops) - 1; i >= 0; i-- {
				if hops[i].FromFolderID == item.FolderID && hops[i].FromUIDValidity == item.BaseUIDValidity {
					if i == 0 || hops[i-1].DestModSeq == 0 || item.BaseModSeq >= hops[i-1].DestModSeq {
						start = i
						break
					}
				}
			}
		}
	default:
		for i := len(hops) - 1; i >= 0; i-- {
			if hops[i].FromFolderID == item.FolderID && hops[i].FromUIDValidity == item.BaseUIDValidity {
				if i == 0 || item.BaseModSeq == 0 || hops[i-1].DestModSeq == 0 || item.BaseModSeq >= hops[i-1].DestModSeq {
					start = i
					break
				}
			}
		}
	}
	if start < 0 {
		return false
	}
	known := hops[start].FromKnownModSeq
	if !inFlight {
		known = max(item.BaseModSeq, known)
	}
	if known > 0 && hops[start].PreMoveModSeq > known {
		return true
	}
	for k := start + 1; k < len(hops); k++ {
		hopKnown := max(hops[k-1].DestModSeq, hops[k].FromKnownModSeq)
		if hopKnown > 0 && hops[k].PreMoveModSeq > hopKnown {
			return true
		}
	}
	return false
}

// fetchModSeqs returns the CONDSTORE mod-sequence of each requested UID in the
// currently selected mailbox.
func fetchModSeqs(c *imapclient.Client, uids []imap.UID) (map[imap.UID]uint64, error) {
	out := map[imap.UID]uint64{}
	if len(uids) == 0 {
		return out, nil
	}
	var set imap.UIDSet
	set.AddNum(uids...)
	msgs, err := collectFetchSafe(c, c.Fetch(set, &imap.FetchOptions{UID: true, ModSeq: true}))
	if err != nil {
		return nil, fmt.Errorf("imap fetch modseq: %w", err)
	}
	for _, m := range msgs {
		if m.UID != 0 && m.ModSeq > 0 {
			out[m.UID] = m.ModSeq
		}
	}
	return out, nil
}

// pairUIDs maps each source UID of a COPYUID response to its new UID.
func pairUIDs(src, dst imap.NumSet, uidValidity uint32, out map[imap.UID]destLoc) {
	s, ok1 := src.(imap.UIDSet)
	d, ok2 := dst.(imap.UIDSet)
	if !ok1 || !ok2 || uidValidity == 0 {
		return
	}
	sn, ok1 := s.Nums()
	dn, ok2 := d.Nums()
	if !ok1 || !ok2 || len(sn) != len(dn) {
		return
	}
	for i := range sn {
		out[sn[i]] = destLoc{uidValidity: uidValidity, uid: dn[i]}
	}
}

// findByHeader looks up messages in the selected mailbox by Message-ID and
// returns the newest UID for each item found. A minUID above zero only looks
// at UIDs from minUID up.
func findByHeader(c *imapclient.Client, uidValidity uint32, minUID imap.UID, items []moveJobItem, out map[string]destLoc) error {
	for _, it := range items {
		if it.MessageIDHeader == "" {
			continue
		}
		criteria := &imap.SearchCriteria{
			Header: []imap.SearchCriteriaHeaderField{{Key: "Message-ID", Value: it.MessageIDHeader}},
		}
		if minUID > 0 {
			criteria.UID = []imap.UIDSet{{imap.UIDRange{Start: minUID, Stop: 0}}}
		}
		data, err := c.UIDSearch(criteria, nil).Wait()
		if err != nil {
			return fmt.Errorf("imap search Message-ID: %w", err)
		}
		if uids := data.AllUIDs(); len(uids) > 0 {
			out[it.MessageID] = destLoc{uidValidity: uidValidity, uid: slices.Max(uids)}
		}
	}
	return nil
}

func (s *Service) runMoveMessagesJob(ctx context.Context, rc jobs.RunContext) error {
	var p moveJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil || p.AccountID == "" || len(p.Items) == 0 {
		return jobs.Permanent(errors.New("invalid move job payload"))
	}
	ids := make([]string, len(p.Items))
	for i, it := range p.Items {
		ids[i] = it.MessageID
	}
	unlock := s.lockMessages(ids)
	defer unlock()

	state := newMoveAttemptState(rc.Job.Progress)
	err := s.moveMessagesWithState(ctx, rc, p, state)
	if err != nil && finalTriageAttempt(rc.Job) {
		if !state.rolledBackOnServer && hasRestorablePreFlags(p.Items, state.seen, state.unflag, nil) {
			if restored := s.restorePreFlaggedSource(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p, state.seen, state.unflag, state.afterModSeq); len(restored) > 0 {
				state.restoredModSeq = restored
			}
		}
		meta := &moveFlagMeta{
			beforeModSeq:   state.beforeModSeq,
			afterModSeq:    state.afterModSeq,
			restoredModSeq: state.restoredModSeq,
		}
		// The server still has the mail where it was: show it there again.
		if rerr := s.settleMoveWithMeta(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p, nil, nil, meta, true, nil); rerr != nil {
			return errors.Join(err, rerr)
		}
		// Mail a wake could not bring back tries again later.
		if rerr := s.retryFailedWake(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p); rerr != nil {
			return errors.Join(err, rerr)
		}
	}
	return giveUp(rc.Job, err)
}

func newMoveAttemptState(progress json.RawMessage) *moveAttemptState {
	state := &moveAttemptState{}
	if len(progress) > 0 {
		var prog moveJobProgress
		if json.Unmarshal(progress, &prog) == nil {
			state.seen = maps.Clone(prog.PreFlaggedSeen)
			state.unflag = maps.Clone(prog.PreFlaggedUnflag)
			state.beforeModSeq = maps.Clone(prog.PreFlagBeforeModSeq)
			state.afterModSeq = maps.Clone(prog.PreFlagAfterModSeq)
		}
	}
	return state
}

func (s *Service) moveMessages(ctx context.Context, rc jobs.RunContext, p moveJobPayload) error {
	return s.moveMessagesWithState(ctx, rc, p, newMoveAttemptState(rc.Job.Progress))
}

func (s *Service) moveMessagesWithState(ctx context.Context, rc jobs.RunContext, p moveJobPayload, state *moveAttemptState) (retErr error) {
	if state == nil {
		state = newMoveAttemptState(rc.Job.Progress)
	}
	ws := rc.Job.WorkspaceID
	q := s.store.Queries()
	// The folders are read again once the connection is held: a folder can
	// be renamed or deleted while the job waits for it.
	folders := func(ctx context.Context) (src, dest sqlcgen.MailFolder, gone bool, err error) {
		src, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.SourceFolderID})
		srcErr := err
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return src, dest, false, err
		}
		dest, err = q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.DestFolderID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return src, dest, false, err
		}
		return src, dest, srcErr != nil || err != nil, nil
	}
	if _, _, gone, err := folders(ctx); err != nil || gone {
		if err != nil {
			return err
		}
		// A folder was removed: drop the placeholders and let sync find the mail.
		return s.settleMove(ctx, ws, p, nil, nil, false, rc.CompleteTx)
	}

	sess, ctx, closeFn, err := s.openTriageSession(ctx, ws, p.AccountID)
	if err != nil || sess == nil {
		return err
	}
	defer closeFn()
	c := sess.client
	src, dest, removed, err := folders(ctx)
	if err != nil {
		return err
	}
	if removed {
		return s.settleMove(ctx, ws, p, nil, nil, false, rc.CompleteTx)
	}

	condstore := c.Caps().Has(imap.CapCondStore)
	srcSelected := false
	defer func() {
		if retErr == nil || !finalTriageAttempt(rc.Job) || !hasRestorablePreFlags(p.Items, state.seen, state.unflag, nil) {
			return
		}
		pendingFlags, pErr := pendingFlagWritesTx(context.WithoutCancel(ctx), q, ws)
		if pErr != nil {
			pendingFlags = nil
		}
		if !hasRestorablePreFlags(p.Items, state.seen, state.unflag, pendingFlags) {
			state.rolledBackOnServer = true
			return
		}
		if restored, ok := restorePreFlaggedOnConn(c, src.ImapName, p.UIDValidity, srcSelected, condstore, p.Items, state.seen, state.unflag, pendingFlags, state.afterModSeq); ok {
			state.rolledBackOnServer = true
			state.restoredModSeq = restored
		}
	}()

	var srcSelectOpts *imap.SelectOptions
	if condstore {
		srcSelectOpts = &imap.SelectOptions{CondStore: true}
	}
	sel, err := c.Select(src.ImapName, srcSelectOpts).Wait()
	if err != nil {
		return fmt.Errorf("select %s: %w", src.ImapName, err)
	}
	if int64(sel.UIDValidity) != p.UIDValidity {
		// Every UID in the source changed. Sync fetches the folder again, so
		// the placeholders go and the mail shows up wherever it is.
		return s.settleMove(ctx, ws, p, nil, nil, false, rc.CompleteTx)
	}
	srcSelected = true
	uids := make([]imap.UID, len(p.Items))
	for i, it := range p.Items {
		uids[i] = imap.UID(it.UID)
	}
	present, err := presentUIDs(c, uids)
	if err != nil {
		return err
	}

	hasMove := c.Caps().Has(imap.CapMove)
	hasUIDPlus := c.Caps().Has(imap.CapUIDPlus)
	var prog moveJobProgress
	if len(rc.Job.Progress) > 0 {
		_ = json.Unmarshal(rc.Job.Progress, &prog)
	}
	preMoveModSeq := map[string]uint64{}
	for mid, ms := range prog.PreMoveModSeq {
		if ms > 0 {
			preMoveModSeq[mid] = ms
		}
	}

	// Strictly for items with an empty Message-ID on servers without UIDPLUS
	// (no COPYUID) that actually need \Seen or -\Flagged changed from their
	// pre-move state: apply the flag update on the source UID before
	// fetchModSeqs and MOVE/COPY so the moved copy inherits the flags even
	// without COPYUID or Message-ID lookup. Normal UIDPLUS servers keep zero
	// source mutation and rely on applySeenInDest.
	var preFlagUIDs []imap.UID
	var addSeenSet, delFlaggedSet imap.UIDSet
	var addSeenIDs, delFlaggedIDs []string
	var justPreFlagged []moveJobItem
	if !hasUIDPlus {
		for _, it := range p.Items {
			uid := imap.UID(it.UID)
			if !present[uid] || it.MessageIDHeader != "" {
				continue
			}
			needSeen := !it.Unseen && it.Seen && it.WasUnread && !prog.PreFlaggedSeen[it.MessageID]
			needUnflag := it.Unflag && it.WasFlagged && !prog.PreFlaggedUnflag[it.MessageID]
			if !needSeen && !needUnflag {
				continue
			}
			preFlagUIDs = append(preFlagUIDs, uid)
			justPreFlagged = append(justPreFlagged, it)
			if needSeen {
				addSeenSet.AddNum(uid)
				addSeenIDs = append(addSeenIDs, it.MessageID)
			}
			if needUnflag {
				delFlaggedSet.AddNum(uid)
				delFlaggedIDs = append(delFlaggedIDs, it.MessageID)
			}
		}
	}
	if len(preFlagUIDs) > 0 {
		if condstore {
			beforeModSeqs, err := fetchModSeqs(c, preFlagUIDs)
			if err != nil {
				return err
			}
			beforeChanged := false
			for _, it := range justPreFlagged {
				if ms := beforeModSeqs[imap.UID(it.UID)]; ms > 0 {
					if prog.PreFlagBeforeModSeq == nil {
						prog.PreFlagBeforeModSeq = map[string]uint64{}
					}
					if prog.PreFlagBeforeModSeq[it.MessageID] == 0 {
						prog.PreFlagBeforeModSeq[it.MessageID] = ms
						beforeChanged = true
					}
				}
			}
			if beforeChanged {
				state.beforeModSeq = maps.Clone(prog.PreFlagBeforeModSeq)
				if err := prog.save(ctx, rc); err != nil {
					return err
				}
			}
		}
		if len(addSeenSet) > 0 {
			if err := c.Store(addSeenSet, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close(); err != nil {
				return fmt.Errorf("imap pre-move store +flags \\Seen in %s: %w", src.ImapName, err)
			}
			if prog.PreFlaggedSeen == nil {
				prog.PreFlaggedSeen = map[string]bool{}
			}
			for _, mid := range addSeenIDs {
				prog.PreFlaggedSeen[mid] = true
			}
			state.seen = maps.Clone(prog.PreFlaggedSeen)
			if err := prog.save(ctx, rc); err != nil {
				return err
			}
		}
		if len(delFlaggedSet) > 0 {
			if err := c.Store(delFlaggedSet, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagFlagged}}, nil).Close(); err != nil {
				return fmt.Errorf("imap pre-move store -flags \\Flagged in %s: %w", src.ImapName, err)
			}
			if prog.PreFlaggedUnflag == nil {
				prog.PreFlaggedUnflag = map[string]bool{}
			}
			for _, mid := range delFlaggedIDs {
				prog.PreFlaggedUnflag[mid] = true
			}
			state.unflag = maps.Clone(prog.PreFlaggedUnflag)
			if err := prog.save(ctx, rc); err != nil {
				return err
			}
		}
	}

	if condstore {
		var presentList []imap.UID
		for _, it := range p.Items {
			if present[imap.UID(it.UID)] {
				presentList = append(presentList, imap.UID(it.UID))
			}
		}
		if len(presentList) > 0 {
			modseqs, err := fetchModSeqs(c, presentList)
			if err != nil {
				return err
			}
			for _, it := range p.Items {
				if ms := modseqs[imap.UID(it.UID)]; ms > preMoveModSeq[it.MessageID] {
					preMoveModSeq[it.MessageID] = ms
				}
			}
			afterChanged := false
			for _, it := range p.Items {
				if !(prog.PreFlaggedSeen[it.MessageID] || prog.PreFlaggedUnflag[it.MessageID]) {
					continue
				}
				ms := modseqs[imap.UID(it.UID)]
				if ms == 0 {
					continue
				}
				if slices.ContainsFunc(justPreFlagged, func(j moveJobItem) bool { return j.MessageID == it.MessageID }) ||
					prog.PreFlagAfterModSeq[it.MessageID] == 0 {
					if prog.PreFlagAfterModSeq == nil {
						prog.PreFlagAfterModSeq = map[string]uint64{}
					}
					if prog.PreFlagAfterModSeq[it.MessageID] != ms {
						prog.PreFlagAfterModSeq[it.MessageID] = ms
						afterChanged = true
					}
				}
			}
			if afterChanged {
				state.afterModSeq = maps.Clone(prog.PreFlagAfterModSeq)
				prog.PreMoveModSeq = maps.Clone(preMoveModSeq)
				if err := prog.save(ctx, rc); err != nil {
					return err
				}
			}
		}
	}
	mapped := map[string]destLoc{}
	// Mail no longer at its source UID may already be in the destination: an
	// earlier attempt moved it, or another device did. On a retry without
	// MOVE, an earlier attempt may also have copied mail it did not get to
	// remove from the source. Only this job's own copies count for that, since
	// the original is removed once its copy is found: the UID the server named
	// for the copy, or a Message-ID match among the UIDs the job's copies took.
	var gone, copiedBefore []moveJobItem
	for _, it := range p.Items {
		switch {
		case !present[imap.UID(it.UID)]:
			gone = append(gone, it)
		case !hasMove && prog.DestUIDNext > 0:
			copiedBefore = append(copiedBefore, it)
		}
	}
	if len(gone)+len(copiedBefore) > 0 {
		srcSelected = false
		dsel, err := c.Select(dest.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			return fmt.Errorf("examine %s: %w", dest.ImapName, err)
		}
		sameDest := dsel.UIDValidity == prog.DestUIDValidity
		if sameDest && len(prog.Copied) > 0 {
			var known []imap.UID
			for _, it := range append(slices.Clone(gone), copiedBefore...) {
				if uid, ok := prog.Copied[it.MessageID]; ok {
					known = append(known, imap.UID(uid))
				}
			}
			still, err := presentUIDs(c, known)
			if err != nil {
				return err
			}
			for mid, uid := range prog.Copied {
				if still[imap.UID(uid)] {
					mapped[mid] = destLoc{uidValidity: dsel.UIDValidity, uid: imap.UID(uid)}
				}
			}
		}
		unmapped := func(items []moveJobItem) []moveJobItem {
			return slices.DeleteFunc(slices.Clone(items), func(it moveJobItem) bool {
				_, ok := mapped[it.MessageID]
				return ok
			})
		}
		if err := findByHeader(c, dsel.UIDValidity, 0, unmapped(gone), mapped); err != nil {
			return err
		}
		if sameDest {
			if err := findByHeader(c, dsel.UIDValidity, imap.UID(prog.DestUIDNext), unmapped(copiedBefore), mapped); err != nil {
				return err
			}
		}
		if sel, err = c.Select(src.ImapName, srcSelectOpts).Wait(); err != nil {
			return fmt.Errorf("select %s: %w", src.ImapName, err)
		}
		if int64(sel.UIDValidity) != p.UIDValidity {
			return s.settleMove(ctx, ws, p, nil, nil, false, rc.CompleteTx)
		}
		srcSelected = true
	}

	var all, toCopy imap.UIDSet
	var moved []moveJobItem
	for _, it := range p.Items {
		uid := imap.UID(it.UID)
		if !present[uid] {
			continue
		}
		all.AddNum(uid)
		moved = append(moved, it)
		if _, done := mapped[it.MessageID]; !done {
			toCopy.AddNum(uid)
		}
	}
	byUID := map[imap.UID]destLoc{}
	if len(all) > 0 {
		if hasMove {
			if len(preMoveModSeq) > 0 && (!maps.Equal(prog.PreMoveModSeq, preMoveModSeq) || len(justPreFlagged) > 0) {
				// Save the pre-move mod-sequences before UID MOVE so a retry
				// after a post-MOVE drop still knows what the source held.
				prog.PreMoveModSeq = maps.Clone(preMoveModSeq)
				if err := prog.save(ctx, rc); err != nil {
					return err
				}
			}
			data, err := c.Move(all, dest.ImapName).Wait()
			if err != nil {
				return fmt.Errorf("imap move to %s: %w", dest.ImapName, err)
			}
			pairUIDs(data.SourceUIDs, data.DestUIDs, data.UIDValidity, byUID)
		} else {
			if len(toCopy) > 0 {
				status, err := c.Status(dest.ImapName, &imap.StatusOptions{UIDNext: true, UIDValidity: true}).Wait()
				if err != nil {
					return fmt.Errorf("imap status %s: %w", dest.ImapName, err)
				}
				if prog.DestUIDNext == 0 || prog.DestUIDValidity != status.UIDValidity {
					prog.DestUIDValidity = status.UIDValidity
					prog.DestUIDNext = uint32(status.UIDNext)
					prog.Copied = nil
					prog.PreMoveModSeq = maps.Clone(preMoveModSeq)
					if err := prog.save(ctx, rc); err != nil {
						return err
					}
				} else if len(preMoveModSeq) > 0 && (!maps.Equal(prog.PreMoveModSeq, preMoveModSeq) || len(justPreFlagged) > 0) {
					prog.PreMoveModSeq = maps.Clone(preMoveModSeq)
					if err := prog.save(ctx, rc); err != nil {
						return err
					}
				}
				data, err := c.Copy(toCopy, dest.ImapName).Wait()
				if err != nil {
					return fmt.Errorf("imap copy to %s: %w", dest.ImapName, err)
				}
				pairUIDs(data.SourceUIDs, data.DestUIDs, data.UIDValidity, byUID)
				if data.UIDValidity == prog.DestUIDValidity {
					for _, it := range moved {
						if loc, ok := byUID[imap.UID(it.UID)]; ok {
							if prog.Copied == nil {
								prog.Copied = map[string]uint32{}
							}
							prog.Copied[it.MessageID] = uint32(loc.uid)
						}
					}
					if len(prog.Copied) > 0 {
						if err := prog.save(ctx, rc); err != nil {
							return err
						}
					}
				}
			}
			// The copy is safe on the server before the original is removed.
			if err := markDeleted(c, all); err != nil {
				return err
			}
			if err := expungeOwn(c, all); err != nil {
				return err
			}
		}
	}
	var unnamed []moveJobItem
	for _, it := range moved {
		if loc, ok := byUID[imap.UID(it.UID)]; ok {
			mapped[it.MessageID] = loc
		} else if _, ok := mapped[it.MessageID]; !ok {
			unnamed = append(unnamed, it)
		}
	}
	destSelected := false
	var destSelValidity uint32
	if len(unnamed) > 0 {
		// No COPYUID: find the new UIDs by Message-ID.
		srcSelected = false
		dsel, err := c.Select(dest.ImapName, &imap.SelectOptions{ReadOnly: true, CondStore: condstore}).Wait()
		if err != nil {
			return fmt.Errorf("examine %s: %w", dest.ImapName, err)
		}
		destSelected = true
		destSelValidity = dsel.UIDValidity
		var minUID imap.UID
		if prog.DestUIDValidity == dsel.UIDValidity {
			minUID = imap.UID(prog.DestUIDNext)
		}
		if err := findByHeader(c, dsel.UIDValidity, minUID, unnamed, mapped); err != nil {
			return err
		}
	}
	seenUpdated, seenValidity, err := applySeenInDest(c, dest.ImapName, p.Items, mapped, condstore)
	if err != nil {
		srcSelected = false
		return err
	}
	if seenUpdated {
		srcSelected = false
		destSelected = true
		destSelValidity = seenValidity
	}
	if condstore && len(mapped) > 0 {
		if !destSelected {
			srcSelected = false
			dsel, err := c.Select(dest.ImapName, &imap.SelectOptions{ReadOnly: true, CondStore: true}).Wait()
			if err != nil {
				return fmt.Errorf("examine %s: %w", dest.ImapName, err)
			}
			destSelValidity = dsel.UIDValidity
		}
		var destUIDs []imap.UID
		for _, loc := range mapped {
			if loc.uidValidity == destSelValidity {
				destUIDs = append(destUIDs, loc.uid)
			}
		}
		if len(destUIDs) > 0 {
			destModSeqs, err := fetchModSeqs(c, destUIDs)
			if err != nil {
				return err
			}
			for mid, loc := range mapped {
				if loc.uidValidity == destSelValidity {
					loc.modSeq = destModSeqs[loc.uid]
					mapped[mid] = loc
				}
			}
		}
	}
	meta := &moveFlagMeta{
		beforeModSeq: state.beforeModSeq,
		afterModSeq:  state.afterModSeq,
	}
	return s.settleMoveWithMeta(ctx, ws, p, mapped, preMoveModSeq, meta, false, rc.CompleteTx)
}

func hasRestorablePreFlags(items []moveJobItem, preSeen, preUnflag, pendingFlags map[string]bool) bool {
	for _, it := range items {
		if pendingFlags[it.MessageID] {
			continue
		}
		if (preSeen[it.MessageID] && !it.Unseen && it.Seen && it.WasUnread) ||
			(preUnflag[it.MessageID] && it.Unflag && it.WasFlagged) {
			return true
		}
	}
	return false
}

// restorePreFlaggedOnConn sends the inverse flag restore on any source UID that
// Outpost pre-flagged before the move failed on its final attempt, skipping
// messages with a newer pending local flag write. When CONDSTORE is active, a
// post-rollback MODSEQ is returned only if no other client modified the source
// message between Outpost's pre-flag STORE and this rollback.
func restorePreFlaggedOnConn(
	c *imapclient.Client,
	srcImapName string,
	uidValidity int64,
	srcSelected bool,
	condstore bool,
	items []moveJobItem,
	preSeen map[string]bool,
	preUnflag map[string]bool,
	pendingFlags map[string]bool,
	afterModSeq map[string]uint64,
) (map[string]uint64, bool) {
	if !srcSelected {
		var opts *imap.SelectOptions
		if condstore {
			opts = &imap.SelectOptions{CondStore: true}
		}
		sel, err := c.Select(srcImapName, opts).Wait()
		if err != nil {
			return nil, false
		}
		if int64(sel.UIDValidity) != uidValidity {
			return nil, true
		}
	}
	var candidateUIDs []imap.UID
	for _, it := range items {
		if pendingFlags[it.MessageID] {
			continue
		}
		if (preSeen[it.MessageID] && !it.Unseen && it.Seen && it.WasUnread) ||
			(preUnflag[it.MessageID] && it.Unflag && it.WasFlagged) {
			candidateUIDs = append(candidateUIDs, imap.UID(it.UID))
		}
	}
	if len(candidateUIDs) == 0 {
		return nil, true
	}
	present, err := presentUIDs(c, candidateUIDs)
	if err != nil {
		return nil, false
	}
	var delSeenSet, addFlaggedSet imap.UIDSet
	var restoredUIDs []imap.UID
	for _, it := range items {
		if pendingFlags[it.MessageID] {
			continue
		}
		uid := imap.UID(it.UID)
		if !present[uid] {
			continue
		}
		touched := false
		if preSeen[it.MessageID] && !it.Unseen && it.Seen && it.WasUnread {
			delSeenSet.AddNum(uid)
			touched = true
		}
		if preUnflag[it.MessageID] && it.Unflag && it.WasFlagged {
			addFlaggedSet.AddNum(uid)
			touched = true
		}
		if touched {
			restoredUIDs = append(restoredUIDs, uid)
		}
	}
	var preRestoreModSeqs map[imap.UID]uint64
	if condstore && len(restoredUIDs) > 0 {
		if ms, err := fetchModSeqs(c, restoredUIDs); err == nil {
			preRestoreModSeqs = ms
		}
	}
	if len(delSeenSet) > 0 {
		if err := c.Store(delSeenSet, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close(); err != nil {
			return nil, false
		}
	}
	if len(addFlaggedSet) > 0 {
		if err := c.Store(addFlaggedSet, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagFlagged}}, nil).Close(); err != nil {
			return nil, false
		}
	}
	var restoredModSeq map[string]uint64
	if condstore && len(restoredUIDs) > 0 && preRestoreModSeqs != nil {
		if modseqs, err := fetchModSeqs(c, restoredUIDs); err == nil {
			restoredModSeq = make(map[string]uint64, len(restoredUIDs))
			for _, it := range items {
				uid := imap.UID(it.UID)
				after := afterModSeq[it.MessageID]
				if after > 0 && preRestoreModSeqs[uid] == after {
					if ms := modseqs[uid]; ms > 0 {
						restoredModSeq[it.MessageID] = ms
					}
				}
			}
		}
	}
	return restoredModSeq, true
}

// restorePreFlaggedSource opens a fresh session to roll back pre-move source
// flags when the failing attempt's connection was closed or never opened.
func (s *Service) restorePreFlaggedSource(ctx context.Context, ws string, p moveJobPayload, preSeen, preUnflag map[string]bool, afterModSeq map[string]uint64) map[string]uint64 {
	restoreCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	pendingFlags, err := pendingFlagWritesTx(restoreCtx, s.store.Queries(), ws)
	if err != nil {
		pendingFlags = nil
	}
	if !hasRestorablePreFlags(p.Items, preSeen, preUnflag, pendingFlags) {
		return nil
	}
	src, err := s.store.Queries().GetMailFolder(restoreCtx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.SourceFolderID})
	if err != nil {
		return nil
	}
	sess, _, closeFn, err := s.openTriageSession(restoreCtx, ws, p.AccountID)
	if err != nil || sess == nil {
		return nil
	}
	defer closeFn()
	condstore := sess.client.Caps().Has(imap.CapCondStore)
	restored, _ := restorePreFlaggedOnConn(sess.client, src.ImapName, p.UIDValidity, false, condstore, p.Items, preSeen, preUnflag, pendingFlags, afterModSeq)
	return restored
}

// applySeenInDest updates the \Seen and \Flagged flags of moved messages
// marked Seen, Unseen, or Unflag, at their new UIDs in the destination. It
// reports whether dest was selected and its UIDVALIDITY, so the caller can
// reuse the selection.
func applySeenInDest(c *imapclient.Client, destName string, items []moveJobItem, mapped map[string]destLoc, condstore bool) (bool, uint32, error) {
	need := false
	for _, it := range items {
		if _, ok := mapped[it.MessageID]; ok && (it.Seen || it.Unseen || it.Unflag) {
			need = true
			break
		}
	}
	if !need {
		return false, 0, nil
	}
	var opts *imap.SelectOptions
	if condstore {
		opts = &imap.SelectOptions{CondStore: true}
	}
	sel, err := c.Select(destName, opts).Wait()
	if err != nil {
		return false, 0, fmt.Errorf("select %s: %w", destName, err)
	}
	var addSeenSet, delSeenSet, delFlaggedSet imap.UIDSet
	for _, it := range items {
		loc, ok := mapped[it.MessageID]
		if !ok || loc.uidValidity != sel.UIDValidity {
			continue
		}
		if it.Unseen {
			delSeenSet.AddNum(loc.uid)
		} else if it.Seen {
			addSeenSet.AddNum(loc.uid)
		}
		if it.Unflag {
			delFlaggedSet.AddNum(loc.uid)
		}
	}
	if len(addSeenSet) > 0 {
		if err := c.Store(addSeenSet, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close(); err != nil {
			return false, 0, fmt.Errorf("imap store +flags \\Seen in %s: %w", destName, err)
		}
	}
	if len(delSeenSet) > 0 {
		if err := c.Store(delSeenSet, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close(); err != nil {
			return false, 0, fmt.Errorf("imap store -flags \\Seen in %s: %w", destName, err)
		}
	}
	if len(delFlaggedSet) > 0 {
		if err := c.Store(delFlaggedSet, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagFlagged}}, nil).Close(); err != nil {
			return false, 0, fmt.Errorf("imap store -flags \\Flagged in %s: %w", destName, err)
		}
	}
	return true, sel.UIDValidity, nil
}

// settleMove records where a move job's messages ended up. A mapped message
// takes its server position under the same ID. An unmapped one goes back to
// its source position when restore is set (the server never moved it, so any
// read/flag changes the move made are rolled back unless a newer flag write is
// pending), or is dropped for sync to find again.
func (s *Service) settleMove(
	ctx context.Context,
	ws string,
	p moveJobPayload,
	mapped map[string]destLoc,
	preMoveModSeq map[string]uint64,
	restore bool,
	complete func(context.Context, *sqlcgen.Queries, json.RawMessage) error,
) error {
	return s.settleMoveWithMeta(ctx, ws, p, mapped, preMoveModSeq, nil, restore, complete)
}

func (s *Service) settleMoveWithMeta(
	ctx context.Context,
	ws string,
	p moveJobPayload,
	mapped map[string]destLoc,
	preMoveModSeq map[string]uint64,
	meta *moveFlagMeta,
	restore bool,
	complete func(context.Context, *sqlcgen.Queries, json.RawMessage) error,
) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	touched := map[string]map[string]bool{p.AccountID: {p.SourceFolderID: true, p.DestFolderID: true}}
	var last wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		last = wsync.Change{}
		record := func(messageID, folderID string, version int64, op wsync.Op) error {
			in := wsync.AppendInput{
				WorkspaceID:  ws,
				Pillar:       "mail",
				ResourceType: "mail_message",
				ResourceID:   messageID,
				ParentID:     folderID,
				Op:           op,
			}
			if op == wsync.OpUpsert {
				in.ETag = mailMessageETag(messageID, version)
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, in)
			last = ch
			return err
		}
		resync := false
		settledIDs := map[string]bool{}
		var pendingFlags map[string]bool
		if restore && slices.ContainsFunc(p.Items, func(it moveJobItem) bool {
			return (it.Seen && it.WasUnread) || (it.Unflag && it.WasFlagged)
		}) {
			var err error
			pendingFlags, err = pendingFlagWritesTx(ctx, q, ws)
			if err != nil {
				return err
			}
		}
		var touchedThreads []string
		var revertHistoryIDs []int64
		for _, it := range p.Items {
			row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: ws, ID: it.MessageID})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if row.FolderID != p.DestFolderID || row.Uidvalidity != 0 || row.Uid != it.PlaceholderUID {
				continue // Settled by an earlier attempt.
			}
			if row.ThreadID != "" {
				touchedThreads = append(touchedThreads, row.ThreadID)
			}
			to := sqlcgen.SettleMailMessageMoveParams{
				UpdatedAt:       nowStr,
				WorkspaceID:     ws,
				ID:              it.MessageID,
				FromFolderID:    p.DestFolderID,
				FromUidvalidity: 0,
				FromUid:         it.PlaceholderUID,
				MoveModseqJson:  row.MoveModseqJson,
			}
			if loc, ok := mapped[it.MessageID]; ok {
				to.FolderID, to.Uidvalidity, to.Uid, to.Modseq = p.DestFolderID, int64(loc.uidValidity), int64(loc.uid), int64(loc.modSeq)
				fromKnown := row.PreMoveModseq
				if meta != nil && row.PreMoveModseq > 0 {
					before := int64(meta.beforeModSeq[it.MessageID])
					after := int64(meta.afterModSeq[it.MessageID])
					if before > 0 && before <= row.PreMoveModseq && after > fromKnown {
						fromKnown = after
					}
				}
				preMod := int64(preMoveModSeq[it.MessageID])
				if preMod > 0 || loc.modSeq > 0 || fromKnown > 0 {
					to.MoveModseqJson = appendMoveModSeqHop(row.MoveModseqJson, moveModSeqHop{
						FromFolderID:    p.SourceFolderID,
						FromUIDValidity: p.UIDValidity,
						FromUID:         it.UID,
						FromKnownModSeq: fromKnown,
						PreMoveModSeq:   preMod,
						DestFolderID:    p.DestFolderID,
						DestUIDValidity: int64(loc.uidValidity),
						DestUID:         int64(loc.uid),
						DestModSeq:      int64(loc.modSeq),
					})
				}
			} else if restore {
				if it.MoveHistoryID > 0 {
					revertHistoryIDs = append(revertHistoryIDs, it.MoveHistoryID)
				}
				restoredMod := row.PreMoveModseq
				if meta != nil && row.PreMoveModseq > 0 {
					before := int64(meta.beforeModSeq[it.MessageID])
					postRestore := int64(meta.restoredModSeq[it.MessageID])
					if before > 0 && before <= row.PreMoveModseq && postRestore > restoredMod {
						restoredMod = postRestore
					}
				}
				to.FolderID, to.Uidvalidity, to.Uid, to.Modseq = p.SourceFolderID, p.UIDValidity, it.UID, restoredMod
			} else {
				if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{WorkspaceID: ws, ID: it.MessageID}); err != nil {
					return err
				}
				resync = true
				if err := record(it.MessageID, p.DestFolderID, 0, wsync.OpDelete); err != nil {
					return err
				}
				continue
			}
			// Sync may already hold the server's copy at that position under
			// another ID. The moved message keeps its own ID.
			other, err := q.GetMailMessageIDAt(ctx, sqlcgen.GetMailMessageIDAtParams{
				WorkspaceID: ws, FolderID: to.FolderID, Uidvalidity: to.Uidvalidity, Uid: to.Uid,
			})
			switch {
			case errors.Is(err, sql.ErrNoRows):
			case err != nil:
				return err
			default:
				if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{WorkspaceID: ws, ID: other}); err != nil {
					return err
				}
				if err := record(other, to.FolderID, 0, wsync.OpDelete); err != nil {
					return err
				}
			}
			n, err := q.SettleMailMessageMove(ctx, to)
			if err != nil {
				return err
			}
			if n > 0 {
				settledIDs[it.MessageID] = true
				version := row.Version + 1
				if restore && !pendingFlags[it.MessageID] {
					restoreUnread := it.Seen && it.WasUnread && row.IsRead != 0
					restoreFlagged := it.Unflag && it.WasFlagged && row.IsFlagged == 0
					if restoreUnread || restoreFlagged {
						flags := decodeStringSlice(row.FlagsJson)
						isRead := row.IsRead
						isFlagged := row.IsFlagged
						if restoreUnread {
							flags = setIMAPFlag(flags, string(imap.FlagSeen), false)
							isRead = 0
						}
						if restoreFlagged {
							flags = setIMAPFlag(flags, string(imap.FlagFlagged), true)
							isFlagged = 1
						}
						raw, err := json.Marshal(flags)
						if err != nil {
							return err
						}
						updated, err := q.UpdateMailMessageLocalFlags(ctx, sqlcgen.UpdateMailMessageLocalFlagsParams{
							FlagsJson:   string(raw),
							IsRead:      isRead,
							IsFlagged:   isFlagged,
							UpdatedAt:   nowStr,
							WorkspaceID: ws,
							ID:          it.MessageID,
						})
						if err != nil {
							return err
						}
						version = updated.Version
					}
				}
				if err := record(it.MessageID, to.FolderID, version, wsync.OpUpsert); err != nil {
					return err
				}
			}
		}
		if len(revertHistoryIDs) > 0 {
			if err := q.DeleteMailMoveHistoryByIDs(ctx, sqlcgen.DeleteMailMoveHistoryByIDsParams{
				WorkspaceID: ws,
				Ids:         revertHistoryIDs,
			}); err != nil {
				return err
			}
		}
		if resync && s.jobs != nil {
			// A dropped message is no longer at its source UID; sync finds it
			// as new mail wherever the server holds it now.
			if _, err := s.enqueueSyncAccountTx(ctx, q, ws, p.AccountID); err != nil {
				return err
			}
		}
		if err := syncThreadsDraftBumpTx(ctx, q, ws, touchedThreads); err != nil {
			return err
		}
		if err := refreshTouchedFolders(ctx, q, s.clock, ws, nowStr, touched, func(ch wsync.Change) { last = ch }); err != nil {
			return err
		}
		if s.jobs != nil && len(settledIDs) > 0 {
			if err := s.wakePendingFlagWritesTx(ctx, q, ws, settledIDs); err != nil {
				return err
			}
		}
		if complete != nil {
			return complete(ctx, q, nil)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.publishTouchedCounts(ctx, ws, touched)
	if last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(last)
	}
	return nil
}

// wakePendingFlagWritesTx moves any queued flag write-backs created while one
// of settledIDs was moving (BaseUIDValidity == 0) forward to run at once, so a
// flag change queued while a move was in flight (such as Undo restoring unread
// or flagged state) does not sit through a retry backoff.
func (s *Service) wakePendingFlagWritesTx(ctx context.Context, q *sqlcgen.Queries, ws string, settledIDs map[string]bool) error {
	rows, err := q.ListPendingMailFlagWrites(ctx, sql.NullString{String: ws, Valid: true})
	if err != nil {
		return err
	}
	woken := map[string]bool{}
	for _, r := range rows {
		if r.DedupeKey == "" || woken[r.DedupeKey] {
			continue
		}
		var pl storeFlagsPayload
		if json.Unmarshal([]byte(r.PayloadJson), &pl) != nil {
			continue
		}
		matches := false
		for _, it := range pl.Items {
			if it.BaseUIDValidity == 0 && settledIDs[it.MessageID] {
				matches = true
				break
			}
		}
		if !matches {
			continue
		}
		woken[r.DedupeKey] = true
		if err := s.jobs.RunNowTx(ctx, q, ws, r.DedupeKey); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) runDeleteMessagesJob(ctx context.Context, rc jobs.RunContext) error {
	var p deleteJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil || p.AccountID == "" || p.FolderID == "" || len(p.Items) == 0 {
		return jobs.Permanent(errors.New("invalid delete job payload"))
	}
	err := s.deleteMessages(ctx, rc.Job.WorkspaceID, p, rc.CompleteTx)
	if err != nil && finalTriageAttempt(rc.Job) {
		// The delete never reached the server: reset the folder's sync point so
		// sync restores any message the server still holds.
		if rerr := s.reconcileFolders(context.WithoutCancel(ctx), rc.Job.WorkspaceID, p.AccountID, []string{p.FolderID}); rerr != nil {
			return errors.Join(err, rerr)
		}
	}
	return giveUp(rc.Job, err)
}

func (s *Service) deleteMessages(
	ctx context.Context,
	ws string,
	p deleteJobPayload,
	complete func(context.Context, *sqlcgen.Queries, json.RawMessage) error,
) error {
	f, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.FolderID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !hiddenRole(f.Role) {
		// Deleting for good happens only in Trash and Spam. The folder's role
		// changed since: leave the server alone and let sync restore the mail.
		return s.reconcileFolders(ctx, ws, p.AccountID, []string{p.FolderID})
	}

	sess, ctx, closeFn, err := s.openTriageSession(ctx, ws, p.AccountID)
	if err != nil || sess == nil {
		return err
	}
	defer closeFn()
	c := sess.client

	// Re-read the folder once the command slot is held in case its role or
	// name changed while this waited.
	f, err = s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.FolderID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !hiddenRole(f.Role) {
		return s.reconcileFolders(ctx, ws, p.AccountID, []string{p.FolderID})
	}

	sel, err := c.Select(f.ImapName, nil).Wait()
	if err != nil {
		return fmt.Errorf("select %s: %w", f.ImapName, err)
	}
	if int64(sel.UIDValidity) != p.UIDValidity {
		// The UIDs no longer name these messages; never delete by them, and
		// reconcile the folder so sync restores what the server still holds.
		return s.reconcileFolders(ctx, ws, p.AccountID, []string{p.FolderID})
	}
	uids := make([]imap.UID, len(p.Items))
	for i, it := range p.Items {
		uids[i] = imap.UID(it.UID)
	}
	for start := 0; start < len(uids); start += deleteUIDBatchSize {
		chunk := uids[start:min(start+deleteUIDBatchSize, len(uids))]
		present, err := presentUIDs(c, chunk)
		if err != nil {
			return err
		}
		var set imap.UIDSet
		for _, uid := range chunk {
			if present[uid] {
				set.AddNum(uid)
			}
		}
		if len(set) == 0 {
			continue
		}
		if err := markDeleted(c, set); err != nil {
			return err
		}
		if err := expungeOwn(c, set); err != nil {
			return err
		}
	}
	return s.settleDelete(ctx, ws, p, complete)
}

// settleDelete removes any local rows from the delete snapshot that a sync may
// have re-imported while the job waited or retried, refreshes folder counts so
// they match what remains, and completes the job in the same transaction.
func (s *Service) settleDelete(
	ctx context.Context,
	ws string,
	p deleteJobPayload,
	complete func(context.Context, *sqlcgen.Queries, json.RawMessage) error,
) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	touched := map[string]map[string]bool{p.AccountID: {p.FolderID: true}}
	var (
		last    wsync.Change
		changed bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		last = wsync.Change{}
		changed = false
		before, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.FolderID})
		if errors.Is(err, sql.ErrNoRows) {
			if complete != nil {
				return complete(ctx, q, nil)
			}
			return nil
		}
		if err != nil {
			return err
		}
		removed := false
		for _, it := range p.Items {
			mid, err := q.GetMailMessageIDAt(ctx, sqlcgen.GetMailMessageIDAtParams{
				WorkspaceID: ws,
				FolderID:    p.FolderID,
				Uidvalidity: p.UIDValidity,
				Uid:         it.UID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{
				WorkspaceID: ws,
				ID:          mid,
			}); err != nil {
				return err
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  ws,
				Pillar:       "mail",
				ResourceType: "mail_message",
				ResourceID:   mid,
				ParentID:     p.FolderID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			last = ch
			removed = true
		}
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: ws,
			ID:          p.FolderID,
		}); err != nil {
			return err
		}
		after, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: p.FolderID})
		if err != nil {
			return err
		}
		if removed || after.TotalCount != before.TotalCount || after.UnreadCount != before.UnreadCount {
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  ws,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   p.FolderID,
				ParentID:     p.AccountID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			last = ch
			changed = true
		}
		if complete != nil {
			return complete(ctx, q, nil)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if changed {
		s.publishTouchedCounts(ctx, ws, touched)
	}
	if last.Seq != 0 && s.syncSvc != nil {
		s.syncSvc.NotifyChange(last)
	}
	return nil
}

// reconcileFolders clears the named folders' sync checkpoints and queues an
// account sync so local rows and flags match the server again.
func (s *Service) reconcileFolders(ctx context.Context, ws, accountID string, folderIDs []string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: ws, ID: accountID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			return nil
		}
		if err != nil {
			return err
		}
		for _, fid := range folderIDs {
			if err := q.ResetMailFolderSyncState(ctx, sqlcgen.ResetMailFolderSyncStateParams{
				WorkspaceID: ws,
				ID:          fid,
			}); err != nil {
				return err
			}
		}
		if s.jobs == nil {
			return nil
		}
		_, err = s.enqueueSyncAccountTx(ctx, q, ws, accountID)
		return err
	})
}

// flagPair is the two flags Outpost changes.
type flagPair struct{ seen, flagged bool }

func flagPairOf[F ~string](flags []F) flagPair {
	var p flagPair
	for _, f := range flags {
		switch canonicalFlag(imap.Flag(f)) {
		case imap.FlagSeen:
			p.seen = true
		case imap.FlagFlagged:
			p.flagged = true
		}
	}
	return p
}

type flagTarget struct {
	item storeFlagsItem
	row  sqlcgen.MailMessage
}

// runStoreFlagsJob writes read and flag changes made in Outpost to the
// server. When another device changed the message's other flag since, the
// server wins and Outpost takes the server's flags.
func (s *Service) runStoreFlagsJob(ctx context.Context, rc jobs.RunContext) error {
	var p storeFlagsPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil {
		return jobs.Permanent(errors.New("invalid store_flags job payload"))
	}
	items := p.Items
	if len(items) == 0 && p.MessageID != "" {
		items = []storeFlagsItem{{MessageID: p.MessageID}}
	}
	if len(items) == 0 {
		return jobs.Permanent(errors.New("invalid store_flags job payload"))
	}
	ids := make([]string, len(items))
	for i, it := range items {
		ids[i] = it.MessageID
	}
	unlock := s.lockMessages(ids)
	defer unlock()

	ws := rc.Job.WorkspaceID
	q := s.store.Queries()
	// account -> folder -> targets
	byAccount := map[string]map[string][]flagTarget{}
	moving := false
	for _, it := range items {
		row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: ws, ID: it.MessageID})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		if row.Uidvalidity == 0 {
			moving = true // Written once its move names the new UID.
			continue
		}
		folders, ok := byAccount[row.MailAccountID]
		if !ok {
			folders = map[string][]flagTarget{}
			byAccount[row.MailAccountID] = folders
		}
		folders[row.FolderID] = append(folders[row.FolderID], flagTarget{item: it, row: row})
	}

	var runErr error
	for _, accountID := range sortedKeys(keysOf(byAccount)) {
		sess, sessCtx, closeFn, err := s.openTriageSession(ctx, ws, accountID)
		if err != nil {
			runErr = err
			break
		}
		if sess == nil {
			continue
		}
		err = s.storeAccountFlags(sessCtx, sess, byAccount[accountID])
		closeFn()
		if err != nil {
			runErr = err
			break
		}
	}
	if runErr == nil && moving {
		runErr = errors.New("a message is still being moved; its flags are written once the move finishes")
	}
	if runErr != nil && finalTriageAttempt(rc.Job) {
		// The flag write never reached the server: reset each affected folder's
		// sync point so the next sync restores the server's flags.
		for _, accountID := range sortedKeys(keysOf(byAccount)) {
			if rerr := s.reconcileFolders(context.WithoutCancel(ctx), ws, accountID, sortedKeys(keysOf(byAccount[accountID]))); rerr != nil {
				runErr = errors.Join(runErr, rerr)
			}
		}
	}
	return giveUp(rc.Job, runErr)
}

func keysOf[V any](m map[string]V) map[string]bool {
	out := make(map[string]bool, len(m))
	for k := range m {
		out[k] = true
	}
	return out
}

func (s *Service) storeAccountFlags(ctx context.Context, sess *triageSession, folders map[string][]flagTarget) error {
	c := sess.client
	wire, _ := sess.conn.(*imapWire)
	ws := sess.acct.WorkspaceID
	condstore := c.Caps().Has(imap.CapCondStore)
	for _, folderID := range sortedKeys(keysOf(folders)) {
		f, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: ws, ID: folderID})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		var opts *imap.SelectOptions
		if condstore {
			opts = &imap.SelectOptions{CondStore: true}
		}
		sel, err := c.Select(f.ImapName, opts).Wait()
		if err != nil {
			return fmt.Errorf("select %s for flag write-back: %w", f.ImapName, err)
		}
		for _, t := range folders[folderID] {
			if int64(sel.UIDValidity) != t.row.Uidvalidity {
				continue // The UID no longer names this message; sync refetches the folder.
			}
			if err := s.storeMessageFlags(ctx, c, wire, sess.acct, f, t, condstore); err != nil {
				return err
			}
		}
	}
	return nil
}

func fetchFlags(c *imapclient.Client, uid imap.UID, modseq bool) ([]imap.Flag, uint64, bool, error) {
	var set imap.UIDSet
	set.AddNum(uid)
	msgs, err := collectFetchSafe(c, c.Fetch(set, &imap.FetchOptions{UID: true, Flags: true, ModSeq: modseq}))
	if err != nil {
		return nil, 0, false, fmt.Errorf("imap fetch flags uid %d: %w", uid, err)
	}
	for _, m := range msgs {
		if m.UID == uid {
			return m.Flags, m.ModSeq, true, nil
		}
	}
	return nil, 0, false, nil
}

type storeResult struct {
	modSeq          uint64
	flags           []imap.Flag
	hasFlags        bool
	modified        bool
	checkedModified bool
}

// storeFlag writes flags on one message. For a conditional store
// (unchangedSince > 0), it sends UID STORE through imapWire when available so
// Outpost can inspect the tagged [MODIFIED ...] response code (RFC 7162
// §3.1.3) that go-imap/v2 discards, and asks for the untagged FETCH response
// so a CONDSTORE server reports the exact mod-sequence of this write rather
// than relying on a later FETCH that could observe another device's change.
func storeFlag(c *imapclient.Client, wire *imapWire, uid imap.UID, op imap.StoreFlagsOp, flags []imap.Flag, unchangedSince uint64) (storeResult, error) {
	if unchangedSince > 0 && wire != nil {
		opStr := "FLAGS"
		switch op {
		case imap.StoreFlagsAdd:
			opStr = "+FLAGS"
		case imap.StoreFlagsDel:
			opStr = "-FLAGS"
		}
		flagStrs := make([]string, len(flags))
		for i, fl := range flags {
			flagStrs[i] = string(fl)
		}
		cmd := fmt.Sprintf("UID STORE %d (UNCHANGEDSINCE %d) %s (%s)", uid, unchangedSince, opStr, strings.Join(flagStrs, " "))
		// ExecStatus captures every untagged reply while this command runs, so
		// go-imap will not see unilateral EXPUNGE/EXISTS sent during STORE.
		// Triage sessions use UID commands only, register no unilateral
		// handler, and close right after flag write-back finishes.
		lines, statusText, err := wire.ExecStatus(cmd)
		if err != nil {
			return storeResult{}, fmt.Errorf("imap store flags uid %d: %w", uid, err)
		}
		res := parseStoreFetch(lines, uid)
		res.modified = parseModifiedUID(statusText, uid)
		res.checkedModified = true
		return res, nil
	}
	var set imap.UIDSet
	set.AddNum(uid)
	sf := &imap.StoreFlags{Op: op, Silent: unchangedSince == 0, Flags: flags}
	var opts *imap.StoreOptions
	if unchangedSince > 0 {
		opts = &imap.StoreOptions{UnchangedSince: unchangedSince}
	}
	cmd := c.Store(set, sf, opts)
	var res storeResult
	for {
		msg := cmd.Next()
		if msg == nil {
			break
		}
		var (
			gotUID   imap.UID
			gotMod   uint64
			gotFlags []imap.Flag
			hasFlags bool
		)
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataUID:
				gotUID = data.UID
			case imapclient.FetchItemDataFlags:
				gotFlags = data.Flags
				hasFlags = true
			case imapclient.FetchItemDataModSeq:
				gotMod = data.ModSeq
			}
		}
		if gotUID == uid {
			res = storeResult{modSeq: gotMod, flags: gotFlags, hasFlags: hasFlags}
		}
	}
	if err := cmd.Close(); err != nil {
		return storeResult{}, fmt.Errorf("imap store flags uid %d: %w", uid, err)
	}
	return res, nil
}

// storeMessageFlags writes one message's read and flag state.
func (s *Service) storeMessageFlags(ctx context.Context, c *imapclient.Client, wire *imapWire, acct sqlcgen.GetMailAccountForSyncRow, f sqlcgen.MailFolder, t flagTarget, condstore bool) error {
	uid := imap.UID(t.row.Uid)
	desired := flagPair{seen: t.row.IsRead != 0, flagged: t.row.IsFlagged != 0}
	if t.item.FolderID == "" {
		// Queued before #312: write \Seen as it stands.
		op := imap.StoreFlagsDel
		if desired.seen {
			op = imap.StoreFlagsAdd
		}
		_, err := storeFlag(c, wire, uid, op, []imap.Flag{imap.FlagSeen}, 0)
		return err
	}
	prior := flagPairOf(t.item.PriorFlags)
	intendSeen := prior.seen != desired.seen
	intendFlagged := prior.flagged != desired.flagged
	if !intendSeen && !intendFlagged {
		return nil // The User changed it back before this ran.
	}
	// needed lists the stores that take the server from have to desired.
	needed := func(have flagPair) (add, del []imap.Flag) {
		if intendSeen && have.seen != desired.seen {
			if desired.seen {
				add = append(add, imap.FlagSeen)
			} else {
				del = append(del, imap.FlagSeen)
			}
		}
		if intendFlagged && have.flagged != desired.flagged {
			if desired.flagged {
				add = append(add, imap.FlagFlagged)
			} else {
				del = append(del, imap.FlagFlagged)
			}
		}
		return add, del
	}
	add, del := needed(prior)

	// settled reports whether the server holds the User's change, or has a
	// conflicting change of its own the User never saw.
	settled := func(server []imap.Flag) (done, conflict bool) {
		sp := flagPairOf(server)
		conflict = (!intendSeen && sp.seen != prior.seen) || (!intendFlagged && sp.flagged != prior.flagged)
		done = (!intendSeen || sp.seen == desired.seen) && (!intendFlagged || sp.flagged == desired.flagged)
		return done, conflict
	}

	// If the message moved after this write-back was queued and another device
	// had already modified it before or between moves, the server wins.
	if condstore && moveHistoryModified(t.item, t.row) {
		server, modseq, found, err := fetchFlags(c, uid, true)
		if err != nil || !found {
			return err
		}
		if done, conflict := settled(server); done && !conflict {
			return s.recordMessageModSeq(ctx, t.row, modseq)
		}
		return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
	}

	// The change is conditional on the mod-sequence Outpost had seen when the
	// User made it, or on Outpost's own later write to the message, whichever
	// is newer. A mod-sequence only means something under the UIDVALIDITY it
	// was seen with. If the message moved after the change was queued, the
	// item's base belongs to the old folder, so use the row's mod-sequence
	// recorded for its current folder and UIDVALIDITY.
	var base uint64
	if condstore {
		if t.item.FolderID == t.row.FolderID && t.item.BaseUIDValidity == t.row.Uidvalidity {
			base = uint64(max(t.item.BaseModSeq, t.row.Modseq))
		} else if t.row.Uidvalidity > 0 && t.row.Modseq > 0 {
			base = uint64(t.row.Modseq)
		}
	}
	if base > 0 {
		// A message changed since the base is the server's to win, even when a
		// conditional store would leave no trace of being refused (adding a
		// flag the other device also added).
		server, modseq, found, err := fetchFlags(c, uid, true)
		if err != nil || !found {
			return err
		}
		if modseq > base {
			if done, conflict := settled(server); done && !conflict {
				return s.recordMessageModSeq(ctx, t.row, modseq)
			}
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		add, del = needed(flagPairOf(server))
		if len(add) == 0 && len(del) == 0 {
			return s.recordMessageModSeq(ctx, t.row, modseq)
		}
	}
	if base == 0 {
		server, modseq, found, err := fetchFlags(c, uid, condstore)
		if err != nil || !found {
			return err
		}
		done, conflict := settled(server)
		if conflict {
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		if done {
			return s.recordMessageModSeq(ctx, t.row, modseq)
		}
		add, del = needed(flagPairOf(server))
		if condstore && modseq > 0 {
			// Guard the STORE against another device changing the message
			// between this FETCH and the STORE.
			base = modseq
		} else {
			if len(add) > 0 {
				if _, err := storeFlag(c, wire, uid, imap.StoreFlagsAdd, add, 0); err != nil {
					return err
				}
			}
			if len(del) > 0 {
				if _, err := storeFlag(c, wire, uid, imap.StoreFlagsDel, del, 0); err != nil {
					return err
				}
			}
			return nil
		}
	}

	// Store only if the message is unchanged since the User's change was
	// based on it. If the server refuses UNCHANGEDSINCE (because another
	// device changed the message since, even back to the old flag value),
	// the server wins and Outpost takes the server's state.
	hasAll := func(sp flagPair, flags []imap.Flag) bool {
		for _, fl := range flags {
			if (fl == imap.FlagSeen && !sp.seen) || (fl == imap.FlagFlagged && !sp.flagged) {
				return false
			}
		}
		return true
	}
	hasNone := func(sp flagPair, flags []imap.Flag) bool {
		for _, fl := range flags {
			if (fl == imap.FlagSeen && sp.seen) || (fl == imap.FlagFlagged && sp.flagged) {
				return false
			}
		}
		return true
	}
	if len(add) > 0 {
		res, err := storeFlag(c, wire, uid, imap.StoreFlagsAdd, add, base)
		if err != nil {
			return err
		}
		if res.modified || (!res.hasFlags && !res.checkedModified) {
			// Refused ([MODIFIED]), or without wire visibility a non-silent
			// STORE with no untagged FETCH is treated as refused/expunged.
			server, modseq, found, err := fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
			if done, conflict := settled(server); done && !conflict {
				return s.recordMessageModSeq(ctx, t.row, modseq)
			}
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		server, modseq := res.flags, res.modSeq
		if !res.hasFlags || modseq == 0 {
			var found bool
			server, modseq, found, err = fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
		}
		sp := flagPairOf(server)
		_, conflict := settled(server)
		if conflict || !hasAll(sp, add) {
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		if err := s.recordMessageModSeq(ctx, t.row, modseq); err != nil {
			return err
		}
		if modseq > 0 {
			base = modseq
		}
	}
	if len(del) > 0 {
		res, err := storeFlag(c, wire, uid, imap.StoreFlagsDel, del, base)
		if err != nil {
			return err
		}
		if res.modified || (!res.hasFlags && !res.checkedModified) {
			server, modseq, found, err := fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
			if done, conflict := settled(server); done && !conflict {
				return s.recordMessageModSeq(ctx, t.row, modseq)
			}
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		server, modseq := res.flags, res.modSeq
		if !res.hasFlags || modseq == 0 {
			var found bool
			server, modseq, found, err = fetchFlags(c, uid, true)
			if err != nil || !found {
				return err
			}
		}
		sp := flagPairOf(server)
		_, conflict := settled(server)
		if conflict || !hasNone(sp, del) {
			return s.applyServerFlags(ctx, acct, f, t.row, server, modseq)
		}
		return s.recordMessageModSeq(ctx, t.row, modseq)
	}
	return nil
}

// recordMessageModSeq remembers the mod-sequence of Outpost's own flag write
// on the message, so the User's next change is conditional on that and not on
// the older folder sync point.
func (s *Service) recordMessageModSeq(ctx context.Context, row sqlcgen.MailMessage, modseq uint64) error {
	if modseq == 0 {
		return nil
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetMailMessageModseq(ctx, sqlcgen.SetMailMessageModseqParams{
			Modseq:      int64(modseq),
			WorkspaceID: row.WorkspaceID,
			ID:          row.ID,
			FolderID:    row.FolderID,
			Uidvalidity: row.Uidvalidity,
			Uid:         row.Uid,
		})
	})
}

// applyServerFlags takes the server's flags for a message whose flag change
// lost to a newer change made on another device.
func (s *Service) applyServerFlags(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, f sqlcgen.MailFolder, row sqlcgen.MailMessage, server []imap.Flag, modseq uint64) error {
	ws := acct.WorkspaceID
	strs, read, flagged, answered, draft := flagFields(server)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	touched := map[string]map[string]bool{acct.ID: {f.ID: true}}
	var last wsync.Change
	applied := false
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.UpdateMailMessageServerFlags(ctx, sqlcgen.UpdateMailMessageServerFlagsParams{
			FlagsJson:   mustMarshalJSON(strs),
			IsRead:      boolToInt64(read),
			IsFlagged:   boolToInt64(flagged),
			IsAnswered:  boolToInt64(answered),
			IsDraft:     boolToInt64(draft),
			UpdatedAt:   nowStr,
			WorkspaceID: ws,
			ID:          row.ID,
			Version:     row.Version,
		})
		if err != nil || n == 0 {
			// No row: the User changed the message again, and that change
			// has its own write-back queued.
			return err
		}
		applied = true
		if modseq > 0 {
			if err := q.SetMailMessageModseq(ctx, sqlcgen.SetMailMessageModseqParams{
				Modseq:      int64(modseq),
				WorkspaceID: ws,
				ID:          row.ID,
				FolderID:    row.FolderID,
				Uidvalidity: row.Uidvalidity,
				Uid:         row.Uid,
			}); err != nil {
				return err
			}
		}
		last, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  ws,
			Pillar:       "mail",
			ResourceType: "mail_message",
			ResourceID:   row.ID,
			ParentID:     row.FolderID,
			Op:           wsync.OpUpsert,
			ETag:         mailMessageETag(row.ID, row.Version+1),
		})
		if err != nil {
			return err
		}
		return refreshTouchedFolders(ctx, q, s.clock, ws, nowStr, touched, func(ch wsync.Change) { last = ch })
	})
	if err != nil || !applied {
		return err
	}
	s.publishTouchedCounts(ctx, ws, touched)
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(last)
	}
	return nil
}
