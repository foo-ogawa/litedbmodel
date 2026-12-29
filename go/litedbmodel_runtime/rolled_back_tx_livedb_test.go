package litedbmodel_runtime

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	gomysql "github.com/go-sql-driver/mysql"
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

// @verifies TX-13, TX-13-01
func TestTransactionRolledBackLiveMysqlDeadlock(t *testing.T) {
	admin := openMysqlReturningDSN(t, "")
	db := openMysqlReturningDSN(t, "")
	db.SetMaxOpenConns(1)
	const tbl = "rolled_back_go"
	for _, s := range []string{"DROP TABLE IF EXISTS " + tbl, "CREATE TABLE " + tbl + " (id INT PRIMARY KEY, v INT NOT NULL)", "INSERT INTO " + tbl + " (id, v) VALUES (1, 0), (2, 0)"} {
		if _, err := admin.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	defer admin.Exec("DROP TABLE IF EXISTS " + tbl) //nolint:errcheck

	// The other transaction has written more rows: the database undoes this one, the smaller
	other, err := admin.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer other.Rollback() //nolint:errcheck
	heavy := make([]string, 50)
	for i := range heavy {
		heavy[i] = fmt.Sprintf("(%d, 2)", -1-i)
	}
	for _, s := range []string{"INSERT INTO " + tbl + " (id, v) VALUES " + strings.Join(heavy, ", "), "UPDATE " + tbl + " SET v = 2 WHERE id = 2"} {
		if _, err := other.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}

	ctx := testCtxDBCtx(context.Background(), db)
	defer ctx.closeScope() //nolint:errcheck
	var inside int64
	blocked := make(chan error, 1)
	value, err := Transaction(ctx, "mysql", TransactionOptions{RetryOnError: false}, func(tx *ExecutionContext) (string, error) {
		rows, err := RawQuery(tx, "SELECT CONNECTION_ID() AS id", nil)
		if err != nil {
			return "", err
		}
		inside = cellInt(rows[0], "id")
		if _, err := RawExecute(tx, "UPDATE "+tbl+" SET v = 1 WHERE id = 1", nil, RawExecuteOptions{}); err != nil {
			return "", err
		}
		// Both have written their first row: each now writes the row the other holds
		go func() {
			_, err := other.Exec("UPDATE " + tbl + " SET v = 2 WHERE id = 1")
			blocked <- err
		}()
		_, _ = RawExecute(tx, "UPDATE "+tbl+" SET v = 1 WHERE id = 2", nil, RawExecuteOptions{})     // caught
		_, _ = RawExecute(tx, "INSERT INTO "+tbl+" (id, v) VALUES (3, 1)", nil, RawExecuteOptions{}) // caught
		return "saved", nil
	})
	f := assertRolledBack(t, value, err)
	var my *gomysql.MySQLError
	if !errors.As(f, &my) || my.Number != 1213 {
		t.Fatalf("cause = %v, want the deadlock", f.Unwrap())
	}
	if err := <-blocked; err != nil {
		t.Fatalf("the other transaction: %v", err)
	}
	rows, err := RawQuery(ctx, "SELECT CONNECTION_ID() AS id", nil)
	if err != nil || len(rows) != 1 || cellInt(rows[0], "id") != inside {
		t.Fatalf("the next statement = (%v, %v), want connection %d", rows, err, inside)
	}
	if err := other.Rollback(); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	var n int
	if err := admin.QueryRow("SELECT count(*) FROM " + tbl + " WHERE v = 1").Scan(&n); err != nil || n != 0 {
		t.Fatalf("saved rows = %d (%v), want 0", n, err)
	}
}
