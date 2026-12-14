package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bvigh/geogallery/internal/auth"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// slideshowFixture is the albums fixture (alice owns the family album, bob is a member, carol is in
// no album) behind a router that serves the slideshow routes, then the album routes, then the rest.
type slideshowFixture struct {
	*albumsFixture
	shows http.Handler
}

func newSlideshowFixture(t *testing.T) *slideshowFixture {
	t.Helper()
	f := &slideshowFixture{albumsFixture: newAlbumsFixture(t)}
	h := &SlideshowHandler{db: f.pool, storage: f.store}
	r := chi.NewRouter()
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			u := auth.User{ID: r.Header.Get(testUserHeader), Role: "user"}
			next.ServeHTTP(w, r.WithContext(auth.WithUser(r.Context(), u, auth.MethodSession)))
		})
	})
	r.Get("/api/albums/{id}/slideshows", h.List)
	r.Post("/api/albums/{id}/slideshows", h.Create)
	r.Get("/api/slideshows/{id}", h.Get)
	r.Put("/api/slideshows/{id}", h.Update)
	r.Delete("/api/slideshows/{id}", h.Delete)
	r.NotFound(f.api.ServeHTTP)
	f.shows = r
	return f
}

// testShow decodes a slideshow as GET, POST and PUT return it.
type testShow struct {
	slideshowSummary
	AlbumName  string          `json:"album_name"`
	Version    int             `json:"version"`
	PhotoS     float64         `json:"photo_s"`
	Transition string          `json:"transition"`
	AutoMotion bool            `json:"auto_motion"`
	VideoSound bool            `json:"video_sound"`
	Trail      bool            `json:"trail"`
	Entries    []testShowEntry `json:"entries"`
	Dropped    *int            `json:"dropped"`
}

type testShowEntry struct {
	MediaID    string          `json:"media_id"`
	DurationS  *float64        `json:"duration_s"`
	ClipStartS *float64        `json:"clip_start_s"`
	ClipEndS   *float64        `json:"clip_end_s"`
	Sound      *bool           `json:"sound"`
	Motion     json.RawMessage `json:"motion"`
	Item       struct {
		slideshowItem
		Tile *mediaTile `json:"tile"`
	} `json:"item"`
}

func (s testShow) mediaIDs() []string {
	ids := []string{}
	for _, e := range s.Entries {
		ids = append(ids, e.MediaID)
	}
	return ids
}

func decodeShow(t *testing.T, raw []byte) testShow {
	t.Helper()
	var s testShow
	require.NoError(t, json.Unmarshal(raw, &s), string(raw))
	require.NotNil(t, s.Entries, "entries is [], never null")
	return s
}

// create makes a slideshow; the request must succeed.
func (f *slideshowFixture) create(t *testing.T, user, album, query, body string) testShow {
	t.Helper()
	rec := do(t, f.shows, user, http.MethodPost, "/api/albums/"+album+"/slideshows"+query, body)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	return decodeShow(t, rec.Body.Bytes())
}

func (f *slideshowFixture) get(t *testing.T, user, id, query string) testShow {
	t.Helper()
	rec := do(t, f.shows, user, http.MethodGet, "/api/slideshows/"+id+query, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	return decodeShow(t, rec.Body.Bytes())
}

func (f *slideshowFixture) list(t *testing.T, user, album string) []slideshowSummary {
	t.Helper()
	rec := do(t, f.shows, user, http.MethodGet, "/api/albums/"+album+"/slideshows", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var list []slideshowSummary
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list), rec.Body.String())
	require.NotNil(t, list, "an empty list is [], never null")
	return list
}

// saveBody is a PUT body with the default settings, the name and version given, and entries (each
// a JSON object).
func saveBody(version int, name string, entries ...string) string {
	return fmt.Sprintf(`{"version":%d,"name":%q,"photo_s":5,"transition":"fade","auto_motion":true,`+
		`"video_sound":true,"trail":true,"entries":[%s]}`, version, name, strings.Join(entries, ","))
}

// entryOf is the plainest entry of mediaID, with extra keys after it ("" for none).
func entryOf(mediaID, extra string) string {
	if extra != "" {
		extra = "," + extra
	}
	return fmt.Sprintf(`{"media_id":%q%s}`, mediaID, extra)
}

func (f *slideshowFixture) put(t *testing.T, user, id, body string) testShow {
	t.Helper()
	rec := do(t, f.shows, user, http.MethodPut, "/api/slideshows/"+id, body)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	return decodeShow(t, rec.Body.Bytes())
}

// showMedia is an item for the slideshow tests: any media type, an optional capture time ("" for
// none), length and position.
type showMedia struct {
	owner, name, mediaType, takenAt string
	durationSec                     *float64
	located                         bool
	tripID                          *string
}

func insertShowMedia(t *testing.T, pool *pgxpool.Pool, m showMedia) string {
	t.Helper()
	var takenAt *string
	if m.takenAt != "" {
		takenAt = &m.takenAt
	}
	var id string
	require.NoError(t, pool.QueryRow(context.Background(), `
		INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at, duration_sec,
		                   location, gps_source, gps_confidence, trip_id, width_px, height_px)
		VALUES ($1::uuid, $2::text, $3, 'media/' || $1::text || '/' || $2::text, 'hash-' || $1::text || '-' || $2::text,
		        $4::timestamptz, $5,
		        CASE WHEN $6::bool THEN ST_SetSRID(ST_MakePoint(19.04, 47.5), 4326) END,
		        CASE WHEN $6::bool THEN 'exif' END, CASE WHEN $6::bool THEN 1.0 END, $7::uuid, 4000, 3000)
		RETURNING id::text`,
		m.owner, m.name, m.mediaType, takenAt, m.durationSec, m.located, m.tripID).Scan(&id))
	return id
}

// showAlbum is an album of alice's that bob is in, with items of every kind of both of them.
type showAlbum struct {
	id                                   string
	p1, p2, v1, v2, u1, u2, tied1, tied2 string
	aliceTrip, notInAlbum                string // notInAlbum is alice's, in aliceTrip, and in no album
}

// newShowAlbum: by capture time p1 (alice, a photo, located, in her trip), p2 (bob, a 360° photo,
// two hours later), v1 (alice, a video of 30 s, in her trip), v2 (bob, a 360° video of unknown
// length), then tied1 and tied2 (alice's, at the same instant), then the undated u1 (alice) and u2
// (bob).
func (f *slideshowFixture) newShowAlbum(t *testing.T) showAlbum {
	t.Helper()
	a := showAlbum{id: insertAlbum(t, f.pool, f.userA, "Show")}
	insertAlbumMember(t, f.pool, a.id, f.userB)
	a.aliceTrip = insertTrip(t, f.pool, f.userA, "Lake", true, "2024-06-01", "2024-06-02")
	add := func(m showMedia) string {
		id := insertShowMedia(t, f.pool, m)
		insertAlbumMedia(t, f.pool, a.id, id)
		return id
	}
	a.p1 = add(showMedia{owner: f.userA, name: "p1.jpg", mediaType: "photo", takenAt: "2024-06-01T10:00:00Z",
		located: true, tripID: &a.aliceTrip})
	a.p2 = add(showMedia{owner: f.userB, name: "p2.jpg", mediaType: "photo_360", takenAt: "2024-06-01T12:00:00Z"})
	a.v1 = add(showMedia{owner: f.userA, name: "v1.mp4", mediaType: "video", takenAt: "2024-06-02T10:00:00Z",
		durationSec: ptr(30.0), tripID: &a.aliceTrip})
	a.v2 = add(showMedia{owner: f.userB, name: "v2.mp4", mediaType: "video_360", takenAt: "2024-06-03T10:00:00Z"})
	a.tied1 = add(showMedia{owner: f.userA, name: "t1.jpg", mediaType: "photo", takenAt: "2024-06-04T10:00:00Z"})
	a.tied2 = add(showMedia{owner: f.userA, name: "t2.jpg", mediaType: "photo", takenAt: "2024-06-04T10:00:00Z"})
	if a.tied2 < a.tied1 {
		a.tied1, a.tied2 = a.tied2, a.tied1
	}
	a.u1 = add(showMedia{owner: f.userA, name: "u1.jpg", mediaType: "photo"})
	a.u2 = add(showMedia{owner: f.userB, name: "u2.jpg", mediaType: "photo"})
	a.notInAlbum = insertShowMedia(t, f.pool, showMedia{owner: f.userA, name: "lake.jpg", mediaType: "photo",
		takenAt: "2024-06-01T11:00:00Z", tripID: &a.aliceTrip})
	return a
}

// undated is the two undated items in the order a slideshow lists them: by ID.
func (a showAlbum) undated() []string {
	if a.u2 < a.u1 {
		return []string{a.u2, a.u1}
	}
	return []string{a.u1, a.u2}
}

func countShowRows(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	require.NoError(t, pool.QueryRow(context.Background(), sql, args...).Scan(&n))
	return n
}

