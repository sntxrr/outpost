package mail

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// Reason tags returned with Move picker filing suggestions.
const (
	FolderSuggestionReasonSameSubject = "same_subject"
	FolderSuggestionReasonMailingList = "mailing_list"
	FolderSuggestionReasonSender      = "sender"
	FolderSuggestionReasonDomain      = "domain"
)

const (
	// Per-account bounds enforced when recording manual moves into mail_move_history.
	maxMoveHistoryPerAccount = 500
	maxMoveHistoryAge        = 180 * 24 * time.Hour

	// Suggestion endpoint bounds.
	maxSuggestionBulkRows        = 50
	maxSuggestedFolders          = 3
	maxRecentMoveFolders         = 4
	maxCustomFoldersToScan       = 100
	maxTotalCustomMessagesToScan = 2000
	minCustomMessagesPerFolder   = 20
	maxCustomMessagesPerFolder   = 200

	// Signal base weights chosen so specificity tiers stay cleanly separated:
	// same_subject (70..140] > mailing_list (25..50] > sender (8..16] > domain (3..6].
	weightSameSubject = 140.0
	weightMailingList = 50.0
	weightSender      = 16.0
	weightDomain      = 6.0

	// Source multipliers and half-lives (days) for recency decay.
	manualMoveMultiplier        = 1.5
	manualMoveHalfLifeDays      = 30.0
	manualMoveDecayFloor        = 0.10
	existingContentMultiplier   = 1.0
	existingContentHalfLifeDays = 90.0
	existingContentDecayFloor   = 0.15
)

// consumerWebmailDomains lists common shared public email providers whose domain
// alone is never used for domain-only folder inference (exact sender and subject
// matches still apply).
var consumerWebmailDomains = map[string]struct{}{
	"gmail.com":       {},
	"googlemail.com":  {},
	"outlook.com":     {},
	"outlook.co.uk":   {},
	"outlook.de":      {},
	"outlook.fr":      {},
	"outlook.jp":      {},
	"hotmail.com":     {},
	"hotmail.co.uk":   {},
	"hotmail.fr":      {},
	"hotmail.de":      {},
	"hotmail.it":      {},
	"hotmail.es":      {},
	"live.com":        {},
	"live.co.uk":      {},
	"live.fr":         {},
	"live.de":         {},
	"msn.com":         {},
	"icloud.com":      {},
	"me.com":          {},
	"mac.com":         {},
	"yahoo.com":       {},
	"yahoo.co.uk":     {},
	"yahoo.co.jp":     {},
	"yahoo.fr":        {},
	"yahoo.de":        {},
	"yahoo.ca":        {},
	"ymail.com":       {},
	"rocketmail.com":  {},
	"aol.com":         {},
	"proton.me":       {},
	"protonmail.com":  {},
	"pm.me":           {},
	"fastmail.com":    {},
	"fastmail.fm":     {},
	"gmx.com":         {},
	"gmx.net":         {},
	"gmx.de":          {},
	"gmx.at":          {},
	"gmx.ch":          {},
	"web.de":          {},
	"t-online.de":     {},
	"mail.com":        {},
	"zoho.com":        {},
	"zohomail.com":    {},
	"hey.com":         {},
	"tutanota.com":    {},
	"tuta.com":        {},
	"tuta.io":         {},
	"orange.fr":       {},
	"wanadoo.fr":      {},
	"free.fr":         {},
	"laposte.net":     {},
	"sfr.fr":          {},
	"btinternet.com":  {},
	"sky.com":         {},
	"virginmedia.com": {},
	"yandex.com":      {},
	"yandex.ru":       {},
	"mail.ru":         {},
	"bk.ru":           {},
	"inbox.ru":        {},
	"list.ru":         {},
	"qq.com":          {},
	"163.com":         {},
	"126.com":         {},
	"naver.com":       {},
	"daum.net":        {},
	"hanmail.net":     {},
	"libero.it":       {},
	"virgilio.it":     {},
	"seznam.cz":       {},
	"wp.pl":           {},
	"onet.pl":         {},
	"o2.pl":           {},
	"comcast.net":     {},
	"verizon.net":     {},
	"att.net":         {},
	"sbcglobal.net":   {},
}

