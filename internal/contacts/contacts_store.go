package contacts

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// ContactSummary is one projected Contact item returned by Address Book and
// unified Workspace Contact listings.
type ContactSummary struct {
	ID            string
	AddressBookID string
	ETag          string
	PhotoURL      string
	Fields
	Email    string
	Phone    string
	sortKeys [2]string
}

// ListContactsParams configures cursor-paginated Contact listing for an
// Address Book or across all Address Books in a Workspace (when AddressBookID
// is empty).
type ListContactsParams struct {
	AddressBookID string
	GroupID       string
	Sort          string
	Direction     string
	Cursor        string
	Limit         int
}

// GetContactTx loads a Contact in workspaceID or returns 404.
func GetContactTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, contactID string) (sqlcgen.Contact, error) {
	if !id.IsValid(id.PrefixContact, contactID) {
		return sqlcgen.Contact{}, httpx.NewProblem(404, "not_found", "Contact not found")
	}
	row, err := q.GetContact(ctx, sqlcgen.GetContactParams{
		WorkspaceID: workspaceID,
		ID:          contactID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return row, httpx.NewProblem(404, "not_found", "Contact not found")
	}
	return row, err
}

// ContactDetail bundles a Contact row with its active birthday-following task
// count for single-Contact reads.
type ContactDetail struct {
	Row                sqlcgen.Contact
	FollowingTaskCount int64
}

// GetContact loads a Contact in workspaceID.
func (s *Service) GetContact(ctx context.Context, workspaceID, contactID string) (sqlcgen.Contact, error) {
	return GetContactTx(ctx, s.store.Queries(), workspaceID, contactID)
}

// GetContactDetail loads a Contact and its active following-task count in one
// read transaction.
func (s *Service) GetContactDetail(ctx context.Context, workspaceID, contactID string) (ContactDetail, error) {
	var detail ContactDetail
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := GetContactTx(ctx, q, workspaceID, contactID)
		if err != nil {
			return err
		}
		detail.Row = row
		if hook := s.getContactFollowHook(); hook != nil {
			count, err := hook.CountBirthdayFollowingTasksTx(ctx, q, workspaceID, row.ID)
			if err != nil {
				return err
			}
			detail.FollowingTaskCount = count
		}
		return nil
	})
	return detail, err
}

// GetContactPhoto loads a Contact's supported embedded raster photo, or returns
// 404 with private, no-store cache headers.
func (s *Service) GetContactPhoto(ctx context.Context, workspaceID, contactID string) ([]byte, string, error) {
	row, err := s.GetContact(ctx, workspaceID, contactID)
	if err != nil {
		return nil, "", err
	}
	data, mediaType := EmbeddedPhoto(row.Card)
	if data == nil {
		return nil, "", httpx.NewProblem(404, "not_found", "No supported embedded Contact photo").WithHeader("Cache-Control", "private, no-store")
	}
	return data, mediaType, nil
}

