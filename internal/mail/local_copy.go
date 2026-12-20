package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Local-copy windows: how far back an account's message bodies are
// downloaded ahead of time. Older messages keep their headers and download
// their body when opened.
const (
	LocalCopyWindow30Days = "30d"
	LocalCopyWindow90Days = "90d"
	LocalCopyWindow1Year  = "1y"
	LocalCopyWindowAll    = "all"
)

// prefetchPageSize is how many missing bodies one sync run looks for after
// it has synced the account's folders.
const prefetchPageSize = 200

// ErrMessageBodyUnavailable is returned when a message's body is not stored
// and the mail server could not supply it.
var ErrMessageBodyUnavailable = errors.New("Could not download this message from the mail server. Try again in a moment.")

func validLocalCopyWindow(w string) bool {
	switch w {
	case LocalCopyWindow30Days, LocalCopyWindow90Days, LocalCopyWindow1Year, LocalCopyWindowAll:
		return true
	}
	return false
}

// localCopyCutoff is the oldest INTERNALDATE whose body is prefetched. The
// zero time means every message.
func localCopyCutoff(window string, now time.Time) time.Time {
	switch window {
	case LocalCopyWindowAll:
		return time.Time{}
	case LocalCopyWindow30Days:
		return now.AddDate(0, 0, -30)
	case LocalCopyWindow1Year:
		return now.AddDate(-1, 0, 0)
	default:
		return now.AddDate(0, 0, -90)
	}
}

// insideLocalCopyWindow reports whether a message received at receivedAt
// gets its body prefetched.
func insideLocalCopyWindow(receivedAt, cutoff time.Time) bool {
	return cutoff.IsZero() || receivedAt.IsZero() || !receivedAt.Before(cutoff)
}

// onMessageBodyStoredTx runs inside the transaction that stores a message's
// body, whether it was prefetched by sync or downloaded when opened. Both
// mail_fts and the gated embedding_dirty_items triggers run in this same
// transaction (ADR-0010).
func (s *Service) onMessageBodyStoredTx(_ context.Context, _ *sqlcgen.Queries, _, _ string, _ ParsedMIME) error {
	return nil
}

// leafSummary describes one leaf of a BODYSTRUCTURE in the order ParseMIME
// reads MIME parts, so its index is the same part_id ParseMIME assigns.
func bodyStructureLeaves(bs imap.BodyStructure) []*imap.BodyStructureSinglePart {
	var out []*imap.BodyStructureSinglePart
	var walk func(imap.BodyStructure)
	walk = func(n imap.BodyStructure) {
		switch v := n.(type) {
		case *imap.BodyStructureMultiPart:
			for _, child := range v.Children {
				walk(child)
			}
		case *imap.BodyStructureSinglePart:
			out = append(out, v)
		}
	}
	if bs != nil {
		walk(bs)
	}
	return out
}

// headersOnlyParts fills in what ParseMIME would report about a message's
// parts from its BODYSTRUCTURE, for a message whose body was not
// downloaded: the attachment list (with the same part IDs) and whether it
// has an HTML body. Attachment sizes are estimated from the encoded size.
func headersOnlyParts(bs imap.BodyStructure) (attachments []MailAttachmentMeta, hasHTML bool) {
	for i, leaf := range bodyStructureLeaves(bs) {
		ct := leaf.MediaType()
		disp := ""
		if d := leaf.Disposition(); d != nil {
			disp = strings.ToLower(d.Value)
		}
		isText := strings.HasPrefix(ct, "text/")
		if isText && disp != "attachment" {
			if ct == "text/html" {
				hasHTML = true
			}
			continue
		}
		size := int64(leaf.Size)
		if strings.EqualFold(leaf.Encoding, "base64") {
			size = size * 3 / 4
		}
		attID, _ := id.New(id.PrefixMailAttachment)
		attachments = append(attachments, MailAttachmentMeta{
			ID:          attID,
			PartID:      strconv.Itoa(i + 1),
			Filename:    bodyStructurePartFilename(leaf),
			ContentType: ct,
			SizeBytes:   size,
			ContentID:   trimAngleBrackets(leaf.ID),
			Inline:      disp == "inline",
		})
	}
	return attachments, hasHTML
}