// MailFolderSuggestionsParams specifies the Mail Account, optional source folder,
// and selected messages or conversations to rank destination folders for.
type MailFolderSuggestionsParams struct {
	AccountID      string
	SourceFolderID string
	MessageIDs     []string
	ThreadIDs      []string
}

// MailFolderSuggestion is one server-ranked custom folder suggestion for the Move picker.
type MailFolderSuggestion struct {
	FolderID string `json:"folder_id" doc:"Suggested custom folder identifier (mfl_...)."`
	Reason   string `json:"reason" enum:"same_subject,mailing_list,sender,domain" doc:"Primary signal that ranked this folder."`
}

// MailFolderSuggestionsResponse carries top Suggested custom folders and
// cross-device Recent folders for a Mail Account.
type MailFolderSuggestionsResponse struct {
	Suggested []MailFolderSuggestion `json:"suggested" nullable:"false" doc:"Up to 3 ranked custom folders for the selected mail."`
	Recent    []string               `json:"recent" nullable:"false" doc:"Up to 4 recently used destination folder IDs (mfl_...) for this Mail Account, newest first."`
}

// isRecordableMoveDestRole reports whether a manual Move picker or drag-and-drop
// move into a folder with role should be recorded in mail_move_history.
// System destinations Trash, Spam, Inbox, Snoozed, Drafts, and Sent are excluded.
func isRecordableMoveDestRole(role string) bool {
	return role == "" || role == RoleArchive
}

// isConsumerWebmailDomain reports whether domain is a shared public webmail
// provider excluded from domain-only inference.
func isConsumerWebmailDomain(domain string) bool {
	_, ok := consumerWebmailDomains[strings.ToLower(strings.TrimSpace(domain))]
	return ok
}

// normalizeMoveSubject strips leading Re:/Fwd:/Fw: prefixes (repeatedly, case-
// insensitively, including optional bracketed/parenthesized counts like Re[2]:),
// collapses whitespace, and lowercases the result. Empty results return "".
func normalizeMoveSubject(subject string) string {
	s := strings.TrimSpace(subject)
	for s != "" {
		next, stripped := stripSubjectPrefix(s)
		if !stripped {
			break
		}
		s = strings.TrimSpace(next)
	}
	if s == "" {
		return ""
	}
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

func stripSubjectPrefix(s string) (string, bool) {
	lower := strings.ToLower(s)
	var rest string
	switch {
	case strings.HasPrefix(lower, "fwd"):
		rest = s[3:]
	case strings.HasPrefix(lower, "re"):
		rest = s[2:]
	case strings.HasPrefix(lower, "fw"):
		rest = s[2:]
	default:
		return s, false
	}
	rest = strings.TrimLeft(rest, " \t")
	// Handle optional numbered reply/forward prefixes such as Re[2]: or Re (2):.
	if len(rest) > 0 && (rest[0] == '[' || rest[0] == '(') {
		closeChar := byte(']')
		if rest[0] == '(' {
			closeChar = ')'
		}
		end := strings.IndexByte(rest, closeChar)
		if end > 1 {
			allDigits := true
			for i := 1; i < end; i++ {
				if rest[i] < '0' || rest[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				rest = strings.TrimLeft(rest[end+1:], " \t")
			}
		}
	}
	if strings.HasPrefix(rest, ":") {
		return rest[1:], true
	}
	return s, false
}

// normalizeMoveSender returns the lowercased trimmed email address and its domain.
func normalizeMoveSender(fromAddr string) (addr, domain string) {
	addr = strings.ToLower(strings.TrimSpace(fromAddr))
	if addr == "" {
		return "", ""
	}
	at := strings.LastIndexByte(addr, '@')
	if at <= 0 || at == len(addr)-1 {
		return addr, ""
	}
	domain = strings.TrimRight(strings.TrimSpace(addr[at+1:]), ".")
	return addr, domain
}

// normalizeMoveListID canonicalizes a List-Id header to its lowercased angle-
// bracket identifier when present, or the lowercased trimmed value otherwise.
func normalizeMoveListID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if inner := extractAngleBracketToken(trimmed); inner != "" {
		return strings.ToLower(strings.TrimSpace(inner))
	}
	return strings.ToLower(trimmed)
}

func recordManualMoveHistoryTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	m sqlcgen.MailMessage,
	destFolderID string,
	movedAt string,
) (int64, error) {
	addr, domain := normalizeMoveSender(m.FromAddress)
	return q.InsertMailMoveHistory(ctx, sqlcgen.InsertMailMoveHistoryParams{
		WorkspaceID:       workspaceID,
		MailAccountID:     m.MailAccountID,
		FolderID:          destFolderID,
		MessageID:         m.ID,
		SenderAddress:     addr,
		SenderDomain:      domain,
		ListID:            normalizeMoveListID(m.ListID),
		NormalizedSubject: normalizeMoveSubject(m.Subject),
		MovedAt:           movedAt,
	})
}

func pruneMoveHistoryForAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, now time.Time) error {
	cutoff := db.FormatTime(now.UTC().Add(-maxMoveHistoryAge))
	if err := q.PruneMailMoveHistoryByAge(ctx, sqlcgen.PruneMailMoveHistoryByAgeParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
		Cutoff:        cutoff,
	}); err != nil {
		return err
	}
	return q.PruneMailMoveHistoryByCount(ctx, sqlcgen.PruneMailMoveHistoryByCountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
		MaxRows:       maxMoveHistoryPerAccount,
	})
}

func revertMoveHistoryTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	undoneMessages []sqlcgen.MailMessage,
	revertIDs []int64,
) error {
	if len(undoneMessages) == 0 || len(revertIDs) == 0 {
		return nil
	}
	msgIDs := make([]string, 0, len(undoneMessages))
	for _, m := range undoneMessages {
		msgIDs = append(msgIDs, m.ID)
	}
	return q.DeleteMailMoveHistoryByIDsForMessages(ctx, sqlcgen.DeleteMailMoveHistoryByIDsForMessagesParams{
		WorkspaceID: workspaceID,
		Ids:         revertIDs,
		MessageIds:  msgIDs,
	})
}

type suggestionTarget struct {
	folderID string
	subject  string
	listID   string
	sender   string
	domain   string
}

type folderEvidence struct {
	subjects    map[string]float64
	listIDs     map[string]float64
	senders     map[string]float64
	domains     map[string]float64
	lastMovedAt string
}

func (e *folderEvidence) add(subject, listID, sender, domain string, weight float64) {
	if subject != "" {
		if e.subjects == nil {
			e.subjects = make(map[string]float64)
		}
		e.subjects[subject] += weight
	}
	if listID != "" {
		if e.listIDs == nil {
			e.listIDs = make(map[string]float64)
		}
		e.listIDs[listID] += weight
	}
	if sender != "" {
		if e.senders == nil {
			e.senders = make(map[string]float64)
		}
		e.senders[sender] += weight
	}
	if domain != "" && !isConsumerWebmailDomain(domain) {
		if e.domains == nil {
			e.domains = make(map[string]float64)
		}
		e.domains[domain] += weight
	}
}

func recencyDecay(now time.Time, ts string, halfLifeDays, floor float64) float64 {
	if ts == "" {
		return floor
	}
	parsed, err := time.Parse(db.TimestampFormat, ts)
	if err != nil {
		parsed, err = time.Parse(time.RFC3339Nano, ts)
		if err != nil {
			return floor
		}
	}
	ageDays := now.Sub(parsed).Hours() / 24.0
	if ageDays <= 0 {
		return 1.0
	}
	d := math.Pow(0.5, ageDays/halfLifeDays)
	if d < floor {
		return floor
	}
	return d
}

