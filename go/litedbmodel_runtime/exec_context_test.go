// Unit tests for the ExecutionContext + central seamExecute/seamRun seam (Phase A / #77, go). No live DB —
// an in-proc SQLite (:memory:) is the driver; these pin the seam funnel, empty-middleware
// passthrough, middleware wrap+delegate, per-execution *sql.Tx ownership (commit / rollback /
// decided-rollback), and the tx-scoped connectionFor resolution. The live PG/MySQL concurrent-tx
// isolation + atomicity proof lives in tx_isolation_test.go.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"

	_ "modernc.org/sqlite"
)

func seedSeed(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	for _, s := range []string{
		`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`,
		`INSERT INTO t VALUES (1, 'a')`,
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	return db
}

// seamRunGuarded is one write as a write leaf issues it: [checkWrite], then [seamRun].
func seamRunGuarded(ctx *ExecutionContext, sql string, args []any, operation string, model string) (RunInfo, error) {
	if err := checkWrite(ctx, operation, model); err != nil {
		return RunInfo{}, err
	}
	return seamRun(ctx, sql, args, writeIntent())
}

// liftRows is the seam's rows as maps, for assertions.
func liftRows(rows []wire.WireValue) []map[string]any { return Rows{rows}.Maps() }

func rowOf(row wire.WireValue) map[string]any { return liftRows([]wire.WireValue{row})[0] }

func firstRowField(rows []map[string]any, key string) any {
	if len(rows) == 0 {
		return nil
	}
	return rows[0][key]
}

// The READ seam funnels a SELECT to the resolved (non-tx) connection.
// @verifies RW-1-01
func TestSeamExecuteFunnelsToDB(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := testCtxDB(db)
	rows, err := seamExecute(ctx, "SELECT id, v FROM t WHERE id = ?", []any{int64(1)}, readIntent())
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(rows) != 1 || firstRowField(liftRows(rows), "v") != "a" {
		t.Errorf("execute rows: got %v", rows)
	}
}

// The WRITE seam funnels a non-returning write to the resolved connection and reports affected rows.
// @verifies RW-1-01
func TestSeamRunFunnelsToDB(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := testCtxDB(db)
	info, err := seamRun(ctx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, writeIntent())
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if info.Changes != 1 {
		t.Errorf("run changes: got %d, want 1", info.Changes)
	}
}

// An empty chain returns the terminal verbatim — the byte-identical Phase A behavior.
// @verifies GEN-13
func TestEmptyMiddlewareIsPassthrough(t *testing.T) {
	chain := newMiddlewareChain()
	if !chain.IsEmpty() {
		t.Fatalf("new chain must be empty")
	}
	got, err := chain.wrapRead("SELECT 1", nil, func(_ string, _ []any) ([]wire.WireValue, error) {
		return []wire.WireValue{wire.WireInt(42)}, nil
	})
	if err != nil || len(got) != 1 || got[0].AsInt() != 42 {
		t.Errorf("empty passthrough: got %v err %v", got, err)
	}
}

// A middleware that appends a marker row around `next` — proves the fold + delegation order.
// @verifies GEN-13
func TestMiddlewareWrapsAndDelegates(t *testing.T) {
	read := []ReadMiddleware{func(sql string, args []any, next SeamNext[Rows]) (Rows, error) {
		rows, err := next(sql, args)
		if err != nil {
			return Rows{}, err
		}
		return NewRows(append(rows.Maps(), map[string]any{"v": "mw"}))
	}}
	chain := newSourcedChain(func() ([]ReadMiddleware, []WriteMiddleware) { return read, nil })
	if chain.IsEmpty() {
		t.Fatalf("chain with a middleware must not be empty")
	}
	got, err := chain.wrapRead("SELECT 1", nil, func(_ string, _ []any) ([]wire.WireValue, error) {
		return []wire.WireValue{wire.WireRowOf([]wire.WireField{{Key: "v", Val: wire.WireInt(1)}})}, nil
	})
	if err != nil || len(got) != 2 || rowOf(got[0])["v"] != int64(1) || rowOf(got[1])["v"] != "mw" {
		t.Errorf("middleware should append its marker row after next(): got %v", got)
	}
}

// BEGIN (via db.Begin) → body write on the OWNED *sql.Tx → COMMIT; the row persists.
// @verifies GEN-3-01
func TestWithTransactionCommitsOnOk(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := testCtxDB(db)
	out, err := withTransaction(ctx, func(txCtx *ExecutionContext) (int, error) {
		if !txCtx.InTransaction() {
			t.Errorf("txCtx must report InTransaction() true")
		}
		if _, err := seamRun(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, writeIntent()); err != nil {
			return 0, err
		}
		return 7, nil
	})
	if err != nil || out != 7 {
		t.Fatalf("commit: out=%d err=%v", out, err)
	}
	rows, _ := seamExecute(ctx, "SELECT v FROM t WHERE id = ?", []any{int64(2)}, readIntent())
	if len(rows) != 1 {
		t.Errorf("committed row must persist, got %d rows", len(rows))
	}
}

// A body error rolls back the OWNED *sql.Tx (the write is undone) and the error propagates.
// @verifies GEN-3-01
func TestWithTransactionRollsBackOnErr(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := testCtxDB(db)
	_, err := withTransaction(ctx, func(txCtx *ExecutionContext) (int, error) {
		if _, err := seamRun(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, writeIntent()); err != nil {
			return 0, err
		}
		// A duplicate PK ⇒ a driver error ⇒ withTransaction ROLLBACKs + re-raises.
		if _, err := seamRun(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(1), "dup"}, writeIntent()); err != nil {
			return 0, err
		}
		return 0, nil
	})
	if err == nil {
		t.Fatalf("expected the duplicate-PK error to propagate")
	}
	// The FIRST insert (id=2) must have been rolled back with the whole tx (cross-statement atomicity).
	rows, _ := seamExecute(ctx, "SELECT v FROM t WHERE id = ?", []any{int64(2)}, readIntent())
	if len(rows) != 0 {
		t.Errorf("rollback: id=2 must be undone, got %d rows", len(rows))
	}
}

