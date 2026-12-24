package httpapi

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestCheckMobileProtocolRevision(t *testing.T) {
	t.Parallel()

	policy := version.MobileProtocolPolicy{Current: 3, Min: 2, Warn: 3}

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
			name:       "duplicate param values rejected as invalid",
			params:     []string{"2", "2"},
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
			name:       "empty param value rejected as invalid symmetrically with header",
			params:     []string{""},
			required:   true,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "negative param rejected as invalid",
			params:     []string{"-1"},
			required:   true,
			wantStatus: MobileProtocolInvalid,
		},
		{
			name:       "non-integer header rejected as invalid",
			headers:    []string{"1.0"},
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
			name:       "optional header below minimum still returns app_too_old",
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
				req.Header.Add(HeaderMobileProtocolRevision, h)
			}
			got := CheckMobileProtocolRevision(req, tc.params, tc.required, policy)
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

func TestCheckMobileProtocolRevisionInt(t *testing.T) {
	t.Parallel()

	policy := version.MobileProtocolPolicy{Current: 2, Min: 2, Warn: 2}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/mobile-pairing/exchange", nil)

	if res := CheckMobileProtocolRevisionInt(req, nil, true, policy); res.Status != MobileProtocolTooOld {
		t.Fatalf("nil body revision without header = %v, want TooOld", res.Status)
	}
	neg := -1
	if res := CheckMobileProtocolRevisionInt(req, &neg, true, policy); res.Status != MobileProtocolInvalid {
		t.Fatalf("negative body revision = %v, want Invalid", res.Status)
	}
	old := 1
	if res := CheckMobileProtocolRevisionInt(req, &old, true, policy); res.Status != MobileProtocolTooOld || res.MinRevision != 2 {
		t.Fatalf("old body revision = %+v, want TooOld with min=2", res)
	}
	okRev := 2
	if res := CheckMobileProtocolRevisionInt(req, &okRev, true, policy); res.Status != MobileProtocolOK || res.Revision != 2 {
		t.Fatalf("valid body revision = %+v, want OK with rev=2", res)
	}
	reqWithHeader := httptest.NewRequest(http.MethodPost, "/api/v1/auth/mobile-pairing/exchange", nil)
	reqWithHeader.Header.Set(HeaderMobileProtocolRevision, "1")
	if res := CheckMobileProtocolRevisionInt(reqWithHeader, &okRev, true, policy); res.Status != MobileProtocolInvalid {
		t.Fatalf("conflicting header/body revision = %v, want Invalid", res.Status)
	}
}

func TestNormalizeMobileProtocolPolicyClampsInvariants(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		in   version.MobileProtocolPolicy
		want version.MobileProtocolPolicy
	}{
		{
			name: "zero values fall back to defaults",
			in:   version.MobileProtocolPolicy{},
			want: version.DefaultMobileProtocolPolicy(),
		},
		{
			name: "min exceeding current clamps down to current",
			in:   version.MobileProtocolPolicy{Current: 2, Min: 5, Warn: 3},
			want: version.MobileProtocolPolicy{Current: 2, Min: 2, Warn: 2},
		},
		{
			name: "warn below min clamps up to min",
			in:   version.MobileProtocolPolicy{Current: 4, Min: 3, Warn: 1},
			want: version.MobileProtocolPolicy{Current: 4, Min: 3, Warn: 3},
		},
		{
			name: "warn above current clamps down to current",
			in:   version.MobileProtocolPolicy{Current: 4, Min: 2, Warn: 9},
			want: version.MobileProtocolPolicy{Current: 4, Min: 2, Warn: 4},
		},
		{
			name: "valid monotonic policy preserved",
			in:   version.MobileProtocolPolicy{Current: 4, Min: 2, Warn: 3},
			want: version.MobileProtocolPolicy{Current: 4, Min: 2, Warn: 3},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := normalizeMobileProtocolPolicy(tc.in)
			if got != tc.want {
				t.Fatalf("normalizeMobileProtocolPolicy(%+v) = %+v, want %+v", tc.in, got, tc.want)
			}
		})
	}
}

// Mobile clients gate Wave 3 features on these names, and both discovery
// endpoints return this list, so it must stay sorted and free of duplicates.
func TestInstanceCapabilitiesSortedUniqueAndAdvertiseWave3(t *testing.T) {
	t.Parallel()
	caps := instanceCapabilities()
	if !slices.IsSorted(caps) {
		t.Fatalf("instanceCapabilities() = %v, want sorted", caps)
	}
	if compact := slices.Compact(slices.Clone(caps)); len(compact) != len(caps) {
		t.Fatalf("instanceCapabilities() = %v, has duplicates", caps)
	}
	for _, want := range []string{"address_book_trash", "calendar_guest_status", "calendar_trash", "drive_content_sha256", "drive_device_attribution", "drive_folder_summary", "drive_mutation_preconditions", "drive_oauth", "drive_recursive_list", "drive_write_etag", "external_lookups_preference", "mobile_push", "notes_batch_content", "notes_recent_view", "pop3_trash_usage", "scratchpad_append", "task_waiting_on_email"} {
		if !slices.Contains(caps, want) {
			t.Fatalf("instanceCapabilities() = %v, missing %q", caps, want)
		}
	}
	if version.MobileProtocolRevision != 1 {
		t.Fatalf("MobileProtocolRevision = %d, want 1", version.MobileProtocolRevision)
	}
	if version.DriveProtocolRevision != 1 {
		t.Fatalf("DriveProtocolRevision = %d, want 1", version.DriveProtocolRevision)
	}
}