// signalScore maps positive evidence weight into (0.5*base, base] with smooth
// diminishing returns, preserving specificity ordering across tiers while
// letting stronger/newer evidence win within a tier.
func signalScore(base, evidence float64) float64 {
	if evidence <= 0 {
		return 0
	}
	return base * (0.5 + 0.5*(1.0-math.Exp(-0.8*evidence)))
}

// pickThreadRepresentative selects one representative message for a thread so
// each selected conversation contributes one vote in bulk selection scoring.
func pickThreadRepresentative(rows []sqlcgen.ListMailSuggestionMessagesByThreadsRow, sourceFolderID string) (sqlcgen.ListMailSuggestionMessagesByThreadsRow, bool) {
	if len(rows) == 0 {
		return sqlcgen.ListMailSuggestionMessagesByThreadsRow{}, false
	}
	if sourceFolderID != "" {
		for _, r := range rows {
			if r.FolderID == sourceFolderID && r.IsDraft == 0 {
				return r, true
			}
		}
		for _, r := range rows {
			if r.FolderID == sourceFolderID {
				return r, true
			}
		}
	}
	// Prefer newest incoming non-draft message outside Sent/Trash/Spam so a
	// user's own reply in Sent does not mask the correspondent's address.
	for _, r := range rows {
		if r.IsDraft == 0 && r.FolderRole != RoleDrafts && r.FolderRole != RoleSent && !hiddenRole(r.FolderRole) {
			return r, true
		}
	}
	for _, r := range rows {
		if r.IsDraft == 0 && r.FolderRole != RoleDrafts {
			return r, true
		}
	}
	return rows[0], true
}

func reasonPriority(reason string) int {
	switch reason {
	case FolderSuggestionReasonSameSubject:
		return 4
	case FolderSuggestionReasonMailingList:
		return 3
	case FolderSuggestionReasonSender:
		return 2
	case FolderSuggestionReasonDomain:
		return 1
	default:
		return 0
	}
}

