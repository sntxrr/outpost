package contacts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// ContactIndexSection describes one contiguous letter run in the sorted
// Contact list. Because SQLite sorts accented characters after ASCII Z and
// symbols/non-Latin scripts both before A and after Z, the same letter may
// appear in more than one run in exact walk order.
type ContactIndexSection struct {
	Letter      string `json:"letter" doc:"Section bucket: A–Z after Unicode NFD accent folding, or # for digits, symbols, and non-Latin scripts."`
	Offset      int    `json:"offset" doc:"0-based row offset of this section run within the sorted Contact list."`
	Count       int    `json:"count" doc:"Number of Contacts in this contiguous section run."`
	StartCursor string `json:"start_cursor" doc:"Opaque keyset cursor positioned right before this section's first row."`
}

// ContactJump locates one Contact inside the sorted Contact list.
type ContactJump struct {
	Offset int    `json:"offset" doc:"0-based row offset of the requested Contact within the sorted list."`
	Cursor string `json:"cursor" doc:"Opaque keyset cursor positioned right before the requested Contact."`
}

// ContactsIndex summarizes the full sorted Contact list for an Address Book
// (and optional Contact Group) without returning row payloads.
type ContactsIndex struct {
	TotalCount  int                   `json:"total_count" doc:"Total Contacts matching the Address Book and optional Contact Group."`
	Sections    []ContactIndexSection `json:"sections" nullable:"false" doc:"Contiguous letter runs in exact sort order."`
	ContactJump *ContactJump          `json:"contact_jump,omitempty" doc:"Position of contact_id when requested and present in this Address Book and optional Contact Group."`
}

// ContactsIndexParams configures GetContactsIndex.
type ContactsIndexParams struct {
	AddressBookID string
	GroupID       string
	Sort          string
	ContactID     string
}

// foldLatinSpecial maps non-decomposing Latin letters to their base A–Z bucket.
func foldLatinSpecial(r rune) (string, bool) {
	switch r {
	case 'Ł', 'ł':
		return "L", true
	case 'Ø', 'ø':
		return "O", true
	case 'Đ', 'đ', 'Ð', 'ð':
		return "D", true
	case 'Æ', 'æ':
		return "A", true
	case 'Œ', 'œ':
		return "O", true
	case 'ß', 'ẞ':
		return "S", true
	case 'Þ', 'þ':
		return "T", true
	case 'ı':
		return "I", true
	default:
		return "", false
	}
}

// IndexLetter maps a Contact's primary sort key to A–Z (after Unicode NFKD
// accent/compatibility folding and common non-decomposing Latin letters) or #
// (digits, symbols, and non-Latin scripts).
func IndexLetter(sortKey string) string {
	r, _ := utf8.DecodeRuneInString(sortKey)
	if r == utf8.RuneError || r == 0 {
		return "#"
	}
	if letter, ok := foldLatinSpecial(r); ok {
		return letter
	}
	for _, dr := range norm.NFKD.String(string(r)) {
		if unicode.Is(unicode.Mn, dr) {
			continue
		}
		if letter, ok := foldLatinSpecial(dr); ok {
			return letter
		}
		if dr >= 'a' && dr <= 'z' {
			return string(dr - ('a' - 'A'))
		}
		if dr >= 'A' && dr <= 'Z' {
			return string(dr)
		}
		return "#"
	}
	return "#"
}

func normalizeContactSort(sort string) (string, error) {
	switch sort {
	case "", "first":
		return "first", nil
	case "last":
		return "last", nil
	default:
		return "", httpx.NewProblem(400, "invalid_sort", "sort must be first or last")
	}
}

func contactsListScope(bookID, groupID, sort string) string {
	// "keys" marks cursors that hold sort keys, so a cursor from before the
	// keys skipped leading punctuation is refused instead of misplaced.
	bookScope := bookID
	if bookScope == "" {
		bookScope = "all"
	}
	scope := bookScope + ":" + sort + ":keys:"
	if groupID != "" {
		scope = groupID + ":" + scope
	}
	return scope
}

func encodeContactCursor(scope string, sortKeys [2]string, contactID string, inclusiveAfter bool) (string, error) {
	raw, err := json.Marshal(sortKeys)
	if err != nil {
		return "", err
	}
	ts := scope
	if inclusiveAfter {
		ts += "at:"
	}
	ts += string(raw)
	return pagination.EncodeCursor(pagination.Cursor{Timestamp: ts, ID: contactID})
}

