package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"golang.org/x/net/publicsuffix"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// Learned inbound authentication filter thresholds (per Mail Account).
	//
	// Promotion requires:
	//   - >= 10 deduplicated cryptographic DKIM agreements total
	//   - >= 3 distinct eTLD+1 signing domains across those agreements
	//   - >= 10 recent incoming messages observed in the rolling window
	//   - >= 90% topmost Authentication-Results dominance across that window
	//     (counting incoming messages without an Authentication-Results header
	//     as non-matching)
	//   - zero cryptographic contradictions (one contradiction immediately resets)
	learnedFilterMinAgreements = 10
	learnedFilterMinDomains    = 3
	learnedFilterDominanceNum  = 9
	learnedFilterDominanceDen  = 10
	learnedFilterMinObserved   = 10
	learnedFilterWindowSize    = 20
	learnedFilterSeenCap       = 100
	learnedFilterBootstrapCap  = 25

	AuthFilterStatusNone     = "none"
	AuthFilterStatusLearning = "learning"
	AuthFilterStatusLearned  = "learned"
)

// MailAccountAuthFilter reports the read-only learned inbound mail filter state
// for a Mail Account.
type MailAccountAuthFilter struct {
	Status            string `json:"status" enum:"none,learning,learned" doc:"Whether Outpost has learned an inbound authentication filter for this Mail Account."`
	LearnedHostname   string `json:"learned_hostname,omitempty" doc:"Trusted Authentication-Results authserv-id learned for this Mail Account, when status is learned."`
	LearnedAt         string `json:"learned_at,omitempty" doc:"Timestamp (UTC RFC 3339) when the filter was learned."`
	CandidateHostname string `json:"candidate_hostname,omitempty" doc:"Topmost authserv-id currently being verified while status is learning."`
	AgreementCount    int64  `json:"agreement_count" doc:"Number of cryptographic DKIM agreements recorded for the active candidate or learned filter."`
	AgreedDomainCount int64  `json:"agreed_domain_count" doc:"Number of distinct organizational signing domains that agreed for the active candidate or learned filter."`
}

type authFilterState struct {
	trustedAuthservID   string
	learnedAt           string
	recentTopAuthserv   []string
	candidateAuthservID string
	agreementCount      int64
	agreedDomains       []string
	seenMessages        []string
}

func authFilterStateFromRow(r sqlcgen.MailAccountAuthFilter) authFilterState {
	return authFilterState{
		trustedAuthservID:   r.TrustedAuthservID,
		learnedAt:           r.LearnedAt,
		recentTopAuthserv:   decodeStringSlice(r.RecentTopAuthservJson),
		candidateAuthservID: r.CandidateAuthservID,
		agreementCount:      r.AgreementCount,
		agreedDomains:       decodeStringSlice(r.AgreedDomainsJson),
		seenMessages:        decodeStringSlice(r.SeenMessagesJson),
	}
}

func authFilterResourceFromRow(r *sqlcgen.MailAccountAuthFilter) *MailAccountAuthFilter {
	if r == nil {
		return nil
	}
	st := authFilterStateFromRow(*r)
	return st.toResource()
}

func (st authFilterState) toResource() *MailAccountAuthFilter {
	switch {
	case st.trustedAuthservID != "":
		return &MailAccountAuthFilter{
			Status:            AuthFilterStatusLearned,
			LearnedHostname:   st.trustedAuthservID,
			LearnedAt:         st.learnedAt,
			AgreementCount:    st.agreementCount,
			AgreedDomainCount: int64(len(st.agreedDomains)),
		}
	case st.candidateAuthservID != "" && st.agreementCount > 0:
		return &MailAccountAuthFilter{
			Status:            AuthFilterStatusLearning,
			CandidateHostname: st.candidateAuthservID,
			AgreementCount:    st.agreementCount,
			AgreedDomainCount: int64(len(st.agreedDomains)),
		}
	default:
		return &MailAccountAuthFilter{
			Status: AuthFilterStatusNone,
		}
	}
}

type authFilterObservation struct {
	// messageKey deduplicates repeated observations of the same message
	// (typically raw blob SHA-256 or message ID).
	messageKey string
	// topAuthserv is the normalized topmost Authentication-Results authserv-id,
	// or "" when the message has no valid non-bare Authentication-Results header.
	topAuthserv string
	// staticMatched is true when the topmost header already matched a built-in
	// provider preset or the account's IMAP/POP3 host domain.
	staticMatched bool
	// agreedDomains lists eTLD+1 organizational domains where the topmost
	// Authentication-Results header claimed dkim=pass AND Outpost's direct DKIM
	// check cryptographically verified the signature.
	agreedDomains []string
	// contradicted is true when the topmost Authentication-Results header
	// claimed dkim=pass for a domain where Outpost proved a contradiction
	// (no matching DKIM-Signature header, or key fetched and crypto verification failed).
	contradicted bool
}

