package derive

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// commandTimeout bounds one command. The slowest measured was 4.2 s (a 48-MP HEIC without a big
// enough embedded thumbnail); an 8K keyframe read over the network takes longer.
var commandTimeout = 5 * time.Minute

// commandEnv is added to every command's environment: libvips' untrusted loaders (ImageMagick,
// PDF, FITS, MATLAB, OpenSlide…) are blocked, and both tools take two threads, so a night-long
// backfill leaves the server's other cores to the app.
var commandEnv = []string{"VIPS_BLOCK_UNTRUSTED=1", "VIPS_CONCURRENCY=2"}

// stderrLimit is how much of a command's error output an error keeps: its end, which says why.
const stderrLimit = 2048

// runCommand runs name with args at a lower priority (nice, where it exists), and returns an error
// with the end of its error output, URLs redacted.
func runCommand(ctx context.Context, name string, args ...string) error {
	return execute(ctx, io.Discard, name, args...)
}

// outputLimit bounds what runOutput keeps of a command's output: vipsheader -a prints a line per
// field, and names binary fields by their length only.
const outputLimit = 256 << 10

// runOutput is runCommand returning what the command wrote, at most outputLimit bytes of it.
func runOutput(ctx context.Context, name string, args ...string) ([]byte, error) {
	out := &headBuffer{limit: outputLimit}
	err := execute(ctx, out, name, args...)
	return out.buf, err
}

func execute(ctx context.Context, stdout io.Writer, name string, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	tool := name
	if nice, err := exec.LookPath("nice"); err == nil {
		args = append([]string{"-n", "10", name}, args...)
		name = nice
	}
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), commandEnv...)
	cmd.Stdout = stdout
	stderr := &tailBuffer{limit: stderrLimit}
	cmd.Stderr = stderr
	cmd.WaitDelay = 5 * time.Second
	if err := cmd.Run(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("%s: timed out after %s", tool, commandTimeout)
		}
		return fmt.Errorf("%s: %w: %s", tool, err, Redact(strings.TrimSpace(stderr.String())))
	}
	return nil
}

// headBuffer keeps the first limit bytes written to it.
type headBuffer struct {
	limit int
	buf   []byte
}

func (h *headBuffer) Write(p []byte) (int, error) {
	if room := h.limit - len(h.buf); room > 0 {
		h.buf = append(h.buf, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

// tailBuffer keeps the last limit bytes written to it.
type tailBuffer struct {
	limit int
	buf   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.buf = append(t.buf, p...)
	if over := len(t.buf) - t.limit; over > 0 {
		t.buf = t.buf[over:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string { return string(t.buf) }

// urlPattern matches anything that looks like a URL. A presigned one is a credential for 15 minutes.
var urlPattern = regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://\S+`)

// Redact replaces every URL in s, so a command's output can be logged and stored.
func Redact(s string) string {
	return urlPattern.ReplaceAllString(s, "<url>")
}

// imageSize reads the pixel size of a JPEG or WebP written by vipsthumbnail.
func imageSize(r io.Reader, contentType string) (int, int, error) {
	if contentType == "image/jpeg" {
		c, err := jpeg.DecodeConfig(r)
		if err != nil {
			return 0, 0, err
		}
		return c.Width, c.Height, nil
	}
	head := make([]byte, 30)
	if _, err := io.ReadFull(r, head); err != nil {
		return 0, 0, fmt.Errorf("webp header: %w", err)
	}
	return webpSize(head)
}

var errNotWebP = errors.New("not a WebP header")

// webpSize reads a WebP's canvas size from its first 30 bytes: a lossy (VP8), lossless (VP8L) or
// extended (VP8X) file.
func webpSize(b []byte) (int, int, error) {
	if len(b) < 30 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WEBP" {
		return 0, 0, errNotWebP
	}
	var w, h int
	switch string(b[12:16]) {
	case "VP8 ":
		// The frame tag (3 bytes), the start code, then 14-bit width and height.
		if !bytes.Equal(b[23:26], []byte{0x9d, 0x01, 0x2a}) {
			return 0, 0, errNotWebP
		}
		w = int(uint16(b[26])|uint16(b[27])<<8) & 0x3fff
		h = int(uint16(b[28])|uint16(b[29])<<8) & 0x3fff
	case "VP8L":
		// The signature, then 14-bit width-1 and height-1.
		if b[20] != 0x2f {
			return 0, 0, errNotWebP
		}
		bits := uint32(b[21]) | uint32(b[22])<<8 | uint32(b[23])<<16 | uint32(b[24])<<24
		w = int(bits&0x3fff) + 1
		h = int(bits>>14&0x3fff) + 1
	case "VP8X":
		// Flags and reserved bytes, then 24-bit canvas width-1 and height-1.
		w = (int(b[24]) | int(b[25])<<8 | int(b[26])<<16) + 1
		h = (int(b[27]) | int(b[28])<<8 | int(b[29])<<16) + 1
	default:
		return 0, 0, errNotWebP
	}
	if w <= 0 || h <= 0 {
		return 0, 0, errNotWebP
	}
	return w, h, nil
}
