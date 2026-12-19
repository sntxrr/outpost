package mail

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

// A server search hydrates at most this many messages and this many bytes of
// message bodies per request, newest first in each folder. The rest stay on
// the server; a narrower search finds them.
const (
	remoteSearchMaxMessages = 50
	// remoteSearchTimeout bounds the whole request, every account included.
	remoteSearchTimeout = 2 * time.Minute
	// remoteSearchMaxTerms caps the search keys sent to the server.
	remoteSearchMaxTerms = 24
	// remoteSearchLookupChunk is how many matched UIDs are checked against
	// the local cache per query.
	remoteSearchLookupChunk = 500
	// remoteSearchRepairTimeout bounds enqueueing a repair sync after a
	// folder's UIDVALIDITY changed, so a slow DB writer cannot hang the request.
	remoteSearchRepairTimeout = 5 * time.Second
)

// remoteSearchMaxBytes is the per-request byte cap for downloaded bodies.
// Declared as a var so tests can exercise byte-budget exhaustion quickly.
var remoteSearchMaxBytes int64 = 128 << 20

var (
	errRemoteSearchCommand  = errors.New("remote imap search")
	errRemoteBudgetExceeded = errors.New("remote search byte budget exceeded")
)

// Per-account outcomes of a server search.
const (
	RemoteSearchSearched           = "searched"
	RemoteSearchFailed             = "failed"
	RemoteSearchAuthFailed         = "auth_failed"
	RemoteSearchCharsetUnsupported = "charset_unsupported"
)

// RemoteSearchParams is a server search request.
type RemoteSearchParams struct {
	Query    string
	Timezone string
}

// MailRemoteSearchAccount is one Mail Account's part of a server search.
type MailRemoteSearchAccount struct {
	AccountID   string `json:"account_id"`
	AccountName string `json:"account_name"`
	Status      string `json:"status" enum:"searched,failed,auth_failed,charset_unsupported" doc:"searched when every folder was searched; failed, auth_failed or charset_unsupported when the account could not be searched."`
	Matched     int    `json:"matched" doc:"Messages on this account's server that match."`
	Hydrated    int    `json:"hydrated" doc:"Matching messages copied into Outpost by this search."`
	Message     string `json:"message,omitempty" doc:"Why the account could not be searched, in plain words."`
}

// MailRemoteSearchResult is what a server search found and stored.
type MailRemoteSearchResult struct {
	Accounts     []MailRemoteSearchAccount `json:"accounts" nullable:"false"`
	Matched      int                       `json:"matched" doc:"Matching messages on the servers, across every account searched."`
	Hydrated     int                       `json:"hydrated" doc:"Matching messages copied into Outpost by this search. They now show in Email search results."`
	AlreadyLocal int                       `json:"already_local" doc:"Matching messages Outpost already held in full."`
	Limit        int                       `json:"limit" doc:"Most messages one server search copies into Outpost."`
	Limited      bool                      `json:"limited" doc:"True when more matches stayed on the server because of the limit. A narrower search finds them."`
}

// remoteSearchQuery is an Email search translated for IMAP SEARCH.
type remoteSearchQuery struct {
	criteria imap.SearchCriteria
	terms    int
	// with holds the addresses of with: operators, sent as one OR at the end.
	with []string
	// scope holds only the account:, folder: and in: operators, which pick
	// the folders to search.
	scope mailSearchQuery
}

// parseRemoteSearch translates an Email search into IMAP SEARCH keys. Every
// piece of user text becomes a string value of a search key, which the IMAP
// client sends quoted or as a literal, so nothing typed can become part of
// the command. Words match anywhere in the message (TEXT), from: matches the
// From header, to: matches To or Cc, is: matches flags and before:/after:
// become dates. The server may match a little more than local search does
// (dates are widened by a day and has:attachment is left to local search);
// Email search runs again over the stored messages and applies the exact
// filters.
func parseRemoteSearch(raw string, loc *time.Location) (remoteSearchQuery, error) {
	var q remoteSearchQuery
	add := func(c imap.SearchCriteria, negated bool) {
		if negated && (len(c.Text) > 0 || len(c.Header) > 0 || len(c.Or) > 0) {
			// IMAP matches words and addresses as substrings, so NOT TEXT
			// "draft" would also drop mail about "drafting" that local
			// search keeps. Local search applies these exclusions instead.
			return
		}
		q.terms += max(1, len(c.Text))
		if negated {
			q.criteria.Not = append(q.criteria.Not, c)
			return
		}
		mergeSearchCriteria(&q.criteria, c)
	}
	for _, lex := range fts.Lex(raw) {
		if !lex.Quoted {
			if key, value, quoted, ok := fts.SplitOperator(lex.Text); ok {
				if c, handled := remoteOperator(&q, key, value, quoted, lex.Negated, loc); handled {
					if c != nil {
						add(*c, lex.Negated)
					}
					continue
				}
			}
		}
		if c, ok := remoteText(lex.Text, lex.Quoted); ok {
			add(c, lex.Negated)
		}
	}
	if len(q.with) > 0 {
		add(remoteWith(q.with), false)
		// Each address is its own filter on the server, so each counts
		// toward the limit.
		q.terms += len(q.with) - 1
	}
	if q.terms == 0 {
		return q, fmt.Errorf("%w: add words, a sender, a recipient, a flag or a date to search the server", ErrInvalidSearch)
	}
	if q.terms > remoteSearchMaxTerms {
		return q, fmt.Errorf("%w: a server search takes at most %d words and filters", ErrInvalidSearch, remoteSearchMaxTerms)
	}
	return q, nil
}