func TestSlideshows_RouteStatuses(t *testing.T) {
	f := newSlideshowFixture(t)
	byAlice := f.create(t, f.userA, f.family, "", `{"name":"Alice's"}`)
	byBob := f.create(t, f.userB, f.family, "", `{"name":"Bob's"}`)
	alsoBob := f.create(t, f.userB, f.family, "", `{"name":"Bob's second"}`)
	valid := saveBody(1, "Renamed", entryOf(f.mediaA, ""))

	t.Run("someone who is not a member gets 404 on every route", func(t *testing.T) {
		for _, tt := range []struct{ method, path, body string }{
			{http.MethodGet, "/api/albums/" + f.family + "/slideshows", ""},
			{http.MethodPost, "/api/albums/" + f.family + "/slideshows", `{"name":"Carol's"}`},
			{http.MethodGet, "/api/slideshows/" + byAlice.ID, ""},
			{http.MethodGet, "/api/slideshows/" + byAlice.ID + "?include=tile", ""},
			{http.MethodPut, "/api/slideshows/" + byAlice.ID, valid},
			{http.MethodDelete, "/api/slideshows/" + byAlice.ID, ""},
		} {
			rec := do(t, f.shows, f.carol, tt.method, tt.path, tt.body)
			assert.Equal(t, http.StatusNotFound, rec.Code, "%s %s: %s", tt.method, tt.path, rec.Body.String())
		}
	})

	t.Run("malformed and unknown IDs are 404", func(t *testing.T) {
		for _, tt := range []struct{ method, path, body string }{
			{http.MethodGet, "/api/albums/nope/slideshows", ""},
			{http.MethodGet, "/api/albums/" + unknownUUID + "/slideshows", ""},
			{http.MethodPost, "/api/albums/nope/slideshows", `{"name":"x"}`},
			{http.MethodPost, "/api/albums/" + unknownUUID + "/slideshows", `{"name":"x"}`},
			{http.MethodGet, "/api/slideshows/nope", ""},
			{http.MethodGet, "/api/slideshows/" + unknownUUID, ""},
			{http.MethodPut, "/api/slideshows/nope", "this body is never read"},
			{http.MethodPut, "/api/slideshows/" + unknownUUID, valid},
			{http.MethodDelete, "/api/slideshows/nope", ""},
			{http.MethodDelete, "/api/slideshows/" + unknownUUID, ""},
		} {
			rec := do(t, f.shows, f.userA, tt.method, tt.path, tt.body)
			assert.Equal(t, http.StatusNotFound, rec.Code, "%s %s: %s", tt.method, tt.path, rec.Body.String())
		}
	})

	t.Run("a body is checked before membership", func(t *testing.T) {
		rec := do(t, f.shows, f.carol, http.MethodPut, "/api/slideshows/"+byAlice.ID, `{"version":1}`)
		assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
		rec = do(t, f.shows, f.carol, http.MethodPost, "/api/albums/"+f.family+"/slideshows", `{"name":""}`)
		assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
		rec = do(t, f.shows, f.carol, http.MethodGet, "/api/slideshows/"+byAlice.ID+"?include=url", "")
		assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
	})

	t.Run("a member watches another's slideshow but changes nothing", func(t *testing.T) {
		got := f.get(t, f.userB, byAlice.ID, "")
		assert.False(t, got.IsAuthor)
		assert.False(t, got.CanDelete)

		rec := do(t, f.shows, f.userB, http.MethodPut, "/api/slideshows/"+byAlice.ID, valid)
		assert.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
		assert.Equal(t, "only the slideshow's author can change it", strings.TrimSpace(rec.Body.String()))
		rec = do(t, f.shows, f.userB, http.MethodDelete, "/api/slideshows/"+byAlice.ID, "")
		assert.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
		assert.Equal(t, "only the slideshow's author or the album's owner can delete it", strings.TrimSpace(rec.Body.String()))
		assert.Equal(t, "Alice's", f.get(t, f.userA, byAlice.ID, "").Name, "nothing changed")
	})

	t.Run("the album's owner may delete but not change another member's slideshow", func(t *testing.T) {
		got := f.get(t, f.userA, byBob.ID, "")
		assert.False(t, got.IsAuthor)
		assert.True(t, got.CanDelete)
		rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+byBob.ID, valid)
		assert.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())

		rec = do(t, f.shows, f.userA, http.MethodDelete, "/api/slideshows/"+byBob.ID, "")
		assert.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		rec = do(t, f.shows, f.userB, http.MethodGet, "/api/slideshows/"+byBob.ID, "")
		assert.Equal(t, http.StatusNotFound, rec.Code, "gone for its author too")
	})

	t.Run("the author deletes their own", func(t *testing.T) {
		rec := do(t, f.shows, f.userB, http.MethodDelete, "/api/slideshows/"+alsoBob.ID, "")
		assert.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		rec = do(t, f.shows, f.userA, http.MethodDelete, "/api/slideshows/"+byAlice.ID, "")
		assert.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		rec = do(t, f.shows, f.userA, http.MethodDelete, "/api/slideshows/"+byAlice.ID, "")
		assert.Equal(t, http.StatusNotFound, rec.Code, "deleted already")
		assert.Empty(t, f.list(t, f.userA, f.family))
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries`), "the entries went with them")
	})
}

func TestSlideshows_ListNewestFirst(t *testing.T) {
	f := newSlideshowFixture(t)
	assert.Empty(t, f.list(t, f.userB, f.family), "none yet: []")
	first := f.create(t, f.userA, f.family, "", `{"name":"First"}`)
	second := f.create(t, f.userB, f.family, "", `{"name":"Second"}`)
	_, err := f.pool.Exec(context.Background(),
		`UPDATE slideshows SET created_at = created_at - INTERVAL '1 hour' WHERE id = $1`, first.ID)
	require.NoError(t, err)
	inPrivate := f.create(t, f.userA, f.private, "", `{"name":"Private"}`)

	rec := do(t, f.shows, f.userB, http.MethodGet, "/api/albums/"+f.family+"/slideshows", "")
	require.Equal(t, http.StatusOK, rec.Code)
	var raw []json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	require.Len(t, raw, 2)
	assert.Equal(t, []string{"album_id", "can_delete", "created_at", "entry_count", "id", "is_author", "length_s",
		"name", "owner_id", "owner_name", "updated_at"}, jsonKeys(t, raw[0]))

	list := f.list(t, f.userB, f.family)
	require.Len(t, list, 2)
	assert.Equal(t, []string{second.ID, first.ID}, []string{list[0].ID, list[1].ID}, "newest first")
	assert.Equal(t, slideshowSummary{ID: second.ID, AlbumID: f.family, Name: "Second", OwnerID: f.userB,
		OwnerName: ptr("bob"), IsAuthor: true, CanDelete: true, EntryCount: 2, LengthS: 10,
		CreatedAt: list[0].CreatedAt, UpdatedAt: list[0].UpdatedAt}, list[0])
	assert.Equal(t, slideshowSummary{ID: first.ID, AlbumID: f.family, Name: "First", OwnerID: f.userA,
		OwnerName: ptr("alice"), IsAuthor: false, CanDelete: false, EntryCount: 2, LengthS: 10,
		CreatedAt: list[1].CreatedAt, UpdatedAt: list[1].UpdatedAt}, list[1])
	assert.Equal(t, []string{inPrivate.ID}, []string{f.list(t, f.userA, f.private)[0].ID}, "each album its own")
}

func TestSlideshows_CreateByCaptureTime(t *testing.T) {
	f := newSlideshowFixture(t)
	a := f.newShowAlbum(t)
	all := append([]string{a.p1, a.p2, a.v1, a.v2, a.tied1, a.tied2}, a.undated()...)

	show := f.create(t, f.userB, a.id, "", `{"name":"  Summer \n"}`)
	assert.Equal(t, "Summer", show.Name, "trimmed")
	assert.Equal(t, all, show.mediaIDs(), "by capture time, a tie by ID, undated last")
	assert.Equal(t, 1, show.Version)
	assert.Equal(t, f.userB, show.OwnerID)
	assert.True(t, show.IsAuthor)
	assert.True(t, show.CanDelete)
	assert.Equal(t, "Show", show.AlbumName)
	assert.Equal(t, []any{5.0, "fade", true, true, true}, []any{show.PhotoS, show.Transition, show.AutoMotion,
		show.VideoSound, show.Trail}, "the default settings")
	assert.Equal(t, len(all), show.EntryCount)
	for _, e := range show.Entries {
		assert.Nil(t, e.DurationS)
		assert.Nil(t, e.ClipStartS)
		assert.Nil(t, e.ClipEndS)
		assert.Nil(t, e.Sound)
		assert.Equal(t, "null", string(e.Motion))
	}
	positions := queryIDs(t, f.pool,
		`SELECT position::text || ':' || media_id::text FROM slideshow_entries WHERE slideshow_id = $1`, show.ID)
	want := make([]string, 0, len(all))
	for i, id := range all {
		want = append(want, fmt.Sprintf("%d:%s", i, id))
	}
	assert.ElementsMatch(t, want, positions, "numbered from 0")

	t.Run("the Map's filters narrow the album's items", func(t *testing.T) {
		tests := []struct {
			name, user, query string
			want              []string
		}{
			{"from a date", f.userA, "?from_date=2024-06-02", []string{a.v1, a.v2, a.tied1, a.tied2}},
			{"to a date", f.userA, "?to_date=2024-06-01", []string{a.p1, a.p2}},
			{"a range", f.userA, "?from_date=2024-06-02&to_date=2024-06-03", []string{a.v1, a.v2}},
			{"media types", f.userA, "?media_type=video&media_type=video_360", []string{a.v1, a.v2}},
			{"360° only", f.userB, "?media_type=photo_360&media_type=video_360", []string{a.p2, a.v2}},
			{"the caller's own", f.userA, "?owner=mine", append([]string{a.p1, a.v1, a.tied1, a.tied2}, a.u1)},
			{"other members'", f.userA, "?owner=shared", []string{a.p2, a.v2, a.u2}},
			{"bob's own", f.userB, "?owner=mine", []string{a.p2, a.v2, a.u2}},
			{"located", f.userB, "?has_location=true", []string{a.p1}},
		}
		for _, tt := range tests {
			t.Run(tt.name, func(t *testing.T) {
				got := f.create(t, tt.user, a.id, tt.query, `{"name":"Filtered"}`)
				assert.Equal(t, tt.want, got.mediaIDs())
			})
		}
	})

	t.Run("a trip of the caller's: its items in the album only", func(t *testing.T) {
		got := f.create(t, f.userA, a.id, "", fmt.Sprintf(`{"name":"Lake","trip_id":%q}`, strings.ToUpper(a.aliceTrip)))
		assert.Equal(t, []string{a.p1, a.v1}, got.mediaIDs(), "never the trip's item that is not in the album")
		got = f.create(t, f.userA, a.id, "?media_type=video", fmt.Sprintf(`{"name":"Lake","trip_id":%q}`, a.aliceTrip))
		assert.Equal(t, []string{a.v1}, got.mediaIDs(), "with the filters too")

		for _, tt := range []struct {
			name, user, trip string
		}{
			{"another user's trip", f.userB, a.aliceTrip},
			{"alice's trip of other dates, without items in the album", f.userA, f.tripA},
			{"an unknown trip", f.userA, unknownUUID},
		} {
			rec := do(t, f.shows, tt.user, http.MethodPost, "/api/albums/"+a.id+"/slideshows",
				fmt.Sprintf(`{"name":"x","trip_id":%q}`, tt.trip))
			if tt.trip == f.tripA {
				assert.Equal(t, http.StatusConflict, rec.Code, "%s: %s", tt.name, rec.Body.String())
				continue
			}
			assert.Equal(t, http.StatusNotFound, rec.Code, "%s: %s", tt.name, rec.Body.String())
			assert.Equal(t, "trip not found", strings.TrimSpace(rec.Body.String()), tt.name)
		}
	})

	t.Run("refusals store nothing", func(t *testing.T) {
		before := countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows`)
		for _, tt := range []struct {
			name, query, body string
			wantStatus        int
			wantBody          string
		}{
			{"nothing selected", "?from_date=2030-01-01", `{"name":"x"}`, http.StatusConflict,
				"No item of the album matches this selection."},
			{"a trip in the query", "?trip_id=" + a.aliceTrip, `{"name":"x"}`, http.StatusBadRequest,
				"trip_id and album_id do not go in the query: the album is the path's, and a trip goes in the body"},
			{"an album in the query", "?album_id=" + a.id, `{"name":"x"}`, http.StatusBadRequest,
				"trip_id and album_id do not go in the query: the album is the path's, and a trip goes in the body"},
			{"a malformed date", "?from_date=June", `{"name":"x"}`, http.StatusBadRequest, "invalid from_date: want YYYY-MM-DD"},
			{"a malformed owner", "?owner=everyone", `{"name":"x"}`, http.StatusBadRequest, "invalid owner: want mine or shared"},
			{"no name", "", `{}`, http.StatusBadRequest, "name is required"},
			{"a blank name", "", `{"name":"  "}`, http.StatusBadRequest, "name must be 1-200 characters"},
			{"a malformed trip", "", `{"name":"x","trip_id":"nope"}`, http.StatusBadRequest, "invalid trip_id"},
			{"an unknown key", "", `{"name":"x","entries":[]}`, http.StatusBadRequest,
				"invalid body: want a JSON object with name and trip_id"},
		} {
			rec := do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+a.id+"/slideshows"+tt.query, tt.body)
			assert.Equal(t, tt.wantStatus, rec.Code, tt.name)
			assert.Equal(t, tt.wantBody, strings.TrimSpace(rec.Body.String()), tt.name)
		}
		assert.Equal(t, before, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows`))
	})
}

func TestSlideshows_CreateHoldsAtMostAThousand(t *testing.T) {
	f := newSlideshowFixture(t)
	album := insertAlbum(t, f.pool, f.userA, "Big")
	ctx := context.Background()
	_, err := f.pool.Exec(ctx, `
		WITH made AS (
			INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at)
			SELECT $1, 'big' || n || '.jpg', 'photo', 'media/big/' || n, 'big-' || n,
			       CASE WHEN n = 1001 THEN TIMESTAMPTZ '2024-01-02 12:00Z'
			            ELSE TIMESTAMPTZ '2024-01-01 00:00Z' + n * INTERVAL '1 minute' END
			FROM generate_series(1, 1001) n
			RETURNING id, owner_id)
		INSERT INTO album_media (album_id, media_id, owner_id) SELECT $2, id, owner_id FROM made`, f.userA, album)
	require.NoError(t, err)

	rec := do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+album+"/slideshows", `{"name":"All"}`)
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, "This selection has 1,001 items. A slideshow holds at most 1,000.", strings.TrimSpace(rec.Body.String()))
	assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows`), "nothing stored")

	// The photo of the next day out: 1,000 are accepted.
	show := f.create(t, f.userA, album, "?to_date=2024-01-01", `{"name":"Day one"}`)
	assert.Equal(t, 1000, show.EntryCount)
	require.Len(t, show.Entries, 1000)
	assert.Equal(t, 1000, countShowRows(t, f.pool,
		`SELECT COUNT(*) FROM slideshow_entries WHERE slideshow_id = $1 AND position BETWEEN 0 AND 999`, show.ID))
	assert.Equal(t, 5000.0, show.LengthS, "1,000 photos of 5 s")
}

