package handlers

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/bvigh/geogallery/internal/ingest"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// registrarDB is what registerMedia needs: the media row and its track point, and Query for the
// owner's clock rules (loadClockRules).
type registrarDB interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type registrarStorage interface {
	Upload(ctx context.Context, key string, body io.Reader, size int64, contentType string) error
	Delete(ctx context.Context, key string) error
}

type MediaRegistrar struct {
	db      registrarDB
	storage registrarStorage
	// cameraZone is the zone EXIF capture times are read in when the photo's own clocks do not say
	// otherwise (ingest.ExtractExif). A zero value reads them as UTC. The registrar a handler holds
	// has the server's zone (CAMERA_TIMEZONE); an upload or a scan registers through a copy from
	// forOwner, which has the zone it named or its owner's where either is set. Its Clock is never
	// used: registerMedia reads every file with the clock rules of the owner it ingests for.
	cameraZone ingest.CameraZone
}

// forOwner returns a copy of r for one upload or scan of ownerID's files, reading them in batch, the
// zone it named, when given, else in the owner's camera zone setting, else in r's zone. The zone is
// chosen once, so every file of the request or scan is read, and counted in its TimeReport, in the
// same one.
func (r *MediaRegistrar) forOwner(ctx context.Context, ownerID string, batch *time.Location) (*MediaRegistrar, error) {
	zone, err := ingestCameraZone(ctx, r.db, r.cameraZone, ownerID, batch)
	if err != nil {
		return nil, err
	}
	c := *r
	c.cameraZone = zone
	return &c, nil
}

// exifDecodeSlots is how many files this process can have their EXIF decoded at once, so what
// decoding can take in memory and CPU follows this number and not the number of uploads running.
// server scan is a process of its own, with its own slots. Decoding a normal photo is quick, so
// nothing queues in normal use.
var exifDecodeSlots = make(chan struct{}, 4)

// inExifDecodeSlot runs decode in one of the exifDecodeSlots. Waiting for a slot ends with ctx; the
// decode itself cannot be cancelled.
func inExifDecodeSlot[T any](ctx context.Context, decode func() T) (T, error) {
	select {
	case exifDecodeSlots <- struct{}{}:
	case <-ctx.Done():
		var zero T
		return zero, ctx.Err()
	}
	defer func() { <-exifDecodeSlots }()
	return decode(), nil
}

// extractExifInSlot is ingest.ExtractExif in one of the exifDecodeSlots.
func extractExifInSlot(ctx context.Context, head []byte, zone ingest.CameraZone) (ingest.ExifData, error) {
	return inExifDecodeSlot(ctx, func() ingest.ExifData {
		return ingest.ExtractExif(bytes.NewReader(head), zone)
	})
}

// videoExifInSlot is ingest.VideoExif in one of the exifDecodeSlots.
func videoExifInSlot(ctx context.Context, head []byte, zone ingest.CameraZone) (videoExif, error) {
	return inExifDecodeSlot(ctx, func() videoExif {
		e, ok := ingest.VideoExif(head, zone)
		return videoExif{e, ok}
	})
}

type videoExif struct {
	exif ingest.ExifData
	ok   bool
}

// registerResult is what registerMedia did with one file.
type registerResult struct {
	mediaID  string
	inserted bool // false for a duplicate: mediaID is then the existing row's
	// src and zone are what the new row's capture_evidence records as src and zone, zone "" where
	// that is null. A duplicate was dated when it was first stored, so it has neither.
	src  string
	zone string
}