// remoteOperator translates one operator. It returns handled=false for an
// operator it does not know, which is then searched as text, as local
// search does. A nil criteria with handled=true is an operator that only
// local search applies, or one that picks folders.
func remoteOperator(q *remoteSearchQuery, key, value string, quoted, negated bool, loc *time.Location) (*imap.SearchCriteria, bool) {
	lower := strings.ToLower(strings.TrimSpace(value))
	switch key {
	case "from", "to":
		v := cleanSearchText(value)
		if v == "" {
			return nil, false
		}
		if key == "from" {
			return &imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "From", Value: v}}}, true
		}
		return &imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{
			{Header: []imap.SearchCriteriaHeaderField{{Key: "To", Value: v}}},
			{Header: []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: v}}},
		}}}, true
	case "with":
		v := cleanSearchText(value)
		if !strings.Contains(v, "@") || len(fts.Tokenize(v)) == 0 {
			return nil, false
		}
		// A negated with: is applied by local search, like -from:.
		if !negated {
			q.with = append(q.with, v)
		}
		return nil, true
	case "has":
		// IMAP has no attachment key; local search applies it.
		return nil, lower == "attachment" || lower == "attachments"
	case "is":
		switch lower {
		case "unread":
			return &imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, true
		case "read":
			return &imap.SearchCriteria{Flag: []imap.Flag{imap.FlagSeen}}, true
		case "flagged", "starred":
			return &imap.SearchCriteria{Flag: []imap.Flag{imap.FlagFlagged}}, true
		}
		return nil, false
	case "account", "folder", "in":
		return nil, q.scope.applyOperator(key, value, quoted, negated, loc)
	case "before", "after":
		day, ok := parseSearchDate(value, loc)
		if !ok {
			return nil, false
		}
		// IMAP compares dates only, in the server's own timezone, so widen
		// by a day each way and let local search apply the exact time.
		y, m, d := day.Date()
		date := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		// after:D means on or after D; -after:D means before D. before:D
		// means before D; -before:D means on or after D.
		onOrAfter := (key == "after") != negated
		// The caller negates nothing for dates: the range is already flipped.
		q.terms++
		if onOrAfter {
			since := date.AddDate(0, 0, -1)
			if q.criteria.Since.IsZero() || since.After(q.criteria.Since) {
				q.criteria.Since = since
			}
		} else {
			before := date.AddDate(0, 0, 1)
			if q.criteria.Before.IsZero() || before.Before(q.criteria.Before) {
				q.criteria.Before = before
			}
		}
		return nil, true
	}
	return nil, false
}

// remoteText turns a word or "quoted phrase" into TEXT keys. A phrase is
// one key. A word is split where local search would split it, so
// "trail-notes" needs both "trail" and "notes", as it does locally.
func remoteText(text string, phrase bool) (imap.SearchCriteria, bool) {
	var parts []string
	if phrase {
		if p := cleanSearchText(text); p != "" {
			parts = []string{p}
		}
	} else {
		parts = strings.FieldsFunc(text, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) })
	}
	if len(parts) == 0 {
		return imap.SearchCriteria{}, false
	}
	return imap.SearchCriteria{Text: parts}, true
}

