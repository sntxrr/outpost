package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// syncMode is how a sync run finds what changed in a folder it has seen before.
type syncMode int

const (
	// syncPlain fetches every message's UID and flags and compares them with
	// what Outpost stored.
	syncPlain syncMode = iota
	// syncCondStore asks for messages changed since the stored mod-sequence
	// (RFC 7162 CONDSTORE) and lists UIDs to find expunges.
	syncCondStore
	// syncQResync also gets expunged UIDs from the server (RFC 7162 QRESYNC).
	syncQResync
)

func (m syncMode) String() string {
	switch m {
	case syncQResync:
		return "qresync"
	case syncCondStore:
		return "condstore"
	default:
		return "plain"
	}
}

const (
	// activePollInterval is how often an account is checked while its User
	// has Outpost open.
	activePollInterval = 3 * time.Minute
	// plainRecheckInterval bounds how long a folder whose STATUS has not
	// changed goes without a flag comparison on a server with no CONDSTORE:
	// STATUS does not show a flag change other than \Seen.
	plainRecheckInterval = 15 * time.Minute
)

// accountSyncRun is the state of one sync of a whole Mail Account.
type accountSyncRun struct {
	client *imapclient.Client
	wire   *imapWire
	conn   net.Conn
	acct   sqlcgen.GetMailAccountForSyncRow
	mode   syncMode
	start  time.Time
}

// syncAccountFolders lists the account's folders, records them and their
// roles, then syncs INBOX and every folder whose STATUS changed.
func (s *Service) syncAccountFolders(
	ctx context.Context,
	client *imapclient.Client,
	conn net.Conn,
	acct sqlcgen.GetMailAccountForSyncRow,
) (mailboxSyncResult, error) {
	var res mailboxSyncResult
	if err := s.rethreadAccount(ctx, acct.WorkspaceID, acct.ID); err != nil {
		s.logger.Warn("mail: grouping stored mail into conversations failed", "account_id", acct.ID, "error", err)
	}
	s.bootstrapAccountAuthFilterFromCache(ctx, acct.WorkspaceID, acct)
	run := &accountSyncRun{client: client, conn: conn, acct: acct, start: time.Now()}
	run.wire, _ = conn.(*imapWire)

	_ = conn.SetDeadline(time.Now().Add(defaultIMAPCommandTimeout))
	caps := client.Caps()
	switch {
	case caps.Has(imap.CapQResync) && run.wire != nil:
		run.mode = syncQResync
		if _, err := run.wire.Exec("ENABLE QRESYNC"); err != nil {
			run.mode = syncCondStore
		}
	case caps.Has(imap.CapCondStore):
		run.mode = syncCondStore
	}

	before, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   acct.WorkspaceID,
		MailAccountID: acct.ID,
	})
	if err != nil {
		return res, err
	}

	listed, serverListed, err := run.listFolders(caps)
	if err != nil {
		return res, err
	}
	folders, err := s.storeListedFolders(ctx, acct, before, listed, serverListed)
	if err != nil {
		return res, err
	}
	statusByName := make(map[string]*imap.StatusData, len(listed))
	for _, l := range listed {
		statusByName[l.IMAPName] = l.Status
	}

	now := s.clock.Now().UTC()
	for _, f := range orderFoldersForSync(folders) {
		if !f.Selectable {
			continue
		}
		inbox := isInboxName(f.ImapName)
		fingerprint := statusFingerprint(statusByName[f.ImapName])
		if !inbox && !run.folderNeedsSync(f, fingerprint, now) {
			continue
		}
		if res.progressMade && time.Since(run.start) >= defaultSyncRunBudget {
			res.hasMore = true
			break
		}
		r, err := s.syncFolder(ctx, run, f)
		res.progressMade = res.progressMade || r.progressMade
		if err != nil {
			var imapErr *imap.Error
			if !inbox && errors.As(err, &imapErr) {
				// One folder the server refuses (deleted since LIST, no
				// rights) must not stop the rest of the account.
				slog.Warn("mail folder sync skipped", "account_id", acct.ID, "folder_id", f.ID, "error", err)
				continue
			}
			// Folders synced before the failure are already committed;
			// their counts go out now, since the retry starts from them.
			if pubErr := s.publishFolderCounts(context.WithoutCancel(ctx), acct, before); pubErr != nil {
				slog.Warn("mail counts not published", "account_id", acct.ID, "error", pubErr)
			}
			return res, err
		}
		if r.hasMore {
			res.hasMore = true
			break
		}
		if !r.heldBack && fingerprint != f.StatusFingerprint {
			if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return q.SetMailFolderStatusFingerprint(ctx, sqlcgen.SetMailFolderStatusFingerprintParams{
					StatusFingerprint: fingerprint,
					WorkspaceID:       acct.WorkspaceID,
					ID:                f.ID,
				})
			}); err != nil {
				return res, err
			}
		}
	}

	if !res.hasMore {
		if err := s.reconcileAccountFollowUpsAfterSync(ctx, acct.WorkspaceID, acct.ID); err != nil {
			return res, err
		}
		// Bodies inside the local-copy window that were never downloaded:
		// mail synced before the window was widened. Evicted bodies are
		// left until they are opened.
		r, err := s.prefetchWindowBodies(ctx, run)
		res.progressMade = res.progressMade || r.progressMade
		res.hasMore = r.hasMore
		if err != nil {
			if pubErr := s.publishFolderCounts(context.WithoutCancel(ctx), acct, before); pubErr != nil {
				slog.Warn("mail counts not published", "account_id", acct.ID, "error", pubErr)
			}
			return res, err
		}
	}

	if err := s.publishFolderCounts(ctx, acct, before); err != nil {
		return res, err
	}
	return res, nil
}