// EnsureMessageBody makes sure a message's raw body is in the blob store,
// downloading it from the IMAP server (BODY.PEEK[], so \Seen is unchanged)
// when it was never prefetched or was evicted. It returns the message row as
// it stands after the download. Later tickets (attachment preview,
// invitations, Drive) call it, or messageRow, before reading a body; a
// caller that reads the blob afterwards uses ensureMessageBodyHeld, so the
// blob cannot be evicted in between.
func (s *Service) EnsureMessageBody(ctx context.Context, workspaceID, messageID string) (sqlcgen.MailMessage, error) {
	row, release, err := s.ensureMessageBodyHeld(ctx, workspaceID, messageID)
	if err != nil {
		return sqlcgen.MailMessage{}, err
	}
	release()
	return row, nil
}

// ensureMessageBodyHeld is EnsureMessageBody that also holds the body's blob
// against eviction until the returned release runs.
func (s *Service) ensureMessageBodyHeld(ctx context.Context, workspaceID, messageID string) (sqlcgen.MailMessage, func(), error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return sqlcgen.MailMessage{}, nil, ErrMessageNotFound
	}
	row, release, err := s.holdStoredBody(ctx, workspaceID, messageID)
	if err != nil || release != nil {
		return row, release, err
	}
	unlock := s.lockMessageBody(messageID)
	defer unlock()
	// Another request may have downloaded it while this one waited.
	row, release, err = s.holdStoredBody(ctx, workspaceID, messageID)
	if err != nil || release != nil {
		return row, release, err
	}
	done, err := s.downloadMessageBody(ctx, row)
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	// done still holds the downloaded blob, so the row's blob is on disk.
	row, release, err = s.holdStoredBody(ctx, workspaceID, messageID)
	done()
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	if release == nil {
		// Replaced by a new UIDVALIDITY while it downloaded.
		return sqlcgen.MailMessage{}, nil, ErrMessageBodyUnavailable
	}
	return row, release, nil
}

// holdStoredBody loads a message and, when its body blob is on disk, holds
// the blob and returns its release. A nil release means the body has to be
// downloaded.
func (s *Service) holdStoredBody(ctx context.Context, workspaceID, messageID string) (sqlcgen.MailMessage, func(), error) {
	row, ok, err := s.messageBodyStored(ctx, workspaceID, messageID)
	if err != nil || !ok {
		return row, nil, err
	}
	bs, err := s.BlobStore()
	if err != nil {
		return sqlcgen.MailMessage{}, nil, err
	}
	release := s.holdBlob(workspaceID, row.RawBlobSha256)
	// Eviction may have removed it between the check and the hold.
	if !bs.Has(workspaceID, row.RawBlobSha256) {
		release()
		return row, nil, nil
	}
	if row.ArchivedText != 0 {
		// Any on-demand body read (opening a message, rendering HTML/parts,
		// downloading attachments, or viewing invitations) upgrades a message
		// whose raw blob is already cached on disk out of archived_text so
		// turning search_all_mail off keeps it intact.
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.ClearMailMessageArchivedText(ctx, sqlcgen.ClearMailMessageArchivedTextParams{
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          messageID,
			})
			return err
		}); err != nil {
			release()
			return sqlcgen.MailMessage{}, nil, err
		}
		row.ArchivedText = 0
	}
	return row, release, nil
}

// messageBodyStored loads a message and reports whether its body blob is on
// disk.
func (s *Service) messageBodyStored(ctx context.Context, workspaceID, messageID string) (sqlcgen.MailMessage, bool, error) {
	row, err := s.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
		WorkspaceID: workspaceID,
		ID:          messageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailMessage{}, false, ErrMessageNotFound
	}
	if err != nil {
		return sqlcgen.MailMessage{}, false, err
	}
	if row.BodyFetched == 0 || row.RawBlobSha256 == "" {
		return row, false, nil
	}
	bs, err := s.BlobStore()
	if err != nil {
		return sqlcgen.MailMessage{}, false, err
	}
	return row, bs.Has(workspaceID, row.RawBlobSha256), nil
}