// ListContacts returns a cursor-paginated page of Contacts in an Address Book,
// optionally filtered by Contact Group and sorted by first or last name.
func (s *Service) ListContacts(ctx context.Context, workspaceID string, params ListContactsParams) (pagination.Page[ContactSummary], error) {
	sortMode, err := normalizeContactSort(params.Sort)
	if err != nil {
		return pagination.Page[ContactSummary]{}, err
	}
	direction := params.Direction
	if direction == "" {
		direction = "after"
	}
	if direction != "after" && direction != "before" {
		return pagination.Page[ContactSummary]{}, httpx.NewProblem(400, "invalid_direction", "direction must be after or before")
	}
	limit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[ContactSummary]{}, httpx.NewProblem(400, "invalid_limit", err.Error())
	}
	if direction == "before" && params.Cursor == "" {
		return pagination.Page[ContactSummary]{}, httpx.NewProblem(400, "invalid_cursor", "Pagination cursor is required when direction is before")
	}
	scope := contactsListScope(params.AddressBookID, params.GroupID, sortMode)
	cursor, err := ReadCursor(params.Cursor, scope, id.PrefixContact)
	if err != nil {
		return pagination.Page[ContactSummary]{}, err
	}
	var names [2]string
	inclusiveAfter := false
	if params.Cursor != "" {
		rest := strings.TrimPrefix(cursor.Timestamp, scope)
		if trimmed, ok := strings.CutPrefix(rest, "at:"); ok {
			inclusiveAfter = true
			rest = trimmed
		}
		if err := json.Unmarshal([]byte(rest), &names); err != nil {
			return pagination.Page[ContactSummary]{}, httpx.NewProblem(400, "invalid_cursor", "Invalid pagination cursor")
		}
	}
	items := make([]ContactSummary, 0, limit+1)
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
		appendSummary := func(contactID, addressBookID string, version int64, firstName, lastName, organization, cardHeader string, photoVersion int64, firstKey, lastKey string) error {
			item, err := contactListSummaryTx(ctx, q, workspaceID, contactID, addressBookID, version, firstName, lastName, organization, cardHeader, photoVersion, [2]string{firstKey, lastKey})
			if err != nil {
				return err
			}
			items = append(items, item)
			return nil
		}
		pageLimit := int64(limit + 1)
		if bookID == "" {
			switch {
			case sortMode == "last" && direction == "before":
				rows, err := q.ListWorkspaceContactsLastNameBefore(ctx, sqlcgen.ListWorkspaceContactsLastNameBeforeParams{
					WorkspaceID: workspaceID,
					FirstCursor: names[0],
					LastCursor:  names[1],
					IDCursor:    cursor.ID,
					PageLimit:   pageLimit,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
						return err
					}
				}
			case sortMode == "last" && inclusiveAfter:
				rows, err := q.ListWorkspaceContactsLastNameFrom(ctx, sqlcgen.ListWorkspaceContactsLastNameFromParams{
					WorkspaceID: workspaceID,
					FirstCursor: names[0],
					LastCursor:  names[1],
					IDCursor:    cursor.ID,
					PageLimit:   pageLimit,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
						return err
					}
				}
			case sortMode == "last":
				rows, err := q.ListWorkspaceContactsLastName(ctx, sqlcgen.ListWorkspaceContactsLastNameParams{
					WorkspaceID: workspaceID,
					FirstCursor: names[0],
					LastCursor:  names[1],
					IDCursor:    cursor.ID,
					PageLimit:   pageLimit,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
						return err
					}
				}
			case direction == "before":
				rows, err := q.ListWorkspaceContactsFirstNameBefore(ctx, sqlcgen.ListWorkspaceContactsFirstNameBeforeParams{
					WorkspaceID: workspaceID,
					FirstCursor: names[0],
					LastCursor:  names[1],
					IDCursor:    cursor.ID,
					PageLimit:   pageLimit,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
						return err
					}
				}
			case inclusiveAfter:
				rows, err := q.ListWorkspaceContactsFirstNameFrom(ctx, sqlcgen.ListWorkspaceContactsFirstNameFromParams{
					WorkspaceID: workspaceID,
					FirstCursor: names[0],
					LastCursor:  names[1],
					IDCursor:    cursor.ID,
					PageLimit:   pageLimit,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
						return err
					}
				}
			default:
				rows, err := q.ListWorkspaceContactsFirstName(ctx, sqlcgen.ListWorkspaceContactsFirstNameParams{
					WorkspaceID: workspaceID,
					FirstCursor: names[0],
					LastCursor:  names[1],
					IDCursor:    cursor.ID,
					PageLimit:   pageLimit,
				})
				if err != nil {
					return err
				}
				for _, r := range rows {
					if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
						return err
					}
				}
			}
			return nil
		}
		switch {
		case sortMode == "last" && direction == "before":
			rows, err := q.ListContactsLastNameBefore(ctx, sqlcgen.ListContactsLastNameBeforeParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
				FirstCursor:   names[0],
				LastCursor:    names[1],
				IDCursor:      cursor.ID,
				PageLimit:     pageLimit,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
					return err
				}
			}
		case sortMode == "last" && inclusiveAfter:
			rows, err := q.ListContactsLastNameFrom(ctx, sqlcgen.ListContactsLastNameFromParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
				FirstCursor:   names[0],
				LastCursor:    names[1],
				IDCursor:      cursor.ID,
				PageLimit:     pageLimit,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
					return err
				}
			}
		case sortMode == "last":
			rows, err := q.ListContactsLastName(ctx, sqlcgen.ListContactsLastNameParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
				FirstCursor:   names[0],
				LastCursor:    names[1],
				IDCursor:      cursor.ID,
				PageLimit:     pageLimit,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
					return err
				}
			}
		case direction == "before":
			rows, err := q.ListContactsFirstNameBefore(ctx, sqlcgen.ListContactsFirstNameBeforeParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
				FirstCursor:   names[0],
				LastCursor:    names[1],
				IDCursor:      cursor.ID,
				PageLimit:     pageLimit,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
					return err
				}
			}
		case inclusiveAfter:
			rows, err := q.ListContactsFirstNameFrom(ctx, sqlcgen.ListContactsFirstNameFromParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
				FirstCursor:   names[0],
				LastCursor:    names[1],
				IDCursor:      cursor.ID,
				PageLimit:     pageLimit,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
					return err
				}
			}
		default:
			rows, err := q.ListContactsFirstName(ctx, sqlcgen.ListContactsFirstNameParams{
				WorkspaceID:   workspaceID,
				AddressBookID: bookID,
				GroupID:       params.GroupID,
				FirstCursor:   names[0],
				LastCursor:    names[1],
				IDCursor:      cursor.ID,
				PageLimit:     pageLimit,
			})
			if err != nil {
				return err
			}
			for _, r := range rows {
				if err := appendSummary(r.ID, r.AddressBookID, r.Version, r.FirstName, r.LastName, r.Organization, r.CardHeader, r.PhotoVersion, r.FirstKey, r.LastKey); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		return pagination.Page[ContactSummary]{}, err
	}
	page, err := BuildPage(items, limit, func(r ContactSummary) (pagination.Cursor, error) {
		raw, err := json.Marshal(r.sortKeys)
		return pagination.Cursor{Timestamp: scope + string(raw), ID: r.ID}, err
	})
	if err != nil {
		return pagination.Page[ContactSummary]{}, err
	}
	if direction == "before" {
		slices.Reverse(page.Items)
	}
	return page, nil
}

func contactListSummaryTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, contactID, addressBookID string, version int64, firstName, lastName, organization, cardHeader string, photoVersion int64, sortKeys [2]string) (ContactSummary, error) {
	line := ReadListLine(cardHeader)
	// A portable vCard can put an embedded PHOTO before FN. Only load the
	// rest of a card when its header was truncated before what the list
	// shows: the name, and an email or phone for the second line.
	if (line.Name == "" || line.Email == "" && line.Phone == "") && len(cardHeader) == 20480 {
		row, err := GetContactTx(ctx, q, workspaceID, contactID)
		if err != nil {
			return ContactSummary{}, err
		}
		line = ReadListLine(row.Card)
	}
	return ContactSummary{
		ID:            contactID,
		AddressBookID: addressBookID,
		ETag:          ContactETag(contactID, version),
		PhotoURL:      PhotoURL(contactID, photoVersion),
		Fields: Fields{
			FirstName:    firstName,
			LastName:     lastName,
			Organization: organization,
			DisplayName:  line.Name,
		},
		Email:    line.Email,
		Phone:    line.Phone,
		sortKeys: sortKeys,
	}, nil
}

// EditCard applies an Edit to a canonical vCard and enforces size and display
// name validation, mapping failures to leaf httpx.Problem errors.
func EditCard(card string, edit Edit) (string, error) {
	result, err := Patch(card, edit)
	if errors.Is(err, ErrInvalidPhoto) {
		return "", httpx.NewProblem(422, "invalid_contact_photo", err.Error())
	}
	if err != nil {
		return "", httpx.NewProblem(422, "invalid_contact", err.Error())
	}
	if len(result) > MaxCardBytes {
		return "", httpx.NewProblem(422, "contact_too_large", "The Contact exceeds 5 MiB")
	}
	fields, _ := Project(result)
	if strings.TrimSpace(fields.DisplayName) == "" {
		return "", httpx.NewProblem(422, "invalid_contact", "Enter a name, nickname, or organization")
	}
	return result, nil
}

// CreateContactTx builds and inserts a new Contact inside the caller's write
// transaction (such as the transactional creation middleware).
func (s *Service) CreateContactTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID string, edit Edit) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
			return sqlcgen.Contact{}, err
		}
	}
	contactID, err := id.New(id.PrefixContact)
	if err != nil {
		return sqlcgen.Contact{}, err
	}
	uid := NormalizeUID(contactID)
	if err := EnsureAvailableAddressObjectUIDTx(ctx, q, workspaceID, bookID, uid); err != nil {
		return sqlcgen.Contact{}, err
	}
	card, err := EditCard(NewCard(uid), edit)
	if err != nil {
		return sqlcgen.Contact{}, err
	}
	return s.InsertContactTx(ctx, q, origin, workspaceID, bookID, contactID, uid, "", card)
}

