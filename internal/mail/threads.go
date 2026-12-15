package mail

import (
	"context"
	"database/sql"
	"errors"
	"sort"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/threading"
)

// maxRethreadMessages caps how many stored messages one sync batch threads
// again. When a batch reaches more than this (a huge mailing-list thread, or
// many messages that all name the same parent), each new message joins the
// conversation of the nearest message it names instead, and nothing is
// regrouped, so a hostile sender cannot make every new batch reread them.
const maxRethreadMessages = 2000

// sqlInChunk keeps IN (...) lists well under SQLite's variable limit.
const sqlInChunk = 500

// KindThreadBackfill threads the mail of every Mail Account stored before
// conversations existed. Start queues it once while any account still waits,
// so accounts that cannot sync (one that needs a new password, say) are
// threaded too.
const KindThreadBackfill = "maintenance.mail_thread_backfill"

// threadRow is what threading needs from a stored message.
type threadRow struct {
	ID         string
	ThreadID   string
	MessageID  string
	InReplyTo  string
	References string
	ReceivedAt string
}

// threadMessagesTx puts messages just stored in one Mail Account into
// conversations, inside the caller's write transaction. It records each
// message's header IDs, finds the conversations those IDs reach, threads them
// again together with the new messages, and gives every resulting conversation
// a thr_ ID, keeping existing IDs wherever it can.
func (s *Service) threadMessagesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, messageIDs []string) error {
	if len(messageIDs) == 0 {
		return nil
	}
	batch, err := loadThreadRowsByIDs(ctx, q, workspaceID, accountID, messageIDs)
	if err != nil {
		return err
	}
	keys, err := recordThreadRefs(ctx, q, workspaceID, accountID, batch)
	if err != nil {
		return err
	}

	// Messages that share a header ID with the batch (the batch included),
	// read only up to the cap.
	ceiling := maxRethreadMessages + len(batch)
	related := map[string]struct{}{}
	for _, key := range keys {
		ids, err := q.ListMailMessageIDsByRef(ctx, sqlcgen.ListMailMessageIDsByRefParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, Ref: key,
			RowLimit: int64(ceiling - len(related) + 1),
		})
		if err != nil {
			return err
		}
		for _, id := range ids {
			related[id] = struct{}{}
		}
		if len(related) > ceiling {
			return s.joinNearestThreads(ctx, q, workspaceID, accountID, batch)
		}
	}
	relatedRows, err := loadThreadRowsByIDs(ctx, q, workspaceID, accountID, setKeys(related))
	if err != nil {
		return err
	}
	threads := map[string]struct{}{}
	for _, r := range append(relatedRows, batch...) {
		if r.ThreadID != "" {
			threads[r.ThreadID] = struct{}{}
		}
	}
	threadIDs := setKeys(threads)

	var size int64
	for _, chunk := range chunks(threadIDs) {
		n, err := q.CountMailThreadMessages(ctx, sqlcgen.CountMailThreadMessagesParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, ThreadIds: chunk,
		})
		if err != nil {
			return err
		}
		size += n
	}
	if size > maxRethreadMessages {
		return s.joinNearestThreads(ctx, q, workspaceID, accountID, batch)
	}

	// Regroup every message of every conversation the batch reaches.
	rows := mergeRows(batch, relatedRows)
	for _, chunk := range chunks(threadIDs) {
		more, err := q.ListMailThreadingRowsByThreads(ctx, sqlcgen.ListMailThreadingRowsByThreadsParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, ThreadIds: chunk,
		})
		if err != nil {
			return err
		}
		for _, r := range more {
			rows = mergeRows(rows, []threadRow{{
				ID: r.ID, ThreadID: r.ThreadID, MessageID: r.MessageIDHeader,
				InReplyTo: r.InReplyTo, References: r.ReferencesJson, ReceivedAt: r.ReceivedAt,
			}})
		}
	}
	return s.assignThreads(ctx, q, workspaceID, accountID, rows)
}

