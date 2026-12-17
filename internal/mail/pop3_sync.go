package mail

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// One POP3 sync downloads new mail into the local Inbox, then deletes on the
// server what the account's retention says to, then QUITs. The order is what
// keeps mail safe:
//
//  1. A message and the record that it was downloaded commit in one
//     transaction. A crash before that commit downloads it again next time;
//     after it, the record stops a second copy.
//  2. DELE is sent only for messages whose record is committed.
//  3. The server deletes nothing until QUIT gets +OK (RFC 1939 §6), so a
//     session that breaks after DELE deletes nothing, and the next one sends
//     DELE again.
//
// Messages are known by their UIDL. Without one, and to catch a server that
// renumbers its UIDLs, a fingerprint of the header block and size is the
// fallback key, so deleted mail never downloads again.

const (
	// pop3RunMaxMessages and pop3RunMaxBytes bound one run's downloads; a
	// larger backlog continues in the next run.
	pop3RunMaxMessages = 100
	pop3RunMaxBytes    = 128 << 20
	// pop3MaxHeaderBytes caps the header block TOP returns.
	pop3MaxHeaderBytes = 1 << 20
)

// pop3Fingerprint identifies a message by its header block and size. The
// header block holds the Received chain and Message-ID, so two different
// messages almost never share one.
func pop3Fingerprint(header []byte, size int64) string {
	norm := bytes.ReplaceAll(header, []byte("\r\n"), []byte("\n"))
	if i := bytes.Index(norm, []byte("\n\n")); i >= 0 {
		norm = norm[:i]
	}
	norm = bytes.TrimRight(norm, "\n")
	h := sha256.New()
	h.Write(norm)
	h.Write([]byte("\n" + strconv.FormatInt(size, 10)))
	return hex.EncodeToString(h.Sum(nil))
}

// pop3ShouldDelete reports whether retention says a message whose record is
// row should now be deleted from the server.
func pop3ShouldDelete(acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.MailPop3Seen, now time.Time) bool {
	if row.DeleteRequested {
		return true
	}
	switch acct.Pop3Retention {
	case "immediate":
		return true
	case "days":
		downloaded, err := time.Parse(db.TimestampFormat, row.DownloadedAt)
		if err != nil {
			return false
		}
		return !now.Before(downloaded.Add(time.Duration(acct.Pop3RetentionDays) * 24 * time.Hour))
	default:
		return false
	}
}

func (s *Service) runSyncAccountPOP3(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, creds AccountCredentials) (mailboxSyncResult, error) {
	ctx, releaseSlot, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return mailboxSyncResult{}, err
	}
	defer releaseSlot()
	s.takeSyncDirty(acct.ID)
	s.bootstrapAccountAuthFilterFromCache(ctx, acct.WorkspaceID, acct)
	if s.sse != nil {
		s.sse.PublishSyncStatus(acct.WorkspaceID, sse.SyncStatusEvent{
			Pillar: "mail", ConnectionID: acct.ID, State: "syncing",
		})
	}

	var inbox sqlcgen.MailFolder
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.ensureLocalFoldersTx(ctx, q, acct.WorkspaceID, acct.ID); err != nil {
			return err
		}
		inbox, err = localFolderByRole(ctx, q, acct.WorkspaceID, acct.ID, RoleInbox)
		return err
	})
	if err != nil {
		return mailboxSyncResult{}, err
	}

	connectCtx, cancelConnect := context.WithTimeout(ctx, defaultIMAPConnectTimeout)
	c, err := s.dialPOP3(connectCtx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	cancelConnect()
	if err != nil {
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", err.Error())
		return mailboxSyncResult{}, err
	}
	defer func() { _ = c.Close() }()
	defer c.watch(ctx)()

	if err := c.login(acct.ImapUsername, creds.IMAPPassword); err != nil {
		classified := s.pop3LoginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
		if errors.Is(classified, ErrMailAuthFailed) {
			// Paused: no retry hammers the server with a refused password.
			return mailboxSyncResult{}, jobs.Permanent(ErrMailAuthFailed)
		}
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", classified.Error())
		return mailboxSyncResult{}, classified
	}

	result, err := s.pop3Session(ctx, c, acct, inbox)
	if err != nil {
		var perr *pop3Error
		if errors.As(err, &perr) {
			// The server answered: end the session cleanly. Any DELE sent so
			// far was for committed mail, so letting it take effect is safe.
			_ = c.quit()
		}
		if !result.progressMade {
			s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error",
				fmt.Errorf("%w: %v", ErrMailConnectionFailed, err).Error())
		}
		return result, err
	}
	return result, nil
}

