package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"testing"

	"github.com/bvigh/geogallery/internal/auth"
	"github.com/bvigh/geogallery/internal/config"
	"github.com/bvigh/geogallery/internal/handlers"
	"github.com/bvigh/geogallery/internal/testdb"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The keys of a saved slideshow on the wire, as frontend/src/types/index.ts reads them
// (SlideshowSummary, SavedSlideshow, SavedSlideshowEntry, SlideshowItemDetails). A key renamed on
// either side fails here.
var (
	slideshowSummaryKeys = []string{"album_id", "can_delete", "created_at", "entry_count", "id", "is_author",
		"length_s", "name", "owner_id", "owner_name", "updated_at"}
	slideshowDetailKeys = append([]string{"album_name", "auto_motion", "entries", "photo_s", "trail", "transition",
		"version", "video_sound"}, slideshowSummaryKeys...)
	slideshowEntryKeys = []string{"clip_end_s", "clip_start_s", "duration_s", "item", "media_id", "motion", "sound"}
	slideshowItemKeys  = []string{"duration_sec", "filename", "gps_confidence", "height_px", "id", "initial_fov",
		"initial_pitch", "initial_yaw", "lat", "lng", "media_type", "owner_id", "owner_name", "taken_at", "width_px"}
)

func keysOf(t *testing.T, v any) []string {
	t.Helper()
	m, ok := v.(map[string]any)
	require.True(t, ok, "want a JSON object, got %T", v)
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func sorted(keys ...string) []string {
	out := append([]string{}, keys...)
	sort.Strings(out)
	return out
}

// Every slideshow route through the real router: a token reaches the database on the four it may
// use, and gets 403 on DELETE, which a session reaches. The answers carry exactly the keys the
// frontend's types read.
func TestRouter_SlideshowRoutes(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	var userID, albumID, photoID, videoID string
	require.NoError(t, pool.QueryRow(ctx, `
		INSERT INTO users (issuer, subject, email, display_name) VALUES ('https://idp.test', 'me', 'me@example.test', 'Me')
		RETURNING id::text`).Scan(&userID))
	require.NoError(t, pool.QueryRow(ctx, `
		INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at)
		VALUES ($1, 'lake.jpg', 'photo', 'media/test/lake.jpg', 'hash-photo', '2024-05-01T10:00:00Z')
		RETURNING id::text`, userID).Scan(&photoID))
	require.NoError(t, pool.QueryRow(ctx, `
		INSERT INTO media (owner_id, filename, media_type, storage_key, file_hash, taken_at, duration_sec)
		VALUES ($1, 'boat.mp4', 'video', 'media/test/boat.mp4', 'hash-video', '2024-05-02T10:00:00Z', 12)
		RETURNING id::text`, userID).Scan(&videoID))
	require.NoError(t, pool.QueryRow(ctx, `INSERT INTO albums (owner_id, name) VALUES ($1, 'Summer') RETURNING id::text`,
		userID).Scan(&albumID))
	_, err := pool.Exec(ctx, `INSERT INTO album_members (album_id, user_id) VALUES ($1, $2)`, albumID, userID)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO album_media (album_id, media_id, owner_id) VALUES ($1, $2, $4), ($1, $3, $4)`,
		albumID, photoID, videoID, userID)
	require.NoError(t, err)

	cfg := &config.Config{PublicOrigin: "http://localhost:5173", SessionTTLHours: 720}
	h := routeHandlers{slideshows: handlers.NewSlideshowHandler(pool, nil)}
	router := newRouter(http.NewCrossOriginProtection(), auth.New(compressStore{userID: userID}, nil, cfg), h)

	call := func(method, path string, body any, token bool) *httptest.ResponseRecorder {
		var reader *bytes.Reader
		if body != nil {
			raw, err := json.Marshal(body)
			require.NoError(t, err)
			reader = bytes.NewReader(raw)
		} else {
			reader = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, reader)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if token {
			req.Header.Set("Authorization", "Bearer "+testToken)
		} else {
			req.AddCookie(&http.Cookie{Name: "gg_session", Value: userSession})
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	decode := func(t *testing.T, rec *httptest.ResponseRecorder, status int) any {
		t.Helper()
		require.Equal(t, status, rec.Code, rec.Body.String())
		var got any
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
		return got
	}

	// Made with a token, as api.createSlideshow sends it: the filters in the query, the name in the body.
	created := decode(t, call(http.MethodPost, "/api/albums/"+albumID+"/slideshows?media_type=photo&media_type=video",
		map[string]any{"name": "Lake"}, true), http.StatusCreated).(map[string]any)
	assert.Equal(t, sorted(slideshowDetailKeys...), keysOf(t, created))
	showID := created["id"].(string)
	entries := created["entries"].([]any)
	require.Len(t, entries, 2)
	assert.Equal(t, sorted(slideshowEntryKeys...), keysOf(t, entries[0]))
	first := entries[0].(map[string]any)
	assert.Equal(t, sorted(slideshowItemKeys...), keysOf(t, first["item"]), "no tile key without include=tile")
	assert.Equal(t, photoID, first["media_id"])
	assert.Equal(t, float64(1), created["version"])

	t.Run("a token lists the album's slideshows", func(t *testing.T) {
		list := decode(t, call(http.MethodGet, "/api/albums/"+albumID+"/slideshows", nil, true), http.StatusOK).([]any)
		require.Len(t, list, 1)
		assert.Equal(t, sorted(slideshowSummaryKeys...), keysOf(t, list[0]))
		row := list[0].(map[string]any)
		assert.Equal(t, "Me", row["owner_name"])
		assert.Equal(t, true, row["is_author"])
		assert.Equal(t, float64(2), row["entry_count"])
		assert.Equal(t, float64(17), row["length_s"], "the photo's 5 s and the video's 12 s")
	})

	t.Run("a token reads it with its tiles, null until made", func(t *testing.T) {
		got := decode(t, call(http.MethodGet, "/api/slideshows/"+showID+"?include=tile", nil, true), http.StatusOK).(map[string]any)
		item := got["entries"].([]any)[0].(map[string]any)["item"].(map[string]any)
		assert.Equal(t, sorted(append([]string{"tile"}, slideshowItemKeys...)...), keysOf(t, item))
		assert.Nil(t, item["tile"])
	})

	// The body lib/slideshowEdit.ts' toSaveInput builds: every key, explicit nulls.
	save := func(version int) map[string]any {
		return map[string]any{
			"version": version, "name": "Lake, reversed", "photo_s": 4, "transition": "cut",
			"auto_motion": false, "video_sound": true, "trail": false,
			"entries": []map[string]any{
				{"media_id": videoID, "duration_s": nil, "clip_start_s": 2, "clip_end_s": 8, "sound": false, "motion": nil},
				{"media_id": photoID, "duration_s": 3, "clip_start_s": nil, "clip_end_s": nil, "sound": nil,
					"motion": []map[string]any{{"t": 0, "x": 0.5, "y": 0.5, "zoom": 1}, {"t": 1, "x": 0.4, "y": 0.5, "zoom": 1.2}}},
			},
		}
	}

	t.Run("a token saves it as the editor sends it", func(t *testing.T) {
		got := decode(t, call(http.MethodPut, "/api/slideshows/"+showID, save(1), true), http.StatusOK).(map[string]any)
		assert.Equal(t, sorted(append([]string{"dropped"}, slideshowDetailKeys...)...), keysOf(t, got))
		assert.Equal(t, float64(0), got["dropped"])
		assert.Equal(t, float64(2), got["version"])
		assert.Equal(t, float64(4), got["photo_s"])
		assert.Equal(t, float64(9), got["length_s"], "the clip's 6 s and the photo's own 3 s")
		saved := got["entries"].([]any)
		require.Len(t, saved, 2)
		video, photo := saved[0].(map[string]any), saved[1].(map[string]any)
		assert.Equal(t, videoID, video["media_id"])
		assert.Equal(t, false, video["sound"])
		assert.Equal(t, float64(2), video["clip_start_s"])
		assert.Equal(t, photoID, photo["media_id"])
		assert.Equal(t, float64(3), photo["duration_s"])
		assert.Equal(t, []any{
			map[string]any{"t": float64(0), "x": 0.5, "y": 0.5, "zoom": float64(1)},
			map[string]any{"t": float64(1), "x": 0.4, "y": 0.5, "zoom": 1.2},
		}, photo["motion"])
	})

	t.Run("a stale version is a 409 the client reads as JSON", func(t *testing.T) {
		rec := call(http.MethodPut, "/api/slideshows/"+showID, save(1), true)
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
		assert.Equal(t, map[string]any{"error": "stale_version", "version": float64(2)}, decode(t, rec, http.StatusConflict))
	})

	t.Run("a token cannot delete it; a session can", func(t *testing.T) {
		assert.Equal(t, http.StatusForbidden, call(http.MethodDelete, "/api/slideshows/"+showID, nil, true).Code)
		rec := call(http.MethodDelete, "/api/slideshows/"+showID, nil, false)
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		assert.Equal(t, http.StatusNotFound, call(http.MethodGet, "/api/slideshows/"+showID, nil, true).Code)
	})
}
