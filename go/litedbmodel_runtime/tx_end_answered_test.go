package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
)

// A middleware that does not pass on the COMMIT or the ROLLBACK: the transaction leaves nothing, and what follows on
// the connection is not part of it.
func TestATransactionWhoseEndIsNotPassedOnLive(t *testing.T) {
	const table = "go_tx_end_not_passed_on"
	dbs := liveDBs(t)
	file, err := OpenSqlite(filepath.Join(t.TempDir(), "t.db"), SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	memory, err := OpenSqlite(":memory:", SqliteOptions{MaxOpenConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = memory.Close() })
	dbs["sqlite"], dbs["sqlite :memory:"] = file, memory

	failed, refused := errors.New("the body failed"), errors.New("the middleware refused")
	for name, db := range dbs {
		db.SetMaxOpenConns(1) // every transaction gets the same connection
		setUpLive(t, db, table, "CREATE TABLE "+table+" (id INTEGER PRIMARY KEY)")
		for i, c := range []struct {
			ends         []string // not passed on
			answer, body error
			want         error
		}{
			{ends: []string{"COMMIT"}},
			{ends: []string{"COMMIT"}, answer: refused, want: refused},
			{ends: []string{"ROLLBACK"}, body: failed, want: failed},
			{ends: []string{"ROLLBACK"}, answer: refused, body: failed, want: failed},
			{ends: []string{"COMMIT", "ROLLBACK"}, answer: refused, want: refused},
		} {
			t.Run(fmt.Sprintf("%s/%v/%v", name, c.ends, c.answer), func(t *testing.T) {
				id := int64(i * 2)
				insert := func(ctx context.Context, id int64, end error) error {
					_, err := WithTransaction(ContextForDBCtx(ctx, db), func(tx *ExecutionContext) (int, error) {
						_, err := RunGuarded(tx, fmt.Sprintf("INSERT INTO %s VALUES (%d)", table, id), nil, "WRITE", table)
						return 0, errors.Join(err, end)
					})
					return err
				}
				_, err := WithMiddlewareScope(context.Background(), func(scope context.Context) (int, error) {
					RegisterMiddleware(scope, NewMiddleware(MiddlewareConfig{Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
						if slices.Contains(c.ends, sql) {
							return RunInfo{}, c.answer
						}
						return next(sql, args)
					}}).Descriptor())
					return 0, insert(scope, id, c.body)
				})
				if c.want == nil && err != nil || c.want != nil && (err == nil || !errors.Is(err, c.want) && !containsText(err, c.want)) {
					t.Errorf("the transaction: %v, want %v", err, c.want)
				}
				if got := rowIDs(t, db, table, id); len(got) != 0 {
					t.Errorf("rows after it: %v, want none", got)
				}
				if err := insert(context.Background(), id+1, nil); err != nil {
					t.Errorf("the next transaction: %v", err)
				}
				if got := rowIDs(t, db, table, id); !slices.Equal(got, []int64{id + 1}) {
					t.Errorf("rows after the next one: %v, want %v", got, []int64{id + 1})
				}
			})
		}
	}
}

// containsText tells whether err reports want, which a failure of the seam carries as its text.
func containsText(err, want error) bool {
	f := SqlFailureOf(err)
	return f != nil && f.Msg == want.Error()
}

func rowIDs(t *testing.T, db *sql.DB, table string, from int64) (ids []int64) {
	t.Helper()
	rows, err := db.Query(fmt.Sprintf("SELECT id FROM %s WHERE id >= %d ORDER BY id", table, from))
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	return ids
}
