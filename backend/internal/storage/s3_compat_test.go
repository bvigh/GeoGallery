package storage

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/bvigh/geogallery/internal/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestS3Compat_Tiles checks the calls tiles add (#98) against a real S3 service, which the fakes
// above cannot: a PUT with Cache-Control, a GET through a URL signed up to 6 hours before it is
// used, the response-cache-control override, and a whole-object GET. It runs only when
// S3_COMPAT_ENDPOINT names a service, with S3_COMPAT_BUCKET, S3_COMPAT_ACCESS_KEY,
// S3_COMPAT_SECRET_KEY and optionally S3_COMPAT_REGION (default us-east-1):
//
//	S3_COMPAT_ENDPOINT=https://fsn1.your-objectstorage.com S3_COMPAT_BUCKET=… \
//	  S3_COMPAT_ACCESS_KEY=… S3_COMPAT_SECRET_KEY=… go test ./internal/storage -run S3Compat -v
//
// It writes and deletes objects under geogallery-s3-compat/ and logs which way of caching the
// service keeps; tiles need at least one.
func TestS3Compat_Tiles(t *testing.T) {
	endpoint := os.Getenv("S3_COMPAT_ENDPOINT")
	if endpoint == "" {
		t.Skip("S3_COMPAT_ENDPOINT not set; skipping the check against a real S3 service")
	}
	region := os.Getenv("S3_COMPAT_REGION")
	if region == "" {
		region = "us-east-1"
	}
	cfg := &config.Config{
		S3Endpoint: endpoint, S3PublicEndpoint: endpoint, S3Region: region,
		S3Bucket:    os.Getenv("S3_COMPAT_BUCKET"),
		S3AccessKey: os.Getenv("S3_COMPAT_ACCESS_KEY"), S3SecretKey: os.Getenv("S3_COMPAT_SECRET_KEY"),
	}
	c, err := NewClient(cfg)
	require.NoError(t, err)
	ctx := context.Background()
	require.NoError(t, c.Ping(ctx))

	suffix := make([]byte, 8)
	_, _ = rand.Read(suffix)
	prefix := "geogallery-s3-compat/" + hex.EncodeToString(suffix)
	body := []byte("RIFF\x00\x00\x00\x00WEBPVP8 not really a tile")
	cached, plain := prefix+"-cached.webp", prefix+"-plain.webp"
	require.NoError(t, c.UploadCached(ctx, cached, bytes.NewReader(body), int64(len(body)), "image/webp", TileCacheControl))
	require.NoError(t, c.Upload(ctx, plain, bytes.NewReader(body), int64(len(body)), "image/webp"))
	t.Cleanup(func() {
		for _, k := range []string{cached, plain} {
			if err := c.Delete(context.Background(), k); err != nil {
				t.Errorf("delete %s: %v", k, err)
			}
		}
	})

	get := func(url string) *http.Response {
		t.Helper()
		resp, err := http.Get(url)
		require.NoError(t, err)
		t.Cleanup(func() { resp.Body.Close() })
		got, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, resp.StatusCode, "%s", got)
		assert.Equal(t, body, got)
		return resp
	}

	// The tile URL as the API hands it out.
	tileURL, err := c.PresignGetTile(ctx, cached)
	require.NoError(t, err)
	resp := get(tileURL)
	assert.Equal(t, TileCacheControl, resp.Header.Get("Cache-Control"), "a tile is cached")

	// Signed almost a whole window before it is used: the oldest URL a browser can still hold.
	old := s3.NewPresignClient(c.s3, func(o *s3.PresignOptions) {
		o.Presigner = shiftedPresigner{inner: windowedPresigner{inner: newV4(), window: time.Second}, by: -(tileWindow - time.Minute)}
	})
	req, err := old.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(cfg.S3Bucket), Key: aws.String(cached), ResponseCacheControl: aws.String(TileCacheControl),
	}, s3.WithPresignExpires(tileTTL))
	require.NoError(t, err)
	get(req.URL)

	// Which of the two the service keeps.
	stored := get(mustPresign(t, c, cached)).Header.Get("Cache-Control")
	t.Logf("stored Cache-Control sent back: %v (%q)", stored == TileCacheControl, stored)
	override, err := c.PresignGetTile(ctx, plain)
	require.NoError(t, err)
	overridden := get(override).Header.Get("Cache-Control")
	t.Logf("response-cache-control honoured: %v (%q)", overridden == TileCacheControl, overridden)
	assert.True(t, stored == TileCacheControl || overridden == TileCacheControl, "tiles need one of the two")

	var b bytes.Buffer
	n, err := c.Download(ctx, cached, &b)
	require.NoError(t, err)
	assert.Equal(t, int64(len(body)), n)
	assert.Equal(t, body, b.Bytes())
	_, err = c.Download(ctx, prefix+"-missing.webp", io.Discard)
	assert.ErrorIs(t, err, ErrNoObject)
}

func mustPresign(t *testing.T, c *Client, key string) string {
	t.Helper()
	u, err := c.PresignGet(context.Background(), key)
	require.NoError(t, err)
	return u
}

// shiftedPresigner signs at a time moved by `by`.
type shiftedPresigner struct {
	inner s3.HTTPPresignerV4
	by    time.Duration
}

func (p shiftedPresigner) PresignHTTP(
	ctx context.Context, credentials aws.Credentials, r *http.Request,
	payloadHash string, service string, region string, signingTime time.Time,
	optFns ...func(*v4.SignerOptions),
) (string, http.Header, error) {
	return p.inner.PresignHTTP(ctx, credentials, r, payloadHash, service, region, signingTime.Add(p.by), optFns...)
}
