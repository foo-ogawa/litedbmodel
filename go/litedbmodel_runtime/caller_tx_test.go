package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"reflect"
	"testing"
)

type seenKey struct{}

// seenDriver records the value of seenKey the context of each statement holds.
type seenDriver struct{ seen *[]any }

func (d seenDriver) Connect(context.Context) (driver.Conn, error) { return d, nil }
func (d seenDriver) Driver() driver.Driver                        { return nil }
func (d seenDriver) Prepare(string) (driver.Stmt, error)          { return nil, driver.ErrSkip }
func (d seenDriver) Close() error                                 { return nil }
func (d seenDriver) Begin() (driver.Tx, error)                    { return d, nil }
func (d seenDriver) Commit() error                                { return nil }
func (d seenDriver) Rollback() error                              { return nil }
func (d seenDriver) Columns() []string                            { return nil }
func (d seenDriver) Next([]driver.Value) error                    { return io.EOF }

func (d seenDriver) QueryContext(ctx context.Context, _ string, _ []driver.NamedValue) (driver.Rows, error) {
	*d.seen = append(*d.seen, ctx.Value(seenKey{}))
	return d, nil
}

func (d seenDriver) ExecContext(ctx context.Context, _ string, _ []driver.NamedValue) (driver.Result, error) {
	*d.seen = append(*d.seen, ctx.Value(seenKey{}))
	return driver.RowsAffected(1), nil
}

// The context reaches a statement of a transaction the caller began.
// @verifies REQ-1
func TestTheContextReachesTheCallersTransaction(t *testing.T) {
	var seen []any
	db := sql.OpenDB(seenDriver{&seen})
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		bound := ContextForDBCtx(context.WithValue(ctx, seenKey{}, "request"), tx)
		if _, err := seamExecute(bound, "SELECT 1", nil, readIntent()); err != nil {
			return err
		}
		_, err := seamRun(bound, "UPDATE t SET v = 1", nil, writeIntent())
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if want := []any{"request", "request"}; !reflect.DeepEqual(seen, want) {
		t.Errorf("the statements saw %v, want %v", seen, want)
	}
}

type unknownCount struct{ err error }

func (r unknownCount) LastInsertId() (int64, error) { return 0, nil }
func (r unknownCount) RowsAffected() (int64, error) { return 0, r.err }

type unknownCountDB struct {
	SQLDB
	err error
}

func (d unknownCountDB) Exec(string, ...any) (sql.Result, error) { return unknownCount{d.err}, nil }

// A write whose number of rows the driver cannot give fails: it is not a write of no rows.
// @verifies CRUD-4
func TestAFailureOfRowsAffectedIsTheFailureOfTheWrite(t *testing.T) {
	lost := errors.New("the number of rows is lost")
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, err := seamRun(ContextForDBCtx(ctx, unknownCountDB{err: lost}), "UPDATE t SET v = 1", nil, writeIntent())
		return err
	})
	if !errors.Is(err, lost) {
		t.Fatalf("the write gave %v", err)
	}
}
