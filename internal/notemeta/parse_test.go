package notemeta

import "testing"

func TestParseSearchTagShorthand(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		token   string
		quoted  bool
		wantTag string
		wantNeg bool
		wantOK  bool
	}{
		{name: "simple", token: "#urgent", wantTag: "urgent", wantOK: true},
		{name: "negated", token: "-#archive", wantTag: "archive", wantNeg: true, wantOK: true},
		{name: "mixed_case_and_nested", token: "#Work/Client-A_2026", wantTag: "work/client-a_2026", wantOK: true},
		{name: "unicode_folded", token: "#Café/Été", wantTag: "café/été", wantOK: true},
		{name: "alphanumeric_allowed", token: "#q2-2026", wantTag: "q2-2026", wantOK: true},
		{name: "numeric_plain_text", token: "#828", wantOK: false},
		{name: "negated_numeric_plain_text", token: "-#828", wantOK: false},
		{name: "invalid_punct_plain_text", token: "#foo!", wantOK: false},
		{name: "quoted_plain_text", token: "#tag", quoted: true, wantOK: false},
		{name: "quoted_negated_plain_text", token: "-#tag", quoted: true, wantOK: false},
		{name: "double_hash_plain_text", token: "##heading", wantOK: false},
		{name: "double_minus_plain_text", token: "--#urgent", wantOK: false},
		{name: "bare_hash", token: "#", wantOK: false},
		{name: "bare_negated_hash", token: "-#", wantOK: false},
		{name: "leading_space_after_hash", token: "# tag", wantOK: false},
		{name: "empty_segment", token: "#work//q1", wantOK: false},
		{name: "trailing_slash", token: "#work/", wantOK: false},
		{name: "plain_word", token: "urgent", wantOK: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotTag, gotNeg, gotOK := ParseSearchTagShorthand(tc.token, tc.quoted)
			if gotTag != tc.wantTag || gotNeg != tc.wantNeg || gotOK != tc.wantOK {
				t.Fatalf("ParseSearchTagShorthand(%q, %v) = (%q, %v, %v), want (%q, %v, %v)",
					tc.token, tc.quoted, gotTag, gotNeg, gotOK, tc.wantTag, tc.wantNeg, tc.wantOK)
			}
		})
	}
}
