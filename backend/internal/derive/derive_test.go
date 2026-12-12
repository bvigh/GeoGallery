package derive

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bvigh/geogallery/internal/ingest"
	"github.com/bvigh/geogallery/internal/ingest/exiftest"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func ptr[T any](v T) *T { return &v }

func TestWebpSize(t *testing.T) {
	riff := func(chunk string, body []byte) []byte {
		b := append([]byte("RIFF\x00\x00\x00\x00WEBP"+chunk+"\x00\x00\x00\x00"), body...)
		for len(b) < 30 {
			b = append(b, 0)
		}
		return b
	}
	// A lossy frame: tag, start code, 14-bit width and height (the top bits are the scale).
	vp8 := riff("VP8 ", []byte{0xd0, 0x4b, 0x00, 0x9d, 0x01, 0x2a, 0xd0, 0x02 | 0x40, 0xe0, 0x01})
	// Lossless: the signature, then (width-1) | (height-1)<<14.
	bits := uint32(719) | uint32(479)<<14
	vp8l := riff("VP8L", []byte{0x2f, byte(bits), byte(bits >> 8), byte(bits >> 16), byte(bits >> 24)})
	// Extended: flags and reserved bytes, then 24-bit canvas width-1 and height-1.
	vp8x := riff("VP8X", []byte{0x10, 0, 0, 0, 0xcf, 0x02, 0, 0xdf, 0x01, 0})

	tests := []struct {
		name string
		head []byte
		w, h int
		err  bool
	}{
		{"lossy", vp8, 720, 480, false},
		{"lossless", vp8l, 720, 480, false},
		{"extended", vp8x, 720, 480, false},
		{"lossy without its start code", riff("VP8 ", []byte{0, 0, 0, 1, 2, 3, 0xd0, 0x02, 0xe0, 0x01}), 0, 0, true},
		{"lossless without its signature", riff("VP8L", []byte{0x00, 1, 2, 3, 4}), 0, 0, true},
		{"another chunk", riff("ALPH", nil), 0, 0, true},
		{"not RIFF", append([]byte("JUNK"), vp8[4:]...), 0, 0, true},
		{"short", vp8[:20], 0, 0, true},
		{"a lossy frame of no pixels", riff("VP8 ", []byte{0, 0, 0, 0x9d, 0x01, 0x2a, 0, 0, 0, 0}), 0, 0, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w, h, err := webpSize(tt.head)
			if tt.err {
				assert.Error(t, err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, [2]int{tt.w, tt.h}, [2]int{w, h})
		})
	}
}

func TestSphereViewOf(t *testing.T) {
	// The 4:3 tile's horizontal FOV for a vertical one.
	hFov := func(v float64) float64 { return 2 * math.Atan(math.Tan(v*math.Pi/360)*4/3) * 180 / math.Pi }
	tests := []struct {
		name string
		view View
		want SphereView
	}{
		// The viewers' camera starts looking 90° right of the image's centre.
		{"the default view", View{}, SphereView{Yaw: 90, Pitch: 0, HFov: hFov(75), VFov: 75}},
		{"turned left by a quarter", View{Yaw: ptr(math.Pi / 2)}, SphereView{Yaw: 0, HFov: hFov(75), VFov: 75}},
		{"turned right by a quarter", View{Yaw: ptr(-math.Pi / 2)}, SphereView{Yaw: 180, HFov: hFov(75), VFov: 75}},
		{"turned left by 135°", View{Yaw: ptr(3 * math.Pi / 4)}, SphereView{Yaw: -45, HFov: hFov(75), VFov: 75}},
		{"turned left by three quarters: a quarter right", View{Yaw: ptr(3 * math.Pi / 2)}, SphereView{Yaw: 180, HFov: hFov(75), VFov: 75}},
		{"more than a turn", View{Yaw: ptr(-2*math.Pi - math.Pi/2)}, SphereView{Yaw: 180, HFov: hFov(75), VFov: 75}},
		{"looking up", View{Pitch: ptr(math.Pi / 6)}, SphereView{Yaw: 90, Pitch: 30, HFov: hFov(75), VFov: 75}},
		{"past straight down", View{Pitch: ptr(-2.0)}, SphereView{Yaw: 90, Pitch: -90, HFov: hFov(75), VFov: 75}},
		{"a narrow view", View{Fov: ptr(40.0)}, SphereView{Yaw: 90, HFov: hFov(40), VFov: 40}},
		{"narrower than the viewers allow", View{Fov: ptr(5.0)}, SphereView{Yaw: 90, HFov: hFov(30), VFov: 30}},
		{"wider than the viewers allow", View{Fov: ptr(170.0)}, SphereView{Yaw: 90, HFov: hFov(110), VFov: 110}},
		{"values a client broke", View{Yaw: ptr(math.NaN()), Pitch: ptr(math.Inf(1)), Fov: ptr(math.NaN())},
			SphereView{Yaw: 90, HFov: hFov(75), VFov: 75}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := sphereViewOf(tt.view)
			assert.InDelta(t, tt.want.Yaw, got.Yaw, 1e-9, "yaw")
			assert.InDelta(t, tt.want.Pitch, got.Pitch, 1e-9, "pitch")
			assert.InDelta(t, tt.want.HFov, got.HFov, 1e-9, "h_fov")
			assert.InDelta(t, tt.want.VFov, got.VFov, 1e-9, "v_fov")
		})
	}
}