// downloadMessageBody opens the account's command connection, EXAMINEs the message's
// folder read-only and stores the body. The returned done keeps the stored
// blob from eviction until it runs, then trims the cache.
func (s *Service) downloadMessageBody(ctx context.Context, row sqlcgen.MailMessage) (done func(), err error) {
	acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.MailAccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrMessageNotFound
	}
	if err != nil {
		return nil, err
	}
	if acct.UserStatus != "active" || acct.Protocol != protocolIMAP {
		return nil, ErrMessageBodyUnavailable
	}
	if acct.CredentialCipher == "" || acct.State == accountStatePaused {
		return nil, ErrMailAuthFailed
	}
	folder, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.FolderID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrMessageNotFound
	}
	if err != nil {
		return nil, err
	}
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return nil, err
	}
	// Wait behind sync and flag write-back for the account's one command
	// connection.
	ctx, releaseSlot, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return nil, err
	}
	defer releaseSlot()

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
		s.logger.Warn("mail body download could not connect", "account_id", acct.ID, "error", err)
		return nil, ErrMessageBodyUnavailable
	}
	defer func() { _ = client.Close() }()
	stopWatch := cancelConnOnDone(ctx, conn)
	defer stopWatch()

	_ = conn.SetDeadline(time.Now().Add(defaultIMAPConnectTimeout))
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		classified := s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
		if errors.Is(classified, ErrMailAuthFailed) {
			return nil, ErrMailAuthFailed
		}
		s.logger.Warn("mail body download could not sign in", "account_id", acct.ID, "error", classified)
		return nil, ErrMessageBodyUnavailable
	}
	_ = conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
	sel, err := client.Select(folder.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		s.logger.Warn("mail body download could not open folder", "folder_id", folder.ID, "error", err)
		return nil, ErrMessageBodyUnavailable
	}
	if int64(sel.UIDValidity) != row.Uidvalidity {
		// The folder was renumbered; the next sync replaces this row.
		return nil, ErrMessageBodyUnavailable
	}
	var dones []func()
	finish := func() {
		for _, d := range dones {
			d()
		}
	}
	bodies, err := s.fetchBodies(client, []imap.UID{imap.UID(row.Uid)}, func(uid imap.UID, raw []byte) error {
		d, err := s.storeFetchedBodies(ctx, acct.WorkspaceID, acct.ID, folder.ID, []fetchedBody{{
			messageID: row.ID, uidValidity: row.Uidvalidity, uid: row.Uid, raw: raw,
		}})
		if d != nil {
			dones = append(dones, d)
		}
		return err
	})
	logoutAndCloseIMAP(client, conn, 5*time.Second)
	if err != nil {
		finish()
		s.logger.Warn("mail body download failed", "message_id", row.ID, "error", err)
		return nil, ErrMessageBodyUnavailable
	}
	if bodies == 0 {
		// Expunged on the server since the last sync.
		return nil, ErrMessageBodyUnavailable
	}
	return finish, nil
}

// fetchBodies UID FETCHes BODY.PEEK[] for uids and hands each body to store
// as it arrives, so only one message is in memory at a time. A message over
// the blob size cap is skipped. It returns how many bodies were stored.
func (s *Service) fetchBodies(client *imapclient.Client, uids []imap.UID, store func(uid imap.UID, raw []byte) error) (int, error) {
	var uidSet imap.UIDSet
	for _, u := range uids {
		uidSet.AddNum(u)
	}
	cmd := client.Fetch(uidSet, &imap.FetchOptions{
		UID:         true,
		BodySection: []*imap.FetchItemBodySection{{Peek: true}},
	})
	stored := 0
	for {
		msg := cmd.Next()
		if msg == nil {
			break
		}
		var (
			uid imap.UID
			raw []byte
			ok  bool
		)
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataUID:
				uid = data.UID
			case imapclient.FetchItemDataBodySection:
				if data.Literal == nil {
					continue
				}
				b, oversized, err := readCappedFetchLiteral(data.Literal, maxBlobDecompressedBytes)
				if err != nil {
					_ = client.Close()
					return stored, fmt.Errorf("read fetched message body: %w", err)
				}
				if oversized {
					continue
				}
				raw, ok = b, true
			}
		}
		if uid == 0 || !ok {
			continue
		}
		if err := store(uid, raw); err != nil {
			_ = cmd.Close()
			return stored, err
		}
		stored++
	}
	if err := cmd.Close(); err != nil {
		return stored, fmt.Errorf("imap fetch close: %w", err)
	}
	return stored, nil
}