// folderNeedsSync reports whether a folder other than INBOX should be opened
// this run: it never finished a sync, or its STATUS changed.
func (run *accountSyncRun) folderNeedsSync(f sqlcgen.MailFolder, fingerprint string, now time.Time) bool {
	if f.Uidvalidity == 0 || fingerprint == "" || fingerprint != f.StatusFingerprint {
		return true
	}
	if run.mode == syncPlain || f.HighestModseq == 0 {
		// STATUS cannot see flag changes such as a star, and without a
		// mod-sequence (plain mode, or a NOMODSEQ mailbox) nothing else
		// can either, so such folders are rechecked on a slower timer.
		// Timestamps are fixed-width UTC, so string order is time order.
		return f.LastSyncedAt <= db.FormatTime(now.Add(-plainRecheckInterval))
	}
	return false
}

// statusFingerprint condenses a STATUS answer so an unchanged folder can be
// skipped without opening it.
func statusFingerprint(st *imap.StatusData) string {
	if st == nil {
		return ""
	}
	num := func(p *uint32) string {
		if p == nil {
			return "-"
		}
		return fmt.Sprint(*p)
	}
	return fmt.Sprintf("v=%d;n=%s;u=%d;s=%s;m=%d", st.UIDValidity, num(st.NumMessages), st.UIDNext, num(st.NumUnseen), st.HighestModSeq)
}

func (run *accountSyncRun) statusOptions() *imap.StatusOptions {
	return &imap.StatusOptions{
		NumMessages:   true,
		UIDNext:       true,
		UIDValidity:   true,
		NumUnseen:     true,
		HighestModSeq: run.mode != syncPlain,
	}
}

// listFolders runs LIST, with STATUS folded in where the server offers
// LIST-STATUS (RFC 5819) and a STATUS per folder otherwise.
//
// serverListed is false when LIST came back empty. That is a server hiccup,
// not an account with no folders, so nothing cached is dropped for it.
func (run *accountSyncRun) listFolders(caps imap.CapSet) (_ []listedFolder, serverListed bool, _ error) {
	opts := &imap.ListOptions{ReturnSpecialUse: caps.Has(imap.CapSpecialUse)}
	listStatus := caps.Has(imap.CapListStatus)
	if listStatus {
		opts.ReturnStatus = run.statusOptions()
	}
	_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
	rows, err := run.client.List("", "*", opts).Collect()
	if err != nil {
		return nil, false, fmt.Errorf("list folders: %w", err)
	}
	out := make([]listedFolder, 0, len(rows))
	seen := make(map[string]bool, len(rows))
	for _, r := range rows {
		name := r.Mailbox
		if isInboxName(name) {
			name = "INBOX"
		}
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		lf := listedFolder{IMAPName: name, Attrs: r.Attrs, Status: r.Status, Selectable: folderSelectable(r.Attrs)}
		if r.Delim != 0 {
			lf.Delimiter = string(r.Delim)
		}
		out = append(out, lf)
	}
	if !seen["INBOX"] {
		// Every account has an INBOX (RFC 3501 §5.1), even when LIST leaves it out.
		out = append(out, listedFolder{IMAPName: "INBOX", Delimiter: "/", Selectable: true})
	}
	if !listStatus {
		for i := range out {
			if !out[i].Selectable {
				continue
			}
			_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPCommandTimeout))
			st, err := run.client.Status(out[i].IMAPName, run.statusOptions()).Wait()
			if err != nil {
				var imapErr *imap.Error
				if errors.As(err, &imapErr) {
					continue // Sync opens it anyway; no fingerprint means no skip.
				}
				return nil, false, fmt.Errorf("status %s: %w", out[i].IMAPName, err)
			}
			out[i].Status = st
		}
	}
	return out, len(rows) > 0, nil
}

