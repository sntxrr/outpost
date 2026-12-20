package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/bimi"
)

const (
	SenderPhotoSourceContact = "contact"
	SenderPhotoSourceBIMI    = "bimi"

	maxSenderPhotoBatch        = 100
	maxSenderPhotoAddressBytes = 320
	senderPhotoFTSChunkSize    = 25
	bimiBatchLookupConcurrency = 8
	bimiBatchLookupTimeout     = 5 * time.Second
)

var (
	ErrInvalidSenderPhotoRequest = errors.New("invalid sender photo request")
	ErrBIMILogoNotFound          = errors.New("BIMI logo not found.")
)

// SenderPhoto is one resolved avatar image for a Mail list row.
// Contact photos apply workspace-wide by normalized email address; message-
// scoped sources such as BIMI set MessageID so each message qualifies on its
// own.
type SenderPhoto struct {
	Email     string `json:"email" doc:"Normalized (trimmed, lowercased) sender email address."`
	Source    string `json:"source" enum:"contact,bimi" doc:"Where the image came from: contact for a saved Outpost Contact photo, or bimi for a verified brand logo."`
	PhotoURL  string `json:"photo_url" doc:"Same-origin URL for the sender's image."`
	ContactID string `json:"contact_id,omitempty" doc:"Matched Contact identifier when source is contact."`
	MessageID string `json:"message_id,omitempty" doc:"Matched message identifier when the image is scoped to a specific message."`
}

// BIMILogo is a verified SVG Tiny P/S brand logo ready to serve from Outpost's
// own origin.
type BIMILogo struct {
	SVG         []byte
	ContentType string
	SHA256      string
}

