package db_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// createSlideshow inserts a slideshow of album albumID by ownerID with the default settings.
func createSlideshow(t *testing.T, pool *pgxpool.Pool, albumID, ownerID, name string) string {
	t.Helper()
	var id string
	require.NoError(t, pool.QueryRow(context.Background(),
		`INSERT INTO slideshows (album_id, owner_id, name) VALUES ($1, $2, $3) RETURNING id::text`,
		albumID, ownerID, name).Scan(&id))
	return id
}

func addEntry(t *testing.T, pool *pgxpool.Pool, showID, albumID string, position int, mediaID string) {
	t.Helper()
	_, err := pool.Exec(context.Background(),
		`INSERT INTO slideshow_entries (slideshow_id, position, album_id, media_id) VALUES ($1, $2, $3, $4)`,
		showID, position, albumID, mediaID)
	require.NoError(t, err)
}

// entryMedia lists slideshow showID's items by position.
func entryMedia(t *testing.T, pool *pgxpool.Pool, showID string) []string {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		`SELECT media_id::text FROM slideshow_entries WHERE slideshow_id = $1 ORDER BY position`, showID)
	require.NoError(t, err)
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		require.NoError(t, rows.Scan(&id))
		ids = append(ids, id)
	}
	require.NoError(t, rows.Err())
	return ids
}

// slideshowFixture: the album fixture with Bob's photo in the album too, a slideshow of each of
// them, and Alice's second photo in her own other album.
type slideshowFixture struct {
	albumFixture
	aliceShow, bobShow string
	otherAlbum         string // Alice's, holding mediaAlice2; Bob is not in it
}

func newSlideshowFixture(t *testing.T) slideshowFixture {
	t.Helper()
	f := slideshowFixture{albumFixture: newAlbumFixture(t)}
	contribute(t, f.pool, f.album, f.mediaBob, f.bob)
	f.aliceShow = createSlideshow(t, f.pool, f.album, f.alice, "Alice's")
	f.bobShow = createSlideshow(t, f.pool, f.album, f.bob, "Bob's")
	f.otherAlbum = createAlbum(t, f.pool, f.alice, "Alice's other")
	contribute(t, f.pool, f.otherAlbum, f.mediaAlice2, f.alice)
	return f
}

func TestSlideshowsSchema_Defaults(t *testing.T) {
	f := newSlideshowFixture(t)
	var photoS float32
	var transition string
	var autoMotion, videoSound, trail bool
	var version int
	require.NoError(t, f.pool.QueryRow(context.Background(), `
		SELECT photo_s, transition, auto_motion, video_sound, trail, version FROM slideshows WHERE id = $1`,
		f.aliceShow).Scan(&photoS, &transition, &autoMotion, &videoSound, &trail, &version))
	assert.Equal(t, float32(5), photoS)
	assert.Equal(t, "fade", transition)
	assert.True(t, autoMotion && videoSound && trail)
	assert.Equal(t, 1, version)
}

