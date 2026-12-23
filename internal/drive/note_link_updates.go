package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

type LinkUpdateSummary struct {
	Updated int `json:"updated" doc:"Link occurrences updated, including uses of a shared Markdown definition."`
	Skipped int `json:"skipped" doc:"Link occurrences left unchanged because they could not be safely updated."`
}

type moveLinkReport struct {
	summary   LinkUpdateSummary
	rewritten *rewrittenLinkSource
}

func (r moveLinkReport) result() *LinkUpdateSummary {
	if r.summary.Updated == 0 && r.summary.Skipped == 0 {
		return nil
	}
	return &r.summary
}

type incomingLinkUpdate struct {
	SourceID       string
	ContentVersion string
	TargetID       string
	NewPath        string
	Target         string
	Syntax         string
	Embed          bool
	Start, End     int
}

// Collect while all paths still have their original meanings. Resolve again
// after publication so a short target can't accidentally name a different item.
func (s *Service) collectLinkUpdates(ctx context.Context, m *storageMutation, row sqlcgen.DriveItem, newPath string) error {
	if !s.noteLinksEnabled || row.RelPath == newPath {
		return nil
	}
	return s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows := []sqlcgen.DriveItem{row}
		if row.Kind == "folder" {
			var err error
			rows, err = driveSubtree(ctx, q, m.workspaceID, row.RelPath)
			if err != nil {
				return err
			}
		}
		for _, target := range rows {
			if target.Kind != "file" || target.Classification != visible || target.MissingSince != 0 {
				continue
			}
			destination := newPath + strings.TrimPrefix(target.RelPath, row.RelPath)
			err := incomingNoteReferencesTx(ctx, q, m.workspaceID, target.ID, m.s3 != nil, func(ref IndexedNoteReference) bool {
				if ref.Target != "" {
					m.linkUpdates = append(m.linkUpdates, incomingLinkUpdate{
						SourceID: ref.Note.ID, ContentVersion: ref.ContentVersion,
						TargetID: target.ID, NewPath: destination, Target: ref.Target,
						Syntax: ref.Syntax, Embed: ref.Embed, Start: ref.TargetStart, End: ref.TargetEnd,
					})
				}
				return true
			})
			if err != nil {
				return err
			}
		}
		return nil
	})
}

type linkSourceWrite struct {
	baseVersion string
	version     string
	patches     []notePathPatch
}

type linkUpdateCheckpoint func(context.Context, *sqlcgen.Queries, LinkUpdateSummary, linkSourceWrite) error

type rewrittenLinkSource struct {
	Item    Item
	ETag    string
	Content string
}

type notePathPatch struct {
	start, end int
	text       string
}

func sortLinkUpdates(updates []incomingLinkUpdate) {
	slices.SortStableFunc(updates, func(a, b incomingLinkUpdate) int {
		return strings.Compare(a.SourceID, b.SourceID)
	})
}

func nextLinkSource(updates []incomingLinkUpdate) int {
	end := 1
	for end < len(updates) && updates[end].SourceID == updates[0].SourceID {
		end++
	}
	return end
}

func (s *Service) rewriteIncomingLinks(ctx context.Context, m *storageMutation) (LinkUpdateSummary, *rewrittenLinkSource, error) {
	var summary LinkUpdateSummary
	var failures error
	var rewritten *rewrittenLinkSource
	updates := m.linkUpdates
	sortLinkUpdates(updates)
	for len(updates) != 0 {
		end := nextLinkSource(updates)
		counts, source, err := s.rewriteLinkSource(ctx, m, updates[:end], nil)
		if err != nil {
			counts = LinkUpdateSummary{Skipped: end}
			failures = errors.Join(failures, err)
		}
		summary.Updated += counts.Updated
		summary.Skipped += counts.Skipped
		if source != nil && source.Item.ID == m.linkResultItemID {
			rewritten = source
		}
		updates = updates[end:]
	}
	return summary, rewritten, failures
}

