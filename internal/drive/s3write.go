package drive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

var errS3Condition = errors.New("S3 object changed before the write")

// errS3Conflict is errS3Condition answered with 409 Conflict: the provider
// names another operation on the key, where 412 names the condition.
var errS3Conflict = fmt.Errorf("%w: the provider reported a conflicting operation", errS3Condition)

// errS3MutationMismatch is errS3Condition found after an unconditional write:
// the key no longer serves the version this write sent.
var errS3MutationMismatch = fmt.Errorf("%w: the object does not carry this write's mutation header", errS3Condition)

func (c *s3Client) putObject(ctx context.Context, key string, src io.ReaderAt, size int64, match, mutation, contentType string) error {
	headers := make(http.Header)
	if mutation != "" {
		headers.Set("X-Amz-Meta-Outpost-Mutation", mutation)
	}
	if contentType != "" {
		headers.Set("Content-Type", contentType)
	}
	if size > s3MaxPutSize {
		return c.putMultipart(ctx, key, src, size, match, headers)
	}
	_, hash, err := hashS3Upload(ctx, src, 0, size)
	if err != nil {
		return err
	}
	// Read the mode once: a write check finishing mid-request must not change
	// how this write is compared or confirmed.
	fallback := c.fallbackWrites()
	if fallback {
		unlock, err := c.lockKey(ctx, key)
		if err != nil {
			return err
		}
		defer unlock()
		if err := c.compareWriteState(ctx, key, match); err != nil {
			return err
		}
	} else {
		setS3WriteCondition(headers, match)
	}
	uncertain, err := c.doWrite(ctx, "put", func() (*http.Request, error) {
		return c.signRequest(ctx, http.MethodPut, key, nil, headers, s3UploadBody(src, 0, size), size, hash)
	}, http.StatusOK, c.recheckPut(ctx, key, match, mutation, fallback))
	if errors.Is(err, errS3WriteLanded) {
		return nil
	}
	if err != nil {
		if uncertain && (errors.Is(err, errS3Condition) || errors.Is(err, ErrNotFound)) {
			return c.settleUncertainWrite(ctx, key, mutation, err)
		}
		return err
	}
	if fallback {
		return c.confirmMutation(ctx, key, mutation)
	}
	return nil
}

// recheckPut runs before a put or a multipart completion is sent again. A
// resend must not overwrite a version stored while it waited, and a resend of
// a try that was stored would store the object twice. In fallback mode it
// repeats the locked compare; with conditional writes the provider compares,
// so only the mutation token needs reading.
func (c *s3Client) recheckPut(ctx context.Context, key, match, mutation string, fallback bool) func() error {
	if !fallback && mutation == "" {
		return nil
	}
	return func() error {
		meta, err := c.HeadObject(ctx, key)
		if err == nil && mutation != "" && meta.Mutation == mutation {
			return errS3WriteLanded
		}
		if fallback {
			return s3WriteStateMatches(meta, err, match)
		}
		if err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
		return nil
	}
}

// settleUncertainWrite decides a write whose later try was refused after an
// earlier try failed in a way that may have stored it: the refusal can
// describe that try's own object. The mutation token tells the two apart. A
// read-back that fails leaves the outcome unknown, which is reported as
// unavailable rather than as a conflict.
func (c *s3Client) settleUncertainWrite(ctx context.Context, key, mutation string, err error) error {
	if mutation == "" {
		return err
	}
	switch confirmErr := c.confirmMutation(ctx, key, mutation); {
	case confirmErr == nil:
		return nil
	case errors.Is(confirmErr, errS3MutationMismatch):
		return err
	default:
		return confirmErr
	}
}

func setS3WriteCondition(headers http.Header, match string) {
	if match == "" {
		headers.Set("If-None-Match", "*")
	} else {
		headers.Set("If-Match", quoteS3ETag(match))
	}
}

func (c *s3Client) signedUpload(ctx context.Context, method, key string, query url.Values, headers http.Header, src io.ReaderAt, offset, size int64) (*http.Request, error) {
	body, hash, err := hashS3Upload(ctx, src, offset, size)
	if err != nil {
		return nil, err
	}
	return c.signRequest(ctx, method, key, query, headers, body, size, hash)
}

// hashS3Upload reads the section once for the SigV4 payload hash and returns
// a fresh reader for the request body.
func hashS3Upload(ctx context.Context, src io.ReaderAt, offset, size int64) (io.Reader, string, error) {
	if size == 0 {
		return nil, emptyPayloadSHA256, nil
	}
	reader := io.NewSectionReader(src, offset, size)
	digest := sha256.New()
	if n, err := io.Copy(digest, cancelableCopy{ctx: ctx, input: reader}); err != nil || n != size {
		return nil, "", errors.Join(err, io.ErrUnexpectedEOF)
	}
	return s3UploadBody(src, offset, size), hex.EncodeToString(digest.Sum(nil)), nil
}

// s3UploadBody returns an unread request body for each try of an upload.
func s3UploadBody(src io.ReaderAt, offset, size int64) io.Reader {
	if size == 0 {
		return nil
	}
	return io.NewSectionReader(src, offset, size)
}

