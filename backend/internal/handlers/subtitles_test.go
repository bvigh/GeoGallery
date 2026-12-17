package handlers

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	subtitleMediaID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	oneCueSRT       = "1\r\n00:00:01,000 --> 00:00:02,500\r\n<font color=red>Hello</font> & <i>bye</i>\r\n"
	oneCueWebVTT    = "WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHello &amp; <i>bye</i>\n"
)

// fakeSubtitleDB answers the handler's one statement per request. A request that should not reach
// the database leaves calls at 0.
type fakeSubtitleDB struct {
	rows  *mockRows
	scan  func(dest ...any) error
	tag   pgconn.CommandTag
	err   error
	calls int
	sql   string
	args  []any
}

func (f *fakeSubtitleDB) record(sql string, args []any) {
	f.calls++
	f.sql, f.args = sql, args
}

func (f *fakeSubtitleDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	f.record(sql, args)
	if f.err != nil {
		return nil, f.err
	}
	return f.rows, nil
}

func (f *fakeSubtitleDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	f.record(sql, args)
	if f.err != nil {
		return &mockRow{scanFn: func(...any) error { return f.err }}
	}
	return &mockRow{scanFn: f.scan}
}

func (f *fakeSubtitleDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	f.record(sql, args)
	return f.tag, f.err
}

func callSubtitles(t *testing.T, db *fakeSubtitleDB, method, path string, body io.Reader) *httptest.ResponseRecorder {
	t.Helper()
	h := &SubtitleHandler{db: db}
	r := chi.NewRouter()
	r.Get("/media/{id}/subtitles", h.List)
	r.Get("/media/{id}/subtitles/{language}", h.Get)
	r.Put("/media/{id}/subtitles/{language}", h.Put)
	r.Delete("/media/{id}/subtitles/{language}", h.Delete)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, withTestUser(httptest.NewRequest(method, path, body)))
	return rec
}

// failingReader is a body nothing should read, or one that breaks off.
type failingReader struct{ err error }

func (f failingReader) Read([]byte) (int, error) { return 0, f.err }

func TestSubtitles_RefusedBeforeTheDatabase(t *testing.T) {
	const item = "/media/" + subtitleMediaID + "/subtitles"
	unread := failingReader{errors.New("the body was read")}
	tests := []struct {
		name       string
		method     string
		path       string
		body       io.Reader
		wantStatus int
		wantBody   string
	}{
		{"list, malformed ID", http.MethodGet, "/media/nope/subtitles", nil, http.StatusOK, "[]"},
		{"read, malformed ID", http.MethodGet, "/media/nope/subtitles/en", nil, http.StatusNotFound, "not found"},
		{"read, unknown language", http.MethodGet, item + "/english", nil, http.StatusNotFound, "not found"},
		{"delete, malformed ID", http.MethodDelete, "/media/nope/subtitles/en", nil, http.StatusNotFound, "not found"},
		{"delete, unknown language", http.MethodDelete, item + "/xx", nil, http.StatusNotFound, "not found"},
		{"store, malformed ID", http.MethodPut, "/media/nope/subtitles/en", unread, http.StatusNotFound, "not found"},
		{"store, unknown language", http.MethodPut, item + "/english", unread, http.StatusBadRequest,
			"unknown language: want a tag such as en, pt-BR or zh-Hant"},
		{"store, nothing", http.MethodPut, item + "/en", nil, http.StatusBadRequest,
			"This file holds no subtitles. It must be a SubRip (.srt) or WebVTT (.vtt) file."},
		{"store, no subtitle file", http.MethodPut, item + "/en", strings.NewReader("Dear diary"), http.StatusBadRequest,
			"This file holds no subtitles. It must be a SubRip (.srt) or WebVTT (.vtt) file."},
		{"store, a body that breaks off", http.MethodPut, item + "/en", failingReader{io.ErrUnexpectedEOF}, http.StatusBadRequest,
			"could not read the file"},
		{"store, a byte too many", http.MethodPut, item + "/en",
			strings.NewReader(oneCueSRT + strings.Repeat("x", maxSubtitleBytes-len(oneCueSRT)+1)), http.StatusRequestEntityTooLarge,
			"A subtitle file can be at most 2 MB."},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			db := &fakeSubtitleDB{}
			rec := callSubtitles(t, db, tt.method, tt.path, tt.body)
			assert.Equal(t, tt.wantStatus, rec.Code)
			assert.Equal(t, tt.wantBody, strings.TrimSpace(rec.Body.String()))
			assert.Zero(t, db.calls, "nothing was asked of the database")
		})
	}
}

