package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"mime/multipart"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/bvigh/geogallery/internal/auth"
	"github.com/bvigh/geogallery/internal/ingest"
	"github.com/bvigh/geogallery/internal/storage"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type mediaDB interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

type mediaStorage interface {
	PresignGet(ctx context.Context, key string) (string, error)
	PresignGetTile(ctx context.Context, key string) (string, error)
	Delete(ctx context.Context, key string) error
}

type poolBeginner interface {
	Begin(ctx context.Context) (pgx.Tx, error)
}

type MediaHandler struct {
	db            mediaDB
	pool          poolBeginner
	storage       mediaStorage
	registrar     *MediaRegistrar
	matcherPool   matcherDB
	matchWindow   time.Duration
	runMatcher    func(ctx context.Context, db matcherDB, ownerID string, maxWindow time.Duration, reprocess bool) error
	tripGapHours  int
	runTripDetect func(ctx context.Context, db tripDetectDB, ownerID string, gapHours int) error

	// runMatcherAround places only the rows near some instants, after a capture time changed.
	runMatcherAround func(ctx context.Context, db matcherDB, ownerID string, maxWindow time.Duration, around []time.Time) error
}

func NewMediaHandler(db *pgxpool.Pool, s *storage.Client, matchWindow time.Duration, tripGapHours int, cameraZone ingest.CameraZone) *MediaHandler {
	return &MediaHandler{
		db:            db,
		pool:          db,
		storage:       s,
		registrar:     &MediaRegistrar{db: db, storage: s, cameraZone: cameraZone},
		matcherPool:   db,
		matchWindow:   matchWindow,
		tripGapHours:  tripGapHours,
		runMatcher:    RunGPSMatcher,
		runTripDetect: RunTripDetect,

		runMatcherAround: RunGPSMatcherAround,
	}
}

type mediaItem struct {
	ID           string     `json:"id"`
	Filename     string     `json:"filename"`
	MediaType    string     `json:"media_type"`
	Lat          *float64   `json:"lat"`
	Lng          *float64   `json:"lng"`
	Confidence   *float64   `json:"gps_confidence"`
	GpsSource    *string    `json:"gps_source"`
	TakenAt      *time.Time `json:"taken_at"`
	StorageKey   string     `json:"storage_key"`
	TripID       *string    `json:"trip_id"` // always null on media the caller does not own: trips are personal
	OwnerID      string     `json:"owner_id"`
	OwnerName    *string    `json:"owner_name"` // display_name, else email; null when the owner has neither
	InitialYaw   *float64   `json:"initial_yaw"`
	InitialPitch *float64   `json:"initial_pitch"`
	InitialFov   *float64   `json:"initial_fov"`
	CameraModel  *string    `json:"camera_model"` // the shift dialog groups items by camera
	DurationSec  *float64   `json:"duration_sec"` // a video's, once measured; grids show it
}