// fetchedBody is a downloaded body for a message already stored with its
// headers only.
type fetchedBody struct {
	messageID   string
	uidValidity int64
	uid         int64
	raw         []byte
}

// storeFetchedBodies writes bodies to the blob store and onto their
// messages in one transaction. The blobs stay held until the returned done
// runs, which then trims the cache; on error it is nil and nothing is held.
func (s *Service) storeFetchedBodies(ctx context.Context, workspaceID, accountID, folderID string, bodies []fetchedBody) (done func(), err error) {
	release, err := s.storeFetchedBodiesHeld(ctx, workspaceID, accountID, folderID, bodies)
	if err != nil {
		return nil, err
	}
	return func() {
		release()
		s.enforceCacheLimitLogged(ctx, workspaceID)
	}, nil
}

// storeFetchedBodiesHeld writes bodies to the blob store and onto their
// messages in one transaction without trimming the cache yet. Callers that
// store many bodies in a batch release the holds and call
// enforceCacheLimitLogged once after releasing their IMAP connection.
func (s *Service) storeFetchedBodiesHeld(ctx context.Context, workspaceID, accountID, folderID string, bodies []fetchedBody) (release func(), err error) {
	if len(bodies) == 0 {
		return func() {}, nil
	}
	bs, err := s.BlobStore()
	if err != nil {
		return nil, err
	}
	type prepared struct {
		body    fetchedBody
		meta    BlobMeta
		parsed  ParsedMIME
		auth    TrustedAuthResult
		authObs *authFilterObservation
		listKey string
	}
	var (
		acctProvider string
		acctIMAPHost string
		hasAcct      bool
		folderRole   string
	)
	if acct, aerr := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	}); aerr == nil {
		acctProvider = acct.Provider
		acctIMAPHost = acct.ImapHost
		hasAcct = true
	}
	if f, ferr := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
		WorkspaceID: workspaceID,
		ID:          folderID,
	}); ferr == nil {
		folderRole = f.Role
	}
	workingFilterState, _ := s.loadAccountAuthFilterState(ctx, workspaceID, accountID)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	items := make([]prepared, 0, len(bodies))
	var releases []func()
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	for _, b := range bodies {
		meta, release, err := s.putHeldBlob(bs, workspaceID, b.raw)
		if err != nil {
			return nil, err
		}
		releases = append(releases, release)
		parsed, _ := ParseMIME(b.raw)
		var auth TrustedAuthResult
		var obs *authFilterObservation
		if hasAcct {
			auth, obs = s.evaluateMessageAuthHybrid(
				ctx,
				acctProvider,
				acctIMAPHost,
				workingFilterState.trustedAuthservID,
				folderRole,
				meta.SHA256,
				b.raw,
				true,
			)
			if obs != nil {
				_, promoted, _ := workingFilterState.applyObservation(*obs, nowStr)
				if promoted && workingFilterState.trustedAuthservID != "" {
					promotedMatcher := AuthservMatcherForAccountWithLearned(acctProvider, acctIMAPHost, workingFilterState.trustedAuthservID)
					reAuth := ParseTrustedAuthResults(b.raw, promotedMatcher)
					auth = mergeTrustedAuthResults(auth, reAuth)
					for idx := range items {
						items[idx].auth = mergeTrustedAuthResults(items[idx].auth, ParseTrustedAuthResults(items[idx].body.raw, promotedMatcher))
					}
				}
			}
		}
		var fromAddr string
		if len(parsed.From) > 0 {
			fromAddr = parsed.From[0].Address
		}
		listKey := DeriveListKey(parsed.ListID, parsed.ListUnsubscribe, fromAddr)
		items = append(items, prepared{body: b, meta: meta, parsed: parsed, auth: auth, authObs: obs, listKey: listKey})
	}
	var change wsync.Change
	var viewChanges []wsync.Change
	var changed bool
	var viewsTouched bool
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		viewChanges = viewChanges[:0]
		viewsTouched = false
		var authObservations []authFilterObservation
		for _, it := range items {
			if it.authObs != nil {
				authObservations = append(authObservations, *it.authObs)
			}
		}
		if _, promoted, demoted, ferr := s.recordAuthFilterObservationsTx(ctx, q, workspaceID, accountID, authObservations); ferr != nil {
			return ferr
		} else if promoted || demoted {
			if arow, aerr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID}); aerr == nil {
				ach, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "mail",
					ResourceType: "mail_account",
					ResourceID:   arow.ID,
					Op:           wsync.OpUpsert,
					ETag:         mailAccountETag(arow.ID, arow.Version),
				})
				if cerr != nil {
					return cerr
				}
				viewChanges = append(viewChanges, ach)
			}
		}
		folderRole := ""
		if f, ferr := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          folderID,
		}); ferr == nil {
			folderRole = f.Role
		}
		var enabledViewRules []MailRuleResource
		if !isRuleViewExcludedFolderRole(folderRole) {
			var rerr error
			enabledViewRules, rerr = loadEnabledRulesForViewsTx(ctx, q, workspaceID)
			if rerr != nil {
				return rerr
			}
		}
		touchedViewSet := map[string]bool{}
		for _, it := range items {
			if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
				WorkspaceID:     workspaceID,
				Sha256:          it.meta.SHA256,
				RawBytes:        it.meta.RawBytes,
				CompressedBytes: it.meta.CompressedBytes,
				Pinned:          0,
				LastAccessedAt:  nowStr,
				CreatedAt:       nowStr,
			}); err != nil {
				return err
			}
			atts := it.parsed.Attachments
			if atts == nil {
				atts = []MailAttachmentMeta{}
			}
			var existingFrom, existingSubject, existingListID, existingListUnsub, existingBodyStruct string
			if existing, gerr := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
				WorkspaceID: workspaceID,
				ID:          it.body.messageID,
			}); gerr == nil {
				existingFrom = existing.FromAddress
				existingSubject = existing.Subject
				existingListID = existing.ListID
				existingListUnsub = existing.ListUnsubscribe
				existingBodyStruct = existing.BodyStructureJson
			}
			scoreFrom := existingFrom
			if len(it.parsed.From) > 0 && strings.TrimSpace(it.parsed.From[0].Address) != "" {
				scoreFrom = it.parsed.From[0].Address
			}
			scoreSubject := it.parsed.Subject
			if scoreSubject == "" {
				scoreSubject = existingSubject
			}
			scoreListID := it.parsed.ListID
			if scoreListID == "" {
				scoreListID = existingListID
			}
			scoreListUnsub := it.parsed.ListUnsubscribe
			if scoreListUnsub == "" {
				scoreListUnsub = existingListUnsub
			}
			purchaseRes := ClassifyPurchase(PurchaseClassificationInput{
				FromAddress:       scoreFrom,
				Subject:           scoreSubject,
				TextBody:          it.parsed.TextBody,
				ListID:            scoreListID,
				ListUnsubscribe:   scoreListUnsub,
				Attachments:       atts,
				BodyStructureJSON: existingBodyStruct,
				Schema:            it.parsed.PurchaseSchema,
			})
			n, err := q.SetMailMessageBody(ctx, sqlcgen.SetMailMessageBodyParams{
				Snippet:               it.parsed.Snippet,
				TextBody:              it.parsed.TextBody,
				HasHtml:               boolToInt64(it.parsed.HasHTML),
				HasAttachments:        boolToInt64(len(atts) > 0),
				AttachmentsJson:       mustMarshalJSON(atts),
				RawBlobSha256:         it.meta.SHA256,
				AuthDmarcPass:         boolToInt64(it.auth.DMARCPass),
				AuthBimiSelector:      it.auth.BIMISelector,
				AuthSenderVerified:    boolToInt64(it.auth.SenderVerified),
				ListID:                it.parsed.ListID,
				ListUnsubscribe:       it.parsed.ListUnsubscribe,
				ListUnsubscribePost:   it.parsed.ListUnsubscribePost,
				ListUnsubscribeDkimOk: boolToInt64(it.auth.ListUnsubscribeDKIMOK),
				ListKey:               it.listKey,
				AutoSubmittedKind:     normalizeAutoSubmittedKind(it.parsed.AutoSubmittedKind),
				HasCalendarInvite:     boolToInt64(it.parsed.HasCalendarInvite),
				PurchaseBaseScore:     int64(purchaseRes.PurchaseBaseScore),
				ShippingBaseScore:     int64(purchaseRes.ShippingBaseScore),
				PurchaseKind:          purchaseRes.PurchaseKind,
				UpdatedAt:             nowStr,
				WorkspaceID:           workspaceID,
				ID:                    it.body.messageID,
				Uidvalidity:           it.body.uidValidity,
				Uid:                   it.body.uid,
			})
			if err != nil {
				return err
			}
			if n == 0 {
				continue
			}
			if !isRuleViewExcludedFolderRole(folderRole) {
				if updatedRow, gerr := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
					WorkspaceID: workspaceID,
					ID:          it.body.messageID,
				}); gerr == nil && updatedRow.IsDraft == 0 {
					changedViews, cerr := s.classifyAndSyncMessageViewsWithRulesTx(ctx, q, workspaceID, updatedRow, folderRole, enabledViewRules, nowStr)
					if cerr != nil {
						return cerr
					}
					for _, vid := range changedViews {
						touchedViewSet[vid] = true
					}
				}
			}
			if err := s.onMessageBodyStoredTx(ctx, q, workspaceID, it.body.messageID, it.parsed); err != nil {
				return err
			}
			changed = true
		}
		if !changed {
			return nil
		}
		for _, vid := range sortedKeys(touchedViewSet) {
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
			viewsTouched = true
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_folder",
			ResourceID:   folderID,
			ParentID:     accountID,
			Op:           wsync.OpUpsert,
		})
		change = ch
		return err
	})
	if err != nil {
		return nil, err
	}
	held := releases
	releases = nil
	if changed && s.syncSvc != nil {
		for _, vch := range viewChanges {
			s.syncSvc.NotifyChange(vch)
		}
		s.syncSvc.NotifyChange(change)
	}
	if viewsTouched {
		s.publishViewCounts(ctx, workspaceID, accountID)
	}
	if changed {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return func() {
		for _, r := range held {
			r()
		}
	}, nil
}

