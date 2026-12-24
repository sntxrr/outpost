package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	// HeaderMobileProtocolRevision carries the mobile app's integer protocol
	// revision on HTTP API and OAuth token requests (ADR-0037).
	HeaderMobileProtocolRevision = "X-Outpost-Mobile-Protocol"

	// ParamMobileProtocolRevision carries the mobile app's integer protocol
	// revision in query strings (e.g. system-browser GET /api/v1/oauth/authorize)
	// or form/JSON payloads.
	ParamMobileProtocolRevision = "mobile_protocol_revision"

	// CodeAppTooOld is the stable machine-readable error code returned with
	// HTTP 426 Upgrade Required when a mobile client's protocol revision is
	// missing (where required) or below the Instance's minimum supported revision.
	CodeAppTooOld = "app_too_old"
)

// MobileProtocolCheckStatus classifies the outcome of evaluating a client's
// mobile protocol revision against the Instance's minimum supported revision.
type MobileProtocolCheckStatus int

const (
	MobileProtocolOK MobileProtocolCheckStatus = iota
	MobileProtocolTooOld
	MobileProtocolInvalid
)

// MobileProtocolCheckResult captures the evaluated revision and any refusal
// detail so callers can emit either OAuth errors or RFC 9457 Problem Details.
type MobileProtocolCheckResult struct {
	Status       MobileProtocolCheckStatus
	Revision     int
	MinRevision  int
	ErrorMessage string
}

type mobileProtocolPolicyCtxKey struct{}

func mobileProtocolContextMiddleware(policyFn func() version.MobileProtocolPolicy) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if policyFn != nil {
				ctx := context.WithValue(r.Context(), mobileProtocolPolicyCtxKey{}, policyFn)
				r = r.WithContext(ctx)
			}
			next.ServeHTTP(w, r)
		})
	}
}

func mobileProtocolPolicyFromContext(ctx context.Context) version.MobileProtocolPolicy {
	if ctx != nil {
		if fn, ok := ctx.Value(mobileProtocolPolicyCtxKey{}).(func() version.MobileProtocolPolicy); ok && fn != nil {
			return normalizeMobileProtocolPolicy(fn())
		}
	}
	return version.DefaultMobileProtocolPolicy()
}

func mobileProtocolPolicy(deps Dependencies) version.MobileProtocolPolicy {
	if deps.MobileProtocol != nil {
		return normalizeMobileProtocolPolicy(deps.MobileProtocol())
	}
	return version.DefaultMobileProtocolPolicy()
}

// normalizeMobileProtocolPolicy fills non-positive defaults and enforces the
// monotonic invariant 1 <= Min <= Warn <= Current.
func normalizeMobileProtocolPolicy(p version.MobileProtocolPolicy) version.MobileProtocolPolicy {
	def := version.DefaultMobileProtocolPolicy()
	if p.Current <= 0 {
		p.Current = def.Current
	}
	if p.Min <= 0 {
		p.Min = def.Min
	}
	if p.Min > p.Current {
		p.Min = p.Current
	}
	if p.Warn <= 0 {
		p.Warn = def.Warn
	}
	if p.Warn < p.Min {
		p.Warn = p.Min
	}
	if p.Warn > p.Current {
		p.Warn = p.Current
	}
	return p
}

// parseMobileProtocolRevision parses a canonical non-negative base-10 integer
// ("0", "1", "2", ...), rejecting leading zeros (except "0"), signs, decimals,
// whitespace, and overflow.
func parseMobileProtocolRevision(raw string) (int, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 || strconv.Itoa(v) != raw {
		return 0, false
	}
	return v, true
}

func parseSingleMobileProtocolValues(values []string, label string) (rev int, present bool, errMsg string) {
	if len(values) == 0 {
		return 0, false, ""
	}
	if len(values) > 1 {
		return 0, true, "multiple " + label + " values are not allowed"
	}
	v, ok := parseMobileProtocolRevision(strings.TrimSpace(values[0]))
	if !ok {
		return 0, true, "invalid " + label + ": expected non-negative integer revision"
	}
	return v, true, ""
}

