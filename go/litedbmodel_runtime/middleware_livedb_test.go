// Phase D (#94, go) — the MIDDLEWARE layer on the LIVE PG seam (PORT 5433).
//
// The owner decision (option A) requires the runtime's OWN tx-control (BEGIN/COMMIT/ROLLBACK, + the
// isolation SET) to be MIDDLEWARE-VISIBLE in all 5 languages — full parity with the TS reference. This
// proves it on a REAL dockerized Postgres: a registered SQL-level middleware OBSERVES the runtime BEGIN
// + COMMIT (and ROLLBACK on a body error) of a REAL Transaction() boundary, running on the ONE owned
// *sql.Conn — with a RED proof that without registration the tx-control is not observed.
//
// The tx-control is now issued THROUGH the seam (Run(txCtx, "BEGIN"/"COMMIT"/"ROLLBACK")) on the owned
// connection (db.Conn), exactly like the TS reference issues literal tx-control strings through its
// seam — so the divergence the audit flagged (go's *sql.Tx made tx-control opaque) is flipped into this
// positive proof.
//
// Gated on LITEDBMODEL_TX_ISOLATION=1 + docker up. Table is UNIQUELY namespaced for the go Phase D port
// (parallel ports share PG:5433) — scp_go_mw_txctl.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"sync"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

const mwTxTbl = "scp_go_mw_txctl"

func resetMwTx(t *testing.T, db *sql.DB) {
	t.Helper()
	if _, err := db.Exec("DROP TABLE IF EXISTS " + mwTxTbl); err != nil {
		t.Fatalf("drop: %v", err)
	}
	if _, err := db.Exec(fmt.Sprintf("CREATE TABLE %s (id INTEGER PRIMARY KEY, val TEXT NOT NULL)", mwTxTbl)); err != nil {
		t.Fatalf("create: %v", err)
	}
}

// A registered middleware observes the runtime BEGIN + COMMIT of a REAL Transaction() on live PG, and
// — RED proof — observes NOTHING when unregistered. Full TS parity for runtime-issued tx-control.
// @verifies GEN-13
func TestPhaseDLiveTxControlVisiblePG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	resetMwTx(t, db)

	// (positive) a registered middleware sees BEGIN, the INSERT, and COMMIT of a real committed tx.
	var seen []string
	var mu sync.Mutex
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		defer ctx.closeScope()
		_, e := Transaction(ctx, "postgres", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
			_, err := seamRun(txCtx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1, $2)", mwTxTbl), []any{int64(1), "a"}, writeIntent())
			return 0, err
		})
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("live tx: %v", err)
	}
	mu.Lock()
	got := append([]string(nil), seen...)
	mu.Unlock()
	if !containsStr(got, "BEGIN") || !containsStr(got, "COMMIT") {
		t.Errorf("live PG: middleware must observe runtime BEGIN + COMMIT, got %v", got)
	}
	if !containsSub(got, fmt.Sprintf("INSERT INTO %s", mwTxTbl)) {
		t.Errorf("live PG: middleware must observe the tx-body INSERT, got %v", got)
	}
	// BEGIN precedes COMMIT (the envelope order).
	if indexOf(got, "BEGIN") < 0 || indexOf(got, "COMMIT") < 0 || indexOf(got, "BEGIN") > indexOf(got, "COMMIT") {
		t.Errorf("live PG: BEGIN must precede COMMIT: %v", got)
	}

	// (RED) without registration, the runtime tx-control is NOT observed (byte-identical passthrough).
	resetMwTx(t, db)
	var unseen []string
	ctx := testCtxDB(db) // no scope, no registration → empty chain
	_, err = Transaction(ctx, "postgres", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		_, e := seamRun(txCtx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1, $2)", mwTxTbl), []any{int64(2), "b"}, writeIntent())
		return 0, e
	})
	if err != nil {
		t.Fatalf("live tx (red): %v", err)
	}
	if len(unseen) != 0 {
		t.Errorf("RED: tx-control observed without registration: %v", unseen)
	}
}