// storeListedFolders records the listed folders, drops folders the server no
// longer has, and recomputes roles. It returns the account's folders.
func (s *Service) storeListedFolders(
	ctx context.Context,
	acct sqlcgen.GetMailAccountForSyncRow,
	before []sqlcgen.MailFolder,
	listed []listedFolder,
	pruneMissing bool,
) ([]sqlcgen.MailFolder, error) {
	roles := detectFolderRoles(listed)
	byName := make(map[string]sqlcgen.MailFolder, len(before))
	for _, f := range before {
		byName[f.ImapName] = f
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var changes []wsync.Change
	var folders []sqlcgen.MailFolder
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: acct.WorkspaceID,
			ID:          acct.ID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		changes = changes[:0]
		touched := make(map[string]bool)
		listedNames := make(map[string]bool, len(listed))
		for _, l := range listed {
			listedNames[l.IMAPName] = true
			newID, err := id.New(id.PrefixMailFolder)
			if err != nil {
				return err
			}
			row, err := q.UpsertMailFolderFromList(ctx, sqlcgen.UpsertMailFolderFromListParams{
				ID:            newID,
				WorkspaceID:   acct.WorkspaceID,
				MailAccountID: acct.ID,
				ImapName:      l.IMAPName,
				DisplayName:   folderLeafName(l.IMAPName, l.Delimiter),
				Delimiter:     l.Delimiter,
				DetectedRole:  roles[l.IMAPName],
				Selectable:    l.Selectable,
				CreatedAt:     nowStr,
				UpdatedAt:     nowStr,
			})
			if err != nil {
				return err
			}
			if old, ok := byName[l.IMAPName]; !ok || old.UpdatedAt != row.UpdatedAt {
				touched[row.ID] = true
			}
		}
		for _, f := range before {
			// INBOX always exists.
			if !pruneMissing || listedNames[f.ImapName] || isInboxName(f.ImapName) {
				continue
			}
			if err := q.DeleteMailFolder(ctx, sqlcgen.DeleteMailFolderParams{WorkspaceID: acct.WorkspaceID, ID: f.ID}); err != nil {
				return err
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  acct.WorkspaceID,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   f.ID,
				ParentID:     acct.ID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		roleChanged, err := s.recomputeAccountFolderRolesTx(ctx, q, acct.WorkspaceID, acct.ID)
		if err != nil {
			return err
		}
		for _, fid := range roleChanged {
			touched[fid] = true
		}
		folders, err = q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
			WorkspaceID:   acct.WorkspaceID,
			MailAccountID: acct.ID,
		})
		if err != nil {
			return err
		}
		for _, f := range folders {
			if !touched[f.ID] {
				continue
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  acct.WorkspaceID,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   f.ID,
				ParentID:     acct.ID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if s.syncSvc != nil {
		for _, ch := range changes {
			s.syncSvc.NotifyChange(ch)
		}
	}
	return folders, nil
}

// orderFoldersForSync puts INBOX first, then folders with a role, then the
// rest by name, so the folders the User looks at most fill in first.
func orderFoldersForSync(folders []sqlcgen.MailFolder) []sqlcgen.MailFolder {
	out := slices.Clone(folders)
	rank := func(f sqlcgen.MailFolder) int {
		switch {
		case isInboxName(f.ImapName):
			return 0
		case f.Role != "":
			return 1
		default:
			return 2
		}
	}
	slices.SortStableFunc(out, func(a, b sqlcgen.MailFolder) int {
		if d := rank(a) - rank(b); d != 0 {
			return d
		}
		return strings.Compare(a.ImapName, b.ImapName)
	})
	return out
}

// publishFolderCounts sends one mail.counts_updated event with every folder
// whose unread or total count changed during the run.
func (s *Service) publishFolderCounts(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, before []sqlcgen.MailFolder) error {
	if s.sse == nil {
		return nil
	}
	after, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   acct.WorkspaceID,
		MailAccountID: acct.ID,
	})
	if err != nil {
		return err
	}
	prev := make(map[string]sqlcgen.MailFolder, len(before))
	for _, f := range before {
		prev[f.ID] = f
	}
	var counts []sse.MailFolderCounts
	for _, f := range after {
		old, ok := prev[f.ID]
		if ok && old.UnreadCount == f.UnreadCount && old.TotalCount == f.TotalCount {
			continue
		}
		counts = append(counts, sse.MailFolderCounts{FolderID: f.ID, UnreadCount: f.UnreadCount, TotalCount: f.TotalCount})
	}
	if len(counts) == 0 {
		return nil
	}
	viewCounts, _ := s.listViewCounts(ctx, acct.WorkspaceID)
	s.sse.PublishMailCountsUpdated(acct.WorkspaceID, sse.MailCountsUpdatedEvent{
		AccountID: acct.ID,
		Folders:   counts,
		Views:     viewCounts,
	})
	return nil
}

// syncFolder opens one folder and brings Outpost's copy up to date: a full
// sync the first time and after a UIDVALIDITY change, an incremental one
// otherwise.
func (s *Service) syncFolder(ctx context.Context, run *accountSyncRun, f sqlcgen.MailFolder) (mailboxSyncResult, error) {
	_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
	sel, err := run.client.Select(f.ImapName, &imap.SelectOptions{CondStore: run.mode != syncPlain}).Wait()
	if err != nil {
		return mailboxSyncResult{}, fmt.Errorf("select %s: %w", f.ImapName, err)
	}
	if f.Uidvalidity == 0 || f.Uidvalidity != int64(sel.UIDValidity) {
		return s.syncAccountMailbox(ctx, run.client, run.conn, run.acct, f, sel, run.start)
	}
	return s.syncFolderChanges(ctx, run, f, sel)
}

// folderDelta is what changed in a folder on the server since the last sync.
type folderDelta struct {
	flags    map[imap.UID][]imap.Flag // server flags of messages Outpost has
	vanished []imap.UID
	newUIDs  []imap.UID
	isNew    map[imap.UID]bool
	maxUID   imap.UID
}

func newFolderDelta() folderDelta {
	return folderDelta{flags: map[imap.UID][]imap.Flag{}, isNew: map[imap.UID]bool{}}
}

// syncFolderChanges applies expunges, flag changes and new messages made on
// the server, by another device or by a filter, since the last sync.
func (s *Service) syncFolderChanges(ctx context.Context, run *accountSyncRun, f sqlcgen.MailFolder, sel *imap.SelectData) (mailboxSyncResult, error) {
	var res mailboxSyncResult
	ws := run.acct.WorkspaceID
	uidValidity := int64(sel.UIDValidity)
	stored := uint64(f.HighestModseq)
	useModSeq := run.mode != syncPlain && sel.HighestModSeq > 0 && stored > 0

	localRows, err := s.store.Queries().ListMailMessageFlagStates(ctx, sqlcgen.ListMailMessageFlagStatesParams{
		WorkspaceID: ws,
		FolderID:    f.ID,
		Uidvalidity: uidValidity,
	})
	if err != nil {
		return res, err
	}
	// An unchanged mod-sequence means no flag changed. It need not mean
	// nothing was expunged: a CONDSTORE-only server may expunge a message
	// that is already \Deleted without a new mod-sequence (RFC 7162 §3.2),
	// so the message count has to agree too.
	if useModSeq && sel.HighestModSeq == stored && int(sel.NumMessages) == len(localRows) {
		return res, s.touchFolderSynced(ctx, run.acct, f, uidValidity, sel.HighestModSeq, f.LastSyncedUid)
	}
	local := make(map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow, len(localRows))
	var localMax imap.UID
	for _, r := range localRows {
		local[imap.UID(r.Uid)] = r
		localMax = max(localMax, imap.UID(r.Uid))
	}

	var delta folderDelta
	switch {
	case useModSeq && run.mode == syncQResync:
		// "1:*" ends at the highest UID the mailbox still has, so an
		// expunged newest message would fall outside it and never be
		// reported VANISHED. Name the range up to every UID either side
		// knows.
		upper := max(localMax, imap.UID(f.LastSyncedUid))
		if sel.UIDNext > 1 {
			upper = max(upper, sel.UIDNext-1)
		}
		delta, err = run.qresyncDelta(local, stored, f.LastSyncedUid, max(upper, 1))
	case useModSeq:
		delta, err = run.condStoreDelta(local, stored, f.LastSyncedUid, sel.NumMessages)
	default:
		delta, err = run.plainDelta(local, f.LastSyncedUid, sel.NumMessages)
	}
	if err != nil {
		return res, err
	}

	// Newest first, so recent mail shows before older mail that arrived in
	// the same window.
	slices.Sort(delta.newUIDs)
	slices.Reverse(delta.newUIDs)
	bs, err := s.BlobStore()
	if err != nil {
		return res, err
	}
	var arrivalFloor time.Time
	hasRules := false
	fetchAllBodies := false
	if len(delta.newUIDs) > 0 && isAutoApplyEligibleFolderRole(f.Role) {
		arrivalFloor, err = inboxArrivalFloor(ctx, s.store.Queries(), ws, f.ID)
		if err != nil {
			return res, err
		}
		// For non-Inbox folders (Archive, custom folders), an empty or stale
		// folder must not treat old messages moved in from another client as
		// new arrivals: floor at the folder's previous sync timestamp.
		if f.Role != RoleInbox && f.LastSyncedAt != "" {
			if lastSynced, perr := time.Parse(db.TimestampFormat, f.LastSyncedAt); perr == nil {
				if lastSynced = lastSynced.UTC(); arrivalFloor.IsZero() || lastSynced.After(arrivalFloor) {
					arrivalFloor = lastSynced
				}
			}
		}
		if f.Role == RoleInbox {
			hasRules, fetchAllBodies = s.enabledRuleProfileForAccount(ctx, ws, run.acct.ID)
		}
	}
	var runArrivals []stagedArrival
	defer func() {
		if ctx.Err() != nil || len(runArrivals) == 0 {
			return
		}
		slices.SortFunc(runArrivals, func(a, b stagedArrival) int {
			switch {
			case a.uid < b.uid:
				return -1
			case a.uid > b.uid:
				return 1
			default:
				return strings.Compare(a.arrival.MessageID, b.arrival.MessageID)
			}
		})
		out := make([]NewMailArrival, len(runArrivals))
		for i, a := range runArrivals {
			out[i] = a.arrival
		}
		s.emitNewMail(ctx, out)
	}()
	for start := 0; start < len(delta.newUIDs); start += syncBatchSize {
		if start > 0 && time.Since(run.start) >= defaultSyncRunBudget {
			res.hasMore = true
			break
		}
		if err := ctx.Err(); err != nil {
			return res, err
		}
		batch := delta.newUIDs[start:min(start+syncBatchSize, len(delta.newUIDs))]
		_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
		cutoff := localCopyCutoff(run.acct.LocalCopyWindow, s.clock.Now().UTC())
		if fetchAllBodies {
			// Ensure body-matching rules can evaluate late-delivered arrivals
			// even when their INTERNALDATE predates the local-copy window.
			cutoff = time.Time{}
		}
		authCtx := batchAuthContext{
			ctx:        ctx,
			accountID:  run.acct.ID,
			provider:   run.acct.Provider,
			imapHost:   run.acct.ImapHost,
			folderRole: f.Role,
		}
		fetchModSeq := run.mode != syncPlain && sel.HighestModSeq > 0
		var fallbackModSeq int64
		if fetchModSeq {
			fallbackModSeq = int64(sel.HighestModSeq)
		}
		staged, err := s.fetchMessageBatch(run.client, bs, ws, uidValidity, batch, cutoff, authCtx, fetchModSeq, fallbackModSeq)
		if err != nil {
			return res, err
		}
		batchRes, err := s.commitMessageBatch(ctx, ws, run.acct.ID, f.ID, false, true, hasRules, arrivalFloor, staged)
		if err != nil {
			return res, err
		}
		runArrivals = append(runArrivals, batchRes.arrivals...)
		res.progressMade = true
	}

	lastUID := imap.UID(f.LastSyncedUid)
	if !res.hasMore {
		lastUID = max(lastUID, delta.maxUID)
	}
	highestModSeq := sel.HighestModSeq
	if run.mode == syncPlain {
		highestModSeq = 0
	}
	changed, heldBack, err := s.applyFolderDelta(ctx, run.acct, f, uidValidity, local, delta, !res.hasMore, highestModSeq, int64(lastUID))
	if err != nil {
		return res, err
	}
	res.progressMade = res.progressMade || changed
	res.heldBack = heldBack
	return res, nil
}

func (run *accountSyncRun) qresyncDelta(local map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow, since uint64, lastSynced int64, upper imap.UID) (folderDelta, error) {
	_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
	lines, err := run.wire.Exec(fmt.Sprintf("UID FETCH 1:%d (UID FLAGS) (CHANGEDSINCE %d VANISHED)", upper, since))
	if err != nil {
		return folderDelta{}, fmt.Errorf("qresync fetch: %w", err)
	}
	changed, vanished, err := parseQResyncFetch(lines)
	if err != nil {
		return folderDelta{}, err
	}
	delta := newFolderDelta()
	for _, uid := range vanished {
		if _, ok := local[uid]; ok {
			delta.vanished = append(delta.vanished, uid)
		}
	}
	for _, m := range changed {
		delta.add(local, m.UID, canonicalFlags(m.Flags), lastSynced)
	}
	return delta, nil
}

func (run *accountSyncRun) condStoreDelta(local map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow, since uint64, lastSynced int64, numMessages uint32) (folderDelta, error) {
	delta := newFolderDelta()
	server := map[imap.UID]bool{}
	if numMessages > 0 {
		_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
		search, err := run.client.UIDSearch(&imap.SearchCriteria{}, nil).Wait()
		if err != nil {
			return delta, fmt.Errorf("uid search: %w", err)
		}
		for _, uid := range search.AllUIDs() {
			server[uid] = true
		}
		msgs, err := collectFetchSafe(run.client, run.client.Fetch(allUIDSet(), &imap.FetchOptions{UID: true, Flags: true, ChangedSince: since}))
		if err != nil {
			return delta, fmt.Errorf("fetch changed since %d: %w", since, err)
		}
		for _, m := range msgs {
			delta.add(local, m.UID, canonicalFlags(m.Flags), lastSynced)
		}
	}
	for uid := range server {
		delta.add(local, uid, nil, lastSynced)
	}
	for uid := range local {
		if !server[uid] {
			delta.vanished = append(delta.vanished, uid)
		}
	}
	return delta, nil
}

func (run *accountSyncRun) plainDelta(local map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow, lastSynced int64, numMessages uint32) (folderDelta, error) {
	delta := newFolderDelta()
	server := map[imap.UID]bool{}
	if numMessages > 0 {
		_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
		msgs, err := collectFetchSafe(run.client, run.client.Fetch(allUIDSet(), &imap.FetchOptions{UID: true, Flags: true}))
		if err != nil {
			return delta, fmt.Errorf("fetch flags: %w", err)
		}
		for _, m := range msgs {
			server[m.UID] = true
			delta.add(local, m.UID, canonicalFlags(m.Flags), lastSynced)
		}
	}
	for uid := range local {
		if !server[uid] {
			delta.vanished = append(delta.vanished, uid)
		}
	}
	return delta, nil
}

// add records one message the server reported: a flag state when Outpost
// has it, a new message to download when it is newer than the last sync.
func (d *folderDelta) add(local map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow, uid imap.UID, flags []imap.Flag, lastSynced int64) {
	if uid == 0 {
		return
	}
	d.maxUID = max(d.maxUID, uid)
	if _, ok := local[uid]; ok {
		if flags != nil {
			d.flags[uid] = flags
		}
		return
	}
	if int64(uid) > lastSynced && !d.isNew[uid] {
		d.isNew[uid] = true
		d.newUIDs = append(d.newUIDs, uid)
	}
}

// applyFolderDelta removes expunged messages, applies flag changes and, when
// complete, records the folder's new sync point, all in one transaction with
// one coalesced mail_folder change. heldBack is true when at least one server
// flag change was skipped because of a pending write-back or concurrent local
// edit, so callers keep the folder's checkpoint and status fingerprint where
// they were.
func (s *Service) applyFolderDelta(
	ctx context.Context,
	acct sqlcgen.GetMailAccountForSyncRow,
	f sqlcgen.MailFolder,
	uidValidity int64,
	local map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow,
	delta folderDelta,
	complete bool,
	highestModSeq uint64,
	lastUID int64,
) (bool, bool, error) {
	ws := acct.WorkspaceID
	if s.beforeApplyDeltaTx != nil {
		s.beforeApplyDeltaTx()
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var change wsync.Change
	var changed bool
	var heldBack bool
	var applied int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changed = false
		applied = 0
		// heldBack is set when a server flag state was not applied. The
		// mod-sequence checkpoint then stays where it was, so the next sync
		// asks for that message again instead of losing the change.
		heldBack = false
		// Read pending flag write-backs inside WriteTx so a User flag change
		// committed just before this transaction cannot slip past even when
		// the server's flags equal the old local snapshot.
		pending, err := pendingFlagWritesTx(ctx, q, ws)
		if err != nil {
			return err
		}
		var affectedThreads []string
		for _, uid := range delta.vanished {
			tid, terr := q.GetMailMessageThreadByUID(ctx, sqlcgen.GetMailMessageThreadByUIDParams{
				WorkspaceID: ws,
				FolderID:    f.ID,
				Uidvalidity: uidValidity,
				Uid:         int64(uid),
			})
			if terr != nil && !errors.Is(terr, sql.ErrNoRows) {
				return terr
			}
			n, err := q.DeleteMailMessageByUID(ctx, sqlcgen.DeleteMailMessageByUIDParams{
				WorkspaceID: ws,
				FolderID:    f.ID,
				Uidvalidity: uidValidity,
				Uid:         int64(uid),
			})
			if err != nil {
				return err
			}
			if n > 0 {
				changed = true
				applied += n
				if tid != "" {
					affectedThreads = append(affectedThreads, tid)
				}
			}
		}
		for uid, flags := range delta.flags {
			row := local[uid]
			if pending[row.ID] {
				heldBack = true
				continue // The User's own change is still on its way to the server.
			}
			oldFlags := storedFlags(row.FlagsJson)
			strs, read, flagged, answered, draft := flagFields(flags)
			if slices.Equal(strs, oldFlags) {
				continue
			}
			wasDraft := slices.Contains(oldFlags, string(imap.FlagDraft))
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
			if err != nil {
				return err
			}
			// No row means the User changed the message since it was read
			// above; its write-back is queued, so hold the checkpoint.
			heldBack = heldBack || n == 0
			if n > 0 {
				changed = true
				applied += n
				if draft != wasDraft {
					tid, terr := q.GetMailMessageThreadByUID(ctx, sqlcgen.GetMailMessageThreadByUIDParams{
						WorkspaceID: ws,
						FolderID:    f.ID,
						Uidvalidity: uidValidity,
						Uid:         int64(uid),
					})
					if terr != nil && !errors.Is(terr, sql.ErrNoRows) {
						return terr
					}
					if tid != "" {
						affectedThreads = append(affectedThreads, tid)
					}
				}
			}
		}
		if err := syncThreadsDraftBumpTx(ctx, q, ws, affectedThreads); err != nil {
			return err
		}
		if complete {
			modSeq := int64(highestModSeq)
			if heldBack {
				modSeq = f.HighestModseq
			}
			if err := q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
				Uidvalidity:   uidValidity,
				HighestModseq: modSeq,
				LastSyncedUid: lastUID,
				LastSyncedAt:  nowStr,
				UpdatedAt:     nowStr,
				WorkspaceID:   ws,
				ID:            f.ID,
			}); err != nil {
				return err
			}
			// Without a mod-sequence checkpoint (plain IMAP or NOMODSEQ), STATUS
			// can stay identical after a flag-only change; clear the stored
			// fingerprint so the very next sync reopens the folder instead of
			// waiting for plainRecheckInterval.
			if heldBack && (modSeq == 0 || highestModSeq == 0) && f.StatusFingerprint != "" {
				if err := q.SetMailFolderStatusFingerprint(ctx, sqlcgen.SetMailFolderStatusFingerprintParams{
					StatusFingerprint: "",
					WorkspaceID:       ws,
					ID:                f.ID,
				}); err != nil {
					return err
				}
			}
		}
		if !changed {
			return nil
		}
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: ws,
			ID:          f.ID,
		}); err != nil {
			return err
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  ws,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   f.ID,
			ParentID:     acct.ID,
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			return err
		}
		change = ch
		return nil
	})
	if err != nil {
		return false, false, err
	}
	if changed {
		if applied > 0 {
			s.recordSyncActivity(applied, 0)
		}
		if s.syncSvc != nil {
			s.syncSvc.NotifyChange(change)
		}
	}
	return changed, heldBack, nil
}