// buildAuthFilterObservation compares the topmost Authentication-Results header
// against Outpost's direct DKIM verification outcome for one message.
func buildAuthFilterObservation(messageKey string, top topAuthResultsSummary, staticMatcher AuthservMatcher, dkimRes dkimVerifyOutcome) authFilterObservation {
	staticMatched := false
	if top.hasTopHeader {
		if top.bare && staticMatcher.allowBareExchange {
			staticMatched = true
		} else if top.topAuthserv != "" && staticMatcher.Match(top.topAuthserv) {
			staticMatched = true
		}
	}

	obs := authFilterObservation{
		messageKey:    strings.TrimSpace(messageKey),
		topAuthserv:   top.topAuthserv,
		staticMatched: staticMatched,
	}
	if staticMatched || top.topAuthserv == "" || !dkimRes.Evaluated || len(top.claimedDKIMPass) == 0 {
		return obs
	}

	for _, claimed := range top.claimedDKIMPass {
		if slices.Contains(dkimRes.PassingDomains, claimed) {
			if org, err := publicsuffix.EffectiveTLDPlusOne(claimed); err == nil && org != "" {
				if !slices.Contains(obs.agreedDomains, org) {
					obs.agreedDomains = append(obs.agreedDomains, org)
				}
			}
			continue
		}
		// Claimed dkim=pass for a domain with no DKIM-Signature header at all,
		// or where Outpost fetched the public key and crypto verification failed.
		if !slices.Contains(dkimRes.PresentSigDomains, claimed) || slices.Contains(dkimRes.CryptoFailedDomains, claimed) {
			obs.contradicted = true
		}
	}
	if obs.contradicted {
		obs.agreedDomains = nil
	}
	return obs
}

// applyObservation updates st with one incoming message observation.
// It returns whether persisted state changed, whether a filter was just
// promoted to trusted, and whether a previously trusted filter was demoted/reset.
func (st *authFilterState) applyObservation(obs authFilterObservation, nowStr string) (changed, promoted, demoted bool) {
	if obs.messageKey == "" || slices.Contains(st.seenMessages, obs.messageKey) {
		return false, false, false
	}

	beforeTrusted := st.trustedAuthservID
	beforeCandidate := st.candidateAuthservID
	beforeAgreements := st.agreementCount
	beforeDomains := len(st.agreedDomains)
	beforeWindow := slices.Clone(st.recentTopAuthserv)

	// Record message key in bounded deduplication ring.
	st.seenMessages = appendCapped(st.seenMessages, obs.messageKey, learnedFilterSeenCap)

	// Always record topmost authserv-id (including "" for headerless mail) into
	// the rolling dominance window so headerless hosts cannot be gamed by a few
	// attacker-injected headers and provider filter switches are detected.
	st.recentTopAuthserv = appendCapped(st.recentTopAuthserv, obs.topAuthserv, learnedFilterWindowSize)

	// Check if a previously trusted filter has dropped below 90% topmost share
	// (e.g. the mail host switched to a different inbound filtering gateway).
	if st.trustedAuthservID != "" && len(st.recentTopAuthserv) >= learnedFilterMinObserved {
		if !meetsDominanceThreshold(st.recentTopAuthserv, st.trustedAuthservID) {
			st.trustedAuthservID = ""
			st.learnedAt = ""
			if st.candidateAuthservID == beforeTrusted {
				st.candidateAuthservID = ""
				st.agreementCount = 0
				st.agreedDomains = nil
			}
			demoted = true
		}
	}

	// Static preset/host headers need no learning or contradiction tracking.
	if obs.staticMatched {
		changed = st.stateChanged(beforeTrusted, beforeCandidate, beforeAgreements, beforeDomains, beforeWindow)
		return changed, false, demoted
	}

	// Cryptographic contradiction immediately resets trust/progress for that authserv-id.
	if obs.contradicted && obs.topAuthserv != "" {
		if st.trustedAuthservID == obs.topAuthserv {
			st.trustedAuthservID = ""
			st.learnedAt = ""
			demoted = true
		}
		if st.candidateAuthservID == obs.topAuthserv {
			st.candidateAuthservID = ""
			st.agreementCount = 0
			st.agreedDomains = nil
		}
		changed = st.stateChanged(beforeTrusted, beforeCandidate, beforeAgreements, beforeDomains, beforeWindow)
		return changed, false, demoted
	}

	// Cryptographic DKIM agreement teaches Part B.
	if obs.topAuthserv != "" && len(obs.agreedDomains) > 0 && st.trustedAuthservID == "" {
		if st.candidateAuthservID == "" {
			st.candidateAuthservID = obs.topAuthserv
			st.agreementCount = 1
			st.agreedDomains = slices.Clone(obs.agreedDomains)
		} else if st.candidateAuthservID == obs.topAuthserv {
			st.agreementCount++
			for _, dom := range obs.agreedDomains {
				if !slices.Contains(st.agreedDomains, dom) {
					st.agreedDomains = append(st.agreedDomains, dom)
				}
			}
		} else if isWindowPlurality(st.recentTopAuthserv, obs.topAuthserv) {
			// Only switch candidates when the new authserv-id is actually the
			// plurality in recent incoming mail, so a stray spoofed header
			// cannot wipe out an honest candidate's progress.
			st.candidateAuthservID = obs.topAuthserv
			st.agreementCount = 1
			st.agreedDomains = slices.Clone(obs.agreedDomains)
		}

		// Check promotion criteria.
		if st.candidateAuthservID != "" &&
			st.agreementCount >= learnedFilterMinAgreements &&
			len(st.agreedDomains) >= learnedFilterMinDomains &&
			len(st.recentTopAuthserv) >= learnedFilterMinObserved &&
			meetsDominanceThreshold(st.recentTopAuthserv, st.candidateAuthservID) {
			st.trustedAuthservID = st.candidateAuthservID
			st.learnedAt = nowStr
			promoted = true
		}
	}

	changed = st.stateChanged(beforeTrusted, beforeCandidate, beforeAgreements, beforeDomains, beforeWindow)
	return changed, promoted, demoted
}