// joinNearestThreads threads a batch that reaches too many stored messages to
// regroup. Oldest first, each message with no conversation yet joins the one
// of the nearest message it names (its parent, then older ancestors, then
// anything that names it), or starts its own. Conversations never merge here,
// and each message costs at most one indexed lookup per header ID.
func (s *Service) joinNearestThreads(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, batch []threadRow) error {
	sortThreadRows(batch)
	now := db.FormatTime(s.clock.Now().UTC())
	var touchedThreads []string
	for _, r := range batch {
		if r.ThreadID != "" {
			touchedThreads = append(touchedThreads, r.ThreadID)
			continue
		}
		own, refs := threading.Keys(threading.Message{
			MessageID: r.MessageID, InReplyTo: r.InReplyTo, References: decodeStringSlice(r.References),
		})
		lookups := make([]string, 0, len(refs)+1)
		for i := len(refs) - 1; i >= 0; i-- {
			lookups = append(lookups, refs[i])
		}
		if own != "" {
			lookups = append(lookups, own)
		}
		threadID := ""
		for _, ref := range lookups {
			found, err := q.FindMailThreadByRef(ctx, sqlcgen.FindMailThreadByRefParams{
				WorkspaceID: workspaceID, MailAccountID: accountID, Ref: ref,
			})
			if err != nil {
				return err
			}
			if len(found) > 0 {
				threadID = found[0]
				break
			}
		}
		if threadID == "" {
			var err error
			if threadID, err = id.New(id.PrefixThread); err != nil {
				return err
			}
		}
		if err := q.SetMailMessageThreadID(ctx, sqlcgen.SetMailMessageThreadIDParams{
			ThreadID: threadID, UpdatedAt: now, WorkspaceID: workspaceID, ID: r.ID,
		}); err != nil {
			return err
		}
		touchedThreads = append(touchedThreads, threadID)
	}
	return syncThreadsDraftBumpTx(ctx, q, workspaceID, touchedThreads)
}

// rethreadAccount threads every stored message of a Mail Account from
// scratch, once, for mail synced before conversations existed.
func (s *Service) rethreadAccount(ctx context.Context, workspaceID, accountID string) error {
	pending, err := s.store.Queries().MailThreadBackfillPending(ctx, sqlcgen.MailThreadBackfillPendingParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil || !pending {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// The backfill job and a sync can both get here; only the first works.
		pending, err := q.MailThreadBackfillPending(ctx, sqlcgen.MailThreadBackfillPendingParams{
			WorkspaceID: workspaceID, MailAccountID: accountID,
		})
		if err != nil || !pending {
			return err
		}
		all, err := q.ListMailThreadingRowsForAccount(ctx, sqlcgen.ListMailThreadingRowsForAccountParams{
			WorkspaceID: workspaceID, MailAccountID: accountID,
		})
		if err != nil {
			return err
		}
		rows := make([]threadRow, len(all))
		for i, r := range all {
			rows[i] = threadRow{
				ID: r.ID, ThreadID: r.ThreadID, MessageID: r.MessageIDHeader,
				InReplyTo: r.InReplyTo, References: r.ReferencesJson, ReceivedAt: r.ReceivedAt,
			}
		}
		if _, err := recordThreadRefs(ctx, q, workspaceID, accountID, rows); err != nil {
			return err
		}
		if err := s.assignThreads(ctx, q, workspaceID, accountID, rows); err != nil {
			return err
		}
		return q.DeleteMailThreadBackfill(ctx, sqlcgen.DeleteMailThreadBackfillParams{
			WorkspaceID: workspaceID, MailAccountID: accountID,
		})
	})
}

// registerThreadJobs registers the one-time backfill job.
func (s *Service) registerThreadJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindThreadBackfill, jobs.PoolMaintenance, s.runThreadBackfillJob)
}