// registerMedia stores one media file for ownerID and returns its media ID, with how the new row's
// taken_at was read. inserted is false when the file is a duplicate by (owner_id, file_hash):
// mediaID is then the existing row's ID, so the caller can still add it to an album. The hash only
// needs the head and the tail of the file, so a duplicate is found before the file is probed,
// transcoded or uploaded. Two concurrent calls with the same file can both miss that lookup: the
// INSERT's ON CONFLICT settles it, and the object uploaded for the losing call, or for an INSERT
// the database rejected, is deleted again.
//
// The file is read with ownerID's camera clock rules, loaded once per call before its EXIF is
// decoded. They describe that owner's cameras, so they never apply to another owner's file. When
// they cannot be loaded the file fails: read without them, it would be stored at a time its owner
// has said is wrong, and a later upload of it would be skipped as a duplicate.
func (r *MediaRegistrar) registerMedia(
	ctx context.Context,
	ownerID string,
	body io.ReaderAt,
	size int64,
	filename string,
	fallbackMtime *time.Time,
) (registerResult, error) {
	if size <= 0 {
		return registerResult{}, errors.New("empty file")
	}
	head := make([]byte, min(size, mediaHeadSize))
	if _, err := io.ReadFull(io.NewSectionReader(body, 0, size), head); err != nil {
		return registerResult{}, fmt.Errorf("read head: %w", err)
	}

	rules, err := loadClockRules(ctx, r.db, ownerID)
	if err != nil {
		return registerResult{}, err
	}
	zone := r.cameraZone
	zone.Clock = rules

	ext := strings.ToLower(filepath.Ext(filename))
	exifData, err := extractExifInSlot(ctx, head, zone)
	if err != nil {
		return registerResult{}, fmt.Errorf("wait to read exif: %w", err)
	}
	// Insta360 and similar cameras write moov at end of file, so EXIF dimension extraction from
	// the head alone fails, and the video is probed with ffprobe instead.
	probeVideo := ingest.IsVideoExt(ext) && exifData.WidthPx == nil

	fileHash, err := mediaHash(body, size, head, probeVideo)
	if err != nil {
		return registerResult{}, fmt.Errorf("hash: %w", err)
	}
	var mediaID string
	err = r.db.QueryRow(ctx,
		`SELECT id FROM media WHERE owner_id = $1 AND file_hash = $2`, ownerID, fileHash,
	).Scan(&mediaID)
	if err == nil {
		return registerResult{mediaID: mediaID}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return registerResult{}, fmt.Errorf("look up duplicate: %w", err)
	}

	if probeVideo && zone.Rules.DatesVideosFromExif() {
		// A make whose camera rule says so is dated from the EXIF inside the video, as a photo would
		// be: its container time is not UTC. Only the capture time and the camera come from it, after
		// the hash, so probeVideo and the dedup key stay what they were. The owner's clock rules apply
		// to it as to a photo, for the model this EXIF names.
		v, err := videoExifInSlot(ctx, head, zone)
		if err != nil {
			return registerResult{}, fmt.Errorf("wait to read video exif: %w", err)
		}
		if v.ok {
			exifData = v.exif
		}
	}

	var mediaType string
	var tmpFile *os.File
	var probe ingest.VideoProbeResult
	if probeVideo {
		// Buffer the full video to a temp file so ffprobe can read the container metadata.
		tmpFile, probe, err = ingest.ProbeVideo(io.NewSectionReader(body, 0, size))
		if err != nil {
			return registerResult{}, err
		}
		mediaType = ingest.DetectMediaTypeFromProbe(exifData, ext, probe)
	} else {
		mediaType = ingest.DetectMediaType(exifData, ext)
	}

	var uploadBody io.Reader
	if tmpFile != nil {
		if probe.NeedsTranscode() {
			slog.Info("register: transcoding to H.264", "filename", filename, "codec", probe.CodecName)
			// The transcode's container time is the time ingest read from the file. For a video dated
			// from its EXIF that is the EXIF's: the transcode drops the EXIF, and the original
			// container time is not UTC.
			containerTime := probe.CreatedAt
			if exifData.TakenAt != nil {
				containerTime = exifData.TakenAt
			}
			transcoded, terr := ingest.TranscodeH264(tmpFile.Name(), containerTime)
			tmpFile.Close()
			os.Remove(tmpFile.Name())
			if terr != nil {
				slog.Error("register: transcode failed", "filename", filename, "err", terr)
				return registerResult{}, terr
			}
			tmpFile = transcoded
			// The transcode's size is the S3 upload's length and the row's size_bytes.
			fi, ferr := tmpFile.Stat()
			if ferr != nil {
				tmpFile.Close()
				os.Remove(tmpFile.Name())
				return registerResult{}, fmt.Errorf("stat transcode: %w", ferr)
			}
			size = fi.Size()
		}
		defer func() {
			tmpFile.Close()
			os.Remove(tmpFile.Name())
		}()
		if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
			return registerResult{}, err
		}
		uploadBody = tmpFile
	} else {
		uploadBody = io.NewSectionReader(body, 0, size)
	}

	key := newStorageKey(ownerID, ext)
	if err := r.storage.Upload(ctx, key, uploadBody, size, contentTypeFor(ext)); err != nil {
		slog.Error("register: S3 upload failed", "key", key, "err", err)
		return registerResult{}, err
	}

	// The name is read whatever won, so the evidence keeps what it says.
	name, named := ingest.FilenameTime(filename, zone)
	reading := captureReading{exif: exifData, probe: probe, mtime: fallbackMtime}
	if named {
		reading.name = &name
	}
	takenAt := reading.takenAt()
	evidence := newCaptureEvidence(reading, zone)
	if takenAt != nil && !jsonCanCarry(*takenAt) {
		slog.Warn("register: capture time outside the years JSON can carry, storing none", "filename", filename, "year", takenAt.UTC().Year())
		takenAt = nil
		evidence = evidence.timeDropped()
	}

	// EXIF position, or a video's own location tag (probe is empty for a photo).
	lat, lng := exifData.Lat, exifData.Lng
	if lat == nil {
		lat, lng = probe.Lat, probe.Lng
	}

	// size_bytes is what was uploaded: for a transcoded video, the transcode's size. The row's derive
	// task (its tile and preview) is enqueued in the same statement, so no stored item lacks one.
	err = r.db.QueryRow(ctx, `
		WITH inserted AS (
			INSERT INTO media (owner_id, filename, media_type, location, gps_confidence, gps_source, taken_at, storage_key, file_hash,
			                   camera_model, width_px, height_px, duration_sec, capture_evidence, size_bytes)
			VALUES ($1, $2, $3,
			        CASE WHEN $4::float8 IS NOT NULL THEN ST_SetSRID(ST_MakePoint($5, $4), 4326) END,
			        $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
			ON CONFLICT (owner_id, file_hash) DO NOTHING
			RETURNING id
		), task AS (
			INSERT INTO ml_task (media_id, kind) SELECT id, 'derive' FROM inserted
		)
		SELECT id FROM inserted
	`,
		ownerID, filename, mediaType,
		lat, lng,
		nil, // confidence populated by background GPS matcher
		gpsSource(lat),
		takenAt, key, fileHash,
		nilIfEmpty(exifData.CameraModel),
		dimension(exifData.WidthPx, probe.WidthPx),
		dimension(exifData.HeightPx, probe.HeightPx),
		probe.DurationS,
		evidence.encode(),
		size,
	).Scan(&mediaID)
	if errors.Is(err, pgx.ErrNoRows) {
		// A concurrent call stored the same file after the lookup above. DO NOTHING returns no row,
		// so nothing references the object just uploaded. The ID comes from the row that won.
		r.deleteObject(ctx, key)
		if err := r.db.QueryRow(ctx,
			`SELECT id FROM media WHERE owner_id = $1 AND file_hash = $2`, ownerID, fileHash,
		).Scan(&mediaID); err != nil {
			return registerResult{}, fmt.Errorf("look up duplicate: %w", err)
		}
		return registerResult{mediaID: mediaID}, nil
	}
	if err != nil {
		if insertRejected(err) {
			r.deleteObject(ctx, key)
		} else {
			slog.Warn("register: media insert failed, keeping the object in case the row was stored", "key", key, "err", err)
		}
		return registerResult{}, err
	}
	wakeDeriveLoop()
	// A video's location tag makes no track point. The tag can be the phone's last known fix, and
	// taken_at is when the recording ended, so the pair is too loose to place other media.
	if exifData.Lat != nil && takenAt != nil {
		if err := insertExifGPSTrack(ctx, r.db, ownerID, *exifData.Lat, *exifData.Lng, *takenAt); err != nil {
			slog.Warn("register: exif GPS track insert failed", "err", err)
		}
	}
	res := registerResult{mediaID: mediaID, inserted: true, src: evidence.Src}
	if evidence.Zone != nil {
		res.zone = *evidence.Zone
	}
	return res, nil
}