// CheckMobileProtocolRevision extracts and validates the mobile protocol
// revision from the X-Outpost-Mobile-Protocol request header and/or explicit
// parameter values (e.g. query[ParamMobileProtocolRevision] or
// form[ParamMobileProtocolRevision]).
//
// Callers enforce revision checks by surface:
//   - GET /api/v1/oauth/authorize and POST /api/v1/oauth/token only invoke this
//     check for client_id == "outpost-mobile" (with required=true), leaving
//     desktop and MCP OAuth clients untouched.
//   - Authenticated /api/v1/* routes check X-Outpost-Mobile-Protocol (with
//     required=false) whenever the header is explicitly present, before token
//     validation.
//   - Mobile Pairing exchange (#1037) invokes CheckMobileProtocolProblemInt
//     (with required=true) before consuming a pairing code.
//
// An explicitly supplied empty value in either header or parameter is rejected
// as MobileProtocolInvalid (400 invalid_request); complete absence returns
// MobileProtocolTooOld when required is true, or MobileProtocolOK when false.
func CheckMobileProtocolRevision(r *http.Request, paramValues []string, required bool, policy version.MobileProtocolPolicy) MobileProtocolCheckResult {
	policy = normalizeMobileProtocolPolicy(policy)

	var headerVals []string
	if r != nil {
		headerVals = r.Header.Values(HeaderMobileProtocolRevision)
	}
	headerRev, hasHeader, errMsg := parseSingleMobileProtocolValues(headerVals, HeaderMobileProtocolRevision+" header")
	if errMsg != "" {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: errMsg,
		}
	}

	paramRev, hasParam, errMsg := parseSingleMobileProtocolValues(paramValues, ParamMobileProtocolRevision+" parameter")
	if errMsg != "" {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: errMsg,
		}
	}

	if hasHeader && hasParam && headerRev != paramRev {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: "conflicting mobile protocol revision values in header and parameter",
		}
	}

	if !hasHeader && !hasParam {
		if !required {
			return MobileProtocolCheckResult{
				Status:      MobileProtocolOK,
				MinRevision: policy.Min,
			}
		}
		return MobileProtocolCheckResult{
			Status:       MobileProtocolTooOld,
			Revision:     0,
			MinRevision:  policy.Min,
			ErrorMessage: "mobile app protocol revision is required; please update the app",
		}
	}

	rev := paramRev
	if hasHeader {
		rev = headerRev
	}
	if rev < policy.Min {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolTooOld,
			Revision:     rev,
			MinRevision:  policy.Min,
			ErrorMessage: "mobile app protocol revision is no longer supported; please update the app",
		}
	}
	return MobileProtocolCheckResult{
		Status:      MobileProtocolOK,
		Revision:    rev,
		MinRevision: policy.Min,
	}
}

// CheckMobileProtocolRevisionInt validates a request that may carry
// X-Outpost-Mobile-Protocol and/or an optional JSON integer field (such as
// mobile_protocol_revision on Mobile Pairing exchange).
func CheckMobileProtocolRevisionInt(r *http.Request, bodyRevision *int, required bool, policy version.MobileProtocolPolicy) MobileProtocolCheckResult {
	policy = normalizeMobileProtocolPolicy(policy)
	if bodyRevision == nil {
		return CheckMobileProtocolRevision(r, nil, required, policy)
	}
	if *bodyRevision < 0 {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: "invalid mobile_protocol_revision: expected non-negative integer revision",
		}
	}
	return CheckMobileProtocolRevision(r, []string{strconv.Itoa(*bodyRevision)}, required, policy)
}

func mobileProtocolProblem(r *http.Request, res MobileProtocolCheckResult) *Problem {
	var prob *Problem
	switch res.Status {
	case MobileProtocolTooOld:
		prob = NewProblem(http.StatusUpgradeRequired, CodeAppTooOld, res.ErrorMessage)
		prob.MinMobileProtocolRevision = res.MinRevision
	case MobileProtocolInvalid:
		prob = NewProblem(http.StatusBadRequest, "invalid_request", res.ErrorMessage)
	default:
		return nil
	}
	if r != nil {
		prob.RequestID = logging.RequestIDFromContext(r.Context())
	}
	prob.WithHeader("Cache-Control", "no-store")
	return prob
}

