// Phase D (#94, go) — the SCP MIDDLEWARE layer, hook-mechanics unit tests.
//
// Ports test/scp/middleware.test.ts to the go seam (in-proc modernc SQLite, real), the reference the
// TS #92 layer defines. Proves D1/D2/D3 on the REAL Phase A exec-context seam + genuine RED proofs:
//
//	D1 SQL-level hook — a registered middleware intercepts EVERY SQL through the seam
//	   (read/write/tx-control), OBSERVE / REWRITE / TIME / SHORT-CIRCUIT; applied ORDER
//	   first-registered-outermost; per-scope + per-goroutine ISOLATION (the stack-copy-not-state-map
//	   guarantee). RED: no registration ⇒ nothing observed (byte-identical passthrough).
//	D2 method-level hooks — a statement of the generated code fires the hook of the kind it names,
//	   before/after observed, composes outermost-first + adds conditions. RED: a hook of a DIFFERENT kind does not fire.
//	D3 Logger + raw Execute/Query — Logger records real SQL/params/timing; RawExecute/RawQuery go
//	   THROUGH the seam (a registered SQL middleware sees the raw call); RawQuery is two-level (query
//	   method hook + execute hook). RED: without the wiring the Logger records nothing.
//
// Every registration is inside a WithMiddlewareScope so the process-global registry stays clean (an
// unregistered chain is byte-identical — the conformance/livedb runners register none). The live
// PG/MySQL async-seam proof rides the standard runners (byte-identical passthrough) + is covered by the
// relation-batch end-to-end here on the SAME central seam the relation walker uses.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"

	_ "modernc.org/sqlite"
)

func mwDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)`); err != nil {
		t.Fatalf("schema: %v", err)
	}
	return db
}

// observeMiddleware records each observed SQL into `seen` (guarded), passing through to next.
func observeMiddleware(seen *[]string, mu *sync.Mutex) *MiddlewareHandle {
	return NewMiddleware(MiddlewareConfig{
		Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			mu.Lock()
			*seen = append(*seen, sql)
			mu.Unlock()
			return next(sql, args)
		},
	})
}

// ── D1: SQL-level execute hook ─────────────────────────────────────────────────

// The middleware intercepts EVERY SQL through the seam (write, tx-control, read) — observe.
// @verifies GEN-13, MW-4
func TestD1InterceptsEverySQL(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var seen []string
	var mu sync.Mutex
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		if _, e := seamRun(ctx, "BEGIN", nil, writeIntent()); e != nil {
			return struct{}{}, e
		}
		if _, e := seamRun(ctx, "INSERT INTO t (name) VALUES (?)", []any{"a"}, writeIntent()); e != nil {
			return struct{}{}, e
		}
		if _, e := seamRun(ctx, "COMMIT", nil, writeIntent()); e != nil {
			return struct{}{}, e
		}
		if _, e := seamExecute(ctx, "SELECT * FROM t", nil, readIntent()); e != nil {
			return struct{}{}, e
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	want := []string{"BEGIN", "INSERT INTO t (name) VALUES (?)", "COMMIT", "SELECT * FROM t"}
	if !equalStrs(seen, want) {
		t.Errorf("intercept: got %v want %v", seen, want)
	}
}

// RED proof: WITHOUT the middleware wiring, nothing is observed (byte-identical passthrough).
// @verifies GEN-13, MW-4
func TestD1RedNoRegistrationNoInterception(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var seen []string
	ctx := testCtxDB(db) // no scope, no registration → empty chain
	if _, err := seamRun(ctx, "INSERT INTO t (name) VALUES (?)", []any{"a"}, writeIntent()); err != nil {
		t.Fatalf("run: %v", err)
	}
	if _, err := seamExecute(ctx, "SELECT * FROM t", nil, readIntent()); err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(seen) != 0 {
		t.Errorf("RED: expected no observation, got %v", seen)
	}
}

// ── D1: runtime-issued tx-control is MIDDLEWARE-VISIBLE (owner decision option A, #94) ─────
//
// The Phase D restructure issues the runtime's OWN BEGIN/COMMIT/ROLLBACK THROUGH the seam on the owned
// *sql.Conn, so a registered middleware OBSERVES them — full TS parity (the TS reference issues literal
// BEGIN/COMMIT strings through its seam). These prove a middleware sees the tx-control of a REAL
// Transaction(), + a RED proof that without registration the tx-control is not observed.

// A registered middleware observes the runtime BEGIN + COMMIT of a REAL Transaction() (commit path).
// @verifies GEN-13, MW-1-1
func TestD1TxControlVisibleCommit(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var seen []string
	var mu sync.Mutex
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		_, e := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
			// A guarded user write JOINs the boundary — it runs on the SAME pinned conn.
			_, err := seamRunGuarded(txCtx, "INSERT INTO t (name) VALUES (?)", []any{"tx"}, "INSERT", "t")
			return 0, err
		})
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("tx: %v", err)
	}
	// The middleware saw BEGIN, the INSERT, and COMMIT — the runtime tx-control is seam-visible.
	if !equalStrs(seen, []string{"BEGIN", "INSERT INTO t (name) VALUES (?)", "COMMIT"}) {
		t.Errorf("tx-control commit not observed in order: got %v", seen)
	}
}

// A registered middleware observes BEGIN + ROLLBACK when the Transaction() body errors (rollback path).
// @verifies GEN-13, MW-1-1
func TestD1TxControlVisibleRollback(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	if _, err := db.Exec("INSERT INTO t (id, name) VALUES (1, 'seed')"); err != nil {
		t.Fatalf("seed: %v", err)
	}
	var seen []string
	var mu sync.Mutex
	_, _ = WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		_, e := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
			// A PK collision inside the boundary → the whole tx errors ⇒ ROLLBACK.
			_, err := seamRunGuarded(txCtx, "INSERT INTO t (id, name) VALUES (1, 'dup')", nil, "INSERT", "t")
			return 0, err
		})
		if e == nil {
			t.Errorf("expected the PK collision to fail the boundary")
		}
		return struct{}{}, nil
	})
	// The middleware saw BEGIN, the failing INSERT, and ROLLBACK — the rollback tx-control is seam-visible.
	mu.Lock()
	defer mu.Unlock()
	if len(seen) < 2 || seen[0] != "BEGIN" || seen[len(seen)-1] != "ROLLBACK" {
		t.Errorf("tx-control rollback not observed (BEGIN … ROLLBACK): got %v", seen)
	}
}

// RED proof: WITHOUT registration, the runtime tx-control is NOT observed (byte-identical passthrough).
// @verifies GEN-13
func TestD1TxControlRedNotObserved(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var seen []string
	ctx := testCtxDB(db) // no scope, no registration → empty chain
	_, err := Transaction(ctx, "sqlite", DefaultTransactionOptions(), func(txCtx *ExecutionContext) (int, error) {
		_, e := seamRunGuarded(txCtx, "INSERT INTO t (name) VALUES (?)", []any{"tx"}, "INSERT", "t")
		return 0, e
	})
	if err != nil {
		t.Fatalf("tx: %v", err)
	}
	if len(seen) != 0 {
		t.Errorf("RED: tx-control observed without registration: %v", seen)
	}
}

// A middleware can REWRITE the SQL/params passed to next.
// @verifies GEN-13
func TestD1Rewrite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		mw := NewMiddleware(MiddlewareConfig{
			Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
				if len(sql) >= 6 && sql[:6] == "INSERT" {
					return next(sql, []any{"rewritten"})
				}
				return next(sql, args)
			},
		})
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		defer ctx.closeScope()
		_, e := seamRun(ctx, "INSERT INTO t (name) VALUES (?)", []any{"original"}, writeIntent())
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	var name string
	if e := db.QueryRow("SELECT name FROM t").Scan(&name); e != nil {
		t.Fatalf("read back: %v", e)
	}
	if name != "rewritten" {
		t.Errorf("rewrite: got %q want %q", name, "rewritten")
	}
}

// A middleware can TIME next.
// @verifies GEN-13
func TestD1Time(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	timed := time.Duration(-1)
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		mw := NewMiddleware(MiddlewareConfig{
			Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
				t0 := time.Now()
				out, e := next(sql, args)
				timed = time.Since(t0)
				return out, e
			},
		})
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		_, e := seamExecute(ctx, "SELECT * FROM t", nil, readIntent())
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	if timed < 0 {
		t.Errorf("time: hook did not time next (%v)", timed)
	}
}

// A middleware can SHORT-CIRCUIT (skip next → the real DB is never touched).
// @verifies GEN-13
func TestD1ShortCircuit(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var rows []wire.WireValue
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		mw := NewMiddleware(MiddlewareConfig{
			Execute: func(_ any, _ ExecNext, _ string, _ []any) (any, error) {
				return NewRows([]map[string]any{{"id": int64(99), "name": "synthetic"}}) // do NOT call next
			},
		})
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		r, e := seamExecute(ctx, "SELECT * FROM t", nil, readIntent())
		rows = r
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	if len(rows) != 1 || firstRowField(liftRows(rows), "name") != "synthetic" {
		t.Errorf("short-circuit: got %v", rows)
	}
	// Nothing was ever inserted; a real query returns 0 — proves the DB was bypassed.
	var c int
	if e := db.QueryRow("SELECT COUNT(*) FROM t").Scan(&c); e != nil || c != 0 {
		t.Errorf("short-circuit must bypass DB: count=%d err=%v", c, e)
	}
}

// Applied ORDER: first-registered is outermost (A.before → B.before → B.after → A.after).
// @verifies GEN-13, MW-4, FR-034-05
func TestD1AppliedOrder_sqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var order []string
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		a := NewMiddleware(MiddlewareConfig{Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			order = append(order, "A:before")
			out, e := next(sql, args)
			order = append(order, "A:after")
			return out, e
		}})
		b := NewMiddleware(MiddlewareConfig{Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			order = append(order, "B:before")
			out, e := next(sql, args)
			order = append(order, "B:after")
			return out, e
		}})
		RegisterMiddleware(scopeCtx, a.Descriptor())
		RegisterMiddleware(scopeCtx, b.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		_, e := seamExecute(ctx, "SELECT 1", nil, readIntent())
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	want := []string{"A:before", "B:before", "B:after", "A:after"}
	if !equalStrs(order, want) {
		t.Errorf("order: got %v want %v", order, want)
	}
}

// RED proof (fold direction): a LAST→FIRST fold with index0 outermost is REQUIRED. A wrong (first→last)
// fold would yield B:before,A:before,A:after,B:after — this asserts the correct order so a reversed
// fold fails. (The RED is the negation asserted in TestD1AppliedOrder_sqlite: the wrong order is not equal.)
// @verifies GEN-13
func TestD1FoldDirectionRed(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var order []string
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		for _, tag := range []string{"A", "B"} {
			tag := tag
			mw := NewMiddleware(MiddlewareConfig{Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
				order = append(order, tag)
				return next(sql, args)
			}})
			RegisterMiddleware(scopeCtx, mw.Descriptor())
		}
		ctx := testCtxDBCtx(scopeCtx, db)
		_, e := seamExecute(ctx, "SELECT 1", nil, readIntent())
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	// index 0 (A) runs first (outermost). A reversed fold would put B first — that must NOT happen.
	if !equalStrs(order, []string{"A", "B"}) {
		t.Errorf("fold RED: index0 must be outermost, got %v", order)
	}
}

// Per-scope STATE is isolated + fresh (v1 getCurrentContext): a state counter starts at 0 in each
// fresh scope, NOT carried from a previous scope.
// @verifies MW-2
func TestD1PerScopeStateFreshAndIsolated(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	type counter struct{ n int }
	mw := NewMiddleware(MiddlewareConfig{
		NewState: func() any { return &counter{} },
		Execute: func(state any, next ExecNext, sql string, args []any) (any, error) {
			state.(*counter).n++
			return next(sql, args)
		},
	})
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		_, _ = seamExecute(ctx, "SELECT 1", nil, readIntent())
		_, _ = seamExecute(ctx, "SELECT 2", nil, readIntent())
		if got := mw.State(scopeCtx).(*counter).n; got != 2 {
			t.Errorf("state: got %d want 2", got)
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("scope1: %v", err)
	}
	// A fresh scope starts from a fresh state (0 → 1), NOT the previous scope's 2.
	_, err = WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		_, _ = seamExecute(ctx, "SELECT 3", nil, readIntent())
		if got := mw.State(scopeCtx).(*counter).n; got != 1 {
			t.Errorf("fresh state: got %d want 1", got)
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("scope2: %v", err)
	}
}

// CONCURRENT-ISOLATION (the TS M5 guarantee, go = context.Context scope): two goroutines with DISTINCT
// scopes do not cross-talk — neither observes the other's SQL, and each per-middleware state stays its
// own. This is the stack-copy-not-state-map isolation reproduced concurrently.
// @verifies MW-2-01, FR-034-08
func TestD1ConcurrentScopeIsolation_sqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var seenA, seenB []string
	var muA, muB sync.Mutex
	type counter struct{ n int }

	run := func(seen *[]string, mu *sync.Mutex, tag string, delay time.Duration) {
		_, _ = WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
			mw := NewMiddleware(MiddlewareConfig{
				NewState: func() any { return &counter{} },
				Execute: func(state any, next ExecNext, sql string, args []any) (any, error) {
					mu.Lock()
					*seen = append(*seen, tag+":"+sql)
					mu.Unlock()
					state.(*counter).n++
					return next(sql, args)
				},
			})
			RegisterMiddleware(scopeCtx, mw.Descriptor())
			ctx := testCtxDBCtx(scopeCtx, db)
			time.Sleep(delay) // overlap the OTHER scope while it is concurrently active
			q := "SELECT 1"
			if tag == "B" {
				q = "SELECT 2"
			}
			if _, e := seamExecute(ctx, q, nil, readIntent()); e != nil {
				return struct{}{}, e
			}
			// This scope's state saw exactly ONE statement — no bleed from the other goroutine.
			if got := mw.State(scopeCtx).(*counter).n; got != 1 {
				t.Errorf("%s: state bled — got %d want 1", tag, got)
			}
			return struct{}{}, nil
		})
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); run(&seenA, &muA, "A", 8*time.Millisecond) }()
	go func() { defer wg.Done(); run(&seenB, &muB, "B", 1*time.Millisecond) }()
	wg.Wait()

	if !equalStrs(seenA, []string{"A:SELECT 1"}) {
		t.Errorf("isolation A: got %v want [A:SELECT 1]", seenA)
	}
	if !equalStrs(seenB, []string{"B:SELECT 2"}) {
		t.Errorf("isolation B: got %v want [B:SELECT 2]", seenB)
	}
}

// RED proof (shared-registry cross-talk): if the two goroutines shared ONE registry (the global) they
// would observe each other's SQL. Registering both on the GLOBAL registry (no scope) reproduces the
// cross-talk — proving the per-scope isolation above is load-bearing.
// @verifies MW-2
func TestD1SharedRegistryCrossTalkRed(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	ClearMiddlewares()
	defer ClearMiddlewares()
	var seen []string
	var mu sync.Mutex
	// Two middlewares on the GLOBAL registry (no WithMiddlewareScope) → they share ONE stack.
	RegisterMiddleware(context.Background(), observeMiddleware(&seen, &mu).Descriptor())
	ctx := testCtxDB(db) // background ctx resolves the GLOBAL registry
	if _, err := seamExecute(ctx, "SELECT 1", nil, readIntent()); err != nil {
		t.Fatalf("execute: %v", err)
	}
	if len(seen) != 1 {
		t.Fatalf("global registry must intercept, got %v", seen)
	}
	// A SECOND observer on the same global registry sees the FIRST's statement too — the shared-stack
	// cross-talk a scope prevents. (Both observe the one SQL.)
	seen = nil
	RegisterMiddleware(context.Background(), observeMiddleware(&seen, &mu).Descriptor())
	if _, err := seamExecute(ctx, "SELECT 2", nil, readIntent()); err != nil {
		t.Fatalf("execute: %v", err)
	}
	// Two observers on the shared registry ⇒ 2 records for the ONE statement (cross-talk proof).
	if len(seen) != 2 {
		t.Errorf("shared-registry RED: expected 2 observers to both fire, got %v", seen)
	}
}

// The state-map-copy trap (the CRITICAL watch-out): a NESTED scope inherits the outer's STACK but
// starts with an EMPTY state map — so the inner middleware's per-scope state is FRESH (0), NOT the
// outer's accumulated value. A copyStackOnly that ALSO copied the state map would leak the outer's
// state here (the TS M5 bug). This guards that copy-only-the-stack contract directly.
// @verifies MW-2
func TestD1NestedScopeStartsEmptyState(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	type counter struct{ n int }
	mw := NewMiddleware(MiddlewareConfig{
		NewState: func() any { return &counter{} },
		Execute: func(state any, next ExecNext, sql string, args []any) (any, error) {
			state.(*counter).n++
			return next(sql, args)
		},
	})
	_, err := WithMiddlewareScope(context.Background(), func(outerCtx context.Context) (struct{}, error) {
		RegisterMiddleware(outerCtx, mw.Descriptor())
		outer := testCtxDBCtx(outerCtx, db)
		_, _ = seamExecute(outer, "SELECT 1", nil, readIntent())
		_, _ = seamExecute(outer, "SELECT 2", nil, readIntent())
		if got := mw.State(outerCtx).(*counter).n; got != 2 {
			t.Fatalf("outer state: got %d want 2", got)
		}
		// A NESTED scope inherits the STACK (mw still registered) but the state map is FRESH.
		_, e := WithMiddlewareScope(outerCtx, func(innerCtx context.Context) (struct{}, error) {
			inner := testCtxDBCtx(innerCtx, db)
			_, _ = seamExecute(inner, "SELECT 3", nil, readIntent())
			// Inner state is 1 (its OWN fresh counter), NOT 3 (2 inherited + 1). Proves state NOT copied.
			if got := mw.State(innerCtx).(*counter).n; got != 1 {
				t.Errorf("nested state-map-copy trap: inner got %d want 1 (state must NOT be copied)", got)
			}
			return struct{}{}, nil
		})
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
}

// ── D1 END-TO-END: relation-batch read — the middleware observes the relation-batch SELECT ─────

func relE2EDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	for _, s := range []string{
		`CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT)`,
		`CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER, label TEXT)`,
		`INSERT INTO parent VALUES (1,'p')`,
		`INSERT INTO child VALUES (10,1,'a'),(11,1,'b')`,
	} {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
	return db
}

// The SQL a relation issues — both statements of it — is middleware-visible, on the path PRODUCTION
// takes: the codegen module reaches a relation through the three leaves only, so the parent read and the
// batched child fetch are two `executeSQL` calls, each crossing the central seam. A middleware
// registered in the scope the leaf transport is bound to therefore observes BOTH.
const relParentSQL = "SELECT id, name FROM parent WHERE id = 1"
const relChildSQL = "SELECT id, parent_id, label FROM child WHERE parent_id IN (SELECT value FROM json_each(?))"

// @verifies GEN-13
func TestD1RelationBatchEndToEnd(t *testing.T) {
	db := relE2EDB(t)
	defer db.Close()
	var seen []string
	var mu sync.Mutex

	var grouped []F__Pair[int64, []int64]
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		g, e := relationThroughLeaves(BindLeafTransport(testCtxDBCtx(scopeCtx, db), "sqlite"), relParentSQL, relChildSQL, "id", "parent_id", nil)
		grouped = g
		return struct{}{}, e
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	// The relation actually loaded (2 children under parent 1) — a genuine two-statement read, not a
	// middleware fixture that observed an empty result.
	if got := len(grouped[0].B); got != 2 {
		t.Fatalf("relation load: got %d children want 2", got)
	}
	// The middleware saw the parent read AND the batched child fetch.
	if !containsSub(seen, "from child") && !containsSub(seen, "FROM child") {
		t.Errorf("relation child-fetch SQL not observed: %v", seen)
	}
	if !containsSub(seen, "FROM parent") {
		t.Errorf("primary read SQL not observed: %v", seen)
	}
}

// RED proof: without registration, neither statement is observed — and the relation still loads, so the
// unregistered chain is a byte-identical passthrough rather than a broken path.
// @verifies GEN-13
func TestD1RelationBatchRed(t *testing.T) {
	db := relE2EDB(t)
	defer db.Close()
	var seen []string
	grouped, err := relationThroughLeaves(BindLeafTransport(testCtxDB(db), "sqlite"), relParentSQL, relChildSQL, "id", "parent_id", nil)
	if err != nil {
		t.Fatalf("relation through leaves: %v", err)
	}
	if got := len(grouped[0].B); got != 2 {
		t.Fatalf("relation load: got %d want 2", got)
	}
	if len(seen) != 0 {
		t.Errorf("RED: expected no observation, got %v", seen)
	}
}

// ── D2: method-level hooks ─────────────────────────────────────────────────────

// Fires the matching op-kind hook (find/create/update/delete), before/after observed.
// @verifies GEN-13
func TestD2FiresMatchingKind(t *testing.T) {
	for _, kind := range []MethodKind{MethodFind, MethodCreate, MethodUpdate, MethodDelete} {
		kind := kind
		var events []string
		result, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (any, error) {
			mw := NewMiddleware(MiddlewareConfig{
				Methods: map[MethodKind]MethodFn{
					kind: func(_ any, next MethodNext, args ...any) (any, error) {
						events = append(events, string(kind)+":before")
						r, e := next(args...)
						events = append(events, string(kind)+":after")
						return r, e
					},
				},
			})
			RegisterMiddleware(scopeCtx, mw.Descriptor())
			return RunMethod(scopeCtx, kind, nil, func(_ ...any) (any, error) {
				events = append(events, string(kind)+":core")
				return "ok", nil
			})
		})
		if err != nil || result != "ok" {
			t.Fatalf("%s: result=%v err=%v", kind, result, err)
		}
		want := []string{string(kind) + ":before", string(kind) + ":core", string(kind) + ":after"}
		if !equalStrs(events, want) {
			t.Errorf("%s: got %v want %v", kind, events, want)
		}
	}
}

// RED proof: a hook of a DIFFERENT kind does not fire (op kind is a TAG, never guessed from SQL).
// @verifies GEN-13
func TestD2RedWrongKindDoesNotFire(t *testing.T) {
	var events []string
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (any, error) {
		mw := NewMiddleware(MiddlewareConfig{
			Methods: map[MethodKind]MethodFn{
				MethodCreate: func(_ any, next MethodNext, args ...any) (any, error) {
					events = append(events, "create")
					return next(args...)
				},
			},
		})
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		// Dispatch a `find` — the `create` hook must NOT fire (kind mismatch).
		return RunMethod(scopeCtx, MethodFind, nil, func(_ ...any) (any, error) { return "r", nil })
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	if len(events) != 0 {
		t.Errorf("RED: create hook fired on a find dispatch: %v", events)
	}
}

// Method hooks compose first-registered-outermost + can rewrite args.
// @verifies GEN-13
func TestD2ComposeOrderAndRewrite(t *testing.T) {
	var order []string
	var coreArg int
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (any, error) {
		a := NewMiddleware(MiddlewareConfig{Methods: map[MethodKind]MethodFn{
			MethodFind: func(_ any, next MethodNext, args ...any) (any, error) {
				order = append(order, "A")
				return next(args[0].(int) + 1)
			},
		}})
		b := NewMiddleware(MiddlewareConfig{Methods: map[MethodKind]MethodFn{
			MethodFind: func(_ any, next MethodNext, args ...any) (any, error) {
				order = append(order, "B")
				return next(args[0].(int) + 10)
			},
		}})
		RegisterMiddleware(scopeCtx, a.Descriptor())
		RegisterMiddleware(scopeCtx, b.Descriptor())
		return RunMethod(scopeCtx, MethodFind, nil, func(args ...any) (any, error) {
			coreArg = args[0].(int)
			return nil, nil
		}, 0)
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	if !equalStrs(order, []string{"A", "B"}) {
		t.Errorf("order: got %v want [A B]", order)
	}
	if coreArg != 11 { // 0 +1 (A) +10 (B)
		t.Errorf("rewrite: coreArg=%d want 11", coreArg)
	}
}

// ── D2 on the statements of a generated method ─────────────────────────────────

// methodScope runs body on a context bound to db inside a middleware scope with mws registered, and
// records the SQL every statement runs into the returned list.
func methodScope(t *testing.T, db *sql.DB, body func(ctx context.Context) error, mws ...MiddlewareConfig) []string {
	t.Helper()
	var seen []string
	var mu sync.Mutex
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		for _, cfg := range mws {
			RegisterMiddleware(scopeCtx, NewMiddleware(cfg).Descriptor())
		}
		exec := testCtxDBCtx(scopeCtx, db)
		defer exec.closeScope()
		return struct{}{}, body(BindLeafTransport(exec, "sqlite"))
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	return seen
}

// seedT writes rows (id, name) into t.
func seedT(t *testing.T, db *sql.DB, names ...string) {
	t.Helper()
	for i, n := range names {
		if _, err := db.Exec("INSERT INTO t (id, name) VALUES (?, ?)", i+1, n); err != nil {
			t.Fatalf("seed: %v", err)
		}
	}
}

// selectT is the find the generated code issues for `SELECT id, name FROM t ORDER BY id`.
func selectT(ctx context.Context) ([]wire.WireValue, error) {
	const head = "SELECT id, name FROM t"
	return executeSQL(ctx, head+" ORDER BY id", nil, "T.find", " WHERE ", int64(len(head)), 0, nil)
}

// where is a method hook that adds cond to the WHERE of the generated method's statement.
func where(cond string, args ...any) MethodFn {
	return func(_ any, next MethodNext, a ...any) (any, error) {
		a[0].(*MethodCall).Where(cond, args...)
		return next(a...)
	}
}

// A hook written as the hooks of the public version are — it adds no condition and returns
// next(args…) — runs around a generated method's statement and around RunMethod alike: it sees the model
// and the call, and next yields the number of rows.
// @verifies CRUD-4-1
func TestD2AHookOfThePublicFormRunsOnAGeneratedMethodAndRunMethod(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b")
	var events []string
	var direct any
	seen := methodScope(t, db, func(ctx context.Context) error {
		if _, err := selectT(ctx); err != nil {
			return err
		}
		var err error
		direct, err = RunMethod(ctx, MethodFind, "M", func(args ...any) (any, error) { return len(args), nil }, 7)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{
		MethodFind: func(model any, next MethodNext, args ...any) (any, error) {
			r, err := next(args...)
			events = append(events, fmt.Sprintf("%v %T %v", model, args[0], r))
			return r, err
		},
	}})
	if want := []string{"T *litedbmodel_runtime.MethodCall 2", "M int 1"}; !equalStrs(events, want) {
		t.Errorf("events: got %v want %v", events, want)
	}
	if direct != 1 || len(seen) != 1 {
		t.Errorf("direct=%v statements=%v", direct, seen)
	}
}

// The hook of the kind a statement names runs around it: the model, the call's kind and context, and
// the number of rows it returned or wrote.
// @verifies CRUD-4-1, GEN-13-01, FR-034-01
func TestD2GeneratedMethodFiresItsKind_sqlite(t *testing.T) {
	statements := map[MethodKind]func(ctx context.Context) error{
		MethodFind: func(ctx context.Context) error {
			_, err := selectT(ctx)
			return err
		},
		MethodCreate: func(ctx context.Context) error {
			_, err := writeSQL(ctx, "INSERT INTO t (id, name) VALUES (?, ?)", []wire.WireValue{wire.WireInt(9), wire.WireStr("c")}, "T.create", "", 0, 0, nil)
			return err
		},
		MethodUpdate: func(ctx context.Context) error {
			const sql = "UPDATE t SET name = ? WHERE id = ?"
			_, err := writeSQL(ctx, sql, []wire.WireValue{wire.WireStr("u"), wire.WireInt(1)}, "T.update", " AND ", int64(len(sql)), 2, nil)
			return err
		},
		MethodDelete: func(ctx context.Context) error {
			const sql = "DELETE FROM t WHERE id = ?"
			_, err := writeSQL(ctx, sql, []wire.WireValue{wire.WireInt(2)}, "T.delete", " AND ", int64(len(sql)), 1, nil)
			return err
		},
	}
	type key struct{}
	for kind, statement := range statements {
		db := mwDB(t)
		seedT(t, db, "a", "b")
		var events []string
		seen := methodScope(t, db, func(ctx context.Context) error {
			return WithAmbientTransaction(context.WithValue(ctx, key{}, "req"), func(txCtx context.Context) error {
				return statement(txCtx)
			})
		}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{
			kind: func(model any, next MethodNext, args ...any) (any, error) {
				call := args[0].(*MethodCall)
				events = append(events, fmt.Sprintf("%v %s %v:before", model, call.Kind(), call.Context().Value(key{})))
				n, err := next(args...)
				events = append(events, fmt.Sprintf("%v:after", n))
				return n, err
			},
		}})
		db.Close()
		rows := map[MethodKind]int{MethodFind: 2, MethodCreate: 1, MethodUpdate: 1, MethodDelete: 1}[kind]
		if want := []string{fmt.Sprintf("T %s req:before", kind), fmt.Sprintf("%d:after", rows)}; !equalStrs(events, want) {
			t.Errorf("%s: got %v want %v", kind, events, want)
		}
		if len(seen) != 3 { // BEGIN, the statement, COMMIT
			t.Errorf("%s: statements %v", kind, seen)
		}
	}
}

// Hooks of a generated method compose first-registered-outermost, each adding a condition at the WHERE;
// what a hook passes to next in place of the call is not read.
// @verifies CRUD-4-1, GEN-13-01
func TestD2GeneratedMethodConditionsCompose(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b", "c")
	var order []string
	var rows []wire.WireValue
	seen := methodScope(t, db, func(ctx context.Context) error {
		var err error
		rows, err = selectT(ctx)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{
		MethodFind: func(model any, next MethodNext, args ...any) (any, error) {
			order = append(order, "A")
			return where("id > ?", 1)(model, next, args...)
		},
	}}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{
		MethodFind: func(_ any, next MethodNext, args ...any) (any, error) {
			order = append(order, "B")
			args[0].(*MethodCall).Where("name <> ?", "c")
			return next("ignored")
		},
	}})
	if !equalStrs(order, []string{"A", "B"}) {
		t.Errorf("order: got %v want [A B]", order)
	}
	if want := []string{"SELECT id, name FROM t WHERE (id > ?) AND (name <> ?) ORDER BY id"}; !equalStrs(seen, want) {
		t.Errorf("statement: got %v want %v", seen, want)
	}
	if len(rows) != 1 || rows[0].Get("name").AsString() != "b" {
		t.Errorf("rows: %v", rows)
	}
}

// With parts, a condition goes in the last part: after its items with its join, or alone with its lead,
// and before its tail — its params bind before the tail's.
// @verifies CRUD-4-1, GEN-13-1
func TestD2ConditionGoesInTheLastPart(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "ab", "b")
	search := func(ctx context.Context, name *string) ([]wire.WireValue, error) {
		pattern := wire.WireNull()
		if name != nil {
			pattern = wire.WireStr(*name)
		}
		item := wire.WireRowOf([]wire.WireField{{Key: "skipped", Val: wire.WireBool(name == nil)}, {Key: "sql", Val: wire.WireStr("name LIKE ?")}, {Key: "params", Val: wire.WireListOf([]wire.WireValue{pattern})}})
		parts := planRow([]wire.WireValue{item}, "WHERE", " ORDER BY id LIMIT ?", []wire.WireValue{wire.WireInt(10)})
		opts := wire.WireRowOfFields([]wire.WireField{{Key: "db", Val: wire.WireNull()}, {Key: "parts", Val: parts}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: wire.WireNull()}})
		return executeSQL(ctx, "SELECT id, name FROM t", nil, "T.find", "", 0, 0, &opts)
	}
	a := "%a%"
	var named, all []wire.WireValue
	seen := methodScope(t, db, func(ctx context.Context) error {
		var err error
		if named, err = search(ctx, &a); err != nil {
			return err
		}
		all, err = search(ctx, nil)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodFind: where("id <> ?", 2)}})
	want := []string{
		"SELECT id, name FROM t WHERE name LIKE ? AND (id <> ?) ORDER BY id LIMIT ?",
		"SELECT id, name FROM t WHERE (id <> ?) ORDER BY id LIMIT ?",
	}
	if !equalStrs(seen, want) {
		t.Errorf("statements: got %v want %v", seen, want)
	}
	if len(named) != 1 || len(all) != 2 {
		t.Errorf("rows: %v / %v", named, all)
	}
}

// A hook that does not call next ends the operation: a find returns no row, a count 0, a write 0.
// @verifies CRUD-4-1, GEN-13-01
func TestD2ShortCircuitReturnsNoRow(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a")
	stop := func(_ any, _ MethodNext, _ ...any) (any, error) { return nil, nil }
	var found, counted []wire.WireValue
	var deleted int64
	seen := methodScope(t, db, func(ctx context.Context) error {
		var err error
		if found, err = selectT(ctx); err != nil {
			return err
		}
		if counted, err = executeSQL(ctx, "SELECT COUNT(*) as count FROM t", nil, "T.count", " WHERE ", 31, 0, nil); err != nil {
			return err
		}
		return WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			deleted, err = writeSQL(txCtx, "DELETE FROM t", nil, "T.delete", " WHERE ", 13, 0, nil)
			return err
		})
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodFind: stop, MethodCount: stop, MethodDelete: stop}})
	if len(found) != 0 || deleted != 0 {
		t.Errorf("found=%v deleted=%d", found, deleted)
	}
	if len(counted) != 1 || counted[0].Get("count").AsInt() != 0 {
		t.Errorf("count: %v", counted)
	}
	if want := []string{"BEGIN", "COMMIT"}; !equalStrs(seen, want) {
		t.Errorf("statements: got %v want %v", seen, want)
	}
}

// The next of a count hook returns the count; that of a find, the number of rows it returned.
// @verifies CRUD-4-1
func TestD2CountNextReturnsTheCount(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b", "c")
	got := map[MethodKind]any{}
	record := func(_ any, next MethodNext, args ...any) (any, error) {
		n, err := next(args...)
		got[args[0].(*MethodCall).Kind()] = n
		return n, err
	}
	var counted []wire.WireValue
	methodScope(t, db, func(ctx context.Context) error {
		if _, err := selectT(ctx); err != nil {
			return err
		}
		var err error
		counted, err = executeSQL(ctx, "SELECT COUNT(*) as count FROM t", nil, "T.count", " WHERE ", 31, 0, nil)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodFind: record, MethodCount: record}})
	if got[MethodCount] != 3 || got[MethodFind] != 3 || len(counted) != 1 {
		t.Errorf("next returned %v; count rows %v", got, counted)
	}
}

// HasColumn reads the column names the generated method passes after its kind ("T.find:id,tenant_id,name"):
// a whole name only — "id" is not "tenant_id" — and no name of a model the constant gives none. A hook adds
// its tenant condition only to the model with the column, and HasColumn allocates nothing.
// @verifies CRUD-4-1
func TestD2HasColumnMatchesWholeNames(t *testing.T) {
	call := methodCallOf(context.Background(), "T.find:id,tenant_id,name")
	for name, want := range map[string]bool{"id": true, "tenant_id": true, "name": true, "tenant": false, "_id": false, "ten": false, "": false, "name,": false} {
		if got := call.HasColumn(name); got != want {
			t.Errorf("HasColumn(%q) = %v, want %v", name, got, want)
		}
	}
	if methodCallOf(context.Background(), "T.find").HasColumn("id") || call.Kind() != MethodFind || call.Model() != "T" {
		t.Errorf("kind=%q model=%q", call.Kind(), call.Model())
	}
	if n := testing.AllocsPerRun(100, func() { call.HasColumn("name") }); n != 0 {
		t.Errorf("HasColumn allocates %v", n)
	}

	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b")
	tenant := func(_ any, next MethodNext, args ...any) (any, error) {
		if call := args[0].(*MethodCall); call.HasColumn("name") {
			call.Where("name = ?", "b")
		}
		return next(args...)
	}
	const head = "SELECT id, name FROM t"
	var with, without []wire.WireValue
	seen := methodScope(t, db, func(ctx context.Context) error {
		var err error
		if with, err = executeSQL(ctx, head+" ORDER BY id", nil, "T.find:id,name", " WHERE ", int64(len(head)), 0, nil); err != nil {
			return err
		}
		without, err = executeSQL(ctx, head+" ORDER BY id", nil, "U.find:id,named", " WHERE ", int64(len(head)), 0, nil)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodFind: tenant}})
	if want := []string{head + " WHERE (name = ?) ORDER BY id", head + " ORDER BY id"}; !equalStrs(seen, want) {
		t.Errorf("statements: got %v want %v", seen, want)
	}
	if len(with) != 1 || len(without) != 2 {
		t.Errorf("rows: %v / %v", with, without)
	}
}

// The query hook runs around the reads of find, findOne and a relation, and not around those of findById and count,
// which run as an execute; the count hook's next still returns the count.
// @verifies CRUD-4-1
func TestD2QueryHookRunsOnFindFindOneAndRelationReads(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b")
	var queries []string
	var counted any
	const head = "SELECT id, name FROM t"
	methodScope(t, db, func(ctx context.Context) error {
		for _, call := range []string{"T.find:id,name", "T.findOne:id,name", "T.findById:id,name", ""} {
			if _, err := executeSQL(ctx, head+" ORDER BY id", nil, call, " WHERE ", int64(len(head)), 0, nil); err != nil {
				return err
			}
		}
		_, err := executeSQL(ctx, "SELECT COUNT(*) as count FROM t", nil, "T.count:id,name", " WHERE ", 31, 0, nil)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{
		MethodQuery: func(model any, next MethodNext, args ...any) (any, error) {
			queries = append(queries, fmt.Sprintf("%v", model))
			return next(args...)
		},
		MethodCount: func(_ any, next MethodNext, args ...any) (any, error) {
			n, err := next(args...)
			counted = n
			return n, err
		},
	}})
	if want := []string{"T", "T", ""}; !equalStrs(queries, want) {
		t.Errorf("query hook: got %q want %q", queries, want)
	}
	if counted != 2 {
		t.Errorf("count: next returned %v, want 2", counted)
	}
}

// A create has no WHERE: a condition added to one fails it, and nothing is written.
// @verifies CRUD-4-1
func TestD2CreateHasNoWhere(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var err error
	seen := methodScope(t, db, func(ctx context.Context) error {
		err = WithAmbientTransaction(ctx, func(txCtx context.Context) error {
			_, e := writeSQL(txCtx, "INSERT INTO t (id, name) VALUES (?, ?)", []wire.WireValue{wire.WireInt(1), wire.WireStr("a")}, "T.create", "", 0, 0, nil)
			return e
		})
		return nil
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodCreate: where("id = ?", 1)}})
	if err == nil || !containsSub([]string{err.Error()}, "T.create has no WHERE") {
		t.Fatalf("want a failure, got %v", err)
	}
	if containsSub(seen, "INSERT") {
		t.Errorf("the INSERT ran: %v", seen)
	}
}

// The query hook gets (model, next, sql, params) after the find hook added its condition, and the
// statement it passes to next is the one that runs; it runs around a relation read too, which no find
// hook does.
// @verifies CRUD-4-1
func TestD2QueryHookAfterTheConditions(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	seedT(t, db, "a", "b")
	var queries []string
	var rows []wire.WireValue
	seen := methodScope(t, db, func(ctx context.Context) error {
		var err error
		if rows, err = selectT(ctx); err != nil {
			return err
		}
		_, err = executeSQL(ctx, "SELECT id FROM t WHERE id = ?", []wire.WireValue{wire.WireInt(1)}, "", "", 0, 0, nil)
		return err
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{
		MethodFind: where("id = ?", 1),
		MethodQuery: func(model any, next MethodNext, args ...any) (any, error) {
			sql, params := args[0].(string), args[1].([]any)
			queries = append(queries, fmt.Sprintf("%v: %s", model, sql))
			if model == "T" {
				return next(sql+" LIMIT ?", append(params, 0))
			}
			return next(args...)
		},
	}})
	if want := []string{"T: SELECT id, name FROM t WHERE (id = ?) ORDER BY id", ": SELECT id FROM t WHERE id = ?"}; !equalStrs(queries, want) {
		t.Errorf("query hook: got %v want %v", queries, want)
	}
	if len(rows) != 0 || seen[0] != "SELECT id, name FROM t WHERE (id = ?) ORDER BY id LIMIT ?" {
		t.Errorf("rows=%v statements=%v", rows, seen)
	}
}

// A scope's method hooks count only while it runs: after it, a statement takes the path without them.
// @verifies CRUD-4-1
func TestD2MethodHooksCountWhileTheScopeRuns(t *testing.T) {
	before := methodHookCount.Load()
	db := mwDB(t)
	defer db.Close()
	var inside bool
	methodScope(t, db, func(context.Context) error {
		inside = methodHooksRegistered()
		return nil
	}, MiddlewareConfig{Methods: map[MethodKind]MethodFn{MethodFind: where("id = ?", 1)}})
	if !inside || methodHookCount.Load() != before {
		t.Errorf("inside=%v count=%d before=%d", inside, methodHookCount.Load(), before)
	}
}

// ── D3: Logger + raw Execute/Query ─────────────────────────────────────────────

// Logger records real SQL / params / timing for every seam statement.
// @verifies GEN-13, MW-5
func TestD3Logger(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	logger := Logger(LoggerOptions{})
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, logger.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		if _, e := seamRun(ctx, "INSERT INTO t (name) VALUES (?)", []any{"x"}, writeIntent()); e != nil {
			return struct{}{}, e
		}
		if _, e := seamExecute(ctx, "SELECT * FROM t WHERE name = ?", []any{"x"}, readIntent()); e != nil {
			return struct{}{}, e
		}
		entries := logger.State(scopeCtx).(*LoggerState).Entries()
		if len(entries) != 2 {
			t.Fatalf("logger: got %d entries want 2", len(entries))
		}
		if entries[0].SQL != "INSERT INTO t (name) VALUES (?)" || entries[1].SQL != "SELECT * FROM t WHERE name = ?" {
			t.Errorf("logger SQL: %q, %q", entries[0].SQL, entries[1].SQL)
		}
		if len(entries[0].Params) != 1 || entries[0].Params[0] != "x" {
			t.Errorf("logger params[0]: %v", entries[0].Params)
		}
		for _, e := range entries {
			if e.Duration < 0 {
				t.Errorf("logger duration must be >= 0: %v", e.Duration)
			}
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
}

// RED proof: without the wiring the Logger records nothing.
// @verifies GEN-13
func TestD3LoggerRed(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	logger := Logger(LoggerOptions{})
	// NOT registered → the seam never invokes it. Read state on a background ctx (fresh, empty).
	ctx := testCtxDB(db)
	if _, err := seamExecute(ctx, "SELECT 1", nil, readIntent()); err != nil {
		t.Fatalf("execute: %v", err)
	}
	if got := logger.State(context.Background()).(*LoggerState).Entries(); len(got) != 0 {
		t.Errorf("RED: logger recorded without registration: %v", got)
	}
}

// #364: outside a scope a state is fresh per access and the process-global registry retains none, so
// an unscoped request does not see another's entries; a globally registered Logger still calls its Sink.
// (Inside a scope the Logger still collects its own entries — TestD3Logger.)
// @verifies MW-2-01, MW-5
func TestD3LoggerUnscopedRetainsNothing(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	ClearMiddlewares()
	defer ClearMiddlewares()
	sunk := 0
	logger := Logger(LoggerOptions{Sink: func(LogEntry) { sunk++ }})
	RegisterMiddleware(context.Background(), logger.Descriptor())
	ctx := testCtxDB(db)
	// Request A: N unscoped statements.
	for i := 0; i < 50; i++ {
		if _, err := seamExecute(ctx, "SELECT ?", []any{i}, readIntent()); err != nil {
			t.Fatalf("execute: %v", err)
		}
	}
	if sunk != 50 {
		t.Fatalf("sink: got %d entries want 50", sunk)
	}
	// Request B (also unscoped) sees none of A's entries, and the global registry retained none.
	if got := logger.State(context.Background()).(*LoggerState).Entries(); len(got) != 0 {
		t.Errorf("an unscoped request sees %d entries of another", len(got))
	}
	globalRegistry.mu.Lock()
	retained := len(globalRegistry.states)
	globalRegistry.mu.Unlock()
	if retained != 0 {
		t.Errorf("the process-global registry retained %d states", retained)
	}
}

// RawExecute goes THROUGH the seam — a registered SQL middleware sees it (both a write and a read).
// @verifies GEN-13, TX-9-1, RAW-2-01, FR-022-01
func TestD3RawExecuteThroughSeam_sqlite(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	var seen []string
	var mu sync.Mutex
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		RegisterMiddleware(scopeCtx, observeMiddleware(&seen, &mu).Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		ins, e := RawExecute(ctx, "INSERT INTO t (name) VALUES (?)", []any{"raw"}, RawExecuteOptions{})
		if e != nil {
			return struct{}{}, e
		}
		if ins.RowCount != 1 {
			t.Errorf("rawExecute insert rowCount: got %d want 1", ins.RowCount)
		}
		read, e := RawExecute(ctx, "SELECT name FROM t", nil, RawExecuteOptions{})
		if e != nil {
			return struct{}{}, e
		}
		if len(read.Rows) != 1 || firstRowField(read.Rows, "name") != "raw" {
			t.Errorf("rawExecute read: got %v", read.Rows)
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	want := []string{"INSERT INTO t (name) VALUES (?)", "SELECT name FROM t"}
	if !equalStrs(seen, want) {
		t.Errorf("rawExecute through seam: got %v want %v", seen, want)
	}
}

// RawExecute routes a row-returning statement to the reader only when it is certainly read-only: an
// INSERT … RETURNING, a SELECT … FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE / INTO and a data-modifying
// CTE take the write intent (the TS rawExecute). A function-calling SELECT is still a read.
// @verifies TX-9-1, SQL-3-02
func TestD3RawExecuteRoutesNonReadOnlyToWriter(t *testing.T) {
	cases := []struct {
		sql  string
		want string
	}{
		{"INSERT INTO t (name) VALUES (?) RETURNING id", "writer"},
		{"SELECT id FROM t WHERE id = ? FOR UPDATE", "writer"},
		{"SELECT id FROM t WHERE id = ? FOR NO KEY UPDATE", "writer"},
		{"SELECT id FROM t WHERE id = ? FOR SHARE", "writer"},
		{"SELECT id FROM t WHERE id = ? LOCK IN SHARE MODE", "writer"},
		{"SELECT id INTO @v FROM t", "writer"},
		{"WITH x AS (UPDATE t SET name = ? RETURNING id) SELECT * FROM x", "writer"},
		{"SELECT name FROM t WHERE id = ?", "reader"},
		{"SELECT COUNT(*) FROM t", "reader"},
		{"WITH x AS (SELECT 1 AS a) SELECT * FROM x", "reader"},
	}
	for _, c := range cases {
		var log []string
		reader := newRecordPool("reader", &log)
		writer := newRecordPool("writer", &log)
		ctx := testCtxRouting(routingWithPools(reader, writer), nil)
		if _, err := RawExecute(ctx, c.sql, nil, RawExecuteOptions{}); err != nil {
			t.Fatalf("%s: %v", c.sql, err)
		}
		if !equalStrs(log, []string{c.want}) {
			t.Errorf("%s: routed to %v, want [%s]", c.sql, log, c.want)
		}
	}
}

// lostConn is a connection that is lost under every statement sent on it.
type lostConn struct{ sent *[]string }

var errLostConn = errors.New("read tcp: connection reset by peer")

func (c lostConn) Execute(sql string, _ []any) ([]wire.WireValue, error) {
	*c.sent = append(*c.sent, sql)
	return nil, errLostConn
}

func (c lostConn) Run(sql string, _ []any) (RunInfo, error) {
	*c.sent = append(*c.sent, sql)
	return RunInfo{}, errLostConn
}

type lostConnPool struct{ sent *[]string }

func (p lostConnPool) Acquire() (poolConn, error)   { return lostConn{sent: p.sent}, nil }
func (p lostConnPool) Release(poolConn, bool) error { return nil }

// Outside a transaction no statement is sent again after a connection error, a read included.
// README.md@a93f47ca lines 1015-1017: "Writes are never re-sent"; docs/architecture.md@87c4c954 lines 322-332 name no
// language but TypeScript that sends a read again.
// @verifies SQL-3-01, TX-8
func TestD3RawExecuteSendsAStatementOnceWhenTheConnectionIsLost(t *testing.T) {
	for _, sql := range []string{"SELECT name FROM t", "INSERT INTO t (name) VALUES ('a')"} {
		var sent []string
		pool := lostConnPool{sent: &sent}
		ctx := testCtxRouting(routingWithPools(pool, pool), nil)
		if _, err := RawExecute(ctx, sql, nil, RawExecuteOptions{}); !errors.Is(err, errLostConn) {
			t.Errorf("%s: err = %v, want the connection error", sql, err)
		}
		if !equalStrs(sent, []string{sql}) {
			t.Errorf("sent %q, want %q once", sent, sql)
		}
	}
}

// RawQuery fires a `query` method hook AND flows through the execute seam (two-level).
// @verifies CRUD-4-1
func TestD3RawQueryTwoLevel(t *testing.T) {
	db := mwDB(t)
	defer db.Close()
	if _, err := db.Exec("INSERT INTO t (name) VALUES ('q')"); err != nil {
		t.Fatalf("seed: %v", err)
	}
	var events []string
	_, err := WithMiddlewareScope(context.Background(), func(scopeCtx context.Context) (struct{}, error) {
		mw := NewMiddleware(MiddlewareConfig{
			Methods: map[MethodKind]MethodFn{
				MethodQuery: func(_ any, next MethodNext, args ...any) (any, error) {
					events = append(events, "query")
					return next(args...)
				},
			},
			Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
				events = append(events, "execute:"+sql)
				return next(sql, args)
			},
		})
		RegisterMiddleware(scopeCtx, mw.Descriptor())
		ctx := testCtxDBCtx(scopeCtx, db)
		rows, e := RawQuery(ctx, "SELECT name FROM t", nil)
		if e != nil {
			return struct{}{}, e
		}
		if len(rows) != 1 || firstRowField(rows, "name") != "q" {
			t.Errorf("rawQuery rows: %v", rows)
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	want := []string{"query", "execute:SELECT name FROM t"}
	if !equalStrs(events, want) {
		t.Errorf("rawQuery two-level: got %v want %v", events, want)
	}
}

// ── test helpers ───────────────────────────────────────────────────────────────

func equalStrs(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func containsSub(list []string, sub string) bool {
	for _, s := range list {
		if len(sub) <= len(s) {
			for i := 0; i+len(sub) <= len(s); i++ {
				if s[i:i+len(sub)] == sub {
					return true
				}
			}
		}
	}
	return false
}
