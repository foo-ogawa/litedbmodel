package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
)

// A transaction whose function catches the failure of a statement and goes on, after the database undid the
// transaction, fails with Kind "transaction_rolled_back" and saves nothing.

func assertRolledBack(t *testing.T, value string, err error) *SqlFailure {
	t.Helper()
	var f *SqlFailure
	if !errors.As(err, &f) || f.Kind != "transaction_rolled_back" {
		t.Fatalf("transaction = (%q, %v), want a transaction_rolled_back failure", value, err)
	}
	return f
}

// @verifies TX-13, TX-13-01
func TestTransactionRolledBackSqlite(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "db.sqlite"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	for _, s := range []string{"CREATE TABLE r (id INTEGER PRIMARY KEY)", "INSERT INTO r VALUES (1)"} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	ctx := ContextForDBCtx(context.Background(), db)
	var refused error
	value, err := Transaction(ctx, "sqlite", TransactionOptions{RetryOnError: false}, func(tx *ExecutionContext) (string, error) {
		if _, err := RawExecute(tx, "INSERT INTO r VALUES (2)", nil, RawExecuteOptions{}); err != nil {
			return "", err
		}
		_, _ = RawExecute(tx, "INSERT OR ROLLBACK INTO r VALUES (1)", nil, RawExecuteOptions{}) // caught
		_, refused = RawExecute(tx, "INSERT INTO r VALUES (3)", nil, RawExecuteOptions{})
		return "saved", nil
	})
	assertRolledBack(t, value, err)
	assertRolledBack(t, "", refused)
	var n int
	if err := db.QueryRow("SELECT count(*) FROM r WHERE id > 1").Scan(&n); err != nil || n != 0 {
		t.Fatalf("saved rows = %d (%v), want 0", n, err)
	}
}