// touchFolderSynced records a sync that found nothing new.
func (s *Service) touchFolderSynced(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, f sqlcgen.MailFolder, uidValidity int64, highestModSeq uint64, lastUID int64) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
			Uidvalidity:   uidValidity,
			HighestModseq: int64(highestModSeq),
			LastSyncedUid: lastUID,
			LastSyncedAt:  nowStr,
			UpdatedAt:     f.UpdatedAt,
			WorkspaceID:   acct.WorkspaceID,
			ID:            f.ID,
		})
	})
}

// pendingFlagWritesTx returns the IDs of messages whose flag write-back has
// not reached the server yet, read inside the caller's transaction.
func pendingFlagWritesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]bool, error) {
	rows, err := q.ListPendingMailFlagWrites(ctx, sql.NullString{String: workspaceID, Valid: true})
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, r := range rows {
		// Jobs queued before #312 name the message only in their dedupe key.
		if rest, ok := strings.CutPrefix(r.DedupeKey, KindStoreFlags+":"); ok {
			if msgID, _, _ := strings.Cut(rest, ":"); msgID != "" && msgID != "batch" {
				out[msgID] = true
			}
		}
		var p storeFlagsPayload
		if json.Unmarshal([]byte(r.PayloadJson), &p) != nil {
			continue
		}
		if p.MessageID != "" {
			out[p.MessageID] = true
		}
		for _, it := range p.Items {
			out[it.MessageID] = true
		}
	}
	return out, nil
}