func normalizeSenderEmail(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

func normalizeSenderPhotoAddresses(raw []string) ([]string, error) {
	if len(raw) > maxSenderPhotoBatch {
		return nil, fmt.Errorf("%w: at most %d addresses per lookup", ErrInvalidSenderPhotoRequest, maxSenderPhotoBatch)
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		norm := normalizeSenderEmail(entry)
		if norm == "" {
			continue
		}
		if len(norm) > maxSenderPhotoAddressBytes {
			return nil, fmt.Errorf("%w: sender address exceeds %d bytes", ErrInvalidSenderPhotoRequest, maxSenderPhotoAddressBytes)
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	return out, nil
}

func normalizeSenderPhotoMessageIDs(raw []string) ([]string, error) {
	if len(raw) > maxSenderPhotoBatch {
		return nil, fmt.Errorf("%w: at most %d message_ids per lookup", ErrInvalidSenderPhotoRequest, maxSenderPhotoBatch)
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		mid := strings.TrimSpace(entry)
		if !id.IsValid(id.PrefixMessage, mid) {
			return nil, ErrMessageNotFound
		}
		if _, dup := seen[mid]; dup {
			continue
		}
		seen[mid] = struct{}{}
		out = append(out, mid)
	}
	return out, nil
}

func bimiLogoURL(messageID, sha256Hex string) string {
	u := mailMessagesPath + "/" + url.PathEscape(messageID) + "/bimi-logo"
	if len(sha256Hex) >= 16 {
		return u + "?v=" + sha256Hex[:16]
	}
	if sha256Hex != "" {
		return u + "?v=" + url.QueryEscape(sha256Hex)
	}
	return u
}

type contactPhotoMatch struct {
	contactID    string
	photoVersion int64
}

type messageBIMIMeta struct {
	id           string
	fromAddress  string
	dmarcPass    bool
	bimiSelector string
}

type bimiLookupKey struct {
	domain   string
	selector string
}

type bimiCandidate struct {
	messageID  string
	senderAddr string
	key        bimiLookupKey
}

// LookupSenderPhotos resolves Outpost Contact photos for a batch of sender
// email addresses within the caller's Workspace, and falls back to verified
// BIMI brand logos for requested message_ids whose sender has no Contact photo.
//
// Precedence and privacy invariants:
//   - Outpost Contacts photos always win over BIMI.
//   - Every requested message_id must belong to workspaceID (otherwise ErrMessageNotFound).
//   - Even on a hot domain cache, a message qualifies for BIMI only when its
//     own stored trusted Authentication-Results passed DMARC AND its sender is
//     allowed by the Workspace's remote-image allowlist (mail_remote_image_senders).
//   - No DNS or HTTPS BIMI network calls run for Contacts, non-DMARC-passing
//     messages, or senders whose remote images are blocked.
func (s *Service) LookupSenderPhotos(ctx context.Context, workspaceID string, addresses, messageIDs []string) ([]SenderPhoto, error) {
	normalizedAddrs, err := normalizeSenderPhotoAddresses(addresses)
	if err != nil {
		return nil, err
	}
	normalizedMsgIDs, err := normalizeSenderPhotoMessageIDs(messageIDs)
	if err != nil {
		return nil, err
	}
	out := []SenderPhoto{}
	if len(normalizedAddrs) == 0 && len(normalizedMsgIDs) == 0 {
		return out, nil
	}

	wsToken := fts.WorkspaceToken(workspaceID)
	contactMatches := make(map[string]contactPhotoMatch, len(normalizedAddrs))
	var msgMeta map[string]messageBIMIMeta
	var allowedSenders map[string]bool

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if len(normalizedMsgIDs) > 0 {
			var merr error
			msgMeta, merr = lookupMessagesForBIMI(ctx, tx, workspaceID, normalizedMsgIDs)
			if merr != nil {
				return merr
			}
			// Return 404 when none of the requested message_ids exist in the
			// caller's Workspace (preserving cross-Workspace isolation), while
			// quietly skipping individual stale IDs removed by background sync
			// so one deleted message never blanks the rest of the batch.
			if len(msgMeta) == 0 {
				return ErrMessageNotFound
			}
		}

		// Collect all distinct addresses to resolve against Contacts: explicit
		// addresses plus senders of requested messages so a Contact photo
		// always beats BIMI even on message_ids-only requests or across chunks.
		allContactAddrs := make([]string, 0, len(normalizedAddrs)+len(msgMeta))
		seenContactAddr := make(map[string]struct{}, len(normalizedAddrs)+len(msgMeta))
		for _, addr := range normalizedAddrs {
			seenContactAddr[addr] = struct{}{}
			allContactAddrs = append(allContactAddrs, addr)
		}
		for _, mid := range normalizedMsgIDs {
			m, ok := msgMeta[mid]
			if !ok {
				continue
			}
			addr := normalizeSenderEmail(m.fromAddress)
			if addr == "" || len(addr) > maxSenderPhotoAddressBytes {
				continue
			}
			if _, dup := seenContactAddr[addr]; dup {
				continue
			}
			seenContactAddr[addr] = struct{}{}
			allContactAddrs = append(allContactAddrs, addr)
		}

		for start := 0; start < len(allContactAddrs); start += senderPhotoFTSChunkSize {
			chunk := allContactAddrs[start:min(start+senderPhotoFTSChunkSize, len(allContactAddrs))]
			chunkSet := make(map[string]struct{}, len(chunk))
			for _, addr := range chunk {
				if len(fts.Tokenize(addr)) > 0 {
					chunkSet[addr] = struct{}{}
				}
			}
			matchExpr := contactEmailMatchExpr(wsToken, chunk)
			if matchExpr == "" {
				continue
			}
			if err := lookupContactPhotosChunk(ctx, tx, workspaceID, matchExpr, chunkSet, contactMatches); err != nil {
				return err
			}
		}

		if len(msgMeta) > 0 {
			candidateSenders := make([]string, 0, len(msgMeta))
			seenCandidate := make(map[string]struct{}, len(msgMeta))
			for _, mid := range normalizedMsgIDs {
				m, ok := msgMeta[mid]
				if !ok || !m.dmarcPass {
					continue
				}
				addr := normalizeSenderAddress(m.fromAddress)
				if addr == "" {
					continue
				}
				if _, hasContact := contactMatches[addr]; hasContact {
					continue
				}
				if _, dup := seenCandidate[addr]; dup {
					continue
				}
				seenCandidate[addr] = struct{}{}
				candidateSenders = append(candidateSenders, addr)
			}
			if len(candidateSenders) > 0 {
				var aerr error
				allowedSenders, aerr = lookupAllowedRemoteSenders(ctx, tx, workspaceID, candidateSenders)
				if aerr != nil {
					return aerr
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	emittedContact := make(map[string]struct{}, len(contactMatches))
	for _, addr := range normalizedAddrs {
		hit, ok := contactMatches[addr]
		if !ok {
			continue
		}
		emittedContact[addr] = struct{}{}
		out = append(out, SenderPhoto{
			Email:     addr,
			Source:    SenderPhotoSourceContact,
			PhotoURL:  contacts.PhotoURL(hit.contactID, hit.photoVersion),
			ContactID: hit.contactID,
		})
	}

	var (
		bimiCandidates []bimiCandidate
		uniqueKeys     []bimiLookupKey
		seenKeys       = make(map[bimiLookupKey]struct{})
	)
	for _, mid := range normalizedMsgIDs {
		m, ok := msgMeta[mid]
		if !ok {
			continue
		}
		contactEmail := normalizeSenderEmail(m.fromAddress)
		if hit, hasContact := contactMatches[contactEmail]; hasContact {
			if _, already := emittedContact[contactEmail]; !already {
				emittedContact[contactEmail] = struct{}{}
				out = append(out, SenderPhoto{
					Email:     contactEmail,
					Source:    SenderPhotoSourceContact,
					PhotoURL:  contacts.PhotoURL(hit.contactID, hit.photoVersion),
					ContactID: hit.contactID,
				})
			}
			continue
		}
		if !m.dmarcPass {
			continue
		}
		senderAddr := normalizeSenderAddress(m.fromAddress)
		if senderAddr == "" || !allowedSenders[senderAddr] {
			continue
		}
		key, ok := bimiKeyForMessage(senderAddr, m.bimiSelector)
		if !ok {
			continue
		}
		bimiCandidates = append(bimiCandidates, bimiCandidate{
			messageID:  m.id,
			senderAddr: senderAddr,
			key:        key,
		})
		if _, dup := seenKeys[key]; !dup {
			seenKeys[key] = struct{}{}
			uniqueKeys = append(uniqueKeys, key)
		}
	}

	if len(bimiCandidates) == 0 {
		return out, nil
	}

	resolver := s.BIMIResolver()
	if resolver == nil {
		return out, nil
	}

	results := resolveBIMIBatch(ctx, resolver, uniqueKeys)
	for _, cand := range bimiCandidates {
		res, ok := results[cand.key]
		if !ok || res.Status != bimi.StatusVerified || len(res.SVG) == 0 {
			continue
		}
		out = append(out, SenderPhoto{
			Email:     cand.senderAddr,
			Source:    SenderPhotoSourceBIMI,
			PhotoURL:  bimiLogoURL(cand.messageID, res.SHA256),
			MessageID: cand.messageID,
		})
	}
	return out, nil
}

// GetMessageBIMILogo verifies that messageID belongs to workspaceID, passed
// trusted DMARC, is from a sender allowed by the Workspace's remote-image
// setting, and has a valid VMC/CMC-verified BIMI SVG logo. Every check runs
// on every request, even when the domain logo is hot in the BIMI cache.
func (s *Service) GetMessageBIMILogo(ctx context.Context, workspaceID, messageID string) (BIMILogo, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return BIMILogo{}, ErrMessageNotFound
	}
	row, err := s.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
		WorkspaceID: workspaceID,
		ID:          messageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return BIMILogo{}, ErrMessageNotFound
	}
	if err != nil {
		return BIMILogo{}, err
	}
	if row.AuthDmarcPass == 0 {
		return BIMILogo{}, ErrBIMILogoNotFound
	}
	senderAddr := normalizeSenderAddress(row.FromAddress)
	if senderAddr == "" {
		return BIMILogo{}, ErrBIMILogoNotFound
	}
	allowed, err := s.senderAlwaysLoads(ctx, workspaceID, senderAddr)
	if err != nil {
		return BIMILogo{}, err
	}
	if !allowed {
		return BIMILogo{}, ErrBIMILogoNotFound
	}
	key, ok := bimiKeyForMessage(senderAddr, row.AuthBimiSelector)
	if !ok {
		return BIMILogo{}, ErrBIMILogoNotFound
	}
	resolver := s.BIMIResolver()
	if resolver == nil {
		return BIMILogo{}, ErrBIMILogoNotFound
	}
	res := resolver.Lookup(ctx, key.domain, key.selector)
	if res.Status != bimi.StatusVerified || len(res.SVG) == 0 {
		return BIMILogo{}, ErrBIMILogoNotFound
	}
	ct := res.ContentType
	if ct == "" {
		ct = bimi.SVGContentType
	}
	return BIMILogo{
		SVG:         res.SVG,
		ContentType: ct,
		SHA256:      res.SHA256,
	}, nil
}

func bimiKeyForMessage(senderAddr, rawSelector string) (bimiLookupKey, bool) {
	_, domain, ok := strings.Cut(senderAddr, "@")
	if !ok || domain == "" {
		return bimiLookupKey{}, false
	}
	normDomain, err := bimi.NormalizeDomain(domain)
	if err != nil {
		return bimiLookupKey{}, false
	}
	normSel, err := bimi.NormalizeSelector(rawSelector)
	if err != nil {
		return bimiLookupKey{}, false
	}
	return bimiLookupKey{domain: normDomain, selector: normSel}, true
}

func resolveBIMIBatch(ctx context.Context, resolver *bimi.Resolver, keys []bimiLookupKey) map[bimiLookupKey]bimi.Result {
	out := make(map[bimiLookupKey]bimi.Result, len(keys))
	if len(keys) == 0 {
		return out
	}
	batchCtx, cancel := context.WithTimeout(ctx, bimiBatchLookupTimeout)
	defer cancel()

	if len(keys) == 1 {
		out[keys[0]] = resolver.Lookup(batchCtx, keys[0].domain, keys[0].selector)
		return out
	}

	workers := min(len(keys), bimiBatchLookupConcurrency)
	workCh := make(chan bimiLookupKey, len(keys))
	for _, k := range keys {
		workCh <- k
	}
	close(workCh)

	var (
		mu sync.Mutex
		wg sync.WaitGroup
	)
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for k := range workCh {
				res := resolver.Lookup(batchCtx, k.domain, k.selector)
				mu.Lock()
				out[k] = res
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return out
}

func lookupMessagesForBIMI(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID string,
	msgIDs []string,
) (map[string]messageBIMIMeta, error) {
	placeholders := strings.Repeat("?,", len(msgIDs))
	placeholders = placeholders[:len(placeholders)-1]
	args := make([]any, 0, len(msgIDs)+1)
	args = append(args, workspaceID)
	for _, mid := range msgIDs {
		args = append(args, mid)
	}
	rows, err := tx.QueryContext(ctx,
		`SELECT id, from_address, auth_dmarc_pass, auth_bimi_selector
FROM mail_messages
WHERE workspace_id = ? AND id IN (`+placeholders+`)`,
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("lookup messages for bimi: %w", err)
	}
	defer func() { _ = rows.Close() }()

	out := make(map[string]messageBIMIMeta, len(msgIDs))
	for rows.Next() {
		var (
			meta      messageBIMIMeta
			dmarcPass int64
		)
		if err := rows.Scan(&meta.id, &meta.fromAddress, &dmarcPass, &meta.bimiSelector); err != nil {
			return nil, err
		}
		meta.dmarcPass = dmarcPass != 0
		out[meta.id] = meta
	}
	return out, rows.Err()
}

func lookupAllowedRemoteSenders(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID string,
	addresses []string,
) (map[string]bool, error) {
	placeholders := strings.Repeat("?,", len(addresses))
	placeholders = placeholders[:len(placeholders)-1]
	args := make([]any, 0, len(addresses)+1)
	args = append(args, workspaceID)
	for _, addr := range addresses {
		args = append(args, addr)
	}
	rows, err := tx.QueryContext(ctx,
		`SELECT address
FROM mail_remote_image_senders
WHERE workspace_id = ? AND address IN (`+placeholders+`)`,
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("lookup allowed remote senders: %w", err)
	}
	defer func() { _ = rows.Close() }()

	out := make(map[string]bool, len(addresses))
	for rows.Next() {
		var addr string
		if err := rows.Scan(&addr); err != nil {
			return nil, err
		}
		out[addr] = true
	}
	return out, rows.Err()
}

const contactPhotosChunkQuery = `SELECT id, photo_version, emails
FROM (
	SELECT c.id AS id,
	       CASE WHEN c.card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
	            WHEN outpost_contact_has_embedded_photo(c.card) THEN c.version ELSE 0 END AS photo_version,
	       contacts_fts.emails AS emails
	FROM contacts_fts
	CROSS JOIN contacts_fts_entries e ON e.fts_rowid = contacts_fts.rowid
	CROSS JOIN contacts c ON c.id = e.contact_id AND c.id = contacts_fts.contact_id
	WHERE contacts_fts MATCH ?
	  AND c.workspace_id = ?
	  AND contacts_fts.emails <> ''
)
WHERE photo_version > 0
ORDER BY id ASC`

func lookupContactPhotosChunk(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID, matchExpr string,
	wanted map[string]struct{},
	matches map[string]contactPhotoMatch,
) error {
	rows, err := tx.QueryContext(ctx, contactPhotosChunkQuery, matchExpr, workspaceID)
	if err != nil {
		return fmt.Errorf("lookup sender contact photos: %w", err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var id string
		var photoVersion int64
		var emails string
		if err := rows.Scan(&id, &photoVersion, &emails); err != nil {
			return err
		}
		if photoVersion <= 0 {
			continue
		}
		for candidate := range strings.SplitSeq(emails, "\n") {
			key := normalizeSenderEmail(candidate)
			if _, ok := wanted[key]; !ok {
				continue
			}
			if existing, taken := matches[key]; !taken || id < existing.contactID {
				matches[key] = contactPhotoMatch{contactID: id, photoVersion: photoVersion}
			}
		}
	}
	return rows.Err()
}
