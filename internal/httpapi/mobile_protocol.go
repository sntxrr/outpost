package httpapi

import (
	"context"
	"net/http"
	"slices"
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
// detail so callers can emit either OAuth JSON errors or RFC 9457 Problem Details.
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

func normalizeMobileProtocolPolicy(p version.MobileProtocolPolicy) version.MobileProtocolPolicy {
	def := version.DefaultMobileProtocolPolicy()
	if p.Current <= 0 {
		p.Current = def.Current
	}
	if p.Min <= 0 {
		p.Min = def.Min
	}
	if p.Warn <= 0 {
		p.Warn = def.Warn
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

// CheckMobileProtocolRevision extracts and validates the mobile protocol
// revision from the X-Outpost-Mobile-Protocol request header and/or an
// explicit parameter value (query or form field).
//
// When required is true (outpost-mobile OAuth authorize/token and Mobile
// Pairing exchange), a missing revision is refused as MobileProtocolTooOld.
// When required is false (desktop/web/MCP and general /api/v1/* endpoints),
// absence is allowed, while any explicitly supplied revision is still checked
// before token validation.
func CheckMobileProtocolRevision(r *http.Request, paramValue string, required bool, policy version.MobileProtocolPolicy) MobileProtocolCheckResult {
	policy = normalizeMobileProtocolPolicy(policy)

	var (
		hasHeader bool
		headerRev int
	)
	if r != nil {
		headerVals := r.Header.Values(HeaderMobileProtocolRevision)
		if len(headerVals) > 1 {
			return MobileProtocolCheckResult{
				Status:       MobileProtocolInvalid,
				MinRevision:  policy.Min,
				ErrorMessage: "multiple X-Outpost-Mobile-Protocol headers are not allowed",
			}
		}
		if len(headerVals) == 1 {
			hasHeader = true
			v, ok := parseMobileProtocolRevision(strings.TrimSpace(headerVals[0]))
			if !ok {
				return MobileProtocolCheckResult{
					Status:       MobileProtocolInvalid,
					MinRevision:  policy.Min,
					ErrorMessage: "invalid X-Outpost-Mobile-Protocol header: expected non-negative integer revision",
				}
			}
			headerRev = v
		}
	}

	var (
		hasParam bool
		paramRev int
	)
	if paramValue != "" {
		hasParam = true
		v, ok := parseMobileProtocolRevision(strings.TrimSpace(paramValue))
		if !ok {
			return MobileProtocolCheckResult{
				Status:       MobileProtocolInvalid,
				MinRevision:  policy.Min,
				ErrorMessage: "invalid mobile_protocol_revision parameter: expected non-negative integer revision",
			}
		}
		paramRev = v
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
		return CheckMobileProtocolRevision(r, "", required, policy)
	}
	if *bodyRevision < 0 {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: "invalid mobile_protocol_revision: expected non-negative integer revision",
		}
	}
	return CheckMobileProtocolRevision(r, strconv.Itoa(*bodyRevision), required, policy)
}

func mobileProtocolProblem(r *http.Request, res MobileProtocolCheckResult) *Problem {
	var prob *Problem
	switch res.Status {
	case MobileProtocolTooOld:
		prob = NewProblem(http.StatusUpgradeRequired, CodeAppTooOld, res.ErrorMessage).
			WithExtension("min_mobile_protocol_revision", res.MinRevision)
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
func CheckMobileProtocolProblem(r *http.Request, paramValue string, required bool, deps Dependencies) *Problem {
	res := CheckMobileProtocolRevision(r, paramValue, required, mobileProtocolPolicy(deps))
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
	res := CheckMobileProtocolRevision(r, "", false, mobileProtocolPolicyFromContext(r.Context()))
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

// instanceCapabilities returns the sorted list of Instance-level named
// capabilities advertised on GET /api/v1/meta and included in
// GET /api/v1/me/capabilities (ADR-0037).
// Follow-up tickets (#1037 Mobile Pairing, #1038 unified devices) append their
// capability names here when those endpoints ship.
func instanceCapabilities() []string {
	return []string{
		"mobile_oauth",
		"mobile_refresh_retry_72h",
	}
}

func mergeNamedCapabilities(base []string, extra ...string) []string {
	seen := make(map[string]struct{}, len(base)+len(extra))
	out := make([]string, 0, len(base)+len(extra))
	for _, capName := range base {
		if capName == "" {
			continue
		}
		if _, ok := seen[capName]; !ok {
			seen[capName] = struct{}{}
			out = append(out, capName)
		}
	}
	for _, capName := range extra {
		if capName == "" {
			continue
		}
		if _, ok := seen[capName]; !ok {
			seen[capName] = struct{}{}
			out = append(out, capName)
		}
	}
	slices.Sort(out)
	return out
}
