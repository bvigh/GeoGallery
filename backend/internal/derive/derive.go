// Package derive makes an item's smaller copies (#98; docs/search.md, "Step 0"): a WebP tile for
// grids and a 2048-px progressive JPEG preview, both without metadata. vipsthumbnail and ffmpeg do
// the work as commands, so the backend stays CGO_ENABLED=0, as it already is for ffprobe.
//
// A photo's preview is made from the original, and its tile from the preview, so a large original
// (a 72-MP JPEG, a 48-MP HEIC) is decoded once. A video's come from its first keyframe, read
// through a URL in ranges, so a 6 GB 360° video is never downloaded whole. A 360° item's tile is a
// perspective view at its default view (ffmpeg's v360); its preview stays equirectangular.
//
// Every command reads only what ingest accepts: vipsthumbnail only an image ingest.IsImage
// recognises, with libvips' untrusted loaders blocked, and ffmpeg only the demuxers in its
// -format_whitelist. A URL never reaches an error or a log: the commands' output is redacted.
package derive

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/bvigh/geogallery/internal/ingest"
)

// The kinds of derivative (media_derivative.kind).
const (
	KindTile    = "tile"
	KindPreview = "preview"
)

// The derivatives' sizes and qualities.
const (
	// A tile has at most TileShortSide pixels on its short side and TileLongSide on its long one, so
	// five grid columns on a 2× laptop screen stay sharp and a panorama does not run to megapixels.
	TileShortSide = 480
	TileLongSide  = 1440
	tileQuality   = 78
	// A 360° item's tile is a 4:3 perspective view, its default view's FOV across the short side.
	SphereTileWidth  = 640
	SphereTileHeight = 480
	// A preview has at most PreviewLongSide pixels on its long side.
	PreviewLongSide = 2048
	previewQuality  = 80
)

// The 360° viewers' default and limits for a view's FOV (frontend/src/components/viewer/sphereMath.ts:
// DEFAULT_FOV, MIN_FOV, MAX_FOV), in degrees across the shorter side.
const (
	defaultFov = 75
	minFov     = 30
	maxFov     = 110
)

// ErrUnsupported marks an original derive does not read (no image ingest.IsImage knows, a video
// without a picture, or more pixels than derive decodes): a retry cannot help.
var ErrUnsupported = errors.New("not an image derive reads")

// View is a 360° item's stored default view, as media.initial_yaw, initial_pitch and initial_fov
// hold it: yaw and pitch in radians as the three.js viewers turn the camera, the FOV in degrees
// across the shorter side. nil is the viewers' default.
type View struct {
	Yaw, Pitch, Fov *float64
}

// Input is one item to make derivatives of.
type Input struct {
	MediaType string // photo, photo_360, video or video_360
	// File is a photo's original on local disk.
	File string
	// URL reads a video's original in ranges, presigned for S3_ENDPOINT. It must never be logged.
	URL  string
	View View
}

// Image is one derivative, written under the directory Make was given.
type Image struct {
	Path          string
	Width, Height int
	Size          int64
	ContentType   string
	Ext           string // the key's extension, with its dot
}

// Result is what Make made.
type Result struct {
	Tile, Preview Image
	// DurationS is a video's duration from ffprobe, nil for a photo or when it is unknown.
	DurationS *float64
}

// The most pixels derive decodes. A JPEG decodes at a fraction of its size and a plain PNG a row at a
// time, but a progressive JPEG, an interlaced PNG and a HEIF are decoded whole: a 12000×12000
// progressive JPEG of 845 KB took 506 MB. Anything larger is refused before it is decoded, as
// ErrUnsupported, so a file of a few KB cannot take the server's memory. The largest originals of
// one real library are 72-MP JPEGs and 48-MP HEICs; a video frame of 16K is 133 MP.
const (
	maxPixels            = 300_000_000
	maxWholeDecodePixels = 100_000_000
)

// Maker makes derivatives. The zero value is not usable: use New.
type Maker struct {
	// probe reads a video's container (ingest.ProbeURL).
	probe func(ctx context.Context, url string) (ingest.VideoProbeResult, error)
	// run runs a command (runCommand); a test can replace it.
	run func(ctx context.Context, name string, args ...string) error
	// output runs a command and returns what it wrote (runOutput).
	output func(ctx context.Context, name string, args ...string) ([]byte, error)
}

// New returns a Maker that runs the real commands.
func New() *Maker {
	return &Maker{probe: ingest.ProbeURL, run: runCommand, output: runOutput}
}