// cleanSearchText drops control characters and collapses runs of spaces.
func cleanSearchText(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// remoteWith matches mail from, to or copied to any of the addresses.
func remoteWith(addresses []string) imap.SearchCriteria {
	var out imap.SearchCriteria
	for i, address := range addresses {
		header := func(key string) imap.SearchCriteria {
			return imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: key, Value: address}}}
		}
		one := imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{
			header("From"),
			{Or: [][2]imap.SearchCriteria{{header("To"), header("Cc")}}},
		}}}
		if i == 0 {
			out = one
		} else {
			out = imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{out, one}}}
		}
	}
	return out
}

func mergeSearchCriteria(dst *imap.SearchCriteria, c imap.SearchCriteria) {
	dst.Header = append(dst.Header, c.Header...)
	dst.Text = append(dst.Text, c.Text...)
	dst.Flag = append(dst.Flag, c.Flag...)
	dst.NotFlag = append(dst.NotFlag, c.NotFlag...)
	dst.Or = append(dst.Or, c.Or...)
	dst.Not = append(dst.Not, c.Not...)
}

// remoteSearchBudget is the per-request limit shared by every account.
type remoteSearchBudget struct {
	mu       sync.Mutex
	messages int
	bytes    int64
	limited  bool
}

func (b *remoteSearchBudget) takeMessage() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.messages <= 0 {
		b.limited = true
		return false
	}
	b.messages--
	return true
}

func (b *remoteSearchBudget) takeBytes(n int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if n > b.bytes {
		b.limited = true
		return false
	}
	b.bytes -= n
	return true
}

func (b *remoteSearchBudget) refundBytes(n int64) {
	if n <= 0 {
		return
	}
	b.mu.Lock()
	b.bytes += n
	b.mu.Unlock()
}

func (b *remoteSearchBudget) remainingBytes() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.bytes
}

func (b *remoteSearchBudget) markLimited() {
	b.mu.Lock()
	b.limited = true
	b.mu.Unlock()
}

// SearchRemote runs an Email search on the mail servers of the Workspace's
// IMAP accounts and copies the matching messages Outpost does not hold in
// full into the local cache, where Email search then finds them. It
// searches the folders local search would: Trash and Spam only with
// in:anywhere, in:trash, in:spam or folder:.
func (s *Service) SearchRemote(ctx context.Context, workspaceID string, params RemoteSearchParams) (MailRemoteSearchResult, error) {
	result := MailRemoteSearchResult{Accounts: []MailRemoteSearchAccount{}, Limit: remoteSearchMaxMessages}
	tz := params.Timezone
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return result, fmt.Errorf("%w: unknown timezone", ErrInvalidSearch)
	}
	query, err := parseRemoteSearch(strings.TrimSpace(params.Query), loc)
	if err != nil {
		return result, err
	}
	targets, err := s.remoteSearchTargets(ctx, workspaceID, query.scope)
	if err != nil {
		return result, err
	}
	if len(targets) == 0 {
		return result, nil
	}

	ctx, cancel := context.WithTimeout(ctx, remoteSearchTimeout)
	defer cancel()
	budget := &remoteSearchBudget{messages: remoteSearchMaxMessages, bytes: remoteSearchMaxBytes}
	outcomes := make([]remoteAccountOutcome, len(targets))
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Go(func() {
			outcomes[i] = s.searchAccountRemote(ctx, t, &query.criteria, budget)
		})
	}
	wg.Wait()
	for _, o := range outcomes {
		result.Accounts = append(result.Accounts, o.account)
		result.Matched += o.account.Matched
		result.Hydrated += o.account.Hydrated
		result.AlreadyLocal += o.alreadyLocal
	}
	result.Limited = budget.limited
	return result, nil
}

// remoteSearchTarget is one IMAP account and the folders to search in it,
// in the order sync visits them.
type remoteSearchTarget struct {
	acct    sqlcgen.GetMailAccountForSyncRow
	folders []sqlcgen.MailFolder
}

