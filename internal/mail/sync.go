package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindSyncAccount syncs every folder of one Mail Account on jobs.PoolIO.
	KindSyncAccount = "mail.sync_account"
	// KindSyncInbox is the INBOX-only sync kind from before #306. Jobs queued
	// under it before an upgrade run the account-wide sync.
	KindSyncInbox = "mail.sync_inbox"
	// KindPollAccounts checks due Mail Accounts on the Instance clock and enqueues sync jobs.
	KindPollAccounts = "maintenance.poll_mail_accounts"
	// KindStoreFlags writes local read/flag mutations back to the IMAP server via UID STORE.
	KindStoreFlags = "mail.store_flags"

	// DefaultPollInterval is the default scheduled INBOX poll interval when IDLE is inactive.
	DefaultPollInterval = 15 * time.Minute

	syncBatchSize             = 50
	defaultIMAPConnectTimeout = 30 * time.Second
	defaultIMAPBatchTimeout   = 60 * time.Second
	defaultSyncRunBudget      = 2 * time.Minute
	defaultIMAPCommandTimeout = 30 * time.Second
)

type syncInboxPayload struct {
	AccountID string `json:"account_id"`
}

// storeFlagsPayload carries flag write-backs. Jobs queued before #312 name
// one MessageID; newer ones list Items.
type storeFlagsPayload struct {
	MessageID string           `json:"message_id,omitempty"`
	Items     []storeFlagsItem `json:"items,omitempty"`
}

// registerSyncJobs binds Mail's account sync, flag write-back, and periodic
// polling handlers onto mgr. Later Mail tickets add IDLE, drafts, Outbox, and
// Snooze jobs alongside these.
func (s *Service) registerSyncJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindSyncAccount, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runSyncAccountJob)); err != nil {
		return err
	}
	if err := mgr.Register(KindSyncInbox, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runSyncAccountJob)); err != nil {
		return err
	}
	if err := mgr.Register(KindStoreFlags, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runStoreFlagsJob)); err != nil {
		return err
	}
	if err := mgr.Register(KindPollAccounts, jobs.PoolMaintenance, s.runPollAccountsJob); err != nil {
		return err
	}
	return mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        KindPollAccounts,
		Pool:        jobs.PoolMaintenance,
		Interval:    time.Minute,
		DedupeKey:   "periodic:" + KindPollAccounts,
		MaxAttempts: 1,
	})
}

// EnqueueAccountSync validates ownership and enqueues an immediate account sync job
// for accountID in workspaceID.
func (s *Service) EnqueueAccountSync(ctx context.Context, workspaceID, userID, accountID string) (jobs.Job, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return jobs.Job{}, ErrAccountNotFound
	}
	if s.jobs == nil {
		return jobs.Job{}, errors.New("mail: job manager unavailable")
	}
	var job jobs.Job
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		} else if err != nil {
			return err
		}
		if acct.State == accountStatePaused {
			// Only Reconnect signs a paused account in again.
			return ErrMailAuthFailed
		}
		job, err = s.enqueueSyncAccountTx(ctx, q, workspaceID, accountID)
		if err == nil && job.Status == jobs.StatusRunning {
			// The running sync may have read some folders before the change
			// the User is syncing for, so it runs again when it ends. The flag
			// is set inside this transaction: the sync's last transaction
			// reads it, and the single writer orders the two.
			s.markSyncDirty(accountID)
		}
		return err
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return job, nil
}

func (s *Service) enqueueSyncAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (jobs.Job, error) {
	payload, err := json.Marshal(syncInboxPayload{AccountID: accountID})
	if err != nil {
		return jobs.Job{}, err
	}
	job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindSyncAccount,
		DedupeKey:   KindSyncAccount + ":" + accountID,
		Payload:     payload,
		MaxAttempts: 1,
	})
	if err != nil {
		return jobs.Job{}, err
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := q.UpsertMailAccountSyncJob(ctx, sqlcgen.UpsertMailAccountSyncJobParams{
		MailAccountID: accountID,
		WorkspaceID:   workspaceID,
		JobID:         sql.NullString{String: job.ID, Valid: true},
		UpdatedAt:     nowStr,
	}); err != nil {
		return jobs.Job{}, err
	}
	return job, nil
}

// runPollAccountsJob enqueues a sync for every account that is due: every
// activePollInterval while someone in the Workspace has Outpost open, every
// poll interval (DefaultPollInterval unless set) otherwise. IDLE (idle.go)
// brings INBOX changes sooner; the active poll keeps the other folders
// current. Each run also lets the IDLE coordinator start and stop
// connections as Users come and go.
func (s *Service) runPollAccountsJob(ctx context.Context, _ jobs.RunContext) error {
	s.idle.poke()
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListDueMailAccounts(ctx)
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		for _, row := range rows {
			interval := time.Duration(row.PollIntervalMinutes) * time.Minute
			if interval <= 0 {
				interval = DefaultPollInterval
			}
			if s.sse != nil && s.sse.WorkspaceConnected(row.WorkspaceID) {
				interval = min(interval, activePollInterval)
			}
			dueBefore := db.FormatTime(now.Add(-interval))
			if row.LastAttemptAt != "" && row.LastAttemptAt > dueBefore {
				continue
			}
			if _, err := s.enqueueSyncAccountTx(ctx, q, row.WorkspaceID, row.ID); err != nil {
				return err
			}
		}
		return nil
	})
}

// runSyncAccountJob syncs every folder of one Mail Account.
func (s *Service) runSyncAccountJob(ctx context.Context, rc jobs.RunContext) error {
	var payload syncInboxPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.AccountID == "" {
		return jobs.Permanent(errors.New("invalid mail sync job payload"))
	}

	acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: rc.Job.WorkspaceID,
		ID:          payload.AccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if acct.UserStatus != "active" || acct.CredentialCipher == "" || acct.State == accountStatePaused {
		// A sync queued before the account was paused does nothing.
		return nil
	}

	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		if errors.Is(err, ErrMailAuthFailed) {
			// Paused since the row above was read.
			return nil
		}
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", "Could not decrypt Mail Account credentials.")
		return err
	}

	// The sync uses the account's one command connection, so it waits here
	// behind a body download or flag write-back instead of opening another.
	// Release the connection and slot before finishAccountSync so the server
	// has freed the slot before the job completes or IDLE is poked.
	runSync := s.runSyncAccountIMAP
	if acct.Protocol == protocolPOP3 {
		runSync = s.runSyncAccountPOP3
	}
	syncResult, syncErr := runSync(ctx, acct, creds)
	if errors.Is(syncErr, errAccountPaused) || errors.Is(syncErr, ErrAccountNotFound) {
		return nil
	}
	if syncErr != nil {
		// The account was removed or its User suspended mid-sync, which
		// closed the connection: end without retrying or writing back.
		if ctx.Err() == nil {
			fresh, gerr := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
				WorkspaceID: acct.WorkspaceID, ID: acct.ID,
			})
			if errors.Is(gerr, sql.ErrNoRows) || (gerr == nil && fresh.UserStatus != "active") {
				return nil
			}
		}
		if resynced, err := s.resyncIfReconnected(ctx, rc, acct); err != nil || resynced {
			return err
		}
		if syncResult.progressMade {
			// Made forward progress before hitting a transient error or budget;
			// keep the account healthy and re-enqueue immediately to continue.
			return s.finishAccountSync(ctx, rc, acct, true)
		}
		s.recordSyncActivity(0, 1)
		return syncErr
	}
	return s.finishAccountSync(ctx, rc, acct, syncResult.hasMore)
}

