package litedbmodel_runtime

import (
	"context"
	"errors"
	"testing"

	pgconn "github.com/jackc/pgx/v5/pgconn"
)

// A transaction whose function catches the failure of a statement and goes on, after the database undid the
// transaction, fails with Kind "transaction_rolled_back" and saves nothing.

// @verifies TX-13, TX-13-01
func TestTransactionRolledBackLivePG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	admin := openPgIso(t)
	defer admin.Close()
	db := openPgIso(t)
	defer db.Close()
	const tbl = "rolled_back_go"
	for _, s := range []string{"DROP TABLE IF EXISTS " + tbl, "CREATE TABLE " + tbl + " (id int PRIMARY KEY)", "INSERT INTO " + tbl + " VALUES (1)"} {
		if _, err := admin.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	defer admin.Exec("DROP TABLE IF EXISTS " + tbl) //nolint:errcheck

	ctx := ContextForDBCtx(context.Background(), db)
	value, err := Transaction(ctx, "postgres", TransactionOptions{RetryOnError: false}, func(tx *ExecutionContext) (string, error) {
		if _, err := RawExecute(tx, "INSERT INTO "+tbl+" VALUES (2)", nil, RawExecuteOptions{}); err != nil {
			return "", err
		}
		_, _ = RawExecute(tx, "INSERT INTO "+tbl+" VALUES (1)", nil, RawExecuteOptions{}) // caught
		return "saved", nil
	})
	f := assertRolledBack(t, value, err)
	var pg *pgconn.PgError
	if !errors.As(f, &pg) || pg.Code != "23505" {
		t.Fatalf("cause = %v, want the unique violation", f.Unwrap())
	}
	var n int
	if err := admin.QueryRow("SELECT count(*) FROM " + tbl + " WHERE id > 1").Scan(&n); err != nil || n != 0 {
		t.Fatalf("saved rows = %d (%v), want 0", n, err)
	}
}