func TestSlideshowsSchema_Constraints(t *testing.T) {
	f := newSlideshowFixture(t)
	// mediaAlice2 is in Alice's other album, and in a slideshow of hers there.
	otherShow := createSlideshow(t, f.pool, f.otherAlbum, f.alice, "Elsewhere")
	addEntry(t, f.pool, f.aliceShow, f.album, 0, f.mediaAlice)

	const insertShow = `INSERT INTO slideshows (album_id, owner_id, name, photo_s, transition) VALUES ($1, $2, $3, $4, $5)`
	const insertEntry = `
		INSERT INTO slideshow_entries (slideshow_id, position, album_id, media_id, duration_s, clip_start_s, clip_end_s, motion)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`
	show := func(album, owner, name string, photoS float64, transition string) []any {
		return []any{album, owner, name, photoS, transition}
	}
	entry := func(position int, media string, duration, start, end any, motion any) []any {
		return []any{f.bobShow, position, f.album, media, duration, start, end, motion}
	}

	// wantName is the violated constraint.
	tests := []struct {
		name     string
		sql      string
		args     []any
		wantCode string
		wantName string
	}{
		{"the album's owner makes one", insertShow, show(f.album, f.alice, "x", 5, "fade"), "", ""},
		{"a member makes one", insertShow, show(f.album, f.bob, "x", 5, "cut"), "", ""},
		{"someone who is not a member", insertShow, show(f.album, f.carol, "x", 5, "fade"),
			"23503", "slideshows_album_id_owner_id_fkey"},
		{"an unknown album", insertShow, show(unknownID, f.alice, "x", 5, "fade"),
			"23503", "slideshows_album_id_owner_id_fkey"},
		{"an empty name", insertShow, show(f.album, f.bob, "", 5, "fade"), "23514", "slideshows_name_check"},
		{"a name of 201 characters", insertShow, show(f.album, f.bob, strings.Repeat("é", 201), 5, "fade"),
			"23514", "slideshows_name_check"},
		{"a name of 200 characters", insertShow, show(f.album, f.bob, strings.Repeat("é", 200), 5, "fade"), "", ""},
		{"photo_s at 0.5 and 600", `INSERT INTO slideshows (album_id, owner_id, name, photo_s)
			VALUES ($1, $2, 'a', 0.5), ($1, $2, 'b', 600)`, []any{f.album, f.bob}, "", ""},
		{"photo_s below 0.5", insertShow, show(f.album, f.bob, "x", 0.4, "fade"), "23514", "slideshows_photo_s_check"},
		{"photo_s above 600", insertShow, show(f.album, f.bob, "x", 600.5, "fade"), "23514", "slideshows_photo_s_check"},
		{"another transition", insertShow, show(f.album, f.bob, "x", 5, "dissolve"), "23514", "slideshows_transition_check"},

		{"an entry of an item in the album", insertEntry, entry(0, f.mediaAlice, nil, nil, nil, nil), "", ""},
		{"the same item again", insertEntry, entry(1, f.mediaAlice, nil, nil, nil, nil), "", ""},
		{"an entry of the member's own item", insertEntry, entry(2, f.mediaBob, nil, nil, nil, nil), "", ""},
		{"an item not in the album", insertEntry, entry(3, f.mediaAlice2, nil, nil, nil, nil),
			"23503", "slideshow_entries_album_id_media_id_fkey"},
		{"an item of someone not in the album", insertEntry, entry(3, f.mediaCarol, nil, nil, nil, nil),
			"23503", "slideshow_entries_album_id_media_id_fkey"},
		{"an entry whose album is not its slideshow's", insertEntry,
			[]any{f.aliceShow, 1, f.otherAlbum, f.mediaAlice2, nil, nil, nil, nil},
			"23503", "slideshow_entries_slideshow_id_album_id_fkey"},
		{"an entry in another album's slideshow, naming this album", insertEntry,
			[]any{otherShow, 0, f.album, f.mediaAlice, nil, nil, nil, nil},
			"23503", "slideshow_entries_slideshow_id_album_id_fkey"},
		{"an unknown slideshow", insertEntry, []any{unknownID, 0, f.album, f.mediaAlice, nil, nil, nil, nil},
			"23503", "slideshow_entries_slideshow_id_album_id_fkey"},
		{"a position taken", insertEntry, entry(0, f.mediaBob, nil, nil, nil, nil), "23505", "slideshow_entries_pkey"},
		{"position 999", insertEntry, entry(999, f.mediaAlice, nil, nil, nil, nil), "", ""},
		{"position 1000", insertEntry, entry(1000, f.mediaAlice, nil, nil, nil, nil), "23514", "slideshow_entries_position_check"},
		{"position -1", insertEntry, entry(-1, f.mediaAlice, nil, nil, nil, nil), "23514", "slideshow_entries_position_check"},
		{"a duration of 0.5", insertEntry, entry(10, f.mediaAlice, 0.5, nil, nil, nil), "", ""},
		{"a duration below 0.5", insertEntry, entry(11, f.mediaAlice, 0.4, nil, nil, nil), "23514", "slideshow_entries_duration_s_check"},
		{"a duration above 600", insertEntry, entry(11, f.mediaAlice, 601.0, nil, nil, nil), "23514", "slideshow_entries_duration_s_check"},
		{"a clip of exactly 0.5 s", insertEntry, entry(12, f.mediaAlice, nil, 2.0, 2.5, nil), "", ""},
		{"a clip's start alone", insertEntry, entry(13, f.mediaAlice, nil, 2.0, nil, nil), "", ""},
		{"a clip's end alone", insertEntry, entry(14, f.mediaAlice, nil, nil, 0.1, nil), "", ""},
		{"a clip starting before 0", insertEntry, entry(15, f.mediaAlice, nil, -1.0, nil, nil), "23514", "slideshow_entries_clip_start_s_check"},
		{"a clip ending at 0", insertEntry, entry(15, f.mediaAlice, nil, nil, 0.0, nil), "23514", "slideshow_entries_clip_end_s_check"},
		{"a clip under 0.5 s", insertEntry, entry(15, f.mediaAlice, nil, 2.0, 2.4, nil), "23514", "slideshow_entries_check"},
		{"a clip ending before it starts", insertEntry, entry(15, f.mediaAlice, nil, 5.0, 2.0, nil), "23514", "slideshow_entries_check"},
		{"motion an array", insertEntry, entry(16, f.mediaAlice, nil, nil, nil, `[{"t":0,"x":0.5,"y":0.5,"zoom":1}]`), "", ""},
		{"motion an object", insertEntry, entry(17, f.mediaAlice, nil, nil, nil, `{"t":0}`), "23514", "slideshow_entries_motion_check"},
		{"motion text", insertEntry, entry(17, f.mediaAlice, nil, nil, nil, `"zoom"`), "23514", "slideshow_entries_motion_check"},
		{"motion a number", insertEntry, entry(17, f.mediaAlice, nil, nil, nil, `1`), "23514", "slideshow_entries_motion_check"},
		{"motion JSON null", insertEntry, entry(17, f.mediaAlice, nil, nil, nil, `null`), "23514", "slideshow_entries_motion_check"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.pool.Exec(context.Background(), tc.sql, tc.args...)
			if tc.wantCode == "" {
				assert.NoError(t, err)
				return
			}
			var pgErr *pgconn.PgError
			require.True(t, errors.As(err, &pgErr), "want PgError, got %v", err)
			assert.Equal(t, tc.wantCode, pgErr.Code)
			assert.Equal(t, tc.wantName, pgErr.ConstraintName)
		})
	}
}