func TestSubtitles_Put(t *testing.T) {
	at := time.Date(2026, 12, 17, 9, 30, 0, 123456000, time.UTC)
	stored := func(dest ...any) error { *dest[0].(**time.Time) = &at; return nil }
	path := "/media/" + strings.ToUpper(subtitleMediaID) + "/subtitles/EN"

	t.Run("stores the cues it read, under the canonical language", func(t *testing.T) {
		db := &fakeSubtitleDB{scan: stored}
		rec := callSubtitles(t, db, http.MethodPut, path, strings.NewReader(oneCueSRT))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.JSONEq(t, `{"language":"en","cues":1,"updated_at":"2026-12-17T09:30:00.123456Z"}`, rec.Body.String())
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
		assert.Equal(t, putSubtitleSQL, db.sql)
		assert.Equal(t, []any{subtitleMediaID, testOwnerID, "en", oneCueWebVTT, 1}, db.args)
	})
	t.Run("a file of exactly the limit is read", func(t *testing.T) {
		db := &fakeSubtitleDB{scan: stored}
		file := oneCueSRT + strings.Repeat("x", maxSubtitleBytes-len(oneCueSRT))
		rec := callSubtitles(t, db, http.MethodPut, path, strings.NewReader(file))
		assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	})
	t.Run("the language says how a file without Unicode is read", func(t *testing.T) {
		db := &fakeSubtitleDB{scan: stored}
		file := []byte("1\n00:00:01,000 --> 00:00:02,000\nT\xfbz \xe9s h\xf5\n") // Windows-1250: in 1252 these are û and õ
		rec := callSubtitles(t, db, http.MethodPut, "/media/"+subtitleMediaID+"/subtitles/hu", bytes.NewReader(file))
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		assert.Equal(t, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nTűz és hő\n", db.args[3])
	})

	for name, tt := range map[string]struct {
		db         *fakeSubtitleDB
		wantStatus int
		wantBody   string
	}{
		"an item that is not the caller's": {&fakeSubtitleDB{err: pgx.ErrNoRows}, http.StatusNotFound, "not found"},
		"a photo": {&fakeSubtitleDB{scan: func(dest ...any) error { *dest[0].(**time.Time) = nil; return nil }},
			http.StatusBadRequest, "only a video can have subtitles"},
		"a database error": {&fakeSubtitleDB{err: errors.New("down")}, http.StatusInternalServerError, "db error"},
	} {
		t.Run(name, func(t *testing.T) {
			rec := callSubtitles(t, tt.db, http.MethodPut, path, strings.NewReader(oneCueSRT))
			assert.Equal(t, tt.wantStatus, rec.Code)
			assert.Equal(t, tt.wantBody, strings.TrimSpace(rec.Body.String()))
		})
	}
}

func TestSubtitles_Get(t *testing.T) {
	path := "/media/" + subtitleMediaID + "/subtitles/pt-br"
	db := &fakeSubtitleDB{scan: func(dest ...any) error { *dest[0].(*string) = oneCueWebVTT; return nil }}
	rec := callSubtitles(t, db, http.MethodGet, path, nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, oneCueWebVTT, rec.Body.String())
	assert.Equal(t, "text/vtt; charset=utf-8", rec.Header().Get("Content-Type"))
	assert.Equal(t, "nosniff", rec.Header().Get("X-Content-Type-Options"))
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	assert.Equal(t, []any{subtitleMediaID, "pt-BR", testOwnerID}, db.args)
	assert.Contains(t, db.sql, readableMediaCond("m", 3))

	assert.Equal(t, http.StatusNotFound, callSubtitles(t, &fakeSubtitleDB{err: pgx.ErrNoRows}, http.MethodGet, path, nil).Code)
	assert.Equal(t, http.StatusInternalServerError, callSubtitles(t, &fakeSubtitleDB{err: errors.New("down")}, http.MethodGet, path, nil).Code)
}

func TestSubtitles_List(t *testing.T) {
	path := "/media/" + subtitleMediaID + "/subtitles"
	at := time.Date(2026, 12, 17, 9, 30, 0, 0, time.UTC)
	db := &fakeSubtitleDB{rows: &mockRows{rows: [][]any{{"en", 12, at}, {"hu", 11, at.Add(time.Hour)}}}}
	rec := callSubtitles(t, db, http.MethodGet, path, nil)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `[{"language":"en","cues":12,"updated_at":"2026-12-17T09:30:00Z"},
		{"language":"hu","cues":11,"updated_at":"2026-12-17T10:30:00Z"}]`, rec.Body.String())
	assert.Equal(t, []any{subtitleMediaID, testOwnerID}, db.args)
	assert.Contains(t, db.sql, readableMediaCond("m", 2))

	rec = callSubtitles(t, &fakeSubtitleDB{rows: &mockRows{}}, http.MethodGet, path, nil)
	assert.Equal(t, "[]", strings.TrimSpace(rec.Body.String()), "never null")

	for name, db := range map[string]*fakeSubtitleDB{
		"the query fails":    {err: errors.New("down")},
		"the rows break off": {rows: &mockRows{rows: [][]any{{"en", 12, at}}, err: errors.New("gone")}},
	} {
		rec := callSubtitles(t, db, http.MethodGet, path, nil)
		assert.Equal(t, http.StatusInternalServerError, rec.Code, name)
		assert.Equal(t, "db error", strings.TrimSpace(rec.Body.String()), name)
	}
}

func TestSubtitles_Delete(t *testing.T) {
	path := "/media/" + subtitleMediaID + "/subtitles/EN"
	db := &fakeSubtitleDB{tag: pgconn.NewCommandTag("DELETE 1")}
	rec := callSubtitles(t, db, http.MethodDelete, path, nil)
	assert.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, []any{subtitleMediaID, "en", testOwnerID}, db.args)

	assert.Equal(t, http.StatusNotFound, callSubtitles(t, &fakeSubtitleDB{tag: pgconn.NewCommandTag("DELETE 0")}, http.MethodDelete, path, nil).Code)
	assert.Equal(t, http.StatusInternalServerError, callSubtitles(t, &fakeSubtitleDB{err: errors.New("down")}, http.MethodDelete, path, nil).Code)
}
