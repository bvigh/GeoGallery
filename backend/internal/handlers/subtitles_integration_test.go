package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// srtOf is a SubRip file of one subtitle per text, a second each.
func srtOf(texts ...string) string {
	file := ""
	for i, text := range texts {
		at := time.Unix(int64(i), 0).UTC()
		file += "1\n" + at.Format("15:04:05,000") + " --> " + at.Add(time.Second).Format("15:04:05,000") + "\n" + text + "\n\n"
	}
	return file
}

func setMediaType(t *testing.T, pool *pgxpool.Pool, mediaID, mediaType string) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `UPDATE media SET media_type = $2 WHERE id = $1`, mediaID, mediaType)
	require.NoError(t, err)
}

func decodeTracks(t *testing.T, rec *httptest.ResponseRecorder) []subtitleTrack {
	t.Helper()
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var tracks []subtitleTrack
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &tracks), rec.Body.String())
	return tracks
}

func trackLanguages(tracks []subtitleTrack) []string {
	languages := []string{}
	for _, track := range tracks {
		languages = append(languages, track.Language)
	}
	return languages
}

// A's flat video and 360° video are shared with B through an album; carol is in no album.
func TestSubtitles_Integration(t *testing.T) {
	f := newSharingFixture(t)
	setMediaType(t, f.pool, f.mediaA, "video")
	setMediaType(t, f.pool, f.mediaAUnlocated, "video_360")
	flat := "/api/media/" + f.mediaA + "/subtitles"
	sphere := "/api/media/" + f.mediaAUnlocated + "/subtitles"

	// Run in order: each step builds on the ones before.
	t.Run("the owner adds tracks to a flat and a 360° video", func(t *testing.T) {
		assert.Empty(t, decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, "")))
		for _, path := range []string{flat + "/hu", flat + "/en", sphere + "/en"} {
			rec := do(t, f.router, f.userA, http.MethodPut, path, srtOf("One", "Two"))
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		}
		tracks := decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, ""))
		require.Equal(t, []string{"en", "hu"}, trackLanguages(tracks), "by language")
		assert.Equal(t, 2, tracks[0].Cues)
		assert.Equal(t, []string{"en"}, trackLanguages(decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, sphere, ""))))
	})

	t.Run("a track in a language it has takes the old one's place", func(t *testing.T) {
		before := decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, ""))
		rec := do(t, f.router, f.userA, http.MethodPut, flat+"/ENG", srtOf("Instead"))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var put subtitleTrack
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &put))

		after := decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, ""))
		require.Equal(t, []string{"en", "hu"}, trackLanguages(after))
		assert.Equal(t, 1, after[0].Cues)
		assert.True(t, put.UpdatedAt.Equal(after[0].UpdatedAt), "the answer is what the list says")
		assert.True(t, after[0].UpdatedAt.After(before[0].UpdatedAt), "so the players load it again")
		assert.Equal(t, before[1], after[1], "the other track stays as it was")
		assert.Equal(t, "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nInstead\n",
			do(t, f.router, f.userA, http.MethodGet, flat+"/en", "").Body.String())
	})

	t.Run("text PostgreSQL could refuse is stored", func(t *testing.T) {
		rec := do(t, f.router, f.userA, http.MethodPut, flat+"/de", srtOf("a\x00b &#0; &#xD800; 🎬"))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.Equal(t, "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nab \ufffd \ufffd 🎬\n",
			do(t, f.router, f.userA, http.MethodGet, flat+"/de", "").Body.String())
		require.Equal(t, http.StatusNoContent, do(t, f.router, f.userA, http.MethodDelete, flat+"/de", "").Code)
	})

	t.Run("only a video takes subtitles", func(t *testing.T) {
		rec := do(t, f.router, f.userB, http.MethodPut, "/api/media/"+f.mediaB+"/subtitles/en", srtOf("One"))
		assert.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
		assert.Contains(t, rec.Body.String(), "only a video")
		const missing = "/api/media/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/subtitles/en"
		assert.Equal(t, http.StatusNotFound, do(t, f.router, f.userA, http.MethodPut, missing, srtOf("One")).Code)
	})

	t.Run("an album member reads them and changes nothing", func(t *testing.T) {
		before := decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, ""))
		assert.Equal(t, before, decodeTracks(t, do(t, f.router, f.userB, http.MethodGet, flat, "")))
		rec := do(t, f.router, f.userB, http.MethodGet, flat+"/en", "")
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Contains(t, rec.Body.String(), "Instead")

		assert.Equal(t, http.StatusNotFound, do(t, f.router, f.userB, http.MethodPut, flat+"/en", srtOf("Mine")).Code)
		assert.Equal(t, http.StatusNotFound, do(t, f.router, f.userB, http.MethodPut, flat+"/fr", srtOf("Mine")).Code)
		assert.Equal(t, http.StatusNotFound, do(t, f.router, f.userB, http.MethodDelete, flat+"/en", "").Code)
		assert.Equal(t, before, decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, "")))
	})

	t.Run("nobody else reads them, a former member included", func(t *testing.T) {
		unreadable := func(user string) {
			assert.Empty(t, decodeTracks(t, do(t, f.router, user, http.MethodGet, flat, "")))
			assert.Equal(t, http.StatusNotFound, do(t, f.router, user, http.MethodGet, flat+"/en", "").Code)
		}
		unreadable(f.carol)
		_, err := f.pool.Exec(context.Background(), `DELETE FROM album_members WHERE album_id = $1 AND user_id = $2`, f.family, f.userB)
		require.NoError(t, err)
		unreadable(f.userB)
	})

	t.Run("the owner deletes one track", func(t *testing.T) {
		assert.Equal(t, http.StatusNoContent, do(t, f.router, f.userA, http.MethodDelete, flat+"/EN", "").Code)
		assert.Equal(t, []string{"hu"}, trackLanguages(decodeTracks(t, do(t, f.router, f.userA, http.MethodGet, flat, ""))))
		assert.Equal(t, http.StatusNotFound, do(t, f.router, f.userA, http.MethodGet, flat+"/en", "").Code)
		assert.Equal(t, http.StatusNotFound, do(t, f.router, f.userA, http.MethodDelete, flat+"/en", "").Code, "it is gone")
	})

	t.Run("a deleted video takes its tracks along", func(t *testing.T) {
		require.Equal(t, http.StatusNoContent, do(t, f.router, f.userA, http.MethodDelete, "/api/media/"+f.mediaA, "").Code)
		var of []string
		require.NoError(t, f.pool.QueryRow(context.Background(), `SELECT array_agg(media_id::text) FROM media_subtitle`).Scan(&of))
		assert.Equal(t, []string{f.mediaAUnlocated}, of, "only the other video's is left")
	})
}

// A track stored while its video is being deleted waits for the delete, and then finds no video.
func TestSubtitles_PutWhileTheVideoIsDeleted(t *testing.T) {
	f := newOwnershipFixture(t)
	ctx := context.Background()
	setMediaType(t, f.pool, f.mediaA, "video")
	tx, err := f.pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `DELETE FROM media WHERE id = $1`, f.mediaA)
	require.NoError(t, err)

	answer := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		answer <- do(t, f.router, f.userA, http.MethodPut, "/api/media/"+f.mediaA+"/subtitles/en", srtOf("Late"))
	}()
	waitForLockWait(t, f.pool, "INSERT INTO media_subtitle")
	require.NoError(t, tx.Commit(ctx))
	rec := <-answer
	assert.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
}
