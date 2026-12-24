package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

// openBoundT opens a fresh in-memory sqlite (one pooled connection so schema + tx + reads share the same
// DB), creates table t, and binds a context to it.
func openBoundT(t *testing.T) (*sql.DB, context.Context) {
	t.Helper()
	db := mustMemory(t)
	db.SetMaxOpenConns(1)
	if _, err := db.Exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"); err != nil {
		t.Fatal(err)
	}
	return db, BindLeafTransport(ContextForDB(db), "sqlite")
}

func insT(ctx context.Context, id int64, v string) error {
	_, err := Exec(ctx, nil, "INSERT INTO t (id, v) VALUES (?, ?)", id, v)
	return err
}

// committed runs body in one transaction, which commits when body gives no failure.
func committed(t *testing.T, ctx context.Context, body func(tx context.Context) error) {
	t.Helper()
	if err := WithAmbientTransaction(ctx, body); err != nil {
		t.Fatalf("transaction: %v", err)
	}
}

// inTx is [committed] for a body that reports its failures itself.
func inTx(t *testing.T, ctx context.Context, body func(tx context.Context)) {
	t.Helper()
	committed(t, ctx, func(tx context.Context) error { body(tx); return nil })
}

// texts reads the one text column of every row.
func texts(ctx context.Context, opts *Options, sql string, args ...any) (out []string, err error) {
	for row, err := range Query(ctx, opts, sql, []string{"v"}, args...) {
		if err != nil {
			return nil, err
		}
		v, err := Text(row, 0, "T", "v")
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func wantT(t *testing.T, ctx context.Context, want ...string) {
	t.Helper()
	if got, err := texts(ctx, nil, "SELECT v FROM t ORDER BY id"); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("rows = %q %v, want %q", got, err, want)
	}
}

func TestWithAmbientTransactionCommitsOnOkRollsBackOnErr(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	committed(t, ctx, func(tx context.Context) error { return errors.Join(insT(tx, 1, "a"), insT(tx, 2, "b")) })
	wantT(t, ctx, "a", "b")
	boom := errors.New("mid-tx failure")
	if err := WithAmbientTransaction(ctx, func(tx context.Context) error { return errors.Join(insT(tx, 3, "c"), boom) }); !errors.Is(err, boom) {
		t.Fatalf("a rolled-back transaction must give the error of its body, got %v", err)
	}
	wantT(t, ctx, "a", "b")
}

// The transaction binds only the context it hands its body: a write with the caller's is outside the transaction,
// during it and after it, and is refused.
func TestWithAmbientTransactionLeavesTheCallerContextUnchanged(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	committed(t, ctx, func(tx context.Context) error {
		if err := insT(ctx, 2, "b"); !isKind(err, "write_outside_transaction") {
			t.Errorf("the caller's context during the transaction: %v", err)
		}
		return insT(tx, 1, "a")
	})
	if err := insT(ctx, 3, "c"); !isKind(err, "write_outside_transaction") {
		t.Errorf("the caller's context after the transaction: %v", err)
	}
	wantT(t, ctx, "a")
}

// #346 — an int64 binds exactly: as a float64 an id above 2^53 is rounded to its neighbour, and the statement reads
// or writes a DIFFERENT row.
func TestInt64ArgumentAbove2Pow53IsExact(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	const neighbour, target int64 = 9007199254740992, 9007199254740993 // 2^53 and 2^53+1
	committed(t, ctx, func(tx context.Context) error {
		return errors.Join(insT(tx, neighbour, "neighbour"), insT(tx, target, "target"))
	})
	for sql, arg := range map[string]any{
		"SELECT v FROM t WHERE id = ?":                                 target,
		"SELECT v FROM t WHERE id IN (SELECT value FROM json_each(?))": []int64{target},
	} {
		if got, err := texts(ctx, nil, sql, arg); err != nil || !reflect.DeepEqual(got, []string{"target"}) {
			t.Errorf("%s: %q %v", sql, got, err)
		}
	}
	committed(t, ctx, func(tx context.Context) error {
		_, err := Exec(tx, nil, "UPDATE t SET v = ? WHERE id = ?", "updated", target)
		return err
	})
	wantT(t, ctx, "neighbour", "updated")
}

// #207 — a statement's INTENT picks the pool, not whether it gives rows: `INSERT … RETURNING` goes to the WRITER. The
// conformance setups have one pool for both, so the pair is split here.
func TestAWriteThatGivesRowsGoesToTheWriter(t *testing.T) {
	var log []string
	ctx := BindLeafTransport(ContextForRouting(routingWithPools(newRecordPool("reader", &log), newRecordPool("writer", &log),
		NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)})), nil), "sqlite")
	drain := func(ctx context.Context, opts *Options, sql string) error {
		for _, err := range Query(ctx, opts, sql, []string{"id"}) {
			if err != nil {
				return err
			}
		}
		return nil
	}
	if err := drain(ctx, nil, "SELECT id FROM users"); err != nil {
		t.Fatal(err)
	}
	committed(t, ctx, func(tx context.Context) error {
		return drain(tx, &Options{Write: true}, "INSERT INTO users (name) VALUES (?) RETURNING id")
	})
	committed(t, ctx, func(tx context.Context) error {
		_, err := Exec(tx, nil, "INSERT INTO users (name) VALUES (?)")
		return err
	})
	if !reflect.DeepEqual(log, []string{"reader", "writer", "writer"}) {
		t.Fatalf("pools = %v, want [reader writer writer]", log)
	}
}

