package storage

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"

	"github.com/bvigh/geogallery/internal/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// fakeS3 serves GETs of objects under /bucket/ with byte ranges, and HEADs, like S3 path-style
// requests. A key under forbidden/ is refused with a 403.
func fakeS3(t *testing.T, objects map[string]string) (*Client, *[]string) {
	t.Helper()
	var ranges []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key, ok := strings.CutPrefix(r.URL.Path, "/bucket/")
		if strings.HasPrefix(key, "forbidden/") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		body, found := objects[key]
		if (r.Method != http.MethodGet && r.Method != http.MethodHead) || !ok || !found {
			w.WriteHeader(http.StatusNotFound)
			if r.Method != http.MethodHead {
				fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>`)
			}
			return
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.Header.Get("Range") == "" {
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(http.StatusOK)
			fmt.Fprint(w, body)
			return
		}
		ranges = append(ranges, r.Header.Get("Range"))
		var start, end int
		if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &start, &end); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		end = min(end, len(body)-1)
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(body)))
		w.Header().Set("Content-Length", strconv.Itoa(end-start+1))
		w.WriteHeader(http.StatusPartialContent)
		fmt.Fprint(w, body[start:end+1])
	}))
	t.Cleanup(srv.Close)
	c, err := NewClient(&config.Config{
		S3Endpoint: srv.URL, S3Region: "us-east-1", S3Bucket: "bucket",
		S3AccessKey: "key", S3SecretKey: "secret",
	})
	require.NoError(t, err)
	return c, &ranges
}

func TestReadHead(t *testing.T) {
	c, ranges := fakeS3(t, map[string]string{
		"media/u/abc.jpg":           "0123456789abcdef",
		"media/1000/file (2) ä.jpg": "legacy key",
	})
	ctx := context.Background()

	head, err := c.ReadHead(ctx, "media/u/abc.jpg", 4)
	require.NoError(t, err)
	assert.Equal(t, "0123", string(head))

	head, err = c.ReadHead(ctx, "media/u/abc.jpg", 1024)
	require.NoError(t, err)
	assert.Equal(t, "0123456789abcdef", string(head), "a shorter object is returned whole")

	head, err = c.ReadHead(ctx, "media/1000/file (2) ä.jpg", 6)
	require.NoError(t, err)
	assert.Equal(t, "legacy", string(head), "legacy keys with spaces and accents")

	assert.Equal(t, []string{"bytes=0-3", "bytes=0-1023", "bytes=0-5"}, *ranges)

	_, err = c.ReadHead(ctx, "media/u/missing.jpg", 4)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "media/u/missing.jpg")

	_, err = c.ReadHead(ctx, "media/u/abc.jpg", 0)
	require.Error(t, err)
}

func TestObjectSize(t *testing.T) {
	c, _ := fakeS3(t, map[string]string{
		"media/u/abc.jpg":           "0123456789abcdef",
		"media/u/empty.jpg":         "",
		"media/1000/file (2) ä.jpg": "legacy key",
	})
	ctx := context.Background()

	for key, want := range map[string]int64{
		"media/u/abc.jpg":           16,
		"media/u/empty.jpg":         0,
		"media/1000/file (2) ä.jpg": 10,
	} {
		size, err := c.ObjectSize(ctx, key)
		require.NoError(t, err, key)
		assert.Equal(t, want, size, key)
	}

	_, err := c.ObjectSize(ctx, "media/u/missing.jpg")
	require.ErrorIs(t, err, ErrNoObject)
	assert.Contains(t, err.Error(), "media/u/missing.jpg")

	_, err = c.ObjectSize(ctx, "forbidden/abc.jpg")
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoObject, "only a 404 means the object is not there")
}

func testConfig(endpoint, public string) *config.Config {
	return &config.Config{
		S3Endpoint:       endpoint,
		S3PublicEndpoint: public,
		S3AccessKey:      "access",
		S3SecretKey:      "secret",
		S3Bucket:         "geogallery",
		S3Region:         "us-east-1",
	}
}

// PresignGet signs for the host browsers use, PresignGetInternal for the one the backend uses.
func TestPresignGet_SignsForEachEndpoint(t *testing.T) {
	tests := []struct {
		name, endpoint, public           string
		wantPublicHost, wantInternalHost string
	}{
		{"container-only endpoint", "http://minio:9000", "http://localhost:9000", "localhost:9000", "minio:9000"},
		{"public unset", "http://minio:9000", "", "minio:9000", "minio:9000"},
		{"same endpoint", "https://s3.example.com", "https://s3.example.com", "s3.example.com", "s3.example.com"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, err := NewClient(testConfig(tt.endpoint, tt.public))
			require.NoError(t, err)

			for _, presign := range []struct {
				name     string
				fn       func(context.Context, string) (string, error)
				wantHost string
			}{
				{"PresignGet", c.PresignGet, tt.wantPublicHost},
				{"PresignGetInternal", c.PresignGetInternal, tt.wantInternalHost},
			} {
				raw, err := presign.fn(context.Background(), "media/u/abc.jpg")
				require.NoError(t, err, presign.name)
				u, err := url.Parse(raw)
				require.NoError(t, err, presign.name)

				assert.Equal(t, presign.wantHost, u.Host, presign.name)
				assert.Equal(t, "/geogallery/media/u/abc.jpg", u.Path, "%s: path-style, as MinIO needs", presign.name)
				assert.Equal(t, "host", u.Query().Get("X-Amz-SignedHeaders"), "%s: the signature covers the host", presign.name)
				assert.Equal(t, "900", u.Query().Get("X-Amz-Expires"), presign.name)
			}
		})
	}
}

// The backend's own requests go to S3_ENDPOINT, never to the public endpoint (which it may not reach).
func TestClient_RequestsUseInternalEndpoint(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		assert.Equal(t, "/geogallery/media/u/abc.jpg", r.URL.Path)
		switch r.Method {
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		case http.MethodHead:
			w.Header().Set("Content-Length", "42")
			w.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected %s", r.Method)
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	c, err := NewClient(testConfig(srv.URL, "http://unreachable.invalid:9000"))
	require.NoError(t, err)

	require.NoError(t, c.Delete(context.Background(), "media/u/abc.jpg"))
	size, err := c.ObjectSize(context.Background(), "media/u/abc.jpg")
	require.NoError(t, err)
	assert.Equal(t, int64(42), size)
	assert.Equal(t, int32(2), hits.Load())
}

func TestDownload(t *testing.T) {
	c, _ := fakeS3(t, map[string]string{
		"media/u/abc.jpg":           "0123456789abcdef",
		"media/u/empty.jpg":         "",
		"media/1000/file (2) ä.jpg": "legacy key",
	})
	ctx := context.Background()
	for key, want := range map[string]string{
		"media/u/abc.jpg":           "0123456789abcdef",
		"media/u/empty.jpg":         "",
		"media/1000/file (2) ä.jpg": "legacy key",
	} {
		var b bytes.Buffer
		n, err := c.Download(ctx, key, &b)
		require.NoError(t, err, key)
		assert.Equal(t, want, b.String(), key)
		assert.Equal(t, int64(len(want)), n, key)
	}

	_, err := c.Download(ctx, "media/u/missing.jpg", io.Discard)
	require.ErrorIs(t, err, ErrNoObject)
	assert.Contains(t, err.Error(), "media/u/missing.jpg")

	_, err = c.Download(ctx, "forbidden/abc.jpg", io.Discard)
	require.Error(t, err)
	assert.NotErrorIs(t, err, ErrNoObject, "only a missing key means the object is not there")
}

// UploadCached stores the Cache-Control header with the object; Upload stores none.
func TestUploadCached(t *testing.T) {
	got := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			t.Errorf("unexpected %s", r.Method)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		got[r.URL.Path] = r.Header.Get("Cache-Control")
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	c, err := NewClient(testConfig(srv.URL, ""))
	require.NoError(t, err)

	ctx := context.Background()
	require.NoError(t, c.UploadCached(ctx, "derived/u/tile.webp", strings.NewReader("webp"), 4, "image/webp", TileCacheControl))
	require.NoError(t, c.Upload(ctx, "media/u/abc.jpg", strings.NewReader("jpeg"), 4, "image/jpeg"))
	assert.Equal(t, map[string]string{
		"/geogallery/derived/u/tile.webp": "private, max-age=31536000, immutable",
		"/geogallery/media/u/abc.jpg":     "",
	}, got)
}

// A tile's URL is signed for the public endpoint, the same within its window, and lasts 7 hours.
func TestPresignGetTile(t *testing.T) {
	c, err := NewClient(testConfig("http://minio:9000", "http://localhost:9000"))
	require.NoError(t, err)
	ctx := context.Background()

	first, err := c.PresignGetTile(ctx, "derived/u/abc.webp")
	require.NoError(t, err)
	second, err := c.PresignGetTile(ctx, "derived/u/abc.webp")
	require.NoError(t, err)
	if windowStart(time.Now(), tileWindow) == windowStart(time.Now().Add(-time.Second), tileWindow) {
		assert.Equal(t, first, second, "within a window, one URL")
	}

	u, err := url.Parse(first)
	require.NoError(t, err)
	assert.Equal(t, "localhost:9000", u.Host)
	assert.Equal(t, "/geogallery/derived/u/abc.webp", u.Path)
	q := u.Query()
	assert.Equal(t, "25200", q.Get("X-Amz-Expires"))
	assert.Equal(t, TileCacheControl, q.Get("response-cache-control"))
	signed, err := time.Parse("20060102T150405Z", q.Get("X-Amz-Date"))
	require.NoError(t, err)
	assert.Equal(t, 0, signed.Hour()%6, "signed at the start of a 6-hour window")
	assert.Zero(t, signed.Minute()+signed.Second())
	assert.WithinDuration(t, time.Now(), signed, 6*time.Hour)
	assert.False(t, signed.After(time.Now()))

	other, err := c.PresignGetTile(ctx, "derived/u/other.webp")
	require.NoError(t, err)
	assert.NotEqual(t, first, other)

	// An original's URL still changes with every second and lasts 15 minutes.
	orig, err := c.PresignGet(ctx, "derived/u/abc.webp")
	require.NoError(t, err)
	o, err := url.Parse(orig)
	require.NoError(t, err)
	assert.Equal(t, "900", o.Query().Get("X-Amz-Expires"))
	assert.Empty(t, o.Query().Get("response-cache-control"))
}

type recordingPresigner struct{ times []time.Time }

func (r *recordingPresigner) PresignHTTP(_ context.Context, _ aws.Credentials, _ *http.Request,
	_ string, _ string, _ string, signingTime time.Time, _ ...func(*v4.SignerOptions),
) (string, http.Header, error) {
	r.times = append(r.times, signingTime)
	return "", nil, nil
}

func TestWindowedPresigner(t *testing.T) {
	warsaw, err := time.LoadLocation("Europe/Warsaw")
	require.NoError(t, err)
	tests := []struct {
		at, want string
		loc      *time.Location
	}{
		{"2026-11-22T00:00:00Z", "2026-11-22T00:00:00Z", time.UTC},
		{"2026-11-22T05:59:59.999Z", "2026-11-22T00:00:00Z", time.UTC},
		{"2026-11-22T06:00:00Z", "2026-11-22T06:00:00Z", time.UTC},
		{"2026-11-22T17:30:00Z", "2026-11-22T12:00:00Z", time.UTC},
		{"2026-11-22T23:59:59Z", "2026-11-22T18:00:00Z", time.UTC},
		// Windows are in UTC, whatever the zone the time is in.
		{"2026-11-22T07:30:00+01:00", "2026-11-22T06:00:00Z", warsaw},
	}
	for _, tt := range tests {
		at, err := time.Parse(time.RFC3339Nano, tt.at)
		require.NoError(t, err)
		inner := &recordingPresigner{}
		p := windowedPresigner{inner: inner, window: 6 * time.Hour}
		_, _, err = p.PresignHTTP(context.Background(), aws.Credentials{}, nil, "", "s3", "us-east-1", at.In(tt.loc))
		require.NoError(t, err)
		require.Len(t, inner.times, 1)
		assert.Equal(t, tt.want, inner.times[0].Format(time.RFC3339Nano), tt.at)
	}
}