// The commands derive runs.
var tools = []string{"vipsthumbnail", "vipsheader", "ffmpeg", "ffprobe"}

// CheckTools reports which of the commands derive needs are not on PATH, as one error, or nil.
func CheckTools() error {
	var missing []string
	for _, t := range tools {
		if _, err := exec.LookPath(t); err != nil {
			missing = append(missing, t)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("not found on PATH: %v", missing)
	}
	return nil
}

// Make writes in's tile and preview into dir, which the caller creates and removes.
func (m *Maker) Make(ctx context.Context, in Input, dir string) (Result, error) {
	switch in.MediaType {
	case "photo", "photo_360":
		return m.photo(ctx, in, dir)
	case "video", "video_360":
		return m.video(ctx, in, dir)
	}
	return Result{}, fmt.Errorf("%w: media type %q", ErrUnsupported, in.MediaType)
}

func (m *Maker) photo(ctx context.Context, in Input, dir string) (Result, error) {
	if err := checkImage(in.File); err != nil {
		return Result{}, err
	}
	if err := m.checkPixels(ctx, in.File); err != nil {
		return Result{}, err
	}
	preview, err := m.preview(ctx, in.File, dir)
	if err != nil {
		return Result{}, err
	}
	var tile Image
	if in.MediaType == "photo_360" {
		// The preview is the equirectangular image at 2048×1024: 512 px per 90°, about what a
		// 640×480 view at the default FOV shows.
		tile, err = m.sphereTileFrom(ctx, preview.Path, "image2", in.View, dir)
	} else {
		tile, err = m.flatTile(ctx, preview, dir)
	}
	if err != nil {
		return Result{}, err
	}
	return Result{Tile: tile, Preview: preview}, nil
}

func (m *Maker) video(ctx context.Context, in Input, dir string) (Result, error) {
	probe, err := m.probe(ctx, in.URL)
	if err != nil {
		return Result{}, fmt.Errorf("probe video: %w", err)
	}
	// Ingest stores any file with a video's extension, an audio-only one too.
	if probe.CodecName == "" {
		return Result{}, fmt.Errorf("%w: no video stream", ErrUnsupported)
	}
	if px := int64(probe.WidthPx) * int64(probe.HeightPx); px > maxWholeDecodePixels {
		return Result{}, fmt.Errorf("%w: %d×%d pixels, more than %d million", ErrUnsupported,
			probe.WidthPx, probe.HeightPx, maxWholeDecodePixels/1_000_000)
	}
	frame := filepath.Join(dir, "frame.png")
	sphere := filepath.Join(dir, "sphere.png")
	is360 := in.MediaType == "video_360"
	// ffmpeg hands its frames to vipsthumbnail as PNG, quickly compressed: libvips counts its PPM
	// loader among the untrusted ones commandEnv blocks.
	png := []string{"-frames:v", "1", "-map_metadata", "-1", "-f", "image2", "-update", "1", "-c:v", "png", "-compression_level", "1"}
	var outputs []string
	if is360 {
		// One decode gives both the equirectangular frame (the preview) and the view (the tile): an
		// 8K frame takes seconds and some 400 MB to decode. The frame is first shrunk to the
		// preview's 2048 px across, as a 360° photo's view is made from its preview: v360 samples
		// without a prefilter, and from 5760 px across a view would shimmer.
		outputs = append([]string{
			"-filter_complex", "[0:v:0]scale='min(" + fmt.Sprint(PreviewLongSide) + ",iw)':-2:flags=area,split=2[frame][view];[view]" + v360Filter(in.View) + "[tile]",
			"-map", "[frame]"}, png...)
		outputs = append(outputs, frame, "-map", "[tile]")
		outputs = append(outputs, png...)
		outputs = append(outputs, sphere)
	} else {
		// Pixels that are not square (a DV camcorder's 720×576 at 16:9) are made square, at the
		// shape the video is shown at.
		outputs = append([]string{"-map", "0:v:0", "-vf", "scale=round(iw*sar):ih,setsar=1"}, png...)
		outputs = append(outputs, frame)
	}
	input := []string{"-v", "error", "-nostdin", "-y", "-threads", "2", "-format_whitelist", ingest.VideoDemuxers}
	// The first keyframe, which needs no other frame decoded. ffmpeg turns it as the container's
	// display matrix says, so a phone's portrait video stays portrait.
	keyframe := append(append(append([]string{}, input...), "-skip_frame", "nokey", "-i", in.URL), outputs...)
	if err := m.run(ctx, "ffmpeg", keyframe...); err != nil {
		return Result{}, fmt.Errorf("first keyframe: %w", err)
	}
	// A video cut without re-encoding can start after its only keyframe: ffmpeg then shows nothing
	// before the cut, writes no frame and still succeeds. Its first frame is decoded whole instead.
	if !exists(frame) || (is360 && !exists(sphere)) {
		first := append(append(append([]string{}, input...), "-i", in.URL), outputs...)
		if err := m.run(ctx, "ffmpeg", first...); err != nil {
			return Result{}, fmt.Errorf("first frame: %w", err)
		}
		if !exists(frame) || (is360 && !exists(sphere)) {
			return Result{}, errors.New("first frame: ffmpeg wrote none")
		}
	}
	preview, err := m.preview(ctx, frame, dir)
	if err != nil {
		return Result{}, err
	}
	var tile Image
	if is360 {
		tile, err = m.webp(ctx, sphere, fmt.Sprintf("%dx%d>", SphereTileWidth, SphereTileHeight), dir)
	} else {
		tile, err = m.flatTile(ctx, preview, dir)
	}
	if err != nil {
		return Result{}, err
	}
	return Result{Tile: tile, Preview: preview, DurationS: probe.DurationS}, nil
}

// preview writes src at PreviewLongSide pixels on its long side at most, as a progressive JPEG in
// sRGB without metadata. vipsthumbnail turns a photo as its EXIF orientation says, decodes a JPEG
// or a HEIC at a reduced size where it can, and flattens transparency onto white.
func (m *Maker) preview(ctx context.Context, src, dir string) (Image, error) {
	out := filepath.Join(dir, "preview.jpg")
	size := fmt.Sprintf("%dx%d>", PreviewLongSide, PreviewLongSide)
	if err := m.run(ctx, "vipsthumbnail", src, "--size", size, "--export-profile", "srgb",
		"-o", fmt.Sprintf("%s[Q=%d,interlace,keep=none,background=255]", out, previewQuality)); err != nil {
		return Image{}, fmt.Errorf("preview: %w", err)
	}
	return readImage(out, "image/jpeg", ".jpg")
}

// flatTile writes a flat item's tile from its preview: TileShortSide pixels on the short side at
// most, and TileLongSide on the long one, so a panorama is limited by its length.
func (m *Maker) flatTile(ctx context.Context, preview Image, dir string) (Image, error) {
	box := fmt.Sprintf("%dx%d>", TileLongSide, TileShortSide)
	if preview.Height > preview.Width {
		box = fmt.Sprintf("%dx%d>", TileShortSide, TileLongSide)
	}
	return m.webp(ctx, preview.Path, box, dir)
}

// sphereTileFrom writes a 360° item's tile from an equirectangular image src, read by the ffmpeg
// demuxer format.
func (m *Maker) sphereTileFrom(ctx context.Context, src, format string, view View, dir string) (Image, error) {
	sphere := filepath.Join(dir, "sphere.png")
	if err := m.run(ctx, "ffmpeg",
		"-v", "error", "-nostdin", "-y", "-threads", "2",
		"-format_whitelist", format, "-f", format, "-i", src,
		"-vf", v360Filter(view),
		"-frames:v", "1", "-map_metadata", "-1", "-f", "image2", "-update", "1", "-c:v", "png", "-compression_level", "1", sphere,
	); err != nil {
		return Image{}, fmt.Errorf("360° view: %w", err)
	}
	return m.webp(ctx, sphere, fmt.Sprintf("%dx%d>", SphereTileWidth, SphereTileHeight), dir)
}

// webp writes src fitted into box (vipsthumbnail's --size) as the tile: WebP without metadata.
func (m *Maker) webp(ctx context.Context, src, box, dir string) (Image, error) {
	out := filepath.Join(dir, "tile.webp")
	if err := m.run(ctx, "vipsthumbnail", src, "--size", box, "--export-profile", "srgb",
		"-o", fmt.Sprintf("%s[Q=%d,keep=none]", out, tileQuality)); err != nil {
		return Image{}, fmt.Errorf("tile: %w", err)
	}
	return readImage(out, "image/webp", ".webp")
}

// SphereView is a stored 360° view as ffmpeg's v360 takes it, in degrees: Yaw to the right of the
// equirectangular image's centre, Pitch up, and the 4:3 tile's horizontal and vertical FOV.
type SphereView struct {
	Yaw, Pitch, HFov, VFov float64
}

// sphereViewOf converts a stored view. The viewers put the equirectangular image on the inside of a
// three.js sphere (geometry.scale(-1, 1, 1)) and turn the camera, which starts looking down -z: at
// three quarters of the image's width, 90° right of its centre. A positive yaw turns the camera to
// the left and a positive pitch up, Euler order YXZ, as v360's default rotation order (ypr) does.
func sphereViewOf(v View) SphereView {
	yaw := finiteOr(v.Yaw, 0) * 180 / math.Pi
	pitch := math.Max(-90, math.Min(90, finiteOr(v.Pitch, 0)*180/math.Pi))
	fov := math.Max(minFov, math.Min(maxFov, finiteOr(v.Fov, defaultFov)))
	// The tile is landscape, so the FOV across its short side is the vertical one.
	vFov := fov
	hFov := 2 * math.Atan(math.Tan(vFov*math.Pi/360)*SphereTileWidth/SphereTileHeight) * 180 / math.Pi
	return SphereView{Yaw: wrapDegrees(90 - yaw), Pitch: pitch, HFov: hFov, VFov: vFov}
}

func finiteOr(v *float64, fallback float64) float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) {
		return fallback
	}
	return *v
}