// enqueueThreadBackfill queues the backfill job when some Mail Account still
// has mail stored before conversations existed.
func (s *Service) enqueueThreadBackfill(ctx context.Context) error {
	if s.jobs == nil {
		return nil
	}
	// A database that has not reached the conversations migration yet (an
	// upgrade test, or a restore of older data) has nothing to backfill.
	var table string
	if s.store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mail_thread_backfill'").Scan(&table) != nil {
		return nil
	}
	pending, err := s.store.Queries().ListMailThreadBackfill(ctx)
	if err != nil || len(pending) == 0 {
		return err
	}
	_, err = s.jobs.Enqueue(ctx, jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        KindThreadBackfill,
		DedupeKey:   KindThreadBackfill,
		MaxAttempts: 3,
	})
	return err
}

// runThreadBackfillJob threads every Mail Account still waiting for it.
func (s *Service) runThreadBackfillJob(ctx context.Context, _ jobs.RunContext) error {
	pending, err := s.store.Queries().ListMailThreadBackfill(ctx)
	if err != nil {
		return err
	}
	for _, p := range pending {
		if err := s.rethreadAccount(ctx, p.WorkspaceID, p.MailAccountID); err != nil {
			return err
		}
	}
	return nil
}

// assignThreads groups rows with JWZ and writes a thread ID onto every row.
// The rows must be every message of every conversation they touch. Each group
// keeps the thread ID most of its rows already carry (ties go to the ID of
// its oldest such row); bigger groups choose first, and a group whose
// candidates are all taken gets a new thr_ ID. An ID no group keeps becomes an
// alias of the conversation most of its messages joined.
func (s *Service) assignThreads(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, rows []threadRow) error {
	sortThreadRows(rows)
	byID := make(map[string]threadRow, len(rows))
	msgs := make([]threading.Message, len(rows))
	for i, r := range rows {
		byID[r.ID] = r
		msgs[i] = threading.Message{
			ID: r.ID, MessageID: r.MessageID, InReplyTo: r.InReplyTo, References: decodeStringSlice(r.References),
		}
	}
	groups := threading.Group(msgs)
	order := make([]int, len(groups))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool {
		return len(groups[order[a]].MessageIDs) > len(groups[order[b]].MessageIDs)
	})

	type successor struct {
		threadID string
		votes    int
	}
	used := map[string]bool{}
	movedTo := map[string]successor{} // old thread ID -> where most of it went
	var oldIDs []string
	now := db.FormatTime(s.clock.Now().UTC())
	for _, gi := range order {
		members := groups[gi].MessageIDs // oldest first
		votes := map[string]int{}
		var candidates []string
		for _, mid := range members {
			t := byID[mid].ThreadID
			if t == "" {
				continue
			}
			if votes[t] == 0 {
				candidates = append(candidates, t)
			}
			votes[t]++
		}
		sort.SliceStable(candidates, func(a, b int) bool { return votes[candidates[a]] > votes[candidates[b]] })
		threadID := ""
		for _, c := range candidates {
			if !used[c] {
				threadID = c
				break
			}
		}
		if threadID == "" {
			var err error
			if threadID, err = id.New(id.PrefixThread); err != nil {
				return err
			}
		}
		used[threadID] = true
		for _, c := range candidates {
			prev, seen := movedTo[c]
			if !seen {
				oldIDs = append(oldIDs, c)
			}
			if votes[c] > prev.votes {
				movedTo[c] = successor{threadID: threadID, votes: votes[c]}
			}
		}
		for _, mid := range members {
			if byID[mid].ThreadID == threadID {
				continue
			}
			if err := q.SetMailMessageThreadID(ctx, sqlcgen.SetMailMessageThreadIDParams{
				ThreadID: threadID, UpdatedAt: now, WorkspaceID: workspaceID, ID: mid,
			}); err != nil {
				return err
			}
		}
	}

	for _, old := range oldIDs {
		if used[old] {
			continue
		}
		to := movedTo[old].threadID
		if err := q.UpsertMailThreadAlias(ctx, sqlcgen.UpsertMailThreadAliasParams{
			WorkspaceID: workspaceID, OldThreadID: old, MailAccountID: accountID, ThreadID: to,
		}); err != nil {
			return err
		}
		if err := q.RepointMailThreadAliases(ctx, sqlcgen.RepointMailThreadAliasesParams{
			NewThreadID: to, WorkspaceID: workspaceID, OldThreadID: old,
		}); err != nil {
			return err
		}
		if err := q.RepointMailDraftThreads(ctx, sqlcgen.RepointMailDraftThreadsParams{
			NewThreadID: to, WorkspaceID: workspaceID, OldThreadID: old,
		}); err != nil {
			return err
		}
		if err := repointSnoozesTx(ctx, q, workspaceID, old, to); err != nil {
			return err
		}
		if err := s.repointFollowUpsTx(ctx, q, workspaceID, old, to, now); err != nil {
			return err
		}
	}
	assignedThreads := make([]string, 0, len(used))
	for tid := range used {
		assignedThreads = append(assignedThreads, tid)
	}
	sort.Strings(assignedThreads)
	return syncThreadsDraftBumpTx(ctx, q, workspaceID, assignedThreads)
}

