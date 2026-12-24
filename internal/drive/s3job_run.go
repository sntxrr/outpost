package drive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func (s *Service) runS3Mutation(ctx context.Context, rc jobs.RunContext) error {
	var payload s3MutationPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
		return jobs.Permanent(errors.New("Could not load the folder job"))
	}
	if payload.Action == S3Rename || payload.Action == S3Move || payload.Action == S3Trash {
		for _, plan := range payload.Plans {
			if plan.Folder && plan.Source == notesRoot {
				return jobs.Permanent(ErrProtectedNotes)
			}
		}
	}
	ws := rc.Job.WorkspaceID
	unlock := s.lockWorkspace(ws)
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, ws)
	unlock()
	if err != nil || !remote || target.bindingKey() != payload.Binding {
		return jobs.Permanent(errors.New("The Workspace storage changed"))
	}
	if !s.canRunS3Action(ctx, target, payload.Action) {
		return errors.New("S3 storage could not verify writes")
	}
	m := &s3StorageBackend{target: target, client: s.s3WriteClient(target)}
	err = s.applyS3Job(ctx, rc, m, &payload)
	if err == nil {
		return nil
	}
	s.logger.WarnContext(ctx, "S3 Drive job interrupted", "workspace_id", ws, "job_id", rc.Job.ID, "error", err)
	failure := errors.New("Storage interrupted the operation")
	permanent := true
	switch {
	case errors.Is(err, ErrUnavailable):
		permanent = false
	case errors.Is(err, ErrActiveShareLinkBlocked):
		failure = ErrActiveShareLinkBlocked
	case errors.Is(err, ErrNotFound), errors.Is(err, ErrSourceChanged):
		failure = errors.New("A source item changed during the operation")
	case errors.Is(err, ErrNameTaken), errors.Is(err, ErrDestinationChanged):
		failure = errors.New("The destination changed during the operation")
	case errors.Is(err, ErrInvalidName):
		failure = errors.New("A source name cannot be copied")
	default:
		permanent = false
	}
	if !permanent && rc.Job.Attempts < rc.Job.MaxAttempts {
		return failure
	}
	// A terminal failure can leave earlier items published. Rewrite links
	// to those items and retain the other occurrences for a manual retry.
	if len(payload.LinkUpdates) > 0 {
		if err := s.rewriteS3JobLinks(ctx, rc.Job, m, &payload, true); err != nil {
			s.logger.WarnContext(ctx, "could not update links after partial S3 move", "job_id", rc.Job.ID, "error", err)
			return errors.New("Storage interrupted the operation")
		}
		if err := reportS3JobProgress(ctx, rc, payload.Progress); err != nil {
			return err
		}
	}
	if permanent {
		return jobs.Permanent(failure)
	}
	return failure
}