// resyncIfReconnected handles a failed run whose account got new credentials
// while it ran: Reconnect's enqueue found this run still going, so this run
// completes and queues the sync that uses them. It reports whether it did.
func (s *Service) resyncIfReconnected(ctx context.Context, rc jobs.RunContext, acct sqlcgen.GetMailAccountForSyncRow) (bool, error) {
	resynced := false
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: acct.WorkspaceID, ID: acct.ID})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if fresh.State == accountStatePaused || fresh.CredentialGeneration == acct.CredentialGeneration {
			return nil
		}
		resynced = true
		return s.completeAndResyncTx(ctx, q, rc, acct)
	})
	return resynced, err
}

// completeAndResyncTx completes the running sync job and queues the next one,
// in that order, so the new job is not folded into the finishing one.
func (s *Service) completeAndResyncTx(ctx context.Context, q *sqlcgen.Queries, rc jobs.RunContext, acct sqlcgen.GetMailAccountForSyncRow) error {
	if rc.CompleteTx != nil {
		if err := rc.CompleteTx(ctx, q, nil); err != nil {
			return err
		}
	}
	if s.jobs == nil {
		return nil
	}
	_, err := s.enqueueSyncAccountTx(ctx, q, acct.WorkspaceID, acct.ID)
	return err
}

func (s *Service) runSyncAccountIMAP(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, creds AccountCredentials) (mailboxSyncResult, error) {
	ctx, releaseSlot, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return mailboxSyncResult{}, err
	}
	defer releaseSlot()
	// This run reads everything the IDLE connection has reported so far.
	s.takeSyncDirty(acct.ID)

	if s.sse != nil {
		s.sse.PublishSyncStatus(acct.WorkspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: acct.ID,
			State:        "syncing",
		})
	}

	connectCtx, cancelConnect := context.WithTimeout(ctx, defaultIMAPConnectTimeout)
	client, conn, err := s.DialIMAP(connectCtx, IMAPConnectConfig{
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
	defer func() { _ = client.Close() }()

	stopWatch := cancelConnOnDone(ctx, conn)
	defer stopWatch()

	_ = conn.SetDeadline(time.Now().Add(defaultIMAPConnectTimeout))
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		classified := s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
		if errors.Is(classified, ErrMailAuthFailed) {
			return mailboxSyncResult{}, jobs.Permanent(ErrMailAuthFailed)
		}
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", classified.Error())
		return mailboxSyncResult{}, classified
	}

	syncResult, err := s.syncAccountFolders(ctx, client, conn, acct)
	if err != nil {
		if syncResult.progressMade {
			logoutAndCloseIMAP(client, conn, 5*time.Second)
			return syncResult, err
		}
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", err.Error())
		return syncResult, err
	}

	logoutAndCloseIMAP(client, conn, 10*time.Second)
	return syncResult, nil
}

