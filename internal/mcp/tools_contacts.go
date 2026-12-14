package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/search"
)

const (
	maxContactGroupsPerBook = 100
	maxContactMemberships   = 100
)

func init() {
	registerToolSet(registerContactsTools)
}

func registerContactsTools(r *ToolRegistrar) {
	deps := r.Deps()

	AddTool(r, ToolSpec{
		Name: "list_address_books",
		App:  "contacts",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_address_books",
		Title:       "List Address Books",
		Description: "List Address Books in the Workspace along with their Contact Groups, write capability, sync status, and Contact counts.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Address Books",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListAddressBooksInput) (*sdkmcp.CallToolResult, ListAddressBooksOutput, error) {
		return handleListAddressBooks(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "list_contacts",
		App:  "contacts",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "list_contacts",
		Title:       "List Contacts",
		Description: "List Contacts in an Address Book, optionally filtered by group_id and sorted by first or last name.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "List Contacts",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ListContactsInput) (*sdkmcp.CallToolResult, ListContactsOutput, error) {
		return handleListContacts(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "get_contact",
		App:  "contacts",
		Tier: "read",
	}, &sdkmcp.Tool{
		Name:        "get_contact",
		Title:       "Get Contact",
		Description: "Read structured fields, details (emails, phones, addresses, notes, dates, URLs), and Contact Group memberships for a single Contact.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Get Contact",
			ReadOnlyHint:    true,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in GetContactInput) (*sdkmcp.CallToolResult, GetContactOutput, error) {
		return handleGetContact(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "create_contact",
		App:  "contacts",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "create_contact",
		Title:       "Create Contact",
		Description: "Create a structured Contact in a writable Address Book.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Create Contact",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in CreateContactInput) (*sdkmcp.CallToolResult, ContactMutationOutput, error) {
		return handleCreateContact(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "update_contact",
		App:  "contacts",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "update_contact",
		Title:       "Update Contact",
		Description: "Update structured fields and details of an existing Contact under a required etag. In details, omit line (or set line=-1) to add a new entry, or supply an existing line from get_contact to modify or clear it.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Update Contact",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in UpdateContactInput) (*sdkmcp.CallToolResult, ContactMutationOutput, error) {
		return handleUpdateContact(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "manage_contact_group",
		App:  "contacts",
		Tier: "write",
	}, &sdkmcp.Tool{
		Name:        "manage_contact_group",
		Title:       "Manage Contact Group",
		Description: "Create a Contact Group (action='create'), or rename and/or update Contact memberships on an existing Contact Group under a required etag (action='update'). Contact Group deletion is never permitted over MCP.",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Manage Contact Group",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(false),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in ManageContactGroupInput) (*sdkmcp.CallToolResult, ManageContactGroupOutput, error) {
		return handleManageContactGroup(ctx, deps, in)
	})

	AddTool(r, ToolSpec{
		Name: "trash_contact",
		App:  "contacts",
		Tier: "delete",
	}, &sdkmcp.Tool{
		Name:        "trash_contact",
		Title:       "Trash Contact",
		Description: "Soft-delete an individual Contact to restorable Contacts Trash under a required etag (never permanently purges and never deletes Contact Groups or Address Books).",
		Annotations: &sdkmcp.ToolAnnotations{
			Title:           "Trash Contact",
			ReadOnlyHint:    false,
			DestructiveHint: BoolPtr(true),
			IdempotentHint:  false,
			OpenWorldHint:   BoolPtr(false),
		},
	}, func(ctx context.Context, _ *sdkmcp.CallToolRequest, in TrashContactInput) (*sdkmcp.CallToolResult, TrashContactOutput, error) {
		return handleTrashContact(ctx, deps, in)
	})
}

// ListAddressBooksInput defines arguments for list_address_books.
type ListAddressBooksInput struct {
	Cursor string `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_address_books call."`
	Limit  int    `json:"limit,omitempty" jsonschema:"Maximum Address Books to return (default 25, max 50)."`
}

// ContactGroupItem is the structured MCP representation of a Contact Group.
type ContactGroupItem struct {
	ID            string `json:"id"`
	AddressBookID string `json:"address_book_id"`
	Name          string `json:"name"`
	ETag          string `json:"etag"`
	MemberCount   *int64 `json:"member_count,omitempty"`
}

// AddressBookItem is the structured MCP representation of an Address Book with its Contact Groups.
type AddressBookItem struct {
	ID              string             `json:"id"`
	Name            string             `json:"name"`
	Slug            string             `json:"slug"`
	Writable        bool               `json:"writable"`
	Synced          bool               `json:"synced"`
	ContactCount    int64              `json:"contact_count"`
	Groups          []ContactGroupItem `json:"groups"`
	GroupsTruncated bool               `json:"groups_truncated,omitempty"`
}

// ListAddressBooksOutput is the structured response for list_address_books.
type ListAddressBooksOutput struct {
	AddressBooks []AddressBookItem `json:"address_books"`
	NextCursor   string            `json:"next_cursor,omitempty"`
	HasMore      bool              `json:"has_more"`
}

// ListContactsInput defines arguments for list_contacts.
type ListContactsInput struct {
	AddressBookID string `json:"address_book_id,omitempty" jsonschema:"Address Book ID (adb_...). Required unless group_id is provided (in which case the group's Address Book is used)."`
	GroupID       string `json:"group_id,omitempty" jsonschema:"Optional Contact Group ID (cgr_...) filter."`
	Sort          string `json:"sort,omitempty" jsonschema:"Sort order: first (default) or last."`
	Cursor        string `json:"cursor,omitempty" jsonschema:"Opaque pagination cursor from a previous list_contacts call."`
	Limit         int    `json:"limit,omitempty" jsonschema:"Maximum Contacts to return (default 25, max 50)."`
}

// ContactListItem is the compact Contact representation in list_contacts.
type ContactListItem struct {
	ID           string `json:"id"`
	ETag         string `json:"etag"`
	DisplayName  string `json:"display_name,omitempty"`
	FirstName    string `json:"first_name,omitempty"`
	MiddleName   string `json:"middle_name,omitempty"`
	LastName     string `json:"last_name,omitempty"`
	NamePrefix   string `json:"name_prefix,omitempty"`
	NameSuffix   string `json:"name_suffix,omitempty"`
	Organization string `json:"organization,omitempty"`
	Department   string `json:"department,omitempty"`
	Email        string `json:"email,omitempty"`
	Phone        string `json:"phone,omitempty"`
}

// ListContactsOutput is the structured response for list_contacts.
type ListContactsOutput struct {
	AddressBookID string            `json:"address_book_id"`
	Contacts      []ContactListItem `json:"contacts"`
	NextCursor    string            `json:"next_cursor,omitempty"`
	HasMore       bool              `json:"has_more"`
	Truncated     bool              `json:"truncated"`
	TotalBytes    int               `json:"total_bytes"`
	ReturnedBytes int               `json:"returned_bytes"`
}

// TrimToBudget sheds trailing Contacts until ListContactsOutput fits within budget.
func (o *ListContactsOutput) TrimToBudget(budget int) bool {
	if o == nil || budget <= 0 {
		return false
	}
	origRaw, err := json.Marshal(o)
	if err != nil {
		return false
	}
	origBytes := len(origRaw)
	if origBytes <= budget {
		o.TotalBytes = origBytes
		o.ReturnedBytes = origBytes
		return true
	}
	o.Truncated = true
	o.HasMore = true
	o.NextCursor = ""
	o.TotalBytes = origBytes
	for len(o.Contacts) > 0 {
		o.Contacts = o.Contacts[:len(o.Contacts)-1]
		raw, err := json.Marshal(o)
		if err != nil {
			return false
		}
		o.ReturnedBytes = len(raw)
		if len(raw) <= budget {
			if finalRaw, ferr := json.Marshal(o); ferr == nil {
				o.ReturnedBytes = len(finalRaw)
				if len(finalRaw) <= budget {
					return true
				}
			}
		}
	}
	return false
}

// GetContactInput defines arguments for get_contact.
type GetContactInput struct {
	ID string `json:"id" jsonschema:"Contact ID (cnt_...)."`
}

// ContactAddressItem represents a structured postal address on a Contact.
type ContactAddressItem struct {
	POBox      string `json:"po_box,omitempty"`
	Extended   string `json:"extended,omitempty"`
	Street     string `json:"street,omitempty"`
	Locality   string `json:"locality,omitempty"`
	Region     string `json:"region,omitempty"`
	PostalCode string `json:"postal_code,omitempty"`
	Country    string `json:"country,omitempty"`
}

// ContactDetailEntry represents one structured Contact detail property.
type ContactDetailEntry struct {
	Line      int                 `json:"line"`
	Kind      string              `json:"kind"`
	Label     string              `json:"label,omitempty"`
	Value     string              `json:"value,omitempty"`
	Address   *ContactAddressItem `json:"address,omitempty"`
	OtherDate bool                `json:"other_date,omitempty"`
}

// ContactDetailItem is the full structured Contact returned by get/create/update_contact.
type ContactDetailItem struct {
	ID               string               `json:"id"`
	AddressBookID    string               `json:"address_book_id"`
	ETag             string               `json:"etag"`
	DisplayName      string               `json:"display_name,omitempty"`
	FirstName        string               `json:"first_name,omitempty"`
	MiddleName       string               `json:"middle_name,omitempty"`
	LastName         string               `json:"last_name,omitempty"`
	NamePrefix       string               `json:"name_prefix,omitempty"`
	NameSuffix       string               `json:"name_suffix,omitempty"`
	Organization     string               `json:"organization,omitempty"`
	Department       string               `json:"department,omitempty"`
	Details          []ContactDetailEntry `json:"details"`
	Groups           []ContactGroupItem   `json:"groups"`
	GroupsTruncated  bool                 `json:"groups_truncated,omitempty"`
	GroupsIncomplete bool                 `json:"groups_incomplete,omitempty"`
	InlineCategories []string             `json:"inline_categories"`
	HasPhoto         bool                 `json:"has_photo"`
}

// GetContactOutput is the structured response for get_contact.
type GetContactOutput struct {
	Contact       ContactDetailItem `json:"contact"`
	Truncated     bool              `json:"truncated"`
	TotalBytes    int               `json:"total_bytes"`
	ReturnedBytes int               `json:"returned_bytes"`
}

// ContactDetailInputArg specifies one detail entry when creating or updating a Contact.
type ContactDetailInputArg struct {
	Line      *int                `json:"line,omitempty" jsonschema:"Line index from get_contact to edit or remove (empty value removes). Omit or pass -1 to add a new detail."`
	Kind      string              `json:"kind" jsonschema:"Detail kind: EMAIL, TEL, ADR, URL, BDAY, ANNIVERSARY, IMPP, X-SOCIALPROFILE, NOTE, TITLE, or NICKNAME."`
	Label     string              `json:"label,omitempty" jsonschema:"Optional label such as Work, Home, or Mobile."`
	Value     string              `json:"value,omitempty" jsonschema:"Detail value (used for all kinds except ADR; empty string removes an existing line)."`
	Address   *ContactAddressItem `json:"address,omitempty" jsonschema:"Structured postal address components (used when kind is ADR)."`
	OtherDate bool                `json:"other_date,omitempty" jsonschema:"When true with kind ANNIVERSARY, stores an Apple X-ABDATE custom date."`
}

// CreateContactInput defines arguments for create_contact.
type CreateContactInput struct {
	AddressBookID string                  `json:"address_book_id" jsonschema:"Writable destination Address Book ID (adb_...)."`
	FirstName     *string                 `json:"first_name,omitempty" jsonschema:"Given name."`
	MiddleName    *string                 `json:"middle_name,omitempty" jsonschema:"Middle name."`
	LastName      *string                 `json:"last_name,omitempty" jsonschema:"Family name."`
	NamePrefix    *string                 `json:"name_prefix,omitempty" jsonschema:"Honorific prefix."`
	NameSuffix    *string                 `json:"name_suffix,omitempty" jsonschema:"Honorific suffix."`
	Organization  *string                 `json:"organization,omitempty" jsonschema:"Company or organization name."`
	Department    *string                 `json:"department,omitempty" jsonschema:"Department within organization."`
	Details       []ContactDetailInputArg `json:"details,omitempty" jsonschema:"Structured details (emails, phones, addresses, birthday, notes, URLs, etc.)."`
}

// UpdateContactInput defines arguments for update_contact.
type UpdateContactInput struct {
	ID           string                  `json:"id" jsonschema:"Contact ID (cnt_...)."`
	ETag         string                  `json:"etag" jsonschema:"Required current ETag of the Contact for optimistic concurrency."`
	FirstName    *string                 `json:"first_name,omitempty" jsonschema:"Updated given name."`
	MiddleName   *string                 `json:"middle_name,omitempty" jsonschema:"Updated middle name."`
	LastName     *string                 `json:"last_name,omitempty" jsonschema:"Updated family name."`
	NamePrefix   *string                 `json:"name_prefix,omitempty" jsonschema:"Updated honorific prefix."`
	NameSuffix   *string                 `json:"name_suffix,omitempty" jsonschema:"Updated honorific suffix."`
	Organization *string                 `json:"organization,omitempty" jsonschema:"Updated organization."`
	Department   *string                 `json:"department,omitempty" jsonschema:"Updated department."`
	Details      []ContactDetailInputArg `json:"details,omitempty" jsonschema:"Details to add (omit line or line=-1), edit (existing line), or remove (existing line with empty value/address)."`
}

// ContactMutationOutput is the structured response for create_contact and update_contact.
type ContactMutationOutput struct {
	Contact ContactDetailItem `json:"contact"`
}

// ManageContactGroupInput defines arguments for manage_contact_group.
type ManageContactGroupInput struct {
	Action           string   `json:"action" jsonschema:"Operation: create or update (Contact Group deletion is not allowed)."`
	AddressBookID    string   `json:"address_book_id,omitempty" jsonschema:"Writable Address Book ID (adb_...), required when action is create."`
	GroupID          string   `json:"group_id,omitempty" jsonschema:"Contact Group ID (cgr_...), required when action is update."`
	ETag             string   `json:"etag,omitempty" jsonschema:"Current ETag of the Contact Group, required when action is update."`
	Name             *string  `json:"name,omitempty" jsonschema:"Group name (required for create, optional rename for update)."`
	AddContactIDs    []string `json:"add_contact_ids,omitempty" jsonschema:"Contact IDs (cnt_...) in the same Address Book to add to the group (action='update')."`
	RemoveContactIDs []string `json:"remove_contact_ids,omitempty" jsonschema:"Contact IDs (cnt_...) to remove from the group (action='update')."`
}

// ManageContactGroupOutput is the structured response for manage_contact_group.
type ManageContactGroupOutput struct {
	Action string           `json:"action"`
	Group  ContactGroupItem `json:"group"`
}

// TrashContactInput defines arguments for trash_contact.
type TrashContactInput struct {
	ID   string `json:"id" jsonschema:"Contact ID (cnt_...)."`
	ETag string `json:"etag" jsonschema:"Required current ETag of the Contact for optimistic concurrency."`
}

// TrashContactOutput is the structured response for trash_contact.
type TrashContactOutput struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

func handleListAddressBooks(ctx context.Context, deps Dependencies, in ListAddressBooksInput) (*sdkmcp.CallToolResult, ListAddressBooksOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, ListAddressBooksOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListAddressBooksOutput{}, err
	}
	page, err := contactsSvc.ListAddressBooks(ctx, principal.WorkspaceID, strings.TrimSpace(in.Cursor), limit)
	if err != nil {
		return nil, ListAddressBooksOutput{}, mapContactsToolError(err)
	}
	books := make([]AddressBookItem, 0, len(page.Items))
	for _, b := range page.Items {
		groups, groupsTruncated, err := listAllGroupsForBook(ctx, contactsSvc, principal.WorkspaceID, b.ID)
		if err != nil {
			return nil, ListAddressBooksOutput{}, mapContactsToolError(err)
		}
		books = append(books, AddressBookItem{
			ID:              b.ID,
			Name:            b.Name,
			Slug:            b.Slug,
			Writable:        b.Writable,
			Synced:          strings.TrimSpace(b.SyncConnectionID) != "",
			ContactCount:    b.ContactCount,
			Groups:          groups,
			GroupsTruncated: groupsTruncated,
		})
	}
	out := ListAddressBooksOutput{
		AddressBooks: books,
		HasMore:      page.HasMore,
	}
	if page.NextCursor != nil {
		out.NextCursor = *page.NextCursor
	}
	return nil, out, nil
}

func listAllGroupsForBook(ctx context.Context, contactsSvc *contacts.Service, workspaceID, bookID string) ([]ContactGroupItem, bool, error) {
	groups := []ContactGroupItem{}
	cursor := ""
	truncated := false
	for len(groups) < maxContactGroupsPerBook {
		remaining := maxContactGroupsPerBook - len(groups)
		page, err := contactsSvc.ListContactGroups(ctx, workspaceID, bookID, cursor, remaining)
		if err != nil {
			return nil, false, err
		}
		for _, g := range page.Items {
			groups = append(groups, ContactGroupItem{
				ID:            g.ID,
				AddressBookID: g.AddressBookID,
				Name:          g.Name,
				ETag:          g.ETag,
				MemberCount:   g.MemberCount,
			})
		}
		if !page.HasMore || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		if len(groups) >= maxContactGroupsPerBook {
			truncated = true
			break
		}
		cursor = *page.NextCursor
	}
	return groups, truncated, nil
}

func handleListContacts(ctx context.Context, deps Dependencies, in ListContactsInput) (*sdkmcp.CallToolResult, ListContactsOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, ListContactsOutput{}, err
	}
	limit, err := NormalizeListLimit(in.Limit)
	if err != nil {
		return nil, ListContactsOutput{}, err
	}
	bookID := strings.TrimSpace(in.AddressBookID)
	groupID := strings.TrimSpace(in.GroupID)
	if bookID == "" && groupID != "" {
		group, err := contactsSvc.GetContactGroup(ctx, principal.WorkspaceID, groupID)
		if err != nil {
			return nil, ListContactsOutput{}, mapContactsToolError(err)
		}
		bookID = group.AddressBookID
	}
	if bookID == "" {
		return nil, ListContactsOutput{}, NewToolInputError("address_book_id is required (call list_address_books first, or supply group_id)")
	}
	page, err := contactsSvc.ListContacts(ctx, principal.WorkspaceID, contacts.ListContactsParams{
		AddressBookID: bookID,
		GroupID:       groupID,
		Sort:          strings.TrimSpace(in.Sort),
		Cursor:        strings.TrimSpace(in.Cursor),
		Limit:         limit,
	})
	if err != nil {
		return nil, ListContactsOutput{}, mapContactsToolError(err)
	}
	items := make([]ContactListItem, 0, len(page.Items))
	for _, c := range page.Items {
		items = append(items, ContactListItem{
			ID:           c.ID,
			ETag:         c.ETag,
			DisplayName:  c.DisplayName,
			FirstName:    c.FirstName,
			MiddleName:   c.MiddleName,
			LastName:     c.LastName,
			NamePrefix:   c.NamePrefix,
			NameSuffix:   c.NameSuffix,
			Organization: c.Organization,
			Department:   c.Department,
			Email:        c.Email,
			Phone:        c.Phone,
		})
	}
	out := ListContactsOutput{
		AddressBookID: bookID,
		Contacts:      items,
		HasMore:       page.HasMore,
	}
	if page.NextCursor != nil {
		out.NextCursor = *page.NextCursor
	}
	if raw, err := json.Marshal(out); err == nil {
		out.TotalBytes = len(raw)
		out.ReturnedBytes = len(raw)
	}
	return nil, out, nil
}

func handleGetContact(ctx context.Context, deps Dependencies, in GetContactInput) (*sdkmcp.CallToolResult, GetContactOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, GetContactOutput{}, err
	}
	contactID := strings.TrimSpace(in.ID)
	if contactID == "" {
		return nil, GetContactOutput{}, NewToolInputError("id is required")
	}
	detail, err := contactsSvc.GetContactDetail(ctx, principal.WorkspaceID, contactID)
	if err != nil {
		return nil, GetContactOutput{}, mapContactsToolError(err)
	}
	memberships, err := contactsSvc.ListContactMemberships(ctx, principal.WorkspaceID, contactID, "", maxContactMemberships)
	if err != nil {
		return nil, GetContactOutput{}, mapContactsToolError(err)
	}
	shaped, meta := shapeContactDetailItem(detail.Row, memberships)
	return nil, GetContactOutput{
		Contact:       shaped,
		Truncated:     meta.Truncated,
		TotalBytes:    meta.TotalBytes,
		ReturnedBytes: meta.ReturnedBytes,
	}, nil
}

func handleCreateContact(ctx context.Context, deps Dependencies, in CreateContactInput) (*sdkmcp.CallToolResult, ContactMutationOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, ContactMutationOutput{}, err
	}
	if deps.Store == nil || deps.Store() == nil {
		return nil, ContactMutationOutput{}, search.ErrServiceUnavailable
	}
	bookID := strings.TrimSpace(in.AddressBookID)
	if bookID == "" {
		return nil, ContactMutationOutput{}, NewToolInputError("address_book_id is required")
	}
	edit := contacts.Edit{
		FirstName:    in.FirstName,
		MiddleName:   in.MiddleName,
		LastName:     in.LastName,
		NamePrefix:   in.NamePrefix,
		NameSuffix:   in.NameSuffix,
		Organization: in.Organization,
		Department:   in.Department,
		Details:      convertContactDetailsInput(in.Details, true),
	}
	origin := contacts.OriginMCP(principal.UserID)
	var row sqlcgen.Contact
	err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorizeMCPMutationTx(ctx, deps, q, principal); err != nil {
			return err
		}
		var txErr error
		row, txErr = contactsSvc.CreateContactTx(ctx, q, origin, principal.WorkspaceID, bookID, edit)
		return txErr
	})
	if err != nil {
		return nil, ContactMutationOutput{}, mapContactsToolError(err)
	}
	shaped, _ := shapeContactDetailItem(row, contacts.ContactMemberships{})
	return nil, ContactMutationOutput{Contact: shaped}, nil
}

