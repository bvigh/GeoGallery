package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/bvigh/geogallery/internal/auth"
	"github.com/bvigh/geogallery/internal/storage"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// SlideshowHandler serves saved slideshows (#103, docs/slideshow.md "Step 2"): a named, ordered
// list of an album's items with settings for the whole show, made by one member (its author) and
// watched by every member.
//
// A slideshow grants no access. Every route checks membership of the slideshow's album, and an
// entry can only name an item of that album (a foreign key to album_media), which every member
// reads already; so no route needs readableMediaCond beyond membership. Only the author changes a
// slideshow; the album's owner may also delete it. A caller who is not a member gets 404, and a
// member attempting the author's action 403, as on the album routes. Nothing here writes to media
// or video_keyframes, and nothing reads gps_tracks: the corner map shows only the entries' items.
type SlideshowHandler struct {
	db      slideshowDB
	storage tileSigner
}

// slideshowDB is what the handler needs of the pool; a test hands in a fake.
type slideshowDB interface {
	Begin(ctx context.Context) (pgx.Tx, error)
	BeginTx(ctx context.Context, opts pgx.TxOptions) (pgx.Tx, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// tileSigner signs a tile's URL (#98) for the editor's strip.
type tileSigner interface {
	PresignGetTile(ctx context.Context, key string) (string, error)
}

// slideshowQuerier reads inside a transaction or straight from the pool.
type slideshowQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func NewSlideshowHandler(db *pgxpool.Pool, s *storage.Client) *SlideshowHandler {
	return &SlideshowHandler{db: db, storage: s}
}

// slideshowSummary is one slideshow as a member of its album sees it in the album's list.
type slideshowSummary struct {
	ID        string  `json:"id"`
	AlbumID   string  `json:"album_id"`
	Name      string  `json:"name"`
	OwnerID   string  `json:"owner_id"`   // the author
	OwnerName *string `json:"owner_name"` // display_name, else email; null when the author has neither
	IsAuthor  bool    `json:"is_author"`  // only the author changes it
	CanDelete bool    `json:"can_delete"` // the author or the album's owner
	// EntryCount and LengthS: the entries, and their length in seconds as far as it is known
	// (slideshowFrom).
	EntryCount int       `json:"entry_count"`
	LengthS    float64   `json:"length_s"`
	CreatedAt  time.Time `json:"created_at"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// slideshowDetail is GET /api/slideshows/{id}: the summary, the album's name, the settings, and
// the entries in show order. photo_s and an entry's duration_s are REAL columns, read as float32
// so that 2.3 goes out as 2.3 and not as its float64 widening.
type slideshowDetail struct {
	slideshowSummary
	AlbumName  string           `json:"album_name"`
	Version    int              `json:"version"`
	PhotoS     float32          `json:"photo_s"`
	Transition string           `json:"transition"`
	AutoMotion bool             `json:"auto_motion"`
	VideoSound bool             `json:"video_sound"`
	Trail      bool             `json:"trail"`
	Entries    []slideshowEntry `json:"entries"`
}

// slideshowSaved answers PUT /api/slideshows/{id}: the slideshow as stored, and how many entries
// were left out because their item had left the album.
type slideshowSaved struct {
	slideshowDetail
	Dropped int `json:"dropped"`
}

// slideshowEntry is one stored entry, with its item. Item is a slideshowItem, or with include=tile a
// slideshowItemWithTile, whose tile is null until the derive loop has made it.
type slideshowEntry struct {
	MediaID    string          `json:"media_id"`
	DurationS  *float32        `json:"duration_s"`
	ClipStartS *float64        `json:"clip_start_s"`
	ClipEndS   *float64        `json:"clip_end_s"`
	Sound      *bool           `json:"sound"`
	Motion     json.RawMessage `json:"motion"` // the stored array, or null
	Item       any             `json:"item"`
}

// slideshowItem is what the player and the editor read of an entry's item. There is no presigned
// URL: a show can outlast one, so the player asks for each entry's URL as it needs it.
type slideshowItem struct {
	ID           string     `json:"id"`
	Filename     string     `json:"filename"`
	MediaType    string     `json:"media_type"`
	Lat          *float64   `json:"lat"`
	Lng          *float64   `json:"lng"`
	Confidence   *float64   `json:"gps_confidence"` // the corner map's colours
	TakenAt      *time.Time `json:"taken_at"`
	OwnerID      string     `json:"owner_id"`
	OwnerName    *string    `json:"owner_name"` // the item owner's display_name, else email
	InitialYaw   *float64   `json:"initial_yaw"`
	InitialPitch *float64   `json:"initial_pitch"`
	InitialFov   *float64   `json:"initial_fov"`
	DurationSec  *float64   `json:"duration_sec"`
	WidthPx      *int       `json:"width_px"`
	HeightPx     *int       `json:"height_px"`
}

type slideshowItemWithTile struct {
	slideshowItem
	Tile *mediaTile `json:"tile"`
}

// slideshowFrom joins a slideshow ss to its album a, its author u and the caller's membership
// ($1), so a slideshow of an album the caller is not in is never found, and computes c: the entry
// count and the length. A photo counts its own duration, else the slideshow's photo_s. A video
// counts its clip: from clip_start_s (else 0) to clip_end_s clamped to duration_sec, or to
// duration_sec without an end; LEAST skips a NULL, so a video whose end is unknown counts nothing.
// The REAL durations are widened to float8, and the sum is rounded to the millisecond so that their
// widening does not show (2.3 rather than 2.299999952).
const slideshowFrom = `
	FROM slideshows ss
	JOIN album_members mem ON mem.album_id = ss.album_id AND mem.user_id = $1
	JOIN albums a ON a.id = ss.album_id
	JOIN users u ON u.id = ss.owner_id
	CROSS JOIN LATERAL (
		SELECT COUNT(*) AS entry_count,
		       ROUND(COALESCE(SUM(CASE
		           WHEN m.media_type IN ('photo', 'photo_360') THEN COALESCE(e.duration_s, ss.photo_s)::float8
		           ELSE GREATEST(LEAST(e.clip_end_s, m.duration_sec) - COALESCE(e.clip_start_s, 0), 0)
		       END), 0)::numeric, 3)::float8 AS length_s
		FROM slideshow_entries e JOIN media m ON m.id = e.media_id
		WHERE e.slideshow_id = ss.id) c`

// slideshowSummaryColumns are a slideshowSummary's columns, from slideshowFrom; $1 is the caller.
const slideshowSummaryColumns = `ss.id, ss.album_id, ss.name, ss.owner_id, COALESCE(u.display_name, u.email),
	ss.owner_id = $1, (ss.owner_id = $1 OR a.owner_id = $1), c.entry_count, c.length_s, ss.created_at, ss.updated_at`

// slideshowListSQL lists album $2's slideshows to its member $1, newest first.
const slideshowListSQL = `SELECT ` + slideshowSummaryColumns + slideshowFrom + `
	WHERE ss.album_id = $2
	ORDER BY ss.created_at DESC, ss.id`

// slideshowDetailSQL reads slideshow $2 to $1, a member of its album; no row otherwise.
const slideshowDetailSQL = `SELECT ` + slideshowSummaryColumns + `,
	a.name, ss.version, ss.photo_s, ss.transition, ss.auto_motion, ss.video_sound, ss.trail` + slideshowFrom + `
	WHERE ss.id = $2`

// slideshowEntriesSQL reads slideshow $1's entries in show order, each with its item, the item's
// owner and its tile when one was made. Membership was checked by slideshowDetailSQL in the same
// transaction.
const slideshowEntriesSQL = `
	SELECT e.media_id, e.duration_s, e.clip_start_s, e.clip_end_s, e.sound, e.motion,
	       m.id, m.filename, m.media_type, ST_Y(m.location::geometry), ST_X(m.location::geometry),
	       m.gps_confidence, m.taken_at, m.owner_id, COALESCE(u.display_name, u.email),
	       m.initial_yaw, m.initial_pitch, m.initial_fov, m.duration_sec, m.width_px, m.height_px,
	       d.storage_key, d.width_px, d.height_px
	FROM slideshow_entries e
	JOIN media m ON m.id = e.media_id
	JOIN users u ON u.id = m.owner_id
	LEFT JOIN media_derivative d ON d.media_id = e.media_id AND d.kind = 'tile'
	WHERE e.slideshow_id = $1
	ORDER BY e.position`

// slideshowTripSQL reports whether trip $1 is $2's: trips are personal, so a trip_id only ever
// resolves to the caller's own trip.
const slideshowTripSQL = `SELECT EXISTS (SELECT 1 FROM trips WHERE id = $1 AND owner_id = $2)`

// slideshowInsertSQL makes slideshow $3 in album $1 by $2, with the default settings. Its foreign
// key to album_members refuses it when $2 left the album since the membership check.
const slideshowInsertSQL = `INSERT INTO slideshows (album_id, owner_id, name) VALUES ($1, $2, $3) RETURNING id`

// slideshowSelectionCountSQL counts the album's items a new slideshow would start with: conds on
// album_media held and media m (newSlideshowSelection).
func slideshowSelectionCountSQL(conds []string) string {
	return `SELECT COUNT(*) FROM album_media held JOIN media m ON m.id = held.media_id WHERE ` +
		strings.Join(conds, " AND ")
}

// slideshowSelectionInsertSQL stores the selection (conds, as for slideshowSelectionCountSQL) as
// slideshow $showArg's entries in album $albumArg, by capture time, undated last, and returns how
// many items the selection held and how many it stored. Counting and storing in one statement
// means an item added meanwhile cannot push a selection past maxSlideshowEntries unnoticed: past
// it, nothing is stored. The album_media rows are locked (FOR KEY SHARE, in media_id order) as
// they are read, so an item removed from the album meanwhile is either waited for and skipped or
// kept until the commit, and never fails the entries' foreign key. A removal of items, a member or
// the album can still deadlock with it, as with a save (slideshowItemsLockSQL); whichever side
// Postgres aborts runs again (retrySlideshowTx, AlbumHandler.execRemoval).
func slideshowSelectionInsertSQL(conds []string, albumArg, showArg int) string {
	return fmt.Sprintf(`
		WITH picked AS (
			SELECT held.media_id, m.taken_at
			FROM album_media held JOIN media m ON m.id = held.media_id
			WHERE %[1]s
			ORDER BY held.media_id
			FOR KEY SHARE OF held
		), ranked AS (
			SELECT media_id, ROW_NUMBER() OVER (ORDER BY taken_at ASC NULLS LAST, media_id) - 1 AS position,
			       COUNT(*) OVER () AS total
			FROM picked
		), stored AS (
			INSERT INTO slideshow_entries (slideshow_id, position, album_id, media_id)
			SELECT $%[3]d::uuid, position, $%[2]d::uuid, media_id FROM ranked WHERE total <= %[4]d
			RETURNING 1
		)
		SELECT COALESCE((SELECT MAX(total) FROM ranked), 0), (SELECT COUNT(*) FROM stored)`,
		strings.Join(conds, " AND "), albumArg, showArg, maxSlideshowEntries)
}

// newSlideshowSelection returns the conditions on album_media held and media m, with their args
// ($1 is the caller), for the items a new slideshow of album albumID starts with: the album's
// items that the Map's filters in q select (buildMediaFilter), and with a trip only the caller's
// items in it. albumArg is the album's argument number.
func newSlideshowSelection(q url.Values, me, albumID, tripID string) (conds []string, args []any, albumArg int) {
	conds, args = buildMediaFilter(q, me)
	args = append(args, albumID)
	albumArg = len(args)
	conds = append(conds, fmt.Sprintf("held.album_id = $%d", albumArg))
	if tripID != "" {
		args = append(args, tripID)
		conds = append(conds, fmt.Sprintf("m.owner_id = $1 AND m.trip_id = $%d", len(args)))
	}
	return conds, args, albumArg
}

// slideshowLockSQL locks slideshow $1 for a save by $2 and reads its album, whether $2 is its
// author and its version; no row when $2 is not a member of its album.
const slideshowLockSQL = `
	SELECT ss.album_id, ss.owner_id = $2, ss.version
	FROM slideshows ss
	JOIN album_members mem ON mem.album_id = ss.album_id AND mem.user_id = $2
	WHERE ss.id = $1
	FOR UPDATE OF ss`

// slideshowItemsLockSQL reads the media type of each of items $2 still in album $1, and locks
// their album_media rows (FOR KEY SHARE) in media_id order. While the save holds them none of those
// items can leave the album, so the entries it inserts never fail their foreign key, and a removal
// that starts later waits for the commit. A removal already under way can deadlock with the save
// instead: removing items deletes album_media rows in the order its scan meets them, and removing
// a member or the album deletes their album_media rows before the slideshows its cascade reaches
// next, one of which the save locked first (slideshowLockSQL). Whichever side Postgres aborts runs
// again (retrySlideshowTx, AlbumHandler.execRemoval).
const slideshowItemsLockSQL = `
	SELECT am.media_id, m.media_type
	FROM album_media am JOIN media m ON m.id = am.media_id
	WHERE am.album_id = $1 AND am.media_id = ANY($2::uuid[])
	ORDER BY am.media_id
	FOR KEY SHARE OF am`

const slideshowDeleteEntriesSQL = `DELETE FROM slideshow_entries WHERE slideshow_id = $1`

// slideshowInsertEntriesSQL stores the kept entries of slideshow $1 in album $2, numbered from 0
// in the order given. The join to album_media keeps out an item that left the album, as the
// foreign key would refuse it.
const slideshowInsertEntriesSQL = `
	INSERT INTO slideshow_entries (slideshow_id, position, album_id, media_id, duration_s, clip_start_s, clip_end_s, sound, motion)
	SELECT $1, ROW_NUMBER() OVER (ORDER BY e.ord) - 1, $2, e.media_id, e.duration_s, e.clip_start_s, e.clip_end_s, e.sound,
	       e.motion::jsonb
	FROM unnest($3::uuid[], $4::float8[], $5::float8[], $6::float8[], $7::bool[], $8::text[]) WITH ORDINALITY
	     AS e(media_id, duration_s, clip_start_s, clip_end_s, sound, motion, ord)
	JOIN album_media am ON am.album_id = $2 AND am.media_id = e.media_id`

const slideshowUpdateSQL = `
	UPDATE slideshows
	SET name = $2, photo_s = $3, transition = $4, auto_motion = $5, video_sound = $6, trail = $7,
	    version = version + 1, updated_at = NOW()
	WHERE id = $1`

// slideshowDeleteLookupSQL reads whether $2, a member of slideshow $1's album, is its author or the
// album's owner; no row when $2 is not a member.
const slideshowDeleteLookupSQL = `
	SELECT ss.owner_id = $2, a.owner_id = $2
	FROM slideshows ss
	JOIN album_members mem ON mem.album_id = ss.album_id AND mem.user_id = $2
	JOIN albums a ON a.id = ss.album_id
	WHERE ss.id = $1`

// slideshowDeleteSQL deletes slideshow $1 when $2 is its author or the album's owner.
const slideshowDeleteSQL = `
	DELETE FROM slideshows ss
	WHERE ss.id = $1
	  AND (ss.owner_id = $2 OR EXISTS (SELECT 1 FROM albums a WHERE a.id = ss.album_id AND a.owner_id = $2))`

// slideshowIDParam returns the canonical {id} path param, or writes 404 for a malformed one.
func slideshowIDParam(w http.ResponseWriter, r *http.Request) (string, bool) {
	id, ok := auth.CanonicalUUID(chi.URLParam(r, "id"))
	if !ok {
		http.Error(w, "not found", http.StatusNotFound)
	}
	return id, ok
}

func scanSlideshowSummary(dest *slideshowSummary) []any {
	return []any{&dest.ID, &dest.AlbumID, &dest.Name, &dest.OwnerID, &dest.OwnerName,
		&dest.IsAuthor, &dest.CanDelete, &dest.EntryCount, &dest.LengthS, &dest.CreatedAt, &dest.UpdatedAt}
}

// load reads slideshow id as GET /api/slideshows/{id} returns it to me, with the items' tiles when
// tiles is set; found is false when there is no such slideshow in an album me is a member of.
// Read inside one transaction, the entries agree with the count.
func (h *SlideshowHandler) load(ctx context.Context, q slideshowQuerier, me, id string, tiles bool) (slideshowDetail, bool, error) {
	var s slideshowDetail
	dest := append(scanSlideshowSummary(&s.slideshowSummary),
		&s.AlbumName, &s.Version, &s.PhotoS, &s.Transition, &s.AutoMotion, &s.VideoSound, &s.Trail)
	err := q.QueryRow(ctx, slideshowDetailSQL, me, id).Scan(dest...)
	if errors.Is(err, pgx.ErrNoRows) {
		return slideshowDetail{}, false, nil
	}
	if err != nil {
		return slideshowDetail{}, false, fmt.Errorf("read slideshow: %w", err)
	}

	rows, err := q.Query(ctx, slideshowEntriesSQL, id)
	if err != nil {
		return slideshowDetail{}, false, fmt.Errorf("query entries: %w", err)
	}
	defer rows.Close()
	s.Entries = []slideshowEntry{}
	for rows.Next() {
		var e slideshowEntry
		var it slideshowItem
		var motion []byte
		var tileKey *string
		var tileW, tileH *int
		if err := rows.Scan(&e.MediaID, &e.DurationS, &e.ClipStartS, &e.ClipEndS, &e.Sound, &motion,
			&it.ID, &it.Filename, &it.MediaType, &it.Lat, &it.Lng,
			&it.Confidence, &it.TakenAt, &it.OwnerID, &it.OwnerName,
			&it.InitialYaw, &it.InitialPitch, &it.InitialFov, &it.DurationSec, &it.WidthPx, &it.HeightPx,
			&tileKey, &tileW, &tileH); err != nil {
			return slideshowDetail{}, false, fmt.Errorf("scan entry: %w", err)
		}
		if motion != nil {
			e.Motion = motion
		}
		e.Item = it
		if tiles {
			withTile := slideshowItemWithTile{slideshowItem: it}
			if tileKey != nil && tileW != nil && tileH != nil {
				url, err := h.storage.PresignGetTile(ctx, *tileKey)
				if err != nil {
					// The entry stays, with the placeholder a tile not made yet has.
					slog.Error("slideshows: presign tile failed", "slideshow_id", id, "media_id", it.ID, "key", *tileKey, "err", err)
				} else {
					withTile.Tile = &mediaTile{URL: url, Width: *tileW, Height: *tileH}
				}
			}
			e.Item = withTile
		}
		s.Entries = append(s.Entries, e)
	}
	if err := rows.Err(); err != nil {
		return slideshowDetail{}, false, fmt.Errorf("read entries: %w", err)
	}
	return s, true, nil
}

// List returns album {id}'s slideshows to a member, newest first ([] when none); 404 otherwise.
func (h *SlideshowHandler) List(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := auth.MustUser(ctx).ID
	albumID, ok := albumIDParam(w, r)
	if !ok {
		return
	}
	role, err := albumRoleFor(ctx, h.db, albumID, me)
	if err != nil {
		slog.Error("slideshows: list role lookup failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if role == roleNone {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}

	rows, err := h.db.Query(ctx, slideshowListSQL, me, albumID)
	if err != nil {
		slog.Error("slideshows: list query failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()
	list := []slideshowSummary{}
	for rows.Next() {
		var s slideshowSummary
		if err := rows.Scan(scanSlideshowSummary(&s)...); err != nil {
			slog.Error("slideshows: list row scan failed", "album_id", albumID, "err", err)
			continue
		}
		list = append(list, s)
	}
	if err := rows.Err(); err != nil {
		slog.Error("slideshows: list rows failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	writeAlbumJSON(w, http.StatusOK, list)
}

// Get returns one slideshow with its entries to a member of its album (404 otherwise).
// include=tile adds each entry's item tile, for the editor's strip; without it there is no URL.
func (h *SlideshowHandler) Get(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := auth.MustUser(ctx).ID
	id, ok := slideshowIDParam(w, r)
	if !ok {
		return
	}
	tiles, err := parseSlideshowInclude(r.URL.Query())
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// One snapshot, so the entries agree with the count and the length.
	tx, err := h.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		slog.Error("slideshows: get begin tx failed", "slideshow_id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	show, found, err := h.load(ctx, tx, me, id, tiles)
	if err != nil {
		slog.Error("slideshows: get failed", "slideshow_id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if !found {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	writeAlbumJSON(w, http.StatusOK, show)
}

// slideshowTxAttempts is how often a slideshow's write transaction runs, from Begin, while it fails
// on a concurrent change of the album: as a deadlock victim (40P01), or on a foreign key violation
// (23503) when an item left the album during it. Removing items, a member or the album cascades
// into the entries (a member's or the album's into the slideshows too) while a save replaces them,
// and the two take their row locks in different orders; the album routes run again as well
// (AlbumHandler.execRemoval). Nothing is committed before Commit, so a retry applies the change
// once. A delete runs its one statement again on a deadlock alone (retryOnDeadlock in Delete):
// removing rows breaks no foreign key.
const slideshowTxAttempts = 3

// retrySlideshowTx runs attempt, again while it fails on a concurrent change of the album, at most
// slideshowTxAttempts times in all, and returns the last attempt's result. It is retryOnDeadlock's
// rule with the foreign key violation added; the capture time routes keep theirs.
func retrySlideshowTx[T any](what string, attempt func() (T, error)) (T, error) {
	for n := 1; ; n++ {
		out, err := attempt()
		if err == nil || n >= slideshowTxAttempts || !(isDeadlock(err) || isForeignKeyViolation(err)) {
			return out, err
		}
		slog.Warn("slideshows: "+what+" ran into a concurrent change of the album, running it again", "attempt", n, "err", err)
	}
}

// createResult is what one run of a create's transaction did.
type createResult struct {
	notMember bool   // the caller left the album since the membership check
	refusal   string // the 409's reason: the selection held no item, or too many
	show      slideshowDetail
}

// Create makes a slideshow of album {id}'s items: {"name", "trip_id"?}, with the Map's filters in
// the query string (dates, media types, owner, has_location). The entries are the album's items
// those filters select, by capture time, undated last; with trip_id only the caller's items in that
// trip of theirs. A selection of none, or of more than maxSlideshowEntries, is 409 with the reason
// and nothing is stored. A deadlock or an item leaving the album runs the transaction again
// (retrySlideshowTx), and after the last attempt is 409 "The album's items changed…". → 201 with
// the slideshow as Get returns it, without tiles.
func (h *SlideshowHandler) Create(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := auth.MustUser(ctx).ID
	albumID, ok := albumIDParam(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	if err := validateNewSlideshowQuery(q); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var in newSlideshowInput
	if !decodeStrictJSON(w, r, maxNewSlideshowBodyBytes, &in, "invalid body: want a JSON object with name and trip_id") {
		return
	}
	v, err := validateNewSlideshow(in)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	role, err := albumRoleFor(ctx, h.db, albumID, me)
	if err != nil {
		slog.Error("slideshows: create role lookup failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if role == roleNone {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if v.tripID != "" {
		var owns bool
		if err := h.db.QueryRow(ctx, slideshowTripSQL, v.tripID, me).Scan(&owns); err != nil {
			slog.Error("slideshows: create trip lookup failed", "album_id", albumID, "trip_id", v.tripID, "err", err)
			http.Error(w, "db error", http.StatusInternalServerError)
			return
		}
		if !owns {
			http.Error(w, "trip not found", http.StatusNotFound)
			return
		}
	}

	conds, args, albumArg := newSlideshowSelection(q, me, albumID, v.tripID)
	// Counted first, without locking anything, so that a selection of an album's 50,000 items is
	// refused before its rows are locked. slideshowSelectionInsertSQL counts again as it stores.
	var n int64
	if err := h.db.QueryRow(ctx, slideshowSelectionCountSQL(conds), args...).Scan(&n); err != nil {
		slog.Error("slideshows: create count failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if reason, refused := slideshowSelectionRefusal(n); refused {
		http.Error(w, reason, http.StatusConflict)
		return
	}

	res, err := retrySlideshowTx("create", func() (createResult, error) {
		return h.createTx(ctx, me, albumID, v.name, conds, args, albumArg)
	})
	switch {
	case isDeadlock(err) || isForeignKeyViolation(err):
		slog.Warn("slideshows: create kept running into concurrent changes of the album", "album_id", albumID, "err", err)
		http.Error(w, "The album's items changed while the slideshow was made. Try again.", http.StatusConflict)
		return
	case err != nil:
		slog.Error("slideshows: create failed", "album_id", albumID, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	case res.notMember:
		http.Error(w, "not found", http.StatusNotFound)
		return
	case res.refusal != "":
		http.Error(w, res.refusal, http.StatusConflict)
		return
	}
	slog.Info("slideshows: created", "slideshow_id", res.show.ID, "album_id", albumID, "by", me,
		"entries", res.show.EntryCount)
	writeAlbumJSON(w, http.StatusCreated, res.show)
}

// createTx runs a create's transaction once: the slideshow, then its entries, then the slideshow
// as Get returns it.
func (h *SlideshowHandler) createTx(ctx context.Context, me, albumID, name string, conds []string, args []any, albumArg int) (createResult, error) {
	tx, err := h.db.Begin(ctx)
	if err != nil {
		return createResult{}, fmt.Errorf("begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var id string
	err = tx.QueryRow(ctx, slideshowInsertSQL, albumID, me, name).Scan(&id)
	if isForeignKeyViolation(err) {
		return createResult{notMember: true}, nil
	}
	if err != nil {
		return createResult{}, fmt.Errorf("insert slideshow: %w", err)
	}
	entryArgs := append(append([]any{}, args...), id)
	var total, stored int64
	if err := tx.QueryRow(ctx, slideshowSelectionInsertSQL(conds, albumArg, len(entryArgs)), entryArgs...).
		Scan(&total, &stored); err != nil {
		return createResult{}, fmt.Errorf("insert entries: %w", err)
	}
	if reason, refused := slideshowSelectionRefusal(total); refused {
		return createResult{refusal: reason}, nil // the deferred rollback drops the slideshow again
	}
	show, found, err := h.load(ctx, tx, me, id, false)
	if err != nil {
		return createResult{}, err
	}
	if !found { // the caller is a member: the insert's foreign key said so
		return createResult{}, errors.New("read back: the new slideshow is not there")
	}
	if err := tx.Commit(ctx); err != nil {
		return createResult{}, fmt.Errorf("commit: %w", err)
	}
	return createResult{show: show}, nil
}

// saveOutcome is how a save's transaction ended without a database error.
type saveOutcome int

const (
	saveStored    saveOutcome = iota
	saveNotFound              // no such slideshow in an album the caller is in
	saveNotAuthor             // a member who is not its author
	saveStale                 // the body's version is not the stored one
	saveMisfit                // an entry does not fit its item's type
)

type saveResult struct {
	outcome saveOutcome
	version int    // the stored version, for saveStale
	reason  string // for saveMisfit
	saved   slideshowSaved
}

// Update replaces the whole slideshow: PUT /api/slideshows/{id}, its author only (a member 403,
// anyone else 404). The body is checked first (validateSlideshowSave: 400, 413 over 4 MiB). In the
// transaction: a version other than the stored one is 409 {"error":"stale_version","version":N}
// with nothing written; entries whose item has left the album are dropped and counted; an entry
// that does not fit its item's type is 400 with nothing written. A deadlock or an item leaving the
// album during the save runs it again (retrySlideshowTx), and after the last attempt is 409
// {"error":"items_changed"}. → 200 with the slideshow as Get returns it, and dropped.
func (h *SlideshowHandler) Update(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := auth.MustUser(ctx).ID
	id, ok := slideshowIDParam(w, r)
	if !ok {
		return
	}
	var in slideshowSaveInput
	if !decodeStrictJSON(w, r, maxSlideshowBodyBytes, &in,
		"invalid body: want a JSON object with version, name, photo_s, transition, auto_motion, video_sound, trail and entries") {
		return
	}
	v, err := validateSlideshowSave(in)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	res, err := retrySlideshowTx("save", func() (saveResult, error) {
		return h.saveTx(ctx, me, id, v)
	})
	switch {
	case isDeadlock(err) || isForeignKeyViolation(err):
		slog.Warn("slideshows: save kept running into concurrent changes of the album", "slideshow_id", id, "err", err)
		writeAlbumJSON(w, http.StatusConflict, map[string]string{"error": "items_changed"})
		return
	case err != nil:
		slog.Error("slideshows: save failed", "slideshow_id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	switch res.outcome {
	case saveNotFound:
		http.Error(w, "not found", http.StatusNotFound)
	case saveNotAuthor:
		http.Error(w, "only the slideshow's author can change it", http.StatusForbidden)
	case saveStale:
		writeAlbumJSON(w, http.StatusConflict, map[string]any{"error": "stale_version", "version": res.version})
	case saveMisfit:
		http.Error(w, res.reason, http.StatusBadRequest)
	default:
		writeAlbumJSON(w, http.StatusOK, res.saved)
	}
}

// saveTx runs a save's transaction once. It locks the slideshow, then the listed items' album_media
// rows, then replaces the entries and the settings; nothing it writes touches media or
// video_keyframes.
func (h *SlideshowHandler) saveTx(ctx context.Context, me, id string, v slideshowSave) (saveResult, error) {
	tx, err := h.db.Begin(ctx)
	if err != nil {
		return saveResult{}, fmt.Errorf("begin tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var albumID string
	var isAuthor bool
	var version int
	err = tx.QueryRow(ctx, slideshowLockSQL, id, me).Scan(&albumID, &isAuthor, &version)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return saveResult{outcome: saveNotFound}, nil
	case err != nil:
		return saveResult{}, fmt.Errorf("lock slideshow: %w", err)
	case !isAuthor:
		return saveResult{outcome: saveNotAuthor}, nil
	case version != v.version:
		return saveResult{outcome: saveStale, version: version}, nil
	}

	types, err := lockSlideshowItems(ctx, tx, albumID, v.entries)
	if err != nil {
		return saveResult{}, err
	}
	kept := make([]slideshowEntryValue, 0, len(v.entries))
	dropped := 0
	for i, e := range v.entries {
		mediaType, inAlbum := types[e.mediaID]
		if !inAlbum {
			dropped++
			continue
		}
		if err := slideshowEntryFitsItem(i+1, e, mediaType); err != nil {
			return saveResult{outcome: saveMisfit, reason: err.Error()}, nil
		}
		kept = append(kept, e)
	}

	if _, err := tx.Exec(ctx, slideshowDeleteEntriesSQL, id); err != nil {
		return saveResult{}, fmt.Errorf("delete entries: %w", err)
	}
	if len(kept) > 0 {
		if _, err := tx.Exec(ctx, slideshowInsertEntriesSQL, append([]any{id, albumID}, entryColumns(kept)...)...); err != nil {
			return saveResult{}, fmt.Errorf("insert entries: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, slideshowUpdateSQL, id, v.name, v.photoS, v.transition, v.autoMotion, v.videoSound, v.trail); err != nil {
		return saveResult{}, fmt.Errorf("update slideshow: %w", err)
	}
	show, found, err := h.load(ctx, tx, me, id, false)
	if err != nil {
		return saveResult{}, err
	}
	if !found { // locked above, so still there
		return saveResult{}, errors.New("read back: the slideshow is not there")
	}
	if err := tx.Commit(ctx); err != nil {
		return saveResult{}, fmt.Errorf("commit: %w", err)
	}
	if dropped > 0 {
		slog.Info("slideshows: saved without entries whose item left the album", "slideshow_id", id, "dropped", dropped)
	}
	return saveResult{outcome: saveStored, saved: slideshowSaved{slideshowDetail: show, Dropped: dropped}}, nil
}

// lockSlideshowItems locks the album_media rows of the entries' items still in album albumID
// (slideshowItemsLockSQL) and returns each one's media type by ID.
func lockSlideshowItems(ctx context.Context, tx pgx.Tx, albumID string, entries []slideshowEntryValue) (map[string]string, error) {
	types := map[string]string{}
	if len(entries) == 0 {
		return types, nil
	}
	// An item may have several entries; each is locked once.
	seen := map[string]bool{}
	ids := make([]string, 0, len(entries))
	for _, e := range entries {
		if !seen[e.mediaID] {
			seen[e.mediaID] = true
			ids = append(ids, e.mediaID)
		}
	}
	rows, err := tx.Query(ctx, slideshowItemsLockSQL, albumID, ids)
	if err != nil {
		return nil, fmt.Errorf("lock items: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var mediaID, mediaType string
		if err := rows.Scan(&mediaID, &mediaType); err != nil {
			return nil, fmt.Errorf("scan item: %w", err)
		}
		types[mediaID] = mediaType
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("lock items: %w", err)
	}
	return types, nil
}

// entryColumns returns the entries as the arrays slideshowInsertEntriesSQL unnests, $3 to $8.
func entryColumns(entries []slideshowEntryValue) []any {
	ids := make([]string, len(entries))
	durations := make([]*float64, len(entries))
	starts := make([]*float64, len(entries))
	ends := make([]*float64, len(entries))
	sounds := make([]*bool, len(entries))
	motions := make([]*string, len(entries))
	for i, e := range entries {
		ids[i], durations[i], starts[i], ends[i], sounds[i] = e.mediaID, e.durationS, e.clipStartS, e.clipEndS, e.sound
		if e.motion != nil {
			m := e.motion.json()
			motions[i] = &m
		}
	}
	return []any{ids, durations, starts, ends, sounds, motions}
}

// Delete removes slideshow {id}: its author or its album's owner (another member 403, anyone else
// 404). It needs a session, as deleting an album does. Its cascade takes the slideshow's entries
// by position, while removing items or a member from the album cascades into the entries item by
// item, so the two can deadlock: the statement runs again while Postgres aborts it as the victim
// (retryOnDeadlock; the removal runs again in AlbumHandler.execRemoval). It is one statement in a
// transaction of its own, so an aborted run deleted nothing.
func (h *SlideshowHandler) Delete(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	me := auth.MustUser(ctx).ID
	id, ok := slideshowIDParam(w, r)
	if !ok {
		return
	}
	var isAuthor, isAlbumOwner bool
	err := h.db.QueryRow(ctx, slideshowDeleteLookupSQL, id, me).Scan(&isAuthor, &isAlbumOwner)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		http.Error(w, "not found", http.StatusNotFound)
		return
	case err != nil:
		slog.Error("slideshows: delete lookup failed", "slideshow_id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	case !isAuthor && !isAlbumOwner:
		http.Error(w, "only the slideshow's author or the album's owner can delete it", http.StatusForbidden)
		return
	}

	tag, err := retryOnDeadlock("slideshows: delete", func() (pgconn.CommandTag, error) {
		return h.db.Exec(ctx, slideshowDeleteSQL, id, me)
	})
	if err != nil {
		slog.Error("slideshows: delete failed", "slideshow_id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if tag.RowsAffected() == 0 { // deleted meanwhile, or its author left the album
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	slog.Info("slideshows: deleted", "slideshow_id", id, "by", me, "as_author", isAuthor)
	w.WriteHeader(http.StatusNoContent)
}