// pop3Session runs one signed-in session: download, retention, QUIT.
func (s *Service) pop3Session(ctx context.Context, c *pop3Conn, acct sqlcgen.GetMailAccountForSyncRow, inbox sqlcgen.MailFolder) (mailboxSyncResult, error) {
	var result mailboxSyncResult
	listing, _, err := c.listing()
	if err != nil {
		return result, err
	}
	m := pop3Matcher{s: s, acct: acct, onServer: map[string]bool{}, used: map[int64]bool{}}
	for _, l := range listing {
		if l.UIDL != "" {
			m.onServer[l.UIDL] = true
		}
	}

	type onServer struct {
		num int
		id  int64 // its record in mail_pop3_seen
	}
	var known []onServer
	bs, err := s.BlobStore()
	if err != nil {
		return result, err
	}
	// Only run automatic arrival rules, auto-apply invites, and emit new-arrival
	// signals after the POP3 Inbox has completed its initial backfill (marked by
	// inbox.LastSyncedAt being set once a run finishes without hitting the
	// per-run download cap). Execute rules and filter suppressed arrivals once
	// per session before emitting notifications so multi-message bursts are
	// handled cleanly together.
	incremental := inbox.LastSyncedAt != ""
	hasRules := false
	var arrivalFloor time.Time
	if incremental {
		hasRules, _ = s.enabledRuleProfileForAccount(ctx, acct.WorkspaceID, acct.ID)
		if isAutoApplyEligibleFolderRole(inbox.Role) {
			arrivalFloor, err = inboxArrivalFloor(ctx, s.store.Queries(), acct.WorkspaceID, inbox.ID)
			if err != nil {
				return result, err
			}
		}
	}
	var runArrivals []NewMailArrival
	defer func() {
		if ctx.Err() != nil || len(runArrivals) == 0 {
			return
		}
		s.emitNewMail(ctx, runArrivals)
	}()
	downloaded, downloadedBytes := 0, int64(0)
	defer func() {
		if downloaded > 0 {
			s.wakeEmbeddingsDirtyWorker(ctx)
		}
	}()
	for _, l := range listing {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		id, ok, err := m.byUIDL(ctx, l.UIDL)
		if err != nil {
			return result, err
		}
		if ok {
			known = append(known, onServer{l.Num, id})
			continue
		}
		if l.Size > maxBlobDecompressedBytes {
			// Too large to keep: left on the server, never deleted, and not
			// recorded, so a later limit could still take it.
			s.logger.Warn("pop3 message too large to download", "account_id", acct.ID, "size", l.Size)
			continue
		}
		header, err := c.top(l.Num, pop3MaxHeaderBytes)
		if err != nil {
			var perr *pop3Error
			if !errors.As(err, &perr) && !errors.Is(err, errPOP3TooLarge) {
				return result, err
			}
			header = nil // no TOP: fingerprint the downloaded message instead
		}
		fp := ""
		if header != nil {
			fp = pop3Fingerprint(header, l.Size)
			id, ok, err := m.byFingerprint(ctx, fp, l.UIDL)
			if err != nil {
				return result, err
			}
			if ok {
				known = append(known, onServer{l.Num, id})
				continue
			}
		}
		if downloaded >= pop3RunMaxMessages || downloadedBytes+l.Size > pop3RunMaxBytes && downloaded > 0 {
			result.hasMore = true
			continue
		}
		raw, err := c.retr(l.Num, maxBlobDecompressedBytes)
		if errors.Is(err, errPOP3TooLarge) {
			s.logger.Warn("pop3 message too large to download", "account_id", acct.ID, "listed_size", l.Size)
			continue
		}
		if err != nil {
			return result, err
		}
		if fp == "" {
			fp = pop3Fingerprint(raw, l.Size)
			id, ok, err := m.byFingerprint(ctx, fp, l.UIDL)
			if err != nil {
				return result, err
			}
			if ok {
				known = append(known, onServer{l.Num, id})
				continue
			}
		}
		committed, err := s.commitPOP3Message(ctx, bs, acct, inbox, raw, l, fp, incremental, hasRules, arrivalFloor)
		if err != nil {
			return result, err
		}
		if committed.arrival != nil {
			runArrivals = append(runArrivals, *committed.arrival)
		}
		result.progressMade = true
		downloaded++
		downloadedBytes += l.Size
		m.used[committed.seen.ID] = true
		known = append(known, onServer{l.Num, committed.seen.ID})
	}

	// Retention, read afresh: the User may have changed it, or emptied the
	// Trash, while this session downloaded. Every message here has a
	// committed record.
	now := s.clock.Now().UTC()
	q := s.store.Queries()
	current, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: acct.WorkspaceID, ID: acct.ID,
	})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return result, err
	}
	var toDelete []onServer
	if err == nil && current.UserStatus == "active" {
		for _, k := range known {
			row, err := q.GetMailPOP3Seen(ctx, sqlcgen.GetMailPOP3SeenParams{
				WorkspaceID: acct.WorkspaceID, MailAccountID: acct.ID, ID: k.id,
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return result, err
			}
			if pop3ShouldDelete(current, row, now) {
				toDelete = append(toDelete, k)
			}
		}
	}
	if len(toDelete) > 0 {
		// The copies must survive a power cut before the server's go.
		if err := s.makePOP3CommitsDurable(ctx); err != nil {
			if ctx.Err() != nil {
				return result, ctx.Err()
			}
			s.logger.Warn("pop3 deletes postponed: local copies not yet on disk", "account_id", acct.ID, "error", err)
			toDelete = nil
		}
	}
	var deleted []int64
	for _, k := range toDelete {
		if err := c.dele(k.num); err != nil {
			var perr *pop3Error
			if errors.As(err, &perr) {
				continue // already gone, or the server refuses: leave it
			}
			// The connection broke: without QUIT the server deletes nothing.
			return result, err
		}
		deleted = append(deleted, k.id)
	}
	if len(deleted) > 0 {
		// QUIT is what makes the server delete. If the account was removed
		// or its User suspended or deleted since the check above, Outpost
		// may no longer hold the copies: drop the connection instead, and
		// the server keeps every message.
		still, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: acct.WorkspaceID, ID: acct.ID,
		})
		if err != nil || still.UserStatus != "active" || ctx.Err() != nil {
			_ = c.conn.Close()
			if err == nil || errors.Is(err, sql.ErrNoRows) {
				err = ErrAccountNotFound
			}
			return result, err
		}
	}
	if err := c.quit(); err != nil {
		// No clean QUIT: the server keeps every message, and the next
		// session sends DELE again.
		return result, err
	}
	if len(deleted) > 0 || !result.hasMore {
		nowStr := db.FormatTime(now)
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if len(deleted) > 0 {
				if err := q.MarkMailPOP3ServerDeleted(ctx, sqlcgen.MarkMailPOP3ServerDeletedParams{
					ServerDeletedAt: nowStr,
					WorkspaceID:     acct.WorkspaceID,
					MailAccountID:   acct.ID,
					Ids:             deleted,
				}); err != nil {
					return err
				}
			}
			if !result.hasMore {
				return q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
					Uidvalidity:   localUIDValidity,
					HighestModseq: 0,
					LastSyncedUid: 0,
					LastSyncedAt:  nowStr,
					UpdatedAt:     nowStr,
					WorkspaceID:   acct.WorkspaceID,
					ID:            inbox.ID,
				})
			}
			return nil
		}); err != nil {
			return result, err
		}
	}
	return result, nil
}