func (s *Service) finishAccountSync(ctx context.Context, rc jobs.RunContext, acct sqlcgen.GetMailAccountForSyncRow, reEnqueue bool) error {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var acctChange wsync.Change
	var changed bool
	var published bool
	var pausedMeanwhile bool
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: acct.WorkspaceID,
			ID:          acct.ID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			pausedMeanwhile = true
			return nil
		}
		if err != nil {
			return err
		}
		if fresh.State == accountStatePaused {
			// Paused while this run was going (IDLE or a send saw the
			// refusal): it stays paused and says nothing more.
			pausedMeanwhile = true
			return nil
		}
		if fresh.CredentialGeneration != acct.CredentialGeneration {
			// Reconnected while this run used the old credentials. A token
			// refresh during the run is not a Reconnect and changes nothing. Its Reconnect has already said the account is
			// syncing, and the enqueue it made found this run still going,
			// so this run hands over to a fresh one instead of reporting.
			pausedMeanwhile = true
			return s.completeAndResyncTx(ctx, q, rc, acct)
		}
		if err := q.UpdateMailAccountSyncResult(ctx, sqlcgen.UpdateMailAccountSyncResultParams{
			State:        "ready",
			LastError:    "",
			LastSyncedAt: nowStr,
			UpdatedAt:    nowStr,
			WorkspaceID:  acct.WorkspaceID,
			ID:           acct.ID,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailAccountSyncAttempt(ctx, sqlcgen.UpsertMailAccountSyncAttemptParams{
			MailAccountID: acct.ID,
			WorkspaceID:   acct.WorkspaceID,
			LastAttemptAt: nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  acct.WorkspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   acct.ID,
			Op:           wsync.OpUpsert,
			ETag:         mailAccountETag(acct.ID, fresh.Version),
		})
		if err != nil {
			return err
		}
		acctChange = ch
		changed = true

		// Mail the IDLE connection reported while this run was going set
		// the dirty flag, and runs the sync again now.
		if s.takeSyncDirty(acct.ID) {
			reEnqueue = true
		}
		// A window changed while this run was going asked for a sync and
		// found this one, which had already read the old window. Sync again
		// so the change takes effect now instead of at the next poll.
		if fresh.LocalCopyWindow != acct.LocalCopyWindow {
			reEnqueue = true
		}
		// Registered before CompleteTx, so the account change and the
		// sync status reach clients before the job's "succeeded" event.
		published = true
		db.AfterCommit(ctx, func() { s.publishAccountSyncFinished(acct, acctChange, true, reEnqueue) })

		// Complete the job in this transaction, so new mail the IDLE
		// connection reports after this point enqueues a fresh sync instead
		// of finding this one still running.
		if rc.CompleteTx != nil {
			if err := rc.CompleteTx(ctx, q, nil); err != nil {
				return err
			}
		}
		if reEnqueue && s.jobs != nil {
			if _, err := s.enqueueSyncAccountTx(ctx, q, acct.WorkspaceID, acct.ID); err != nil {
				return err
			}
		} else if !reEnqueue && s.jobs != nil {
			if err := s.enqueueViewsBackfillIfNeededTx(ctx, q, acct.WorkspaceID, acct.ID, nowStr); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if !published && !pausedMeanwhile {
		s.publishAccountSyncFinished(acct, acctChange, changed, reEnqueue)
	}
	return nil
}

// publishAccountSyncFinished tells clients a sync run ended and lets the IDLE
// coordinator start a connection for a new or recovered account.
func (s *Service) publishAccountSyncFinished(acct sqlcgen.GetMailAccountForSyncRow, acctChange wsync.Change, changed, reEnqueue bool) {
	if changed && s.syncSvc != nil {
		s.syncSvc.NotifyChange(acctChange)
	}
	s.idle.poke()
	if s.sse != nil {
		state := "ready"
		if reEnqueue {
			state = "syncing"
		}
		s.sse.PublishSyncStatus(acct.WorkspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: acct.ID,
			State:        state,
		})
	}
}

type mailboxSyncResult struct {
	progressMade bool
	hasMore      bool
	heldBack     bool
}

type stagedMessage struct {
	uid             int64
	uidValidity     int64
	modSeq          int64
	blob            BlobMeta
	bodyFetched     bool
	release         func() // lets eviction see the blob once committed
	parsed          ParsedMIME
	auth            TrustedAuthResult
	authObs         *authFilterObservation
	flags           []string
	isRead          bool
	isFlagged       bool
	isAnswered      bool
	isDraft         bool
	receivedAt      string
	sentAt          string
	overrideSentAt  string
	sizeBytes       int64
	bodyStructJSON  string
	envelopeFrom    []MailAddress
	envelopeTo      []MailAddress
	envelopeCc      []MailAddress
	envelopeBcc     []MailAddress
	envelopeReplyTo []MailAddress
	envelopeSubject string
	envelopeMsgID   string
	envelopeInReply string
}

// syncAccountMailbox downloads a selected folder in full: the first time,
// and again after its UIDVALIDITY changes, keeping msg_ IDs for messages
// whose Message-ID and content match.
func (s *Service) syncAccountMailbox(
	ctx context.Context,
	client *imapclient.Client,
	conn net.Conn,
	acct sqlcgen.GetMailAccountForSyncRow,
	folder sqlcgen.MailFolder,
	selectData *imap.SelectData,
	runStart time.Time,
) (mailboxSyncResult, error) {
	var res mailboxSyncResult
	uidValidity := int64(selectData.UIDValidity)

	uidValidityChanged := folder.Uidvalidity != 0 && folder.Uidvalidity != uidValidity
	lastSyncedUID := folder.LastSyncedUid
	if uidValidityChanged {
		lastSyncedUID = 0
	}

	// Track already-stored UIDs for this generation so an interrupted newest-first
	// initial sync or UIDVALIDITY reset resumes without re-downloading committed batches.
	existingUIDRows, err := s.store.Queries().ListSyncedUIDsForFolder(ctx, sqlcgen.ListSyncedUIDsForFolderParams{
		WorkspaceID: acct.WorkspaceID,
		FolderID:    folder.ID,
		Uidvalidity: uidValidity,
	})
	if err != nil {
		return res, err
	}
	existingUIDs := make(map[imap.UID]struct{}, len(existingUIDRows))
	for _, u := range existingUIDRows {
		existingUIDs[imap.UID(u)] = struct{}{}
	}

	var (
		uidsToFetch  []imap.UID
		maxServerUID int64
	)
	if selectData.NumMessages > 0 {
		_ = conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
		searchData, err := client.UIDSearch(&imap.SearchCriteria{}, nil).Wait()
		if err != nil {
			return res, fmt.Errorf("uid search %s: %w", folder.ImapName, err)
		}
		allUIDs := searchData.AllUIDs()
		slices.Sort(allUIDs)
		if len(allUIDs) > 0 {
			maxServerUID = int64(allUIDs[len(allUIDs)-1])
		}
		for _, u := range allUIDs {
			if _, already := existingUIDs[u]; already {
				continue
			}
			if uidValidityChanged || lastSyncedUID == 0 || int64(u) > lastSyncedUID {
				uidsToFetch = append(uidsToFetch, u)
			}
		}
		// Fetch newest messages first so recent mail shows in the Inbox immediately.
		slices.Reverse(uidsToFetch)
	}

	bs, err := s.BlobStore()
	if err != nil {
		return res, err
	}

	for start := 0; start < len(uidsToFetch); start += syncBatchSize {
		if start > 0 && time.Since(runStart) >= defaultSyncRunBudget {
			res.hasMore = true
			return res, nil
		}
		if err := ctx.Err(); err != nil {
			return res, err
		}

		end := min(start+syncBatchSize, len(uidsToFetch))
		batchUIDs := uidsToFetch[start:end]

		_ = conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
		cutoff := localCopyCutoff(acct.LocalCopyWindow, s.clock.Now().UTC())
		authCtx := batchAuthContext{
			ctx:         ctx,
			accountID:   acct.ID,
			provider:    acct.Provider,
			imapHost:    acct.ImapHost,
			folderRole:  folder.Role,
		}
		staged, err := s.fetchMessageBatch(client, bs, acct.WorkspaceID, uidValidity, batchUIDs, cutoff, authCtx, false, 0)
		if err != nil {
			return res, err
		}

		if _, err := s.commitMessageBatch(ctx, acct.WorkspaceID, acct.ID, folder.ID, uidValidityChanged, false, false, time.Time{}, staged); err != nil {
			return res, err
		}
		res.progressMade = true
	}

	// A resumed sync skipped the messages an earlier run stored, and the
	// server may have changed or expunged them since. Bring those up to date
	// before the folder's checkpoint moves past them.
	var heldBack bool
	if len(existingUIDs) > 0 {
		var err error
		heldBack, err = s.reconcileStoredMessages(ctx, client, conn, acct, folder, uidValidity, selectData, maxServerUID)
		if err != nil {
			return res, err
		}
		res.heldBack = heldBack
	}

	// All batches succeeded: atomically purge old-generation rows (if UIDVALIDITY changed)
	// and advance uidvalidity + last_synced_uid on the folder.
	highestUID := lastSyncedUID
	if maxServerUID > highestUID {
		highestUID = maxServerUID
	}
	highestModSeq := int64(selectData.HighestModSeq)
	if heldBack {
		// syncAccountMailbox only runs for a new or unset UIDVALIDITY, so 0
		// keeps the checkpoint back and forces a flag pass on the next sync.
		highestModSeq = 0
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var folderChange wsync.Change
	var changed bool
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: acct.WorkspaceID,
			ID:          acct.ID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			return nil
		}
		if err != nil {
			return err
		}
		if uidValidityChanged {
			staleThreads, err := q.ListMailThreadIDsForOldUIDValidity(ctx, sqlcgen.ListMailThreadIDsForOldUIDValidityParams{
				WorkspaceID: acct.WorkspaceID,
				FolderID:    folder.ID,
				Uidvalidity: uidValidity,
			})
			if err != nil {
				return err
			}
			if err := q.DeleteMailMessagesForOldUIDValidity(ctx, sqlcgen.DeleteMailMessagesForOldUIDValidityParams{
				WorkspaceID: acct.WorkspaceID,
				FolderID:    folder.ID,
				Uidvalidity: uidValidity,
			}); err != nil {
				return err
			}
			if err := syncThreadsDraftBumpTx(ctx, q, acct.WorkspaceID, staleThreads); err != nil {
				return err
			}
		}
		if err := q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
			Uidvalidity:   uidValidity,
			HighestModseq: highestModSeq,
			LastSyncedUid: highestUID,
			LastSyncedAt:  nowStr,
			UpdatedAt:     nowStr,
			WorkspaceID:   acct.WorkspaceID,
			ID:            folder.ID,
		}); err != nil {
			return err
		}
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: acct.WorkspaceID,
			ID:          folder.ID,
		}); err != nil {
			return err
		}
		if len(uidsToFetch) > 0 || uidValidityChanged {
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  acct.WorkspaceID,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   folder.ID,
				ParentID:     acct.ID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			folderChange = ch
			changed = true
		}
		return nil
	})
	if err != nil {
		return res, err
	}
	if changed && s.syncSvc != nil {
		s.syncSvc.NotifyChange(folderChange)
	}
	return res, nil
}

// fetchMessageBatch downloads a batch of new messages in two passes. The
// first fetches flags, envelope, structure and headers for every message.
type batchAuthContext struct {
	ctx        context.Context
	accountID  string
	provider   string
	imapHost   string
	folderRole string
}