func (s *Service) applyS3Job(ctx context.Context, rc jobs.RunContext, m *s3StorageBackend, payload *s3MutationPayload) error {
	if !payload.Prepared {
		if payload.EnforceShareLinkWall {
			if err := s.checkS3PlansShareLinkWallTx(ctx, s.store.Queries().DB(), rc.Job.WorkspaceID, payload.Action, payload.Plans[payload.Next:]); err != nil {
				return err
			}
		}
		for i := range payload.Plans {
			plan := &payload.Plans[i]
			if err := m.snapshotS3Plan(ctx, plan, payload.Action); err != nil {
				return err
			}
			payload.Progress.Total += len(plan.Objects)
			payload.Progress.Skipped += plan.Skipped
		}
		if payload.UpdateLinks {
			if err := s.collectS3LinkUpdates(ctx, rc.Job.WorkspaceID, m, payload); err != nil {
				return err
			}
		}
		payload.Prepared = true
		if err := checkpointS3Mutation(ctx, s.store.WriteQueries(), rc.Job, *payload); err != nil {
			return err
		}
	}
	progress := payload.Progress
	report := func() error { return reportS3JobProgress(ctx, rc, progress) }
	if err := report(); err != nil {
		return err
	}
	for payload.Next < len(payload.Plans) {
		plan := &payload.Plans[payload.Next]
		advance := func() error {
			progress.Completed++
			if progress.Completed%16 == 0 {
				return report()
			}
			return nil
		}
		checkpoint := func() error {
			return checkpointS3Mutation(ctx, s.store.WriteQueries(), rc.Job, *payload)
		}
		purge := payload.Action == S3Purge || payload.Action == S3Empty
		switch {
		case purge:
			if err := setTrashState(ctx, s.store.WriteQueries(), sqlcgen.DriveTrashItem{
				WorkspaceID: rc.Job.WorkspaceID, ItemID: plan.ItemID,
			}, trashPurging, ""); err != nil {
				return err
			}
			if err := m.deleteS3Plan(ctx, plan, rc.Job.ID, true, advance); err != nil {
				return err
			}
		case plan.Source != plan.Target:
			if !plan.Published {
				if payload.EnforceShareLinkWall {
					if err := s.checkS3PlanShareLinkWallTx(ctx, s.store.Queries().DB(), rc.Job.WorkspaceID, payload.Action, *plan); err != nil {
						return err
					}
				}
				payload.CleanupPending = true
				if err := checkpoint(); err != nil {
					return err
				}
				entries, err := s.copyS3Plan(ctx, m, plan, payload.Action, rc.Job.ID, advance)
				if err != nil {
					return err
				}
				if payload.Action != S3Copy {
					if err := m.checkS3JobSource(ctx, plan, false); err != nil {
						return err
					}
				}
				// Publish the complete copy and preserve its item identity before
				// deleting any originals. Trash remains recoverable even when
				// a later conditional delete fails permanently.
				plan.Published = true
				payload.CleanupPending = false
				if err := s.indexS3Plan(ctx, rc.Job, *plan, entries, *payload); err != nil {
					plan.Published = false
					payload.CleanupPending = true
					if errors.Is(err, ErrActiveShareLinkBlocked) && s.s3Deletable(ctx, m.target) {
						if _, rbErr := m.rollbackS3Copy(context.WithoutCancel(ctx), *plan, rc.Job.ID); rbErr == nil {
							payload.CleanupPending = false
							_ = checkpoint()
						}
					}
					return err
				}
			}
			if payload.Action != S3Copy {
				if err := m.deleteS3Plan(ctx, plan, rc.Job.ID, false, advance); err != nil {
					return err
				}
			}
		default:
			if payload.EnforceShareLinkWall && !plan.Published {
				if err := s.checkS3PlanShareLinkWallTx(ctx, s.store.Queries().DB(), rc.Job.WorkspaceID, payload.Action, *plan); err != nil {
					return err
				}
			}
		}
		// An attempt may resume after a published copy or a no-op rename.
		progress.Completed = payload.Progress.Completed + len(plan.Objects)
		finished := *plan
		payload.Next++
		plan.Objects = nil
		payload.Progress = progress
		if purge {
			if err := s.indexS3Plan(ctx, rc.Job, finished, nil, *payload); err != nil {
				return err
			}
		} else if err := checkpoint(); err != nil {
			return err
		}
		if err := report(); err != nil {
			return err
		}
	}
	if len(payload.LinkUpdates) > 0 {
		if err := s.rewriteS3JobLinks(ctx, rc.Job, m, payload, false); err != nil {
			return err
		}
		progress = payload.Progress
		return report()
	}
	return nil
}

func reportS3JobProgress(ctx context.Context, rc jobs.RunContext, progress S3JobProgress) error {
	raw, err := json.Marshal(progress)
	if err != nil {
		return err
	}
	return rc.UpdateProgress(ctx, raw)
}

