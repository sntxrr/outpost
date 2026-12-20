package contacts

import (
	"context"
	"regexp"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// AddressBookPalette is the ordered set of six preset colors copied from
// Mail's account color swatches (web/src/settings/mail.tsx). New Address Books
// (and migration 00132_address_book_colors.sql for existing books without a
// linked provider Mail Account) take the first unused color in this list.
var AddressBookPalette = []string{
	"#3b82f6", // blue
	"#10b981", // emerald
	"#f59e0b", // amber
	"#f43f5e", // rose
	"#8b5cf6", // violet
	"#06b6d4", // cyan
}

var addressBookColorPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// NormalizeAddressBookColor validates raw as a #rrggbb hex color and returns
// its lowercase canonical form.
func NormalizeAddressBookColor(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if !addressBookColorPattern.MatchString(trimmed) {
		return "", false
	}
	return strings.ToLower(trimmed), true
}

// NextAddressBookColor returns the first palette color missing from used, or
// cycles through AddressBookPalette once every color is taken.
func NextAddressBookColor(used []string) string {
	taken := make(map[string]bool, len(used))
	for _, color := range used {
		taken[strings.ToLower(color)] = true
	}
	for _, color := range AddressBookPalette {
		if !taken[color] {
			return color
		}
	}
	return AddressBookPalette[len(used)%len(AddressBookPalette)]
}

// isMissingAddressBookColorColumn reports whether err comes from running against
// a pre-00132 schema where address_books.color does not exist yet (such as
// release-upgrade test fixtures populating an older database).
func isMissingAddressBookColorColumn(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "no such column: color") ||
		strings.Contains(msg, "table address_books has no column named color")
}

// NextAddressBookColorTx returns the next unused preset color for an Address
// Book in workspaceID.
func NextAddressBookColorTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (string, error) {
	used, err := q.ListAddressBookColors(ctx, workspaceID)
	if err != nil {
		if isMissingAddressBookColorColumn(err) {
			return AddressBookPalette[0], nil
		}
		return "", err
	}
	return NextAddressBookColor(used), nil
}