func (st *authFilterState) stateChanged(
	beforeTrusted, beforeCandidate string,
	beforeAgreements int64,
	beforeDomains int,
	beforeWindow []string,
) bool {
	if st.trustedAuthservID != beforeTrusted ||
		st.candidateAuthservID != beforeCandidate ||
		st.agreementCount != beforeAgreements ||
		len(st.agreedDomains) != beforeDomains ||
		!slices.Equal(st.recentTopAuthserv, beforeWindow) {
		return true
	}
	return false
}

func meetsDominanceThreshold(window []string, candidate string) bool {
	if len(window) == 0 || candidate == "" {
		return false
	}
	matches := 0
	for _, entry := range window {
		if entry == candidate {
			matches++
		}
	}
	return matches*learnedFilterDominanceDen >= len(window)*learnedFilterDominanceNum
}

func isWindowPlurality(window []string, candidate string) bool {
	if len(window) == 0 || candidate == "" {
		return false
	}
	counts := make(map[string]int, 4)
	for _, entry := range window {
		if entry == "" {
			continue
		}
		counts[entry]++
	}
	candCount := counts[candidate]
	if candCount == 0 {
		return false
	}
	for other, c := range counts {
		if other != candidate && c >= candCount {
			return false
		}
	}
	return true
}

func appendCapped(slice []string, item string, capLen int) []string {
	slice = append(slice, item)
	if len(slice) > capLen {
		slice = slice[len(slice)-capLen:]
	}
	return slice
}

func encodeStringSliceJSON(items []string) string {
	if len(items) == 0 {
		return "[]"
	}
	b, err := json.Marshal(items)
	if err != nil {
		return "[]"
	}
	return string(b)
}

// dkimDNSVerificationEnabled reports whether direct DKIM DNS lookups are
// enabled by Instance configuration (default true).
func (s *Service) dkimDNSVerificationEnabled() bool {
	if s.config == nil {
		return true
	}
	cfg := s.config()
	if cfg == nil {
		return true
	}
	return cfg.MailDKIMDNSVerification
}

// loadAccountTrustedAuthservID returns the currently promoted learned
// authserv-id for accountID (or "" if none is learned).
func (s *Service) loadAccountTrustedAuthservID(ctx context.Context, workspaceID, accountID string) string {
	row, err := s.store.Queries().GetMailAccountAuthFilter(ctx, sqlcgen.GetMailAccountAuthFilterParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return ""
	}
	return row.TrustedAuthservID
}

// loadAccountAuthFilterState returns the persisted learning state for accountID.
func (s *Service) loadAccountAuthFilterState(ctx context.Context, workspaceID, accountID string) (authFilterState, bool) {
	row, err := s.store.Queries().GetMailAccountAuthFilter(ctx, sqlcgen.GetMailAccountAuthFilterParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return authFilterState{}, false
	}
	return authFilterStateFromRow(row), true
}

