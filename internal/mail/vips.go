package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// MailVIPKindContact identifies a VIP entry linked to an active Outpost Contact.
	MailVIPKindContact = "contact"
	// MailVIPKindEmail identifies a VIP entry matching a raw normalized email address.
	MailVIPKindEmail = "email"
)

var (
	// ErrMailVIPNotFound indicates no VIP entry with the given ID exists in the Workspace.
	ErrMailVIPNotFound = errors.New("VIP not found.")
	// ErrMailVIPExists indicates the Contact or email address is already a VIP in the Workspace.
	ErrMailVIPExists = errors.New("That sender is already a VIP.")
	// ErrInvalidMailVIP indicates invalid or missing fields on a VIP request.
	ErrInvalidMailVIP = errors.New("Invalid VIP request.")
	// ErrVIPContactNotFound indicates the requested Contact does not exist (or is trashed) in the Workspace.
	ErrVIPContactNotFound = errors.New("Contact not found.")
)

// MailVIPResource describes one active Mail VIP entry with live-resolved
// Contact metadata and email addresses.
type MailVIPResource struct {
	ID              string   `json:"id" doc:"VIP identifier (mvp_...)."`
	Kind            string   `json:"kind" enum:"contact,email" doc:"Whether this VIP links an active Outpost Contact or a raw email address."`
	ContactID       string   `json:"contact_id,omitempty" doc:"Linked Contact identifier (cnt_...) when kind is contact."`
	EmailAddress    string   `json:"email_address,omitempty" doc:"Normalized lowercase email address when kind is email."`
	DisplayName     string   `json:"display_name" doc:"Resolved Contact display name (or email address for raw email VIPs)."`
	Organization    string   `json:"organization,omitempty" doc:"Resolved Contact organization when kind is contact."`
	AddressBookName string   `json:"address_book_name,omitempty" doc:"Resolved Address Book name when kind is contact."`
	Emails          []string `json:"emails" nullable:"false" doc:"All normalized lowercase email addresses currently matched by this VIP entry."`
	CreatedAt       string   `json:"created_at" doc:"RFC 3339 timestamp when this VIP was added."`
}

// MailVIPListResponse is returned by GET /api/v1/mail/vips.
type MailVIPListResponse struct {
	Items          []MailVIPResource `json:"items" nullable:"false" doc:"Active VIP entries in the authenticated Workspace, newest first."`
	ResolvedEmails []string          `json:"resolved_emails" nullable:"false" doc:"Deduplicated normalized lowercase email addresses currently matching VIP across all active Contacts and raw email entries."`
}

// CreateMailVIPParams specifies either a ContactID or an EmailAddress (mutually exclusive).
type CreateMailVIPParams struct {
	ContactID    string
	EmailAddress string
}

func normalizeVIPEmail(raw string) (string, error) {
	addr := strings.ToLower(strings.TrimSpace(raw))
	if addr == "" || !validSuggestionAddress(addr) {
		return "", fmt.Errorf("%w: enter a valid email address", ErrInvalidMailVIP)
	}
	return addr, nil
}

func extractContactVIPEmails(card string) []string {
	_, details := contacts.Project(card)
	seen := make(map[string]struct{})
	out := make([]string, 0, len(details))
	for _, d := range details {
		if d.Kind != "EMAIL" {
			continue
		}
		addr := strings.ToLower(strings.TrimSpace(d.Value))
		if addr == "" || !validSuggestionAddress(addr) {
			continue
		}
		if _, dup := seen[addr]; dup {
			continue
		}
		seen[addr] = struct{}{}
		out = append(out, addr)
	}
	return out
}

func resolveContactVIPDisplayName(card, firstName, lastName, org string, emails []string) string {
	fields, _ := contacts.Project(card)
	if name := strings.TrimSpace(fields.DisplayName); name != "" {
		return name
	}
	if name := strings.TrimSpace(contacts.FormattedName(card)); name != "" {
		return name
	}
	if full := strings.TrimSpace(strings.TrimSpace(firstName) + " " + strings.TrimSpace(lastName)); full != "" {
		return full
	}
	if trimmedOrg := strings.TrimSpace(org); trimmedOrg != "" {
		return trimmedOrg
	}
	if len(emails) > 0 {
		return emails[0]
	}
	return "Unnamed contact"
}