// SuggestMoveFolders computes up to 3 hybrid Suggested custom folders (with
// reason tags) and up to 4 cross-device Recent folders for a Mail Account.
func (s *Service) SuggestMoveFolders(ctx context.Context, workspaceID string, p MailFolderSuggestionsParams) (MailFolderSuggestionsResponse, error) {
	if !id.IsValid(id.PrefixMailAccount, p.AccountID) {
		return MailFolderSuggestionsResponse{}, ErrAccountNotFound
	}
	if p.SourceFolderID != "" && !id.IsValid(id.PrefixMailFolder, p.SourceFolderID) {
		return MailFolderSuggestionsResponse{}, ErrFolderNotFound
	}

	resp := MailFolderSuggestionsResponse{
		Suggested: []MailFolderSuggestion{},
		Recent:    []string{},
	}
	now := s.clock.Now().UTC()

	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          p.AccountID,
		}); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrAccountNotFound
			}
			return err
		}

		folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
			WorkspaceID:   workspaceID,
			MailAccountID: p.AccountID,
		})
		if err != nil {
			return err
		}

		folderByID := make(map[string]sqlcgen.MailFolder, len(folders))
		for _, f := range folders {
			folderByID[f.ID] = f
		}
		if p.SourceFolderID != "" {
			if _, ok := folderByID[p.SourceFolderID]; !ok {
				return ErrFolderNotFound
			}
		}

		targets, err := loadSuggestionTargetsTx(ctx, q, workspaceID, p)
		if err != nil {
			return err
		}

		excludedFolderID := p.SourceFolderID
		if excludedFolderID == "" && len(targets) > 0 {
			shared := targets[0].folderID
			allSame := shared != ""
			for _, t := range targets[1:] {
				if t.folderID != shared {
					allSame = false
					break
				}
			}
			if allSame {
				excludedFolderID = shared
			}
		}

		history, err := q.ListMailMoveHistoryForAccount(ctx, sqlcgen.ListMailMoveHistoryForAccountParams{
			WorkspaceID:   workspaceID,
			MailAccountID: p.AccountID,
		})
		if err != nil {
			return err
		}

		// Cross-device Recent folders (up to 4 distinct selectable destinations
		// excluding the explicit source folder and non-recordable system roles).
		recentSeen := make(map[string]bool, maxRecentMoveFolders)
		for _, h := range history {
			if len(resp.Recent) >= maxRecentMoveFolders {
				break
			}
			if !h.FolderSelectable || (p.SourceFolderID != "" && h.FolderID == p.SourceFolderID) || !isRecordableMoveDestRole(h.FolderRole) {
				continue
			}
			if recentSeen[h.FolderID] {
				continue
			}
			recentSeen[h.FolderID] = true
			resp.Recent = append(resp.Recent, h.FolderID)
		}

		// Selectable custom folders eligible for Suggested (all system roles and
		// source folder excluded).
		candidateFolders := make([]sqlcgen.MailFolder, 0, len(folders))
		candidateSet := make(map[string]sqlcgen.MailFolder, len(folders))
		for _, f := range folders {
			if !f.Selectable || f.Role != "" || f.ID == excludedFolderID {
				continue
			}
			candidateFolders = append(candidateFolders, f)
			candidateSet[f.ID] = f
		}

		if len(targets) == 0 || len(candidateFolders) == 0 {
			return nil
		}

		evidenceByFolder := make(map[string]*folderEvidence, len(candidateFolders))
		ensureEv := func(folderID string) *folderEvidence {
			ev, ok := evidenceByFolder[folderID]
			if !ok {
				ev = &folderEvidence{}
				evidenceByFolder[folderID] = ev
			}
			return ev
		}

		// 1. Add manual move history evidence (with recency decay).
		for _, h := range history {
			if _, ok := candidateSet[h.FolderID]; !ok {
				continue
			}
			ev := ensureEv(h.FolderID)
			if h.MovedAt > ev.lastMovedAt {
				ev.lastMovedAt = h.MovedAt
			}
			w := manualMoveMultiplier * recencyDecay(now, h.MovedAt, manualMoveHalfLifeDays, manualMoveDecayFloor)
			ev.add(h.NormalizedSubject, h.ListID, h.SenderAddress, h.SenderDomain, w)
		}

		// 2. Add existing custom-folder contents (zero cold-start immediately after sync).
		scanFolders := candidateFolders
		if len(scanFolders) > maxCustomFoldersToScan {
			scanFolders = slices.Clone(candidateFolders)
			slices.SortFunc(scanFolders, func(a, b sqlcgen.MailFolder) int {
				if c := strings.Compare(b.UpdatedAt, a.UpdatedAt); c != 0 {
					return c
				}
				return strings.Compare(a.ID, b.ID)
			})
			scanFolders = scanFolders[:maxCustomFoldersToScan]
		}
		perFolderLimit := maxTotalCustomMessagesToScan / len(scanFolders)
		perFolderLimit = max(minCustomMessagesPerFolder, min(maxCustomMessagesPerFolder, perFolderLimit))

		for _, f := range scanFolders {
			msgs, err := q.ListMailMessagesForSuggestionFolder(ctx, sqlcgen.ListMailMessagesForSuggestionFolderParams{
				WorkspaceID: workspaceID,
				FolderID:    f.ID,
				MaxRows:     int64(perFolderLimit),
			})
			if err != nil {
				return err
			}
			if len(msgs) == 0 {
				continue
			}
			ev := ensureEv(f.ID)
			for _, m := range msgs {
				addr, domain := normalizeMoveSender(m.FromAddress)
				w := existingContentMultiplier * recencyDecay(now, m.ReceivedAt, existingContentHalfLifeDays, existingContentDecayFloor)
				ev.add(normalizeMoveSubject(m.Subject), normalizeMoveListID(m.ListID), addr, domain, w)
			}
		}

		// 3. Score and aggregate bulk votes across up to 50 selected targets.
		type scoredFolder struct {
			folder      sqlcgen.MailFolder
			total       float64
			byReason    map[string]float64
			lastMovedAt string
		}
		scores := make(map[string]*scoredFolder, len(evidenceByFolder))
		for folderID, ev := range evidenceByFolder {
			var total float64
			var byReason map[string]float64
			for _, t := range targets {
				var sSubj, sList, sSend, sDom float64
				if t.subject != "" {
					sSubj = signalScore(weightSameSubject, ev.subjects[t.subject])
				}
				if t.listID != "" {
					sList = signalScore(weightMailingList, ev.listIDs[t.listID])
				}
				if t.sender != "" {
					sSend = signalScore(weightSender, ev.senders[t.sender])
				}
				if t.domain != "" && !isConsumerWebmailDomain(t.domain) {
					sDom = signalScore(weightDomain, ev.domains[t.domain])
				}
				rowScore := sSubj + sList + sSend + sDom
				if rowScore <= 0 {
					continue
				}
				total += rowScore
				if byReason == nil {
					byReason = make(map[string]float64, 4)
				}
				if sSubj > 0 {
					byReason[FolderSuggestionReasonSameSubject] += sSubj
				}
				if sList > 0 {
					byReason[FolderSuggestionReasonMailingList] += sList
				}
				if sSend > 0 {
					byReason[FolderSuggestionReasonSender] += sSend
				}
				if sDom > 0 {
					byReason[FolderSuggestionReasonDomain] += sDom
				}
			}
			if total > 0 {
				scores[folderID] = &scoredFolder{
					folder:      candidateSet[folderID],
					total:       total,
					byReason:    byReason,
					lastMovedAt: ev.lastMovedAt,
				}
			}
		}

		ranked := make([]*scoredFolder, 0, len(scores))
		for _, sf := range scores {
			ranked = append(ranked, sf)
		}
		slices.SortFunc(ranked, func(a, b *scoredFolder) int {
			if a.total != b.total {
				if a.total > b.total {
					return -1
				}
				return 1
			}
			if c := strings.Compare(b.lastMovedAt, a.lastMovedAt); c != 0 {
				return c
			}
			if c := strings.Compare(strings.ToLower(a.folder.DisplayName), strings.ToLower(b.folder.DisplayName)); c != 0 {
				return c
			}
			return strings.Compare(a.folder.ID, b.folder.ID)
		})

		limit := min(maxSuggestedFolders, len(ranked))
		for _, sf := range ranked[:limit] {
			bestReason := ""
			bestVal := -1.0
			for reason, val := range sf.byReason {
				if val > bestVal || (val == bestVal && reasonPriority(reason) > reasonPriority(bestReason)) {
					bestReason = reason
					bestVal = val
				}
			}
			if bestReason == "" {
				continue
			}
			resp.Suggested = append(resp.Suggested, MailFolderSuggestion{
				FolderID: sf.folder.ID,
				Reason:   bestReason,
			})
		}

		return nil
	})
	if err != nil {
		return MailFolderSuggestionsResponse{}, err
	}
	return resp, nil
}

func loadSuggestionTargetsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	p MailFolderSuggestionsParams,
) ([]suggestionTarget, error) {
	// Cap total targets across message_ids and thread_ids at 50 rows for bulk voting.
	msgIDs := make([]string, 0, min(len(p.MessageIDs), maxSuggestionBulkRows))
	seenMsg := make(map[string]bool, len(p.MessageIDs))
	for _, mid := range p.MessageIDs {
		if len(msgIDs) >= maxSuggestionBulkRows {
			break
		}
		if seenMsg[mid] || !id.IsValid(id.PrefixMessage, mid) {
			continue
		}
		seenMsg[mid] = true
		msgIDs = append(msgIDs, mid)
	}

	remaining := maxSuggestionBulkRows - len(msgIDs)
	threadIDs := make([]string, 0, min(len(p.ThreadIDs), remaining))
	seenThread := make(map[string]bool, len(p.ThreadIDs))
	for _, tid := range p.ThreadIDs {
		if len(threadIDs) >= remaining {
			break
		}
		if seenThread[tid] || !id.IsValid(id.PrefixThread, tid) {
			continue
		}
		seenThread[tid] = true
		threadIDs = append(threadIDs, tid)
	}

	targets := make([]suggestionTarget, 0, len(msgIDs)+len(threadIDs))

	if len(msgIDs) > 0 {
		rows, err := q.ListMailSuggestionMessagesByIDs(ctx, sqlcgen.ListMailSuggestionMessagesByIDsParams{
			WorkspaceID:   workspaceID,
			MailAccountID: p.AccountID,
			Ids:           msgIDs,
		})
		if err != nil {
			return nil, err
		}
		byID := make(map[string]sqlcgen.ListMailSuggestionMessagesByIDsRow, len(rows))
		for _, r := range rows {
			byID[r.ID] = r
		}
		for _, mid := range msgIDs {
			r, ok := byID[mid]
			if !ok {
				continue
			}
			addr, domain := normalizeMoveSender(r.FromAddress)
			targets = append(targets, suggestionTarget{
				folderID: r.FolderID,
				subject:  normalizeMoveSubject(r.Subject),
				listID:   normalizeMoveListID(r.ListID),
				sender:   addr,
				domain:   domain,
			})
		}
	}

	if len(threadIDs) > 0 {
		rows, err := q.ListMailSuggestionMessagesByThreads(ctx, sqlcgen.ListMailSuggestionMessagesByThreadsParams{
			WorkspaceID:   workspaceID,
			MailAccountID: p.AccountID,
			ThreadIds:     threadIDs,
		})
		if err != nil {
			return nil, err
		}
		byThread := make(map[string][]sqlcgen.ListMailSuggestionMessagesByThreadsRow, len(threadIDs))
		for _, r := range rows {
			byThread[r.ThreadID] = append(byThread[r.ThreadID], r)
		}

		// Follow thread aliases for any requested threads that merged after selection.
		var aliasedTargets []string
		aliasMap := map[string]string{}
		for _, tid := range threadIDs {
			if len(byThread[tid]) > 0 {
				continue
			}
			target, err := q.GetMailThreadAlias(ctx, sqlcgen.GetMailThreadAliasParams{
				WorkspaceID: workspaceID,
				OldThreadID: tid,
			})
			if err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				return nil, err
			}
			if target != "" && target != tid {
				aliasMap[tid] = target
				if len(byThread[target]) == 0 {
					aliasedTargets = append(aliasedTargets, target)
				}
			}
		}
		if len(aliasedTargets) > 0 {
			extra, err := q.ListMailSuggestionMessagesByThreads(ctx, sqlcgen.ListMailSuggestionMessagesByThreadsParams{
				WorkspaceID:   workspaceID,
				MailAccountID: p.AccountID,
				ThreadIds:     aliasedTargets,
			})
			if err != nil {
				return nil, err
			}
			for _, r := range extra {
				byThread[r.ThreadID] = append(byThread[r.ThreadID], r)
			}
		}

		for _, tid := range threadIDs {
			resolved := tid
			if len(byThread[resolved]) == 0 {
				if target, ok := aliasMap[tid]; ok {
					resolved = target
				}
			}
			rep, ok := pickThreadRepresentative(byThread[resolved], p.SourceFolderID)
			if !ok {
				continue
			}
			addr, domain := normalizeMoveSender(rep.FromAddress)
			targets = append(targets, suggestionTarget{
				folderID: rep.FolderID,
				subject:  normalizeMoveSubject(rep.Subject),
				listID:   normalizeMoveListID(rep.ListID),
				sender:   addr,
				domain:   domain,
			})
		}
	}

	return targets, nil
}