// fetchMessageBatch downloads headers for uids and bodies inside cutoff.
// The second fetches the full body (BODY.PEEK[], so \Seen is unchanged) only
// for messages received on or after cutoff, the account's local-copy window;
// a zero cutoff means every message. Older messages are stored with their
// headers and download their body when opened. Bodies stay held against
// eviction until commitMessageBatch has registered them.
func (s *Service) fetchMessageBatch(
	client *imapclient.Client,
	bs *BlobStore,
	workspaceID string,
	uidValidity int64,
	uids []imap.UID,
	cutoff time.Time,
	authCtx batchAuthContext,
	fetchModSeq bool,
	fallbackModSeq int64,
) ([]stagedMessage, error) {
	var uidSet imap.UIDSet
	for _, u := range uids {
		uidSet.AddNum(u)
	}

	type fetchedMeta struct {
		uid          imap.UID
		modSeq       int64
		flags        []imap.Flag
		env          *imap.Envelope
		internalDate time.Time
		rfc822Size   int64
		bodyStruct   imap.BodyStructure
		header       []byte
	}
	fetchCmd := client.Fetch(uidSet, &imap.FetchOptions{
		UID:           true,
		ModSeq:        fetchModSeq,
		Flags:         true,
		Envelope:      true,
		InternalDate:  true,
		RFC822Size:    true,
		BodyStructure: &imap.FetchItemBodyStructure{Extended: true},
		BodySection:   []*imap.FetchItemBodySection{{Specifier: imap.PartSpecifierHeader, Peek: true}},
	})
	metas := make([]fetchedMeta, 0, len(uids))
	for {
		msg := fetchCmd.Next()
		if msg == nil {
			break
		}
		var m fetchedMeta
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataUID:
				m.uid = data.UID
			case imapclient.FetchItemDataModSeq:
				m.modSeq = int64(data.ModSeq)
			case imapclient.FetchItemDataFlags:
				m.flags = data.Flags
			case imapclient.FetchItemDataEnvelope:
				m.env = data.Envelope
			case imapclient.FetchItemDataInternalDate:
				m.internalDate = data.Time
			case imapclient.FetchItemDataRFC822Size:
				m.rfc822Size = data.Size
			case imapclient.FetchItemDataBodyStructure:
				m.bodyStruct = data.BodyStructure
			case imapclient.FetchItemDataBodySection:
				if data.Literal != nil {
					b, oversized, err := readCappedFetchLiteral(data.Literal, maxMIMEPartBytes)
					if err != nil {
						_ = client.Close()
						return nil, fmt.Errorf("read fetched message header uid %d: %w", m.uid, err)
					}
					if !oversized {
						m.header = b
					}
				}
			}
		}
		if m.uid != 0 {
			metas = append(metas, m)
		}
	}
	if err := fetchCmd.Close(); err != nil {
		return nil, fmt.Errorf("imap fetch close: %w", err)
	}

	// Second pass: bodies inside the window.
	type fetchedBlob struct {
		meta    BlobMeta
		parsed  ParsedMIME
		auth    TrustedAuthResult
		authObs *authFilterObservation
		release func()
	}
	evalCtx := authCtx.ctx
	if evalCtx == nil {
		evalCtx = context.Background()
	}
	workingFilterState, _ := s.loadAccountAuthFilterState(evalCtx, workspaceID, authCtx.accountID)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	bodies := map[imap.UID]fetchedBlob{}
	releaseAll := func() {
		for _, b := range bodies {
			b.release()
		}
	}
	var wantBody []imap.UID
	headerByUID := make(map[imap.UID][]byte, len(metas))
	for _, m := range metas {
		headerByUID[m.uid] = m.header
		if insideLocalCopyWindow(m.internalDate, cutoff) && m.rfc822Size <= maxBlobDecompressedBytes {
			wantBody = append(wantBody, m.uid)
		}
	}
	if len(wantBody) > 0 {
		_, err := s.fetchBodies(client, wantBody, func(uid imap.UID, raw []byte) error {
			meta, release, err := s.putHeldBlob(bs, workspaceID, raw)
			if err != nil {
				return err
			}
			if prev, ok := bodies[uid]; ok {
				prev.release()
			}
			parsed, _ := ParseMIME(raw)
			auth, obs := s.evaluateMessageAuthHybrid(
				evalCtx,
				authCtx.provider,
				authCtx.imapHost,
				workingFilterState.trustedAuthservID,
				authCtx.folderRole,
				meta.SHA256,
				raw,
				true,
			)
			if obs != nil {
				_, promoted, _ := workingFilterState.applyObservation(*obs, nowStr)
				if promoted && workingFilterState.trustedAuthservID != "" {
					promotedMatcher := AuthservMatcherForAccountWithLearned(authCtx.provider, authCtx.imapHost, workingFilterState.trustedAuthservID)
					reAuth := ParseTrustedAuthResults(raw, promotedMatcher)
					auth = mergeTrustedAuthResults(auth, reAuth)
					// Also re-evaluate earlier messages already fetched in this
					// batch so their auth_dmarc_pass / auth_bimi_selector reflect
					// the newly promoted inbound filter.
					for prevUID, prevBody := range bodies {
						if prevHeader := headerByUID[prevUID]; len(prevHeader) > 0 {
							prevBody.auth = mergeTrustedAuthResults(prevBody.auth, ParseTrustedAuthResults(prevHeader, promotedMatcher))
							bodies[prevUID] = prevBody
						}
					}
				}
			}
			bodies[uid] = fetchedBlob{meta: meta, parsed: parsed, auth: auth, authObs: obs, release: release}
			return nil
		})
		if err != nil {
			// A fetch cut short (by removal, suspension or a dropped
			// connection) leaves no row for the bodies it wrote, so remove
			// their files unless something else now uses them.
			releaseAll()
			for _, b := range bodies {
				_ = s.removeStrayBlob(context.Background(), bs, workspaceID, b.meta.SHA256)
			}
			return nil, err
		}
	}

	headerMatcher := AuthservMatcherForAccountWithLearned(authCtx.provider, authCtx.imapHost, workingFilterState.trustedAuthservID)
	staged := make([]stagedMessage, 0, len(metas))
	for _, m := range metas {
		var (
			blobMeta    BlobMeta
			parsed      ParsedMIME
			auth        TrustedAuthResult
			authObs     *authFilterObservation
			bodyFetched bool
			release     func()
		)
		if b, ok := bodies[m.uid]; ok {
			blobMeta, parsed, auth, authObs, bodyFetched, release = b.meta, b.parsed, b.auth, b.authObs, true, b.release
		} else {
			parsed, _ = ParseMIME(m.header)
			parsed.TextBody, parsed.Snippet = "", ""
			parsed.Attachments, parsed.HasHTML = headersOnlyParts(m.bodyStruct)
			if bodyStructureHasCalendarPart(m.bodyStruct) {
				parsed.HasCalendarInvite = true
			}
			auth = ParseTrustedAuthResults(m.header, headerMatcher)
		}

		flagStrs, isRead, isFlagged, isAnswered, isDraft := flagFields(m.flags)

		receivedTime := m.internalDate.UTC()
		if receivedTime.IsZero() && !parsed.Date.IsZero() {
			receivedTime = parsed.Date.UTC()
		}
		if receivedTime.IsZero() && m.env != nil && !m.env.Date.IsZero() {
			receivedTime = m.env.Date.UTC()
		}
		if receivedTime.IsZero() {
			receivedTime = s.clock.Now().UTC()
		}

		sentTime := parsed.Date.UTC()
		if sentTime.IsZero() && m.env != nil && !m.env.Date.IsZero() {
			sentTime = m.env.Date.UTC()
		}
		var overrideSentAt string
		if !sentTime.IsZero() {
			overrideSentAt = sentTime.Format(time.RFC3339)
		} else if !m.internalDate.IsZero() {
			// Fall back to immutable IMAP INTERNALDATE when Date header is absent,
			// never to s.clock.Now() which would change across re-fetches.
			overrideSentAt = m.internalDate.UTC().Format(time.RFC3339)
		}
		if sentTime.IsZero() {
			sentTime = receivedTime
		}

		sizeBytes := m.rfc822Size
		if sizeBytes <= 0 {
			sizeBytes = blobMeta.RawBytes
		}

		msgModSeq := m.modSeq
		if fetchModSeq && msgModSeq == 0 && fallbackModSeq > 0 {
			msgModSeq = fallbackModSeq
		}
		sm := stagedMessage{
			uid:            int64(m.uid),
			uidValidity:    uidValidity,
			modSeq:         msgModSeq,
			blob:           blobMeta,
			bodyFetched:    bodyFetched,
			release:        release,
			parsed:         parsed,
			auth:           auth,
			authObs:        authObs,
			flags:          flagStrs,
			isRead:         isRead,
			isFlagged:      isFlagged,
			isAnswered:     isAnswered,
			isDraft:        isDraft,
			receivedAt:     db.FormatTime(receivedTime),
			sentAt:         sentTime.Format(time.RFC3339),
			overrideSentAt: overrideSentAt,
			sizeBytes:      sizeBytes,
			bodyStructJSON: encodeBodyStructure(m.bodyStruct),
		}
		if env := m.env; env != nil {
			sm.envelopeFrom = convertIMAPAddresses(env.From)
			sm.envelopeTo = convertIMAPAddresses(env.To)
			sm.envelopeCc = convertIMAPAddresses(env.Cc)
			sm.envelopeBcc = convertIMAPAddresses(env.Bcc)
			sm.envelopeReplyTo = convertIMAPAddresses(env.ReplyTo)
			sm.envelopeSubject = strings.TrimSpace(env.Subject)
			sm.envelopeMsgID = trimAngleBrackets(env.MessageID)
			if len(env.InReplyTo) > 0 {
				sm.envelopeInReply = trimAngleBrackets(env.InReplyTo[0])
			}
		}
		staged = append(staged, sm)
	}
	return staged, nil
}

