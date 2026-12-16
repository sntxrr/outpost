package mail

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// Built-in Mail View identifiers (fixed sidebar order:
	// vip -> invites -> notifications -> newsletters -> purchases).
	MailViewVIP           = "vip"
	MailViewInvites       = "invites"
	MailViewNotifications = "notifications"
	MailViewNewsletters   = "newsletters"
	MailViewPurchases     = "purchases"

	// MailViewKindBuiltIn identifies a built-in Mail View.
	MailViewKindBuiltIn = "builtin"
	// MailViewKindRule identifies a Rule-backed Mail View.
	MailViewKindRule = "rule"

	// Materialized mail_view_memberships.source values.
	MailViewSourceAuto         = "auto"
	MailViewSourceManualAdd    = "manual_add"
	MailViewSourceManualRemove = "manual_remove"

	// Manual override request actions.
	MailViewOverrideAdd    = "manual_add"
	MailViewOverrideRemove = "manual_remove"
	MailViewOverrideClear  = "clear"
)

// builtInMaterializedViewIDs lists the materialized Built-in Mail Views in
// canonical display order (VIP resolves live ahead of Invites).
var builtInMaterializedViewIDs = []string{
	MailViewInvites,
	MailViewNotifications,
	MailViewNewsletters,
	MailViewPurchases,
}

var builtInViewNames = map[string]string{
	MailViewVIP:           "VIP",
	MailViewInvites:       "Invites",
	MailViewNotifications: "Notifications",
	MailViewNewsletters:   "Newsletters",
	MailViewPurchases:     "Purchases",
}

// automatedSenderLocalParts identifies automated service/alert sender local
// parts (lowercased, with any +subaddress stripped). These match Notifications
// and are excluded from auto-matching Newsletters even when List-* headers are
// present (for example GitHub notifications@github.com or alerts@...).
var automatedSenderLocalParts = map[string]struct{}{
	"no-reply":      {},
	"noreply":       {},
	"donotreply":    {},
	"do-not-reply":  {},
	"notifications": {},
	"notify":        {},
	"alerts":        {},
	"mailer-daemon": {},
	"postmaster":    {},
	"automated":     {},
}

// BuiltInViewClassificationInput carries the message fields needed to evaluate
// built-in Mail View auto-memberships deterministically with zero I/O.
type BuiltInViewClassificationInput struct {
	HasCalendarInvite             bool
	FromAddress                   string
	ListID                        string
	ListUnsubscribe               string
	AutoSubmittedKind             string
	AutoMatchedPurchases          bool
	ShippingRoutedToNotifications bool
}

// isViewExcludedFolderRole reports whether messages in a folder with role are
// skipped when classifying Built-in Mail View memberships (Trash, Spam, Drafts,
// Sent). Membership rows for mail in other folders (Archive, custom folders)
// are kept so the message reappears when it moves back to Inbox; which
// memberships are shown is decided by builtInViewShowsFolderRole.
func isViewExcludedFolderRole(role string) bool {
	switch role {
	case RoleTrash, RoleSpam, RoleDrafts, RoleSent:
		return true
	default:
		return false
	}
}

// isRuleViewExcludedFolderRole reports whether messages in a folder with role
// are skipped when classifying Rule-backed Mail View memberships (Trash, Spam,
// Drafts). Which memberships are shown is decided by ruleViewScope.
func isRuleViewExcludedFolderRole(role string) bool {
	switch role {
	case RoleTrash, RoleSpam, RoleDrafts:
		return true
	default:
		return false
	}
}

// builtInViewShowsFolderRole reports whether Built-in Mail Views (VIP,
// Invites, Notifications, Newsletters, Purchases) show mail in a folder with
// role: Inbox only. The SQL list and count queries in mail_views.sql and
// mail_vips.sql apply the same rule.
func builtInViewShowsFolderRole(role string) bool {
	return role == RoleInbox
}

// ruleViewScope is the set of folders a Rule-backed Mail View shows: Inbox,
// plus the folder the rule itself files matching mail into, so a rule that
// both moves mail and shows it as a view is never empty.
type ruleViewScope struct {
	moveFolderID string
	archive      bool
}

// ruleViewScopeFromActions derives a Rule-backed Mail View's folder scope from
// the rule's actions: move_to_folder adds its target folder and archive adds
// the Archive folder. Trash never joins the scope.
func ruleViewScopeFromActions(actions []MailRuleAction) ruleViewScope {
	var sc ruleViewScope
	for _, a := range actions {
		switch a.Type {
		case RuleActionMoveToFolder:
			sc.moveFolderID = a.FolderID
		case RuleActionArchive:
			sc.archive = true
		}
	}
	return sc
}