// recordAuthFilterObservationsTx applies a slice of incoming message
// observations to accountID's learned filter state inside an existing write tx.
// Returns the resulting trusted authserv-id and whether a filter was promoted or demoted.
func (s *Service) recordAuthFilterObservationsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, accountID string,
	observations []authFilterObservation,
) (trustedAuthservID string, promoted, demoted bool, err error) {
	if len(observations) == 0 {
		return "", false, false, nil
	}
	var st authFilterState
	existing, gerr := q.GetMailAccountAuthFilter(ctx, sqlcgen.GetMailAccountAuthFilterParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if gerr != nil && !errors.Is(gerr, sql.ErrNoRows) {
		return "", false, false, gerr
	}
	if gerr == nil {
		st = authFilterStateFromRow(existing)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	anyChanged := false
	for _, obs := range observations {
		ch, pr, dm := st.applyObservation(obs, nowStr)
		if ch {
			anyChanged = true
		}
		if pr {
			promoted = true
		}
		if dm {
			demoted = true
		}
	}
	if !anyChanged {
		return st.trustedAuthservID, promoted, demoted, nil
	}

	if _, err := q.UpsertMailAccountAuthFilter(ctx, sqlcgen.UpsertMailAccountAuthFilterParams{
		WorkspaceID:           workspaceID,
		MailAccountID:         accountID,
		TrustedAuthservID:     st.trustedAuthservID,
		LearnedAt:             st.learnedAt,
		RecentTopAuthservJson: encodeStringSliceJSON(st.recentTopAuthserv),
		CandidateAuthservID:   st.candidateAuthservID,
		AgreementCount:        st.agreementCount,
		AgreedDomainsJson:     encodeStringSliceJSON(st.agreedDomains),
		SeenMessagesJson:      encodeStringSliceJSON(st.seenMessages),
		UpdatedAt:             nowStr,
	}); err != nil {
		return "", false, false, err
	}
	return st.trustedAuthservID, promoted, demoted, nil
}

// recordAuthFilterObservations persists observations for accountID in one write
// transaction and notifies sync listeners if a filter was promoted or demoted.
func (s *Service) recordAuthFilterObservations(
	ctx context.Context,
	workspaceID, accountID string,
	observations []authFilterObservation,
) (trustedAuthservID string, promoted, demoted bool) {
	if len(observations) == 0 {
		return "", false, false
	}
	var acctChange wsync.Change
	var notifyAcct bool
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rerr error
		trustedAuthservID, promoted, demoted, rerr = s.recordAuthFilterObservationsTx(ctx, q, workspaceID, accountID, observations)
		if rerr != nil {
			return rerr
		}
		if promoted || demoted {
			if acct, aerr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
				WorkspaceID: workspaceID,
				ID:          accountID,
			}); aerr == nil {
				ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "mail",
					ResourceType: "mail_account",
					ResourceID:   acct.ID,
					Op:           wsync.OpUpsert,
					ETag:         mailAccountETag(acct.ID, acct.Version),
				})
				if cerr != nil {
					return cerr
				}
				acctChange = ch
				notifyAcct = true
			}
		}
		return nil
	})
	if err != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "record mail auth filter observations failed", "account_id", accountID, "error", err)
		}
		return "", false, false
	}
	if notifyAcct && s.syncSvc != nil {
		s.syncSvc.NotifyChange(acctChange)
	}
	return trustedAuthservID, promoted, demoted
}

// evaluateMessageAuthHybrid runs the full hybrid A/B sender verification for a
// message without writing to SQLite (returning the optional Part B observation
// so callers can batch SQLite writes).
func (s *Service) evaluateMessageAuthHybrid(
	ctx context.Context,
	provider, imapHost, learnedAuthservID, folderRole, messageKey string,
	raw []byte,
	hasFullBody bool,
) (TrustedAuthResult, *authFilterObservation) {
	staticMatcher := AuthservMatcherForAccount(provider, imapHost)
	fullMatcher := AuthservMatcherForAccountWithLearned(provider, imapHost, learnedAuthservID)
	auth := ParseTrustedAuthResults(raw, fullMatcher)

	top := extractTopAuthResults(raw, staticMatcher.allowBareExchange)
	eligibleForLearning := isAutoApplyEligibleFolderRole(folderRole) && messageKey != ""

	// Check whether topmost header already matched a static preset/host rule or
	// the currently learned filter.
	staticMatched := top.hasTopHeader && ((top.bare && staticMatcher.allowBareExchange) || (top.topAuthserv != "" && staticMatcher.Match(top.topAuthserv)))
	learnedMatched := !staticMatched && learnedAuthservID != "" && top.topAuthserv == learnedAuthservID

	var dkimRes dkimVerifyOutcome
	needDirectDKIM := hasFullBody && s.dkimDNSVerificationEnabled() && !staticMatched && !learnedMatched
	if needDirectDKIM {
		if v := s.dkimVerifierInstance(); v != nil {
			dkimRes = v.VerifyMessage(ctx, raw)
			if dkimRes.SenderVerified {
				auth.SenderVerified = true
			}
			if dkimRes.ListUnsubscribeDKIMOK {
				auth.ListUnsubscribeDKIMOK = true
			}
		}
	}

	if !eligibleForLearning {
		return auth, nil
	}
	obs := buildAuthFilterObservation(messageKey, top, staticMatcher, dkimRes)
	return auth, &obs
}