func TestRedact(t *testing.T) {
	in := "Error opening input file http://minio:9000/geogallery/media/u/abc.mp4?X-Amz-Signature=deadbeef.\n" +
		"[https @ 0x55] HTTP error 403 Forbidden for HTTPS://host/x?y=z, and file:///etc/passwd too"
	got := Redact(in)
	assert.NotContains(t, got, "X-Amz")
	assert.NotContains(t, got, "minio")
	assert.NotContains(t, got, "host/x")
	assert.NotContains(t, got, "/etc/passwd")
	assert.Contains(t, got, "Error opening input file <url>")
	assert.Contains(t, got, "HTTP error 403 Forbidden")
}

func TestTailBuffer(t *testing.T) {
	b := &tailBuffer{limit: 5}
	fmt.Fprint(b, "abc")
	fmt.Fprint(b, "defgh")
	assert.Equal(t, "defgh", b.String())
}

// The tests below run the real commands, which CI installs (libvips-tools, ffmpeg).

func requireTools(t *testing.T) {
	t.Helper()
	if err := CheckTools(); err != nil {
		t.Skipf("derive: %v", err)
	}
}

// halves is a w×h JPEG whose left half is red and right half blue, with tags.
func halves(t *testing.T, w, h int, tags exiftest.Photo) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			c := color.RGBA{220, 20, 20, 255}
			if x >= w/2 {
				c = color.RGBA{20, 20, 220, 255}
			}
			img.Set(x, y, c)
		}
	}
	var b bytes.Buffer
	require.NoError(t, jpeg.Encode(&b, img, &jpeg.Options{Quality: 90}))
	return exiftest.WithExif(b.Bytes(), tags)
}

// gradient is a w×h image whose red rises from 0 at the left edge to 255 at the right and whose
// green rises from the top down: where a view looks shows in its centre pixel.
func gradient(w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.Set(x, y, color.RGBA{uint8(255 * x / (w - 1)), uint8(255 * y / (h - 1)), 0, 255})
		}
	}
	return img
}

func writeFile(t *testing.T, dir, name string, b []byte) string {
	t.Helper()
	path := filepath.Join(dir, name)
	require.NoError(t, os.WriteFile(path, b, 0o600))
	return path
}

func encodeJPEG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var b bytes.Buffer
	require.NoError(t, jpeg.Encode(&b, img, &jpeg.Options{Quality: 90}))
	return b.Bytes()
}

// The tags a file must not keep: what the EXIF, XMP and ICC segments and chunks are named.
var metadataMarkers = []string{"Exif", "http://ns.adobe.com/xap", "ICC_PROFILE", "ICCP", "XMP ", "GeoGallery-test-camera"}

func assertNoMetadata(t *testing.T, path string) {
	t.Helper()
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	for _, m := range metadataMarkers {
		assert.NotContains(t, string(b), m, "%s keeps %q", filepath.Base(path), m)
	}
}

func assertImage(t *testing.T, img Image, contentType string, w, h int) {
	t.Helper()
	assert.Equal(t, contentType, img.ContentType)
	assert.Equal(t, [2]int{w, h}, [2]int{img.Width, img.Height}, "%s's size", filepath.Base(img.Path))
	fi, err := os.Stat(img.Path)
	require.NoError(t, err)
	assert.Equal(t, fi.Size(), img.Size)
	assert.Positive(t, img.Size)
}