// remoteSearchTargets picks the Workspace's IMAP accounts and folders the
// query's account:, folder: and in: operators allow.
func (s *Service) remoteSearchTargets(ctx context.Context, workspaceID string, scope mailSearchQuery) ([]remoteSearchTarget, error) {
	sqlText := `
SELECT f.id, f.mail_account_id
FROM mail_folders f
JOIN mail_accounts a ON a.id = f.mail_account_id AND a.workspace_id = f.workspace_id
WHERE f.workspace_id = ? AND f.selectable = 1 AND a.protocol = ?`
	args := []any{workspaceID, protocolIMAP}
	for _, p := range scope.conditions(fts.WorkspaceToken(workspaceID)) {
		sqlText += " AND " + p.sql
		args = append(args, p.args...)
	}
	wanted := map[string]map[string]bool{}
	var accountIDs []string
	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, sqlText, args...)
		if err != nil {
			return fmt.Errorf("remote search folders: %w", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var folderID, accountID string
			if err := rows.Scan(&folderID, &accountID); err != nil {
				return err
			}
			if wanted[accountID] == nil {
				wanted[accountID] = map[string]bool{}
				accountIDs = append(accountIDs, accountID)
			}
			wanted[accountID][folderID] = true
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	var targets []remoteSearchTarget
	for _, accountID := range accountIDs {
		acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: workspaceID, ID: accountID})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if acct.UserStatus != "active" {
			continue
		}
		all, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: accountID})
		if err != nil {
			return nil, err
		}
		t := remoteSearchTarget{acct: acct}
		for _, f := range orderFoldersForSync(all) {
			if wanted[accountID][f.ID] {
				t.folders = append(t.folders, f)
			}
		}
		targets = append(targets, t)
	}
	slices.SortStableFunc(targets, func(a, b remoteSearchTarget) int {
		return strings.Compare(strings.ToLower(a.acct.Name), strings.ToLower(b.acct.Name))
	})
	return targets, nil
}

type remoteAccountOutcome struct {
	account      MailRemoteSearchAccount
	alreadyLocal int
}

// remoteCandidate is a matching message Outpost does not hold in full.
// messageID is empty when Outpost has not stored the message at all.
type remoteCandidate struct {
	uid       imap.UID
	messageID string
	size      int64
}

type remoteFolderMatches struct {
	folder      sqlcgen.MailFolder
	uidValidity int64
	candidates  []remoteCandidate
	// more is set when matches beyond the per-request limit were left out.
	more bool
}

func (s *Service) searchAccountRemote(ctx context.Context, t remoteSearchTarget, criteria *imap.SearchCriteria, budget *remoteSearchBudget) remoteAccountOutcome {
	acct := t.acct
	out := remoteAccountOutcome{account: MailRemoteSearchAccount{AccountID: acct.ID, AccountName: acct.Name, Status: RemoteSearchSearched}}
	fail := func(status, message string) remoteAccountOutcome {
		out.account.Status, out.account.Message = status, message
		return out
	}
	if acct.CredentialCipher == "" || acct.State == accountStatePaused {
		return fail(RemoteSearchAuthFailed, "Sign-in to this account failed. Reconnect it in Settings.")
	}
	conn, err := s.openRemoteSearchConnection(ctx, acct)
	if errors.Is(err, ErrMailAuthFailed) {
		return fail(RemoteSearchAuthFailed, "Sign-in to this account failed. Reconnect it in Settings.")
	}
	if err != nil {
		s.logger.Warn("mail server search could not connect", "account_id", acct.ID, "error", err)
		return fail(RemoteSearchFailed, remoteSearchFailureMessage(ctx))
	}

	var releases []func()
	var needsSync bool
	defer func() {
		// Release the IMAP connection and command slot before bounded DB
		// cleanup (repair sync enqueue and one cache trim pass).
		conn.close()
		if needsSync {
			syncCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), remoteSearchRepairTimeout)
			if _, err := s.EnqueueAccountSync(syncCtx, acct.WorkspaceID, acct.UserID, acct.ID); err != nil {
				s.logger.Warn("mail server search could not queue a sync", "account_id", acct.ID, "error", err)
			}
			cancel()
		}
		if len(releases) > 0 {
			for _, release := range releases {
				release()
			}
			s.enforceCacheLimitLogged(ctx, acct.WorkspaceID)
		}
	}()

	matches, folderNeedsSync, err := s.remoteSearchFolders(ctx, conn, acct, t.folders, criteria, &out)
	needsSync = folderNeedsSync
	if err != nil {
		if status, msg, ok := remoteSearchIMAPError(criteria, err); ok {
			if status == RemoteSearchFailed {
				s.logger.Warn("mail server search refused non-ASCII query", "account_id", acct.ID, "error", err)
			}
			return fail(status, msg)
		}
		s.logger.Warn("mail server search failed", "account_id", acct.ID, "error", err)
		return fail(RemoteSearchFailed, remoteSearchFailureMessage(ctx))
	}
	for _, m := range matches {
		hydrated, renumbered, err := s.hydrateRemoteMatches(ctx, conn, acct, m, budget, &releases)
		out.account.Hydrated += hydrated
		needsSync = needsSync || renumbered
		if errors.Is(err, errRemoteBudgetExceeded) {
			// Budget hit mid-fetch: close the socket without waiting to drain
			// the rest of the server's response, keeping what was already stored.
			conn.abort()
			break
		}
		if err != nil {
			s.logger.Warn("mail server search could not copy messages", "account_id", acct.ID, "folder_id", m.folder.ID, "error", err)
			return fail(RemoteSearchFailed, remoteSearchFailureMessage(ctx))
		}
	}
	return out
}