// The years time.Time marshals to JSON.
const (
	jsonFirstYear = 0
	jsonLastYear  = 9999
)

// jsonCanCarry reports whether t can be sent as JSON wherever it is read back. One year is kept in
// reserve at each end of what time.Time marshals, because pgx returns a time in the server's zone.
func jsonCanCarry(t time.Time) bool {
	y := t.UTC().Year()
	return y > jsonFirstYear && y < jsonLastYear
}

// What produced taken_at (captureEvidence.Src).
const (
	captureSrcExifOriginal = "exif_original"
	captureSrcExifIFD0     = "exif_ifd0"
	captureSrcContainer    = "container"
	captureSrcFilename     = "filename"
	captureSrcMtime        = "mtime"
	captureSrcNone         = "none"
)

// captureReading is everything a capture time can come from, in the order registerMedia takes it
// (captureSource): the EXIF, the video container (probe is empty for a photo), the file name and the
// file's modified time, which the caller gives.
type captureReading struct {
	exif  ingest.ExifData
	probe ingest.VideoProbeResult
	name  *ingest.NameTime // nil when the name holds no date and time
	mtime *time.Time
}

// takenAt is the capture time the first source that has one gives, nil when none does.
func (c captureReading) takenAt() *time.Time {
	switch {
	case c.exif.TakenAt != nil:
		return c.exif.TakenAt
	case c.probe.CreatedAt != nil:
		return c.probe.CreatedAt
	case c.name != nil:
		return &c.name.At
	default:
		return c.mtime
	}
}