// pixelAt decodes a JPEG's pixel.
func pixelAt(t *testing.T, path string, x, y int) color.RGBA {
	t.Helper()
	f, err := os.Open(path)
	require.NoError(t, err)
	defer f.Close()
	img, err := jpeg.Decode(f)
	require.NoError(t, err)
	r, g, b, _ := img.At(x, y).RGBA()
	return color.RGBA{uint8(r >> 8), uint8(g >> 8), uint8(b >> 8), 255}
}

// pngCentre decodes a PNG's centre pixel.
func pngCentre(t *testing.T, path string) color.RGBA {
	t.Helper()
	f, err := os.Open(path)
	require.NoError(t, err)
	defer f.Close()
	img, err := png.Decode(f)
	require.NoError(t, err)
	b := img.Bounds()
	r, g, bl, _ := img.At(b.Dx()/2, b.Dy()/2).RGBA()
	return color.RGBA{uint8(r >> 8), uint8(g >> 8), uint8(bl >> 8), 255}
}

func TestMake_Photos(t *testing.T) {
	requireTools(t)
	src := t.TempDir()
	tags := exiftest.Photo{
		Make: "GeoGallery-test-camera", DateTimeOriginal: "2024:05:01 12:00:00",
		GPS: &exiftest.GPS{Lat: 50.06143, Lng: 19.93658},
	}
	panorama := image.NewRGBA(image.Rect(0, 0, 4000, 1000))
	tests := []struct {
		name          string
		file          []byte
		preview, tile [2]int
	}{
		{"a large JPEG", halves(t, 6000, 4000, tags), [2]int{2048, 1365}, [2]int{720, 480}},
		{"a portrait JPEG", halves(t, 3000, 4000, tags), [2]int{1536, 2048}, [2]int{480, 640}},
		// A panorama's tile is limited by its long side.
		{"a panorama", encodeJPEG(t, panorama), [2]int{2048, 512}, [2]int{1440, 360}},
		// Nothing is enlarged.
		{"a small JPEG", halves(t, 320, 200, tags), [2]int{320, 200}, [2]int{320, 200}},
		{"a square JPEG", halves(t, 2000, 2000, tags), [2]int{2000, 2000}, [2]int{480, 480}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			res, err := New().Make(context.Background(), Input{MediaType: "photo", File: writeFile(t, src, "in.jpg", tt.file)}, dir)
			require.NoError(t, err)
			assertImage(t, res.Preview, "image/jpeg", tt.preview[0], tt.preview[1])
			assertImage(t, res.Tile, "image/webp", tt.tile[0], tt.tile[1])
			assert.Equal(t, ".jpg", res.Preview.Ext)
			assert.Equal(t, ".webp", res.Tile.Ext)
			assert.Nil(t, res.DurationS)
			assertNoMetadata(t, res.Preview.Path)
			assertNoMetadata(t, res.Tile.Path)
		})
	}
}

func TestMake_PreviewIsProgressive(t *testing.T) {
	requireTools(t)
	dir := t.TempDir()
	in := writeFile(t, t.TempDir(), "in.jpg", halves(t, 800, 600, exiftest.Photo{}))
	res, err := New().Make(context.Background(), Input{MediaType: "photo", File: in}, dir)
	require.NoError(t, err)
	b, err := os.ReadFile(res.Preview.Path)
	require.NoError(t, err)
	// SOF2 marks a progressive JPEG, SOF0 a baseline one.
	assert.Contains(t, string(b), "\xff\xc2")
	assert.NotContains(t, string(b), "\xff\xc0")
}

func TestMake_AppliesOrientation(t *testing.T) {
	requireTools(t)
	// Orientation 6: the camera was turned a quarter clockwise, so the stored pixels are turned
	// back a quarter. Shown upright, the left (red) half is on top.
	in := writeFile(t, t.TempDir(), "in.jpg", halves(t, 1200, 900, exiftest.Photo{Orientation: 6}))
	dir := t.TempDir()
	res, err := New().Make(context.Background(), Input{MediaType: "photo", File: in}, dir)
	require.NoError(t, err)
	assertImage(t, res.Preview, "image/jpeg", 900, 1200)
	assertImage(t, res.Tile, "image/webp", 480, 640)
	top, bottom := pixelAt(t, res.Preview.Path, 450, 100), pixelAt(t, res.Preview.Path, 450, 1100)
	assert.Greater(t, top.R, top.B, "red on top: %v", top)
	assert.Greater(t, bottom.B, bottom.R, "blue below: %v", bottom)
}