// EditContact patches a Contact inside an authorized write transaction with
// ETag precondition checking.
func (s *Service) EditContact(ctx context.Context, p *authctx.Principal, origin Origin, contactID, ifMatch string, edit Edit) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	var updated sqlcgen.Contact
	err := s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		current, err := GetContactTx(ctx, q, workspace, contactID)
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, current.AddressBookID); err != nil {
				return err
			}
		}
		if err := CheckContactMatch(current, ifMatch); err != nil {
			return err
		}
		card, err := EditCard(current.Card, edit)
		if err != nil {
			return err
		}
		updated, err = s.ReplaceContactTx(ctx, q, origin, current, card)
		return err
	})
	return updated, err
}

// DeleteContact removes a Contact (and its Contact Group memberships when
// origin.UpdatesGroupMembershipsOnDelete is true) inside an authorized write
// transaction with ETag precondition checking.
func (s *Service) DeleteContact(ctx context.Context, p *authctx.Principal, origin Origin, contactID, ifMatch string) error {
	return s.DeleteContactWithAction(ctx, p, origin, contactID, ifMatch, ContactFollowActionDefault)
}

// DeleteContactWithAction removes a Contact inside an authorized write
// transaction with ETag precondition checking and forwards followAction to the
// birthday-following hook.
func (s *Service) DeleteContactWithAction(ctx context.Context, p *authctx.Principal, origin Origin, contactID, ifMatch string, followAction ContactFollowAction) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	switch followAction {
	case ContactFollowActionDefault, ContactFollowActionKeep, ContactFollowActionDelete:
	default:
		return httpx.NewProblem(422, "invalid_following_tasks_action", "following_tasks_action must be keep or delete")
	}
	return s.writeTx(ctx, p, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		current, err := GetContactTx(ctx, q, workspace, contactID)
		if err != nil {
			return err
		}
		if !origin.AllowsReadOnlyAddressBook() {
			if err := WritableAddressBookTx(ctx, q, workspace, current.AddressBookID); err != nil {
				return err
			}
		}
		if err := CheckContactMatch(current, ifMatch); err != nil {
			return err
		}
		return s.deleteContactTxWithAction(ctx, q, origin, current, followAction)
	})
}

// InsertContactTx writes a Contact row, enqueues outbound provider sync (when
// origin.PushesToProvider is true), updates FTS5, appends the Workspace
// change, and notifies the birthday-following hook in the caller's single
// transaction. An empty davName gives the card its default DAV member name
// (<id>.vcf).
func (s *Service) InsertContactTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, bookID, contactID, uid, davName, card string) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, workspaceID, bookID); err != nil {
			return sqlcgen.Contact{}, err
		}
	}
	if err := refuseGooglePhotoTx(ctx, q, workspaceID, bookID, "", card); err != nil {
		return sqlcgen.Contact{}, err
	}
	if origin.PushesToProvider() {
		var err error
		card, err = NativeContactCardTx(ctx, q, workspaceID, bookID, card)
		if err != nil {
			return sqlcgen.Contact{}, err
		}
	}
	fields, _ := Project(card)
	row, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
		ID:            contactID,
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		Uid:           uid,
		DavName:       sql.NullString{String: davName, Valid: davName != ""},
		FirstName:     fields.FirstName,
		LastName:      fields.LastName,
		Organization:  fields.Organization,
		Card:          card,
	})
	if err != nil {
		return row, err
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnContactUpsertTx(ctx, q, row); err != nil {
			return row, err
		}
	}
	if err := s.RecordContactChangeTx(ctx, q, row, wsync.OpUpsert); err != nil {
		return row, err
	}
	if err := s.syncBirthdayDAVTx(ctx, q, row, false); err != nil {
		return row, err
	}
	if hook := s.getContactFollowHook(); hook != nil {
		if err := hook.OnContactUpsertTx(ctx, q, origin, row); err != nil {
			return row, err
		}
	}
	return row, nil
}