func handleUpdateContact(ctx context.Context, deps Dependencies, in UpdateContactInput) (*sdkmcp.CallToolResult, ContactMutationOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, ContactMutationOutput{}, err
	}
	contactID := strings.TrimSpace(in.ID)
	if contactID == "" {
		return nil, ContactMutationOutput{}, NewToolInputError("id is required")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, ContactMutationOutput{}, NewToolInputError("etag is required for update_contact")
	}
	edit := contacts.Edit{
		FirstName:    in.FirstName,
		MiddleName:   in.MiddleName,
		LastName:     in.LastName,
		NamePrefix:   in.NamePrefix,
		NameSuffix:   in.NameSuffix,
		Organization: in.Organization,
		Department:   in.Department,
		Details:      convertContactDetailsInput(in.Details, false),
	}
	row, err := contactsSvc.EditContact(ctx, principal, contacts.OriginMCP(principal.UserID), contactID, etag, edit)
	if err != nil {
		return nil, ContactMutationOutput{}, mapContactsToolError(err)
	}
	memberships, err := contactsSvc.ListContactMemberships(ctx, principal.WorkspaceID, row.ID, "", maxContactMemberships)
	groupsIncomplete := false
	if err != nil {
		// The Contact write already committed; log and mark groups_incomplete so
		// callers do not mistake a read failure for zero memberships.
		if deps.Logger != nil {
			logging.WithSubsystem(deps.Logger, "mcp").WarnContext(ctx, "mcp update_contact failed to reload memberships",
				"request_id", logging.RequestIDFromContext(ctx),
				"contact_id", row.ID,
				"error", err,
			)
		}
		memberships = contacts.ContactMemberships{}
		groupsIncomplete = true
	}
	shaped, _ := shapeContactDetailItem(row, memberships)
	shaped.GroupsIncomplete = groupsIncomplete
	return nil, ContactMutationOutput{Contact: shaped}, nil
}