func (s *Service) rewriteLinkSource(ctx context.Context, m *storageMutation, updates []incomingLinkUpdate, checkpoint linkUpdateCheckpoint) (LinkUpdateSummary, *rewrittenLinkSource, error) {
	var counts LinkUpdateSummary
	var row sqlcgen.DriveItem
	patches := make(map[[2]int]notePathPatch)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		sourceID := updates[0].SourceID
		var err error
		row, err = findVisibleItem(ctx, q, m.workspaceID, sourceID)
		if errors.Is(err, ErrNotFound) {
			counts.Skipped = len(updates)
			return nil
		}
		if err != nil {
			return err
		}
		source, err := newNoteLinkContext(ctx, q, m.workspaceID, sourceID)
		if errors.Is(err, ErrNotFound) {
			// A co-moved source can become standalone Markdown.
			source = noteLinkContext{q: q, workspaceID: m.workspaceID, source: NoteLinkTarget{ID: row.ID, Path: row.RelPath}}
		} else if err != nil {
			return err
		}
		for _, update := range updates {
			target, err := findVisibleItem(ctx, q, m.workspaceID, update.TargetID)
			if errors.Is(err, ErrNotFound) {
				counts.Skipped++
				continue
			}
			if err != nil {
				return err
			}
			if target.RelPath != update.NewPath {
				// A later item in a partially completed batch didn't move.
				continue
			}
			ref := notemeta.Reference{Syntax: update.Syntax, Embed: update.Embed, Target: update.Target}
			resolved, err := source.resolveReference(ctx, ref)
			if err != nil {
				return err
			}
			if resolved != nil && resolved.ID == target.ID {
				continue
			}
			replacement, err := source.rewrittenLinkPath(ctx, ref, target)
			if err != nil {
				return err
			}
			if replacement == "" || update.Start < 0 || update.End <= update.Start {
				counts.Skipped++
				continue
			}
			span := [2]int{update.Start, update.End}
			patches[span] = notePathPatch{start: update.Start, end: update.End, text: replacement}
			counts.Updated++
		}
		return nil
	})
	if err != nil {
		return counts, nil, err
	}
	if counts.Updated != 0 {
		source, err := s.publishLinkSource(ctx, m, row, updates[0].ContentVersion, patches, counts, checkpoint)
		if err == nil {
			return counts, source, nil
		}
		// A move already committed. Leave the source for the user's editor
		// or reconciliation, and report the occurrences as skipped.
		s.logger.DebugContext(ctx, "incoming links could not be updated", "workspace_id", m.workspaceID, "item_id", row.ID, "error", err)
		counts.Skipped += counts.Updated
		counts.Updated = 0
	}
	if checkpoint != nil {
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return checkpoint(ctx, q, counts, linkSourceWrite{})
		})
	}
	return counts, nil, err
}