// flagFields turns IMAP flags into the stored flag list (canonical, sorted,
// without the session-only \Recent) and the booleans Outpost filters on.
func flagFields(flags []imap.Flag) (strs []string, read, flagged, answered, draft bool) {
	strs = make([]string, 0, len(flags))
	for _, f := range canonicalFlags(flags) {
		switch f {
		case `\Recent`:
			continue
		case imap.FlagSeen:
			read = true
		case imap.FlagFlagged:
			flagged = true
		case imap.FlagAnswered:
			answered = true
		case imap.FlagDraft:
			draft = true
		}
		if !slices.Contains(strs, string(f)) {
			strs = append(strs, string(f))
		}
	}
	slices.Sort(strs)
	return strs, read, flagged, answered, draft
}

func canonicalFlags(flags []imap.Flag) []imap.Flag {
	out := make([]imap.Flag, 0, len(flags))
	for _, f := range flags {
		if strings.EqualFold(string(f), `\Recent`) {
			out = append(out, `\Recent`)
			continue
		}
		out = append(out, canonicalFlag(f))
	}
	return out
}

// storedFlags reads a message's flags_json into the form flagFields returns.
func storedFlags(flagsJSON string) []string {
	var raw []string
	_ = json.Unmarshal([]byte(flagsJSON), &raw)
	flags := make([]imap.Flag, len(raw))
	for i, f := range raw {
		flags[i] = imap.Flag(f)
	}
	strs, _, _, _, _ := flagFields(flags)
	return strs
}