func handleManageContactGroup(ctx context.Context, deps Dependencies, in ManageContactGroupInput) (*sdkmcp.CallToolResult, ManageContactGroupOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, ManageContactGroupOutput{}, err
	}
	action := strings.ToLower(strings.TrimSpace(in.Action))
	origin := contacts.OriginMCP(principal.UserID)

	switch action {
	case "create":
		if deps.Store == nil || deps.Store() == nil {
			return nil, ManageContactGroupOutput{}, search.ErrServiceUnavailable
		}
		bookID := strings.TrimSpace(in.AddressBookID)
		if bookID == "" {
			return nil, ManageContactGroupOutput{}, NewToolInputError("address_book_id is required when action is create")
		}
		if in.Name == nil || strings.TrimSpace(*in.Name) == "" {
			return nil, ManageContactGroupOutput{}, NewToolInputError("name is required when action is create")
		}
		if len(in.AddContactIDs) > 0 || len(in.RemoveContactIDs) > 0 {
			return nil, ManageContactGroupOutput{}, NewToolInputError("add_contact_ids and remove_contact_ids are only supported with action='update'")
		}
		var created sqlcgen.ContactGroup
		err = deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := authorizeMCPMutationTx(ctx, deps, q, principal); err != nil {
				return err
			}
			var txErr error
			created, txErr = contactsSvc.CreateContactGroupTx(ctx, q, origin, principal.WorkspaceID, bookID, contacts.GroupCreate{
				Name: strings.TrimSpace(*in.Name),
			})
			return txErr
		})
		if err != nil {
			return nil, ManageContactGroupOutput{}, mapContactsToolError(err)
		}
		return nil, ManageContactGroupOutput{
			Action: action,
			Group: ContactGroupItem{
				ID:            created.ID,
				AddressBookID: created.AddressBookID,
				Name:          created.Name,
				ETag:          contacts.GroupETag(created.ID, created.Version),
			},
		}, nil

	case "update":
		groupID := strings.TrimSpace(in.GroupID)
		if groupID == "" {
			return nil, ManageContactGroupOutput{}, NewToolInputError("group_id is required when action is update")
		}
		etag := strings.TrimSpace(in.ETag)
		if etag == "" {
			return nil, ManageContactGroupOutput{}, NewToolInputError("etag is required when action is update")
		}
		if in.Name == nil && len(in.AddContactIDs) == 0 && len(in.RemoveContactIDs) == 0 {
			return nil, ManageContactGroupOutput{}, NewToolInputError("supply name, add_contact_ids, or remove_contact_ids when action is update")
		}
		updated, err := contactsSvc.EditContactGroup(ctx, principal, origin, groupID, etag, contacts.GroupEdit{
			Name:             in.Name,
			AddContactIDs:    in.AddContactIDs,
			RemoveContactIDs: in.RemoveContactIDs,
		})
		if err != nil {
			return nil, ManageContactGroupOutput{}, mapContactsToolError(err)
		}
		return nil, ManageContactGroupOutput{
			Action: action,
			Group: ContactGroupItem{
				ID:            updated.ID,
				AddressBookID: updated.AddressBookID,
				Name:          updated.Name,
				ETag:          contacts.GroupETag(updated.ID, updated.Version),
			},
		}, nil

	case "delete", "remove", "trash":
		return nil, ManageContactGroupOutput{}, NewToolInputError("Contact Group deletion is not permitted over MCP; manage_contact_group supports create and update only")

	default:
		return nil, ManageContactGroupOutput{}, NewToolInputErrorf("invalid action %q; must be create or update", in.Action)
	}
}

