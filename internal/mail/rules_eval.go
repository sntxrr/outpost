package mail

import "strings"

// Rule match modes.
const (
	RuleMatchAll = "all"
	RuleMatchAny = "any"
)

// Rule condition fields.
const (
	RuleFieldFrom          = "from"
	RuleFieldToCC          = "to_cc"
	RuleFieldSubject       = "subject"
	RuleFieldBody          = "body"
	RuleFieldHasAttachment = "has_attachment"
	RuleFieldMailingList   = "mailing_list"
)

// Rule condition operators.
const (
	RuleOpContains    = "contains"
	RuleOpNotContains = "not_contains"
	RuleOpEquals      = "equals"
	RuleOpStartsWith  = "starts_with"
	RuleOpEndsWith    = "ends_with"
	RuleOpIsTrue      = "is_true"
	RuleOpIsFalse     = "is_false"
)

// Rule action types.
const (
	RuleActionMoveToFolder = "move_to_folder"
	RuleActionArchive      = "archive"
	RuleActionTrash        = "trash"
	RuleActionMarkRead     = "mark_read"
	RuleActionStar         = "star"
	RuleActionPin          = "pin"
)

// MailRuleCondition is one matching predicate inside a Mail Rule.
type MailRuleCondition struct {
	Field    string `json:"field" enum:"from,to_cc,subject,body,has_attachment,mailing_list" doc:"Message field to inspect."`
	Operator string `json:"operator" enum:"contains,not_contains,equals,starts_with,ends_with,is_true,is_false" doc:"Comparison operator for the field."`
	Value    string `json:"value,omitempty" maxLength:"500" doc:"Case-insensitive text to match (required for text operators; omitted for boolean operators)."`
}

// MailRuleAction is one action a Mail Rule performs when it matches a message.
type MailRuleAction struct {
	Type     string `json:"type" enum:"move_to_folder,archive,trash,mark_read,star,pin" doc:"Action to perform on a matching message."`
	FolderID string `json:"folder_id,omitempty" maxLength:"64" doc:"Target folder identifier (mfl_...). Required for move_to_folder and forbidden for other actions."`
}

// RuleEvalMessage holds the message fields evaluated against Mail Rules.
type RuleEvalMessage struct {
	FromName        string
	FromAddress     string
	From            []MailAddress
	To              []MailAddress
	Cc              []MailAddress
	Subject         string
	TextBody        string
	BodyUnavailable bool
	HasAttachments  bool
	ListID          string
	ListUnsubscribe string
}

// EvaluateMailRule reports whether an enabled Mail Rule matches msg in msgAccountID.
func EvaluateMailRule(rule MailRuleResource, msg RuleEvalMessage, msgAccountID string) bool {
	if !rule.Enabled {
		return false
	}
	if !MatchesRuleAccount(rule.MailAccountID, msgAccountID) {
		return false
	}
	return MatchRuleConditions(rule.MatchMode, rule.Conditions, msg)
}

// MatchesRuleAccount reports whether a rule scoped to ruleAccountID (empty means
// all accounts) applies to a message in msgAccountID.
func MatchesRuleAccount(ruleAccountID, msgAccountID string) bool {
	return ruleAccountID == "" || ruleAccountID == msgAccountID
}