func TestMake_OtherFormats(t *testing.T) {
	requireTools(t)
	src := t.TempDir()
	alpha := image.NewNRGBA(image.Rect(0, 0, 300, 200)) // transparent black
	var pngFile bytes.Buffer
	require.NoError(t, png.Encode(&pngFile, alpha))
	heic, err := os.ReadFile("testdata/photo.heic")
	require.NoError(t, err)

	tests := []struct {
		name, file    string
		body          []byte
		preview, tile [2]int
	}{
		// A browser outside Safari cannot show a HEIC: its preview and tile are what make it viewable.
		{"HEIC", "in.heic", heic, [2]int{640, 480}, [2]int{640, 480}},
		{"PNG with transparency", "in.png", pngFile.Bytes(), [2]int{300, 200}, [2]int{300, 200}},
		// The name says nothing: what the file starts with does.
		{"a JPEG named .png", "in.png", halves(t, 640, 480, exiftest.Photo{}), [2]int{640, 480}, [2]int{640, 480}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			res, err := New().Make(context.Background(), Input{MediaType: "photo", File: writeFile(t, src, tt.file, tt.body)}, dir)
			require.NoError(t, err)
			assertImage(t, res.Preview, "image/jpeg", tt.preview[0], tt.preview[1])
			assertImage(t, res.Tile, "image/webp", tt.tile[0], tt.tile[1])
			assertNoMetadata(t, res.Preview.Path)
			assertNoMetadata(t, res.Tile.Path)
		})
	}

	t.Run("transparency becomes white", func(t *testing.T) {
		dir := t.TempDir()
		res, err := New().Make(context.Background(), Input{MediaType: "photo", File: writeFile(t, src, "a.png", pngFile.Bytes())}, dir)
		require.NoError(t, err)
		p := pixelAt(t, res.Preview.Path, 10, 10)
		assert.Greater(t, p.R, uint8(240))
		assert.Greater(t, p.G, uint8(240))
		assert.Greater(t, p.B, uint8(240))
	})
}

func TestMake_RefusesWhatIsNoImage(t *testing.T) {
	requireTools(t)
	src := t.TempDir()
	for name, body := range map[string]string{
		"text.jpg": "not an image at all",
		// libvips reads SVG, PDF and ImageMagick's formats; ingest stores none of them as photos.
		"vector.jpg":   `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="file:///etc/passwd"/></svg>`,
		"document.png": "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n",
		"empty.heic":   "",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := New().Make(context.Background(), Input{MediaType: "photo", File: writeFile(t, src, name, []byte(body))}, t.TempDir())
			assert.ErrorIs(t, err, ErrUnsupported)
		})
	}
	t.Run("an unknown media type", func(t *testing.T) {
		_, err := New().Make(context.Background(), Input{MediaType: "audio"}, t.TempDir())
		assert.ErrorIs(t, err, ErrUnsupported)
	})
}

func TestMake_Photo360(t *testing.T) {
	requireTools(t)
	in := writeFile(t, t.TempDir(), "sphere.jpg", encodeJPEG(t, gradient(4096, 2048)))
	tests := []struct {
		name string
		view View
		// The red the view's centre should show: 255 × its place across the image.
		red, green float64
	}{
		// The viewers open three quarters of the way across, on the horizon.
		{"the default view", View{}, 255 * 0.75, 127.5},
		{"turned left by a quarter: the image's centre", View{Yaw: ptr(math.Pi / 2)}, 127.5, 127.5},
		{"turned left by 135°", View{Yaw: ptr(3 * math.Pi / 4)}, 255 * 0.375, 127.5},
		// Up is towards the top row, which has no green.
		{"looking up by 45°", View{Yaw: ptr(math.Pi / 2), Pitch: ptr(math.Pi / 4)}, 127.5, 255 * 0.25},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			res, err := New().Make(context.Background(), Input{MediaType: "photo_360", File: in, View: tt.view}, dir)
			require.NoError(t, err)
			// The preview stays equirectangular.
			assertImage(t, res.Preview, "image/jpeg", 2048, 1024)
			assertImage(t, res.Tile, "image/webp", SphereTileWidth, SphereTileHeight)
			c := pngCentre(t, filepath.Join(dir, "sphere.png"))
			assert.InDelta(t, tt.red, float64(c.R), 6, "red at the centre: %v", c)
			assert.InDelta(t, tt.green, float64(c.G), 6, "green at the centre: %v", c)
			assertNoMetadata(t, res.Tile.Path)
		})
	}
}