// CheckMobileProtocolProblem evaluates the mobile protocol revision and returns
// an RFC 9457 Problem Details error (426 app_too_old or 400 invalid_request) on
// refusal, or nil when allowed.
func CheckMobileProtocolProblem(r *http.Request, paramValues []string, required bool, deps Dependencies) *Problem {
	res := CheckMobileProtocolRevision(r, paramValues, required, mobileProtocolPolicy(deps))
	return mobileProtocolProblem(r, res)
}

// CheckMobileProtocolProblemInt evaluates the mobile protocol revision using an
// optional integer body field and returns an RFC 9457 Problem Details error on
// refusal, or nil when allowed.
func CheckMobileProtocolProblemInt(r *http.Request, bodyRevision *int, required bool, deps Dependencies) *Problem {
	res := CheckMobileProtocolRevisionInt(r, bodyRevision, required, mobileProtocolPolicy(deps))
	return mobileProtocolProblem(r, res)
}

func checkOptionalMobileProtocolHeaderProblem(r *http.Request) *Problem {
	if r == nil || len(r.Header.Values(HeaderMobileProtocolRevision)) == 0 {
		return nil
	}
	res := CheckMobileProtocolRevision(r, nil, false, mobileProtocolPolicyFromContext(r.Context()))
	return mobileProtocolProblem(r, res)
}

func writeMobileProtocolOAuthError(w http.ResponseWriter, res MobileProtocolCheckResult) {
	switch res.Status {
	case MobileProtocolTooOld:
		writeJSON(w, http.StatusUpgradeRequired, map[string]any{
			"error":                        CodeAppTooOld,
			"error_description":            res.ErrorMessage,
			"min_mobile_protocol_revision": res.MinRevision,
		})
	case MobileProtocolInvalid:
		writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", res.ErrorMessage)
	}
}

func redirectMobileProtocolOAuthError(w http.ResponseWriter, r *http.Request, issuer, redirect, state string, res MobileProtocolCheckResult) {
	params := url.Values{}
	switch res.Status {
	case MobileProtocolTooOld:
		params.Set("error", CodeAppTooOld)
		if res.ErrorMessage != "" {
			params.Set("error_description", res.ErrorMessage)
		}
		if res.MinRevision > 0 {
			params.Set("min_mobile_protocol_revision", strconv.Itoa(res.MinRevision))
		}
	case MobileProtocolInvalid:
		params.Set("error", "invalid_request")
		if res.ErrorMessage != "" {
			params.Set("error_description", res.ErrorMessage)
		}
	default:
		return
	}
	if issuer != "" {
		params.Set("iss", issuer)
	}
	if state != "" {
		params.Set("state", state)
	}
	http.Redirect(w, r, appendOAuthRedirectParams(redirect, params), http.StatusFound)
}

// instanceCapabilities returns the sorted list of server-support named
// capabilities advertised identically on GET /api/v1/meta and
// GET /api/v1/me/capabilities (ADR-0037). Per-Instance Admin feature toggles
// stay in /api/v1/me/capabilities `features` booleans so disabling a toggle
// never causes a client to display "Needs Outpost server X or later".
func instanceCapabilities() []string {
	return []string{
		"address_book_colors",
		"address_book_trash",
		"calendar_guest_status",
		"calendar_response_idempotency",
		"calendar_trash",
		"drive_content_sha256",
		"drive_device_attribution",
		"drive_folder_summary",
		"drive_mutation_preconditions",
		"drive_oauth",
		"drive_recursive_list",
		"drive_write_etag",
		"external_lookups_preference",
		"mail_draft_idempotency",
		"mail_invitation_idempotency",
		"mail_swipe_preferences",
		"mobile_oauth",
		"mobile_pairing",
		"mobile_push",
		"mobile_refresh_retry_72h",
		"notes_batch_content",
		"notes_recent_view",
		"pop3_trash_usage",
		"scratchpad_append",
		"task_waiting_on_email",
		"unified_contacts",
		"unified_devices",
	}
}
