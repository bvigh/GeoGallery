package handlers

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/bvigh/geogallery/internal/auth"
	"github.com/bvigh/geogallery/internal/subtitle"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// maxSubtitleBytes bounds one subtitle file. A long film's is about 200 KB.
const maxSubtitleBytes = 2 << 20

// Why a file is refused, as the upload dialog shows it.
const (
	subtitleTooLargeMessage = "A subtitle file can be at most 2 MB."
	noSubtitlesMessage      = "This file holds no subtitles. It must be a SubRip (.srt) or WebVTT (.vtt) file."
)

// SubtitleHandler serves the subtitles of videos, flat and 360°: at most one track per language and
// video. The video's owner adds, replaces and deletes them; whoever can read the video can read them.
//
// A track is kept as the WebVTT file the players load, written from the cues the server read from
// the uploaded file (internal/subtitle) and never from the file's own bytes.
type SubtitleHandler struct {
	db mediaDB
}

func NewSubtitleHandler(pool *pgxpool.Pool) *SubtitleHandler {
	return &SubtitleHandler{db: pool}
}

type subtitleTrack struct {
	Language  string    `json:"language"` // a canonical BCP 47 tag: en, pt-BR, zh-Hant
	Cues      int       `json:"cues"`
	UpdatedAt time.Time `json:"updated_at"`
}

func writeSubtitleJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(v); err != nil {
		slog.Warn("subtitles: encode response failed", "err", err)
	}
}

// List handles GET /api/media/{id}/subtitles: the item's tracks by language. An ID that is malformed,
// missing or not readable yields [], as an item without subtitles does.
func (h *SubtitleHandler) List(w http.ResponseWriter, r *http.Request) {
	tracks := []subtitleTrack{}
	id, ok := auth.CanonicalUUID(chi.URLParam(r, "id"))
	if !ok {
		writeSubtitleJSON(w, tracks)
		return
	}
	rows, err := h.db.Query(r.Context(), `
		SELECT s.language, s.cues, s.updated_at
		FROM media_subtitle s JOIN media m ON m.id = s.media_id
		WHERE s.media_id = $1 AND `+readableMediaCond("m", 2)+`
		ORDER BY s.language`, id, auth.MustUser(r.Context()).ID)
	if err != nil {
		slog.Error("subtitles: list query failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	for rows.Next() {
		var t subtitleTrack
		if err := rows.Scan(&t.Language, &t.Cues, &t.UpdatedAt); err != nil {
			slog.Error("subtitles: row scan failed", "id", id, "err", err)
			http.Error(w, "db error", http.StatusInternalServerError)
			return
		}
		tracks = append(tracks, t)
	}
	if err := rows.Err(); err != nil {
		slog.Error("subtitles: list rows failed", "id", id, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	writeSubtitleJSON(w, tracks)
}

// Get handles GET /api/media/{id}/subtitles/{language}: one track as a WebVTT file, for a player's
// <track>.
func (h *SubtitleHandler) Get(w http.ResponseWriter, r *http.Request) {
	id, lang, ok := subtitleParams(w, r)
	if !ok {
		return
	}
	var webvtt string
	err := h.db.QueryRow(r.Context(), `
		SELECT s.webvtt
		FROM media_subtitle s JOIN media m ON m.id = s.media_id
		WHERE s.media_id = $1 AND s.language = $2 AND `+readableMediaCond("m", 3),
		id, lang, auth.MustUser(r.Context()).ID).Scan(&webvtt)
	if errors.Is(err, pgx.ErrNoRows) {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if err != nil {
		slog.Error("subtitles: read failed", "id", id, "language", lang, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// Not kept in a cache: the owner may replace the track, and the caller may lose the album.
	w.Header().Set("Cache-Control", "no-store")
	if _, err := io.WriteString(w, webvtt); err != nil {
		slog.Warn("subtitles: write response failed", "id", id, "err", err)
	}
}

// subtitleParams reads the item and the language a path names, the language in canonical form. A
// path that can name no track is 404.
func subtitleParams(w http.ResponseWriter, r *http.Request) (id, lang string, ok bool) {
	id, ok = auth.CanonicalUUID(chi.URLParam(r, "id"))
	tag, err := subtitle.ParseLanguage(chi.URLParam(r, "language"))
	if !ok || err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return "", "", false
	}
	return id, tag.String(), true
}

// putSubtitleSQL stores a track of the caller's own video in place of the one in its language. It
// returns no row when the item is not the caller's, and NULL when it is no video. The item stays
// locked until the track is in, so one deleted meanwhile is a 404 and not a failed foreign key.
const putSubtitleSQL = `
	WITH item AS (
		SELECT id, media_type FROM media WHERE id = $1 AND owner_id = $2 FOR KEY SHARE
	), stored AS (
		INSERT INTO media_subtitle (media_id, language, webvtt, cues)
		SELECT id, $3, $4, $5 FROM item WHERE media_type IN ('video', 'video_360')
		ON CONFLICT (media_id, language) DO UPDATE
		SET webvtt = EXCLUDED.webvtt, cues = EXCLUDED.cues, updated_at = NOW()
		RETURNING updated_at
	)
	SELECT stored.updated_at FROM item LEFT JOIN stored ON true`

// Put handles PUT /api/media/{id}/subtitles/{language}: the body, a SubRip or WebVTT file, becomes
// the video's track in that language.
func (h *SubtitleHandler) Put(w http.ResponseWriter, r *http.Request) {
	id, ok := auth.CanonicalUUID(chi.URLParam(r, "id"))
	if !ok {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	lang, err := subtitle.ParseLanguage(chi.URLParam(r, "language"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	file, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxSubtitleBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, subtitleTooLargeMessage, http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "could not read the file", http.StatusBadRequest)
		return
	}
	cues, err := subtitle.Parse(file, lang)
	if err != nil {
		http.Error(w, noSubtitlesMessage, http.StatusBadRequest)
		return
	}

	me := auth.MustUser(r.Context()).ID
	var updatedAt *time.Time
	err = h.db.QueryRow(r.Context(), putSubtitleSQL, id, me, lang.String(), subtitle.WebVTT(cues), len(cues)).Scan(&updatedAt)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		http.Error(w, "not found", http.StatusNotFound)
		return
	case err != nil:
		slog.Error("subtitles: store failed", "id", id, "language", lang, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	case updatedAt == nil:
		http.Error(w, "only a video can have subtitles", http.StatusBadRequest)
		return
	}
	slog.Info("subtitles: stored", "id", id, "language", lang, "cues", len(cues), "owner", me)
	writeSubtitleJSON(w, subtitleTrack{Language: lang.String(), Cues: len(cues), UpdatedAt: *updatedAt})
}

// Delete handles DELETE /api/media/{id}/subtitles/{language}.
func (h *SubtitleHandler) Delete(w http.ResponseWriter, r *http.Request) {
	id, lang, ok := subtitleParams(w, r)
	if !ok {
		return
	}
	me := auth.MustUser(r.Context()).ID
	tag, err := h.db.Exec(r.Context(), `
		DELETE FROM media_subtitle s USING media m
		WHERE s.media_id = $1 AND s.language = $2 AND m.id = s.media_id AND m.owner_id = $3`, id, lang, me)
	if err != nil {
		slog.Error("subtitles: delete failed", "id", id, "language", lang, "err", err)
		http.Error(w, "db error", http.StatusInternalServerError)
		return
	}
	if tag.RowsAffected() == 0 {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	slog.Info("subtitles: deleted", "id", id, "language", lang, "owner", me)
	w.WriteHeader(http.StatusNoContent)
}