func remoteSearchIMAPError(criteria *imap.SearchCriteria, err error) (status, message string, ok bool) {
	var imapErr *imap.Error
	if !errors.As(err, &imapErr) {
		return "", "", false
	}
	if imapErr.Code == imap.ResponseCodeBadCharset {
		return RemoteSearchCharsetUnsupported, "This mail server can only search plain English letters and numbers.", true
	}
	if errors.Is(err, errRemoteSearchCommand) && criteriaHasNonASCII(criteria) &&
		(imapErr.Type == imap.StatusResponseTypeNo || imapErr.Type == imap.StatusResponseTypeBad) {
		return RemoteSearchFailed, "Could not search this account's mail server. If your search has accents or non-English letters, try plain English letters and numbers.", true
	}
	return "", "", false
}

func criteriaHasNonASCII(c *imap.SearchCriteria) bool {
	if c == nil {
		return false
	}
	hasNonASCII := func(s string) bool {
		for i := 0; i < len(s); i++ {
			if s[i] >= 0x80 {
				return true
			}
		}
		return false
	}
	for _, s := range c.Text {
		if hasNonASCII(s) {
			return true
		}
	}
	for _, s := range c.Body {
		if hasNonASCII(s) {
			return true
		}
	}
	for _, h := range c.Header {
		if hasNonASCII(h.Key) || hasNonASCII(h.Value) {
			return true
		}
	}
	for _, sub := range c.Not {
		if criteriaHasNonASCII(&sub) {
			return true
		}
	}
	for _, pair := range c.Or {
		if criteriaHasNonASCII(&pair[0]) || criteriaHasNonASCII(&pair[1]) {
			return true
		}
	}
	return false
}

func remoteSearchFailureMessage(ctx context.Context) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "The mail server took too long to answer."
	}
	return "Could not search this account's mail server."
}

// remoteSearchConn is the account's command connection while a server
// search runs.
type remoteSearchConn struct {
	client *imapclient.Client
	conn   net.Conn
	close  func()
	abort  func()
}

func (c *remoteSearchConn) deadline(d time.Duration) {
	_ = c.conn.SetDeadline(time.Now().Add(d))
}

// openRemoteSearchConnection is the one place a server search connects to
// a mail server. It holds the account's command slot (shared with sync,
// flag writes and on-demand body downloads) until close runs, so a server
// search waits its turn and the account keeps to one command connection.
func (s *Service) openRemoteSearchConnection(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow) (*remoteSearchConn, error) {
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return nil, err
	}
	ctx, unlock, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return nil, err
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
		unlock()
		return nil, err
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	c := &remoteSearchConn{client: client, conn: conn}
	var closeOnce sync.Once
	c.close = func() {
		closeOnce.Do(func() {
			logoutAndCloseIMAP(client, conn, 5*time.Second)
			stopWatch()
			unlock()
		})
	}
	c.abort = func() {
		closeOnce.Do(func() {
			_ = client.Close()
			stopWatch()
			unlock()
		})
	}
	c.deadline(defaultIMAPConnectTimeout)
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		c.abort()
		return nil, s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
	}
	return c, nil
}

// normalizeUIDRanges merges overlapping or adjacent UID ranges from an IMAP
// SEARCH response without expanding them into a slice, and returns the exact
// number of unique UIDs (capped at math.MaxInt). Dynamic ranges (0) are
// skipped rather than panicking.
func normalizeUIDRanges(data *imap.SearchData) ([]imap.UIDRange, int) {
	if data == nil {
		return nil, 0
	}
	uidSet, ok := data.All.(imap.UIDSet)
	if !ok || len(uidSet) == 0 {
		return nil, 0
	}
	ranges := make([]imap.UIDRange, 0, len(uidSet))
	for _, r := range uidSet {
		if r.Start == 0 || r.Stop == 0 {
			continue
		}
		if r.Start > r.Stop {
			r.Start, r.Stop = r.Stop, r.Start
		}
		ranges = append(ranges, r)
	}
	if len(ranges) == 0 {
		return nil, 0
	}
	slices.SortFunc(ranges, func(a, b imap.UIDRange) int {
		if a.Start != b.Start {
			return cmp.Compare(a.Start, b.Start)
		}
		return cmp.Compare(a.Stop, b.Stop)
	})
	merged := ranges[:1]
	for _, r := range ranges[1:] {
		last := &merged[len(merged)-1]
		if uint64(r.Start) <= uint64(last.Stop)+1 {
			if r.Stop > last.Stop {
				last.Stop = r.Stop
			}
			continue
		}
		merged = append(merged, r)
	}
	var total uint64
	for _, r := range merged {
		span := uint64(r.Stop) - uint64(r.Start) + 1
		if span > math.MaxInt-total {
			total = math.MaxInt
			break
		}
		total += span
	}
	return merged, int(total)
}