func (m *s3StorageBackend) snapshotS3Plan(ctx context.Context, plan *s3MutationPlan, action S3Action) error {
	purge := action == S3Purge || action == S3Empty
	if action == S3Restore {
		if err := m.pickS3RestoreTarget(ctx, plan); err != nil {
			return err
		}
	}
	if !purge && plan.Source != plan.Target && action != S3Trash && action != S3Restore {
		parent, name := path.Dir(plan.Target), path.Base(plan.Target)
		var except string
		if path.Dir(plan.Source) == parent && action == S3Rename {
			except = path.Base(plan.Source)
		}
		if len(plan.Parents) == 0 {
			if err := m.RequireFolder(ctx, parent); err != nil {
				if errors.Is(err, ErrNotFound) {
					return ErrDestinationChanged
				}
				return err
			}
		}
		child, err := m.equivalentChild(ctx, parent, name, except)
		if err != nil {
			return err
		}
		if child.name != "" {
			return ErrNameTaken
		}
	}

	if !plan.Folder {
		meta, err := m.client.HeadObject(ctx, m.target.objectKey(plan.Source))
		if purge && errors.Is(err, ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if meta.ETag == "" {
			return ErrUnavailable
		}
		if plan.TrashToken != "" && meta.Mutation != plan.TrashToken {
			return ErrSourceChanged
		}
		if plan.ExpectedWriteETag != "" && s3ContentETag(meta) != plan.ExpectedWriteETag {
			return ErrSourceChanged
		}
		plan.Objects = []s3MutationObject{{
			Source: plan.Source, Target: plan.Target, ETag: meta.ETag, Size: meta.Size,
		}}
		return nil
	}

	prefix := m.target.objectKey(plan.Source + "/")
	// A recursive listing may contain keys that a proxy or S3 implementation
	// could normalize. Reject ambiguous paths before sending object requests.
	seen := make(map[string]string)
	skipped := make(map[string]struct{})
	var planErr error
	found, rootMarker := false, false
	matchedDescendants := make(map[string]struct{}, len(plan.ExpectedDescendantWriteETags))
	err := m.client.walkObjects(ctx, prefix, "", func(page s3ListPage) bool {
		for _, obj := range page.Objects {
			suffix, ok := strings.CutPrefix(obj.Key, prefix)
			if !ok {
				planErr = ErrUnavailable
				return true
			}
			found = true
			source := plan.Source + "/" + suffix
			target := ""
			if !purge {
				target = plan.Target + "/" + suffix
			}
			if suffix != "" {
				targetSuffix, include, err := planS3Child(suffix, action, seen, skipped)
				if err != nil {
					planErr = &TransferNameError{Path: source, Cause: err}
					return true
				}
				if !include {
					continue
				}
				if !purge {
					target = plan.Target + "/" + targetSuffix
				}
			} else {
				rootMarker = true
			}
			if obj.ETag == "" {
				planErr = ErrUnavailable
				return true
			}
			if expected, ok := plan.ExpectedDescendantWriteETags[source]; ok {
				if s3ContentETag(s3ObjectMeta{Size: obj.Size, LastModified: obj.LastModified.Truncate(time.Second), ETag: obj.ETag}) != expected {
					planErr = ErrSourceChanged
					return true
				}
				matchedDescendants[source] = struct{}{}
			}
			if plan.TrashToken != "" {
				meta, err := m.client.HeadObject(ctx, obj.Key)
				if err != nil || meta.Mutation != plan.TrashToken || meta.ETag != obj.ETag {
					planErr = errors.Join(ErrSourceChanged, err)
					return true
				}
			}
			plan.Objects = append(plan.Objects, s3MutationObject{
				Source: source, Target: target, ETag: obj.ETag, Size: obj.Size,
			})
		}
		return false
	})
	if err := errors.Join(err, planErr); err != nil {
		return err
	}
	if len(matchedDescendants) != len(plan.ExpectedDescendantWriteETags) {
		return ErrSourceChanged
	}
	if !found && !purge {
		return ErrNotFound
	}
	if !rootMarker && !purge && plan.Source != plan.Target {
		plan.Objects = append(plan.Objects, s3MutationObject{Target: plan.Target + "/"})
	}
	plan.Skipped = len(skipped)
	return nil
}

func planS3Child(suffix string, action S3Action, seen map[string]string, skipped map[string]struct{}) (string, bool, error) {
	dir := strings.HasSuffix(suffix, "/")
	rawParts := strings.Split(strings.TrimSuffix(suffix, "/"), "/")
	parts := slices.Clone(rawParts)
	class := visible
	for i, part := range parts {
		if part == "" || part == "." || part == ".." || strings.ContainsRune(part, 0) {
			return "", false, ErrInvalidName
		}
		if action != S3Copy {
			continue
		}
		class = classify(part, i < len(parts)-1 || dir, class)
		if class == protected || class == transient || class == externalTool {
			skipped[strings.Join(parts[:i+1], "/")] = struct{}{}
			return "", false, nil
		}
		name, err := normalizeName(part)
		if err != nil {
			return "", false, err
		}
		parts[i] = name
		raw := strings.Join(rawParts[:i+1], "/")
		if i < len(parts)-1 || dir {
			raw += "/"
		}
		fold := equivalentName(strings.Join(parts[:i+1], "/"))
		if previous, ok := seen[fold]; ok && previous != raw {
			return "", false, ErrNameTaken
		}
		seen[fold] = raw
	}
	if action != S3Copy {
		return suffix, true, nil
	}
	normalized := strings.Join(parts, "/")
	if dir {
		normalized += "/"
	}
	return normalized, true, nil
}

func (m *s3StorageBackend) pickS3RestoreTarget(ctx context.Context, plan *s3MutationPlan) error {
	parent, parents, err := m.restoreParents(ctx, path.Dir(plan.OriginalPath))
	if err != nil {
		return err
	}
	plan.Parents = parents
	for n := 0; ; n++ {
		name := restoreName(path.Base(plan.OriginalPath), n, !plan.Folder)
		child, err := m.equivalentChild(ctx, parent, name, "")
		if err != nil {
			return err
		}
		if child.name == "" {
			plan.Target = itemPath(parent, name)
			return nil
		}
	}
}

func (s *Service) copyS3Plan(ctx context.Context, m *s3StorageBackend, plan *s3MutationPlan, action S3Action, token string, update func() error) ([]foundItem, error) {
	for _, dir := range plan.Parents {
		child, err := m.equivalentChild(ctx, path.Dir(dir), path.Base(dir), "")
		if err != nil {
			return nil, err
		}
		if child.name != "" && (!child.folder || child.name != path.Base(dir)) {
			return nil, ErrDestinationChanged
		}
		if child.name == "" {
			err := m.client.putObject(ctx, m.target.objectKey(dir+"/"), nil, 0, "", token, "")
			if err != nil {
				return nil, err
			}
		}
	}
	seen := make([]s3Object, 0, len(plan.Objects))
	shaByTarget := make(map[string]string, len(plan.Objects))
	for i := range plan.Objects {
		obj := &plan.Objects[i]
		meta, contentSHA256, err := s.copyS3Object(ctx, m, *obj, token)
		if err != nil {
			return nil, err
		}
		obj.PublishedETag = meta.ETag
		if contentSHA256 != "" {
			obj.ContentSHA256 = contentSHA256
			shaByTarget[obj.Target] = contentSHA256
		}
		rel := obj.Target
		if action == S3Trash {
			rel = plan.Source + strings.TrimPrefix(rel, plan.Target)
		}
		seen = append(seen, s3Object{Key: rel, Size: meta.Size, LastModified: meta.LastModified, ETag: meta.ETag})
		if action == S3Copy {
			if err := update(); err != nil {
				return nil, err
			}
		}
	}
	entries := s.buildS3Discovery(ctx, "", "", seen)
	root := plan.Target
	if action == S3Trash {
		root = plan.Source
	}
	entries = slices.DeleteFunc(entries, func(found foundItem) bool {
		return found.relPath != root && !strings.HasPrefix(found.relPath, root+"/")
	})
	if action == S3Trash {
		for i := range entries {
			entries[i].relPath = plan.Target + strings.TrimPrefix(entries[i].relPath, plan.Source)
			entries[i].class = hidden
		}
	}
	for i := range entries {
		if !entries[i].isDir {
			if sha, ok := shaByTarget[entries[i].relPath]; ok {
				entries[i].contentSHA256 = sha
			}
		}
	}
	if len(entries) == 0 || entries[0].relPath != plan.Target {
		return nil, ErrDestinationChanged
	}
	if action == S3Copy {
		attachS3CopySourcePaths(entries, *plan)
	}
	return entries, nil
}

// attachS3CopySourcePaths maps each copied S3 entry back to its source rel_path
// using the durable plan.Source, plan.Target, and plan.Objects mapping so explicit
// Drive tags clone cleanly across single files, folders, inferred virtual subfolders,
// normalized child names, and S3 job checkpoint/resume.
func attachS3CopySourcePaths(entries []foundItem, plan s3MutationPlan) {
	if plan.Source == "" || plan.Target == "" {
		return
	}
	targetToSource := make(map[string]string, len(plan.Objects)+1)
	targetToSource[plan.Target] = plan.Source
	for _, obj := range plan.Objects {
		if obj.Source == "" || obj.Target == "" {
			continue
		}
		src := strings.TrimSuffix(obj.Source, "/")
		dst := strings.TrimSuffix(obj.Target, "/")
		if src == "" || dst == "" {
			continue
		}
		targetToSource[dst] = src
		// Walk inferred intermediate folder segments in lockstep with planS3Child's
		// 1:1 segment normalization so virtual S3 subfolders without trailing-slash
		// placeholders also inherit their source rel_path for explicit tag cloning.
		for dst != plan.Target && src != plan.Source {
			dst = path.Dir(dst)
			src = path.Dir(src)
			if dst == "." || src == "." || dst == plan.Target || src == plan.Source {
				break
			}
			if _, exists := targetToSource[dst]; !exists {
				targetToSource[dst] = src
			}
		}
	}
	for i := range entries {
		if src, ok := targetToSource[entries[i].relPath]; ok {
			entries[i].sourceRelPath = src
		} else if suffix, ok := strings.CutPrefix(entries[i].relPath, plan.Target+"/"); ok {
			entries[i].sourceRelPath = plan.Source + "/" + suffix
		}
	}
}

func (m *s3StorageBackend) deleteS3Plan(ctx context.Context, plan *s3MutationPlan, token string, purge bool, update func() error) error {
	if err := m.checkS3JobSource(ctx, plan, false); err != nil {
		return err
	}
	for _, obj := range plan.Objects {
		if !purge {
			meta, err := m.client.HeadObject(ctx, m.target.objectKey(obj.Target))
			if err != nil {
				if errors.Is(err, ErrNotFound) {
					return ErrDestinationChanged
				}
				return err
			}
			if meta.Mutation != token || meta.ETag != obj.PublishedETag || meta.Size != obj.Size {
				return ErrDestinationChanged
			}
		}
		if obj.Source != "" {
			err := m.client.deleteObject(ctx, m.target.objectKey(obj.Source), obj.ETag)
			if errors.Is(err, errS3Condition) {
				// A previous attempt may have deleted this exact version.
				_, headErr := m.client.HeadObject(ctx, m.target.objectKey(obj.Source))
				if headErr == nil {
					return ErrSourceChanged
				}
				if !errors.Is(headErr, ErrNotFound) {
					return headErr
				}
			} else if err != nil && !errors.Is(err, ErrNotFound) {
				return err
			}
		}
		if err := update(); err != nil {
			return err
		}
	}
	return m.checkS3JobSource(ctx, plan, true)
}

// Do not silently leave concurrent additions behind when moving or deleting a
// folder. Object-specific DELETE conditions still close the per-key race.
func (m *s3StorageBackend) checkS3JobSource(ctx context.Context, plan *s3MutationPlan, afterDelete bool) error {
	if !plan.Folder {
		return nil
	}
	expected := make(map[string]string, len(plan.Objects))
	if !afterDelete {
		for _, obj := range plan.Objects {
			expected[m.target.objectKey(obj.Source)] = obj.ETag
		}
	}
	var changed bool
	err := m.client.walkObjects(ctx, m.target.objectKey(plan.Source+"/"), "", func(page s3ListPage) bool {
		for _, obj := range page.Objects {
			if etag, ok := expected[obj.Key]; !ok || etag != obj.ETag {
				changed = true
				return true
			}
		}
		return false
	})
	if changed {
		return ErrSourceChanged
	}
	return err
}

func (s *Service) copyS3Object(ctx context.Context, m *s3StorageBackend, obj s3MutationObject, token string) (s3ObjectMeta, string, error) {
	key := m.target.objectKey(obj.Target)
	if existing, err := m.client.HeadObject(ctx, key); err == nil {
		if existing.Mutation == token && existing.Size == obj.Size &&
			(obj.PublishedETag == "" || obj.PublishedETag == existing.ETag) {
			sha := obj.ContentSHA256
			if sha == "" && obj.Source != "" {
				if existing.Size == 0 {
					sha = emptyPayloadSHA256
				} else {
					var hashErr error
					sha, hashErr = hashS3ObjectSHA256(ctx, m.client, key, existing.ETag, existing.Size)
					if hashErr != nil {
						return s3ObjectMeta{}, "", hashErr
					}
				}
			}
			return existing, sha, nil
		}
		return s3ObjectMeta{}, "", ErrNameTaken
	} else if !errors.Is(err, ErrNotFound) {
		return s3ObjectMeta{}, "", err
	} else if obj.PublishedETag != "" {
		return s3ObjectMeta{}, "", ErrDestinationChanged
	}
	var file io.ReaderAt
	var contentType string
	var contentSHA256 string
	if obj.Source != "" {
		remote, err := m.client.GetObject(ctx, m.target.objectKey(obj.Source), s3GetOptions{IfMatch: obj.ETag})
		if err != nil {
			return s3ObjectMeta{}, "", err
		}
		if remote.Body == nil {
			return s3ObjectMeta{}, "", ErrSourceChanged
		}
		defer remote.Body.Close()
		if remote.ETag != obj.ETag || remote.Size != obj.Size {
			return s3ObjectMeta{}, "", ErrSourceChanged
		}
		contentType = remote.ContentType
		if obj.Size == 0 {
			contentSHA256 = emptyPayloadSHA256
		} else {
			stage, err := s.openUploadStaging()
			if err != nil {
				return s3ObjectMeta{}, "", err
			}
			defer stage.Close()
			temp := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
			sha, err := stageBytesWithSHA256(stage, temp, cancelableCopy{ctx: ctx, input: io.LimitReader(remote.Body, obj.Size+1)})
			if err != nil {
				return s3ObjectMeta{}, "", err
			}
			defer stage.Remove(temp)
			local, err := stage.Open(temp)
			if err != nil {
				return s3ObjectMeta{}, "", err
			}
			defer local.Close()
			info, err := local.Stat()
			if err != nil || info.Size() != obj.Size {
				return s3ObjectMeta{}, "", errors.Join(ErrSourceChanged, err)
			}
			file = local
			contentSHA256 = sha
		}
	}
	err := m.putFile(ctx, key, file, obj.Size, "", token, contentType)
	if errors.Is(err, errS3Condition) {
		return s3ObjectMeta{}, "", ErrNameTaken
	}
	if err != nil {
		return s3ObjectMeta{}, "", err
	}
	meta, err := m.client.HeadObject(ctx, key)
	if err == nil && (meta.Mutation != token || meta.ETag == "" || meta.Size != obj.Size) {
		return s3ObjectMeta{}, "", ErrDestinationChanged
	}
	return meta, contentSHA256, err
}

func hashS3ObjectSHA256(ctx context.Context, client *s3Client, key, etag string, size int64) (string, error) {
	remote, err := client.GetObject(ctx, key, s3GetOptions{IfMatch: etag})
	if err != nil {
		return "", err
	}
	if remote.Body == nil {
		return "", ErrDestinationChanged
	}
	defer remote.Body.Close()
	if (etag != "" && remote.ETag != "" && remote.ETag != etag) || (remote.Size >= 0 && remote.Size != size) {
		return "", ErrDestinationChanged
	}
	digest := sha256.New()
	n, err := io.Copy(digest, cancelableCopy{ctx: ctx, input: io.LimitReader(remote.Body, size+1)})
	if err != nil {
		return "", err
	}
	if n != size {
		return "", ErrDestinationChanged
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func (s *Service) indexS3Plan(ctx context.Context, job jobs.Job, plan s3MutationPlan, entries []foundItem, payload s3MutationPayload) error {
	workspaceID := job.WorkspaceID
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	var changes []wsync.Change
	var embeddingsDirty bool
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		action := payload.Action
		if payload.EnforceShareLinkWall {
			if err := s.checkS3PlanShareLinkWallTx(ctx, q.DB(), workspaceID, action, plan); err != nil {
				return err
			}
		}
		switch {
		case action == S3Purge || action == S3Empty:
			row := sqlcgen.DriveTrashItem{WorkspaceID: workspaceID, ItemID: plan.ItemID}
			change, err := s.removeTrashedIndexTx(ctx, q, row)
			if err != nil {
				return err
			}
			changes = append(changes, change)
		case plan.Source != plan.Target:
			attr := normalizeWriteAttribution(payload.Attribution)
			mutation := &storageMutation{workspaceID: workspaceID, attribution: attr, queries: q}
			if action == S3Copy {
				mutation.applied = append(mutation.applied, appliedMutation{
					entries:                     entries,
					copyExplicitTags:            plan.ExplicitTags,
					copyExplicitTagsSnapshotted: plan.ExplicitTagsSnapshotted,
				})
			} else {
				row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: plan.Source})
				if err != nil || row.ID != plan.ItemID {
					return errors.Join(ErrSourceChanged, err)
				}
				op := appliedMutation{move: &row, entries: entries}
				if action == S3Trash {
					op.trashTransition = trashMoving
					var size int64
					for _, obj := range plan.Objects {
						size += obj.Size
					}
					if err := q.InsertDriveTrashItem(ctx, sqlcgen.InsertDriveTrashItemParams{
						WorkspaceID: workspaceID, ItemID: row.ID, OriginalPath: row.RelPath, Kind: row.Kind,
						SizeBytes: size, ExpiresAt: s3TrashExpiry(s), StorageIdentity: job.ID,
					}); err != nil {
						return err
					}
				}
				if action == S3Restore {
					op.trashTransition = trashRestoring
					for _, parent := range plan.Parents {
						found := s3FolderObservation(parent)
						parentAttr := attr
						found.attribution = &parentAttr
						_, extra, err := s.indexItemTx(WithWriteAttribution(ctx, attr), q, workspaceID, 0, found, false)
						if err != nil {
							return err
						}
						changes = append(changes, extra...)
					}
				}
				mutation.applied = append(mutation.applied, op)
			}
			_, extra, dirty, err := s.indexMutation(ctx, q, mutation)
			if err != nil {
				return err
			}
			if dirty {
				embeddingsDirty = true
			}
			changes = append(changes, extra...)
		}
		return checkpointS3Mutation(ctx, q, job, payload)
	})
	if err == nil {
		s.notifyChanges(changes)
		if embeddingsDirty {
			s.wakeEmbeddingsDirtyWorker(ctx)
		}
	}
	return err
}