func TestSlideshows_GetShape(t *testing.T) {
	f := newSlideshowFixture(t)
	a := f.newShowAlbum(t)
	show := f.create(t, f.userA, a.id, "", `{"name":"Shape"}`)

	// Lengths: p1 its own 2.3 s, p2 and the undated the default 5 s each, v1's clip 3 s, v2 of
	// unknown length nothing, v1 again from 10 s to its 30 s (the clip's end of 100 clamped), v1
	// whole 30 s.
	saved := f.put(t, f.userA, show.ID, saveBody(1, "Shape",
		entryOf(a.p1, `"duration_s":2.3`),
		entryOf(a.p2, ""),
		entryOf(a.v1, `"clip_start_s":1,"clip_end_s":4,"sound":false`),
		entryOf(a.v2, `"clip_start_s":2`),
		entryOf(a.v1, `"clip_start_s":10,"clip_end_s":100`),
		entryOf(a.v1, ""),
		entryOf(a.u1, ""),
		entryOf(a.u2, ""),
	))
	assert.Equal(t, 8, saved.EntryCount)
	assert.InDelta(t, 2.3+5+3+0+20+30+5+5, saved.LengthS, 1e-9)

	rec := do(t, f.shows, f.userB, http.MethodGet, "/api/slideshows/"+show.ID, "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"album_id", "album_name", "auto_motion", "can_delete", "created_at", "entries",
		"entry_count", "id", "is_author", "length_s", "name", "owner_id", "owner_name", "photo_s", "trail",
		"transition", "updated_at", "version", "video_sound"}, jsonKeys(t, rec.Body.Bytes()))
	assert.NotContains(t, rec.Body.String(), "https://", "no URL without include")
	assert.NotContains(t, rec.Body.String(), `"tile"`, "no tile key without include")
	assert.NotContains(t, rec.Body.String(), "storage_key")
	got := decodeShow(t, rec.Body.Bytes())
	assert.Equal(t, 8, got.EntryCount)
	assert.InDelta(t, 70.3, got.LengthS, 1e-9)
	assert.Contains(t, rec.Body.String(), `"duration_s":2.3,`, "a REAL goes out as it came in")
	assert.Contains(t, rec.Body.String(), `"length_s":70.3,`, "rounded, so its REALs' widening does not show")

	var entry map[string]json.RawMessage
	var entries []json.RawMessage
	var top map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &top))
	require.NoError(t, json.Unmarshal(top["entries"], &entries))
	require.NoError(t, json.Unmarshal(entries[0], &entry))
	assert.Equal(t, []string{"clip_end_s", "clip_start_s", "duration_s", "item", "media_id", "motion", "sound"},
		jsonKeys(t, entries[0]))
	assert.Equal(t, []string{"duration_sec", "filename", "gps_confidence", "height_px", "id", "initial_fov",
		"initial_pitch", "initial_yaw", "lat", "lng", "media_type", "owner_id", "owner_name", "taken_at", "width_px"},
		jsonKeys(t, entry["item"]))

	p1 := got.Entries[0].Item
	assert.Equal(t, a.p1, p1.ID)
	assert.Equal(t, "p1.jpg", p1.Filename)
	assert.Equal(t, "photo", p1.MediaType)
	assert.Equal(t, []any{47.5, 19.04, 1.0}, []any{*p1.Lat, *p1.Lng, *p1.Confidence})
	assert.Equal(t, "2024-06-01T10:00:00Z", p1.TakenAt.UTC().Format(time.RFC3339))
	assert.Equal(t, []any{f.userA, "alice", 4000, 3000}, []any{p1.OwnerID, *p1.OwnerName, *p1.WidthPx, *p1.HeightPx})
	p2 := got.Entries[1].Item
	assert.Equal(t, []any{f.userB, "bob", "photo_360"}, []any{p2.OwnerID, *p2.OwnerName, p2.MediaType},
		"each item names its own owner")
	assert.Nil(t, p2.Lat)
	assert.Nil(t, p2.Confidence)
	assert.Equal(t, 30.0, *got.Entries[2].Item.DurationSec)
	assert.Nil(t, got.Entries[3].Item.DurationSec)
	assert.Nil(t, got.Entries[6].Item.TakenAt)
	assert.Equal(t, []any{1.0, 4.0, false}, []any{*got.Entries[2].ClipStartS, *got.Entries[2].ClipEndS, *got.Entries[2].Sound})
	assert.Equal(t, "alice", *got.OwnerName, "the slideshow names its author")

	t.Run("include=tile adds each item's tile, null without one", func(t *testing.T) {
		_, err := f.pool.Exec(context.Background(), `
			INSERT INTO media_derivative (media_id, kind, storage_key, width_px, height_px, size_bytes)
			VALUES ($1, 'tile', 'derived/p1-tile.webp', 480, 360, 100),
			       ($1, 'preview', 'derived/p1-preview.jpg', 2048, 1536, 1000),
			       ($2, 'preview', 'derived/v1-preview.jpg', 2048, 1152, 1000)`, a.p1, a.v1)
		require.NoError(t, err)

		withTiles := f.get(t, f.userB, show.ID, "?include=tile")
		require.Len(t, withTiles.Entries, 8)
		assert.Equal(t, &mediaTile{URL: "https://s3.test/derived/p1-tile.webp?tile=1&X-Amz-Signature=sig", Width: 480, Height: 360},
			withTiles.Entries[0].Item.Tile)
		for _, e := range withTiles.Entries[1:] {
			assert.Nil(t, e.Item.Tile, "no tile made yet: %s", e.MediaID)
		}
		rec := do(t, f.shows, f.userB, http.MethodGet, "/api/slideshows/"+show.ID+"?include=tile", "")
		assert.Equal(t, 8, strings.Count(rec.Body.String(), `"tile":`), "the key on every item")
		assert.NotContains(t, rec.Body.String(), "preview", "never a preview")

		for _, q := range []string{"?include=preview", "?include=", "?include=tile&include=url"} {
			rec := do(t, f.shows, f.userA, http.MethodGet, "/api/slideshows/"+show.ID+q, "")
			assert.Equal(t, http.StatusBadRequest, rec.Code, q)
			assert.Equal(t, "invalid include: want tile", strings.TrimSpace(rec.Body.String()), q)
		}
	})
}