func handleTrashContact(ctx context.Context, deps Dependencies, in TrashContactInput) (*sdkmcp.CallToolResult, TrashContactOutput, error) {
	principal, contactsSvc, err := requireContactsContext(ctx, deps)
	if err != nil {
		return nil, TrashContactOutput{}, err
	}
	contactID := strings.TrimSpace(in.ID)
	if contactID == "" {
		return nil, TrashContactOutput{}, NewToolInputError("id is required")
	}
	etag := strings.TrimSpace(in.ETag)
	if etag == "" {
		return nil, TrashContactOutput{}, NewToolInputError("etag is required for trash_contact")
	}
	if err := contactsSvc.DeleteContact(ctx, principal, contacts.OriginMCP(principal.UserID), contactID, etag); err != nil {
		return nil, TrashContactOutput{}, mapContactsToolError(err)
	}
	return nil, TrashContactOutput{
		ID:     contactID,
		Status: "trashed",
	}, nil
}

func requireContactsContext(ctx context.Context, deps Dependencies) (*authctx.Principal, *contacts.Service, error) {
	principal, ok := PrincipalFromContext(ctx)
	if !ok {
		return nil, nil, NewToolInputError("unauthenticated")
	}
	if _, ok := GrantFromContext(ctx); !ok {
		return nil, nil, auth.ErrMCPPermissionDenied
	}
	if deps.Contacts == nil || deps.Contacts() == nil {
		return nil, nil, search.ErrServiceUnavailable
	}
	return principal, deps.Contacts(), nil
}