// A gate-style non-error rollback: the body returns Rollback() → ROLLBACK is issued but the value is
// returned (no error) — the tx short-circuit semantics.
// @verifies TX-10
func TestWithTransactionDecidedRollbackReturnsValue(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := testCtxDB(db)
	out, err := WithTransactionDecided(ctx, func(txCtx *ExecutionContext) (string, TxDecision, error) {
		if _, err := seamRun(txCtx, "INSERT INTO t (id, v) VALUES (?, ?)", []any{int64(2), "b"}, writeIntent()); err != nil {
			return "", Commit(), err
		}
		return "gated", Rollback(), nil
	})
	if err != nil || out != "gated" {
		t.Fatalf("decided rollback: out=%q err=%v", out, err)
	}
	// The insert inside the rolled-back tx must be undone.
	rows, _ := seamExecute(ctx, "SELECT v FROM t WHERE id = ?", []any{int64(2)}, readIntent())
	if len(rows) != 0 {
		t.Errorf("decided rollback: id=2 must be undone, got %d rows", len(rows))
	}
}

// #216 — a ctx that reaches connectionFor's LAST step with no primary db is a WIRING bug, and it fails
// closed like every other resolution failure in this seam: the [failingConnection] the function already
// carries an unknown-named-DB error on. Handing back a dbConnection over a nil db instead deferred the
// bug to a nil-pointer dereference inside queryRows — a SIGSEGV that names neither the ctx nor the
// reason and, being a panic, takes the whole test binary down with it, so every gate after it stops
// reporting. This drives the PRODUCTION seam ([seamExecute] / [seamRun] → connectionFor), not the resolver in
// isolation, because the surfacing is what the fix is about: the error must arrive as a return value.
// @verifies RW-1
func TestConnectionForNilDbFailsClosed(t *testing.T) {
	// The shape that produced it: a routed ctx (contextForRouting takes no db) whose routing is absent.
	ctx := &ExecutionContext{middleware: registryChainFor(context.Background())}
	if _, ok := ctx.connectionFor(readIntent()).(failingConnection); !ok {
		t.Fatalf("a ctx with no routing and no db must resolve to a failingConnection")
	}
	for _, tc := range []struct {
		name string
		run  func() error
	}{
		{"read", func() error { _, err := seamExecute(ctx, "SELECT 1", nil, readIntent()); return err }},
		{"write", func() error { _, err := seamRun(ctx, "INSERT INTO t (id) VALUES (1)", nil, writeIntent()); return err }},
	} {
		err := tc.run()
		if err == nil {
			t.Fatalf("%s on a db-less ctx must fail loudly, got nil", tc.name)
		}
		if !strings.Contains(err.Error(), "no connection to run a statement on") {
			t.Fatalf("%s error must name the missing connection, got: %v", tc.name, err)
		}
	}
}

// Outside a tx, connectionFor resolves the primary db; inside, the pinned tx connection.
// @verifies RW-1-01
func TestConnectionForResolution(t *testing.T) {
	db := seedSeed(t)
	defer db.Close()
	ctx := testCtxDB(db)
	if ctx.InTransaction() {
		t.Errorf("base ctx must not be in a transaction")
	}
	if c, ok := ctx.connectionFor(readIntent()).(scopedStatementConnection); !ok || c.src.pool != nil || c.src.ctx.db != SQLDB(db) {
		t.Errorf("base ctx connectionFor must be the scope's connection of the primary db")
	}
	_, _ = withTransaction(ctx, func(txCtx *ExecutionContext) (int, error) {
		if !txCtx.InTransaction() {
			t.Errorf("tx ctx must report InTransaction() true")
		}
		g, ok := txCtx.connectionFor(writeIntent()).(*settleGuardConnection)
		if !ok {
			t.Fatalf("tx ctx connectionFor must be the settle guard")
		}
		if c, ok := g.conn.(scopedTxConnection); !ok {
			t.Errorf("the settle guard must wrap the scope's connection, taken one statement at a time")
		} else if _, ok := c.e.conn.(txConnection); !ok {
			t.Errorf("the scope's connection must be the owned txConnection")
		}
		return 0, nil
	})
}