type indexRow struct {
	id       string
	firstKey string
	lastKey  string
}

// GetContactsIndex walks the sorted Contact keys for an Address Book (or all
// Address Books in the Workspace when AddressBookID is empty) and optional
// Contact Group to return total_count, contiguous letter sections with opaque
// start cursors, and an optional contact_jump for contact_id.
func (s *Service) GetContactsIndex(ctx context.Context, workspaceID string, params ContactsIndexParams) (ContactsIndex, error) {
	sortMode, err := normalizeContactSort(params.Sort)
	if err != nil {
		return ContactsIndex{}, err
	}
	scope := contactsListScope(params.AddressBookID, params.GroupID, sortMode)

	result := ContactsIndex{
		Sections: make([]ContactIndexSection, 0),
	}
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		bookID := params.AddressBookID
		if bookID != "" {
			if err := CheckAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
				return err
			}
		}
		if params.GroupID != "" {
			group, err := GetContactGroupTx(ctx, q, workspaceID, params.GroupID)
			if err != nil {
				return err
			}
			if bookID != "" && bookID != group.AddressBookID {
				return httpx.NewProblem(404, "not_found", "Contact Group not found")
			}
			bookID = group.AddressBookID
		}
		if params.ContactID != "" {
			if !id.IsValid(id.PrefixContact, params.ContactID) {
				return httpx.NewProblem(404, "not_found", "Contact not found")
			}
			_, err := q.CheckContactExists(ctx, sqlcgen.CheckContactExistsParams{
				WorkspaceID: workspaceID,
				ID:          params.ContactID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return httpx.NewProblem(404, "not_found", "Contact not found")
			}
			if err != nil {
				return err
			}
		}

		var rows []indexRow
		switch {
		case bookID == "" && sortMode == "last":
			dbRows, err := q.ListWorkspaceContactIndexLastName(ctx, workspaceID)
			if err != nil {
				return err
			}
			rows = make([]indexRow, len(dbRows))
			for i, r := range dbRows {
				rows[i] = indexRow{id: r.ID, firstKey: r.FirstKey, lastKey: r.LastKey}
			}
		case bookID == "":
			dbRows, err := q.ListWorkspaceContactIndexFirstName(ctx, workspaceID)
			if err != nil {
				return err
			}
			rows = make([]indexRow, len(dbRows))
			for i, r := range dbRows {
				rows[i] = indexRow{id: r.ID, firstKey: r.FirstKey, lastKey: r.LastKey}
			}
		case sortMode == "last":
			dbRows, err := q.ListContactIndexLastName(ctx, sqlcgen.ListContactIndexLastNameParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
			})
			if err != nil {
				return err
			}
			rows = make([]indexRow, len(dbRows))
			for i, r := range dbRows {
				rows[i] = indexRow{id: r.ID, firstKey: r.FirstKey, lastKey: r.LastKey}
			}
		default:
			dbRows, err := q.ListContactIndexFirstName(ctx, sqlcgen.ListContactIndexFirstNameParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
			})
			if err != nil {
				return err
			}
			rows = make([]indexRow, len(dbRows))
			for i, r := range dbRows {
				rows[i] = indexRow{id: r.ID, firstKey: r.FirstKey, lastKey: r.LastKey}
			}
		}

		result.TotalCount = len(rows)
		for offset, r := range rows {
			primaryKey := r.firstKey
			if sortMode == "last" {
				primaryKey = r.lastKey
			}
			letter := IndexLetter(primaryKey)
			if len(result.Sections) == 0 || result.Sections[len(result.Sections)-1].Letter != letter {
				startCursor, err := encodeContactCursor(scope, [2]string{r.firstKey, r.lastKey}, r.id, true)
				if err != nil {
					return err
				}
				result.Sections = append(result.Sections, ContactIndexSection{
					Letter:      letter,
					Offset:      offset,
					Count:       1,
					StartCursor: startCursor,
				})
			} else {
				result.Sections[len(result.Sections)-1].Count++
			}
			if params.ContactID != "" && r.id == params.ContactID {
				jumpCursor, err := encodeContactCursor(scope, [2]string{r.firstKey, r.lastKey}, r.id, true)
				if err != nil {
					return err
				}
				result.ContactJump = &ContactJump{
					Offset: offset,
					Cursor: jumpCursor,
				}
			}
		}
		return nil
	})
	if err != nil {
		return ContactsIndex{}, err
	}
	return result, nil
}