// wrapDegrees returns d in (-180, 180].
func wrapDegrees(d float64) float64 {
	d = math.Mod(d, 360)
	switch {
	case d > 180:
		d -= 360
	case d <= -180:
		d += 360
	}
	return d
}

// v360Filter is ffmpeg's v360 for a stored view, at the tile's size.
func v360Filter(v View) string {
	s := sphereViewOf(v)
	return fmt.Sprintf("v360=input=e:output=flat:yaw=%.4f:pitch=%.4f:roll=0:h_fov=%.4f:v_fov=%.4f:w=%d:h=%d:interp=cubic",
		s.Yaw, s.Pitch, s.HFov, s.VFov, SphereTileWidth, SphereTileHeight)
}

// exists reports whether a command wrote path.
func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// checkPixels refuses a photo with more pixels than derive decodes (maxPixels, maxWholeDecodePixels),
// reading only its header.
func (m *Maker) checkPixels(ctx context.Context, path string) error {
	out, err := m.output(ctx, "vipsheader", "-a", path)
	if err != nil {
		return fmt.Errorf("read header: %w", err)
	}
	h := parseHeader(out)
	if h.width <= 0 || h.height <= 0 {
		return fmt.Errorf("read header: no size in it")
	}
	limit := int64(maxPixels)
	if h.wholeDecode() {
		limit = maxWholeDecodePixels
	}
	if px := int64(h.width) * int64(h.height); px > limit {
		return fmt.Errorf("%w: %d×%d pixels, more than %d million for %s", ErrUnsupported,
			h.width, h.height, limit/1_000_000, h.kind())
	}
	return nil
}

