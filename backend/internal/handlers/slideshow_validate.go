package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strconv"

	"github.com/bvigh/geogallery/internal/auth"
)

// The bounds of a saved slideshow (#103, docs/slideshow.md "Step 2"). The CHECKs of migration 19
// hold the same ones for what they cover.
const (
	// maxSlideshowEntries is the most entries a slideshow holds: slideshow_entries.position runs
	// 0-999.
	maxSlideshowEntries = 1000
	// maxSlideshowKeyframes is the most keyframes an entry's camera path has.
	maxSlideshowKeyframes = 32
	// maxSlideshowBodyBytes bounds a PUT: 1,000 entries of 32 keyframes each are about 3.4 MB.
	maxSlideshowBodyBytes = 4 << 20
	// maxNewSlideshowBodyBytes bounds a create's {"name", "trip_id"}.
	maxNewSlideshowBodyBytes = 1 << 14

	minSlideshowPhotoS = 0.5
	maxSlideshowPhotoS = 600
	// minSlideshowClipS is the shortest clip: anything shorter would end before a frame shows.
	minSlideshowClipS = 0.5
	// maxSlideshowMediaS bounds a clip's start and end and a keyframe's time: a day of video.
	maxSlideshowMediaS = 86400

	minFlatZoom, maxFlatZoom   = 1, 16
	minSphereFov, maxSphereFov = 30, 110
)

// slideshowSaveInput is the body of PUT /api/slideshows/{id}: the whole slideshow. Every key is
// required; pointers tell a missing key (or null) from a zero.
type slideshowSaveInput struct {
	Version    *int                   `json:"version"`
	Name       *string                `json:"name"`
	PhotoS     *float64               `json:"photo_s"`
	Transition *string                `json:"transition"`
	AutoMotion *bool                  `json:"auto_motion"`
	VideoSound *bool                  `json:"video_sound"`
	Trail      *bool                  `json:"trail"`
	Entries    *[]slideshowEntryInput `json:"entries"`
}

// slideshowEntryInput is one entry of a PUT body. Only media_id is required. motion is kept raw
// and read by parseCameraPath, which is stricter than encoding/json about a keyframe's keys.
type slideshowEntryInput struct {
	MediaID    *string         `json:"media_id"`
	DurationS  *float64        `json:"duration_s"`
	ClipStartS *float64        `json:"clip_start_s"`
	ClipEndS   *float64        `json:"clip_end_s"`
	Sound      *bool           `json:"sound"`
	Motion     json.RawMessage `json:"motion"`
}

// slideshowSave is a validated slideshowSaveInput.
type slideshowSave struct {
	version    int
	name       string
	photoS     float64
	transition string
	autoMotion bool
	videoSound bool
	trail      bool
	entries    []slideshowEntryValue
}

// slideshowEntryValue is a validated entry: its media ID in canonical form, and nil where the
// entry takes the slideshow's default.
type slideshowEntryValue struct {
	mediaID    string
	durationS  *float64
	clipStartS *float64
	clipEndS   *float64
	sound      *bool
	motion     *cameraPath
}