// shows reports whether the view shows mail stored in folderID with role.
// The SQL list and count queries in mail_views.sql apply the same rule.
func (sc ruleViewScope) shows(folderID, role string) bool {
	if role == RoleInbox {
		return true
	}
	if isRuleViewExcludedFolderRole(role) {
		return false
	}
	if sc.moveFolderID != "" && folderID == sc.moveFolderID {
		return true
	}
	return sc.archive && role == RoleArchive
}

// evaluateRuleViewsForMessage evaluates enabled Mail Rules in priority order
// (assumed sorted by position ASC, id ASC) against msg without mutating Inbox,
// returning the rule IDs of matching show_as_view rules while honoring
// mail_account_id and stop_processing.
func evaluateRuleViewsForMessage(enabledRules []MailRuleResource, msg sqlcgen.MailMessage) []string {
	if len(enabledRules) == 0 {
		return nil
	}
	evalMsg := ruleEvalMessageFromRow(msg)
	var matched []string
	for _, rule := range enabledRules {
		if !rule.Enabled {
			continue
		}
		if !MatchesRuleAccount(rule.MailAccountID, msg.MailAccountID) {
			continue
		}
		if !MatchRuleConditions(rule.MatchMode, rule.Conditions, evalMsg) {
			continue
		}
		if rule.ShowAsView {
			matched = append(matched, rule.ID)
		}
		if rule.StopProcessing {
			break
		}
	}
	return matched
}

// ruleMatchesForBackfill reports whether targetRule matches msg during
// maintenance.mail_rule_view_backfill, honoring mail_account_id and any
// higher-priority enabled stop_processing rule positioned before targetRule.
func ruleMatchesForBackfill(enabledRules []MailRuleResource, targetRule MailRuleResource, msg sqlcgen.MailMessage) bool {
	if !MatchesRuleAccount(targetRule.MailAccountID, msg.MailAccountID) {
		return false
	}
	evalMsg := ruleEvalMessageFromRow(msg)
	for _, rule := range enabledRules {
		if rule.ID == targetRule.ID {
			break
		}
		if rule.Position > targetRule.Position || (rule.Position == targetRule.Position && rule.ID > targetRule.ID) {
			break
		}
		if !rule.Enabled {
			continue
		}
		if !MatchesRuleAccount(rule.MailAccountID, msg.MailAccountID) {
			continue
		}
		if MatchRuleConditions(rule.MatchMode, rule.Conditions, evalMsg) && rule.StopProcessing {
			return false
		}
	}
	return MatchRuleConditions(targetRule.MatchMode, targetRule.Conditions, evalMsg)
}

func isValidMaterializedBuiltInViewID(viewID string) bool {
	switch viewID {
	case MailViewInvites, MailViewNotifications, MailViewNewsletters, MailViewPurchases:
		return true
	default:
		return false
	}
}

func isValidBuiltInListViewID(viewID string) bool {
	return viewID == MailViewVIP || isValidMaterializedBuiltInViewID(viewID)
}

// normalizeMessageIDOverrideKey normalizes a raw RFC 5322 Message-ID or
// In-Reply-To value by stripping outer angle brackets and control whitespace
// without modifying case (preserving case-sensitive Message-ID local-parts).
func normalizeMessageIDOverrideKey(raw string) string {
	cleaned := trimAngleBrackets(raw)
	cleaned = strings.ReplaceAll(cleaned, "\r", "")
	cleaned = strings.ReplaceAll(cleaned, "\n", "")
	return strings.TrimSpace(cleaned)
}