// imageHeader is what vipsheader -a says of a file, as far as checkPixels needs it.
type imageHeader struct {
	width, height int
	loader        string // vips-loader, e.g. jpegload
	interlaced    bool   // a progressive JPEG or an interlaced PNG
}

// parseHeader reads vipsheader -a's "name: value" lines.
func parseHeader(out []byte) imageHeader {
	var h imageHeader
	for _, line := range strings.Split(string(out), "\n") {
		name, value, ok := strings.Cut(line, ": ")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		switch name {
		case "width":
			h.width, _ = strconv.Atoi(value)
		case "height":
			h.height, _ = strconv.Atoi(value)
		case "vips-loader":
			h.loader = value
		case "interlaced":
			h.interlaced = value == "1"
		}
	}
	return h
}

// wholeDecode reports whether libvips decodes the file whole to make a smaller copy.
func (h imageHeader) wholeDecode() bool {
	return h.interlaced || h.loader == "heifload"
}

func (h imageHeader) kind() string {
	switch {
	case h.interlaced:
		return "an interlaced image"
	case h.loader == "heifload":
		return "a HEIF"
	}
	return "an image"
}

// checkImage refuses a file ingest would not read as an image, whatever its name says, so
// vipsthumbnail never picks a loader for anything else.
func checkImage(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if !ingest.IsImage(f) {
		return ErrUnsupported
	}
	return nil
}

// readImage measures a derivative just written.
func readImage(path, contentType, ext string) (Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return Image{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return Image{}, err
	}
	w, h, err := imageSize(f, contentType)
	if err != nil {
		return Image{}, fmt.Errorf("measure %s: %w", filepath.Base(path), err)
	}
	return Image{Path: path, Width: w, Height: h, Size: fi.Size(), ContentType: contentType, Ext: ext}, nil
}