// syncThreadDraftBumpTx recomputes draft_bumped_at and stored sort_at on the
// messages of threadID so the newest non-draft message per non-draft/non-hidden
// folder reflects the latest linked draft edit time (or clears the bump when no
// linked draft remains).
func syncThreadDraftBumpTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, threadID string) error {
	if threadID == "" {
		return nil
	}
	canonical, err := resolveThreadAliasTx(ctx, q, workspaceID, threadID)
	if err != nil {
		return err
	}
	if canonical == "" {
		return nil
	}
	maxDraftAt, err := q.GetMailThreadLatestDraftAt(ctx, sqlcgen.GetMailThreadLatestDraftAtParams{
		WorkspaceID: workspaceID,
		ThreadID:    canonical,
	})
	if err != nil {
		return err
	}
	if maxDraftAt == "" {
		return q.ClearMailThreadDraftBump(ctx, sqlcgen.ClearMailThreadDraftBumpParams{
			WorkspaceID: workspaceID,
			ThreadID:    canonical,
		})
	}
	return q.ApplyMailThreadDraftBump(ctx, sqlcgen.ApplyMailThreadDraftBumpParams{
		DraftBumpedAt: maxDraftAt,
		WorkspaceID:   workspaceID,
		ThreadID:      canonical,
	})
}

// syncThreadsDraftBumpTx refreshes draft_bumped_at and sort_at for each
// distinct non-empty thread ID in threadIDs.
func syncThreadsDraftBumpTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, threadIDs []string) error {
	seen := make(map[string]struct{}, len(threadIDs))
	for _, tid := range threadIDs {
		if tid == "" {
			continue
		}
		if _, ok := seen[tid]; ok {
			continue
		}
		seen[tid] = struct{}{}
		if err := syncThreadDraftBumpTx(ctx, q, workspaceID, tid); err != nil {
			return err
		}
	}
	return nil
}