// serveVideo serves path over HTTP with byte ranges, as S3 does, and records whether anything
// asked for another path.
func serveVideo(t *testing.T, path string) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/bucket/video" {
			http.NotFound(w, r)
			return
		}
		f, err := os.Open(path)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		defer f.Close()
		http.ServeContent(w, r, "video", time.Time{}, f)
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/bucket/video?X-Amz-Signature=secret"
}

// makeVideo writes a video with ffmpeg's test pattern.
func makeVideo(t *testing.T, dir, name string, args ...string) string {
	t.Helper()
	out := filepath.Join(dir, name)
	full := append([]string{"-v", "error", "-y"}, args...)
	full = append(full, out)
	if b, err := exec.Command("ffmpeg", full...).CombinedOutput(); err != nil {
		t.Fatalf("make %s: %v\n%s", name, err, b)
	}
	return out
}

func TestMake_Videos(t *testing.T) {
	requireTools(t)
	src := t.TempDir()
	flat := makeVideo(t, src, "flat.mp4",
		"-f", "lavfi", "-i", "testsrc=size=1280x720:rate=10:duration=3",
		"-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p",
		"-metadata", "location=+50.0614+019.9366/", "-metadata", "comment=GeoGallery-test-camera")
	// A phone held upright records landscape pixels and a display matrix that turns them.
	portrait := makeVideo(t, src, "portrait.mp4", "-display_rotation", "90", "-i", flat, "-c", "copy")
	sphere := makeVideo(t, src, "sphere.mp4",
		"-f", "lavfi", "-i", "testsrc2=size=2048x1024:rate=10:duration=2",
		"-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p")

	// Cut without re-encoding after its only keyframe: ffmpeg shows no frame before the cut, so the
	// first keyframe gives none.
	longGOP := makeVideo(t, src, "long-gop.mp4",
		"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=10:duration=4",
		"-c:v", "libx264", "-g", "1000", "-bf", "2", "-pix_fmt", "yuv420p")
	trimmed := makeVideo(t, src, "trimmed.mp4", "-ss", "2", "-i", longGOP, "-c", "copy")
	// A DV camcorder's 720×576 shown at 16:9.
	anamorphic := makeVideo(t, src, "anamorphic.mp4",
		"-f", "lavfi", "-i", "testsrc2=size=720x576:rate=10:duration=1",
		"-vf", "setsar=64/45", "-c:v", "libx264", "-pix_fmt", "yuv420p")

	tests := []struct {
		name, file, mediaType string
		preview, tile         [2]int
		duration              float64
	}{
		{"a flat video", flat, "video", [2]int{1280, 720}, [2]int{853, 480}, 3},
		{"a portrait video", portrait, "video", [2]int{720, 1280}, [2]int{480, 853}, 3},
		{"a video cut after its only keyframe", trimmed, "video", [2]int{640, 360}, [2]int{640, 360}, 2},
		{"non-square pixels", anamorphic, "video", [2]int{1024, 576}, [2]int{853, 480}, 1},
		// Its preview stays equirectangular; its tile is a view.
		{"a 360° video", sphere, "video_360", [2]int{2048, 1024}, [2]int{SphereTileWidth, SphereTileHeight}, 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			res, err := New().Make(context.Background(), Input{MediaType: tt.mediaType, URL: serveVideo(t, tt.file)}, dir)
			require.NoError(t, err)
			assertImage(t, res.Preview, "image/jpeg", tt.preview[0], tt.preview[1])
			assertImage(t, res.Tile, "image/webp", tt.tile[0], tt.tile[1])
			require.NotNil(t, res.DurationS)
			assert.InDelta(t, tt.duration, *res.DurationS, 0.2)
			assertNoMetadata(t, res.Preview.Path)
			assertNoMetadata(t, res.Tile.Path)
			b, err := os.ReadFile(res.Preview.Path)
			require.NoError(t, err)
			assert.NotContains(t, string(b), "50.0614")
		})
	}
}