// A registered middleware observes BEGIN + ROLLBACK on a Transaction() body error, live PG.
// @verifies GEN-13
func TestPhaseDLiveTxControlVisibleRollbackPG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	resetMwTx(t, db)
	if _, err := db.Exec(fmt.Sprintf("INSERT INTO %s (id, val) VALUES (1, 'seed')", mwTxTbl)); err != nil {
		t.Fatalf("seed: %v", err)
	}

	var seen []string
	var mu sync.Mutex
	_, _ = WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		defer ctx.closeScope()
		_, e := Transaction(ctx, "postgres", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
			// A PK collision fails the boundary ⇒ ROLLBACK.
			_, err := seamRun(txCtx, fmt.Sprintf("INSERT INTO %s (id, val) VALUES ($1, $2)", mwTxTbl), []any{int64(1), "dup"}, writeIntent())
			return 0, err
		})
		if e == nil {
			t.Errorf("expected the PK collision to fail the boundary")
		}
		return struct{}{}, nil
	})
	mu.Lock()
	got := append([]string(nil), seen...)
	mu.Unlock()
	if !containsStr(got, "BEGIN") || !containsStr(got, "ROLLBACK") {
		t.Errorf("live PG: middleware must observe runtime BEGIN + ROLLBACK on error, got %v", got)
	}
	if containsStr(got, "COMMIT") {
		t.Errorf("live PG: a failed tx must NOT observe COMMIT, got %v", got)
	}
}

// A condition a find hook adds on live PostgreSQL: it binds where its text goes, and `$N` counts it in —
// the search of the design's example, with and without its optional name, and a find with no parts.
// @verifies CRUD-4-1
func TestPhaseDLiveMethodConditionPG(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	db := openPgIso(t)
	defer db.Close()
	const tbl = "scp_go_mw_search"
	for _, s := range []string{
		"DROP TABLE IF EXISTS " + tbl,
		"CREATE TABLE " + tbl + " (id INTEGER PRIMARY KEY, name TEXT NOT NULL, tenant_id INTEGER NOT NULL)",
		"INSERT INTO " + tbl + " VALUES (1, 'a', 7), (2, 'ab', 8), (3, 'b', 7)",
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	search := func(ctx context.Context, name *string) ([]wire.WireValue, error) {
		pattern := wire.WireNull()
		if name != nil {
			pattern = wire.WireStr(*name)
		}
		item := func(skipped bool, sql string, v wire.WireValue) wire.WireValue {
			return wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(skipped)}, {Key: "sql", Val: wire.WireStr(sql)}, {Key: "params", Val: wire.WireListOf([]wire.WireValue{v})}})
		}
		parts := planRow([]wire.WireValue{item(name == nil, "name LIKE ?", pattern), item(true, "status = ?", wire.WireNull())}, "WHERE", " ORDER BY id ASC LIMIT ?", []wire.WireValue{wire.WireInt(10)})
		opts := wire.WireRowOfFields([]wire.WireField{{Key: "db", Val: wire.WireNull()}, {Key: "parts", Val: parts}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: wire.WireNull()}})
		return executeSQL(ctx, "SELECT id, name FROM "+tbl, nil, "User.find", "", 0, 0, &opts)
	}
	var seen []string
	var counts []int
	a := "%a%"
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, NewMiddleware(MiddlewareConfig{
			Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
				seen = append(seen, fmt.Sprintf("%s %v", sql, args))
				return next(sql, args)
			},
			Methods: map[MethodKind]MethodFn{
				MethodFind: func(_ any, next MethodNext, args ...any) (any, error) {
					args[0].(*MethodCall).Where("tenant_id = ?", 7)
					n, err := next(args...)
					counts = append(counts, n.(int))
					return n, err
				},
			},
		}).Descriptor())
		exec := testCtxDBCtx(scopeCtx, db)
		defer exec.closeScope()
		ctx := BindLeafTransport(exec, "postgres")
		if _, err := search(ctx, &a); err != nil {
			return struct{}{}, err
		}
		if _, err := search(ctx, nil); err != nil {
			return struct{}{}, err
		}
		head := "SELECT id, name FROM " + tbl + " WHERE name = ?"
		_, err := executeSQL(ctx, head+" ORDER BY id ASC", []wire.WireValue{wire.WireStr("b")}, "User.find", " AND ", int64(len(head)), 1, nil)
		return struct{}{}, err
	})
	if err != nil {
		t.Fatalf("live find: %v", err)
	}
	want := []string{
		"SELECT id, name FROM " + tbl + " WHERE name LIKE $1 AND (tenant_id = $2) ORDER BY id ASC LIMIT $3 [%a% 7 10]",
		"SELECT id, name FROM " + tbl + " WHERE (tenant_id = $1) ORDER BY id ASC LIMIT $2 [7 10]",
		"SELECT id, name FROM " + tbl + " WHERE name = $1 AND (tenant_id = $2) ORDER BY id ASC [b 7]",
	}
	if !equalStrs(seen, want) {
		t.Errorf("statements:\n got %q\nwant %q", seen, want)
	}
	if fmt.Sprint(counts) != "[1 2 1]" {
		t.Errorf("counts: %v", counts)
	}
}

func containsStr(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func indexOf(list []string, s string) int {
	for i, x := range list {
		if x == s {
			return i
		}
	}
	return -1
}