// forEachUIDChunkDesc walks normalized ascending UID ranges from highest UID
// to lowest in bounded chunks without expanding the entire set in memory.
func forEachUIDChunkDesc(ctx context.Context, ranges []imap.UIDRange, chunkSize int, fn func([]imap.UID) (stop bool, err error)) error {
	chunk := make([]imap.UID, 0, chunkSize)
	flush := func() (bool, error) {
		if len(chunk) == 0 {
			return false, nil
		}
		if err := ctx.Err(); err != nil {
			return true, err
		}
		stop, err := fn(chunk)
		chunk = chunk[:0]
		return stop, err
	}
	for i := len(ranges) - 1; i >= 0; i-- {
		r := ranges[i]
		for u := uint64(r.Stop); u >= uint64(r.Start); u-- {
			chunk = append(chunk, imap.UID(u))
			if len(chunk) == chunkSize {
				stop, err := flush()
				if err != nil || stop {
					return err
				}
			}
			if u == uint64(r.Start) {
				break
			}
		}
	}
	_, err := flush()
	return err
}

// remoteSearchFolders runs UID SEARCH in each folder and sorts the matches
// into those Outpost holds in full and candidates to copy, newest first.
// Each folder keeps at most the per-request message limit of candidates and
// walks UID ranges in bounded chunks, so a search that matches a large
// mailbox stays small in memory.
func (s *Service) remoteSearchFolders(
	ctx context.Context,
	c *remoteSearchConn,
	acct sqlcgen.GetMailAccountForSyncRow,
	folders []sqlcgen.MailFolder,
	criteria *imap.SearchCriteria,
	out *remoteAccountOutcome,
) (_ []remoteFolderMatches, needsSync bool, _ error) {
	var matches []remoteFolderMatches
	for _, f := range folders {
		if err := ctx.Err(); err != nil {
			return nil, needsSync, err
		}
		c.deadline(defaultIMAPBatchTimeout)
		sel, err := c.client.Select(f.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			var imapErr *imap.Error
			if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
				// Gone or renamed on the server since the last sync.
				needsSync = true
				continue
			}
			return nil, needsSync, fmt.Errorf("examine %s: %w", f.ImapName, err)
		}
		uidValidity := int64(sel.UIDValidity)
		if f.Uidvalidity != 0 && f.Uidvalidity != uidValidity {
			needsSync = true
			continue
		}
		if sel.NumMessages == 0 {
			continue
		}
		data, err := c.client.UIDSearch(criteria, nil).Wait()
		if err != nil {
			return nil, needsSync, fmt.Errorf("%w %s: %w", errRemoteSearchCommand, f.ImapName, err)
		}
		ranges, matched := normalizeUIDRanges(data)
		if matched > math.MaxInt-out.account.Matched {
			out.account.Matched = math.MaxInt
		} else {
			out.account.Matched += matched
		}
		m := remoteFolderMatches{folder: f, uidValidity: uidValidity}
		err = forEachUIDChunkDesc(ctx, ranges, remoteSearchLookupChunk, func(chunk []imap.UID) (bool, error) {
			local, err := s.remoteSearchLocalState(ctx, acct.WorkspaceID, f.ID, uidValidity, chunk)
			if err != nil {
				return true, err
			}
			for _, uid := range chunk {
				row, ok := local[uid]
				if ok && row.bodyFetched {
					out.alreadyLocal++
					continue
				}
				if ok && row.size > maxBlobDecompressedBytes {
					// Known oversized message: skip so it never consumes a
					// candidate slot or blocks smaller matches.
					continue
				}
				if len(m.candidates) < remoteSearchMaxMessages {
					m.candidates = append(m.candidates, remoteCandidate{uid: uid, messageID: row.id, size: row.size})
				} else {
					m.more = true
					return true, nil
				}
			}
			return false, nil
		})
		if err != nil {
			return nil, needsSync, err
		}
		if len(m.candidates) > 0 {
			matches = append(matches, m)
		}
	}
	return matches, needsSync, nil
}

