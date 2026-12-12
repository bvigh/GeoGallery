package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// mockTx implements pgx.Tx for delete handler tests.
type mockTx struct {
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
	execFn     func(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	commitErr  error
}

func (m *mockTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return m.queryRowFn(ctx, sql, args...)
}
func (m *mockTx) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	return m.execFn(ctx, sql, args...)
}
func (m *mockTx) Commit(ctx context.Context) error   { return m.commitErr }
func (m *mockTx) Rollback(ctx context.Context) error { return nil }

// Remaining pgx.Tx methods — not used by the delete handler.
func (m *mockTx) Begin(ctx context.Context) (pgx.Tx, error) { panic("unexpected") }
func (m *mockTx) CopyFrom(_ context.Context, _ pgx.Identifier, _ []string, _ pgx.CopyFromSource) (int64, error) {
	panic("unexpected")
}
func (m *mockTx) SendBatch(_ context.Context, _ *pgx.Batch) pgx.BatchResults { panic("unexpected") }
func (m *mockTx) LargeObjects() pgx.LargeObjects                             { panic("unexpected") }
func (m *mockTx) Prepare(_ context.Context, _, _ string) (*pgconn.StatementDescription, error) {
	panic("unexpected")
}
func (m *mockTx) Query(_ context.Context, _ string, _ ...any) (pgx.Rows, error) { panic("unexpected") }
func (m *mockTx) Exec2(_ context.Context, _ string, _ ...any) pgconn.CommandTag { panic("unexpected") }
func (m *mockTx) Conn() *pgx.Conn                                               { panic("unexpected") }

// mockPool returns the configured mockTx from Begin.
type mockPool struct {
	tx  *mockTx
	err error
}

func (m *mockPool) Begin(_ context.Context) (pgx.Tx, error) {
	if m.err != nil {
		return nil, m.err
	}
	return m.tx, nil
}

// mockDeleteStorage tracks whether Delete was called and with what key.
type mockDeleteStorage struct {
	deletedKey  string   // the first key deleted: the original's
	deletedKeys []string // every key, in order
	cancelled   []string // keys asked for on a context that had ended
	deleteErr   error
}

func (m *mockDeleteStorage) PresignGet(_ context.Context, _ string) (string, error) {
	panic("not expected in delete tests")
}
func (m *mockDeleteStorage) PresignGetTile(_ context.Context, _ string) (string, error) {
	panic("not expected in delete tests")
}
func (m *mockDeleteStorage) Delete(ctx context.Context, key string) error {
	if ctx.Err() != nil {
		m.cancelled = append(m.cancelled, key)
	}
	if m.deletedKey == "" {
		m.deletedKey = key
	}
	m.deletedKeys = append(m.deletedKeys, key)
	return m.deleteErr
}

func TestDeleteMedia_Success_Returns204(t *testing.T) {
	const mediaID = "media-uuid-1"
	const storageKey = "media/1234/photo.jpg"

	var selectArgs, deleteArgs []any
	tx := &mockTx{
		queryRowFn: deleteRows(storageKey, &selectArgs),
		execFn: func(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
			deleteArgs = args
			return pgconn.NewCommandTag("DELETE 1"), nil
		},
	}
	store := &mockDeleteStorage{}

	h := &MediaHandler{pool: &mockPool{tx: tx}, storage: store}
	w := httptest.NewRecorder()
	r := newChiRequest("DELETE", "/api/media/"+mediaID, "id", mediaID)

	h.Delete(w, r)

	require.Equal(t, http.StatusNoContent, w.Code)
	assert.Equal(t, storageKey, store.deletedKey)
	assert.Equal(t, []any{mediaID, testOwnerID}, selectArgs)
	assert.Equal(t, []any{mediaID, testOwnerID}, deleteArgs)
	assert.Equal(t, []string{storageKey}, store.deletedKeys, "no derivatives yet: only the original")
}

// The item's tile and preview go with it: their rows by the cascade, their objects after the commit.
func TestDeleteMedia_DeletesDerivativeObjects(t *testing.T) {
	const storageKey = "media/u/photo.jpg"
	var sqls []string
	tx := &mockTx{
		queryRowFn: func(_ context.Context, sql string, args ...any) pgx.Row {
			sqls = append(sqls, strings.Join(strings.Fields(sql), " "))
			return deleteRows(storageKey, nil, "derived/u/preview.jpg", "derived/u/tile.webp")(context.Background(), sql, args...)
		},
		execFn: func(_ context.Context, _ string, _ ...any) (pgconn.CommandTag, error) {
			return pgconn.NewCommandTag("DELETE 1"), nil
		},
	}
	store := &mockDeleteStorage{}
	h := &MediaHandler{pool: &mockPool{tx: tx}, storage: store}
	w := httptest.NewRecorder()
	h.Delete(w, newChiRequest("DELETE", "/api/media/m1", "id", "m1"))

	require.Equal(t, http.StatusNoContent, w.Code)
	assert.Equal(t, []string{storageKey, "derived/u/preview.jpg", "derived/u/tile.webp"}, store.deletedKeys)
	require.Len(t, sqls, 2)
	assert.Contains(t, sqls[0], "FOR UPDATE", "the item is locked before its derivatives are read")
	assert.Contains(t, sqls[1], "FROM media_derivative WHERE media_id = $1")
}