// releaseStaged lets eviction see the bodies a batch held.
func releaseStaged(batch []stagedMessage) {
	for _, m := range batch {
		if m.release != nil {
			m.release()
		}
	}
}

type stagedArrival struct {
	uid     int64
	arrival NewMailArrival
}

type stagedRuleArrival struct {
	uid       int64
	messageID string
}

type commitBatchResult struct {
	arrivals     []stagedArrival
	ruleEligible []stagedRuleArrival
}

func (s *Service) commitMessageBatch(
	ctx context.Context,
	workspaceID, accountID, folderID string,
	uidValidityChanged bool,
	incrementalSync bool,
	evaluateRules bool,
	arrivalFloor time.Time,
	batch []stagedMessage,
) (commitBatchResult, error) {
	if len(batch) == 0 {
		return commitBatchResult{}, nil
	}
	defer releaseStaged(batch)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var batchChange wsync.Change
	var viewChanges []wsync.Change
	var changed bool
	var skipped bool
	var storedCount int64
	var isDraftsFolder bool
	var arrivals []stagedArrival
	var ruleEligible []stagedRuleArrival
	var ruleRes arrivalRuleResult
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		skipped = false
		changed = false
		storedCount = 0
		isDraftsFolder = false
		arrivals = arrivals[:0]
		ruleEligible = ruleEligible[:0]
		ruleRes = arrivalRuleResult{}
		viewChanges = viewChanges[:0]
		touchedViews := map[string]bool{}
		acct, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && acct.UserStatus != "active") {
			skipped = true
			return nil
		}
		if err != nil {
			return err
		}
		enabledViewRules, err := loadEnabledRulesForViewsTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}
		if !uidValidityChanged {
			folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
				WorkspaceID: workspaceID,
				ID:          folderID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			if folder.Uidvalidity != 0 && folder.Uidvalidity != batch[0].uidValidity {
				return nil
			}
		}

		// Only a Drafts folder can hold Outpost's own appended drafts.
		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: folderID})
		if err != nil {
			return err
		}
		isDrafts := folder.Role == RoleDrafts
		isDraftsFolder = isDrafts
		// rulesEligible is explicitly decoupled from notifyArrivals and
		// IncludeInAllInboxes: automatic Mail Rules run only on genuine
		// incremental sync arrivals into RoleInbox (never initial sync,
		// UIDVALIDITY resync, or remote search), regardless of whether the
		// account participates in All Inboxes, whether the message is already
		// \Seen, or whether its date predates arrivalFloorSkew.
		// Gating on evaluateRules avoids extra arrival lookups when the
		// account has no enabled rules.
		rulesBatchEligible := incrementalSync && evaluateRules && !uidValidityChanged && folder.Role == RoleInbox
		notifyBatchEligible := incrementalSync && !uidValidityChanged && folder.Role == RoleInbox && acct.IncludeInAllInboxes
		var authObservations []authFilterObservation
		for _, m := range batch {
			if m.authObs != nil {
				authObservations = append(authObservations, *m.authObs)
			}
		}
		trustedAuthserv, filterPromoted, filterDemoted, err := s.recordAuthFilterObservationsTx(ctx, q, workspaceID, accountID, authObservations)
		if err != nil {
			return err
		}
		if trustedAuthserv == "" && len(authObservations) == 0 {
			if frow, ferr := q.GetMailAccountAuthFilter(ctx, sqlcgen.GetMailAccountAuthFilterParams{
				WorkspaceID:   workspaceID,
				MailAccountID: accountID,
			}); ferr == nil {
				trustedAuthserv = frow.TrustedAuthservID
			}
		}
		if filterPromoted || filterDemoted {
			if ach, aerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_account",
				ResourceID:   acct.ID,
				Op:           wsync.OpUpsert,
				ETag:         mailAccountETag(acct.ID, acct.Version),
			}); aerr != nil {
				return aerr
			} else {
				viewChanges = append(viewChanges, ach)
			}
		}
		autoApplyFolderEligible := incrementalSync && !uidValidityChanged && isAutoApplyEligibleFolderRole(folder.Role) && (!AuthservMatcherForAccountWithLearned(acct.Provider, acct.ImapHost, trustedAuthserv).IsEmpty() || s.dkimDNSVerificationEnabled())
		autoApplyPrefChecked := false
		autoApplyPrefEnabled := false
		var ownAddrs map[string]bool
		var seenNotifyInBatch map[string]bool
		var seenAutoApply map[string]bool
		if rulesBatchEligible || notifyBatchEligible {
			ownAddrs, err = ownAddressesTx(ctx, q, workspaceID, acct.Email)
			if err != nil {
				return err
			}
		}
		if notifyBatchEligible {
			seenNotifyInBatch = make(map[string]bool, len(batch))
		}
		if autoApplyFolderEligible {
			seenAutoApply = make(map[string]bool, len(batch))
		}
		moving, err := pendingMoveSourcesTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}

		stored := make([]string, 0, len(batch))
		for _, m := range batch {
			if moving[pendingMoveSource{folderID, int64(m.uidValidity), int64(m.uid)}] {
				continue // On its way out; the job settles where it lands.
			}
			// One sent message, two copies in Sent (the provider's and ours): keep the first.
			dupID := firstNonEmpty(m.parsed.MessageID, m.envelopeMsgID)
			if dupID != "" && !uidValidityChanged {
				if dup, err := q.SentFolderHasMessageID(ctx, sqlcgen.SentFolderHasMessageIDParams{WorkspaceID: workspaceID, FolderID: folderID, MessageIDHeader: dupID, Uidvalidity: m.uidValidity, Uid: m.uid}); err != nil || dup {
					if err != nil {
						return err
					}
					continue
				}
			}
			// Do not import Outpost's own appended draft copy back as a second
			// draft message.
			if isDrafts {
				owned, err := q.DraftsFolderMessageOwned(ctx, sqlcgen.DraftsFolderMessageOwnedParams{
					WorkspaceID:     workspaceID,
					FolderID:        folderID,
					Uidvalidity:     m.uidValidity,
					Uid:             m.uid,
					MessageIDHeader: dupID,
				})
				if err != nil {
					return err
				}
				if owned {
					continue
				}
			}
			if m.bodyFetched && m.blob.SHA256 != "" {
				if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
					WorkspaceID:     workspaceID,
					Sha256:          m.blob.SHA256,
					RawBytes:        m.blob.RawBytes,
					CompressedBytes: m.blob.CompressedBytes,
					Pinned:          0,
					LastAccessedAt:  nowStr,
					CreatedAt:       nowStr,
				}); err != nil {
					return err
				}
			}

			msgIDHeader := firstNonEmpty(m.parsed.MessageID, m.envelopeMsgID)
			inReplyTo := firstNonEmpty(m.parsed.InReplyTo, m.envelopeInReply)

			var stableID, threadID, preservedPinnedAt string
			if uidValidityChanged && msgIDHeader != "" {
				var foundID string
				var findErr error
				if m.blob.SHA256 != "" {
					foundID, findErr = q.FindMailMessageIDByMatch(ctx, sqlcgen.FindMailMessageIDByMatchParams{
						WorkspaceID:     workspaceID,
						MailAccountID:   accountID,
						FolderID:        folderID,
						MessageIDHeader: msgIDHeader,
						RawBlobSha256:   m.blob.SHA256,
						Uidvalidity:     m.uidValidity,
					})
					if errors.Is(findErr, sql.ErrNoRows) {
						// The old row may have only its headers (outside the
						// local-copy window), so it has no body to match.
						foundID, findErr = q.FindMailMessageIDByHeaderMatch(ctx, sqlcgen.FindMailMessageIDByHeaderMatchParams{
							WorkspaceID:     workspaceID,
							MailAccountID:   accountID,
							FolderID:        folderID,
							MessageIDHeader: msgIDHeader,
							SizeBytes:       m.sizeBytes,
							Uidvalidity:     m.uidValidity,
							OnlyHeadersOnly: 1,
						})
					}
				} else {
					// Headers only (outside the local-copy window): match on
					// Message-ID and size instead of the body.
					foundID, findErr = q.FindMailMessageIDByHeaderMatch(ctx, sqlcgen.FindMailMessageIDByHeaderMatchParams{
						WorkspaceID:     workspaceID,
						MailAccountID:   accountID,
						FolderID:        folderID,
						MessageIDHeader: msgIDHeader,
						SizeBytes:       m.sizeBytes,
						Uidvalidity:     m.uidValidity,
					})
				}
				if findErr == nil && foundID != "" {
					// The new row in the same folder keeps the old one's
					// conversation and Workspace-local pin across a UIDVALIDITY reset.
					oldMsg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
						WorkspaceID: workspaceID, ID: foundID,
					})
					if err != nil && !errors.Is(err, sql.ErrNoRows) {
						return err
					}
					if err == nil {
						threadID = oldMsg.ThreadID
						preservedPinnedAt = oldMsg.PinnedAt
					}
					// Remove the old-UIDVALIDITY row in this transaction so the
					// new (folder_id, uidvalidity, uid) row reuses the stable msg_ ID
					// without colliding on PRIMARY KEY(id).
					if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{
						WorkspaceID: workspaceID,
						ID:          foundID,
					}); err != nil {
						return err
					}
					stableID = foundID
				}
			}
			if stableID == "" {
				var err error
				stableID, err = id.New(id.PrefixMessage)
				if err != nil {
					return err
				}
			}

			fromList := pickAddresses(m.parsed.From, m.envelopeFrom)
			toList := pickAddresses(m.parsed.To, m.envelopeTo)
			ccList := pickAddresses(m.parsed.Cc, m.envelopeCc)
			bccList := pickAddresses(m.parsed.Bcc, m.envelopeBcc)
			replyToList := pickAddresses(m.parsed.ReplyTo, m.envelopeReplyTo)
			subject := firstNonEmpty(m.parsed.Subject, m.envelopeSubject)

			var fromName, fromAddr string
			if len(fromList) > 0 {
				fromName = fromList[0].Name
				fromAddr = fromList[0].Address
			}

			refs := m.parsed.References
			if refs == nil {
				refs = []string{}
			}
			atts := m.parsed.Attachments
			if atts == nil {
				atts = []MailAttachmentMeta{}
			}
			flags := m.flags
			if flags == nil {
				flags = []string{}
			}

			isRuleEligible := false
			isNewArrival := false
			autoApplyCandidate := false
			notifyCandidate := notifyBatchEligible && !m.isRead && !m.isDraft && !isOwnSender(fromAddr, ownAddrs) && !isOlderThanArrivalFloor(m.receivedAt, arrivalFloor)
			ruleCandidate := rulesBatchEligible && !m.isDraft && !isOwnSender(fromAddr, ownAddrs)
			wantAutoApplyCheck := autoApplyFolderEligible && !m.isDraft && m.auth.SenderVerified && !isOlderThanArrivalFloor(m.receivedAt, arrivalFloor) && mayHaveCalendarPartFields(atts, m.bodyStructJSON)
			if wantAutoApplyCheck {
				if !autoApplyPrefChecked {
					autoApplyPrefEnabled, err = s.calendarAutoApplyEnabledTx(ctx, q, workspaceID)
					if err != nil {
						return err
					}
					autoApplyPrefChecked = true
				}
				if !autoApplyPrefEnabled {
					wantAutoApplyCheck = false
				}
			}
			dedupeKey := arrivalDedupeKey(msgIDHeader, m.blob.SHA256)
			needNotify := notifyCandidate && (dedupeKey == "" || !seenNotifyInBatch[dedupeKey])
			needAutoApply := wantAutoApplyCheck && (dedupeKey == "" || !seenAutoApply[dedupeKey])
			if ruleCandidate || needNotify || needAutoApply {
				hasPriorBlobRef := false
				if msgIDHeader == "" && m.bodyFetched && m.blob.SHA256 != "" {
					refs, rerr := q.CountMailBlobReferences(ctx, sqlcgen.CountMailBlobReferencesParams{
						WorkspaceID: workspaceID,
						Sha256:      m.blob.SHA256,
					})
					if rerr != nil {
						return rerr
					}
					hasPriorBlobRef = refs > 0
				}
				alreadyKnown, aerr := messageAlreadyInAccountTx(ctx, q, workspaceID, accountID, acct.Provider, msgIDHeader, stableID, hasPriorBlobRef)
				if aerr != nil {
					return aerr
				}
				if !alreadyKnown {
					if ruleCandidate {
						isRuleEligible = true
					}
					if needNotify {
						isNewArrival = true
						if dedupeKey != "" {
							seenNotifyInBatch[dedupeKey] = true
						}
					}
					if needAutoApply {
						autoApplyCandidate = true
						if dedupeKey != "" {
							seenAutoApply[dedupeKey] = true
						}
					}
				}
			}

			viewOverrideKey := ComputeViewOverrideKey(msgIDHeader, fromAddr, toList, m.overrideSentAt, subject, inReplyTo)
			purchaseRes := ClassifyPurchase(PurchaseClassificationInput{
				FromAddress:       fromAddr,
				Subject:           subject,
				TextBody:          m.parsed.TextBody,
				ListID:            m.parsed.ListID,
				ListUnsubscribe:   m.parsed.ListUnsubscribe,
				Attachments:       atts,
				BodyStructureJSON: m.bodyStructJSON,
				Schema:            m.parsed.PurchaseSchema,
			})
			row, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
				ID:                    stableID,
				WorkspaceID:           workspaceID,
				MailAccountID:         accountID,
				FolderID:              folderID,
				Uidvalidity:           m.uidValidity,
				Uid:                   m.uid,
				ThreadID:              threadID,
				MessageIDHeader:       msgIDHeader,
				InReplyTo:             inReplyTo,
				ReferencesJson:        mustMarshalJSON(refs),
				Subject:               subject,
				FromName:              fromName,
				FromAddress:           fromAddr,
				FromJson:              mustMarshalJSON(fromList),
				ToJson:                mustMarshalJSON(toList),
				CcJson:                mustMarshalJSON(ccList),
				BccJson:               mustMarshalJSON(bccList),
				ReplyToJson:           mustMarshalJSON(replyToList),
				SentAt:                m.sentAt,
				ReceivedAt:            m.receivedAt,
				SizeBytes:             m.sizeBytes,
				FlagsJson:             mustMarshalJSON(flags),
				IsRead:                boolToInt64(m.isRead),
				IsFlagged:             boolToInt64(m.isFlagged),
				IsAnswered:            boolToInt64(m.isAnswered),
				IsDraft:               boolToInt64(m.isDraft),
				HasAttachments:        boolToInt64(len(atts) > 0),
				BodyStructureJson:     m.bodyStructJSON,
				AttachmentsJson:       mustMarshalJSON(atts),
				Snippet:               m.parsed.Snippet,
				TextBody:              m.parsed.TextBody,
				HasHtml:               boolToInt64(m.parsed.HasHTML),
				RawBlobSha256:         m.blob.SHA256,
				BodyFetched:           boolToInt64(m.bodyFetched),
				AuthDmarcPass:         boolToInt64(m.auth.DMARCPass),
				AuthBimiSelector:      m.auth.BIMISelector,
				AuthSenderVerified:    boolToInt64(m.auth.SenderVerified),
				ListID:                m.parsed.ListID,
				ListUnsubscribe:       m.parsed.ListUnsubscribe,
				ListUnsubscribePost:   m.parsed.ListUnsubscribePost,
				ListUnsubscribeDkimOk: boolToInt64(m.auth.ListUnsubscribeDKIMOK),
				ListKey:               DeriveListKey(m.parsed.ListID, m.parsed.ListUnsubscribe, fromAddr),
				AutoSubmittedKind:     normalizeAutoSubmittedKind(m.parsed.AutoSubmittedKind),
				HasCalendarInvite:     boolToInt64(m.parsed.HasCalendarInvite),
				ViewOverrideKey:       viewOverrideKey,
				PurchaseBaseScore:     int64(purchaseRes.PurchaseBaseScore),
				ShippingBaseScore:     int64(purchaseRes.ShippingBaseScore),
				PurchaseKind:          purchaseRes.PurchaseKind,
				CreatedAt:             nowStr,
				UpdatedAt:             nowStr,
			})
			if err != nil {
				return err
			}
			if !isRuleViewExcludedFolderRole(folder.Role) && row.IsDraft == 0 {
				changedViews, err := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, row, folder.Role, enabledViewRules, nowStr)
				if err != nil {
					return err
				}
				for _, vid := range changedViews {
					touchedViews[vid] = true
				}
			}
			if m.modSeq > 0 {
				if err := q.SetMailMessageModseq(ctx, sqlcgen.SetMailMessageModseqParams{
					Modseq:      m.modSeq,
					WorkspaceID: workspaceID,
					ID:          row.ID,
					FolderID:    folderID,
					Uidvalidity: m.uidValidity,
					Uid:         m.uid,
				}); err != nil {
					return err
				}
			}
			if preservedPinnedAt != "" {
				row, err = q.UpdateMailMessagePinnedAt(ctx, sqlcgen.UpdateMailMessagePinnedAtParams{
					PinnedAt:    preservedPinnedAt,
					UpdatedAt:   nowStr,
					WorkspaceID: workspaceID,
					ID:          row.ID,
				})
				if err != nil {
					return err
				}
			}
			if m.bodyFetched {
				if err := s.onMessageBodyStoredTx(ctx, q, workspaceID, row.ID, m.parsed); err != nil {
					return err
				}
			}
			if row.ID == stableID && row.Version == 1 {
				if isRuleEligible {
					ruleEligible = append(ruleEligible, stagedRuleArrival{
						uid:       m.uid,
						messageID: row.ID,
					})
				}
				if isNewArrival {
					arrivals = append(arrivals, stagedArrival{
						uid: m.uid,
						arrival: NewMailArrival{
							WorkspaceID: workspaceID,
							AccountID:   accountID,
							FolderID:    folderID,
							MessageID:   row.ID,
							FromAddress: fromAddr,
							Subject:     subject,
						},
					})
				}
			}
			if autoApplyCandidate && row.ID == stableID && row.Version == 1 && mayHaveCalendarPart(row) {
				if err := s.enqueueAutoApplyCalendarInviteTx(ctx, q, workspaceID, row.ID); err != nil {
					return err
				}
			}
			stored = append(stored, row.ID)
		}
		if err := s.threadMessagesTx(ctx, q, workspaceID, accountID, stored); err != nil {
			return err
		}
		if folder.Role == RoleSent {
			if err := s.linkSentFollowUpsTx(ctx, q, workspaceID, accountID, stored, nowStr); err != nil {
				return err
			}
		}
		if err := s.wakeEarlyTx(ctx, q, workspaceID, folder.Role, stored, nowStr); err != nil {
			return err
		}
		if err := s.cancelFollowUpsOnIncomingMessagesTx(ctx, q, workspaceID, accountID, folder.Role, stored, nowStr); err != nil {
			return err
		}

		if len(ruleEligible) > 0 {
			sortedEligible := slices.Clone(ruleEligible)
			slices.SortFunc(sortedEligible, func(a, b stagedRuleArrival) int {
				switch {
				case a.uid < b.uid:
					return -1
				case a.uid > b.uid:
					return 1
				default:
					return strings.Compare(a.messageID, b.messageID)
				}
			})
			msgIDs := make([]string, len(sortedEligible))
			for i, r := range sortedEligible {
				msgIDs[i] = r.messageID
			}
			var rerr error
			ruleRes, rerr = s.executeArrivalRulesSavepoint(ctx, workspaceID, msgIDs)
			if rerr != nil {
				return rerr
			}
		}

		if ruleRes.touched[accountID][folderID] && ruleRes.lastChange.Seq != 0 {
			batchChange = ruleRes.lastChange
		} else {
			if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          folderID,
			}); err != nil {
				return err
			}
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   folderID,
				ParentID:     accountID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			batchChange = ch
		}
		for _, vid := range sortedKeys(touchedViews) {
			vch, verr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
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
		changed = true
		storedCount = int64(len(stored))
		return nil
	})
	if err != nil || skipped {
		// Nothing committed (the account or its User is gone, or the write
		// failed): remove the bodies this batch wrote unless something else
		// uses them. A held body goes when the deferred release runs.
		if bs, berr := s.BlobStore(); berr == nil {
			for _, m := range batch {
				if m.bodyFetched && m.blob.SHA256 != "" {
					_ = s.removeStrayBlob(context.WithoutCancel(ctx), bs, workspaceID, m.blob.SHA256)
				}
			}
		}
		return commitBatchResult{}, err
	}
	var out commitBatchResult
	if changed {
		if storedCount > 0 {
			s.recordSyncActivity(storedCount, 0)
		}
		if len(ruleRes.touched) > 0 {
			s.publishTouchedCounts(ctx, workspaceID, ruleRes.touched)
		}
		if s.syncSvc != nil {
			if batchChange.Seq != 0 {
				s.syncSvc.NotifyChange(batchChange)
			}
			for _, vch := range viewChanges {
				s.syncSvc.NotifyChange(vch)
			}
		}
		if storedCount > 0 && !isDraftsFolder {
			s.wakeEmbeddingsDirtyWorker(ctx)
		}
	}
	releaseStaged(batch)
	s.enforceCacheLimitLogged(ctx, workspaceID)
	if !changed {
		return commitBatchResult{}, nil
	}
	if len(arrivals) > 0 {
		filtered := make([]stagedArrival, 0, len(arrivals))
		for _, a := range arrivals {
			if ruleRes.suppressed[a.arrival.MessageID] {
				continue
			}
			if movedTo, ok := ruleRes.movedFolder[a.arrival.MessageID]; ok {
				a.arrival.FolderID = movedTo
			}
			filtered = append(filtered, a)
		}
		out.arrivals = filtered
	}
	out.ruleEligible = ruleEligible
	return out, nil
}

