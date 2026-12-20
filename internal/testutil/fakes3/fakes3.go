// Package fakes3 provides an in-process SigV4-verifying S3-compatible HTTP
// server for Outpost storage integration tests.
package fakes3

import (
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	TestAccessKey = "AKIAOUTPOSTTEST12345"
	TestSecretKey = "super-secret-s3-signing-key-987654321"
	TestRegion    = "us-east-1"
)

type object struct {
	Data     []byte
	ModTime  time.Time
	ETag     string
	Mutation string
}

// Server is an in-process S3-compatible HTTP test double.
type Server struct {
	mu                    sync.Mutex
	server                *httptest.Server
	accessKey             string
	secretKey             string
	region                string
	maxPageKeys           int
	listFail              int
	beforeWrite           map[string]func()
	writeFailure          map[string]int
	writeFailOnce         map[string]int
	ignoreWriteConditions bool
	refuseConditions      bool
	conditionalRefusals   int
	listStarted           chan struct{}
	listRelease           chan struct{}
	getStarted            chan struct{}
	getRelease            chan struct{}
	buckets               map[string]map[string]object
	listCount             int
	headCount             int
	getCount              int
	rangeHeaders          []string
}

// New starts a fake S3 server pre-seeded with the given bucket names and
// registers server shutdown on t.Cleanup.
func New(t testing.TB, accessKey, secretKey, region string, buckets ...string) *Server {
	t.Helper()
	f := NewServer(accessKey, secretKey, region, buckets...)
	t.Cleanup(f.Close)
	return f
}

// NewServer starts a fake S3 server on a loopback port outside a Go test, for
// standalone harnesses such as cmd/outpost-fakes3. The caller must Close it.
func NewServer(accessKey, secretKey, region string, buckets ...string) *Server {
	f := &Server{
		accessKey:   accessKey,
		secretKey:   secretKey,
		region:      region,
		maxPageKeys: 1000,
		buckets:     make(map[string]map[string]object, len(buckets)),
	}
	for _, b := range buckets {
		f.buckets[b] = make(map[string]object)
	}
	f.server = httptest.NewServer(http.HandlerFunc(f.serveHTTP))
	return f
}

// Close shuts the server down and waits for in-flight requests.
func (f *Server) Close() { f.server.Close() }

func (f *Server) URL() string          { return f.server.URL }
func (f *Server) Client() *http.Client { return f.server.Client() }

func (f *Server) SetMaxPageKeys(n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.maxPageKeys = n
}

func (f *Server) SetListFail(status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listFail = status
}

func (f *Server) HoldListing() (<-chan struct{}, func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	started, release := make(chan struct{}), make(chan struct{})
	f.listStarted, f.listRelease = started, release
	var once sync.Once
	return started, func() { once.Do(func() { close(release) }) }
}

func (f *Server) HoldNextObjectGet() (<-chan struct{}, func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	started, release := make(chan struct{}), make(chan struct{})
	f.getStarted, f.getRelease = started, release
	var once sync.Once
	return started, func() { once.Do(func() { close(release) }) }
}

func (f *Server) Put(bucket, key string, data []byte, modTime time.Time) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.buckets[bucket] == nil {
		f.buckets[bucket] = make(map[string]object)
	}
	sum := md5.Sum(data)
	etag := hex.EncodeToString(sum[:])
	copied := append([]byte(nil), data...)
	if modTime.IsZero() {
		modTime = time.Now().UTC().Truncate(time.Second)
	}
	f.buckets[bucket][key] = object{Data: copied, ModTime: modTime.UTC(), ETag: etag}
	return etag
}

func (f *Server) Object(bucket, key string) ([]byte, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	obj, ok := f.buckets[bucket][key]
	return append([]byte(nil), obj.Data...), ok
}

func (f *Server) IgnoreWriteConditions() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ignoreWriteConditions = true
}

// RefuseConditionalWrites makes the server answer any PUT or DELETE that
// carries If-Match or If-None-Match with 501 NotImplemented, as Backblaze B2
// does. Unconditional writes and conditional reads still work.
func (f *Server) RefuseConditionalWrites() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refuseConditions = true
}

// ConditionalRefusals counts writes refused by RefuseConditionalWrites.
func (f *Server) ConditionalRefusals() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.conditionalRefusals
}

func (f *Server) FailWrite(method, key string, status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.writeFailure == nil {
		f.writeFailure = make(map[string]int)
	}
	f.writeFailure[method+" "+key] = status
}

