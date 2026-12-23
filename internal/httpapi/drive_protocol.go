package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"strconv"

	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	// HeaderDriveProtocolRevision carries Outpost Drive's integer protocol
	// revision on HTTP API and OAuth requests (ADR-0039).
	HeaderDriveProtocolRevision = "X-Outpost-Drive-Protocol"

	// ParamDriveProtocolRevision carries Outpost Drive's integer protocol
	// revision in query strings (GET /api/v1/oauth/authorize) or form payloads
	// (POST /api/v1/oauth/token).
	ParamDriveProtocolRevision = "drive_protocol_revision"
)

type driveProtocolPolicyCtxKey struct{}

func driveProtocolContextMiddleware(policyFn func() version.DriveProtocolPolicy) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if policyFn != nil {
				ctx := context.WithValue(r.Context(), driveProtocolPolicyCtxKey{}, policyFn)
				r = r.WithContext(ctx)
			}
			next.ServeHTTP(w, r)
		})
	}
}

func driveProtocolPolicyFromContext(ctx context.Context) version.DriveProtocolPolicy {
	if ctx != nil {
		if fn, ok := ctx.Value(driveProtocolPolicyCtxKey{}).(func() version.DriveProtocolPolicy); ok && fn != nil {
			return normalizeDriveProtocolPolicy(fn())
		}
	}
	return version.DefaultDriveProtocolPolicy()
}

func driveProtocolPolicy(deps Dependencies) version.DriveProtocolPolicy {
	if deps.DriveProtocol != nil {
		return normalizeDriveProtocolPolicy(deps.DriveProtocol())
	}
	return version.DefaultDriveProtocolPolicy()
}

// normalizeDriveProtocolPolicy fills non-positive defaults and enforces the
// monotonic invariant 1 <= Min <= Warn <= Current.
func normalizeDriveProtocolPolicy(p version.DriveProtocolPolicy) version.DriveProtocolPolicy {
	def := version.DefaultDriveProtocolPolicy()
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

// hasDualProtocolSignals reports whether a request supplies both mobile and
// Outpost Drive protocol revision headers or parameters.
func hasDualProtocolSignals(r *http.Request, mobileParams, driveParams []string) bool {
	hasMobile := len(mobileParams) > 0
	hasDrive := len(driveParams) > 0
	if r != nil {
		if len(r.Header.Values(HeaderMobileProtocolRevision)) > 0 {
			hasMobile = true
		}
		if len(r.Header.Values(HeaderDriveProtocolRevision)) > 0 {
			hasDrive = true
		}
	}
	return hasMobile && hasDrive
}

func checkDualProtocolHeadersProblem(r *http.Request) *Problem {
	if !hasDualProtocolSignals(r, nil, nil) {
		return nil
	}
	p := NewProblem(
		http.StatusBadRequest,
		"invalid_request",
		"conflicting protocol headers: X-Outpost-Mobile-Protocol and X-Outpost-Drive-Protocol cannot both be sent",
	)
	if r != nil {
		p.RequestID = logging.RequestIDFromContext(r.Context())
	}
	p.WithHeader("Cache-Control", "no-store")
	return p
}

// CheckDriveProtocolRevision extracts and validates the Outpost Drive protocol
// revision from the X-Outpost-Drive-Protocol request header and/or explicit
// drive_protocol_revision parameter values.
func CheckDriveProtocolRevision(r *http.Request, paramValues []string, required bool, policy version.DriveProtocolPolicy) MobileProtocolCheckResult {
	policy = normalizeDriveProtocolPolicy(policy)

	var headerVals []string
	if r != nil {
		headerVals = r.Header.Values(HeaderDriveProtocolRevision)
	}
	headerRev, hasHeader, errMsg := parseSingleMobileProtocolValues(headerVals, HeaderDriveProtocolRevision+" header")
	if errMsg != "" {
		return MobileProtocolCheckResult{
			Status:       MobileProtocolInvalid,
			MinRevision:  policy.Min,
			ErrorMessage: errMsg,
		}
	}

	paramRev, hasParam, errMsg := parseSingleMobileProtocolValues(paramValues, ParamDriveProtocolRevision+" parameter")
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
			ErrorMessage: "conflicting Drive protocol revision values in header and parameter",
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
			ErrorMessage: "Outpost Drive protocol revision is required; please update Outpost Drive",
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
			ErrorMessage: "Outpost Drive protocol revision is no longer supported; please update Outpost Drive",
		}
	}
	return MobileProtocolCheckResult{
		Status:      MobileProtocolOK,
		Revision:    rev,
		MinRevision: policy.Min,
	}
}

func driveProtocolProblem(r *http.Request, res MobileProtocolCheckResult) *Problem {
	var prob *Problem
	switch res.Status {
	case MobileProtocolTooOld:
		prob = NewProblem(http.StatusUpgradeRequired, CodeAppTooOld, res.ErrorMessage)
		prob.MinDriveProtocolRevision = res.MinRevision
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

func checkOptionalDriveProtocolHeaderProblem(r *http.Request) *Problem {
	if r == nil || len(r.Header.Values(HeaderDriveProtocolRevision)) == 0 {
		return nil
	}
	res := CheckDriveProtocolRevision(r, nil, false, driveProtocolPolicyFromContext(r.Context()))
	return driveProtocolProblem(r, res)
}

func checkRequiredDriveProtocolHeaderProblem(r *http.Request) *Problem {
	res := CheckDriveProtocolRevision(r, nil, true, driveProtocolPolicyFromContext(r.Context()))
	return driveProtocolProblem(r, res)
}

func writeDriveProtocolOAuthError(w http.ResponseWriter, res MobileProtocolCheckResult) {
	switch res.Status {
	case MobileProtocolTooOld:
		writeJSON(w, http.StatusUpgradeRequired, map[string]any{
			"error":                       CodeAppTooOld,
			"error_description":           res.ErrorMessage,
			"min_drive_protocol_revision": res.MinRevision,
		})
	case MobileProtocolInvalid:
		writeOAuthErrorDescription(w, http.StatusBadRequest, "invalid_request", res.ErrorMessage)
	}
}

func redirectDriveProtocolOAuthError(w http.ResponseWriter, r *http.Request, issuer, redirect, state string, res MobileProtocolCheckResult) {
	params := url.Values{}
	switch res.Status {
	case MobileProtocolTooOld:
		params.Set("error", CodeAppTooOld)
		if res.ErrorMessage != "" {
			params.Set("error_description", res.ErrorMessage)
		}
		if res.MinRevision > 0 {
			params.Set("min_drive_protocol_revision", strconv.Itoa(res.MinRevision))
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