// captureEvidence is media.capture_evidence: how taken_at was derived, with the inputs that lost.
// Those are computed at ingest and cannot be recovered later. Every key is always present.
type captureEvidence struct {
	V  int    `json:"v"`
	By string `json:"by"` // "ingest", or "retime" once server retime has moved taken_at
	// RetimedFrom is taken_at (RFC 3339, UTC) before server retime moved it; null from ingest.
	RetimedFrom   *string  `json:"retimed_from"`
	Src           string   `json:"src"`
	Zone          *string  `json:"zone"`
	Wall          *string  `json:"wall"`
	GPSUTC        *string  `json:"gps_utc"`
	WallMinusGPSS *float64 `json:"wall_minus_gps_s"`
	OffsetTag     *string  `json:"offset_tag"`
	OffsetIgnored bool     `json:"offset_ignored"`
	OffsetUsedMin *int     `json:"offset_used_min"`
	// ClockRule is the owner's clock rule that gave the offset, set exactly when Zone is
	// ingest.ZoneClockRule.
	ClockRule  *evidenceClockRule `json:"clock_rule"`
	CameraZone string             `json:"camera_zone"`
	// CameraZoneFrom says who named CameraZone: "batch" (the upload or scan), "user" (the owner's
	// setting) or "server" (CAMERA_TIMEZONE, or the server's own zone). Rows recorded before
	// per-user zones lack the key, and were read in the server's.
	CameraZoneFrom        string  `json:"camera_zone_from"`
	CameraZoneUTCFallback bool    `json:"camera_zone_utc_fallback"`
	Make                  *string `json:"make"`
	Model                 *string `json:"model"`
	ExifPartial           bool    `json:"exif_partial"`
	CreationTime          *string `json:"creation_time"`
	// NameWall is the date and time the file name holds ("2006-01-02 15:04:05"), whichever source
	// won; null when it holds none. Rows recorded before names were read lack the key.
	NameWall   *string  `json:"name_wall"`
	FileMtime  *string  `json:"file_mtime"`
	DurationS  *float64 `json:"duration_s"`
	Encoder    *string  `json:"encoder"`
	Codec      *string  `json:"codec"`
	Transcoded bool     `json:"transcoded"`
}