// FailWriteOnce answers the next matching write that reaches storage (not one
// refused by RefuseConditionalWrites) with status, then serves writes again.
// key "*" matches any key.
func (f *Server) FailWriteOnce(method, key string, status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.writeFailOnce == nil {
		f.writeFailOnce = make(map[string]int)
	}
	f.writeFailOnce[method+" "+key] = status
}

func (f *Server) BeforeWrite(method, key string, run func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.beforeWrite == nil {
		f.beforeWrite = make(map[string]func())
	}
	f.beforeWrite[method+" "+key] = run
}

func (f *Server) Delete(bucket, key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.buckets[bucket], key)
}

func (f *Server) Rename(bucket, oldKey, newKey string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	obj, ok := f.buckets[bucket][oldKey]
	if !ok {
		return
	}
	delete(f.buckets[bucket], oldKey)
	f.buckets[bucket][newKey] = obj
}

func (f *Server) ListCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.listCount
}

func (f *Server) HeadCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.headCount
}

func (f *Server) GetCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.getCount
}

func (f *Server) ResetStats() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listCount = 0
	f.headCount = 0
	f.getCount = 0
	f.rangeHeaders = nil
}

func (f *Server) RangeHeaders() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.rangeHeaders...)
}

func (f *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	accessKey, secretKey, region := f.accessKey, f.secretKey, f.region
	if err := verifySigV4(r, accessKey, secretKey, region); err != nil {
		w.WriteHeader(http.StatusForbidden)
		_, _ = fmt.Fprintf(w, `<Error><Code>SignatureDoesNotMatch</Code><Message>%s</Message></Error>`, err.Error())
		return
	}

	trimmed := strings.TrimPrefix(r.URL.Path, "/")
	bucket, key, _ := strings.Cut(trimmed, "/")

	if r.Method == http.MethodPut || r.Method == http.MethodDelete {
		f.serveWrite(w, r, bucket, key)
		return
	}

	f.mu.Lock()
	objs, ok := f.buckets[bucket]
	if !ok {
		f.mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<Error><Code>NoSuchBucket</Code><Message>Bucket does not exist</Message></Error>`))
		return
	}

	if r.Method == http.MethodGet && key == "" && r.URL.Query().Get("list-type") == "2" {
		if f.listFail != 0 {
			status := f.listFail
			f.mu.Unlock()
			w.WriteHeader(status)
			return
		}
		f.listCount++
		prefix := r.URL.Query().Get("prefix")
		var keys []string
		common := make(map[string]bool)
		delimiter := r.URL.Query().Get("delimiter")
		for k := range objs {
			rel, ok := strings.CutPrefix(k, prefix)
			if !ok {
				continue
			}
			if head, _, split := strings.Cut(rel, delimiter); delimiter != "" && split {
				dir := prefix + head + delimiter
				if !common[dir] {
					keys = append(keys, dir)
					common[dir] = true
				}
				continue
			}
			keys = append(keys, k)
		}
		sort.Strings(keys)
		start := 0
		if tok := r.URL.Query().Get("continuation-token"); tok != "" {
			start, _ = strconv.Atoi(tok)
		}
		maxKeys := f.maxPageKeys
		if reqMax, err := strconv.Atoi(r.URL.Query().Get("max-keys")); err == nil && reqMax > 0 && reqMax < maxKeys {
			maxKeys = reqMax
		}
		end := min(start+maxKeys, len(keys))
		var resp struct {
			XMLName               xml.Name                  `xml:"ListBucketResult"`
			IsTruncated           bool                      `xml:"IsTruncated"`
			EncodingType          string                    `xml:"EncodingType,omitempty"`
			NextContinuationToken string                    `xml:"NextContinuationToken,omitempty"`
			CommonPrefixes        []struct{ Prefix string } `xml:"CommonPrefixes"`
			Contents              []struct {
				Key          string `xml:"Key"`
				LastModified string `xml:"LastModified"`
				ETag         string `xml:"ETag"`
				Size         int64  `xml:"Size"`
			} `xml:"Contents"`
		}
		resp.EncodingType = r.URL.Query().Get("encoding-type")
		resp.IsTruncated = end < len(keys)
		if resp.IsTruncated {
			resp.NextContinuationToken = strconv.Itoa(end)
		}
		for _, k := range keys[start:end] {
			wireKey := k
			if resp.EncodingType == "url" {
				wireKey = url.QueryEscape(k)
			}
			if common[k] {
				resp.CommonPrefixes = append(resp.CommonPrefixes, struct{ Prefix string }{wireKey})
				continue
			}
			obj := objs[k]
			resp.Contents = append(resp.Contents, struct {
				Key          string `xml:"Key"`
				LastModified string `xml:"LastModified"`
				ETag         string `xml:"ETag"`
				Size         int64  `xml:"Size"`
			}{
				Key:          wireKey,
				LastModified: obj.ModTime.Format(time.RFC3339Nano),
				ETag:         `"` + obj.ETag + `"`,
				Size:         int64(len(obj.Data)),
			})
		}
		started, release := f.listStarted, f.listRelease
		f.listStarted, f.listRelease = nil, nil
		f.mu.Unlock()
		if started != nil {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/xml")
		_ = xml.NewEncoder(w).Encode(resp)
		return
	}

	obj, exists := objs[key]
	var started, release chan struct{}
	if r.Method == http.MethodHead {
		f.headCount++
	} else {
		f.getCount++
		started, release = f.getStarted, f.getRelease
		f.getStarted, f.getRelease = nil, nil
		if rng := r.Header.Get("Range"); rng != "" {
			f.rangeHeaders = append(f.rangeHeaders, rng)
		}
	}
	f.mu.Unlock()

	if started != nil {
		close(started)
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
	}
	if !exists {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>`))
		return
	}

	etag := `"` + obj.ETag + `"`
	if im := r.Header.Get("If-Match"); im != "" && im != etag {
		w.WriteHeader(http.StatusPreconditionFailed)
		_, _ = w.Write([]byte(`<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>`))
		return
	}
	if inm := r.Header.Get("If-None-Match"); inm != "" && inm == etag {
		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("ETag", etag)
	w.Header().Set("Last-Modified", obj.ModTime.Format(http.TimeFormat))
	w.Header().Set("X-Amz-Meta-Outpost-Mutation", obj.Mutation)
	w.Header().Set("Accept-Ranges", "bytes")

	if r.Method == http.MethodHead {
		w.Header().Set("Content-Length", strconv.Itoa(len(obj.Data)))
		w.WriteHeader(http.StatusOK)
		return
	}

	if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
		if ir := r.Header.Get("If-Range"); ir != "" && ir != etag {
			w.Header().Set("Content-Length", strconv.Itoa(len(obj.Data)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(obj.Data)
			return
		}
		spec := strings.TrimPrefix(rng, "bytes=")
		startStr, endStr, ok := strings.Cut(spec, "-")
		if !ok {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(obj.Data)))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		var start, end int
		var err error
		if startStr == "" {
			suffix, err := strconv.Atoi(endStr)
			if err != nil || suffix <= 0 {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(obj.Data)))
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			start = max(len(obj.Data)-suffix, 0)
			end = len(obj.Data) - 1
		} else {
			start, err = strconv.Atoi(startStr)
			if err != nil || start < 0 || start >= len(obj.Data) {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(obj.Data)))
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			if endStr == "" {
				end = len(obj.Data) - 1
			} else {
				end, err = strconv.Atoi(endStr)
				if err != nil || end < start {
					w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(obj.Data)))
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				if end >= len(obj.Data) {
					end = len(obj.Data) - 1
				}
			}
		}
		slice := obj.Data[start : end+1]
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(obj.Data)))
		w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(slice)
		return
	}

	w.Header().Set("Content-Length", strconv.Itoa(len(obj.Data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(obj.Data)
}

func (f *Server) serveWrite(w http.ResponseWriter, r *http.Request, bucket, key string) {
	f.mu.Lock()
	requestKey := r.Method + " " + key
	before := f.beforeWrite[requestKey]
	failure := f.writeFailure[requestKey]
	if failure == 0 {
		failure = f.writeFailure[r.Method+" *"]
	}
	refuse := f.refuseConditions && (r.Header.Get("If-Match") != "" || r.Header.Get("If-None-Match") != "")
	if refuse {
		f.conditionalRefusals++
	} else {
		delete(f.beforeWrite, requestKey)
		for _, once := range []string{requestKey, r.Method + " *"} {
			if status := f.writeFailOnce[once]; status != 0 && failure == 0 {
				failure = status
				delete(f.writeFailOnce, once)
			}
		}
	}
	f.mu.Unlock()
	if refuse {
		w.WriteHeader(http.StatusNotImplemented)
		_, _ = io.WriteString(w, "<Error><Code>NotImplemented</Code><Message>A header you provided implies functionality that is not implemented</Message></Error>")
		return
	}
	if before != nil {
		before()
	}
	if failure != 0 {
		w.WriteHeader(failure)
		return
	}
	data, err := io.ReadAll(r.Body)
	hash := sha256.Sum256(data)
	if err != nil || r.Header.Get("X-Amz-Content-Sha256") != hex.EncodeToString(hash[:]) {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	objs := f.buckets[bucket]
	if objs == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	obj, exists := objs[key]
	match := r.Header.Get("If-Match")
	mismatch := match != "" && (!exists || match != `"`+obj.ETag+`"`)
	occupied := r.Header.Get("If-None-Match") == "*" && exists
	if !f.ignoreWriteConditions && (mismatch || occupied) {
		w.WriteHeader(http.StatusPreconditionFailed)
		return
	}
	if r.Method == http.MethodDelete {
		delete(objs, key)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sum := md5.Sum(data)
	obj = object{
		Data: data, ETag: hex.EncodeToString(sum[:]), ModTime: time.Now().UTC().Truncate(time.Second),
		Mutation: r.Header.Get("X-Amz-Meta-Outpost-Mutation"),
	}
	objs[key] = obj
	w.Header().Set("ETag", `"`+obj.ETag+`"`)
	w.WriteHeader(http.StatusOK)
}

func verifySigV4(r *http.Request, accessKey, secretKey, region string) error {
	authHeader := r.Header.Get("Authorization")
	if !strings.HasPrefix(authHeader, "AWS4-HMAC-SHA256 ") {
		return fmt.Errorf("missing AWS4-HMAC-SHA256 header")
	}
	parts := map[string]string{}
	for _, part := range strings.Split(strings.TrimPrefix(authHeader, "AWS4-HMAC-SHA256 "), ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if ok {
			parts[k] = v
		}
	}
	amzDate := r.Header.Get("X-Amz-Date")
	if len(amzDate) < 8 {
		return fmt.Errorf("missing X-Amz-Date")
	}
	dateStamp := amzDate[:8]
	wantCred := fmt.Sprintf("%s/%s/%s/s3/aws4_request", accessKey, dateStamp, region)
	if parts["Credential"] != wantCred {
		return fmt.Errorf("invalid access key or scope")
	}
	payloadHash := r.Header.Get("X-Amz-Content-Sha256")
	signedHeaders := strings.Split(parts["SignedHeaders"], ";")
	var canonicalHeaders strings.Builder
	for _, h := range signedHeaders {
		var val string
		if h == "host" {
			val = r.Host
		} else {
			val = strings.Join(r.Header.Values(h), ",")
		}
		canonicalHeaders.WriteString(h)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(strings.TrimSpace(val))
		canonicalHeaders.WriteByte('\n')
	}
	canonicalReq := strings.Join([]string{
		r.Method,
		canonicalURI(r.URL.Path),
		canonicalQuery(r.URL.Query()),
		canonicalHeaders.String(),
		parts["SignedHeaders"],
		payloadHash,
	}, "\n")
	hash := sha256.Sum256([]byte(canonicalReq))
	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, region)
	stringToSign := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, scope, hex.EncodeToString(hash[:])}, "\n")
	mac := func(key []byte, data string) []byte {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(data))
		return h.Sum(nil)
	}
	kDate := mac([]byte("AWS4"+secretKey), dateStamp)
	kRegion := mac(kDate, region)
	kService := mac(kRegion, "s3")
	kSigning := mac(kService, "aws4_request")
	wantSig := hex.EncodeToString(mac(kSigning, stringToSign))
	if !hmac.Equal([]byte(parts["Signature"]), []byte(wantSig)) {
		return fmt.Errorf("signature mismatch")
	}
	return nil
}

func canonicalURI(p string) string {
	if p == "" || p == "/" {
		return "/"
	}
	parts := strings.Split(p, "/")
	for i, seg := range parts {
		parts[i] = uriEncode(seg)
	}
	return strings.Join(parts, "/")
}

func canonicalQuery(q url.Values) string {
	if len(q) == 0 {
		return ""
	}
	type kv struct{ k, v string }
	var pairs []kv
	for k, vals := range q {
		ek := uriEncode(k)
		for _, v := range vals {
			pairs = append(pairs, kv{ek, uriEncode(v)})
		}
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	var b strings.Builder
	for i, p := range pairs {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(p.k)
		b.WriteByte('=')
		b.WriteString(p.v)
	}
	return b.String()
}

func uriEncode(s string) string {
	const hexChars = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexChars[c>>4])
			b.WriteByte(hexChars[c&15])
		}
	}
	return b.String()
}