// ComputeViewOverrideKey computes the dedicated move-resilient override key
// stored in mail_messages.view_override_key (leaving message_id_header pure).
//
// When messageIDHeader is non-blank, the key equals the normalized
// message_id_header. When blank, it derives a deterministic synthetic key
// (outpost-local-<32-hex>@local.invalid) from a SHA-256 hash over canonicalized
// immutable envelope headers guaranteed identical across IMAP Phase A
// headers-only ingest, full-body IMAP ingest, POP3 ingest, and local backfill:
// from_address, to_addresses, sent_at/Date, subject, and in_reply_to.
// Message byte size is intentionally excluded.
func ComputeViewOverrideKey(messageIDHeader, fromAddress string, to []MailAddress, sentAt, subject, inReplyTo string) string {
	if norm := normalizeMessageIDOverrideKey(messageIDHeader); norm != "" {
		return norm
	}

	normFrom := strings.ToLower(strings.TrimSpace(fromAddress))

	toAddrs := make([]string, 0, len(to))
	for _, a := range to {
		if addr := strings.ToLower(strings.TrimSpace(a.Address)); addr != "" {
			toAddrs = append(toAddrs, addr)
		}
	}
	slices.Sort(toAddrs)

	normSentAt := canonicalOverrideSentAt(sentAt)
	normSubject := strings.TrimSpace(whitespaceRunRe.ReplaceAllString(subject, " "))
	normInReplyTo := normalizeMessageIDOverrideKey(inReplyTo)

	h := sha256.New()
	h.Write([]byte("v1\x00"))
	h.Write([]byte(normFrom))
	h.Write([]byte{0})
	h.Write([]byte(strings.Join(toAddrs, ",")))
	h.Write([]byte{0})
	h.Write([]byte(normSentAt))
	h.Write([]byte{0})
	h.Write([]byte(normSubject))
	h.Write([]byte{0})
	h.Write([]byte(normInReplyTo))
	sum := h.Sum(nil)
	return fmt.Sprintf("outpost-local-%s@local.invalid", hex.EncodeToString(sum[:16]))
}

func canonicalOverrideSentAt(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, db.TimestampFormat} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().Truncate(time.Second).Format(time.RFC3339)
		}
	}
	return raw
}

// isAutomatedSenderLocalPart reports whether fromAddr's local-part (lowercased,
// with any +subaddress tag stripped) is in the automated alert/service sender set.
func isAutomatedSenderLocalPart(fromAddr string) bool {
	addr := strings.ToLower(strings.TrimSpace(fromAddr))
	at := strings.LastIndexByte(addr, '@')
	if at <= 0 {
		return false
	}
	local := addr[:at]
	if plus := strings.IndexByte(local, '+'); plus > 0 {
		local = local[:plus]
	}
	_, ok := automatedSenderLocalParts[local]
	return ok
}

// ClassifyBuiltInViews evaluates built-in Mail View auto-memberships for an
// active non-Trash/Spam/Drafts/Sent message. Overlapping multi-view membership
// is supported (for example a human-sent calendar invite carrying List-Id
// matches both Invites and Newsletters).
func ClassifyBuiltInViews(in BuiltInViewClassificationInput) []string {
	matchedInvites := in.HasCalendarInvite

	autoKind := normalizeAutoSubmittedKind(in.AutoSubmittedKind)
	isAutoLocal := isAutomatedSenderLocalPart(in.FromAddress)
	hasListHeader := strings.TrimSpace(in.ListUnsubscribe) != "" || strings.TrimSpace(in.ListID) != ""

	matchedNewsletters := hasListHeader &&
		autoKind != AutoSubmittedReplied &&
		autoKind != AutoSubmittedGenerated &&
		!isAutoLocal

	matchedNotifications := (isAutoLocal || autoKind == AutoSubmittedGenerated || autoKind == AutoSubmittedBulk || in.ShippingRoutedToNotifications) &&
		!matchedInvites &&
		!matchedNewsletters &&
		!in.AutoMatchedPurchases

	out := make([]string, 0, 4)
	if matchedInvites {
		out = append(out, MailViewInvites)
	}
	if matchedNotifications {
		out = append(out, MailViewNotifications)
	}
	if matchedNewsletters {
		out = append(out, MailViewNewsletters)
	}
	if in.AutoMatchedPurchases {
		out = append(out, MailViewPurchases)
	}
	return out
}

// bodyStructureHasCalendarPart inspects a live IMAP BODYSTRUCTURE during
// Phase A headers-only ingest to determine has_calendar_invite without fetching
// the full message body.
func bodyStructureHasCalendarPart(bs imap.BodyStructure) bool {
	for _, leaf := range bodyStructureLeaves(bs) {
		if calendarPartType(strings.ToLower(leaf.MediaType()), bodyStructurePartFilename(leaf)) {
			return true
		}
	}
	return false
}

func sortMailViewIDs(ids []string) []string {
	if len(ids) <= 1 {
		return ids
	}
	rank := func(viewID string) int {
		switch viewID {
		case MailViewVIP:
			return 0
		case MailViewInvites:
			return 1
		case MailViewNotifications:
			return 2
		case MailViewNewsletters:
			return 3
		case MailViewPurchases:
			return 4
		default:
			return 5
		}
	}
	slices.SortFunc(ids, func(a, b string) int {
		if ra, rb := rank(a), rank(b); ra != rb {
			return ra - rb
		}
		return strings.Compare(a, b)
	})
	return slices.Compact(ids)
}