func (s *Service) lockMessageFlagSync(messageID string) func() {
	val, _ := s.flagSyncLocks.LoadOrStore(messageID, &sync.Mutex{})
	mu := val.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func (s *Service) recordAccountSyncFailure(ctx context.Context, workspaceID, accountID, accountState, sseState, detail string) {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	recorded := false
	_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			return nil
		}
		if err != nil {
			return err
		}
		if err := q.UpdateMailAccountSyncResult(ctx, sqlcgen.UpdateMailAccountSyncResultParams{
			State:        accountState,
			LastError:    detail,
			LastSyncedAt: "",
			UpdatedAt:    nowStr,
			WorkspaceID:  workspaceID,
			ID:           accountID,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailAccountSyncAttempt(ctx, sqlcgen.UpsertMailAccountSyncAttemptParams{
			MailAccountID: accountID,
			WorkspaceID:   workspaceID,
			LastAttemptAt: nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		recorded = true
		return nil
	})
	if recorded && s.sse != nil {
		s.sse.PublishSyncStatus(workspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: accountID,
			State:        sseState,
			Detail:       detail,
		})
	}
}

type bodyStructureNode struct {
	Type        string              `json:"type"`
	Subtype     string              `json:"subtype"`
	Params      map[string]string   `json:"params,omitempty"`
	Encoding    string              `json:"encoding,omitempty"`
	Size        uint32              `json:"size,omitempty"`
	Disposition string              `json:"disposition,omitempty"`
	Filename    string              `json:"filename,omitempty"`
	Children    []bodyStructureNode `json:"children,omitempty"`
}

func encodeBodyStructure(bs imap.BodyStructure) string {
	if bs == nil {
		return "{}"
	}
	node := buildBodyStructureNode(bs)
	b, err := json.Marshal(node)
	if err != nil {
		return "{}"
	}
	return string(b)
}

// bodyStructurePartFilename extracts the attachment filename from an IMAP
// BODYSTRUCTURE single part, checking Content-Disposition filename parameters
// case-insensitively (including RFC 2231 filename*) before falling back to
// Content-Type name parameters.
func bodyStructurePartFilename(v *imap.BodyStructureSinglePart) string {
	if v == nil {
		return ""
	}
	if fn := strings.TrimSpace(v.Filename()); fn != "" {
		return fn
	}
	if disp := v.Disposition(); disp != nil && len(disp.Params) > 0 {
		for k, val := range disp.Params {
			if strings.EqualFold(k, "filename") && strings.TrimSpace(val) != "" {
				return strings.TrimSpace(val)
			}
		}
		for k, val := range disp.Params {
			if strings.EqualFold(k, "filename*") && strings.TrimSpace(val) != "" {
				return strings.TrimSpace(val)
			}
		}
	}
	for k, val := range v.Params {
		if (strings.EqualFold(k, "name") || strings.EqualFold(k, "filename")) && strings.TrimSpace(val) != "" {
			return strings.TrimSpace(val)
		}
	}
	return ""
}

func buildBodyStructureNode(bs imap.BodyStructure) bodyStructureNode {
	switch v := bs.(type) {
	case *imap.BodyStructureSinglePart:
		node := bodyStructureNode{
			Type:     strings.ToLower(v.Type),
			Subtype:  strings.ToLower(v.Subtype),
			Params:   v.Params,
			Encoding: v.Encoding,
			Size:     v.Size,
			Filename: bodyStructurePartFilename(v),
		}
		if disp := v.Disposition(); disp != nil {
			node.Disposition = strings.ToLower(disp.Value)
		}
		return node
	case *imap.BodyStructureMultiPart:
		children := make([]bodyStructureNode, 0, len(v.Children))
		for _, ch := range v.Children {
			children = append(children, buildBodyStructureNode(ch))
		}
		return bodyStructureNode{
			Type:     "multipart",
			Subtype:  strings.ToLower(v.Subtype),
			Children: children,
		}
	default:
		return bodyStructureNode{}
	}
}

func convertIMAPAddresses(addrs []imap.Address) []MailAddress {
	if len(addrs) == 0 {
		return nil
	}
	out := make([]MailAddress, 0, len(addrs))
	for _, a := range addrs {
		email := a.Addr()
		name := strings.TrimSpace(a.Name)
		if email == "" && name == "" {
			continue
		}
		out = append(out, MailAddress{Name: name, Address: email})
	}
	return out
}

func pickAddresses(primary, fallback []MailAddress) []MailAddress {
	if len(primary) > 0 {
		return primary
	}
	if len(fallback) > 0 {
		return fallback
	}
	return []MailAddress{}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func mustMarshalJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "[]"
	}
	return string(b)
}