// bootstrapAccountAuthFilterFromCache performs a one-time, zero-IMAP-fetch
// learning pass over up to learnedFilterBootstrapCap recent locally cached
// incoming blobs for an existing account that has never been observed yet.
// This lets upgraded accounts (such as DreamHost/MailChannels) learn their
// inbound filter immediately on the first sync without waiting for 10 new emails.
func (s *Service) bootstrapAccountAuthFilterFromCache(ctx context.Context, workspaceID string, acct sqlcgen.GetMailAccountForSyncRow) {
	if !s.dkimDNSVerificationEnabled() {
		return
	}
	if _, exists := s.loadAccountAuthFilterState(ctx, workspaceID, acct.ID); exists {
		return
	}
	bs, err := s.BlobStore()
	if err != nil {
		return
	}
	rows, err := s.store.Queries().ListRecentCachedIncomingMessagesForAccount(ctx, sqlcgen.ListRecentCachedIncomingMessagesForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: acct.ID,
		PageLimit:     learnedFilterBootstrapCap,
	})
	if err != nil || len(rows) == 0 {
		return
	}

	staticMatcher := AuthservMatcherForAccount(acct.Provider, acct.ImapHost)
	observations := make([]authFilterObservation, 0, len(rows))
	for _, r := range rows {
		if ctx.Err() != nil {
			break
		}
		raw, err := bs.Get(workspaceID, r.RawBlobSha256)
		if err != nil || len(raw) == 0 {
			continue
		}
		top := extractTopAuthResults(raw, staticMatcher.allowBareExchange)
		staticMatched := top.hasTopHeader && ((top.bare && staticMatcher.allowBareExchange) || (top.topAuthserv != "" && staticMatcher.Match(top.topAuthserv)))
		var dkimRes dkimVerifyOutcome
		if !staticMatched {
			if v := s.dkimVerifierInstance(); v != nil {
				dkimRes = v.VerifyMessage(ctx, raw)
			}
		}
		obs := buildAuthFilterObservation(r.RawBlobSha256, top, staticMatcher, dkimRes)
		observations = append(observations, obs)
	}
	if len(observations) > 0 {
		s.recordAuthFilterObservations(ctx, workspaceID, acct.ID, observations)
	}
}

// ResetAccountAuthFilter clears any learned inbound authentication filter and
// observation state for accountID, returning the updated MailAccountResource.
func (s *Service) ResetAccountAuthFilter(ctx context.Context, workspaceID, userID, accountID string) (MailAccountResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	var (
		res    MailAccountResource
		change wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		row, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		if _, err := q.DeleteMailAccountAuthFilter(ctx, sqlcgen.DeleteMailAccountAuthFilterParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		}); err != nil {
			return err
		}
		res = accountFromRow(row)
		if err := attachPOP3TrashUsageTx(ctx, q, workspaceID, &res); err != nil {
			return err
		}
		if row.Protocol == protocolIMAP {
			if st, serr := q.GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
				WorkspaceID:   workspaceID,
				MailAccountID: accountID,
			}); serr == nil {
				res.SearchArchive = searchArchiveFromState(row.Protocol, &st)
			} else if !errors.Is(serr, sql.ErrNoRows) {
				return serr
			}
		}
		res.AuthFilter = &MailAccountAuthFilter{Status: AuthFilterStatusNone}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   row.ID,
			Op:           wsync.OpUpsert,
			ETag:         res.ETag,
		})
		if err != nil {
			return err
		}
		change = ch
		return nil
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	s.clearUnverifiedAuthCacheForAccount(accountID)
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	return res, nil
}