// outsideWindowGrace is how long a body outside the local-copy window stays
// after it was last opened or downloaded, so mail someone is reading, or a
// window narrowed a moment ago by mistake, does not vanish at once.
const outsideWindowGrace = 24 * time.Hour

// trimOutsideWindow removes the stored bodies of an account's mail from
// before its local-copy window, once nobody has opened them for a day.
// Bodies that pinned, newer or another account's mail shares are kept. The
// messages keep their text, and a body downloads again when opened.
func (s *Service) trimOutsideWindow(ctx context.Context, workspaceID, accountID string, cutoff time.Time) error {
	if cutoff.IsZero() {
		return nil
	}
	bs, err := s.BlobStore()
	if err != nil {
		return err
	}
	for {
		rows, err := s.store.Queries().ListMailBlobsOutsideWindow(ctx, sqlcgen.ListMailBlobsOutsideWindowParams{
			WorkspaceID:    workspaceID,
			MailAccountID:  accountID,
			ReceivedBefore: db.FormatTime(cutoff),
			AccessedBefore: db.FormatTime(s.clock.Now().UTC().Add(-outsideWindowGrace)),
			PageSize:       evictionPageSize,
		})
		if err != nil {
			return err
		}
		removed := 0
		for _, r := range rows {
			ok, err := s.evictBlob(ctx, bs, workspaceID, r.Sha256, r.LastAccessedAt)
			if err != nil {
				return err
			}
			if ok {
				removed++
			}
		}
		if len(rows) < evictionPageSize || removed == 0 {
			return nil
		}
	}
}

