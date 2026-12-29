// A MySQL connection keeps the statements it prepared: a request that runs a statement an earlier request ran on the
// connection sends the one command that executes it, and a connection holds at most maxConnStmts of them.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307, PostgreSQL:5433), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"testing"
)

// @verifies PERF-1
func TestMysqlConnectionKeepsItsStatementsLive(t *testing.T) {
	db := openMysqlReturningDSN(t, "")
	db.SetMaxOpenConns(1) // every request runs on the one connection
	request := func(queries ...string) {
		t.Helper()
		err := Middleware.Run(context.Background(), func(ctx context.Context) error {
			for _, q := range queries {
				rows, err := seamExecute(ContextForDBCtx(ctx, db), q, []any{int64(7)}, readIntent())
				if err != nil {
					return err
				}
				if len(rows) != 1 || rowOf(rows[0])["v"] != int64(7) {
					return fmt.Errorf("%s returned %v", q, rows)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	commands := func(name string) (n int) {
		t.Helper()
		var variable string
		if err := db.QueryRow("SHOW SESSION STATUS LIKE 'Com_stmt_"+name+"'").Scan(&variable, &n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	const query = "SELECT CAST(? AS SIGNED) AS v"
	for range 3 {
		request(query)
	}
	if p, c := commands("prepare"), commands("close"); p != 1 || c != 0 {
		t.Errorf("three requests prepared %d statements and closed %d, want 1 and 0", p, c)
	}

	for i := range maxConnStmts {
		request(fmt.Sprintf("%s /* %d */", query, i))
	}
	if p, c := commands("prepare"), commands("close"); p-c != maxConnStmts || c != 1 {
		t.Errorf("the connection holds %d statements after closing %d, want %d and 1", p-c, c, maxConnStmts)
	}
}

// An UPDATE that writes a row's own values counts the row it matched.
// @verifies RAW-2, RAW-2-01
func TestMysqlUpdateCountsMatchedRowsLive(t *testing.T) {
	db, tbl := openMysqlReturning(t)
	myretTable(t, db, tbl, "(id INT PRIMARY KEY, name VARCHAR(16))", "INSERT INTO "+tbl+" (id, name) VALUES (1, 'same')")
	res, err := db.Exec("UPDATE "+tbl+" SET name = ? WHERE id = ?", "same", 1)
	if err != nil {
		t.Fatal(err)
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		t.Fatalf("RowsAffected = %d, %v; want 1", n, err)
	}
}

// Statements a transaction function runs from several goroutines reach the transaction's connection one at a
// time: each returns its own row, and none of them fails.
// @verifies REQ-2
func TestMysqlTransactionConcurrentStatementsLive(t *testing.T) {
	runConcurrentStatements(t, openMysqlReturningDSN(t, ""), "mysql", "SELECT CAST(? AS SIGNED) AS v")
}

// @verifies REQ-2
func TestPgTransactionConcurrentStatementsLive(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	db := openPgIso(t)
	defer db.Close()
	runConcurrentStatements(t, db, "postgres", "SELECT $1::bigint AS v")
}

func runConcurrentStatements(t *testing.T, db *sql.DB, dialect, query string) {
	t.Helper()
	err := Middleware.Run(context.Background(), func(ctx context.Context) error {
		_, err := Transaction(ContextForDBCtx(ctx, db), dialect, DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
			var wg sync.WaitGroup
			errs := make([]error, 8)
			for i := range errs {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for range 20 {
						rows, err := seamExecute(txCtx, query, []any{int64(i)}, readIntent())
						if err == nil && (len(rows) != 1 || rowOf(rows[0])["v"] != int64(i)) {
							err = fmt.Errorf("goroutine %d read %v", i, rows)
						}
						if err != nil {
							errs[i] = err
							return
						}
					}
				}()
			}
			wg.Wait()
			return 0, errors.Join(errs...)
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}