// newCaptureEvidence records how registerMedia derived taken_at from c. A wall tag that exists but
// does not parse records the origin that actually applied, while Wall still shows its text. zone is
// the one the EXIF and the name were read with; its clock rules are not recorded, only the one that
// applied (e.ClockRule). A time from the name was read in the camera zone, so its zone is
// ingest.ZoneCamera.
func newCaptureEvidence(c captureReading, zone ingest.CameraZone) captureEvidence {
	e, probe, mtime := c.exif, c.probe, c.mtime
	ev := captureEvidence{
		V:                     1,
		By:                    "ingest",
		Src:                   captureSource(c),
		Wall:                  nilIfEmpty(e.Raw.WallClock),
		GPSUTC:                rfc3339UTC(e.Raw.GPSStamp),
		OffsetTag:             nilIfEmpty(e.Raw.OffsetTag),
		OffsetIgnored:         e.Raw.OffsetIgnored,
		CameraZone:            zone.Name(),
		CameraZoneFrom:        zone.Source(),
		CameraZoneUTCFallback: zone.UTCFallback,
		Make:                  nilIfEmpty(e.Raw.Make),
		Model:                 nilIfEmpty(e.CameraModel),
		ExifPartial:           e.Raw.Partial,
		CreationTime:          rfc3339UTC(probe.CreatedAt),
		FileMtime:             rfc3339UTC(mtime),
		DurationS:             probe.DurationS,
		Encoder:               nilIfEmpty(probe.Encoder),
		Codec:                 nilIfEmpty(ingest.CleanTag(probe.CodecName)),
		Transcoded:            probe.NeedsTranscode(),
	}
	if ev.GPSUTC != nil && e.Raw.WallMinusGPS != nil {
		seconds := e.Raw.WallMinusGPS.Seconds()
		ev.WallMinusGPSS = &seconds
	}
	if c.name != nil {
		ev.NameWall = &c.name.Wall
	}
	switch ev.Src {
	case captureSrcExifOriginal, captureSrcExifIFD0:
		ev.setZone(e.TakenAtZone, *e.TakenAt)
		if e.TakenAtZone == ingest.ZoneClockRule {
			ev.ClockRule = newEvidenceClockRule(e.ClockRule)
		}
	case captureSrcFilename:
		ev.setZone(ingest.ZoneCamera, c.name.At)
	}
	return ev
}

// setZone records the rule that gave a wall clock its offset, and the offset it gave at.
func (c *captureEvidence) setZone(rule string, at time.Time) {
	c.Zone = &rule
	_, seconds := at.Zone()
	minutes := seconds / 60
	c.OffsetUsedMin = &minutes
}

// captureSource names what produced taken_at, in the order registerMedia picks it
// (captureReading.takenAt).
func captureSource(c captureReading) string {
	switch {
	case c.exif.TakenAt != nil && c.exif.Raw.WallTag == ingest.WallTagIFD0:
		return captureSrcExifIFD0
	case c.exif.TakenAt != nil:
		return captureSrcExifOriginal
	case c.probe.CreatedAt != nil:
		return captureSrcContainer
	case c.name != nil:
		return captureSrcFilename
	case c.mtime != nil:
		return captureSrcMtime
	default:
		return captureSrcNone
	}
}

// timeDropped records that no taken_at was stored although a source gave one, because JSON could not
// carry its year (jsonCanCarry). No source applied, so none is named, nor a zone or a clock rule,
// while the inputs stay: wall, creation_time, name_wall and file_mtime still show what was refused.
func (c captureEvidence) timeDropped() captureEvidence {
	c.Src = captureSrcNone
	c.Zone = nil
	c.OffsetUsedMin = nil
	c.ClockRule = nil
	return c
}

// encode returns the column value. It is NULL in the case that should not happen, because a debug
// field must never fail an upload.
func (c captureEvidence) encode() []byte {
	b, err := json.Marshal(c)
	if err != nil {
		slog.Error("register: encode capture evidence failed", "err", err)
		return nil
	}
	return b
}

// dimension picks a stored pixel size: EXIF, else the probe, where 0 means unknown. A value the INT
// column cannot hold counts as unknown too, because a debug field must never fail an upload.
func dimension(fromExif *int, fromProbe int) *int {
	if fromExif != nil && validDimension(*fromExif) {
		return fromExif
	}
	if validDimension(fromProbe) {
		return &fromProbe
	}
	return nil
}

func validDimension(v int) bool {
	return v > 0 && v <= math.MaxInt32
}

// nilIfEmpty turns a value cleaned by ingest.CleanTag into a NULL when nothing is left of it.
func nilIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// rfc3339UTC formats t in UTC. A year RFC 3339 cannot express (a client can send any file_mtime)
// gives nil.
func rfc3339UTC(t *time.Time) *string {
	u := utcTime(t)
	if u == nil {
		return nil
	}
	s := u.Format(time.RFC3339Nano)
	return &s
}

// deleteObject removes an uploaded object that no media row references. A failure only leaves an
// orphan in the private bucket, so it is logged and does not fail the file.
func (r *MediaRegistrar) deleteObject(ctx context.Context, key string) {
	if err := r.storage.Delete(ctx, key); err != nil {
		slog.Error("register: delete unreferenced object failed", "key", key, "err", err)
	}
}