// Ingest stores any file with a video's extension: one without a picture has no frame to show.
func TestMake_AudioOnlyIsUnsupported(t *testing.T) {
	requireTools(t)
	audio := makeVideo(t, t.TempDir(), "voice.3gp", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac")
	_, err := New().Make(context.Background(), Input{MediaType: "video", URL: serveVideo(t, audio)}, t.TempDir())
	assert.ErrorIs(t, err, ErrUnsupported)
}

func TestMake_VideoFailuresNameNoURL(t *testing.T) {
	requireTools(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bucket/manifest":
			// A DASH manifest under a video's name: ffmpeg would fetch what it names.
			fmt.Fprint(w, `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet><Representation><BaseURL>file:///etc/passwd</BaseURL></Representation></AdaptationSet></Period></MPD>`)
		case "/bucket/text":
			fmt.Fprint(w, "not a video")
		default:
			http.Error(w, "denied", http.StatusForbidden)
		}
	}))
	t.Cleanup(srv.Close)

	for _, path := range []string{"/bucket/missing", "/bucket/manifest", "/bucket/text"} {
		t.Run(path, func(t *testing.T) {
			url := srv.URL + path + "?X-Amz-Signature=secret"
			// ffprobe refuses first; ffmpeg is asked too, with the probe out of the way.
			m := New()
			m.probe = func(context.Context, string) (ingest.VideoProbeResult, error) {
				return ingest.VideoProbeResult{CodecName: "h264", WidthPx: 640, HeightPx: 360}, nil
			}
			_, err := m.Make(context.Background(), Input{MediaType: "video", URL: url}, t.TempDir())
			require.Error(t, err)
			assert.NotContains(t, err.Error(), "secret")
			assert.NotContains(t, err.Error(), srv.URL)

			_, err = New().Make(context.Background(), Input{MediaType: "video", URL: url}, t.TempDir())
			require.Error(t, err)
			assert.NotContains(t, err.Error(), "secret")
		})
	}
}

func TestMake_CancelledContext(t *testing.T) {
	requireTools(t)
	in := writeFile(t, t.TempDir(), "in.jpg", halves(t, 640, 480, exiftest.Photo{}))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := New().Make(ctx, Input{MediaType: "photo", File: in}, t.TempDir())
	assert.Error(t, err)
}

func TestMake_CommandArguments(t *testing.T) {
	// What every command is given, without running one.
	var calls [][]string
	m := &Maker{
		probe: func(context.Context, string) (ingest.VideoProbeResult, error) {
			return ingest.VideoProbeResult{CodecName: "hevc", WidthPx: 5760, HeightPx: 2880, DurationS: ptr(1.5)}, nil
		},
		run: func(_ context.Context, name string, args ...string) error {
			calls = append(calls, append([]string{name}, args...))
			return errors.New("stop")
		},
	}
	_, err := m.Make(context.Background(), Input{MediaType: "video_360", URL: "http://s3/x?sig"}, t.TempDir())
	require.Error(t, err)
	require.Len(t, calls, 1)
	cmd := strings.Join(calls[0], " ")
	assert.Contains(t, cmd, "-format_whitelist "+ingest.VideoDemuxers)
	assert.Contains(t, cmd, "-skip_frame nokey")
	assert.Equal(t, 2, strings.Count(cmd, "-map_metadata -1"), "both outputs drop the metadata")
	assert.Contains(t, cmd, "v360=input=e:output=flat:yaw=90.0000:pitch=0.0000")
	assert.Contains(t, cmd, "[0:v:0]scale='min(2048,iw)':-2:flags=area,split=2[frame][view];[view]v360=",
		"the view is made from the frame at the preview's size")
}