func allUIDSet() imap.UIDSet {
	var set imap.UIDSet
	set.AddRange(1, 0)
	return set
}

// reconcileStoredMessages applies the server's current flags and expunges to
// the messages already stored for this UIDVALIDITY. It does not move the
// folder's checkpoint; the caller does that, keeping it back when heldBack is
// true.
func (s *Service) reconcileStoredMessages(
	ctx context.Context,
	client *imapclient.Client,
	conn net.Conn,
	acct sqlcgen.GetMailAccountForSyncRow,
	f sqlcgen.MailFolder,
	uidValidity int64,
	sel *imap.SelectData,
	maxServerUID int64,
) (bool, error) {
	rows, err := s.store.Queries().ListMailMessageFlagStates(ctx, sqlcgen.ListMailMessageFlagStatesParams{
		WorkspaceID: acct.WorkspaceID,
		FolderID:    f.ID,
		Uidvalidity: uidValidity,
	})
	if err != nil {
		return false, err
	}
	local := make(map[imap.UID]sqlcgen.ListMailMessageFlagStatesRow, len(rows))
	for _, r := range rows {
		local[imap.UID(r.Uid)] = r
	}
	run := &accountSyncRun{client: client, conn: conn, acct: acct, mode: syncPlain}
	// Messages newer than the UID search are left for the next sync.
	delta, err := run.plainDelta(local, maxServerUID, sel.NumMessages)
	if err != nil {
		return false, err
	}
	_, heldBack, err := s.applyFolderDelta(ctx, acct, f, uidValidity, local, delta, false, 0, 0)
	return heldBack, err
}