// pop3Matcher finds the record of a message already downloaded. Each record
// matches at most one message per session, so two messages that look alike
// are never both taken for one that was saved once.
type pop3Matcher struct {
	s        *Service
	acct     sqlcgen.GetMailAccountForSyncRow
	onServer map[string]bool // UIDLs in this session's listing
	used     map[int64]bool  // records already matched this session
}

func (m *pop3Matcher) byUIDL(ctx context.Context, uidl string) (int64, bool, error) {
	if uidl == "" {
		return 0, false, nil
	}
	r, err := m.s.store.Queries().GetMailPOP3SeenByUIDL(ctx, sqlcgen.GetMailPOP3SeenByUIDLParams{
		WorkspaceID: m.acct.WorkspaceID, MailAccountID: m.acct.ID, Uidl: uidl,
	})
	if errors.Is(err, sql.ErrNoRows) || err == nil && m.used[r.ID] {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	m.used[r.ID] = true
	return r.ID, true, nil
}

// byFingerprint matches a message by fingerprint. A record still known by
// a UIDL in this listing belongs to that other message, so it is not a
// match: identical headers and size do not make two messages one. A match
// found under an old UIDL takes the message's new one, so the next session
// matches it without TOP.
func (m *pop3Matcher) byFingerprint(ctx context.Context, fp, uidl string) (int64, bool, error) {
	rows, err := m.s.store.Queries().ListMailPOP3SeenByFingerprint(ctx, sqlcgen.ListMailPOP3SeenByFingerprintParams{
		WorkspaceID: m.acct.WorkspaceID, MailAccountID: m.acct.ID, Fingerprint: fp,
	})
	if err != nil {
		return 0, false, err
	}
	for _, r := range rows {
		if m.used[r.ID] || r.Uidl != "" && m.onServer[r.Uidl] {
			continue
		}
		if uidl != "" && r.Uidl != uidl {
			if err := m.s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return q.RekeyMailPOP3Seen(ctx, sqlcgen.RekeyMailPOP3SeenParams{
					Uidl: uidl, WorkspaceID: m.acct.WorkspaceID, MailAccountID: m.acct.ID, ID: r.ID,
				})
			}); err != nil {
				return 0, false, err
			}
		}
		m.used[r.ID] = true
		return r.ID, true, nil
	}
	return 0, false, nil
}