// mediaTile is a GET /api/media?include=tile row's tile: its URL (PresignGetTile: the same for 6
// hours) and its size, which keeps the item's aspect ratio.
type mediaTile struct {
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// mediaItemWithTile is a row of a list asked for with include=tile: tile is null until the derive
// loop has made it, or when it could not.
type mediaItemWithTile struct {
	mediaItem
	Tile *mediaTile `json:"tile"`
}

// Page sizes for GET /api/media. The map and the galleries ask for the maximum, to load a large
// library in few requests. A page with tiles signs a URL per row, and grids load as they scroll, so
// it holds at most maxTileListLimit.
const (
	defaultListLimit = 500
	maxListLimit     = 5000
	maxTileListLimit = 500
)

// mediaListColumns are the columns of a GET /api/media item, from media m and its owner u. $1 is
// the caller.
const mediaListColumns = `m.id, m.filename, m.media_type,
	       ST_Y(m.location::geometry) AS lat, ST_X(m.location::geometry) AS lng,
	       m.gps_confidence, m.gps_source,
	       m.taken_at, m.storage_key,
	       CASE WHEN m.owner_id = $1 THEN m.trip_id END AS trip_id,
	       m.owner_id, COALESCE(u.display_name, u.email) AS owner_name,
	       m.initial_yaw, m.initial_pitch, m.initial_fov, m.camera_model, m.duration_sec`

// mediaListQuery returns the query for the first n items matching conds (buildMediaFilter's, ANDed)
// in the list's order, taken_at DESC NULLS LAST, id (oldest first with asc: taken_at ASC NULLS
// LAST, id), that come after the cursor when there is one. The id makes the order total, so items
// that share a second never move between pages. Undated items come last either way, by id.
//
// Dated and undated items are read in two parts and merged. Each part has an order an index gives:
// Postgres walks media_taken_at_idx from the cursor (back, or forward with asc) and stops after n
// rows, where one ORDER BY over both would sort every item after the cursor, on every page.
func mediaListQuery(conds []string, args []any, after *mediaCursor, n int, asc bool) (string, []any) {
	arg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	where := strings.Join(conds, " AND ")
	limit := arg(n)
	part := func(cond, order string) string {
		return fmt.Sprintf(`(SELECT %s
		FROM media m JOIN users u ON u.id = m.owner_id
		WHERE %s AND %s
		ORDER BY %s LIMIT %s)`, mediaListColumns, where, cond, order, limit)
	}

	dir, before, beforeOrAt := "DESC", "<", "<="
	if asc {
		dir, before, beforeOrAt = "ASC", ">", ">="
	}
	var parts []string
	switch {
	case after == nil:
		parts = []string{
			part("m.taken_at IS NOT NULL", "m.taken_at "+dir+", m.id"),
			part("m.taken_at IS NULL", "m.id"),
		}
	case after.takenAt != nil:
		t := arg(*after.takenAt)
		id := arg(after.id)
		// taken_at < t OR (taken_at = t AND id > the cursor's), with the bound taken_at <= t spelt
		// out: that is where Postgres starts walking the index (> and >= with asc).
		parts = []string{
			part(fmt.Sprintf("m.taken_at %[3]s %[1]s AND (m.taken_at %[4]s %[1]s OR m.id > %[2]s)", t, id, beforeOrAt, before),
				"m.taken_at "+dir+", m.id"),
			part("m.taken_at IS NULL", "m.id"),
		}
	default:
		parts = []string{part("m.taken_at IS NULL AND m.id > "+arg(after.id), "m.id")}
	}
	return fmt.Sprintf(`
		SELECT * FROM (%s) page
		ORDER BY page.taken_at %s NULLS LAST, page.id
		LIMIT %s`, strings.Join(parts, "\n\t\tUNION ALL "), dir, limit), args
}

// withTileSQL joins a list query's rows (mediaListQuery) to their tiles, in the list's order.
func withTileSQL(listSQL string, asc bool) string {
	dir := "DESC"
	if asc {
		dir = "ASC"
	}
	return `SELECT l.*, d.storage_key, d.width_px, d.height_px FROM (` + listSQL + `) l
		LEFT JOIN media_derivative d ON d.media_id = l.id AND d.kind = 'tile'
		ORDER BY l.taken_at ` + dir + ` NULLS LAST, l.id`
}

// List pages with a cursor: a page with more items after it names the next page's cursor in the
// X-Next-Cursor header, and the client passes it back as cursor with the same filters and order.
// include=tile adds each row's tile (mediaItemWithTile), for grids; order=asc lists the oldest
// first, as galleries show a trip or an album.
func (h *MediaHandler) List(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if err := validateMediaFilters(q); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	includeTile := q.Has("include")
	for _, v := range q["include"] {
		if v != "tile" {
			http.Error(w, "invalid include: want tile", http.StatusBadRequest)
			return
		}
	}

	var asc bool
	switch q.Get("order") {
	case "", "desc":
	case "asc":
		asc = true
	default:
		http.Error(w, "invalid order: want asc or desc", http.StatusBadRequest)
		return
	}

	limit, maxLimit := defaultListLimit, maxListLimit
	if includeTile {
		maxLimit = maxTileListLimit
	}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxLimit {
			http.Error(w, fmt.Sprintf("invalid limit: want 1-%d", maxLimit), http.StatusBadRequest)
			return
		}
		limit = n
	}
	// Refused rather than ignored: a client paging with offset would get the first page forever.
	if q.Has("offset") {
		http.Error(w, "offset is not supported: pass the "+nextCursorHeader+" header of the previous page as cursor",
			http.StatusBadRequest)
		return
	}
	var after *mediaCursor
	if v := q.Get("cursor"); v != "" {
		c, err := parseMediaCursor(v)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		after = &c
	}

	conds, args := buildMediaFilter(q, auth.MustUser(r.Context()).ID)
	// One row more than the page says whether another page follows.
	sql, args := mediaListQuery(conds, args, after, limit+1, asc)
	if includeTile {
		sql = withTileSQL(sql, asc)
	}

	rows, err := h.db.Query(r.Context(), sql, args...)
	if err != nil {
		slog.Error("media: list query failed", "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	items := []mediaItemWithTile{}
	read, more := 0, false
	for rows.Next() {
		if read == limit {
			more = true
			break
		}
		read++
		var m mediaItemWithTile
		var lat, lng *float64
		dest := []any{&m.ID, &m.Filename, &m.MediaType, &lat, &lng,
			&m.Confidence, &m.GpsSource, &m.TakenAt, &m.StorageKey, &m.TripID,
			&m.OwnerID, &m.OwnerName,
			&m.InitialYaw, &m.InitialPitch, &m.InitialFov, &m.CameraModel, &m.DurationSec}
		var tileKey *string
		var tileW, tileH *int
		if includeTile {
			dest = append(dest, &tileKey, &tileW, &tileH)
		}
		if err := rows.Scan(dest...); err != nil {
			slog.Error("media: list row scan failed", "err", err)
			continue
		}
		m.Lat = lat
		m.Lng = lng
		if tileKey != nil && tileW != nil && tileH != nil {
			url, err := h.storage.PresignGetTile(r.Context(), *tileKey)
			if err != nil {
				// The row stays, with the placeholder a tile not made yet has.
				slog.Error("media: presign tile failed", "id", m.ID, "key", *tileKey, "err", err)
			} else {
				m.Tile = &mediaTile{URL: url, Width: *tileW, Height: *tileH}
			}
		}
		items = append(items, m)
	}
	// pgx reports a query's error only once the rows are closed, and the loop may stop early.
	rows.Close()
	if err := rows.Err(); err != nil {
		// Errors raised while the query runs (such as a failed cast) surface here, not from Query.
		slog.Error("media: list rows failed", "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	// The next page starts after the last item listed. more counts the rows read, not the items
	// listed, so a row that failed to scan (logged above) does not end the list early.
	if more && len(items) > 0 {
		last := items[len(items)-1]
		w.Header().Set(nextCursorHeader, mediaCursor{takenAt: last.TakenAt, id: last.ID}.String())
	}
	var body any = items
	if !includeTile {
		plain := make([]mediaItem, len(items))
		for i, m := range items {
			plain[i] = m.mediaItem
		}
		body = plain
	}
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Warn("media: encode list failed", "err", err)
	}
}

var maxUploadBodyBytes int64 = 4 << 30 // var so tests can lower it

// uploadFormMaxMemory is how much of a multipart form is kept in memory; the rest is spooled to
// temp files. A var so tests can force spooling.
var uploadFormMaxMemory int64 = 32 << 20

// uploadWorkTimeout bounds what an upload does once its body is read: storing its files, then the
// GPS matcher, trip detection and the album insert. That work goes on after the client stops
// waiting (Upload), so this is what ends a batch that hangs. On the hosted server a 512 MiB batch
// of photos took about 90 s, a 2 GB video about a minute, and an MJPEG AVI was transcoded at about
// 4.6 MiB/s, so an hour leaves room for the largest file the Upload page sends on a busy day.
// frontend/nginx.conf waits as long for the answer. A var so tests can shorten it.
var uploadWorkTimeout = time.Hour

func (h *MediaHandler) Upload(w http.ResponseWriter, r *http.Request) {
	ownerID := auth.MustUser(r.Context()).ID
	start := time.Now()
	// ContentLength is -1 for chunked bodies; nginx/Caddy limits apply before this point.
	slog.Info("upload: request received", "owner", ownerID, "content_length", r.ContentLength, "limit", maxUploadBodyBytes)

	batchZone, ok := uploadZone(w, r)
	if !ok {
		return
	}
	albumID, ok := h.uploadAlbum(w, r, ownerID)
	if !ok {
		return
	}
	// The zone is chosen before the body is read: a failure then costs no upload.
	registrar, err := h.registrar.forOwner(r.Context(), ownerID, batchZone)
	if err != nil {
		slog.Error("upload: camera zone lookup failed", "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBodyBytes)
	if err := r.ParseMultipartForm(uploadFormMaxMemory); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			slog.Warn("upload: request body too large", "owner", ownerID,
				"content_length", r.ContentLength, "limit", maxUploadBodyBytes)
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		if errors.Is(err, multipart.ErrMessageTooLarge) {
			// Go's form reader takes at most 1,000 parts (and 10 MiB of plain fields), whatever
			// the body's size. The Upload page sends two parts a file, the file and its file_mtime,
			// so at most 400 files a request (MAX_BATCH_FILES in frontend/src/lib/uploadBatches.ts).
			slog.Warn("upload: form has too many parts", "owner", ownerID,
				"content_length", r.ContentLength, "elapsed", time.Since(start), "err", err)
			http.Error(w, "too many parts in one upload: at most 1000, two a file with its file_mtime",
				http.StatusRequestEntityTooLarge)
			return
		}
		// Includes client disconnects and a full temp dir while spooling parts to disk.
		slog.Warn("upload: parse multipart form failed", "owner", ownerID,
			"content_length", r.ContentLength, "elapsed", time.Since(start), "err", err)
		http.Error(w, "parse form", http.StatusBadRequest)
		return
	}
	// net/http removes spooled parts only for the request it created, and RequireUser hands us a
	// copy (r.WithContext), so without this every upload would stay in the temp dir for good.
	defer func() {
		if err := r.MultipartForm.RemoveAll(); err != nil {
			slog.Error("upload: remove multipart temp files failed", "err", err)
		}
	}()

	files := r.MultipartForm.File["files"]
	if len(files) == 0 {
		slog.Warn("upload: no files in form", "owner", ownerID)
		http.Error(w, "no files", http.StatusBadRequest)
		return
	}
	slog.Info("upload: form parsed", "owner", ownerID, "files", len(files), "elapsed", time.Since(start))

	// The files are on this server now. A proxy that stops waiting for the answer (nginx's
	// proxy_read_timeout), a closed tab or a dropped connection cancels the request's context. On
	// that context the file being stored would fail, every later one at its first query ("load
	// clock rules: context canceled"), and the matcher, trip detection and album insert would not
	// run, while the client counts the whole batch as failed. So the batch is finished on a
	// context the client's leaving cannot cancel, and uploading the same files again skips what
	// it stored.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), uploadWorkTimeout)
	defer cancel()

	mtimes := r.MultipartForm.Value["file_mtime"]

	var uploaded, skipped, failed []string
	var mediaIDs []string // uploaded and duplicate files alike, for the album
	timeReport := newTimeReport(registrar.cameraZone)
	for i, fh := range files {
		if err := ctx.Err(); err != nil {
			// Past uploadWorkTimeout every further file would fail at its first query: say it once.
			for _, rest := range files[i:] {
				failed = append(failed, rest.Filename)
			}
			slog.Error("upload: time limit reached, the remaining files were not stored",
				"limit", uploadWorkTimeout, "handled", i, "not_stored", len(files)-i, "err", err)
			break
		}
		fileStart := time.Now()
		f, err := fh.Open()
		if err != nil {
			slog.Error("upload: open multipart file failed", "file", fh.Filename, "err", err)
			failed = append(failed, fh.Filename)
			continue
		}

		var fallbackMtime *time.Time
		if i < len(mtimes) {
			if ms, err := strconv.ParseInt(mtimes[i], 10, 64); err == nil {
				t := time.UnixMilli(ms)
				fallbackMtime = &t
			}
		}

		registered, err := registrar.registerMedia(ctx, ownerID, f, fh.Size, fh.Filename, fallbackMtime)
		f.Close()
		if err != nil {
			slog.Error("upload: register media failed", "file", fh.Filename, "size", fh.Size, "err", err)
			failed = append(failed, fh.Filename)
			continue
		}
		mediaIDs = append(mediaIDs, registered.mediaID)
		if registered.inserted {
			uploaded = append(uploaded, fh.Filename)
			timeReport.add(fh.Filename, registered)
			slog.Info("upload: file stored", "file", fh.Filename, "size", fh.Size, "elapsed", time.Since(fileStart))
		} else {
			skipped = append(skipped, fh.Filename)
			slog.Info("upload: duplicate skipped", "file", fh.Filename, "size", fh.Size)
		}
	}

	if len(uploaded) > 0 {
		if err := h.runMatcher(ctx, h.matcherPool, ownerID, h.matchWindow, true); err != nil {
			slog.Error("upload: GPS matcher failed", "err", err)
			http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusInternalServerError)
			return
		}
		if err := h.runTripDetect(ctx, h.registrar.db, ownerID, h.tripGapHours); err != nil {
			slog.Error("upload: trip detect failed", "err", err)
			http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusInternalServerError)
			return
		}
	}

	var albumAdded int64
	if albumID != "" && len(mediaIDs) > 0 {
		// Duplicates go in too, so re-uploading a folder into an album fills it.
		tag, err := h.db.Exec(ctx, `
			INSERT INTO album_media (album_id, media_id, owner_id)
			SELECT $1, unnest($2::uuid[]), $3
			ON CONFLICT DO NOTHING`, albumID, mediaIDs, ownerID)
		if err != nil {
			slog.Error("upload: add to album failed", "album_id", albumID, "media", len(mediaIDs), "err", err)
			http.Error(w, `{"error":"add to album failed"}`, http.StatusInternalServerError)
			return
		}
		albumAdded = tag.RowsAffected()
	}

	slog.Info("upload: done", "owner", ownerID, "uploaded", len(uploaded), "duplicates", len(skipped),
		"failed", len(failed), "album_id", albumID, "album_added", albumAdded, "elapsed", time.Since(start))
	resp := map[string]any{"uploaded": uploaded, "skipped": skipped, "failed": failed, "time_report": timeReport}
	if albumID != "" {
		resp["album_added"] = albumAdded
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(resp)
}

// maxKnownHashes caps one known-hashes request, as maxListLimit caps a media page.
const maxKnownHashes = 5000

var fileHashPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// KnownHashes reports which of the given file hashes (see mediaHash) the caller's own library
// already holds, as {"known": {hash: media ID}}, so the Upload page sends only new files and can
// still add the rest to an album. Dedup is per owner, so shared media never count.
func (h *MediaHandler) KnownHashes(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Hashes []string `json:"hashes"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if len(req.Hashes) == 0 || len(req.Hashes) > maxKnownHashes {
		http.Error(w, fmt.Sprintf("hashes: want 1-%d", maxKnownHashes), http.StatusBadRequest)
		return
	}
	for _, hash := range req.Hashes {
		if !fileHashPattern.MatchString(hash) {
			http.Error(w, "hashes: want 64 lower-case hex characters each", http.StatusBadRequest)
			return
		}
	}

	rows, err := h.db.Query(r.Context(),
		`SELECT file_hash, id FROM media WHERE owner_id = $1 AND file_hash = ANY($2)`,
		auth.MustUser(r.Context()).ID, req.Hashes)
	if err != nil {
		slog.Error("media: known hashes query failed", "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	known := map[string]string{}
	for rows.Next() {
		var hash, id string
		if err := rows.Scan(&hash, &id); err != nil {
			slog.Error("media: known hashes row scan failed", "err", err)
			http.Error(w, "db error", http.StatusInternalServerError)
			return
		}
		known[hash] = id
	}
	if err := rows.Err(); err != nil {
		slog.Error("media: known hashes rows failed", "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"known": known})
}

// uploadZone returns the upload's ?camera_timezone: the zone its files' camera clocks show, which
// outranks the owner's setting and CAMERA_TIMEZONE, nil when the param is absent. It is a query param,
// like album_id, so a name this server cannot load is 400 with the body unread.
func uploadZone(w http.ResponseWriter, r *http.Request) (*time.Location, bool) {
	q := r.URL.Query()
	if !q.Has("camera_timezone") {
		return nil, true
	}
	loc, err := ingest.LoadZone(q.Get("camera_timezone"))
	if err != nil {
		http.Error(w, "camera_timezone: "+err.Error(), http.StatusBadRequest)
		return nil, false
	}
	return loc, true
}

// uploadAlbum returns the canonical ?album_id, or "" when the param is absent. It is a query
// param, not a form field, so membership is settled before the (up to 4 GiB) body is read: a
// malformed ID or an album the caller is not a member of gets 404 with the body unread.
func (h *MediaHandler) uploadAlbum(w http.ResponseWriter, r *http.Request, ownerID string) (string, bool) {
	q := r.URL.Query()
	if !q.Has("album_id") {
		return "", true
	}
	albumID, ok := auth.CanonicalUUID(q.Get("album_id"))
	if !ok {
		http.Error(w, "not found", http.StatusNotFound)
		return "", false
	}
	var member bool
	if err := h.db.QueryRow(r.Context(),
		`SELECT EXISTS (SELECT 1 FROM album_members WHERE album_id = $1 AND user_id = $2)`,
		albumID, ownerID).Scan(&member); err != nil {
		slog.Error("upload: album membership lookup failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return "", false
	}
	if !member {
		http.Error(w, "not found", http.StatusNotFound)
		return "", false
	}
	return albumID, true
}

type viewSettingsRequest struct {
	InitialYaw   *float64 `json:"initial_yaw"`
	InitialPitch *float64 `json:"initial_pitch"`
	InitialFov   *float64 `json:"initial_fov"`
}

// updateViewSettingsSQL stores an own item's 360° default view and, when it changed on a 360° item,
// queues the item's derivatives again in the same statement (requeueDeriveSQL's upsert): its tile
// is a view at that default. The item's row is locked before the task's, as the derive loop's
// commit locks them. It returns whether the item was found, and whether its tile is made again.
const updateViewSettingsSQL = `
	WITH old AS (
		SELECT id, media_type, initial_yaw, initial_pitch, initial_fov FROM media
		WHERE id = $4 AND owner_id = $5
		FOR NO KEY UPDATE
	), updated AS (
		UPDATE media m SET initial_yaw = $1, initial_pitch = $2, initial_fov = $3
		FROM old WHERE m.id = old.id
		RETURNING m.id
	), requeued AS (
		INSERT INTO ml_task (media_id, kind)
		SELECT id, 'derive' FROM old
		WHERE media_type IN ('photo_360', 'video_360')
		  AND (initial_yaw, initial_pitch, initial_fov) IS DISTINCT FROM ($1::float8, $2::float8, $3::float8)
		ON CONFLICT (media_id, kind, model) DO UPDATE
		SET state = 'ready', attempts = 0, run_at = now(),
		    lease_id = NULL, run_id = NULL, locked_until = NULL, last_error = NULL
		RETURNING media_id
	)
	SELECT EXISTS (SELECT 1 FROM updated), EXISTS (SELECT 1 FROM requeued)`

func (h *MediaHandler) UpdateViewSettings(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	canonical, ok := auth.CanonicalUUID(id)
	if !ok {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}

	var req viewSettingsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}

	var found, requeued bool
	if err := h.db.QueryRow(r.Context(), updateViewSettingsSQL,
		req.InitialYaw, req.InitialPitch, req.InitialFov, canonical, auth.MustUser(r.Context()).ID,
	).Scan(&found, &requeued); err != nil {
		slog.Error("media: update view settings failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if !found {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if requeued {
		wakeDeriveLoop()
	}

	w.WriteHeader(http.StatusNoContent)
}

type orientationKeyframe struct {
	Time  float64 `json:"time"`
	Yaw   float64 `json:"yaw"`
	Pitch float64 `json:"pitch"`
	Fov   float64 `json:"fov"`
}

func (h *MediaHandler) GetKeyframes(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")

	// Foreign and missing IDs both yield [], so they stay indistinguishable.
	rows, err := h.db.Query(r.Context(),
		`SELECT k.time_seconds, k.yaw, k.pitch, k.fov
		 FROM video_keyframes k JOIN media m ON m.id = k.media_id
		 WHERE k.media_id=$1 AND `+readableMediaCond("m", 2)+`
		 ORDER BY k.time_seconds ASC`,
		id, auth.MustUser(r.Context()).ID,
	)
	if err != nil {
		slog.Error("media: get keyframes query failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	keyframes := []orientationKeyframe{}
	for rows.Next() {
		var kf orientationKeyframe
		if err := rows.Scan(&kf.Time, &kf.Yaw, &kf.Pitch, &kf.Fov); err != nil {
			slog.Error("media: keyframe row scan failed", "id", id, "err", err)
			continue
		}
		keyframes = append(keyframes, kf)
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(keyframes)
}

func (h *MediaHandler) ReplaceKeyframes(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")

	var keyframes []orientationKeyframe
	if err := json.NewDecoder(r.Body).Decode(&keyframes); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}

	tx, err := h.pool.Begin(r.Context())
	if err != nil {
		slog.Error("media: replace keyframes begin tx failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer tx.Rollback(r.Context())

	var one int
	if err := tx.QueryRow(r.Context(),
		`SELECT 1 FROM media WHERE id=$1 AND owner_id=$2 FOR UPDATE`, id, auth.MustUser(r.Context()).ID,
	).Scan(&one); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		slog.Error("media: replace keyframes owner check failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	if _, err := tx.Exec(r.Context(),
		`DELETE FROM video_keyframes WHERE media_id=$1`, id,
	); err != nil {
		slog.Error("media: delete keyframes failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	for _, kf := range keyframes {
		if _, err := tx.Exec(r.Context(),
			`INSERT INTO video_keyframes (media_id, time_seconds, yaw, pitch, fov) VALUES ($1, $2, $3, $4, $5)`,
			id, kf.Time, kf.Yaw, kf.Pitch, kf.Fov,
		); err != nil {
			slog.Error("media: insert keyframe failed", "id", id, "err", err)
			http.Error(w, "db error", http.StatusInternalServerError)
			return
		}
	}

	if err := tx.Commit(r.Context()); err != nil {
		slog.Error("media: replace keyframes commit failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// GetURL returns a readable item's original and, once the derive loop made it, its preview: a
// 2048-px JPEG without metadata, which any browser shows (a HEIC's original only Safari does). Both
// URLs last 15 minutes: a preview is nearly the photo itself.
func (h *MediaHandler) GetURL(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")

	var storageKey string
	var previewKey *string
	err := h.db.QueryRow(r.Context(),
		`SELECT m.storage_key, d.storage_key FROM media m
		 LEFT JOIN media_derivative d ON d.media_id = m.id AND d.kind = 'preview'
		 WHERE m.id=$1 AND `+readableMediaCond("m", 2), id, auth.MustUser(r.Context()).ID,
	).Scan(&storageKey, &previewKey)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}

	url, err := h.storage.PresignGet(r.Context(), storageKey)
	if err != nil {
		slog.Error("media: presign failed", "id", id, "key", storageKey, "err", err)
		http.Error(w, "presign error", http.StatusInternalServerError)
		return
	}
	var previewURL *string
	if previewKey != nil {
		p, err := h.storage.PresignGet(r.Context(), *previewKey)
		if err != nil {
			slog.Error("media: presign preview failed", "id", id, "key", *previewKey, "err", err)
			http.Error(w, "presign error", http.StatusInternalServerError)
			return
		}
		previewURL = &p
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]*string{"url": &url, "preview_url": previewURL})
}

type locationRequest struct {
	Lat float64 `json:"lat"`
	Lng float64 `json:"lng"`
}

func (h *MediaHandler) UpdateLocation(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	ownerID := auth.MustUser(r.Context()).ID

	var req locationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid body", http.StatusBadRequest)
		return
	}
	if req.Lat < -90 || req.Lat > 90 {
		http.Error(w, "lat out of range", http.StatusBadRequest)
		return
	}
	if req.Lng < -180 || req.Lng > 180 {
		http.Error(w, "lng out of range", http.StatusBadRequest)
		return
	}

	tx, err := h.pool.Begin(r.Context())
	if err != nil {
		slog.Error("media: update location begin tx failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer tx.Rollback(r.Context())

	var takenAt *time.Time
	if err := tx.QueryRow(r.Context(),
		`SELECT taken_at FROM media WHERE id = $1 AND owner_id = $2 FOR UPDATE`, id, ownerID,
	).Scan(&takenAt); err != nil {
		if err == pgx.ErrNoRows {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		slog.Error("media: update location query failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	if _, err := tx.Exec(r.Context(),
		`UPDATE media
		 SET location       = ST_SetSRID(ST_MakePoint($1, $2), 4326),
		     gps_source     = 'manual',
		     gps_confidence = 1.0
		 WHERE id = $3 AND owner_id = $4`,
		req.Lng, req.Lat, id, ownerID,
	); err != nil {
		slog.Error("media: update location update failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	if takenAt != nil {
		if _, err := tx.Exec(r.Context(),
			`INSERT INTO gps_tracks (owner_id, source, recorded_at, location)
			 VALUES ($1, 'manual', $2, ST_SetSRID(ST_MakePoint($3, $4), 4326))
			 ON CONFLICT (owner_id, source, recorded_at) DO UPDATE SET location = EXCLUDED.location`,
			ownerID, *takenAt, req.Lng, req.Lat,
		); err != nil {
			slog.Error("media: update location gps_tracks insert failed", "id", id, "err", err)
			http.Error(w, "db error", http.StatusInternalServerError)
			return
		}
	}

	if err := tx.Commit(r.Context()); err != nil {
		slog.Error("media: update location commit failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	if takenAt != nil {
		if err := h.runMatcher(r.Context(), h.matcherPool, ownerID, h.matchWindow, true); err != nil {
			slog.Error("media: GPS matcher failed after manual location update", "id", id, "err", err)
		}
	}

	w.WriteHeader(http.StatusNoContent)
}

func (h *MediaHandler) Delete(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	ownerID := auth.MustUser(r.Context()).ID

	tx, err := h.pool.Begin(r.Context())
	if err != nil {
		slog.Error("media: delete begin tx failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer tx.Rollback(r.Context())

	// The row is locked first, as the derive loop locks it before it stores derivatives: a result
	// it is storing now is committed before the keys below are read, and one it stores later finds
	// no item.
	var storageKey string
	if err = tx.QueryRow(r.Context(),
		`SELECT storage_key FROM media WHERE id = $1 AND owner_id = $2 FOR UPDATE`, id, ownerID,
	).Scan(&storageKey); err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	// Their rows go with the item's (ON DELETE CASCADE); their objects are deleted below.
	var derivedKeys []string
	if err = tx.QueryRow(r.Context(),
		`SELECT coalesce(array_agg(storage_key ORDER BY kind), '{}') FROM media_derivative WHERE media_id = $1`, id,
	).Scan(&derivedKeys); err != nil {
		slog.Error("media: delete derivatives lookup failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	if _, err = tx.Exec(r.Context(),
		`DELETE FROM media WHERE id = $1 AND owner_id = $2`, id, ownerID,
	); err != nil {
		slog.Error("media: delete db failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	if err = tx.Commit(r.Context()); err != nil {
		slog.Error("media: delete commit failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}

	// The row is gone: the objects go too even if the client has, so nothing is left unreferenced.
	ctx := context.WithoutCancel(r.Context())
	for _, key := range append([]string{storageKey}, derivedKeys...) {
		if err = h.storage.Delete(ctx, key); err != nil {
			slog.Error("media: S3 delete failed — DB row removed, object orphaned", "id", id, "key", key, "err", err)
		}
	}

	w.WriteHeader(http.StatusNoContent)
}
