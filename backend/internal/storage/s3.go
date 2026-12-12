package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/feature/s3/transfermanager"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/bvigh/geogallery/internal/config"
)

type Client struct {
	s3                *s3.Client
	uploader          *transfermanager.Client
	presigner         *s3.PresignClient // signs for cfg.S3PublicEndpoint; never sends a request
	tilePresigner     *s3.PresignClient // the same, at the start of the tile window (PresignGetTile)
	internalPresigner *s3.PresignClient // signs for cfg.S3Endpoint, for tools the backend runs itself
	bucket            string
}

func NewClient(cfg *config.Config) (*Client, error) {
	awsCfg, err := awsconfig.LoadDefaultConfig(context.Background(),
		awsconfig.WithRegion(cfg.S3Region),
		awsconfig.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
			cfg.S3AccessKey, cfg.S3SecretKey, "",
		)),
	)
	if err != nil {
		return nil, fmt.Errorf("load aws config: %w", err)
	}

	newS3 := func(endpoint string) *s3.Client {
		return s3.NewFromConfig(awsCfg, func(o *s3.Options) {
			o.BaseEndpoint = aws.String(endpoint)
			o.UsePathStyle = true // required for MinIO
		})
	}
	client := newS3(cfg.S3Endpoint)

	// A presigned URL is signed for its host, so it cannot be rewritten afterwards: sign it for the
	// endpoint browsers use. Signing is local, so the backend never has to reach that host itself.
	public := client
	if cfg.S3PublicEndpoint != "" && cfg.S3PublicEndpoint != cfg.S3Endpoint {
		public = newS3(cfg.S3PublicEndpoint)
	}

	return &Client{
		s3:                client,
		uploader:          transfermanager.New(client),
		presigner:         s3.NewPresignClient(public),
		tilePresigner:     newWindowedPresignClient(public, tileWindow),
		internalPresigner: s3.NewPresignClient(client),
		bucket:            cfg.S3Bucket,
	}, nil
}

// Upload streams body to S3 using the transfer manager, which handles
// non-seekable readers without buffering the whole file in memory.
func (c *Client) Upload(ctx context.Context, key string, body io.Reader, size int64, contentType string) error {
	return c.upload(ctx, key, body, size, contentType, "")
}

// UploadCached is Upload with a Cache-Control header stored on the object, which S3 sends back with
// it (TileCacheControl for a tile, whose key never changes).
func (c *Client) UploadCached(ctx context.Context, key string, body io.Reader, size int64, contentType, cacheControl string) error {
	return c.upload(ctx, key, body, size, contentType, cacheControl)
}

func (c *Client) upload(ctx context.Context, key string, body io.Reader, size int64, contentType, cacheControl string) error {
	in := &transfermanager.UploadObjectInput{
		Bucket:        aws.String(c.bucket),
		Key:           aws.String(key),
		Body:          body,
		ContentLength: &size,
		ContentType:   aws.String(contentType),
	}
	if cacheControl != "" {
		in.CacheControl = aws.String(cacheControl)
	}
	if _, err := c.uploader.UploadObject(ctx, in); err != nil {
		return fmt.Errorf("upload %s: %w", key, err)
	}
	return nil
}

// Download writes the object under key to w and returns how many bytes it wrote. A key the bucket
// holds no object under gives ErrNoObject.
func (c *Client) Download(ctx context.Context, key string, w io.Writer) (int64, error) {
	out, err := c.s3.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(c.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		var noKey *types.NoSuchKey
		if errors.As(err, &noKey) {
			return 0, fmt.Errorf("get %s: %w", key, ErrNoObject)
		}
		return 0, fmt.Errorf("get %s: %w", key, err)
	}
	defer out.Body.Close()
	n, err := io.Copy(w, out.Body)
	if err != nil {
		return n, fmt.Errorf("read %s: %w", key, err)
	}
	return n, nil
}

// presignTTL bounds how long a URL stays usable after logout or a user being disabled.
const presignTTL = 15 * time.Minute

// PresignGet returns a URL for a browser, signed for S3_PUBLIC_ENDPOINT. The backend itself may not
// reach that host (under docker compose it is the host's localhost), so it never fetches this URL.
func (c *Client) PresignGet(ctx context.Context, key string) (string, error) {
	return presignGet(ctx, c.presigner, c.bucket, key)
}

// PresignGetInternal returns a URL for a tool the backend runs itself, such as ffprobe, signed for
// S3_ENDPOINT. Browsers may not reach that host, so this URL never goes to one.
func (c *Client) PresignGetInternal(ctx context.Context, key string) (string, error) {
	return presignGet(ctx, c.internalPresigner, c.bucket, key)
}

func presignGet(ctx context.Context, presigner *s3.PresignClient, bucket, key string) (string, error) {
	req, err := presigner.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	}, s3.WithPresignExpires(presignTTL))
	if err != nil {
		return "", fmt.Errorf("presign %s: %w", key, err)
	}
	return req.URL, nil
}