func (c *s3Client) deleteObject(ctx context.Context, key, match string) error {
	headers := make(http.Header)
	fallback := c.fallbackWrites()
	if fallback {
		unlock, err := c.lockKey(ctx, key)
		if err != nil {
			return err
		}
		defer unlock()
		if err := c.compareWriteState(ctx, key, match); err != nil {
			return err
		}
	} else {
		headers.Set("If-Match", quoteS3ETag(match))
	}
	uncertain, err := c.doWrite(ctx, "delete", func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodDelete, key, nil, headers)
	}, http.StatusNoContent, func() error {
		// An earlier try may have deleted the object already, and in fallback
		// mode another writer may have replaced it while the delete waited.
		meta, err := c.HeadObject(ctx, key)
		if errors.Is(err, ErrNotFound) {
			return errS3WriteLanded
		}
		if fallback {
			return s3WriteStateMatches(meta, err, match)
		}
		return err
	})
	if errors.Is(err, errS3WriteLanded) {
		return nil
	}
	if err != nil && uncertain && (errors.Is(err, ErrNotFound) || errors.Is(err, errS3Condition)) {
		// An earlier try may have deleted the object already.
		_, headErr := c.HeadObject(ctx, key)
		switch {
		case errors.Is(headErr, ErrNotFound):
			return nil
		case headErr != nil:
			return headErr
		}
	}
	return err
}

// fallbackWrites reports whether the provider gets conditional writes wrong,
// as the assignment's last write check or an upload found, so writes use the
// locked compare.
func (c *s3Client) fallbackWrites() bool {
	return c.mode != nil && c.mode.Load()&s3LockedCompare != 0
}

func (c *s3Client) lockKey(ctx context.Context, key string) (func(), error) {
	if c.locks == nil {
		return nil, errors.New("S3 fallback writes need a key lock")
	}
	return c.locks.lock(ctx, config.S3BucketIdentity(c.cfg.Endpoint, c.cfg.Bucket)+"\x00"+key)
}

// compareWriteState stands in for If-None-Match and If-Match. The caller holds
// the key lock, so no other Outpost write can change the key before the write.
func (c *s3Client) compareWriteState(ctx context.Context, key, match string) error {
	meta, err := c.HeadObject(ctx, key)
	return s3WriteStateMatches(meta, err, match)
}

// s3WriteStateMatches compares a HEAD result with the version a write expects:
// none when match is empty, otherwise the object whose ETag is match.
func s3WriteStateMatches(meta s3ObjectMeta, err error, match string) error {
	if errors.Is(err, ErrNotFound) {
		if match == "" {
			return nil
		}
		return errS3Condition
	}
	if err != nil {
		return err
	}
	if match == "" || meta.ETag == "" || meta.ETag != normalizeS3ETag(match) {
		return errS3Condition
	}
	return nil
}

// confirmMutation checks that the write Outpost just sent is the version the
// key now serves. Another writer can land between an unconditional write and
// this read; callers treat that as a changed object.
func (c *s3Client) confirmMutation(ctx context.Context, key, mutation string) error {
	if mutation == "" {
		return nil
	}
	meta, err := c.HeadObject(ctx, key)
	if errors.Is(err, ErrNotFound) {
		return errS3MutationMismatch
	}
	if err != nil {
		return err
	}
	if meta.Mutation != mutation {
		return errS3MutationMismatch
	}
	return nil
}

// doWrite sends a write, retrying it as sendChecked does. uncertain reports that an
// earlier try may have been applied, so a refusal can describe that try.
func (c *s3Client) doWrite(ctx context.Context, op string, build func() (*http.Request, error), status int, recheck func() error) (uncertain bool, err error) {
	resp, uncertain, err := c.sendChecked(ctx, op, s3MaxAttempts, build, recheck)
	if err != nil {
		return uncertain, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == status {
		return uncertain, nil
	}
	switch resp.StatusCode {
	case http.StatusPreconditionFailed:
		return uncertain, errS3Condition
	case http.StatusConflict:
		return uncertain, errS3Conflict
	}
	return uncertain, parseS3Error(resp)
}

func (c *s3Client) walkObjects(ctx context.Context, prefix, delimiter string, visit func(s3ListPage) bool) error {
	var token string
	tokens := make(map[string]bool)
	for {
		page, err := c.listObjects(ctx, prefix, token, delimiter, 1000)
		if err != nil {
			return err
		}
		if visit(page) || !page.IsTruncated {
			return nil
		}
		token = page.NextContinuationToken
		if token == "" || tokens[token] {
			return ErrUnavailable
		}
		tokens[token] = true
	}
}

func s3FileObservation(rel, class string, meta s3ObjectMeta) foundItem {
	modified := meta.LastModified.Truncate(time.Second).UnixNano()
	return foundItem{
		relPath: rel, class: class, sizeBytes: meta.Size, modifiedNs: modified,
		etag: meta.ETag, contentHash: s3ETagHash(meta.ETag), remoteVersion: s3Version(meta.Size, modified, meta.ETag),
	}
}

func s3Class(rel string, folder bool) string {
	return classifyPath(rel, folder)
}

func s3FolderObservation(rel string) foundItem {
	return foundItem{relPath: rel, isDir: true, class: s3Class(rel, true)}
}

func (s *Service) queueS3Scan(workspaceID string) {
	s.scanMu.Lock()
	monitor := s.monitors[workspaceID]
	s.scanMu.Unlock()
	if monitor != nil {
		monitor.request(false)
	}
}