func (source noteLinkContext) rewrittenLinkPath(ctx context.Context, ref notemeta.Reference, target sqlcgen.DriveItem) (string, error) {
	if target.Classification != visible {
		return "", nil
	}
	if ref.Syntax == "relative" {
		rel, err := filepath.Rel(path.Dir(source.source.Path), target.RelPath)
		if err != nil {
			return "", err
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		for i, part := range parts {
			// Escape characters significant to Markdown destinations as well
			// as URL delimiters. Leave separators and dot segments intact.
			parts[i] = strings.NewReplacer(":", "%3A", "&", "%26", "+", "%2B").Replace(url.PathEscape(part))
		}
		return strings.Join(parts, "/"), nil
	}
	if !wikiPath(target.RelPath) || strings.TrimSpace(target.RelPath) != target.RelPath {
		return "", nil
	}
	match, err := source.linkTarget(ctx, target, nil)
	if err != nil {
		return "", err
	}
	if match.InNoteFolder {
		short, err := source.shortestWikilink(ctx, *match)
		if err != nil {
			return "", err
		}
		if short != "" {
			resolved, err := source.resolveWikiTarget(ctx, short, ref.Embed)
			if err != nil || resolved.Target != nil && resolved.Target.ID == target.ID {
				return short, err
			}
		}
	}
	parts := strings.Split(target.RelPath, "/")
	for i := len(parts) - 1; i >= -1; i-- {
		candidate := "/" + target.RelPath
		if i >= 0 {
			candidate = strings.Join(parts[i:], "/")
		}
		if strings.TrimSpace(candidate) != candidate {
			continue
		}
		resolved, err := source.resolveWikiTarget(ctx, candidate, ref.Embed)
		if err != nil || resolved.Target != nil && resolved.Target.ID == target.ID {
			return candidate, err
		}
	}
	return "", nil
}

func (s *Service) publishLinkSource(ctx context.Context, m *storageMutation, row sqlcgen.DriveItem, version string, patches map[[2]int]notePathPatch, counts LinkUpdateSummary, checkpoint linkUpdateCheckpoint) (*rewrittenLinkSource, error) {
	if m.enforceShareLinkWall {
		if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), m.workspaceID, row.ID, row.RelPath, false); err != nil {
			return nil, err
		}
	}
	doc, err := m.readIndexedNote(ctx, row, nil)
	if err != nil {
		return nil, err
	}
	if m.s3 == nil {
		// The index's local content version is a digest of the original bytes.
		if fmt.Sprintf("%x:%d", sha256.Sum256([]byte(doc.Content)), len(doc.Content)) != version {
			return nil, ErrSourceChanged
		}
	} else if fmt.Sprintf("%s:%d", row.ContentHash, row.SizeBytes) != version || doc.ETag != contentETag(row.LocalVersion) {
		return nil, ErrSourceChanged
	}

	sorted := make([]notePathPatch, 0, len(patches))
	for _, patch := range patches {
		sorted = append(sorted, patch)
	}
	slices.SortFunc(sorted, func(a, b notePathPatch) int { return a.start - b.start })
	var content strings.Builder
	offset := 0
	for _, patch := range sorted {
		if patch.start < offset || patch.end > len(doc.Content) {
			return nil, ErrSourceChanged
		}
		content.WriteString(doc.Content[offset:patch.start])
		content.WriteString(patch.text)
		offset = patch.end
	}
	content.WriteString(doc.Content[offset:])
	if content.Len() > MaxNoteBytes {
		return nil, ErrNoteTooLarge
	}

	write := &storageMutation{
		svc: s, backend: m.backend, root: m.root, s3: m.s3, queries: m.queries, workspaceID: m.workspaceID,
		attribution: ServerWriteAttribution(), enforceShareLinkWall: m.enforceShareLinkWall,
		noteProjections: s.noteProjectionOptions(),
	}
	var etag string
	if write.s3 != nil {
		etag, err = s.commitS3LinkSource(ctx, write, row, doc.ETag, content.String())
	} else {
		etag, err = write.commitLocalLinkSource(ctx, row, doc.ETag, localLinkRewrite{before: doc.Content, after: content.String()})
	}
	if len(write.applied) == 0 {
		if write.needsScan {
			err = errors.Join(err, s.recoverMutation(ctx, write))
		}
		return nil, err
	}
	if checkpoint != nil {
		effect := linkSourceWrite{baseVersion: version, version: noteMetadataContentVersion(write.applied[0].entries[0]), patches: sorted}
		write.finalize = func(ctx context.Context, q *sqlcgen.Queries, _ []Item) error {
			return checkpoint(ctx, q, counts, effect)
		}
	}
	items, indexErr := s.commitMutation(WithServerAttribution(context.WithoutCancel(ctx)), write)
	if indexErr != nil {
		return nil, errors.Join(indexErr, s.recoverMutation(ctx, write))
	}
	return &rewrittenLinkSource{Item: firstItem(items), ETag: etag, Content: content.String()}, nil
}

func (s *Service) commitS3LinkSource(ctx context.Context, write *storageMutation, row sqlcgen.DriveItem, etag, content string) (string, error) {
	staging, err := s.openUploadStaging()
	if err != nil {
		return "", err
	}
	defer staging.Close()
	stage := s.uploadStagePrefix() + temporaryName()
	contentSHA256, err := stageBytesWithSHA256(staging, stage, strings.NewReader(content))
	if err != nil {
		return "", err
	}
	defer staging.Remove(stage)
	return write.commitStagedAt(ctx, staging, stage, stage, path.Dir(row.RelPath), row.Name, FileCommitOptions{
		IfMatch:       etag,
		exactName:     true,
		contentSHA256: contentSHA256,
	})
}