// An item that leaves an album leaves every slideshow in that album, and only there.
func TestSlideshowsSchema_RemovingAnItemFromTheAlbumCascades(t *testing.T) {
	f := newSlideshowFixture(t)
	contribute(t, f.pool, f.otherAlbum, f.mediaAlice, f.alice)
	otherShow := createSlideshow(t, f.pool, f.otherAlbum, f.alice, "Elsewhere")
	addEntry(t, f.pool, f.aliceShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, f.aliceShow, f.album, 1, f.mediaBob)
	addEntry(t, f.pool, f.aliceShow, f.album, 2, f.mediaAlice)
	addEntry(t, f.pool, f.bobShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, otherShow, f.otherAlbum, 0, f.mediaAlice)

	_, err := f.pool.Exec(context.Background(),
		`DELETE FROM album_media WHERE album_id = $1 AND media_id = $2`, f.album, f.mediaAlice)
	require.NoError(t, err)

	assert.Equal(t, []string{f.mediaBob}, entryMedia(t, f.pool, f.aliceShow), "both of its entries go, the rest stay")
	assert.Empty(t, entryMedia(t, f.pool, f.bobShow))
	assert.Equal(t, []string{f.mediaAlice}, entryMedia(t, f.pool, otherShow), "another album's slideshow keeps it")
	assert.Equal(t, 3, countRows(t, f.pool, `SELECT COUNT(*) FROM slideshows`), "the slideshows stay")
}

