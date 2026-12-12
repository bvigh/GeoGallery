package handlers

import (
	"context"
	"errors"
	"testing"

	"github.com/bvigh/geogallery/internal/derive"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// commitDB is a deriveDB whose transaction finds the item and its lease, stores everything, and
// fails at COMMIT with commitErr.
type commitDB struct {
	commitErr error
}

func (d *commitDB) Begin(context.Context) (pgx.Tx, error) {
	return &mockTx{
		queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
			return &mockRow{scanFn: func(dest ...any) error {
				switch p := dest[0].(type) {
				case *int:
					*p = 1 // the item and the lease
				case **string:
					old := "derived/u/old.webp"
					*p = &old // the derivative replaced
				}
				return nil
			}}
		},
		execFn: func(context.Context, string, ...any) (pgconn.CommandTag, error) {
			return pgconn.NewCommandTag("UPDATE 1"), nil
		},
		commitErr: d.commitErr,
	}, nil
}

func (d *commitDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

// QueryRow answers deriveItemSQL: a photo of owner u.
func (d *commitDB) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	return &mockRow{scanFn: func(dest ...any) error {
		*dest[0].(*string) = "u"
		*dest[1].(*string) = "photo"
		*dest[2].(*string) = "media/u/a.jpg"
		return nil
	}}
}

// A COMMIT that failed after it was sent may have stored the rows: their objects, new and old,
// must stay. One the server refused stored nothing: the new objects go.
func TestDeriveItem_CommitOutcome(t *testing.T) {
	tests := []struct {
		name        string
		commitErr   error
		unknown     bool
		wantDeleted int
	}{
		{"a dropped connection after COMMIT", errors.New("read tcp: connection reset by peer"), true, 0},
		{"the work's deadline during COMMIT", context.DeadlineExceeded, true, 0},
		{"a refused COMMIT", &pgconn.PgError{Code: "40001", Message: "could not serialize access"}, false, 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := &fakeObjectStore{objects: map[string][]byte{"media/u/a.jpg": []byte("jpeg")}}
			deps := DeriveDeps{db: &commitDB{commitErr: tt.commitErr}, storage: store, maker: &fakeMaker{}}
			err := deriveItem(context.Background(), deps, deriveTask{id: 1, mediaID: "m", leaseID: "l", attempts: 1})
			require.Error(t, err)
			assert.Equal(t, tt.unknown, errors.Is(err, errDeriveCommitUnknown))
			assert.Len(t, store.deletedKeys(), tt.wantDeleted)
			assert.NotContains(t, store.deletedKeys(), "derived/u/old.webp", "the replaced object stays until a commit is known")
			assert.False(t, errors.Is(err, derive.ErrUnsupported))
		})
	}
}
