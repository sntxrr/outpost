package drive

import (
	"context"
	"errors"
	"path"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// readIndexedNote is used with the Workspace lock held. The ordinary S3 read
// path can acquire the lock again to record external changes.
func (m *storageMutation) readIndexedNote(ctx context.Context, row sqlcgen.DriveItem, folders []sqlcgen.DriveItem) (NoteDocument, error) {
	return readNoteFromBackend(ctx, m.backend, row, folders)
}

func (s *Service) renameS3Note(ctx context.Context, m *storageMutation, row sqlcgen.DriveItem, source s3ObjectMeta, name string) (string, error) {
	if !s.s3Deletable(ctx, m.s3.target) {
		return "", ErrReadOnly
	}
	parent := path.Dir(row.RelPath)
	child, err := m.backend.LookupEquivalentChild(ctx, parent, name, row.Name)
	if err != nil {
		return "", err
	}
	if child.Name != "" {
		return "", ErrNameTaken
	}
	target := itemPath(parent, name)
	obj := s3MutationObject{Source: row.RelPath, Target: target, ETag: source.ETag, Size: source.Size}
	meta, contentSHA256, err := s.copyS3Object(ctx, m.s3, obj, uuid.NewString())
	if err != nil {
		return "", err
	}
	if err := m.s3.client.deleteObject(ctx, m.s3.target.objectKey(row.RelPath), source.ETag); err != nil {
		// Keep both copies until we know the source survived the failed DELETE.
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, headErr := m.s3.client.HeadObject(check, m.s3.target.objectKey(row.RelPath)); headErr == nil {
			if rollbackErr := m.s3.client.deleteObject(check, m.s3.target.objectKey(target), meta.ETag); rollbackErr != nil {
				m.needsScan = true
			}
		} else if !errors.Is(headErr, ErrNotFound) {
			m.needsScan = true
		} else {
			// The DELETE reached storage before the connection failed.
			found := s3FileObservation(target, s3Class(target, false), meta)
			found.contentSHA256 = contentSHA256
			m.applied = append(m.applied, appliedMutation{move: &row, entries: []foundItem{found}})
			return s3ContentETag(meta), nil
		}
		if errors.Is(err, errS3Condition) {
			return "", ErrSourceChanged
		}
		return "", err
	}
	found := s3FileObservation(target, s3Class(target, false), meta)
	found.contentSHA256 = contentSHA256
	m.applied = append(m.applied, appliedMutation{move: &row, entries: []foundItem{found}})
	return s3ContentETag(meta), nil
}