// MatchRuleConditions evaluates a slice of conditions under matchMode ("all" or "any").
func MatchRuleConditions(matchMode string, conditions []MailRuleCondition, msg RuleEvalMessage) bool {
	if len(conditions) == 0 {
		return false
	}
	switch matchMode {
	case RuleMatchAll:
		for _, c := range conditions {
			if !EvaluateRuleCondition(c, msg) {
				return false
			}
		}
		return true
	case RuleMatchAny:
		for _, c := range conditions {
			if EvaluateRuleCondition(c, msg) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

// EvaluateRuleCondition evaluates a single MailRuleCondition against msg.
func EvaluateRuleCondition(cond MailRuleCondition, msg RuleEvalMessage) bool {
	switch cond.Field {
	case RuleFieldFrom:
		return matchTextCandidates(fromCandidates(msg), cond.Operator, cond.Value)
	case RuleFieldToCC:
		return matchTextCandidates(addressListCandidates(msg.To, msg.Cc), cond.Operator, cond.Value)
	case RuleFieldSubject:
		return matchTextValue(msg.Subject, cond.Operator, cond.Value)
	case RuleFieldBody:
		// HTML-only messages populate TextBody via paragraph-aware HTML-to-text
		// extraction in ParseMIME, so "body" rules intentionally match them too.
		if msg.BodyUnavailable {
			return false
		}
		return matchTextValue(msg.TextBody, cond.Operator, cond.Value)
	case RuleFieldHasAttachment:
		return matchBoolOperator(msg.HasAttachments, cond.Operator)
	case RuleFieldMailingList:
		if isBoolOperator(cond.Operator) {
			isList := strings.TrimSpace(msg.ListID) != "" || strings.TrimSpace(msg.ListUnsubscribe) != ""
			return matchBoolOperator(isList, cond.Operator)
		}
		return matchTextCandidates(mailingListCandidates(msg.ListID, msg.ListUnsubscribe), cond.Operator, cond.Value)
	default:
		return false
	}
}

func isTextOperator(op string) bool {
	switch op {
	case RuleOpContains, RuleOpNotContains, RuleOpEquals, RuleOpStartsWith, RuleOpEndsWith:
		return true
	default:
		return false
	}
}

func isBoolOperator(op string) bool {
	return op == RuleOpIsTrue || op == RuleOpIsFalse
}

func isFolderMoveAction(actionType string) bool {
	switch actionType {
	case RuleActionMoveToFolder, RuleActionArchive, RuleActionTrash:
		return true
	default:
		return false
	}
}

func matchBoolOperator(actual bool, op string) bool {
	switch op {
	case RuleOpIsTrue:
		return actual
	case RuleOpIsFalse:
		return !actual
	default:
		return false
	}
}

func matchTextValue(haystack, op, needle string) bool {
	h := strings.ToLower(haystack)
	n := strings.ToLower(needle)
	switch op {
	case RuleOpContains:
		return n != "" && strings.Contains(h, n)
	case RuleOpNotContains:
		return n != "" && !strings.Contains(h, n)
	case RuleOpEquals:
		return n != "" && h == n
	case RuleOpStartsWith:
		return n != "" && strings.HasPrefix(h, n)
	case RuleOpEndsWith:
		return n != "" && strings.HasSuffix(h, n)
	default:
		return false
	}
}

func matchTextCandidates(candidates []string, op, needle string) bool {
	if needle == "" {
		return false
	}
	if op == RuleOpNotContains {
		for _, c := range candidates {
			if matchTextValue(c, RuleOpContains, needle) {
				return false
			}
		}
		return true
	}
	for _, c := range candidates {
		if matchTextValue(c, op, needle) {
			return true
		}
	}
	return false
}

func fromCandidates(msg RuleEvalMessage) []string {
	if len(msg.From) > 0 {
		return addressListCandidates(msg.From)
	}
	var out []string
	addr := strings.TrimSpace(msg.FromAddress)
	name := strings.TrimSpace(msg.FromName)
	if addr != "" {
		out = append(out, addr)
	}
	if name != "" {
		out = append(out, name)
	}
	if name != "" && addr != "" {
		out = append(out, name+" <"+addr+">")
	}
	return out
}

func addressListCandidates(lists ...[]MailAddress) []string {
	var out []string
	for _, list := range lists {
		for _, a := range list {
			addr := strings.TrimSpace(a.Address)
			name := strings.TrimSpace(a.Name)
			if addr != "" {
				out = append(out, addr)
			}
			if name != "" {
				out = append(out, name)
			}
			if name != "" && addr != "" {
				out = append(out, name+" <"+addr+">")
			}
		}
	}
	return out
}

func mailingListCandidates(listID, listUnsubscribe string) []string {
	var out []string
	if lid := strings.TrimSpace(listID); lid != "" {
		out = append(out, lid)
		if inner := extractAngleBracketToken(lid); inner != "" && inner != lid {
			out = append(out, inner)
		}
	}
	if unsub := strings.TrimSpace(listUnsubscribe); unsub != "" {
		out = append(out, unsub)
	}
	return out
}

func extractAngleBracketToken(raw string) string {
	start := strings.IndexByte(raw, '<')
	if start < 0 {
		return ""
	}
	end := strings.IndexByte(raw[start+1:], '>')
	if end <= 0 {
		return ""
	}
	return strings.TrimSpace(raw[start+1 : start+1+end])
}