type remoteLocalRow struct {
	id          string
	bodyFetched bool
	size        int64
}

// remoteSearchLocalState reads which of uids Outpost has stored in the
// folder under this UIDVALIDITY, and whether each has its body.
func (s *Service) remoteSearchLocalState(ctx context.Context, workspaceID, folderID string, uidValidity int64, uids []imap.UID) (map[imap.UID]remoteLocalRow, error) {
	out := make(map[imap.UID]remoteLocalRow, len(uids))
	if len(uids) == 0 {
		return out, nil
	}
	list := make([]int64, len(uids))
	for i, u := range uids {
		list[i] = int64(u)
	}
	encoded, err := json.Marshal(list)
	if err != nil {
		return nil, err
	}
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `
SELECT uid, id, body_fetched, size_bytes FROM mail_messages
WHERE workspace_id = ? AND folder_id = ? AND uidvalidity = ? AND uid IN (SELECT value FROM json_each(?))`,
			workspaceID, folderID, uidValidity, string(encoded))
		if err != nil {
			return fmt.Errorf("remote search local state: %w", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var uid, fetched int64
			var r remoteLocalRow
			if err := rows.Scan(&uid, &r.id, &fetched, &r.size); err != nil {
				return err
			}
			r.bodyFetched = fetched == 1
			out[imap.UID(uid)] = r
		}
		return rows.Err()
	})
	return out, err
}

// noBodyCutoff makes fetchMessageBatch store headers only: no message is
// received after it.
var noBodyCutoff = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)

// hydrateRemoteMatches copies one folder's candidates into the cache, as
// far as the request's budget allows. Messages Outpost has not stored are
// stored first with their headers, the way sync stores them; then each
// body downloads and is stored on its message, which indexes it for
// search. It returns how many messages it added or completed and whether the
// folder was renumbered since the search.
func (s *Service) hydrateRemoteMatches(
	ctx context.Context,
	c *remoteSearchConn,
	acct sqlcgen.GetMailAccountForSyncRow,
	m remoteFolderMatches,
	budget *remoteSearchBudget,
	releases *[]func(),
) (hydrated int, renumbered bool, err error) {
	if m.more {
		budget.markLimited()
	}
	var take []remoteCandidate
	for _, cand := range m.candidates {
		if !budget.takeMessage() {
			break
		}
		take = append(take, cand)
	}
	if len(take) == 0 {
		return 0, false, nil
	}
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}
	// The folder was examined earlier; a later search moved off it.
	c.deadline(defaultIMAPBatchTimeout)
	sel, err := c.client.Select(m.folder.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		return 0, false, fmt.Errorf("examine %s: %w", m.folder.ImapName, err)
	}
	if int64(sel.UIDValidity) != m.uidValidity {
		// Renumbered between the search and now; queue a sync to sort it out.
		return 0, true, nil
	}

	added := map[imap.UID]bool{}
	var missing []imap.UID
	for _, cand := range take {
		if cand.messageID == "" {
			missing = append(missing, cand.uid)
		}
	}
	if len(missing) > 0 {
		bs, err := s.BlobStore()
		if err != nil {
			return 0, false, err
		}
		c.deadline(defaultIMAPBatchTimeout)
		authCtx := batchAuthContext{
			ctx:        ctx,
			accountID:  acct.ID,
			provider:   acct.Provider,
			imapHost:   acct.ImapHost,
			folderRole: m.folder.Role,
		}
		staged, err := s.fetchMessageBatch(c.client, bs, acct.WorkspaceID, m.uidValidity, missing, noBodyCutoff, authCtx, false, 0)
		if err != nil {
			return 0, false, err
		}
		if _, err := s.commitMessageBatch(ctx, acct.WorkspaceID, acct.ID, m.folder.ID, false, false, false, time.Time{}, staged); err != nil {
			return 0, false, err
		}
	}

	uids := make([]imap.UID, len(take))
	for i, cand := range take {
		uids[i] = cand.uid
	}
	local, err := s.remoteSearchLocalState(ctx, acct.WorkspaceID, m.folder.ID, m.uidValidity, uids)
	if err != nil {
		return 0, false, err
	}
	var want []imap.UID
	reserved := make(map[imap.UID]int64, len(take))
	defer func() {
		for _, n := range reserved {
			budget.refundBytes(n)
		}
	}()
	for _, cand := range take {
		row, ok := local[cand.uid]
		if !ok {
			// Expunged on the server, renumbered concurrently, or a duplicate sync skips.
			continue
		}
		if cand.messageID == "" {
			added[cand.uid] = true
		}
		if row.bodyFetched {
			added[cand.uid] = true
			continue
		}
		if row.size > maxBlobDecompressedBytes {
			continue
		}
		est := max(row.size, 0)
		if !budget.takeBytes(est) {
			continue
		}
		reserved[cand.uid] = est
		want = append(want, cand.uid)
	}
	if len(want) == 0 {
		return len(added), false, nil
	}

	c.deadline(defaultIMAPBatchTimeout)
	err = s.fetchRemoteBodies(c.client, c.conn, want, reserved, budget, func(uid imap.UID, raw []byte) error {
		row := local[uid]
		rel, err := s.storeFetchedBodiesHeld(ctx, acct.WorkspaceID, acct.ID, m.folder.ID, []fetchedBody{{
			messageID: row.id, uidValidity: m.uidValidity, uid: int64(uid), raw: raw,
		}})
		if rel != nil {
			*releases = append(*releases, rel)
		}
		if err == nil {
			added[uid] = true
			c.deadline(defaultIMAPBatchTimeout)
		}
		return err
	})
	return len(added), false, err
}