func TestSlideshowsSchema_DeletingMediaLeavesEverySlideshow(t *testing.T) {
	f := newSlideshowFixture(t)
	contribute(t, f.pool, f.otherAlbum, f.mediaAlice, f.alice)
	otherShow := createSlideshow(t, f.pool, f.otherAlbum, f.alice, "Elsewhere")
	addEntry(t, f.pool, f.aliceShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, f.aliceShow, f.album, 1, f.mediaBob)
	addEntry(t, f.pool, otherShow, f.otherAlbum, 0, f.mediaAlice)
	addEntry(t, f.pool, otherShow, f.otherAlbum, 1, f.mediaAlice2)

	_, err := f.pool.Exec(context.Background(), `DELETE FROM media WHERE id = $1`, f.mediaAlice)
	require.NoError(t, err)

	assert.Equal(t, []string{f.mediaBob}, entryMedia(t, f.pool, f.aliceShow))
	assert.Equal(t, []string{f.mediaAlice2}, entryMedia(t, f.pool, otherShow))
}

// A member who leaves takes their slideshows along, and their items out of everyone else's.
func TestSlideshowsSchema_AMemberLeavingCascades(t *testing.T) {
	f := newSlideshowFixture(t)
	addEntry(t, f.pool, f.aliceShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, f.aliceShow, f.album, 1, f.mediaBob)
	addEntry(t, f.pool, f.bobShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, f.bobShow, f.album, 1, f.mediaBob)

	_, err := f.pool.Exec(context.Background(),
		`DELETE FROM album_members WHERE album_id = $1 AND user_id = $2`, f.album, f.bob)
	require.NoError(t, err)

	assert.Zero(t, countRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE id = $1`, f.bobShow), "Bob's slideshow goes")
	assert.Zero(t, countRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries WHERE slideshow_id = $1`, f.bobShow))
	assert.Equal(t, []string{f.mediaAlice}, entryMedia(t, f.pool, f.aliceShow), "Bob's item leaves Alice's")
	assert.Equal(t, 1, countRows(t, f.pool, `SELECT COUNT(*) FROM media WHERE id = $1`, f.mediaBob), "the item itself stays")
}

func TestSlideshowsSchema_DeletingTheAlbumCascades(t *testing.T) {
	f := newSlideshowFixture(t)
	otherShow := createSlideshow(t, f.pool, f.otherAlbum, f.alice, "Elsewhere")
	addEntry(t, f.pool, f.aliceShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, f.bobShow, f.album, 0, f.mediaBob)
	addEntry(t, f.pool, otherShow, f.otherAlbum, 0, f.mediaAlice2)

	_, err := f.pool.Exec(context.Background(), `DELETE FROM albums WHERE id = $1`, f.album)
	require.NoError(t, err)

	assert.Zero(t, countRows(t, f.pool, `SELECT COUNT(*) FROM slideshows WHERE album_id = $1`, f.album))
	assert.Zero(t, countRows(t, f.pool, `SELECT COUNT(*) FROM slideshow_entries WHERE album_id = $1`, f.album))
	assert.Equal(t, []string{f.mediaAlice2}, entryMedia(t, f.pool, otherShow), "another album's slideshow stays")
	assert.Equal(t, 4, countRows(t, f.pool, `SELECT COUNT(*) FROM media`), "no media is deleted")
}

func TestSlideshowsSchema_DeletingASlideshowTakesOnlyItsEntries(t *testing.T) {
	f := newSlideshowFixture(t)
	addEntry(t, f.pool, f.aliceShow, f.album, 0, f.mediaAlice)
	addEntry(t, f.pool, f.bobShow, f.album, 0, f.mediaAlice)

	_, err := f.pool.Exec(context.Background(), `DELETE FROM slideshows WHERE id = $1`, f.aliceShow)
	require.NoError(t, err)

	assert.Empty(t, entryMedia(t, f.pool, f.aliceShow))
	assert.Equal(t, []string{f.mediaAlice}, entryMedia(t, f.pool, f.bobShow))
	assert.ElementsMatch(t, []string{f.mediaAlice, f.mediaBob}, albumMediaIDs(t, f.pool, f.album), "the album keeps its items")
}