func (s *Service) collectS3LinkUpdates(ctx context.Context, workspaceID string, remote *s3StorageBackend, payload *s3MutationPayload) error {
	if !s.noteLinksEnabled {
		return nil
	}
	if err := s.refreshS3NoteMetadataForMove(ctx, workspaceID, remote); err != nil {
		return err
	}
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	m := &storageMutation{backend: remote, workspaceID: workspaceID, queries: s.store.Queries(), s3: remote}
	for _, plan := range payload.Plans {
		row, err := findVisibleItem(ctx, m.queries, workspaceID, plan.ItemID)
		if err != nil || row.RelPath != plan.Source {
			return errors.Join(ErrSourceChanged, err)
		}
		if err := s.collectLinkUpdates(ctx, m, row, plan.Target); err != nil {
			return err
		}
	}
	payload.LinkUpdates = m.linkUpdates
	sortLinkUpdates(payload.LinkUpdates)
	return nil
}

func (s *Service) rewriteS3JobLinks(ctx context.Context, job jobs.Job, remote *s3StorageBackend, payload *s3MutationPayload, partial bool) error {
	unlock := s.lockWorkspace(job.WorkspaceID)
	defer unlock()
	m := &storageMutation{
		svc: s, backend: remote, workspaceID: job.WorkspaceID, queries: s.store.Queries(), s3: remote,
		enforceShareLinkWall: payload.EnforceShareLinkWall,
	}
	var retained []incomingLinkUpdate
	upcoming := payload.LinkUpdates
	for len(upcoming) > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := nextLinkSource(upcoming)
		ready, pending := upcoming[:end], []incomingLinkUpdate(nil)
		upcoming = upcoming[end:]
		if partial {
			ready, pending = partitionPublishedLinkUpdates(ready, payload.Plans)
			if len(ready) == 0 {
				retained = append(retained, pending...)
				continue
			}
		}
		next := *payload
		_, _, err := s.rewriteLinkSource(ctx, m, ready, func(ctx context.Context, q *sqlcgen.Queries, counts LinkUpdateSummary, write linkSourceWrite) error {
			if previous := payload.Progress.LinkUpdates; previous != nil {
				counts.Updated += previous.Updated
				counts.Skipped += previous.Skipped
			}
			if counts.Updated != 0 || counts.Skipped != 0 {
				next.Progress.LinkUpdates = &counts
			}
			updatedPending := rebasePendingLinkSpans(pending, write)
			next.LinkUpdates = slices.Concat(retained, updatedPending, upcoming)
			if err := checkpointS3Mutation(ctx, q, job, next); err != nil {
				return err
			}
			retained = append(retained, updatedPending...)
			return nil
		})
		if err != nil {
			return err
		}
		*payload = next
	}
	return nil
}

func partitionPublishedLinkUpdates(updates []incomingLinkUpdate, plans []s3MutationPlan) (published, pending []incomingLinkUpdate) {
	for _, update := range updates {
		moved := slices.ContainsFunc(plans, func(plan s3MutationPlan) bool {
			return plan.Published && (plan.Target == update.NewPath ||
				plan.Folder && strings.HasPrefix(update.NewPath, plan.Target+"/"))
		})
		if moved {
			published = append(published, update)
		} else {
			pending = append(pending, update)
		}
	}
	return published, pending
}

// If a failed batch is retried, pending targets can still use the same
// source spans. Only successful writes by this job can advance their version.
func rebasePendingLinkSpans(updates []incomingLinkUpdate, write linkSourceWrite) []incomingLinkUpdate {
	if write.version == "" || len(updates) == 0 {
		return updates
	}
	rebased := slices.Clone(updates)
	for i := range rebased {
		update := &rebased[i]
		if update.ContentVersion != write.baseVersion {
			continue
		}
		var shift int
		for _, patch := range write.patches {
			if patch.end > update.Start {
				break
			}
			shift += len(patch.text) - (patch.end - patch.start)
		}
		update.Start += shift
		update.End += shift
		update.ContentVersion = write.version
	}
	return rebased
}