func TestSlideshows_Save(t *testing.T) {
	f := newSlideshowFixture(t)
	a := f.newShowAlbum(t)
	show := f.create(t, f.userA, a.id, "?to_date=2024-06-03", `{"name":"Save"}`)
	require.Equal(t, []string{a.p1, a.p2, a.v1, a.v2}, show.mediaIDs())
	ctx := context.Background()

	// stored is the slideshow's row and entries as the database holds them, for "nothing written".
	stored := func(t *testing.T) string {
		t.Helper()
		var s string
		require.NoError(t, f.pool.QueryRow(ctx, `
			SELECT row(ss.name, ss.photo_s, ss.transition, ss.auto_motion, ss.video_sound, ss.trail, ss.version, ss.updated_at)::text
			       || COALESCE((SELECT string_agg(row(e.*)::text, ';' ORDER BY e.position)
			                    FROM slideshow_entries e WHERE e.slideshow_id = ss.id), '')
			FROM slideshows ss WHERE ss.id = $1`, show.ID).Scan(&s))
		return s
	}

	t.Run("a save replaces everything, numbers the entries again and raises the version", func(t *testing.T) {
		body := fmt.Sprintf(`{"version":1,"name":" Saved ","photo_s":3.5,"transition":"cut","auto_motion":false,`+
			`"video_sound":false,"trail":false,"entries":[%s,%s,%s]}`,
			entryOf(a.v2, `"sound":true`), entryOf(a.p1, `"duration_s":12`), entryOf(a.v1, `"clip_end_s":7.5`))
		saved := f.put(t, f.userA, show.ID, body)
		assert.Equal(t, 0, *saved.Dropped)
		assert.Equal(t, 2, saved.Version)
		assert.Equal(t, "Saved", saved.Name)
		assert.Equal(t, []any{3.5, "cut", false, false, false}, []any{saved.PhotoS, saved.Transition, saved.AutoMotion,
			saved.VideoSound, saved.Trail})
		assert.Equal(t, []string{a.v2, a.p1, a.v1}, saved.mediaIDs())
		assert.Equal(t, 12.0, *saved.Entries[1].DurationS)
		assert.True(t, *saved.Entries[0].Sound)
		assert.Equal(t, 7.5, *saved.Entries[2].ClipEndS)
		assert.Nil(t, saved.Entries[2].ClipStartS)
		assert.True(t, saved.UpdatedAt.After(saved.CreatedAt), "updated_at follows the save")
		assert.InDelta(t, 0+12+7.5, saved.LengthS, 1e-9)

		assert.Equal(t, []string{"0:" + a.v2, "1:" + a.p1, "2:" + a.v1}, queryIDs(t, f.pool,
			`SELECT position::text || ':' || media_id::text FROM slideshow_entries WHERE slideshow_id = $1`, show.ID))
		again := f.get(t, f.userB, show.ID, "")
		assert.Equal(t, saved.mediaIDs(), again.mediaIDs())
		assert.Equal(t, 2, again.Version)
	})

	t.Run("a stale version is 409 with the stored one, and writes nothing", func(t *testing.T) {
		before := stored(t)
		rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID, saveBody(1, "Stale", entryOf(a.p2, "")))
		assert.Equal(t, http.StatusConflict, rec.Code)
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
		assert.JSONEq(t, `{"error":"stale_version","version":2}`, rec.Body.String())
		rec = do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID, saveBody(3, "Ahead", entryOf(a.p2, "")))
		assert.JSONEq(t, `{"error":"stale_version","version":2}`, rec.Body.String(), "a version from the future too")
		assert.Equal(t, before, stored(t))
	})

	t.Run("an entry that does not fit its item is 400, and nothing is written", func(t *testing.T) {
		before := stored(t)
		flat := `"motion":[{"t":0,"x":0.5,"y":0.5,"zoom":1}]`
		sphere := `"motion":[{"t":0,"yaw":0,"pitch":0,"fov":90}]`
		for _, tt := range []struct {
			entry, want string
		}{
			{entryOf(a.v1, `"duration_s":5`), "entry 2: duration_s is only for photos; a video plays its clip"},
			{entryOf(a.p1, `"clip_start_s":1`), "entry 2: a clip is only for videos"},
			{entryOf(a.p2, `"clip_end_s":3`), "entry 2: a clip is only for videos"},
			{entryOf(a.p1, `"sound":true`), "entry 2: sound is only for videos"},
			{entryOf(a.p2, flat), "entry 2: a 360° item takes keyframes of t, yaw, pitch and fov"},
			{entryOf(a.v2, flat), "entry 2: a 360° item takes keyframes of t, yaw, pitch and fov"},
			{entryOf(a.p1, sphere), "entry 2: a flat item takes keyframes of t, x, y and zoom"},
			{entryOf(a.v1, sphere), "entry 2: a flat item takes keyframes of t, x, y and zoom"},
			{entryOf(a.p1, `"motion":[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":2,"x":0.5,"y":0.5,"zoom":2}]`),
				"entry 2: a photo's keyframe times are fractions of its slide, 0 to 1"},
		} {
			rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID,
				saveBody(2, "Misfit", entryOf(a.p1, ""), tt.entry))
			assert.Equal(t, http.StatusBadRequest, rec.Code, tt.entry)
			assert.Equal(t, tt.want, strings.TrimSpace(rec.Body.String()), tt.entry)
		}
		assert.Equal(t, before, stored(t))
	})

	t.Run("keyframes that fit: on a video past 1 s, on 360° items", func(t *testing.T) {
		saved := f.put(t, f.userA, show.ID, saveBody(2, "Paths",
			entryOf(a.v1, `"motion":[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":12.5,"x":0.2,"y":0.8,"zoom":3}]`),
			entryOf(a.p2, `"motion":[{"t":0,"yaw":-1,"pitch":0.2,"fov":75},{"t":1,"yaw":12.5,"pitch":-1.5,"fov":30}]`),
			entryOf(a.v2, `"motion":[{"t":0,"yaw":0,"pitch":0,"fov":110}]`),
		))
		assert.Equal(t, 3, saved.Version)
		assert.JSONEq(t, `[{"t":0,"x":0.5,"y":0.5,"zoom":1},{"t":12.5,"x":0.2,"y":0.8,"zoom":3}]`, string(saved.Entries[0].Motion))
		assert.JSONEq(t, `[{"t":0,"yaw":-1,"pitch":0.2,"fov":75},{"t":1,"yaw":12.5,"pitch":-1.5,"fov":30}]`,
			string(saved.Entries[1].Motion))
	})

	t.Run("motion is stored from the validated keyframes, never the raw bytes", func(t *testing.T) {
		saved := f.put(t, f.userA, show.ID, saveBody(3, "Canonical",
			entryOf(a.p1, `"motion":[ {"zoom": 2.50, "y": 0.25, "x": 5e-1, "t": 0} , {"t":1.0,"x":0.5,"y":0.5,"zoom":1} ]`)))
		var text string
		require.NoError(t, f.pool.QueryRow(ctx,
			`SELECT motion::text FROM slideshow_entries WHERE slideshow_id = $1`, show.ID).Scan(&text))
		assert.Equal(t, `[{"t": 0, "x": 0.5, "y": 0.25, "zoom": 2.5}, {"t": 1, "x": 0.5, "y": 0.5, "zoom": 1}]`, text,
			"numbers as Go writes them: no 2.50, 5e-1 or 1.0")
		assert.Equal(t, `[{"t":0,"x":0.5,"y":0.25,"zoom":2.5},{"t":1,"x":0.5,"y":0.5,"zoom":1}]`, string(saved.Entries[0].Motion))
	})

	t.Run("the same item twice is two entries", func(t *testing.T) {
		saved := f.put(t, f.userA, show.ID, saveBody(4, "Twice",
			entryOf(a.v1, `"clip_start_s":0,"clip_end_s":5`), entryOf(a.p1, ""), entryOf(a.v1, `"clip_start_s":20,"clip_end_s":25`)))
		assert.Equal(t, []string{a.v1, a.p1, a.v1}, saved.mediaIDs())
		assert.Equal(t, 20.0, *saved.Entries[2].ClipStartS)
		assert.InDelta(t, 5+5+5, saved.LengthS, 1e-9)
	})

	t.Run("entries whose item left the album are dropped and counted", func(t *testing.T) {
		_, err := f.pool.Exec(ctx, `DELETE FROM album_media WHERE album_id = $1 AND media_id = $2`, a.id, a.p2)
		require.NoError(t, err)
		saved := f.put(t, f.userA, show.ID, saveBody(5, "Dropped",
			entryOf(a.p2, ""), entryOf(a.p1, ""), entryOf(a.p2, `"duration_s":9`), entryOf(a.notInAlbum, ""),
			entryOf(unknownUUID, `"sound":true`), entryOf(a.v1, "")))
		assert.Equal(t, 4, *saved.Dropped, "never checked against a type: the unknown item's sound is no 400")
		assert.Equal(t, []string{a.p1, a.v1}, saved.mediaIDs())
		assert.Equal(t, []string{"0:" + a.p1, "1:" + a.v1}, queryIDs(t, f.pool,
			`SELECT position::text || ':' || media_id::text FROM slideshow_entries WHERE slideshow_id = $1`, show.ID),
			"numbered without gaps")
	})

	t.Run("a slideshow may be emptied", func(t *testing.T) {
		saved := f.put(t, f.userA, show.ID, saveBody(6, "Empty"))
		assert.Empty(t, saved.Entries)
		assert.Equal(t, 0, saved.EntryCount)
		assert.Equal(t, 0.0, saved.LengthS)
		assert.Equal(t, 7, saved.Version)
	})

	t.Run("a body the checks refuse writes nothing", func(t *testing.T) {
		before := stored(t)
		for _, body := range []string{
			`{"version":7}`,
			saveBody(7, "x", entryOf("nope", "")),
			saveBody(7, "x", entryOf(a.p1, `"duration_s":0.4`)),
			saveBody(7, "x", entryOf(a.p1, `"motion":[]`)),
			saveBody(7, "x") + " {}",
		} {
			rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID, body)
			assert.Equal(t, http.StatusBadRequest, rec.Code, body)
		}
		assert.Equal(t, before, stored(t))
	})
}