// makePOP3CommitsDurable forces every committed transaction to disk. The
// database runs WAL with synchronous=NORMAL, where a commit can be lost to a
// power cut; a completed FULL checkpoint syncs the WAL and the database.
func (s *Service) makePOP3CommitsDurable(ctx context.Context) error {
	var busy, logFrames, checkpointed int
	if err := s.store.Writer().QueryRowContext(ctx, "PRAGMA wal_checkpoint(FULL)").Scan(&busy, &logFrames, &checkpointed); err != nil {
		return err
	}
	if busy != 0 {
		return errors.New("checkpoint blocked by a reader")
	}
	return nil
}

type pop3CommitResult struct {
	seen    sqlcgen.MailPop3Seen
	arrival *NewMailArrival
}

// commitPOP3Message stores a downloaded message in the local Inbox with its
// record, in one transaction, and returns the record. The blob is synced to
// disk first, since the server may delete its copy once the record exists.
func (s *Service) commitPOP3Message(ctx context.Context, bs *BlobStore, acct sqlcgen.GetMailAccountForSyncRow, inbox sqlcgen.MailFolder, raw []byte, l pop3Listing, fp string, incremental, evaluateRules bool, arrivalFloor time.Time) (pop3CommitResult, error) {
	meta, release, err := s.putHeldBlob(bs, acct.WorkspaceID, raw)
	if err != nil {
		return pop3CommitResult{}, err
	}
	defer release()
	if err := syncBlobToDisk(bs, acct.WorkspaceID, meta.SHA256); err != nil {
		return pop3CommitResult{}, err
	}
	learnedAuthserv := s.loadAccountTrustedAuthservID(ctx, acct.WorkspaceID, acct.ID)
	auth, authObs := s.evaluateMessageAuthHybrid(ctx, acct.Provider, acct.ImapHost, learnedAuthserv, inbox.Role, meta.SHA256, raw, true)
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	var row sqlcgen.MailPop3Seen
	var change wsync.Change
	var viewChanges []wsync.Change
	var gone bool
	var arrival *NewMailArrival
	var ruleRes arrivalRuleResult
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		gone = false
		arrival = nil
		ruleRes = arrivalRuleResult{}
		viewChanges = viewChanges[:0]
		ruleEligibleID := ""
		fresh, gerr := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: acct.WorkspaceID, ID: acct.ID,
		})
		if errors.Is(gerr, sql.ErrNoRows) || (gerr == nil && fresh.UserStatus != "active") {
			gone = true
			return ErrAccountNotFound
		}
		if gerr != nil {
			return gerr
		}
		trustedAfter := learnedAuthserv
		msgAuth := auth
		if authObs != nil {
			newTrusted, promoted, demoted, ferr := s.recordAuthFilterObservationsTx(ctx, q, acct.WorkspaceID, acct.ID, []authFilterObservation{*authObs})
			if ferr != nil {
				return ferr
			}
			trustedAfter = newTrusted
			if promoted && newTrusted != "" {
				reAuth := ParseTrustedAuthResults(raw, AuthservMatcherForAccountWithLearned(fresh.Provider, fresh.ImapHost, newTrusted))
				msgAuth = mergeTrustedAuthResults(msgAuth, reAuth)
			}
			if promoted || demoted {
				ach, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  acct.WorkspaceID,
					Pillar:       "mail",
					ResourceType: "mail_account",
					ResourceID:   fresh.ID,
					Op:           wsync.OpUpsert,
					ETag:         mailAccountETag(fresh.ID, fresh.Version),
				})
				if cerr != nil {
					return cerr
				}
				viewChanges = append(viewChanges, ach)
			}
		}
		// rulesEligible is explicitly decoupled from IncludeInAllInboxes and
		// notifyArrivals: automatic Mail Rules run on every genuine
		// incremental POP3 Inbox download (excluding initial backfill, drafts,
		// own-address echoes, and duplicates already known in another folder).
		// Gating on evaluateRules avoids extra arrival lookups when no enabled
		// rules apply to this account.
		rulesEligible := incremental && evaluateRules && inbox.Role == RoleInbox
		notifyEligible := incremental && inbox.Role == RoleInbox && fresh.IncludeInAllInboxes
		autoApplyEligible := incremental && isAutoApplyEligibleFolderRole(inbox.Role) && msgAuth.SenderVerified && (!AuthservMatcherForAccountWithLearned(fresh.Provider, fresh.ImapHost, trustedAfter).IsEmpty() || s.dkimDNSVerificationEnabled())
		if autoApplyEligible {
			enabled, perr := s.calendarAutoApplyEnabledTx(ctx, q, acct.WorkspaceID)
			if perr != nil {
				return perr
			}
			autoApplyEligible = enabled
		}
		var preBlobRefs int64
		if (rulesEligible || notifyEligible || autoApplyEligible) && meta.SHA256 != "" {
			refs, rerr := q.CountMailBlobReferences(ctx, sqlcgen.CountMailBlobReferencesParams{
				WorkspaceID: acct.WorkspaceID,
				Sha256:      meta.SHA256,
			})
			if rerr != nil {
				return rerr
			}
			preBlobRefs = refs
		}
		msg, changedViews, err := s.storeLocalMessageTx(ctx, q, acct.WorkspaceID, acct.ID, inbox, localMessage{
			raw: raw, blob: meta, auth: msgAuth, receivedAt: now, sizeBytes: l.Size,
		})
		if err != nil {
			return err
		}
		for _, vid := range changedViews {
			vch, verr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  acct.WorkspaceID,
				Pillar:       "mail",
				ResourceType: "mail_view",
				ResourceID:   vid,
				Op:           wsync.OpUpsert,
			})
			if verr != nil {
				return verr
			}
			viewChanges = append(viewChanges, vch)
		}
		if err := s.wakeEarlyTx(ctx, q, acct.WorkspaceID, inbox.Role, []string{msg.ID}, nowStr); err != nil {
			return err
		}
		if err := s.cancelFollowUpsOnIncomingMessagesTx(ctx, q, acct.WorkspaceID, acct.ID, inbox.Role, []string{msg.ID}, nowStr); err != nil {
			return err
		}
		seenID, err := q.InsertMailPOP3Seen(ctx, sqlcgen.InsertMailPOP3SeenParams{
			WorkspaceID:   acct.WorkspaceID,
			MailAccountID: acct.ID,
			Uidl:          l.UIDL,
			Fingerprint:   fp,
			MailMessageID: msg.ID,
			DownloadedAt:  nowStr,
		})
		if err != nil {
			return err
		}
		row = sqlcgen.MailPop3Seen{ID: seenID, WorkspaceID: acct.WorkspaceID, MailAccountID: acct.ID, Uidl: l.UIDL, Fingerprint: fp, MailMessageID: msg.ID, DownloadedAt: nowStr}
		alreadyKnownChecked := false
		alreadyKnown := false
		checkAlreadyKnown := func() (bool, error) {
			if alreadyKnownChecked {
				return alreadyKnown, nil
			}
			k, aerr := messageAlreadyInAccountTx(ctx, q, acct.WorkspaceID, acct.ID, fresh.Provider, msg.MessageIDHeader, msg.ID, preBlobRefs > 0)
			if aerr != nil {
				return false, aerr
			}
			alreadyKnown = k
			alreadyKnownChecked = true
			return k, nil
		}
		if rulesEligible || notifyEligible {
			if msg.IsDraft == 0 && (rulesEligible || msg.IsRead == 0) {
				ownAddrs, oerr := ownAddressesTx(ctx, q, acct.WorkspaceID, fresh.Email)
				if oerr != nil {
					return oerr
				}
				if !isOwnSender(msg.FromAddress, ownAddrs) {
					known, aerr := checkAlreadyKnown()
					if aerr != nil {
						return aerr
					}
					if !known {
						if rulesEligible {
							ruleEligibleID = msg.ID
						}
						if notifyEligible && msg.IsRead == 0 {
							arrival = &NewMailArrival{
								WorkspaceID: acct.WorkspaceID,
								AccountID:   acct.ID,
								FolderID:    inbox.ID,
								MessageID:   msg.ID,
								FromAddress: msg.FromAddress,
								Subject:     msg.Subject,
							}
						}
					}
				}
			}
		}
		if autoApplyEligible && msg.IsDraft == 0 && msg.AuthSenderVerified == 1 && !isOlderThanArrivalFloor(msg.ReceivedAt, arrivalFloor) && mayHaveCalendarPart(msg) {
			known, aerr := checkAlreadyKnown()
			if aerr != nil {
				return aerr
			}
			if !known {
				if err := s.enqueueAutoApplyCalendarInviteTx(ctx, q, acct.WorkspaceID, msg.ID); err != nil {
					return err
				}
			}
		}
		if ruleEligibleID != "" {
			var rerr error
			ruleRes, rerr = s.executeArrivalRulesSavepoint(ctx, acct.WorkspaceID, []string{ruleEligibleID})
			if rerr != nil {
				return rerr
			}
		}
		if ruleRes.touched[acct.ID][inbox.ID] && ruleRes.lastChange.Seq != 0 {
			change = ruleRes.lastChange
			return nil
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  acct.WorkspaceID,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   inbox.ID,
			ParentID:     acct.ID,
			Op:           wsync.OpUpsert,
		})
		return err
	})
	if err != nil {
		if gone {
			release()
			_ = s.removeStrayBlob(context.WithoutCancel(ctx), bs, acct.WorkspaceID, meta.SHA256)
		}
		return pop3CommitResult{}, err
	}
	s.recordSyncActivity(1, 0)
	if len(ruleRes.touched) > 0 {
		s.publishTouchedCounts(ctx, acct.WorkspaceID, ruleRes.touched)
	} else {
		s.publishViewCounts(ctx, acct.WorkspaceID, acct.ID)
	}
	if s.syncSvc != nil {
		if change.Seq != 0 {
			s.syncSvc.NotifyChange(change)
		}
		for _, vch := range viewChanges {
			s.syncSvc.NotifyChange(vch)
		}
	}
	if arrival != nil {
		if ruleRes.suppressed[arrival.MessageID] {
			arrival = nil
		} else if movedTo, ok := ruleRes.movedFolder[arrival.MessageID]; ok {
			arrival.FolderID = movedTo
		}
	}
	return pop3CommitResult{
		seen:    row,
		arrival: arrival,
	}, nil
}

// syncBlobToDisk fsyncs a stored blob and, as far as the platform allows,
// the directories that name it.
func syncBlobToDisk(bs *BlobStore, workspaceID, sha string) error {
	path, err := bs.Path(workspaceID, sha)
	if err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	err = f.Sync()
	_ = f.Close()
	if err != nil {
		return fmt.Errorf("mail: sync blob: %w", err)
	}
	for _, dir := range []string{filepath.Dir(path), filepath.Dir(filepath.Dir(path))} {
		if d, err := os.Open(dir); err == nil {
			_ = d.Sync() // best effort: not every filesystem syncs a directory
			_ = d.Close()
		}
	}
	return nil
}