// prefetchWindowBodies downloads the bodies of messages inside the
// account's local-copy window that were stored with headers only: mail
// that arrived before the window was widened, or that an earlier run had no
// time for. Folders are opened read-only and bodies fetched with
// BODY.PEEK[], so \Seen never changes. It stops when the cache is full,
// since prefetching more would only evict what it just stored.
func (s *Service) prefetchWindowBodies(ctx context.Context, run *accountSyncRun) (mailboxSyncResult, error) {
	var res mailboxSyncResult
	acct := run.acct
	if acct.Protocol != protocolIMAP {
		return res, nil
	}
	if acct.SearchAllMail != 0 {
		defer s.wakeSearchArchiveAfterSync(ctx, acct.WorkspaceID, acct.ID, acct.LastSyncedAt)
	}
	cutoff := localCopyCutoff(acct.LocalCopyWindow, s.clock.Now().UTC())
	// Free what a narrower window no longer keeps before filling the rest.
	if err := s.trimOutsideWindow(ctx, acct.WorkspaceID, acct.ID, cutoff); err != nil {
		return res, err
	}
	since := ""
	if !cutoff.IsZero() {
		since = db.FormatTime(cutoff)
	}
	rows, err := s.store.Queries().ListMailMessagesNeedingBody(ctx, sqlcgen.ListMailMessagesNeedingBodyParams{
		WorkspaceID:   acct.WorkspaceID,
		MailAccountID: acct.ID,
		ReceivedSince: since,
		MaxSizeBytes:  maxBlobDecompressedBytes,
		PageSize:      prefetchPageSize,
	})
	if err != nil || len(rows) == 0 {
		return res, err
	}

	// Group by folder, keeping the newest-first order of first appearance.
	var order []string
	byFolder := map[string][]sqlcgen.ListMailMessagesNeedingBodyRow{}
	for _, r := range rows {
		if _, seen := byFolder[r.FolderID]; !seen {
			order = append(order, r.FolderID)
		}
		byFolder[r.FolderID] = append(byFolder[r.FolderID], r)
	}

	for _, folderID := range order {
		group := byFolder[folderID]
		full, err := s.mailCacheFull(ctx, acct.WorkspaceID)
		if err != nil {
			return res, err
		}
		if full {
			return res, nil
		}
		_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
		sel, err := run.client.Select(group[0].FolderImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			var imapErr *imap.Error
			if errors.As(err, &imapErr) {
				s.logger.Warn("mail prefetch skipped folder", "folder_id", folderID, "error", err)
				continue
			}
			return res, fmt.Errorf("examine %s: %w", group[0].FolderImapName, err)
		}
		byUID := map[imap.UID]sqlcgen.ListMailMessagesNeedingBodyRow{}
		var uids []imap.UID
		for _, r := range group {
			if r.Uidvalidity != int64(sel.UIDValidity) {
				continue
			}
			byUID[imap.UID(r.Uid)] = r
			uids = append(uids, imap.UID(r.Uid))
		}
		for start := 0; start < len(uids); start += syncBatchSize {
			if res.progressMade && time.Since(run.start) >= defaultSyncRunBudget {
				res.hasMore = true
				return res, nil
			}
			if err := ctx.Err(); err != nil {
				return res, err
			}
			batch := uids[start:min(start+syncBatchSize, len(uids))]
			_ = run.conn.SetDeadline(time.Now().Add(defaultIMAPBatchTimeout))
			n, err := s.fetchBodies(run.client, batch, func(uid imap.UID, raw []byte) error {
				r, ok := byUID[uid]
				if !ok {
					return nil
				}
				done, err := s.storeFetchedBodies(ctx, acct.WorkspaceID, acct.ID, folderID, []fetchedBody{{
					messageID: r.ID, uidValidity: r.Uidvalidity, uid: r.Uid, raw: raw,
				}})
				if err != nil {
					return err
				}
				done()
				return nil
			})
			if n > 0 {
				res.progressMade = true
			}
			if err != nil {
				return res, err
			}
		}
	}
	// A full page that made progress may have more behind it. A page where
	// nothing could be fetched (expunged, too large) stops here, so a
	// message the server cannot supply never re-queues the sync forever.
	if len(rows) == prefetchPageSize && res.progressMade {
		res.hasMore = true
	}
	return res, nil
}