// flatKeyframe and sphereKeyframe are a camera path's keyframes (docs/slideshow.md, "Camera
// paths"), as frontend/src/types/index.ts names them. t is a fraction of the slide on a photo and
// the video's own time in seconds on a video.
type flatKeyframe struct {
	T    float64 `json:"t"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}

type sphereKeyframe struct {
	T     float64 `json:"t"`
	Yaw   float64 `json:"yaw"`
	Pitch float64 `json:"pitch"`
	Fov   float64 `json:"fov"`
}

// cameraPath is an entry's validated keyframes: flat (a centre and a zoom) or sphere (a direction
// and a field of view), never both.
type cameraPath struct {
	flat   []flatKeyframe
	sphere []sphereKeyframe
}

func (p *cameraPath) isSphere() bool { return p.sphere != nil }

// times returns the keyframes' times in order.
func (p *cameraPath) times() []float64 {
	var ts []float64
	for _, k := range p.flat {
		ts = append(ts, k.T)
	}
	for _, k := range p.sphere {
		ts = append(ts, k.T)
	}
	return ts
}

// json is the path as it is stored: marshalled from the validated keyframes, so the stored JSON
// holds exactly the four keys of its kind, whatever spelling of numbers the client sent.
func (p *cameraPath) json() string {
	var b []byte
	if p.isSphere() {
		b, _ = json.Marshal(p.sphere) // plain float64 fields, finite after validation: never fails
	} else {
		b, _ = json.Marshal(p.flat)
	}
	return string(b)
}

// validateSlideshowSave checks a PUT body without the database: every key, every bound, and each
// entry's own consistency. What depends on an entry's item (slideshowEntryFitsItem) is checked in
// the save's transaction, once the item's type is read.
func validateSlideshowSave(in slideshowSaveInput) (slideshowSave, error) {
	switch {
	case in.Version == nil:
		return slideshowSave{}, errors.New("version is required")
	case in.Name == nil:
		return slideshowSave{}, errors.New("name is required")
	case in.PhotoS == nil:
		return slideshowSave{}, errors.New("photo_s is required")
	case in.Transition == nil:
		return slideshowSave{}, errors.New("transition is required")
	case in.AutoMotion == nil:
		return slideshowSave{}, errors.New("auto_motion is required")
	case in.VideoSound == nil:
		return slideshowSave{}, errors.New("video_sound is required")
	case in.Trail == nil:
		return slideshowSave{}, errors.New("trail is required")
	case in.Entries == nil:
		return slideshowSave{}, errors.New("entries is required")
	}
	if *in.Version < 1 {
		return slideshowSave{}, errors.New("version must be 1 or more")
	}
	name, err := albumName(*in.Name) // the same rule as an album's name
	if err != nil {
		return slideshowSave{}, err
	}
	if !within(*in.PhotoS, minSlideshowPhotoS, maxSlideshowPhotoS) {
		return slideshowSave{}, fmt.Errorf("photo_s must be %v to %v seconds", minSlideshowPhotoS, maxSlideshowPhotoS)
	}
	if t := *in.Transition; t != "cut" && t != "fade" {
		return slideshowSave{}, errors.New("transition must be cut or fade")
	}
	if len(*in.Entries) > maxSlideshowEntries {
		return slideshowSave{}, fmt.Errorf("a slideshow holds at most %s entries", groupThousands(maxSlideshowEntries))
	}
	s := slideshowSave{
		version: *in.Version, name: name, photoS: *in.PhotoS, transition: *in.Transition,
		autoMotion: *in.AutoMotion, videoSound: *in.VideoSound, trail: *in.Trail,
		entries: make([]slideshowEntryValue, 0, len(*in.Entries)),
	}
	for i, e := range *in.Entries {
		v, err := validateSlideshowEntry(i+1, e)
		if err != nil {
			return slideshowSave{}, err
		}
		s.entries = append(s.entries, v)
	}
	return s, nil
}

// validateSlideshowEntry checks entry n (1-based, as the reasons name it).
func validateSlideshowEntry(n int, in slideshowEntryInput) (slideshowEntryValue, error) {
	if in.MediaID == nil {
		return slideshowEntryValue{}, fmt.Errorf("invalid media_id in entry %d", n)
	}
	id, ok := auth.CanonicalUUID(*in.MediaID)
	if !ok {
		return slideshowEntryValue{}, fmt.Errorf("invalid media_id in entry %d", n)
	}
	v := slideshowEntryValue{mediaID: id, durationS: in.DurationS, clipStartS: in.ClipStartS, clipEndS: in.ClipEndS, sound: in.Sound}
	if d := in.DurationS; d != nil && !within(*d, minSlideshowPhotoS, maxSlideshowPhotoS) {
		return slideshowEntryValue{}, fmt.Errorf("entry %d: duration_s must be %v to %v seconds", n, minSlideshowPhotoS, maxSlideshowPhotoS)
	}
	if s := in.ClipStartS; s != nil && !within(*s, 0, maxSlideshowMediaS) {
		return slideshowEntryValue{}, fmt.Errorf("entry %d: clip_start_s must be 0 to %d seconds", n, maxSlideshowMediaS)
	}
	if e := in.ClipEndS; e != nil && (*e <= 0 || *e > maxSlideshowMediaS) {
		return slideshowEntryValue{}, fmt.Errorf("entry %d: clip_end_s must be more than 0 and at most %d seconds", n, maxSlideshowMediaS)
	}
	// A clip without a start starts at 0, as the player and length_s take it, so an end alone is
	// held to the shortest clip too. A start alone cannot be: the server does not know where the
	// video ends.
	if e := in.ClipEndS; e != nil {
		start := 0.0
		if in.ClipStartS != nil {
			start = *in.ClipStartS
		}
		if *e-start < minSlideshowClipS {
			return slideshowEntryValue{}, fmt.Errorf("entry %d: a clip must end at least %v seconds after it starts", n, minSlideshowClipS)
		}
	}
	path, err := parseCameraPath(in.Motion)
	if err != nil {
		return slideshowEntryValue{}, fmt.Errorf("entry %d: %w", n, err)
	}
	v.motion = path
	return v, nil
}

// within reports whether lo <= v <= hi. JSON carries no NaN or infinity, but the check refuses
// them all the same.
func within(v, lo, hi float64) bool {
	return v >= lo && v <= hi
}

var (
	flatKeys   = []string{"t", "x", "y", "zoom"}
	sphereKeys = []string{"t", "yaw", "pitch", "fov"}
)

// hasExactly reports whether frame holds exactly keys.
func hasExactly(frame map[string]*float64, keys []string) bool {
	if len(frame) != len(keys) {
		return false
	}
	for _, k := range keys {
		if _, ok := frame[k]; !ok {
			return false
		}
	}
	return true
}

// parseCameraPath reads an entry's motion: absent or null (nil, the default motion), or an array of
// 1 to maxSlideshowKeyframes keyframes, all of one kind, each with exactly its kind's four keys,
// within bounds, and ascending in t. Whether the kind fits the item is slideshowEntryFitsItem's.
func parseCameraPath(raw json.RawMessage) (*cameraPath, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil, nil
	}
	var frames []map[string]*float64
	if err := json.Unmarshal(raw, &frames); err != nil || frames == nil {
		return nil, errors.New("motion must be null or an array of keyframes, each an object of numbers")
	}
	if len(frames) < 1 || len(frames) > maxSlideshowKeyframes {
		return nil, fmt.Errorf("motion must have 1 to %d keyframes", maxSlideshowKeyframes)
	}
	path := &cameraPath{}
	sphere := false
	for i, f := range frames {
		k := i + 1
		var isSphere bool
		switch {
		case hasExactly(f, flatKeys):
		case hasExactly(f, sphereKeys):
			isSphere = true
		default:
			return nil, fmt.Errorf("keyframe %d must have exactly t, x, y and zoom, or t, yaw, pitch and fov", k)
		}
		for _, v := range f {
			if v == nil {
				return nil, fmt.Errorf("keyframe %d: every value must be a number", k)
			}
		}
		if i == 0 {
			sphere = isSphere
		} else if isSphere != sphere {
			return nil, errors.New("keyframes must all be of one kind: x, y and zoom, or yaw, pitch and fov")
		}
		t := *f["t"]
		if !within(t, 0, maxSlideshowMediaS) {
			return nil, fmt.Errorf("keyframe %d: t must be 0 to %d", k, maxSlideshowMediaS)
		}
		if isSphere {
			kf := sphereKeyframe{T: t, Yaw: *f["yaw"], Pitch: *f["pitch"], Fov: *f["fov"]}
			switch {
			case !within(kf.Yaw, -4*math.Pi, 4*math.Pi):
				return nil, fmt.Errorf("keyframe %d: yaw must be within ±4π radians", k)
			case !within(kf.Pitch, -math.Pi/2, math.Pi/2):
				return nil, fmt.Errorf("keyframe %d: pitch must be within ±π/2 radians", k)
			case !within(kf.Fov, minSphereFov, maxSphereFov):
				return nil, fmt.Errorf("keyframe %d: fov must be %d to %d degrees", k, minSphereFov, maxSphereFov)
			}
			path.sphere = append(path.sphere, kf)
		} else {
			kf := flatKeyframe{T: t, X: *f["x"], Y: *f["y"], Zoom: *f["zoom"]}
			switch {
			case !within(kf.X, 0, 1) || !within(kf.Y, 0, 1):
				return nil, fmt.Errorf("keyframe %d: x and y must be 0 to 1", k)
			case !within(kf.Zoom, minFlatZoom, maxFlatZoom):
				return nil, fmt.Errorf("keyframe %d: zoom must be %d to %d", k, minFlatZoom, maxFlatZoom)
			}
			path.flat = append(path.flat, kf)
		}
	}
	ts := path.times()
	for i := 1; i < len(ts); i++ {
		if ts[i] <= ts[i-1] {
			return nil, errors.New("keyframe times must be strictly ascending")
		}
	}
	return path, nil
}

// slideshowEntryFitsItem checks entry n against its item's media_type: a duration only on a photo,
// a clip and sound only on a video, flat keyframes only on a flat item and 360° ones only on a
// 360° item, and on a photo keyframe times that are fractions of its slide.
func slideshowEntryFitsItem(n int, e slideshowEntryValue, mediaType string) error {
	photo := isPhotoMedia(mediaType)
	sphere := mediaType == "photo_360" || mediaType == "video_360"
	switch {
	case e.durationS != nil && !photo:
		return fmt.Errorf("entry %d: duration_s is only for photos; a video plays its clip", n)
	case (e.clipStartS != nil || e.clipEndS != nil) && photo:
		return fmt.Errorf("entry %d: a clip is only for videos", n)
	case e.sound != nil && photo:
		return fmt.Errorf("entry %d: sound is only for videos", n)
	case e.motion == nil:
		return nil
	case e.motion.isSphere() && !sphere:
		return fmt.Errorf("entry %d: a flat item takes keyframes of t, x, y and zoom", n)
	case !e.motion.isSphere() && sphere:
		return fmt.Errorf("entry %d: a 360° item takes keyframes of t, yaw, pitch and fov", n)
	}
	if photo {
		for _, t := range e.motion.times() {
			if t > 1 {
				return fmt.Errorf("entry %d: a photo's keyframe times are fractions of its slide, 0 to 1", n)
			}
		}
	}
	return nil
}

// newSlideshowInput is the body of POST /api/albums/{id}/slideshows.
type newSlideshowInput struct {
	Name   *string `json:"name"`
	TripID *string `json:"trip_id"`
}

// newSlideshow is a validated newSlideshowInput: the trimmed name, and the trip in canonical form
// ("" for none).
type newSlideshow struct {
	name   string
	tripID string
}

func validateNewSlideshow(in newSlideshowInput) (newSlideshow, error) {
	if in.Name == nil {
		return newSlideshow{}, errors.New("name is required")
	}
	name, err := albumName(*in.Name)
	if err != nil {
		return newSlideshow{}, err
	}
	s := newSlideshow{name: name}
	if in.TripID != nil {
		id, ok := auth.CanonicalUUID(*in.TripID)
		if !ok {
			return newSlideshow{}, errors.New("invalid trip_id")
		}
		s.tripID = id
	}
	return s, nil
}

// validateNewSlideshowQuery checks a create's query string: the Map's filters (dates, media types,
// owner, has_location), as validateMediaFilters takes them. The album is the path's and a trip
// goes in the body, so trip_id and album_id here are refused rather than ORed in as the Map does.
func validateNewSlideshowQuery(q url.Values) error {
	if q.Has("trip_id") || q.Has("album_id") {
		return errors.New("trip_id and album_id do not go in the query: the album is the path's, and a trip goes in the body")
	}
	return validateMediaFilters(q)
}

// slideshowSelectionRefusal is the reason of the 409 that refuses a new slideshow of n items, and
// whether there is one: none, or more than a slideshow holds.
func slideshowSelectionRefusal(n int64) (string, bool) {
	switch {
	case n <= 0:
		return "No item of the album matches this selection.", true
	case n > maxSlideshowEntries:
		return fmt.Sprintf("This selection has %s items. A slideshow holds at most %s.",
			groupThousands(n), groupThousands(maxSlideshowEntries)), true
	}
	return "", false
}

// groupThousands writes n with a comma between each group of three digits: 1,450.
func groupThousands(n int64) string {
	s := strconv.FormatInt(n, 10)
	sign := ""
	if n < 0 {
		sign, s = "-", s[1:]
	}
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return sign + s
}

// parseSlideshowInclude reads GET /api/slideshows/{id}'s include: tile adds each entry's item tile.
func parseSlideshowInclude(q url.Values) (bool, error) {
	for _, v := range q["include"] {
		if v != "tile" {
			return false, errors.New("invalid include: want tile")
		}
	}
	return q.Has("include"), nil
}