func TestParseHeader(t *testing.T) {
	out := []byte("photo.jpg: 300x200 uchar, 3 bands, srgb, jpegload\nwidth: 300\nheight: 200\n" +
		"exif-data: 296 bytes of binary data\nvips-loader: jpegload\njpeg-multiscan: 1\ninterlaced: 1\n")
	assert.Equal(t, imageHeader{width: 300, height: 200, loader: "jpegload", interlaced: true}, parseHeader(out))
	assert.Equal(t, imageHeader{width: 640, height: 480, loader: "heifload"},
		parseHeader([]byte("width: 640\nheight: 480\nvips-loader: heifload\n")))
	assert.Equal(t, imageHeader{}, parseHeader([]byte("garbage")))

	for _, tt := range []struct {
		h     imageHeader
		whole bool
	}{
		{imageHeader{loader: "jpegload"}, false},
		{imageHeader{loader: "jpegload", interlaced: true}, true},
		{imageHeader{loader: "pngload"}, false},
		{imageHeader{loader: "pngload", interlaced: true}, true},
		{imageHeader{loader: "heifload"}, true},
		{imageHeader{loader: "webpload"}, false},
		{imageHeader{loader: "tiffload"}, false},
	} {
		assert.Equal(t, tt.whole, tt.h.wholeDecode(), "%+v", tt.h)
	}
}

// pngHeader is a PNG of w×h pixels with nothing after its header: what vipsheader reads, without
// a picture anyone has to encode.
func pngHeader(w, h uint32, interlaced bool) []byte {
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:], w)
	binary.BigEndian.PutUint32(ihdr[4:], h)
	ihdr[8], ihdr[9] = 8, 2 // 8-bit RGB
	if interlaced {
		ihdr[12] = 1
	}
	chunk := func(name string, data []byte) []byte {
		b := binary.BigEndian.AppendUint32(nil, uint32(len(data)))
		b = append(b, name...)
		b = append(b, data...)
		return binary.BigEndian.AppendUint32(b, crc32.ChecksumIEEE(append([]byte(name), data...)))
	}
	// libspng wants an image data chunk before it reads the header; one filter byte is enough.
	var idat bytes.Buffer
	z := zlib.NewWriter(&idat)
	_, _ = z.Write([]byte{0})
	_ = z.Close()
	b := []byte("\x89PNG\r\n\x1a\n")
	b = append(b, chunk("IHDR", ihdr)...)
	b = append(b, chunk("IDAT", idat.Bytes())...)
	return append(b, chunk("IEND", nil)...)
}

// An original with more pixels than derive decodes is refused from its header, before a decode
// could take gigabytes: a few hundred bytes can claim billions of pixels.
func TestMake_RefusesTooManyPixels(t *testing.T) {
	requireTools(t)
	src := t.TempDir()
	tests := []struct {
		name string
		file []byte
	}{
		{"an interlaced PNG over 100 MP", pngHeader(12000, 12000, true)},
		{"a plain PNG over 300 MP", pngHeader(20000, 20000, false)},
		{"a PNG claiming ten billion pixels", pngHeader(100000, 100000, false)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var ran []string
			m := New()
			m.run = func(_ context.Context, name string, _ ...string) error {
				ran = append(ran, name)
				return errors.New("must not run")
			}
			_, err := m.Make(context.Background(), Input{MediaType: "photo", File: writeFile(t, src, "big.png", tt.file)}, t.TempDir())
			assert.ErrorIs(t, err, ErrUnsupported)
			assert.Empty(t, ran, "nothing decoded")
		})
	}
	t.Run("a plain PNG under 300 MP is read", func(t *testing.T) {
		var ran []string
		m := New()
		m.run = func(_ context.Context, name string, _ ...string) error {
			ran = append(ran, name)
			return errors.New("stop")
		}
		_, err := m.Make(context.Background(), Input{MediaType: "photo", File: writeFile(t, src, "ok.png", pngHeader(12000, 12000, false))}, t.TempDir())
		assert.NotErrorIs(t, err, ErrUnsupported)
		assert.Equal(t, []string{"vipsthumbnail"}, ran)
	})
	t.Run("a video frame over 100 MP", func(t *testing.T) {
		m := New()
		m.probe = func(context.Context, string) (ingest.VideoProbeResult, error) {
			return ingest.VideoProbeResult{CodecName: "hevc", WidthPx: 15360, HeightPx: 8640}, nil
		}
		m.run = func(context.Context, string, ...string) error { t.Fatal("must not run"); return nil }
		_, err := m.Make(context.Background(), Input{MediaType: "video_360", URL: "http://s3/x"}, t.TempDir())
		assert.ErrorIs(t, err, ErrUnsupported)
	})
}