// resolveThreadAliasTx follows mail_thread_aliases so callers always store or
// read the canonical conversation thread_id after thread merges.
func resolveThreadAliasTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, threadID string) (string, error) {
	if threadID == "" {
		return "", nil
	}
	target, err := q.GetMailThreadAlias(ctx, sqlcgen.GetMailThreadAliasParams{
		WorkspaceID: workspaceID,
		OldThreadID: threadID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return threadID, nil
	}
	if err != nil {
		return "", err
	}
	if target == "" {
		return threadID, nil
	}
	return target, nil
}

// resolveDraftThreadByHeadersTx resolves the canonical conversation thread_id
// (and matched non-draft parent message ID, when found) for a draft from its
// In-Reply-To and References headers, searching nearest ancestor first and
// excluding excludeMessageID (the remote draft row itself, if any).
func resolveDraftThreadByHeadersTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, accountID, excludeMessageID, inReplyTo string,
	references []string,
) (parentMessageID, threadID string, err error) {
	seen := make(map[string]struct{}, len(references)+1)
	candidates := make([]string, 0, len(references)+1)
	add := func(raw string) {
		norm := threading.Normalize(raw)
		if norm == "" {
			return
		}
		if _, dup := seen[norm]; dup {
			return
		}
		seen[norm] = struct{}{}
		candidates = append(candidates, norm)
	}
	add(inReplyTo)
	for i := len(references) - 1; i >= 0; i-- {
		add(references[i])
	}
	for _, ref := range candidates {
		rows, err := q.FindMailMessageAndThreadByMessageIDHeader(ctx, sqlcgen.FindMailMessageAndThreadByMessageIDHeaderParams{
			WorkspaceID:      workspaceID,
			MailAccountID:    accountID,
			Ref:              ref,
			ExcludeMessageID: excludeMessageID,
		})
		if err != nil {
			return "", "", err
		}
		if len(rows) > 0 && rows[0].ThreadID != "" {
			tid, err := resolveThreadAliasTx(ctx, q, workspaceID, rows[0].ThreadID)
			if err != nil {
				return "", "", err
			}
			return rows[0].ID, tid, nil
		}
		refRows, err := q.FindMailMessageAndThreadByRef(ctx, sqlcgen.FindMailMessageAndThreadByRefParams{
			WorkspaceID:      workspaceID,
			MailAccountID:    accountID,
			Ref:              ref,
			ExcludeMessageID: excludeMessageID,
		})
		if err != nil {
			return "", "", err
		}
		if len(refRows) > 0 && refRows[0].ThreadID != "" {
			tid, err := resolveThreadAliasTx(ctx, q, workspaceID, refRows[0].ThreadID)
			if err != nil {
				return "", "", err
			}
			// A ref match locates the thread via a sibling or descendant that
			// also referenced ref, not the parent message itself, so leave
			// parentMessageID empty.
			return "", tid, nil
		}
	}
	return "", "", nil
}

// sortThreadRows orders rows oldest first, then by ID, so threading the same
// rows always gives the same result.
func sortThreadRows(rows []threadRow) {
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].ReceivedAt != rows[j].ReceivedAt {
			return rows[i].ReceivedAt < rows[j].ReceivedAt
		}
		return rows[i].ID < rows[j].ID
	})
}

// recordThreadRefs stores each row's header IDs and returns them all.
func recordThreadRefs(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, rows []threadRow) ([]string, error) {
	all := map[string]struct{}{}
	for _, r := range rows {
		own, refs := threading.Keys(threading.Message{
			MessageID: r.MessageID, InReplyTo: r.InReplyTo, References: decodeStringSlice(r.References),
		})
		if own != "" {
			refs = append(refs, own)
		}
		for _, ref := range refs {
			all[ref] = struct{}{}
			if err := q.InsertMailMessageRef(ctx, sqlcgen.InsertMailMessageRefParams{
				MessageID: r.ID, WorkspaceID: workspaceID, MailAccountID: accountID, Ref: ref,
			}); err != nil {
				return nil, err
			}
		}
	}
	return setKeys(all), nil
}

func loadThreadRowsByIDs(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, ids []string) ([]threadRow, error) {
	var out []threadRow
	for _, chunk := range chunks(ids) {
		rows, err := q.ListMailThreadingRowsByIDs(ctx, sqlcgen.ListMailThreadingRowsByIDsParams{
			WorkspaceID: workspaceID, MailAccountID: accountID, Ids: chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			out = append(out, threadRow{
				ID: r.ID, ThreadID: r.ThreadID, MessageID: r.MessageIDHeader,
				InReplyTo: r.InReplyTo, References: r.ReferencesJson, ReceivedAt: r.ReceivedAt,
			})
		}
	}
	return out, nil
}

func mergeRows(a, b []threadRow) []threadRow {
	seen := make(map[string]struct{}, len(a)+len(b))
	out := make([]threadRow, 0, len(a)+len(b))
	for _, list := range [][]threadRow{a, b} {
		for _, r := range list {
			if _, ok := seen[r.ID]; ok {
				continue
			}
			seen[r.ID] = struct{}{}
			out = append(out, r)
		}
	}
	return out
}

func setKeys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func chunks(items []string) [][]string {
	var out [][]string
	for len(items) > sqlInChunk {
		out = append(out, items[:sqlInChunk])
		items = items[sqlInChunk:]
	}
	if len(items) > 0 {
		out = append(out, items)
	}
	return out
}