// A tile's URL is signed at the start of the tileWindow its signing falls in and lasts tileTTL from
// there, so it stays the same string for 6 hours and works for at least one more: a browser
// fetches a grid's tiles once and then takes them from its cache. A tile is small and carries no
// metadata, so its link may live up to 7 hours where an original's lives 15 minutes (decided on
// 2026-11-22; docs/search.md, "Serving").
const (
	tileWindow = 6 * time.Hour
	tileTTL    = 7 * time.Hour
)

// TileCacheControl is stored on every tile object and asked of S3 in its URL as well
// (response-cache-control), since an S3 service may honour one and not the other. A tile's key is
// never reused, so it never changes under its URL.
const TileCacheControl = "private, max-age=31536000, immutable"

// PresignGetTile returns a tile's URL for a browser, signed for S3_PUBLIC_ENDPOINT like PresignGet,
// but the same for every request within a 6-hour window (tileWindow) and valid for 7 hours from its
// start (tileTTL).
func (c *Client) PresignGetTile(ctx context.Context, key string) (string, error) {
	req, err := c.tilePresigner.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket:               aws.String(c.bucket),
		Key:                  aws.String(key),
		ResponseCacheControl: aws.String(TileCacheControl),
	}, s3.WithPresignExpires(tileTTL))
	if err != nil {
		return "", fmt.Errorf("presign tile %s: %w", key, err)
	}
	return req.URL, nil
}

// newWindowedPresignClient is s3.NewPresignClient with a signer that signs at the start of the
// window the request falls in. The signing time is the only part of a presigned URL that changes
// between two requests for one key.
func newWindowedPresignClient(client *s3.Client, window time.Duration) *s3.PresignClient {
	return s3.NewPresignClient(client, func(o *s3.PresignOptions) {
		o.Presigner = windowedPresigner{inner: newV4(), window: window}
	})
}

// newV4 is the SDK's own default signer for S3 (newDefaultV4Signer): S3 keys are escaped once.
func newV4() *v4.Signer {
	return v4.NewSigner(func(so *v4.SignerOptions) { so.DisableURIPathEscaping = true })
}

// windowedPresigner signs at signingTime rounded down to a multiple of window (in UTC, so windows
// start at 00:00, 06:00, 12:00 and 18:00 for 6 hours).
type windowedPresigner struct {
	inner  s3.HTTPPresignerV4
	window time.Duration
}

func (p windowedPresigner) PresignHTTP(
	ctx context.Context, credentials aws.Credentials, r *http.Request,
	payloadHash string, service string, region string, signingTime time.Time,
	optFns ...func(*v4.SignerOptions),
) (string, http.Header, error) {
	return p.inner.PresignHTTP(ctx, credentials, r, payloadHash, service, region,
		windowStart(signingTime, p.window), optFns...)
}

// windowStart is t rounded down to a multiple of window since the zero time, in UTC.
func windowStart(t time.Time, window time.Duration) time.Time {
	return t.UTC().Truncate(window)
}

// ReadHead returns the object's first n bytes (fewer when the object is shorter) with one ranged
// GET, so re-reading a photo's EXIF never downloads the whole file.
func (c *Client) ReadHead(ctx context.Context, key string, n int64) ([]byte, error) {
	if n <= 0 {
		return nil, fmt.Errorf("read head of %s: n must be positive, got %d", key, n)
	}
	out, err := c.s3.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(c.bucket),
		Key:    aws.String(key),
		Range:  aws.String(fmt.Sprintf("bytes=0-%d", n-1)),
	})
	if err != nil {
		return nil, fmt.Errorf("get %s: %w", key, err)
	}
	defer out.Body.Close()
	b, err := io.ReadAll(io.LimitReader(out.Body, n))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", key, err)
	}
	return b, nil
}

// ErrNoObject is returned, wrapped, for a key the bucket holds no object under.
var ErrNoObject = errors.New("no such object")

// ObjectSize returns the size in bytes of the object under key, from one HEAD request. A key the
// bucket holds no object under gives ErrNoObject. A HEAD answer has no body, so a missing bucket
// looks the same: the subcommands check the bucket when they start (Ping).
func (c *Client) ObjectSize(ctx context.Context, key string) (int64, error) {
	out, err := c.s3.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(c.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		var resp *awshttp.ResponseError
		if errors.As(err, &resp) && resp.HTTPStatusCode() == http.StatusNotFound {
			return 0, fmt.Errorf("head %s: %w", key, ErrNoObject)
		}
		return 0, fmt.Errorf("head %s: %w", key, err)
	}
	if out.ContentLength == nil || *out.ContentLength < 0 {
		return 0, fmt.Errorf("head %s: the answer has no content length", key)
	}
	return *out.ContentLength, nil
}

func (c *Client) Delete(ctx context.Context, key string) error {
	_, err := c.s3.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(c.bucket),
		Key:    aws.String(key),
	})
	return err
}

func (c *Client) Ping(ctx context.Context) error {
	_, err := c.s3.HeadBucket(ctx, &s3.HeadBucketInput{
		Bucket: aws.String(c.bucket),
	})
	if err != nil {
		return fmt.Errorf("bucket %s not accessible: %w", c.bucket, err)
	}
	return nil
}
