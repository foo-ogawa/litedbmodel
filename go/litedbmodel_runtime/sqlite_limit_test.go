package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"modernc.org/sqlite"
)

// A read whose rows go on for long, and one that gives its row only at the end.
const (
	manyRows = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT x FROM c"
	longRead = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT count(*) AS n FROM c"
)

// limited registers the database of path with a queryTimeout of 1 second, holding a table t with one row.
func limited(t *testing.T, path string) *DBBase {
	t.Helper()
	one := 1
	base, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: path, QueryTimeout: &one}, DBConfigOptions{Connection: "limited"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = CloseAllPools() })
	inScope(t, func(ctx context.Context) error {
		return base.Transaction(ctx, func(tx context.Context) error {
			for _, s := range []string{"CREATE TABLE t (id INTEGER)", "INSERT INTO t VALUES (1)"} {
				if _, err := base.Execute(tx, s, nil); err != nil {
					return err
				}
			}
			return nil
		})
	})
	return base
}

func inScope(t *testing.T, body func(context.Context) error) {
	t.Helper()
	if err := Middleware.Run(context.Background(), body); err != nil {
		t.Fatal(err)
	}
}

// overLimit checks that the failure comes from the limit, and about when it passed.
func overLimit(t *testing.T, what string, start time.Time, err error) {
	t.Helper()
	var failure *SqlFailure
	if took := time.Since(start); !errors.As(err, &failure) || failure.Policy != "fail" || took < 900*time.Millisecond || took > 30*time.Second {
		t.Errorf("%s: %v after %v", what, err, took)
	}
}

func rowOfT(t *testing.T, base *DBBase) {
	t.Helper()
	inScope(t, func(ctx context.Context) error {
		rows, err := base.Query(ctx, "SELECT id FROM t", nil)
		if err == nil && len(rows) != 1 {
			t.Errorf("after the limit: %v", rows)
		}
		return err
	})
}

// @verifies FR-040-06
func TestAStatementOverTheQueryTimeoutOfSQLiteFailsAndTheConnectionIsUsedAgain_sqlite(t *testing.T) {
	for name, path := range map[string]string{"memory": ":memory:", "file": filepath.Join(t.TempDir(), "db")} {
		t.Run(name, func(t *testing.T) {
			base := limited(t, path)
			for _, read := range []string{longRead, manyRows} {
				start := time.Now()
				err := Middleware.Run(context.Background(), func(ctx context.Context) error {
					_, err := base.Query(ctx, read, nil)
					return err
				})
				overLimit(t, read, start, err)
				rowOfT(t, base)
			}
		})
	}
}

// @verifies FR-040-06
func TestAWriteOverTheQueryTimeoutOfSQLiteLeavesNothingOfItsTransaction_sqlite(t *testing.T) {
	base := limited(t, ":memory:")
	start := time.Now()
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		return base.Transaction(ctx, func(tx context.Context) error {
			if _, err := base.Execute(tx, "INSERT INTO t VALUES (2)", nil); err != nil {
				return err
			}
			_, err := base.Execute(tx, "INSERT INTO t "+longRead, nil)
			return err
		})
	})
	overLimit(t, "the write", start, err)
	rowOfT(t, base)
}

// The wait for a lock another connection holds is part of the limit.
// @verifies FR-040-06
func TestTheWaitForALockOfSQLiteIsPartOfTheQueryTimeout_sqlite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db")
	base := limited(t, path)
	holder, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	conn, err := holder.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(context.Background(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		return base.Transaction(ctx, func(tx context.Context) error {
			_, err := base.Execute(tx, "INSERT INTO t VALUES (2)", nil)
			return err
		})
	})
	if took := time.Since(start); err == nil || took > 4*time.Second {
		t.Errorf("the write over a lock: %v after %v", err, took)
	}
}

// slow_row counts its calls and takes half a second each.
var slowRows atomic.Int32

func init() {
	sqlite.MustRegisterScalarFunction("slow_row", 1, func(*sqlite.FunctionContext, []driver.Value) (driver.Value, error) {
		slowRows.Add(1)
		time.Sleep(500 * time.Millisecond)
		return int64(0), nil
	})
}

// The row 1 comes at once; the scan for the next one, the row 5, goes over the limit and is not stopped on the way: the
// read fails after it.
// @verifies FR-040-06
func TestTheScanAfterTheFirstRowOfAReadOfSQLiteIsNotStoppedOnTheWay_sqlite(t *testing.T) {
	base := limited(t, ":memory:")
	slowRows.Store(0)
	start := time.Now()
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, err := base.Query(ctx, "SELECT x FROM (SELECT 1 AS x UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5) WHERE x = 1 OR x = 5 + slow_row(x)", nil)
		return err
	})
	overLimit(t, "the scan", start, err)
	if n := slowRows.Load(); n != 4 {
		t.Errorf("the scan looked at %d of the 4 rows after the first", n)
	}
	rowOfT(t, base)
}
