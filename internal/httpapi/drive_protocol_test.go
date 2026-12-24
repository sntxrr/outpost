package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestCheckDriveProtocolRevision(t *testing.T) {
	t.Parallel()

	policy := version.DriveProtocolPolicy{Current: 3, Min: 2, Warn: 3}

	cases := []struct {
		name       string
		headers    []string
		params     []string
		required   bool
		wantStatus MobileProtocolCheckStatus
		wantRev    int
	}{
		{
			name:       "optional and absent allows request",
			required:   false,
			wantStatus: MobileProtocolOK,
		},
		{
			name:       "required and absent returns app_too_old",
			required:   true,
			wantStatus: MobileProtocolTooOld,
		},
		{
			name:       "header below minimum returns app_too_old",
			headers:    []string{"1"},
			required:   true,
			wantStatus: MobileProtocolTooOld,
			wantRev:    1,
		},
		{
			name:       "zero revision returns app_too_old",
			headers:    []string{"0"},
			required:   true,
			wantStatus: MobileProtocolTooOld,
			wantRev:    0,
		},
		{
			name:       "header meeting minimum succeeds",
			headers:    []string{"2"},
			required:   true,
			wantStatus: MobileProtocolOK,
			wantRev:    2,
		},
		{
			name:       "param above minimum succeeds",
			params:     []string{"3"},
			required:   true,
			wantStatus: MobileProtocolOK,
			wantRev:    3,
		},
		{
			name:       "matching header and param succeeds",
			headers:    []string{"2"},
			params:     []string{"2"},
			required:   true,
			wantStatus: MobileProtocolOK,
			wantRev:    2,
		},
		{
			name:       "conflicting header and param rejected as invalid",
			headers:    []string{"2"},
			params:     []string{"3"},
			required:   true,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "duplicate header values rejected as invalid",
			headers:    []string{"2", "2"},
			required:   true,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "empty header value rejected as invalid",
			headers:    []string{""},
			required:   false,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "empty param value rejected as invalid",
			params:     []string{""},
			required:   true,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "leading zero rejected as invalid",
			headers:    []string{"02"},
			required:   true,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "optional header below minimum returns app_too_old",
			headers:    []string{"1"},
			required:   false,
			wantStatus: MobileProtocolTooOld,
			wantRev:    1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodPost, "/api/v1/oauth/token", nil)
			for _, h := range tc.headers {
				req.Header.Add(HeaderDriveProtocolRevision, h)
			}
			got := CheckDriveProtocolRevision(req, tc.params, tc.required, policy)
			if got.Status != tc.wantStatus {
				t.Fatalf("status = %v (msg=%q), want %v", got.Status, got.ErrorMessage, tc.wantStatus)
			}
			if got.Status == MobileProtocolTooOld && got.MinRevision != policy.Min {
				t.Fatalf("MinRevision = %d, want %d", got.MinRevision, policy.Min)
			}
			if got.Status != MobileProtocolInvalid && got.Revision != tc.wantRev {
				t.Fatalf("Revision = %d, want %d", got.Revision, tc.wantRev)
			}
		})
	}
}

func TestDualProtocolHeadersRejected(t *testing.T) {
	t.Parallel()

	t.Run("dual headers on API request return 400 invalid_request", func(t *testing.T) {
		t.Parallel()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/drive/items", nil)
		req.Header.Set(HeaderMobileProtocolRevision, "1")
		req.Header.Set(HeaderDriveProtocolRevision, "1")
		prob := checkDualProtocolHeadersProblem(req)
		if prob == nil || prob.Status != http.StatusBadRequest || prob.Code != "invalid_request" {
			t.Fatalf("checkDualProtocolHeadersProblem = %+v, want 400 invalid_request", prob)
		}
	})

	t.Run("single mobile or drive header passes dual check", func(t *testing.T) {
		t.Parallel()
		for _, hdr := range []string{HeaderMobileProtocolRevision, HeaderDriveProtocolRevision} {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/drive/items", nil)
			req.Header.Set(hdr, "1")
			if prob := checkDualProtocolHeadersProblem(req); prob != nil {
				t.Fatalf("single header %s got unexpected problem %+v", hdr, prob)
			}
		}
	})

	t.Run("dual mobile and drive params or mixed header+param rejected", func(t *testing.T) {
		t.Parallel()
		req1 := httptest.NewRequest(http.MethodPost, "/api/v1/oauth/token", nil)
		req1.Header.Set(HeaderMobileProtocolRevision, "1")
		if !hasDualProtocolSignals(req1, nil, []string{"1"}) {
			t.Fatal("expected mobile header + drive param to be detected as dual protocol")
		}
		req2 := httptest.NewRequest(http.MethodPost, "/api/v1/oauth/token", nil)
		req2.Header.Set(HeaderDriveProtocolRevision, "1")
		if !hasDualProtocolSignals(req2, []string{"1"}, nil) {
			t.Fatal("expected drive header + mobile param to be detected as dual protocol")
		}
		req3 := httptest.NewRequest(http.MethodPost, "/api/v1/oauth/token", nil)
		if !hasDualProtocolSignals(req3, []string{"1"}, []string{"1"}) {
			t.Fatal("expected mobile param + drive param to be detected as dual protocol")
		}
		if hasDualProtocolSignals(req3, nil, []string{"1"}) {
			t.Fatal("expected drive param alone not to trigger dual protocol")
		}
	})
}

func TestNormalizeDriveProtocolPolicyClampsInvariants(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		in   version.DriveProtocolPolicy
		want version.DriveProtocolPolicy
	}{
		{
			name: "zero values fall back to defaults",
			in:   version.DriveProtocolPolicy{},
			want: version.DefaultDriveProtocolPolicy(),
		},
		{
			name: "min exceeding current clamps down to current",
			in:   version.DriveProtocolPolicy{Current: 2, Min: 5, Warn: 3},
			want: version.DriveProtocolPolicy{Current: 2, Min: 2, Warn: 2},
		},
		{
			name: "warn below min clamps up to min",
			in:   version.DriveProtocolPolicy{Current: 4, Min: 3, Warn: 1},
			want: version.DriveProtocolPolicy{Current: 4, Min: 3, Warn: 3},
		},
		{
			name: "warn above current clamps down to current",
			in:   version.DriveProtocolPolicy{Current: 4, Min: 2, Warn: 9},
			want: version.DriveProtocolPolicy{Current: 4, Min: 2, Warn: 4},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := normalizeDriveProtocolPolicy(tc.in); got != tc.want {
				t.Fatalf("normalizeDriveProtocolPolicy(%+v) = %+v, want %+v", tc.in, got, tc.want)
			}
		})
	}
}