func mailVIPResourceFromFields(
	vipID string,
	contactID, emailAddr sql.NullString,
	createdAt string,
	activeContactID, contactCard, firstName, lastName, org, bookName sql.NullString,
) (MailVIPResource, bool) {
	if contactID.Valid && contactID.String != "" {
		// Active non-trashed Contacts only: trashed Contacts live in contact_trash
		// (absent from contacts) and stop matching VIP immediately until restored.
		if !activeContactID.Valid || activeContactID.String == "" {
			return MailVIPResource{}, false
		}
		emails := extractContactVIPEmails(contactCard.String)
		return MailVIPResource{
			ID:              vipID,
			Kind:            MailVIPKindContact,
			ContactID:       contactID.String,
			DisplayName:     resolveContactVIPDisplayName(contactCard.String, firstName.String, lastName.String, org.String, emails),
			Organization:    strings.TrimSpace(org.String),
			AddressBookName: strings.TrimSpace(bookName.String),
			Emails:          emails,
			CreatedAt:       createdAt,
		}, true
	}

	addr := strings.ToLower(strings.TrimSpace(emailAddr.String))
	if addr == "" {
		return MailVIPResource{}, false
	}
	return MailVIPResource{
		ID:           vipID,
		Kind:         MailVIPKindEmail,
		EmailAddress: addr,
		DisplayName:  addr,
		Emails:       []string{addr},
		CreatedAt:    createdAt,
	}, true
}

func resolveWorkspaceVIPsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
) (items []MailVIPResource, resolvedEmails []string, emailsJSON string, err error) {
	rows, err := q.ListMailVIPRowsWithContacts(ctx, workspaceID)
	if err != nil {
		return nil, nil, "", err
	}
	items = make([]MailVIPResource, 0, len(rows))
	emailSet := make(map[string]struct{})
	for _, r := range rows {
		res, active := mailVIPResourceFromFields(
			r.ID,
			r.ContactID,
			r.EmailAddress,
			r.CreatedAt,
			r.ActiveContactID,
			r.ContactCard,
			r.ContactFirstName,
			r.ContactLastName,
			r.ContactOrganization,
			r.AddressBookName,
		)
		if !active {
			continue
		}
		items = append(items, res)
		for _, em := range res.Emails {
			emailSet[em] = struct{}{}
		}
	}
	resolvedEmails = make([]string, 0, len(emailSet))
	for em := range emailSet {
		resolvedEmails = append(resolvedEmails, em)
	}
	slices.Sort(resolvedEmails)
	if len(resolvedEmails) == 0 {
		return items, resolvedEmails, "[]", nil
	}
	raw, err := json.Marshal(resolvedEmails)
	if err != nil {
		return nil, nil, "", err
	}
	return items, resolvedEmails, string(raw), nil
}

func isVIPUniqueConstraintErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "UNIQUE constraint failed") && strings.Contains(msg, "mail_vips")
}

// ListVIPs returns the Workspace's active VIP entries with live-resolved
// Contact metadata and all deduplicated normalized VIP email addresses.
func (s *Service) ListVIPs(ctx context.Context, workspaceID string) (MailVIPListResponse, error) {
	var (
		items          []MailVIPResource
		resolvedEmails []string
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rerr error
		items, resolvedEmails, _, rerr = resolveWorkspaceVIPsTx(ctx, q, workspaceID)
		return rerr
	})
	if err != nil {
		return MailVIPListResponse{}, err
	}
	return MailVIPListResponse{
		Items:          items,
		ResolvedEmails: resolvedEmails,
	}, nil
}