// #215 — a transaction opens on the WRITER of the bound context's own routing, is the only connection its body takes,
// goes through the middleware, and arms writer-sticky for its request alone.
func TestWithAmbientTransactionOpensOnTheWriterAndIsSeamVisible(t *testing.T) {
	var pools, seen []string
	var mu sync.Mutex
	clock := int64(1_000_000)
	routing := routingWithPools(newRecordPool("reader", &pools), newRecordPool("writer", &pools), NewWriterStickyClock(StickyOptions{
		UseWriterAfterTransaction: boolPtr(true), WriterStickyDuration: intPtr(5000), Now: func() int64 { return clock },
	}))
	read := func(ctx context.Context) error {
		for _, err := range Query(ctx, nil, "SELECT id FROM users", []string{"id"}) {
			if err != nil {
				return err
			}
		}
		return nil
	}
	if _, err := WithMiddlewareScope(context.Background(), func(scope context.Context) (struct{}, error) {
		RegisterMiddleware(scope, observeMiddleware(&seen, &mu).Descriptor())
		ctx := BindLeafTransport(ContextForRoutingCtx(scope, routing), "sqlite")
		if err := read(ctx); err != nil {
			return struct{}{}, err
		}
		if err := WithAmbientTransaction(ctx, func(tx context.Context) error {
			if err := read(tx); err != nil {
				return err
			}
			_, err := Exec(tx, nil, "INSERT INTO users (name) VALUES (?)")
			return err
		}); err != nil {
			return struct{}{}, err
		}
		clock += 100
		// The same request reads its own writes; another one over the same routing did not write.
		return struct{}{}, errors.Join(read(ctx), read(BindLeafTransport(ContextForRoutingCtx(scope, routing), "sqlite")))
	}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pools, []string{"reader", "writer", "writer", "reader"}) {
		t.Errorf("pools = %v, want [reader writer writer reader]", pools)
	}
	const sel = "SELECT id FROM users"
	if want := []string{sel, "BEGIN", sel, "INSERT INTO users (name) VALUES (?)", "COMMIT", sel, sel}; !reflect.DeepEqual(seen, want) {
		t.Errorf("middleware saw %v, want %v", seen, want)
	}
}

// ── #217 named-DB: the statement's own connection reaches the router, or is LOUD ─────────────────

// countingPool records its label on every Acquire, so a test can tell HOW MANY connections a transaction took and
// from which database.
type countingPool struct {
	inner *SQLDBPool
	label string
	log   *[]string
}

func (p *countingPool) Acquire() (PooledConn, error) {
	*p.log = append(*p.log, p.label)
	return p.inner.Acquire()
}

func (p *countingPool) Release(conn PooledConn, destroy bool) error {
	return p.inner.Release(conn, destroy)
}

// namedDBPools registers two databases, `default` (A) and `B`. Each has a table the other lacks, so a statement on the
// WRONG connection sees no table at all. They are files with room for two connections: with one, a second checkout
// would hang and not be counted.
func namedDBPools(t *testing.T) (*ExecutionContext, *[]string) {
	t.Helper()
	log := &[]string{}
	pool := func(label string, seed ...string) ReaderWriterPools {
		db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "db.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = db.Close() })
		db.SetMaxOpenConns(2)
		for _, s := range seed {
			if _, err := db.Exec(s); err != nil {
				t.Fatalf("seed %q: %v", s, err)
			}
		}
		return SinglePoolPair(&countingPool{inner: NewSQLDBPool(db, defaultConnectTimeoutMillis), label: label, log: log})
	}
	return ContextForRouting(RoutingConfig{
		Registry: NewConnectionRegistry(map[string]ReaderWriterPools{
			DefaultConnection: pool("A", "CREATE TABLE only_in_a (v TEXT)", "INSERT INTO only_in_a VALUES ('a')"),
			"B":               pool("B", "CREATE TABLE only_in_b (v TEXT)", "INSERT INTO only_in_b VALUES ('Ada'),('Bob')"),
		}),
		Sticky: NewWriterStickyClock(StickyOptions{UseWriterAfterTransaction: boolPtr(false)}),
	}, nil), log
}

const inA, inB = "SELECT v FROM only_in_a", "SELECT v FROM only_in_b ORDER BY v"

// named runs a statement on the database `db` names ("" is the default one); `want` is a part of its failure.
func named(t *testing.T, ctx context.Context, db, sql, want string) {
	t.Helper()
	got, err := texts(ctx, &Options{DB: db}, sql)
	switch {
	case want == "" && (err != nil || len(got) == 0):
		t.Errorf("db %q, %s: %q %v, want its rows", db, sql, got, err)
	case want != "" && (err == nil || !strings.Contains(err.Error(), want)):
		t.Errorf("db %q, %s: %q %v, want %q", db, sql, got, err, want)
	}
}