// insertRejected reports whether err from the media INSERT means no row was stored: the server
// rejected the statement, or it was never sent. Other errors, such as a dropped connection or a
// cancelled context, can arrive after the commit, and deleting the object then would leave the row
// pointing at nothing.
func insertRejected(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) || pgconn.SafeToRetry(err)
}

// newStorageKey returns an opaque object key. The filename and upload time never enter it:
// presigned URLs expose the key, and either would hint at the answer in the guessing game.
func newStorageKey(ownerID, ext string) string {
	ext = strings.ToLower(ext)
	if !supportedExts[ext] {
		ext = ""
	}
	b := make([]byte, 16)
	_, _ = rand.Read(b) // crypto/rand.Read never returns an error since Go 1.24
	return fmt.Sprintf("media/%s/%s%s", ownerID, hex.EncodeToString(b), ext)
}

// gpsSource labels a position read from the file itself. 'exif' covers a video's container tag too:
// what matters to the matcher and the UI is that it came from the file, not from a track.
func gpsSource(lat *float64) *string {
	if lat != nil {
		s := "exif"
		return &s
	}
	return nil
}

func contentTypeFor(ext string) string {
	switch ext {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".heic", ".heif":
		return "image/heic"
	case ".mp4":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".3gp":
		return "video/3gpp"
	default:
		return "application/octet-stream"
	}
}

const (
	mediaHeadSize  = 1024 * 1024 // read for EXIF; also bounds what mediaHash reads of a video
	mediaHashChunk = 64 * 1024
)

// mediaHash returns the dedup key stored in media.file_hash, from the file's first
// min(size, mediaHeadSize) bytes (head) and, when needed, its tail read from body.
//
// The definition is frozen: every existing row was hashed this way, so a change would make
// re-uploads of the whole library count as new files. It is not quite "the size plus the first
// and last 64 KB", because it reproduces what the original streaming code hashed:
//   - up to 128 KB: the size and the whole file;
//   - a probed video (probeVideo): partialHash of the head alone, so for a video over 1 MB the
//     hashed "size" is 1 MB and the end of the file is never read;
//   - any other file: the size, the first 64 KB and the last 64 KB of what follows the head
//     (nothing for a file up to 1 MB, fewer bytes for one up to 1 MB + 64 KB).
//
// frontend/src/lib/mediaHash.ts computes the same hash in the browser so the Upload page can skip
// files the library already has; both check frontend/src/lib/mediaHash.vectors.json.
func mediaHash(body io.ReaderAt, size int64, head []byte, probeVideo bool) (string, error) {
	if probeVideo || size <= 2*mediaHashChunk {
		return partialHash(head), nil
	}
	tailStart := max(size-mediaHashChunk, int64(len(head)))
	tail := make([]byte, size-tailStart)
	if len(tail) > 0 {
		// ReaderAt may report io.EOF along with a full read that ends at the end of the file.
		if n, err := body.ReadAt(tail, tailStart); n < len(tail) {
			return "", err
		}
	}
	return partialHashStream(size, head[:mediaHashChunk], tail), nil
}

// partialHash hashes the first and last 64 KB plus the file size.
// This is fast for large files while still being collision-resistant for deduplication.
func partialHash(data []byte) string {
	const chunk = 64 * 1024
	h := sha256.New()
	var sizeBuf [8]byte
	binary.LittleEndian.PutUint64(sizeBuf[:], uint64(len(data)))
	h.Write(sizeBuf[:])
	if len(data) <= 2*chunk {
		h.Write(data)
	} else {
		h.Write(data[:chunk])
		h.Write(data[len(data)-chunk:])
	}
	return hex.EncodeToString(h.Sum(nil))
}

// partialHashStream hashes the size, firstChunk and lastChunk. It equals partialHash for a file
// larger than 128KB when the chunks are its first and last 64KB.
func partialHashStream(size int64, firstChunk, lastChunk []byte) string {
	h := sha256.New()
	var sizeBuf [8]byte
	binary.LittleEndian.PutUint64(sizeBuf[:], uint64(size))
	h.Write(sizeBuf[:])
	h.Write(firstChunk)
	h.Write(lastChunk)
	return hex.EncodeToString(h.Sum(nil))
}