// CreateVIP adds a new Mail VIP entry linked to either an active Contact
// (contact_id) or a raw normalized lowercase email address (email_address).
// Emits item.changed (pillar: "mail", resource_type: "mail_vip") and updated
// mail.counts_updated.views with zero background rescans and zero
// mail_accounts.version bumps.
func (s *Service) CreateVIP(ctx context.Context, workspaceID, userID string, params CreateMailVIPParams) (MailVIPResource, error) {
	contactID := strings.TrimSpace(params.ContactID)
	rawEmail := strings.TrimSpace(params.EmailAddress)
	if (contactID == "" && rawEmail == "") || (contactID != "" && rawEmail != "") {
		return MailVIPResource{}, fmt.Errorf("%w: specify either contact_id or email_address, not both", ErrInvalidMailVIP)
	}

	var normEmail string
	if contactID != "" {
		if !id.IsValid(id.PrefixContact, contactID) {
			return MailVIPResource{}, fmt.Errorf("%w: invalid contact_id", ErrInvalidMailVIP)
		}
	} else {
		var err error
		normEmail, err = normalizeVIPEmail(rawEmail)
		if err != nil {
			return MailVIPResource{}, err
		}
	}

	var (
		created MailVIPResource
		change  wsync.Change
	)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}

		var dbContactID, dbEmail sql.NullString
		if contactID != "" {
			if _, err := q.GetContact(ctx, sqlcgen.GetContactParams{
				WorkspaceID: workspaceID,
				ID:          contactID,
			}); errors.Is(err, sql.ErrNoRows) {
				return ErrVIPContactNotFound
			} else if err != nil {
				return err
			}
			dbContactID = sql.NullString{String: contactID, Valid: true}
		} else {
			dbEmail = sql.NullString{String: normEmail, Valid: true}
		}

		vipID := id.MustNew(id.PrefixMailVIP)
		if err := q.InsertMailVIP(ctx, sqlcgen.InsertMailVIPParams{
			ID:           vipID,
			WorkspaceID:  workspaceID,
			ContactID:    dbContactID,
			EmailAddress: dbEmail,
			CreatedAt:    nowStr,
		}); err != nil {
			if isVIPUniqueConstraintErr(err) {
				return ErrMailVIPExists
			}
			return err
		}

		row, err := q.GetMailVIPRowWithContact(ctx, sqlcgen.GetMailVIPRowWithContactParams{
			WorkspaceID: workspaceID,
			ID:          vipID,
		})
		if err != nil {
			return err
		}
		res, active := mailVIPResourceFromFields(
			row.ID,
			row.ContactID,
			row.EmailAddress,
			row.CreatedAt,
			row.ActiveContactID,
			row.ContactCard,
			row.ContactFirstName,
			row.ContactLastName,
			row.ContactOrganization,
			row.AddressBookName,
		)
		if !active {
			return ErrVIPContactNotFound
		}
		created = res

		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_vip",
			ResourceID:   vipID,
			Op:           wsync.OpUpsert,
		})
		if err != nil {
			return err
		}
		change = ch
		return nil
	})
	if err != nil {
		return MailVIPResource{}, err
	}
	if s.syncSvc != nil && change.Seq != 0 {
		s.syncSvc.NotifyChange(change)
	}
	s.publishViewCounts(ctx, workspaceID, "")
	return created, nil
}

// DeleteVIP removes one Mail VIP entry from the Workspace and emits
// item.changed (pillar: "mail", resource_type: "mail_vip") plus updated
// mail.counts_updated.views with zero mail_accounts.version bumps.
func (s *Service) DeleteVIP(ctx context.Context, workspaceID, userID, vipID string) error {
	vipID = strings.TrimSpace(vipID)
	if !id.IsValid(id.PrefixMailVIP, vipID) {
		return ErrMailVIPNotFound
	}
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		n, err := q.DeleteMailVIP(ctx, sqlcgen.DeleteMailVIPParams{
			WorkspaceID: workspaceID,
			ID:          vipID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrMailVIPNotFound
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_vip",
			ResourceID:   vipID,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		change = ch
		return nil
	})
	if err != nil {
		return err
	}
	if s.syncSvc != nil && change.Seq != 0 {
		s.syncSvc.NotifyChange(change)
	}
	s.publishViewCounts(ctx, workspaceID, "")
	return nil
}

// appendLiveVIPViewsTx merges "vip" into viewsByMsg for each non-draft Inbox
// message whose From address matches a live VIP. Like every built-in Mail
// View, VIP shows Inbox mail only.
func appendLiveVIPViewsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	viewsByMsg map[string][]string,
	candidates []vipMessageCandidate,
) error {
	if len(candidates) == 0 {
		return nil
	}
	_, resolvedEmails, _, err := resolveWorkspaceVIPsTx(ctx, q, workspaceID)
	if err != nil || len(resolvedEmails) == 0 {
		return err
	}
	vipSet := make(map[string]struct{}, len(resolvedEmails))
	for _, em := range resolvedEmails {
		vipSet[em] = struct{}{}
	}
	for _, c := range candidates {
		if c.isDraft || !builtInViewShowsFolderRole(c.folderRole) {
			continue
		}
		addr := strings.ToLower(strings.TrimSpace(c.fromAddress))
		if _, ok := vipSet[addr]; ok {
			viewsByMsg[c.messageID] = sortMailViewIDs(append(viewsByMsg[c.messageID], MailViewVIP))
		}
	}
	return nil
}

type vipMessageCandidate struct {
	messageID   string
	fromAddress string
	folderRole  string
	isDraft     bool
}
