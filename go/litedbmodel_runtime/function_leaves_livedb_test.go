package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
	shared "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// The leaves that take the body as a function (RunInTransaction / RunWithWriter), called as a generated
// module calls them: the body wraps the failure of a leaf it calls in OP_FAILED, with the leaf's failure as
// the cause.

func opFailed(err error) error {
	return &shared.BehaviorError{Code: "OP_FAILED", Message: err.Error(), Cause: err}
}

func setupFnLeafTable(t *testing.T, admin *sql.DB, tbl string) {
	t.Helper()
	for _, s := range []string{
		"DROP TABLE IF EXISTS " + tbl,
		"CREATE TABLE " + tbl + " (id INT PRIMARY KEY, v INT NOT NULL)",
		"INSERT INTO " + tbl + " (id, v) VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)",
	} {
		if _, err := admin.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	t.Cleanup(func() { admin.Exec("DROP TABLE IF EXISTS " + tbl) }) //nolint:errcheck
}

func fnLeafValue(t *testing.T, admin *sql.DB, tbl string, id int) int64 {
	t.Helper()
	var v int64
	if err := admin.QueryRow(fmt.Sprintf("SELECT v FROM %s WHERE id = %d", tbl, id)).Scan(&v); err != nil {
		t.Fatalf("read row %d: %v", id, err)
	}
	return v
}

// A deadlock in the first attempt: the body runs again, its arguments computed again, and the second attempt
// commits.
func runDeadlockThroughTransactionLeaf(t *testing.T, dialect string, admin *sql.DB, exec *ExecutionContext) {
	const tbl = "fn_leaf_deadlock_go"
	setupFnLeafTable(t, admin, tbl)
	// The other transaction holds four rows: the database undoes the body's transaction, the smaller one.
	other, err := admin.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer other.Rollback() //nolint:errcheck
	if dialect == "postgres" {
		// PostgreSQL aborts the transaction whose check finds the cycle: only the body's checks in time.
		if _, err := other.Exec("SET LOCAL deadlock_timeout = '10s'"); err != nil {
			t.Fatalf("other: %v", err)
		}
	}
	if _, err := other.Exec("UPDATE " + tbl + " SET v = v + 10 WHERE id IN (2, 3, 4, 5)"); err != nil {
		t.Fatalf("other: %v", err)
	}
	attempts := 0
	otherDone := make(chan error, 1)
	retry := int64(10)
	options := F__TransactionOptions{RetryDuration: &retry}
	value, err := RunInTransaction(BindLeafTransport(exec, dialect), func(c context.Context) (int64, error) {
		attempts++
		by := int64(attempts)
		if _, err := writeSQL(c, "UPDATE "+tbl+" SET v = v + ? WHERE id = 1", []wire.WireValue{wire.WireInt(by)}, "", "", 0, 0, nil); err != nil {
			return 0, opFailed(err)
		}
		if attempts == 1 {
			go func() {
				_, err := other.Exec("UPDATE " + tbl + " SET v = v + 100 WHERE id = 1")
				if err == nil {
					err = other.Commit()
				}
				otherDone <- err
			}()
		}
		if _, err := writeSQL(c, "UPDATE "+tbl+" SET v = v + 1 WHERE id = 2", nil, "", "", 0, 0, nil); err != nil {
			return 0, opFailed(err)
		}
		return by, nil
	}, nil, &options)
	if err != nil {
		t.Fatalf("transaction leaf: %v", err)
	}
	if err := <-otherDone; err != nil {
		t.Fatalf("the other transaction: %v", err)
	}
	if attempts != 2 || value != 2 {
		t.Fatalf("attempts = %d, value = %d, want 2 and 2 (the second attempt with its argument computed again)", attempts, value)
	}
	if got := fnLeafValue(t, admin, tbl, 1); got != 102 {
		t.Fatalf("row 1 = %d, want 102 (the other transaction's 100, then the second attempt's 2)", got)
	}
	if got := fnLeafValue(t, admin, tbl, 2); got != 11 {
		t.Fatalf("row 2 = %d, want 11", got)
	}
}

// @verifies GEN-3-01, TX-1, FR-032-02
func TestTransactionLeafRetriesDeadlockLive_postgres(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	admin := openPgIso(t)
	defer admin.Close()
	db := openPgIso(t)
	defer db.Close()
	exec := testCtxDBCtx(context.Background(), db)
	defer exec.closeScope() //nolint:errcheck
	runDeadlockThroughTransactionLeaf(t, "postgres", admin, exec)
}

// @verifies GEN-3-01, TX-1, FR-032-02
func TestTransactionLeafRetriesDeadlockLive_mysql(t *testing.T) {
	admin := openMysqlReturningDSN(t, "")
	db := openMysqlReturningDSN(t, "")
	exec := testCtxDBCtx(context.Background(), db)
	defer exec.closeScope() //nolint:errcheck
	runDeadlockThroughTransactionLeaf(t, "mysql", admin, exec)
}

// A failure of the body that is not the database's comes out of the leaf as it is, and nothing is saved.
// @verifies GEN-3-01, TX-15
func TestTransactionLeafKeepsTheBodyFailureLivePG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	admin := openPgIso(t)
	defer admin.Close()
	db := openPgIso(t)
	defer db.Close()
	const tbl = "fn_leaf_failure_go"
	setupFnLeafTable(t, admin, tbl)
	exec := testCtxDBCtx(context.Background(), db)
	defer exec.closeScope() //nolint:errcheck
	overflow := &shared.BehaviorError{Code: "INT_OVERFLOW", Message: "integer overflow"}
	_, err := RunInTransaction(BindLeafTransport(exec, "postgres"), func(c context.Context) (int64, error) {
		if _, err := writeSQL(c, "UPDATE "+tbl+" SET v = 5 WHERE id = 1", nil, "", "", 0, 0, nil); err != nil {
			return 0, opFailed(err)
		}
		return 0, overflow
	}, nil, nil)
	var be *shared.BehaviorError
	if !errors.As(err, &be) || be != overflow || be.Code != "INT_OVERFLOW" {
		t.Fatalf("err = %v, want the body's INT_OVERFLOW failure itself", err)
	}
	if got := fnLeafValue(t, admin, tbl, 1); got != 0 {
		t.Fatalf("row 1 = %d, want 0 (rolled back)", got)
	}
}