func TestNamedDBRoutesTheStatement(t *testing.T) {
	exec, _ := namedDBPools(t)
	ctx := BindLeafTransport(exec, "sqlite")
	named(t, ctx, "B", inB, "")
	named(t, ctx, "", inB, "only_in_b")
	named(t, ctx, "ghost", inB, "no connection registered under name 'ghost'")
}

// A transaction is ONE connection on ONE database: a statement that names another is LOUD, and one that names none, or
// the transaction's own, runs.
func TestNamedDBInsideATransactionMustAgree(t *testing.T) {
	exec, log := namedDBPools(t)
	committed(t, BindLeafTransport(exec, "sqlite"), func(tx context.Context) error {
		named(t, tx, "", inA, "")
		named(t, tx, "B", inB, "transaction opened on 'default'")
		named(t, tx, "ghost", inB, "names connection 'ghost'")
		return nil
	})
	committed(t, BindLeafTransport(exec.WithConnectionName("B"), "sqlite"), func(tx context.Context) error {
		named(t, tx, "B", inB, "")
		named(t, tx, "", inB, "")
		named(t, tx, "default", inA, "transaction opened on 'B'")
		return nil
	})
	if !reflect.DeepEqual(*log, []string{"A", "B"}) {
		t.Errorf("connections taken = %v, want [A B]: one per transaction", *log)
	}
}

// A context with one database and no registry refuses a name, inside a transaction and outside it.
func TestNamedDBWithoutARegistryIsLoud(t *testing.T) {
	db, ctx := openBoundT(t)
	defer db.Close()
	committed(t, ctx, func(tx context.Context) error { return insT(tx, 1, "a") })
	named(t, ctx, "analytics", "SELECT v FROM t", "names connection 'analytics'")
	committed(t, ctx, func(tx context.Context) error {
		named(t, tx, "analytics", "SELECT v FROM t", "names connection 'analytics'")
		named(t, tx, "", "SELECT v FROM t", "")
		return nil
	})
}

// The contexts derived from a transaction's keep the name of its database along with its connection.
func TestNamedDBAgreementSurvivesTheReadOnlyAndWriterDerivations(t *testing.T) {
	exec, log := namedDBPools(t)
	if _, err := WithTransaction(exec.WithConnectionName("B"), func(tx *ExecutionContext) (struct{}, error) {
		for what, derived := range map[string]*ExecutionContext{
			"the transaction's": tx, "WithReadOnly": tx.WithReadOnly(), "WithWriter": tx.WithWriter(), "both": tx.WithReadOnly().WithWriter(),
		} {
			t.Log(what)
			ctx := BindLeafTransport(derived, "sqlite")
			named(t, ctx, "B", inB, "")
			named(t, ctx, "", inB, "")
			named(t, ctx, DefaultConnection, inA, "transaction opened on 'B'")
		}
		return struct{}{}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(*log, []string{"B"}) {
		t.Errorf("connections taken = %v, want [B]", *log)
	}
}

// @verifies FR-803
func TestCheckFindHardLimit(t *testing.T) {
	if err := CheckFindHardLimit(100, 100, "benchmark_users"); err != nil {
		t.Fatalf("count == limit must pass, got %v", err)
	}
	var limit *LimitExceededError
	if err := CheckFindHardLimit(100, 101, "benchmark_users"); !errors.As(err, &limit) {
		t.Fatalf("got %v", err)
	}
	if limit.Context != LimitContextFind || limit.Model != "benchmark_users" || limit.Limit != 100 || limit.Count != 101 {
		t.Errorf("fields: %+v", limit)
	}
	if want := "Query limit exceeded: find() on benchmark_users returned more than 100 records, but limit is 100. " +
		"This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher limit or use pagination."; limit.Error() != want {
		t.Errorf("message:\n got: %s\nwant: %s", limit.Error(), want)
	}
}

// The PG array cast of a list whose column type the statement does not declare.
func TestResolvePgArrayCasts(t *testing.T) {
	for _, c := range []struct {
		list any
		want string
	}{
		{[]any{}, ""},
		{[]int64{1, 3000000000}, "::bigint[]"},
		{[]any{int64(1), nil}, "::bigint[]"},
		{[]float64{5, 6}, "::bigint[]"},
		{[]float64{5, 1.5}, "::numeric[]"},
		{[]float64{1.5, 5}, "::numeric[]"},
		{[]float64{1e19}, "::numeric[]"},
		{[]string{"a"}, "::text[]"},
		{[]bool{true}, "::boolean[]"},
		{[]any{nil, int64(1)}, "::text[]"},
	} {
		args := []any{int64(1), c.list}
		if _, err := bindArgs(args, "postgres"); err != nil {
			t.Fatal(err)
		}
		if got, want := resolvePgArrayCasts("a = ? AND x = ANY(?::"+pgArrayCastToken+")", args), "a = ? AND x = ANY(?"+c.want+")"; got != want {
			t.Errorf("%v: got %s, want %s", c.list, got, want)
		}
	}
}