// ReplaceContactTx updates a Contact's canonical card, enqueues outbound
// provider sync (when origin.PushesToProvider is true), updates FTS5, appends
// the Workspace change, and notifies the birthday-following hook in the caller's
// single transaction.
func (s *Service) ReplaceContactTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, current sqlcgen.Contact, card string) (sqlcgen.Contact, error) {
	if err := origin.Validate(); err != nil {
		return sqlcgen.Contact{}, err
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, current.WorkspaceID, current.AddressBookID); err != nil {
			return sqlcgen.Contact{}, err
		}
	}
	if card == current.Card {
		return current, nil
	}
	if err := refuseGooglePhotoTx(ctx, q, current.WorkspaceID, current.AddressBookID, current.Card, card); err != nil {
		return current, err
	}
	fields, _ := Project(card)
	row, err := q.UpdateContact(ctx, sqlcgen.UpdateContactParams{
		WorkspaceID:  current.WorkspaceID,
		ID:           current.ID,
		FirstName:    fields.FirstName,
		LastName:     fields.LastName,
		Organization: fields.Organization,
		Card:         card,
	})
	if err != nil {
		return row, err
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnContactUpsertTx(ctx, q, row); err != nil {
			return row, err
		}
	}
	if err := s.RecordContactChangeTx(ctx, q, row, wsync.OpUpsert); err != nil {
		return row, err
	}
	if err := s.syncBirthdayDAVTx(ctx, q, row, false); err != nil {
		return row, err
	}
	if hook := s.getContactFollowHook(); hook != nil {
		if err := hook.OnContactUpsertTx(ctx, q, origin, row); err != nil {
			return row, err
		}
	}
	return row, nil
}

// DeleteContactTx deletes a Contact row in the caller's transaction, also
// removing its UID from Contact Groups in the same Address Book when
// origin.UpdatesGroupMembershipsOnDelete is true.
func (s *Service) DeleteContactTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.Contact) error {
	return s.deleteContactTxWithAction(ctx, q, origin, row, ContactFollowActionDefault)
}

func (s *Service) deleteContactTxWithAction(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.Contact, action ContactFollowAction) error {
	return s.deleteContactTxWithOptions(ctx, q, origin, row, action, origin.TrashesOnDelete())
}

func (s *Service) deleteContactTxWithOptions(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.Contact, action ContactFollowAction, trash bool) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	if origin.Kind() == OriginKindMCP && !trash {
		return mcpForbidden("permanent Contact deletion is not allowed")
	}
	if !origin.AllowsReadOnlyAddressBook() {
		if err := WritableAddressBookTx(ctx, q, row.WorkspaceID, row.AddressBookID); err != nil {
			return err
		}
	}
	var formerGroups []TrashGroupRef
	if trash {
		groupsByUID, err := listContactGroupRefsTx(ctx, q, row.WorkspaceID, row.AddressBookID, []string{row.Uid})
		if err != nil {
			return err
		}
		formerGroups = groupsByUID[row.Uid]
	}
	if origin.UpdatesGroupMembershipsOnDelete() {
		if err := s.removeContactsFromGroupsTx(ctx, q, origin, row.WorkspaceID, row.AddressBookID, []string{row.Uid}); err != nil {
			return err
		}
	}
	return s.deleteContactRowTx(ctx, q, origin, row, action, trash, formerGroups)
}

// DeleteContactByIDTx loads and deletes a Contact by ID inside the caller's
// transaction. If the Contact is already absent, it returns nil.
func (s *Service) DeleteContactByIDTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, contactID string) error {
	if err := origin.Validate(); err != nil {
		return err
	}
	person, err := q.GetContact(ctx, sqlcgen.GetContactParams{
		WorkspaceID: workspaceID,
		ID:          contactID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return s.DeleteContactTx(ctx, q, origin, person)
}

func (s *Service) deleteContactRowTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.Contact, action ContactFollowAction, trash bool, formerGroups []TrashGroupRef) error {
	if origin.Kind() == OriginKindMCP && !trash {
		return mcpForbidden("permanent Contact deletion is not allowed")
	}
	if trash && row.Card == "" {
		loaded, err := q.GetContact(ctx, sqlcgen.GetContactParams{
			WorkspaceID: row.WorkspaceID,
			ID:          row.ID,
		})
		if err != nil {
			return err
		}
		row = loaded
	}
	if origin.PushesToProvider() {
		if err := s.outbox.OnContactDeleteTx(ctx, q, row); err != nil {
			return err
		}
	}
	if trash {
		if err := s.snapshotContactTrashTx(ctx, q, row, formerGroups); err != nil {
			return err
		}
	}
	if err := q.DeleteContact(ctx, sqlcgen.DeleteContactParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.ID,
	}); err != nil {
		return err
	}
	if err := s.RecordContactChangeTx(ctx, q, row, wsync.OpDelete); err != nil {
		return err
	}
	if err := s.syncBirthdayDAVTx(ctx, q, row, true); err != nil {
		return err
	}
	if hook := s.getContactFollowHook(); hook != nil {
		if err := hook.OnContactDeleteTx(ctx, q, origin, row, action); err != nil {
			return err
		}
	}
	return nil
}