// Invariant 5: nothing a slideshow stores writes to media or video_keyframes, whoever owns the item.
func TestSlideshows_NeverWriteMedia(t *testing.T) {
	f := newSlideshowFixture(t)
	a := f.newShowAlbum(t)
	ctx := context.Background()
	_, err := f.pool.Exec(ctx, `INSERT INTO video_keyframes (media_id, time_seconds, yaw, pitch, fov)
		VALUES ($1, 0, 10, 0, 90), ($1, 5, 20, 0, 90)`, a.v2)
	require.NoError(t, err)
	snapshot := func() string {
		var s string
		require.NoError(t, f.pool.QueryRow(ctx, `
			SELECT (SELECT string_agg(m::text, ';' ORDER BY m.id) FROM media m)
			    || (SELECT string_agg(k::text, ';' ORDER BY k.media_id, k.time_seconds) FROM video_keyframes k)`).Scan(&s))
		return s
	}
	before := snapshot()

	show := f.create(t, f.userA, a.id, "", `{"name":"Hands off"}`)
	f.put(t, f.userA, show.ID, saveBody(1, "Hands off",
		entryOf(a.v2, `"clip_start_s":1,"clip_end_s":9,"sound":false,"motion":[{"t":0,"yaw":1,"pitch":0,"fov":60}]`),
		entryOf(a.p2, `"duration_s":8,"motion":[{"t":0,"yaw":2,"pitch":0.5,"fov":40}]`),
		entryOf(a.p1, `"motion":[{"t":0,"x":0.1,"y":0.1,"zoom":4}]`)))
	f.get(t, f.userB, show.ID, "?include=tile")
	rec := do(t, f.shows, f.userA, http.MethodDelete, "/api/slideshows/"+show.ID, "")
	require.Equal(t, http.StatusNoContent, rec.Code)

	assert.Equal(t, before, snapshot(), "the items and their keyframes are as they were")
}

func TestSlideshows_AlbumListCountsSlideshows(t *testing.T) {
	f := newSlideshowFixture(t)
	count := func(t *testing.T, user string) map[string]int {
		t.Helper()
		rec := do(t, f.shows, user, http.MethodGet, "/api/albums", "")
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var albums []albumItem
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &albums))
		out := map[string]int{}
		for _, al := range albums {
			out[al.ID] = al.SlideshowCount
		}
		return out
	}
	assert.Equal(t, map[string]int{f.family: 0, f.private: 0}, count(t, f.userA))
	f.create(t, f.userA, f.family, "", `{"name":"One"}`)
	byBob := f.create(t, f.userB, f.family, "", `{"name":"Two"}`)
	f.create(t, f.userA, f.private, "", `{"name":"Three"}`)
	assert.Equal(t, map[string]int{f.family: 2, f.private: 1}, count(t, f.userA))
	assert.Equal(t, map[string]int{f.family: 2}, count(t, f.userB), "every member's slideshows, for every member")

	rec := do(t, f.shows, f.userB, http.MethodDelete, "/api/slideshows/"+byBob.ID, "")
	require.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, map[string]int{f.family: 1}, count(t, f.userB))
}