func convertContactDetailsInput(in []ContactDetailInputArg, forceNew bool) []contacts.Detail {
	if len(in) == 0 {
		return nil
	}
	out := make([]contacts.Detail, 0, len(in))
	for _, d := range in {
		line := -1
		if !forceNew && d.Line != nil {
			line = *d.Line
		}
		var addr *contacts.Address
		if d.Address != nil {
			addr = &contacts.Address{
				POBox:      d.Address.POBox,
				Extended:   d.Address.Extended,
				Street:     d.Address.Street,
				Locality:   d.Address.Locality,
				Region:     d.Address.Region,
				PostalCode: d.Address.PostalCode,
				Country:    d.Address.Country,
			}
		}
		out = append(out, contacts.Detail{
			Line:      line,
			Kind:      strings.ToUpper(strings.TrimSpace(d.Kind)),
			Label:     d.Label,
			Value:     d.Value,
			Address:   addr,
			OtherDate: d.OtherDate,
		})
	}
	return out
}

func shapeContactDetailItem(row sqlcgen.Contact, memberships contacts.ContactMemberships) (ContactDetailItem, TruncationMeta) {
	fields, details := contacts.Project(row.Card)
	entries := make([]ContactDetailEntry, 0, len(details))
	totalBytes := 0
	returnedBytes := 0
	truncated := false

	for _, d := range details {
		val := d.Value
		if len(val) > DefaultTextCapBytes {
			var m TruncationMeta
			val, m = TruncateTextUTF8(val, DefaultTextCapBytes)
			totalBytes += m.TotalBytes
			returnedBytes += m.ReturnedBytes
			if m.Truncated {
				truncated = true
			}
		} else {
			totalBytes += len(val)
			returnedBytes += len(val)
		}
		var addr *ContactAddressItem
		if d.Address != nil {
			addr = &ContactAddressItem{
				POBox:      d.Address.POBox,
				Extended:   d.Address.Extended,
				Street:     d.Address.Street,
				Locality:   d.Address.Locality,
				Region:     d.Address.Region,
				PostalCode: d.Address.PostalCode,
				Country:    d.Address.Country,
			}
		}
		entries = append(entries, ContactDetailEntry{
			Line:      d.Line,
			Kind:      d.Kind,
			Label:     d.Label,
			Value:     val,
			Address:   addr,
			OtherDate: d.OtherDate,
		})
	}

	groups := make([]ContactGroupItem, 0, len(memberships.Items))
	for _, g := range memberships.Items {
		groups = append(groups, ContactGroupItem{
			ID:            g.ID,
			AddressBookID: g.AddressBookID,
			Name:          g.Name,
			ETag:          g.ETag,
			MemberCount:   g.MemberCount,
		})
	}
	inlineCats := make([]string, len(memberships.InlineCategories))
	copy(inlineCats, memberships.InlineCategories)

	return ContactDetailItem{
		ID:               row.ID,
		AddressBookID:    row.AddressBookID,
		ETag:             contacts.ContactETag(row.ID, row.Version),
		DisplayName:      fields.DisplayName,
		FirstName:        fields.FirstName,
		MiddleName:       fields.MiddleName,
		LastName:         fields.LastName,
		NamePrefix:       fields.NamePrefix,
		NameSuffix:       fields.NameSuffix,
		Organization:     fields.Organization,
		Department:       fields.Department,
		Details:          entries,
		Groups:           groups,
		GroupsTruncated:  memberships.HasMore,
		InlineCategories: inlineCats,
		HasPhoto:         contacts.HasPhoto(row.Card),
	}, TruncationMeta{
		Truncated:     truncated,
		TotalBytes:    totalBytes,
		ReturnedBytes: returnedBytes,
	}
}

func mapContactsToolError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, auth.ErrMCPPermissionDenied) {
		return err
	}
	if errors.Is(err, auth.ErrMCPDisabled) || errors.Is(err, auth.ErrMCPUserDisabled) || errors.Is(err, authctx.ErrUnauthenticated) {
		return auth.ErrMCPPermissionDenied
	}
	switch {
	case errors.Is(err, contacts.ErrMCPForbidden):
		return NewToolInputError(err.Error())
	case errors.Is(err, contacts.ErrInvalidOrigin):
		return NewToolInputError(contacts.ErrInvalidOrigin.Error())
	}
	return err
}