// fetchRemoteBodies UID FETCHes BODY.PEEK[] for uids while enforcing the
// shared byte budget on actual bytes read from the wire, not just the
// server's advertised RFC822.SIZE. When a body exceeds the remaining budget,
// it stops reading without storing it and returns errRemoteBudgetExceeded.
func (s *Service) fetchRemoteBodies(
	client *imapclient.Client,
	conn net.Conn,
	uids []imap.UID,
	reserved map[imap.UID]int64,
	budget *remoteSearchBudget,
	store func(uid imap.UID, raw []byte) error,
) error {
	var uidSet imap.UIDSet
	for _, u := range uids {
		uidSet.AddNum(u)
	}
	cmd := client.Fetch(uidSet, &imap.FetchOptions{
		UID:         true,
		BodySection: []*imap.FetchItemBodySection{{Peek: true}},
	})
	abortFetch := func() {
		// Close the underlying socket before cmd.Close so go-imap's reader
		// unblocks immediately instead of draining the remaining server stream.
		if conn != nil {
			_ = conn.Close()
		}
		_ = cmd.Close()
	}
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
				var res int64
				if uid != 0 {
					res = reserved[uid]
				} else {
					for _, n := range reserved {
						res = max(res, n)
					}
				}
				readCap := min(int64(maxBlobDecompressedBytes), res+budget.remainingBytes())
				litSize := data.Literal.Size()
				b, err := io.ReadAll(io.LimitReader(data.Literal, readCap+1))
				if err != nil {
					_ = client.Close()
					return fmt.Errorf("read fetched message body: %w", err)
				}
				if int64(len(b)) > readCap {
					if readCap >= maxBlobDecompressedBytes {
						// Single message over the per-blob cap: drain and skip.
						drained, derr := io.Copy(io.Discard, data.Literal)
						if derr != nil {
							_ = client.Close()
							return fmt.Errorf("drain oversized message body: %w", derr)
						}
						if litSize > 0 && int64(len(b))+drained < litSize {
							_ = client.Close()
							return fmt.Errorf("drain oversized message body: %w", io.ErrUnexpectedEOF)
						}
						continue
					}
					budget.markLimited()
					abortFetch()
					return errRemoteBudgetExceeded
				}
				if litSize > 0 && int64(len(b)) < litSize {
					_ = client.Close()
					return fmt.Errorf("read fetched message body: %w", io.ErrUnexpectedEOF)
				}
				raw, ok = b, true
			}
		}
		if uid == 0 || !ok {
			continue
		}
		res, known := reserved[uid]
		if !known {
			continue
		}
		delete(reserved, uid)
		actual := int64(len(raw))
		if actual > res {
			if !budget.takeBytes(actual - res) {
				budget.refundBytes(res)
				abortFetch()
				return errRemoteBudgetExceeded
			}
		} else if actual < res {
			budget.refundBytes(res - actual)
		}
		if err := store(uid, raw); err != nil {
			_ = cmd.Close()
			return err
		}
	}
	if err := cmd.Close(); err != nil {
		return fmt.Errorf("imap fetch close: %w", err)
	}
	return nil
}