// Invariants 2 and 3: an item that leaves the album leaves every slideshow in it, and a slideshow
// leaves the album with its author.
func TestSlideshows_FollowTheAlbum(t *testing.T) {
	f := newSlideshowFixture(t)
	ctx := context.Background()
	insertAlbumMedia(t, f.pool, f.family, f.mediaB) // bob's own item in alice's album
	entries := func(t *testing.T, id string) []string {
		t.Helper()
		return queryIDs(t, f.pool, `SELECT media_id::text FROM slideshow_entries WHERE slideshow_id = $1`, id)
	}
	exists := func(t *testing.T, id string) bool {
		t.Helper()
		return countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE id = $1`, id) == 1
	}

	t.Run("an item removed from the album leaves its slideshows there, and only there", func(t *testing.T) {
		inFamily := f.create(t, f.userA, f.family, "", `{"name":"Family"}`)
		inPrivate := f.create(t, f.userA, f.private, "", `{"name":"Private"}`)
		require.Equal(t, sorted(f.mediaA, f.mediaAUnlocated, f.mediaB), entries(t, inFamily.ID))

		rec := do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+f.family+"/media/remove", mediaIDsBody(t, f.mediaA))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.Equal(t, sorted(f.mediaAUnlocated, f.mediaB), entries(t, inFamily.ID))
		assert.Equal(t, []string{f.mediaA}, entries(t, inPrivate.ID), "still in the private album")
		rec = do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+f.family+"/media", mediaIDsBody(t, f.mediaA))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.Equal(t, sorted(f.mediaAUnlocated, f.mediaB), entries(t, inFamily.ID), "adding it again brings nothing back")
	})

	t.Run("a deleted item leaves every slideshow", func(t *testing.T) {
		mine := insertShowMedia(t, f.pool, showMedia{owner: f.userA, name: "gone.jpg", mediaType: "photo"})
		insertAlbumMedia(t, f.pool, f.family, mine)
		insertAlbumMedia(t, f.pool, f.private, mine)
		inFamily := f.create(t, f.userB, f.family, "", `{"name":"Bob's"}`)
		inPrivate := f.create(t, f.userA, f.private, "", `{"name":"Private 2"}`)
		require.Contains(t, entries(t, inFamily.ID), mine)

		rec := do(t, f.shows, f.userA, http.MethodDelete, "/api/media/"+mine, "")
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		assert.NotContains(t, entries(t, inFamily.ID), mine)
		assert.NotContains(t, entries(t, inPrivate.ID), mine)
		assert.True(t, exists(t, inFamily.ID))
	})

	t.Run("a member who leaves takes their slideshows and their items along", func(t *testing.T) {
		byBob := f.create(t, f.userB, f.family, "", `{"name":"Bob's own"}`)
		byAlice := f.create(t, f.userA, f.family, "", `{"name":"Alice's"}`)
		require.Contains(t, entries(t, byAlice.ID), f.mediaB)

		rec := do(t, f.shows, f.userB, http.MethodDelete, "/api/albums/"+f.family+"/members/"+f.userB, "")
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		assert.False(t, exists(t, byBob.ID), "bob's slideshow left with him")
		assert.True(t, exists(t, byAlice.ID))
		assert.NotContains(t, entries(t, byAlice.ID), f.mediaB, "bob's item left alice's slideshow")
		assert.Contains(t, entries(t, byAlice.ID), f.mediaAUnlocated)
		rec = do(t, f.shows, f.userB, http.MethodGet, "/api/slideshows/"+byAlice.ID, "")
		assert.Equal(t, http.StatusNotFound, rec.Code, "and bob no longer sees alice's")
	})

	t.Run("a deleted album takes its slideshows and their entries", func(t *testing.T) {
		before := countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE album_id <> $1`, f.family)
		require.NotZero(t, before)
		rec := do(t, f.shows, f.userA, http.MethodDelete, "/api/albums/"+f.family, "")
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE album_id = $1`, f.family))
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries WHERE album_id = $1`, f.family))
		assert.Equal(t, before, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE album_id <> $1`, f.family),
			"the private album's stay")
		var n int
		require.NoError(t, f.pool.QueryRow(ctx, `SELECT COUNT(*) FROM media WHERE id = $1`, f.mediaA).Scan(&n))
		assert.Equal(t, 1, n, "the media stay")
	})
}

// Saves race with what takes rows out of the album: items removed (and added again), a member
// leaving or removed (and added again, with their items and their own slideshow, which they save
// too), and the album deleted. The two sides lock album_media and slideshows rows in different
// orders and can deadlock; whichever side Postgres aborts runs again (retrySlideshowTx,
// AlbumHandler.execRemoval). So a removal always succeeds, a save either stores what is in the
// album, says the items changed or finds the slideshow gone, and nothing fails with a 500.
func TestSlideshows_SaveWhileItemsLeave(t *testing.T) {
	f := newSlideshowFixture(t)
	// A deadlock costs a second (deadlock_timeout) before one side is aborted, and a member leaving
	// or the album deleted deadlocks in about half the rounds, so those race fewer times.
	const rounds, slowRounds = 8, 4
	// newItems makes n photos of owner's, a day apart.
	newItems := func(t *testing.T, owner, prefix string, n int) []string {
		t.Helper()
		ids := make([]string, 0, n)
		for i := range n {
			ids = append(ids, insertShowMedia(t, f.pool, showMedia{owner: owner, name: fmt.Sprintf("%s%d.jpg", prefix, i),
				mediaType: "photo", takenAt: fmt.Sprintf("2024-07-%02dT10:00:00Z", i+1)}))
		}
		return ids
	}
	// entriesOf lists every item twice, the second time with a time of its own.
	entriesOf := func(items []string) []string {
		entries := make([]string, 0, 2*len(items))
		for _, id := range items {
			entries = append(entries, entryOf(id, ""), entryOf(id, `"duration_s":2`))
		}
		return entries
	}
	// checkSave checks a save's answer to a body of listed entries and returns the version to send
	// next: the stored one after a 200, else version. gone allows a 404, for a slideshow that left
	// the album.
	checkSave := func(t *testing.T, rec *httptest.ResponseRecorder, version, listed int, gone bool, msg string) int {
		t.Helper()
		switch {
		case rec.Code == http.StatusOK:
			saved := decodeShow(t, rec.Body.Bytes())
			assert.Equal(t, listed-len(saved.Entries), *saved.Dropped, msg)
			return saved.Version
		case rec.Code == http.StatusConflict:
			assert.JSONEq(t, `{"error":"items_changed"}`, rec.Body.String(), msg)
		case rec.Code == http.StatusNotFound && gone:
		default:
			t.Fatalf("%s: %d %s", msg, rec.Code, rec.Body.String())
		}
		return version
	}

	t.Run("items removed", func(t *testing.T) {
		album := insertAlbum(t, f.pool, f.userA, "Busy")
		items := newItems(t, f.userA, "busy", 12)
		var leaving []string
		for i, id := range items {
			insertAlbumMedia(t, f.pool, album, id)
			if i%2 == 0 {
				leaving = append(leaving, id)
			}
		}
		show := f.create(t, f.userA, album, "", `{"name":"Busy"}`)
		entries := entriesOf(items)
		removeBody := mediaIDsBody(t, leaving...)

		version := show.Version
		for round := range rounds {
			var wg sync.WaitGroup
			var removal *httptest.ResponseRecorder
			wg.Add(1)
			go func() {
				defer wg.Done()
				removal = do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+album+"/media/remove", removeBody)
			}()
			rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID, saveBody(version, "Busy", entries...))
			wg.Wait()
			require.Equal(t, http.StatusOK, removal.Code, "round %d: %s", round, removal.Body.String())
			assert.JSONEq(t, fmt.Sprintf(`{"removed":%d}`, len(leaving)), removal.Body.String(), "round %d", round)
			version = checkSave(t, rec, version, len(entries), false, fmt.Sprintf("round %d", round))

			rec = do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+album+"/media", removeBody)
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		}
	})

	t.Run("a member leaving", func(t *testing.T) {
		album := insertAlbum(t, f.pool, f.userA, "Busy members")
		insertAlbumMember(t, f.pool, album, f.userB)
		alices, bobs := newItems(t, f.userA, "stay", 6), newItems(t, f.userB, "leave", 6)
		items := append(append([]string{}, alices...), bobs...)
		for _, id := range items {
			insertAlbumMedia(t, f.pool, album, id)
		}
		entries := entriesOf(items)
		alice := f.create(t, f.userA, album, "", `{"name":"Alice's"}`)
		addBob, addBobsItems := `{"user_id":"`+f.userB+`"}`, mediaIDsBody(t, bobs...)

		version := alice.Version
		for round := range slowRounds {
			bob := f.create(t, f.userB, album, "", `{"name":"Bob's"}`)
			// Bob leaves in even rounds; alice removes him in odd ones.
			remover := f.userB
			if round%2 == 1 {
				remover = f.userA
			}
			var wg sync.WaitGroup
			var removal, bobSave *httptest.ResponseRecorder
			wg.Add(2)
			go func() {
				defer wg.Done()
				removal = do(t, f.shows, remover, http.MethodDelete, "/api/albums/"+album+"/members/"+f.userB, "")
			}()
			go func() {
				defer wg.Done()
				bobSave = do(t, f.shows, f.userB, http.MethodPut, "/api/slideshows/"+bob.ID,
					saveBody(bob.Version, "Bob's", entries...))
			}()
			rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+alice.ID, saveBody(version, "Alice's", entries...))
			wg.Wait()
			msg := fmt.Sprintf("round %d", round)
			require.Equal(t, http.StatusNoContent, removal.Code, "%s: %s", msg, removal.Body.String())
			version = checkSave(t, rec, version, len(entries), false, msg+": alice's save")
			checkSave(t, bobSave, bob.Version, len(entries), true, msg+": bob's save")
			assert.Equal(t, http.StatusNotFound, do(t, f.shows, f.userA, http.MethodGet, "/api/slideshows/"+bob.ID, "").Code,
				"%s: bob's slideshow left with him", msg)
			assert.ElementsMatch(t, alices, albumContents(t, f.pool, album), "%s: and so did his items", msg)

			rec = do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+album+"/members", addBob)
			require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
			rec = do(t, f.shows, f.userB, http.MethodPost, "/api/albums/"+album+"/media", addBobsItems)
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		}
	})

	t.Run("the album deleted", func(t *testing.T) {
		alices, bobs := newItems(t, f.userA, "doomed", 6), newItems(t, f.userB, "doomed-b", 6)
		items := append(append([]string{}, alices...), bobs...)
		entries := entriesOf(items)
		for round := range slowRounds {
			album := insertAlbum(t, f.pool, f.userA, fmt.Sprintf("Doomed %d", round))
			insertAlbumMember(t, f.pool, album, f.userB)
			for _, id := range items {
				insertAlbumMedia(t, f.pool, album, id)
			}
			show := f.create(t, f.userA, album, "", `{"name":"Doomed"}`)

			var wg sync.WaitGroup
			var deletion *httptest.ResponseRecorder
			wg.Add(1)
			go func() {
				defer wg.Done()
				deletion = do(t, f.shows, f.userA, http.MethodDelete, "/api/albums/"+album, "")
			}()
			rec := do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID, saveBody(show.Version, "Doomed", entries...))
			wg.Wait()
			msg := fmt.Sprintf("round %d", round)
			require.Equal(t, http.StatusNoContent, deletion.Code, "%s: %s", msg, deletion.Body.String())
			checkSave(t, rec, show.Version, len(entries), true, msg)
			assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE album_id = $1`, album), msg)
			assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries WHERE album_id = $1`, album), msg)
		}
	})
}

// waitForLockWait waits until a statement containing text, run on the fixture's database, waits on
// a lock.
func waitForLockWait(t *testing.T, pool *pgxpool.Pool, text string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		var n int
		require.NoError(t, pool.QueryRow(context.Background(), `
			SELECT COUNT(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 IN query) > 0`,
			text).Scan(&n))
		if n > 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("no statement containing %q waits on a lock", text)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A removal from the album that Postgres aborts to break a deadlock with a save runs again, so the
// album route answers as without the save, not 500. Each case builds the cycle the review found:
// three items Y < Z < X (by ID), stored in an order that the removal's scan meets differently from
// the save's ORDER BY media_id, and a third transaction holding Z for a moment, as a scheduler
// would. The save locks Y and waits for Z; the removal deletes X and waits for Y; once Z is let go
// the save waits for X. The removal waited first, so its deadlock check runs first and it is the
// one aborted; it runs again once the save has committed. (Were the save aborted instead, it would
// run again after the removal, and the items and the album end as here.)
func TestSlideshows_RemovalDeadlockedWithASaveRunsAgain(t *testing.T) {
	// items makes the three items, Y < Z < X, of owners[i] for each (alice's when owners is empty).
	items := func(t *testing.T, f *slideshowFixture, owners ...string) (y, z, x string) {
		t.Helper()
		for round := 0; ; round++ {
			ids := make([]string, 3)
			for i := range ids {
				owner := f.userA
				if len(owners) > 0 {
					owner = owners[i]
				}
				ids[i] = insertShowMedia(t, f.pool, showMedia{owner: owner, name: fmt.Sprintf("cycle%d-%d.jpg", round, i),
					mediaType: "photo"})
			}
			// The owners are given in the order Y, Z, X: try again until the IDs sort that way.
			if ids[0] < ids[1] && ids[1] < ids[2] {
				return ids[0], ids[1], ids[2]
			}
			if len(owners) == 0 {
				sort.Strings(ids)
				return ids[0], ids[1], ids[2]
			}
		}
	}
	// race runs the save of show (alice's, listing x, y and z) against removal, with z held until
	// both wait on a lock, and returns the two answers.
	race := func(t *testing.T, f *slideshowFixture, album string, show testShow, x, y, z, removalSQL string,
		removal func() *httptest.ResponseRecorder) (save, removed *httptest.ResponseRecorder) {
		t.Helper()
		ctx := context.Background()
		holder, err := f.pool.Begin(ctx)
		require.NoError(t, err)
		defer func() { _ = holder.Rollback(ctx) }()
		_, err = holder.Exec(ctx, `SELECT 1 FROM album_media WHERE album_id = $1 AND media_id = $2 FOR UPDATE`, album, z)
		require.NoError(t, err)

		saveDone := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			saveDone <- do(t, f.shows, f.userA, http.MethodPut, "/api/slideshows/"+show.ID,
				saveBody(show.Version, show.Name, entryOf(x, ""), entryOf(y, ""), entryOf(z, "")))
		}()
		waitForLockWait(t, f.pool, "FOR KEY SHARE OF am")
		removalDone := make(chan *httptest.ResponseRecorder, 1)
		go func() { removalDone <- removal() }()
		waitForLockWait(t, f.pool, removalSQL)
		require.NoError(t, holder.Rollback(ctx))
		return <-saveDone, <-removalDone
	}

	t.Run("items removed", func(t *testing.T) {
		f := newSlideshowFixture(t)
		logs := captureLogs(t)
		album := insertAlbum(t, f.pool, f.userA, "Cycle")
		y, z, x := items(t, f)
		for _, id := range []string{x, z, y} { // the removal's scan meets X first
			insertAlbumMedia(t, f.pool, album, id)
		}
		show := f.create(t, f.userA, album, "", `{"name":"Cycle"}`)

		save, removal := race(t, f, album, show, x, y, z, "DELETE FROM album_media am USING media m",
			func() *httptest.ResponseRecorder {
				return do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+album+"/media/remove", mediaIDsBody(t, x, y))
			})
		require.Equal(t, http.StatusOK, removal.Code, removal.Body.String())
		assert.JSONEq(t, `{"removed":2}`, removal.Body.String(), "removed once")
		require.Equal(t, http.StatusOK, save.Code, save.Body.String())
		assert.Contains(t, logs.String(), "SQLSTATE 40P01", "the race ends in a deadlock")
		assert.Equal(t, []string{z}, albumContents(t, f.pool, album))
		assert.Equal(t, []string{z}, f.get(t, f.userA, show.ID, "").mediaIDs(), "the removal came after the save")
	})

	t.Run("a member leaving", func(t *testing.T) {
		f := newSlideshowFixture(t)
		logs := captureLogs(t)
		album := insertAlbum(t, f.pool, f.userA, "Cycle")
		insertAlbumMember(t, f.pool, album, f.userB)
		y, z, x := items(t, f, f.userB, f.userA, f.userB) // bob's Y and X, alice's Z
		for _, id := range []string{x, z, y} {
			insertAlbumMedia(t, f.pool, album, id)
		}
		show := f.create(t, f.userA, album, "", `{"name":"Cycle"}`)

		save, leave := race(t, f, album, show, x, y, z, "DELETE FROM album_members",
			func() *httptest.ResponseRecorder {
				return do(t, f.shows, f.userB, http.MethodDelete, "/api/albums/"+album+"/members/"+f.userB, "")
			})
		require.Equal(t, http.StatusNoContent, leave.Code, leave.Body.String())
		require.Equal(t, http.StatusOK, save.Code, save.Body.String())
		assert.Contains(t, logs.String(), "SQLSTATE 40P01", "the race ends in a deadlock")
		assert.Equal(t, []string{f.userA}, albumMemberIDs(t, f.pool, album))
		assert.Equal(t, []string{z}, albumContents(t, f.pool, album), "bob's items left with him")
		assert.Equal(t, []string{z}, f.get(t, f.userA, show.ID, "").mediaIDs())
	})

	t.Run("the album deleted", func(t *testing.T) {
		f := newSlideshowFixture(t)
		logs := captureLogs(t)
		album := insertAlbum(t, f.pool, f.userA, "Cycle")
		y, z, x := items(t, f)
		for _, id := range []string{x, y, z} { // the cascade meets X, then Y, which the save holds
			insertAlbumMedia(t, f.pool, album, id)
		}
		show := f.create(t, f.userA, album, "", `{"name":"Cycle"}`)

		save, deletion := race(t, f, album, show, x, y, z, "DELETE FROM albums",
			func() *httptest.ResponseRecorder {
				return do(t, f.shows, f.userA, http.MethodDelete, "/api/albums/"+album, "")
			})
		require.Equal(t, http.StatusNoContent, deletion.Code, deletion.Body.String())
		// Had Postgres aborted the save instead, it would run again after the deletion and find its
		// slideshow gone.
		assert.Contains(t, []int{http.StatusOK, http.StatusNotFound}, save.Code, save.Body.String())
		assert.Contains(t, logs.String(), "SQLSTATE 40P01", "the race ends in a deadlock")
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM albums WHERE id = $1`, album))
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE id = $1`, show.ID))
	})
}

// A slideshow's delete that Postgres aborts to break a deadlock with a removal from the album runs
// again, so it answers 204, not 500. The delete's cascade takes the slideshow's entries by
// position, while a removal of items, or of a member with their items, cascades into the entries
// item by item. Each case builds the cycle: the slideshow lists Y, W, X in that order, the removal
// takes X, then Y (X < Y by ID and stored first, so the removal meets X first however it scans),
// and a third transaction holds another slideshow's entry of X for a moment, as a scheduler would.
// The removal deletes the slideshow's entry of X and waits for that other entry; the delete takes
// Y and W and waits for X; once the holder lets go, the removal waits for Y. The delete waited
// first, so its deadlock check runs first and it is the one aborted; it runs again once the
// removal has committed. (Were the removal aborted instead, it would run again after the delete,
// execRemoval, and the album and its slideshows end as here.)
func TestSlideshows_DeleteDeadlockedWithARemovalRunsAgain(t *testing.T) {
	// items makes Y, W and X, Y owned by owners[0] and X by owners[1], W alice's, with X < Y by ID,
	// dated so that a slideshow lists Y, W, X, and stores them in the album with X first.
	items := func(t *testing.T, f *slideshowFixture, album string, owners ...string) (y, w, x string) {
		t.Helper()
		for round := 0; ; round++ {
			y = insertShowMedia(t, f.pool, showMedia{owner: owners[0], name: fmt.Sprintf("y%d.jpg", round),
				mediaType: "photo", takenAt: "2024-01-01T00:00:00Z"})
			x = insertShowMedia(t, f.pool, showMedia{owner: owners[1], name: fmt.Sprintf("x%d.jpg", round),
				mediaType: "photo", takenAt: "2024-01-03T00:00:00Z"})
			if x < y {
				break
			}
		}
		w = insertShowMedia(t, f.pool, showMedia{owner: f.userA, name: "w.jpg", mediaType: "photo",
			takenAt: "2024-01-02T00:00:00Z"})
		for _, id := range []string{x, y, w} {
			insertAlbumMedia(t, f.pool, album, id)
		}
		return y, w, x
	}
	// race runs alice's delete of target against removal, with other's entry of x held until both
	// wait on a lock, and returns the two answers.
	race := func(t *testing.T, f *slideshowFixture, target, other testShow, x, removalSQL string,
		removal func() *httptest.ResponseRecorder) (deletion, removed *httptest.ResponseRecorder) {
		t.Helper()
		ctx := context.Background()
		holder, err := f.pool.Begin(ctx)
		require.NoError(t, err)
		defer func() { _ = holder.Rollback(ctx) }()
		_, err = holder.Exec(ctx, `SELECT 1 FROM slideshow_entries WHERE slideshow_id = $1 AND media_id = $2 FOR UPDATE`,
			other.ID, x)
		require.NoError(t, err)

		removalDone := make(chan *httptest.ResponseRecorder, 1)
		go func() { removalDone <- removal() }()
		waitForLockWait(t, f.pool, removalSQL)
		deleteDone := make(chan *httptest.ResponseRecorder, 1)
		go func() { deleteDone <- do(t, f.shows, f.userA, http.MethodDelete, "/api/slideshows/"+target.ID, "") }()
		waitForLockWait(t, f.pool, "DELETE FROM slideshows ss")
		require.NoError(t, holder.Rollback(ctx))
		return <-deleteDone, <-removalDone
	}
	check := func(t *testing.T, f *slideshowFixture, logs fmt.Stringer, album string, deletion *httptest.ResponseRecorder,
		target, other testShow, w string) {
		t.Helper()
		require.Equal(t, http.StatusNoContent, deletion.Code, deletion.Body.String())
		assert.Contains(t, logs.String(), "SQLSTATE 40P01", "the race ends in a deadlock")
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE id = $1`, target.ID))
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries WHERE slideshow_id = $1`, target.ID))
		assert.Equal(t, []string{w}, albumContents(t, f.pool, album))
		assert.Equal(t, []string{w}, f.get(t, f.userA, other.ID, "").mediaIDs(), "the other slideshow keeps the rest")
	}

	t.Run("items removed", func(t *testing.T) {
		f := newSlideshowFixture(t)
		logs := captureLogs(t)
		album := insertAlbum(t, f.pool, f.userA, "Cycle")
		y, w, x := items(t, f, album, f.userA, f.userA)
		target := f.create(t, f.userA, album, "", `{"name":"Target"}`)
		other := f.create(t, f.userA, album, "", `{"name":"Other"}`)
		require.Equal(t, []string{y, w, x}, target.mediaIDs())

		deletion, removal := race(t, f, target, other, x, "DELETE FROM album_media am USING media m",
			func() *httptest.ResponseRecorder {
				return do(t, f.shows, f.userA, http.MethodPost, "/api/albums/"+album+"/media/remove", mediaIDsBody(t, x, y))
			})
		require.Equal(t, http.StatusOK, removal.Code, removal.Body.String())
		assert.JSONEq(t, `{"removed":2}`, removal.Body.String())
		check(t, f, logs, album, deletion, target, other, w)
	})

	t.Run("a member leaving", func(t *testing.T) {
		f := newSlideshowFixture(t)
		logs := captureLogs(t)
		album := insertAlbum(t, f.pool, f.userA, "Cycle")
		insertAlbumMember(t, f.pool, album, f.userB)
		y, w, x := items(t, f, album, f.userB, f.userB) // bob's Y and X in alice's slideshows
		target := f.create(t, f.userA, album, "", `{"name":"Target"}`)
		other := f.create(t, f.userA, album, "", `{"name":"Other"}`)
		require.Equal(t, []string{y, w, x}, target.mediaIDs())

		deletion, leave := race(t, f, target, other, x, "DELETE FROM album_members",
			func() *httptest.ResponseRecorder {
				return do(t, f.shows, f.userB, http.MethodDelete, "/api/albums/"+album+"/members/"+f.userB, "")
			})
		require.Equal(t, http.StatusNoContent, leave.Code, leave.Body.String())
		assert.Equal(t, []string{f.userA}, albumMemberIDs(t, f.pool, album))
		check(t, f, logs, album, deletion, target, other, w)
	})
}

// A create counts its selection twice: once without locks, then again in the statement that stores
// it (slideshowSelectionInsertSQL). These run the transaction itself on a selection that the first
// count would have let through and that has since grown past 1,000 items, or lost every item: it
// stores nothing and says why.
func TestSlideshows_CreateCountsAgainAsItStores(t *testing.T) {
	f := newSlideshowFixture(t)
	ctx := context.Background()
	h := &SlideshowHandler{db: f.pool, storage: f.store}
	createTx := func(t *testing.T, album string) createResult {
		t.Helper()
		conds, args, albumArg := newSlideshowSelection(url.Values{}, f.userA, album, "")
		res, err := h.createTx(ctx, f.userA, album, "All", conds, args, albumArg)
		require.NoError(t, err)
		assert.False(t, res.notMember)
		assert.Empty(t, res.show.ID)
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE album_id = $1`, album),
			"the slideshow rolled back")
		assert.Zero(t, countShowRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries WHERE album_id = $1`, album),
			"no entry stored")
		return res
	}

	t.Run("1,001 items", func(t *testing.T) {
		album := insertAlbum(t, f.pool, f.userA, "Grown")
		_, err := f.pool.Exec(ctx, `
			WITH made AS (
				INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at)
				SELECT $1, 'grown' || n || '.jpg', 'photo', 'media/grown/' || n, 'grown-' || n,
				       TIMESTAMPTZ '2024-01-01 00:00Z' + n * INTERVAL '1 minute'
				FROM generate_series(1, 1001) n
				RETURNING id, owner_id)
			INSERT INTO album_media (album_id, media_id, owner_id) SELECT $2, id, owner_id FROM made`, f.userA, album)
		require.NoError(t, err)

		res := createTx(t, album)
		assert.Equal(t, "This selection has 1,001 items. A slideshow holds at most 1,000.", res.refusal)
	})

	t.Run("none left", func(t *testing.T) {
		album := insertAlbum(t, f.pool, f.userA, "Emptied")
		res := createTx(t, album)
		assert.Equal(t, "No item of the album matches this selection.", res.refusal)
	})
}