func TestDeleteMedia_DerivativeLookupError_Returns500(t *testing.T) {
	tx := &mockTx{
		queryRowFn: func(_ context.Context, sql string, args ...any) pgx.Row {
			if strings.Contains(sql, "media_derivative") {
				return &mockRow{scanFn: func(...any) error { return errors.New("db read error") }}
			}
			return deleteRows("media/u/photo.jpg", nil)(context.Background(), sql, args...)
		},
		execFn: func(_ context.Context, _ string, _ ...any) (pgconn.CommandTag, error) {
			panic("nothing is deleted when the derivatives cannot be listed")
		},
	}
	store := &mockDeleteStorage{}
	h := &MediaHandler{pool: &mockPool{tx: tx}, storage: store}
	w := httptest.NewRecorder()
	h.Delete(w, newChiRequest("DELETE", "/api/media/m1", "id", "m1"))

	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Empty(t, store.deletedKeys)
}

// deleteRows answers the delete handler's two lookups: the item's storage key (recording the
// lookup's arguments in args when it is not nil), then its derivatives' keys.
func deleteRows(storageKey string, args *[]any, derived ...string) func(context.Context, string, ...any) pgx.Row {
	return func(_ context.Context, sql string, a ...any) pgx.Row {
		if strings.Contains(sql, "media_derivative") {
			return &mockRow{scanFn: func(dest ...any) error {
				*dest[0].(*[]string) = append([]string{}, derived...)
				return nil
			}}
		}
		if args != nil {
			*args = a
		}
		return &mockRow{scanFn: func(dest ...any) error {
			*dest[0].(*string) = storageKey
			return nil
		}}
	}
}

func TestDeleteMedia_NotFound_Returns404(t *testing.T) {
	tx := &mockTx{
		queryRowFn: func(_ context.Context, _ string, _ ...any) pgx.Row {
			return &mockRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
		},
		execFn: func(_ context.Context, _ string, _ ...any) (pgconn.CommandTag, error) {
			panic("exec should not be called when row not found")
		},
	}
	store := &mockDeleteStorage{}

	h := &MediaHandler{pool: &mockPool{tx: tx}, storage: store}
	w := httptest.NewRecorder()
	r := newChiRequest("DELETE", "/api/media/missing", "id", "missing")

	h.Delete(w, r)

	assert.Equal(t, http.StatusNotFound, w.Code)
	assert.Empty(t, store.deletedKey)
}

func TestDeleteMedia_DBExecError_Returns500(t *testing.T) {
	const storageKey = "media/1234/photo.jpg"

	tx := &mockTx{
		queryRowFn: deleteRows(storageKey, nil),
		execFn: func(_ context.Context, _ string, _ ...any) (pgconn.CommandTag, error) {
			return pgconn.CommandTag{}, errors.New("db write error")
		},
	}
	store := &mockDeleteStorage{}

	h := &MediaHandler{pool: &mockPool{tx: tx}, storage: store}
	w := httptest.NewRecorder()
	r := newChiRequest("DELETE", "/api/media/abc", "id", "abc")

	h.Delete(w, r)

	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Empty(t, store.deletedKey)
}

// The row is gone once the transaction commits, so the objects go too, though the client may have
// gone away: a cancelled request context would leave them in the bucket for good.
func TestDeleteMedia_DeletesObjectsAfterTheClientLeft(t *testing.T) {
	r := newChiRequest("DELETE", "/api/media/m1", "id", "m1")
	ctx, cancel := context.WithCancel(r.Context())
	tx := &mockTx{
		queryRowFn: deleteRows("media/u/photo.jpg", nil, "derived/u/tile.webp"),
		execFn: func(context.Context, string, ...any) (pgconn.CommandTag, error) {
			cancel() // the client hangs up while the row is deleted
			return pgconn.NewCommandTag("DELETE 1"), nil
		},
	}
	store := &mockDeleteStorage{}
	h := &MediaHandler{pool: &mockPool{tx: tx}, storage: store}
	h.Delete(httptest.NewRecorder(), r.WithContext(ctx))

	assert.Equal(t, []string{"media/u/photo.jpg", "derived/u/tile.webp"}, store.deletedKeys)
	assert.Empty(t, store.cancelled)
}
