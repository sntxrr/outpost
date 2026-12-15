package dav

import (
	"bytes"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTruncateDAVLogBody(t *testing.T) {
	t.Parallel()

	exact := bytes.Repeat([]byte("a"), maxDAVLogBodyBytes)
	if got, truncated := truncateDAVLogBody(exact); truncated || len(got) != maxDAVLogBodyBytes {
		t.Fatalf("exact boundary: truncated=%v len=%d, want false/%d", truncated, len(got), maxDAVLogBodyBytes)
	}

	// Odd ASCII prefix + 2-byte UTF-8 rune ("é") places the 2-byte rune across
	// byte 4095..4096 so a naive raw[:4096] slice would split it.
	twoByteSplit := append([]byte("a"), bytes.Repeat([]byte("é"), maxDAVLogBodyBytes/2+10)...)
	got, truncated := truncateDAVLogBody(twoByteSplit)
	if !truncated || len(got) != maxDAVLogBodyBytes-1 || !utf8.ValidString(got) || strings.ContainsRune(got, utf8.RuneError) {
		t.Fatalf("2-byte split: truncated=%v len=%d valid=%v", truncated, len(got), utf8.ValidString(got))
	}

	// 4-byte UTF-8 rune ("😀") straddling byte 4096 (starts at 4095).
	fourByteSplit := append(bytes.Repeat([]byte("a"), maxDAVLogBodyBytes-1), []byte("😀tail")...)
	got, truncated = truncateDAVLogBody(fourByteSplit)
	if !truncated || len(got) != maxDAVLogBodyBytes-1 || !utf8.ValidString(got) || strings.ContainsRune(got, utf8.RuneError) {
		t.Fatalf("4-byte split: truncated=%v len=%d valid=%v", truncated, len(got), utf8.ValidString(got))
	}

	// Non-UTF-8 continuation bytes fall back to the exact byte cap rather than underflowing.
	garbage := bytes.Repeat([]byte{0x80}, maxDAVLogBodyBytes+10)
	got, truncated = truncateDAVLogBody(garbage)
	if !truncated || len(got) != maxDAVLogBodyBytes {
		t.Fatalf("invalid utf8 fallback: truncated=%v len=%d, want true/%d", truncated, len(got), maxDAVLogBodyBytes)
	}
}

func TestIsSyncCollectionXML(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
		want bool
	}{
		{
			name: "malformed_sync_collection_with_xml_decl_and_comment",
			raw:  "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!-- ios -->\n<A:sync-collection xmlns:A=\"DAV:\"><A:sync-token>",
			want: true,
		},
		{
			name: "proppatch_with_private_name",
			raw:  `<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:displayname>Secret Calendar`,
			want: false,
		},
		{
			name: "addressbook_query_with_search_text",
			raw:  `<C:addressbook-query xmlns:C="urn:ietf:params:xml:ns:carddav"><C:filter><C:prop-filter name="FN"><C:text-match>sync-collection`,
			want: false,
		},
		{
			name: "wrong_namespace_sync_collection",
			raw:  `<X:sync-collection xmlns:X="urn:other:ns"><X:broken`,
			want: false,
		},
		{
			name: "unclosed_start_tag",
			raw:  `<D:sync-collection xmlns:D="DAV:"`,
			want: false,
		},
	}

	for _, tc := range cases {
		if got := isSyncCollectionXML([]byte(tc.raw)); got != tc.want {
			t.Errorf("%s: isSyncCollectionXML = %v, want %v", tc.name, got, tc.want)
		}
	}
}
