package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

// A declared write runs only in a transaction of the connection its context runs on.

const (
	outsideTransaction = SqlFailureKind("write_outside_transaction")
	inReadOnlyScope    = SqlFailureKind("write_in_read_only_context")
)

func isKind(err error, kind SqlFailureKind) bool {
	f := SqlFailureOf(fmt.Errorf("wrapped: %w", err))
	return err != nil && f != nil && f.Kind == kind
}

const guardTable = "scp_go_write_guard"

var guardCols = []string{"id", "name"}

// returning is the end of a write that yields rows; MySQL reads them back by the key the comment names.
func returning(dialect string) string {
	if dialect == "mysql" {
		return " RETURNING id, name /*scp:pk=id;ai=*/"
	}
	return " RETURNING id, name"
}

// declaredWrites is every entry a declared write has, and every kind of write. None changes the rows of [seedGuard]
// when it is refused.
func declaredWrites(dialect string) map[string]func(ctx context.Context, exec *ExecutionContext) error {
	insert := "INSERT INTO " + guardTable + " (id, name) VALUES (?, ?)"
	upsert := " ON CONFLICT (id) DO UPDATE SET name = excluded.name"
	if dialect == "mysql" {
		upsert = " ON DUPLICATE KEY UPDATE name = VALUES(name)"
	}
	exec := func(sql string, args ...any) func(context.Context, *ExecutionContext) error {
		return func(ctx context.Context, _ *ExecutionContext) error {
			_, err := Exec(ctx, nil, sql, args...)
			return err
		}
	}
	leaf := func(returning bool, sql string) func(context.Context, *ExecutionContext) error {
		return func(ctx context.Context, _ *ExecutionContext) error {
			_, err := ExecuteSQL(ctx, leafPayload(optsPort(wire.WireNull(), writeModeRow(returning), wire.WireNull(), wire.WireNull()),
				port("params", wire.WireListOf([]wire.WireValue{wire.WireInt(9), wire.WireStr("new")})), port("sql", wire.WireStr(sql))))
			return err
		}
	}
	return map[string]func(context.Context, *ExecutionContext) error{
		"create":      exec(insert, int64(9), "new"),
		"update":      exec("UPDATE "+guardTable+" SET name = ? WHERE id = ?", "new", int64(1)),
		"delete":      exec("DELETE FROM "+guardTable+" WHERE id = ?", int64(1)),
		"upsert":      exec(insert+upsert, int64(1), "new"),
		"create many": exec(insert+", (?, ?)", int64(8), "new", int64(9), "new"),
		"create returning": func(ctx context.Context, _ *ExecutionContext) error {
			_, err := QueryOne(ctx, &Options{Write: true}, insert+returning(dialect), guardCols, int64(9), "new")
			return err
		},
		"update returning at most one": func(ctx context.Context, _ *ExecutionContext) error {
			_, err := QueryRow(ctx, &Options{Write: true}, "UPDATE "+guardTable+" SET name = ? WHERE id = ?"+returning(dialect), guardCols, "new", int64(1))
			return err
		},
		"delete returning a list": func(ctx context.Context, _ *ExecutionContext) error {
			for _, err := range Query(ctx, &Options{Write: true}, "DELETE FROM "+guardTable+" WHERE id = ?"+returning(dialect), guardCols, int64(1)) {
				if err != nil {
					return err
				}
			}
			return nil
		},
		"the wire plane":           leaf(false, insert),
		"the wire plane returning": leaf(true, insert+returning(dialect)),
		"RunGuarded": func(_ context.Context, exec *ExecutionContext) error {
			_, err := RunGuarded(exec, renderPlaceholders(insert, dialect), []any{int64(9), "new"}, "INSERT", guardTable)
			return err
		},
	}
}

// guardDBs is a SQLite file, PostgreSQL and MySQL, each with the two rows of [seedGuard].
func guardDBs(t *testing.T) map[string]*sql.DB {
	t.Helper()
	dbs := map[string]*sql.DB{}
	if txIsoEnabled() {
		dbs = liveDBs(t)
	}
	dbs["sqlite"] = openGuardSqlite(t)
	for dialect, db := range dbs {
		if dialect != "sqlite" {
			setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
		}
		seedGuard(t, db)
	}
	return dbs
}

func openGuardSqlite(t *testing.T) *sql.DB {
	t.Helper()
	db, err := OpenSqlite(filepath.Join(t.TempDir(), "guard.db"), SqliteOptions{MaxOpenConns: 4})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { CloseDBStmtCache(db); _ = db.Close() })
	if _, err := db.Exec("CREATE TABLE " + guardTable + " (id INTEGER PRIMARY KEY, name TEXT)"); err != nil {
		t.Fatal(err)
	}
	return db
}

func seedGuard(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, stmt := range []string{"DELETE FROM " + guardTable, "INSERT INTO " + guardTable + " (id, name) VALUES (1, 'a'), (2, 'b')"} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
}

// guardRows is what another connection sees.
func guardRows(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query("SELECT id, name FROM " + guardTable + " ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id int64
		var name string
		if err := rows.Scan(&id, &name); err != nil {
			t.Fatal(err)
		}
		out = append(out, fmt.Sprint(id, name))
	}
	return strings.Join(out, " ")
}

func guardInsert(ctx context.Context, id int64, name string) error {
	_, err := Exec(ctx, nil, "INSERT INTO "+guardTable+" (id, name) VALUES (?, ?)", id, name)
	return err
}

// guardRead is what a statement of ctx sees.
func guardRead(ctx context.Context) (string, error) {
	var out []string
	for row, err := range Query(ctx, nil, "SELECT id, name FROM "+guardTable+" ORDER BY id", guardCols) {
		if err != nil {
			return "", err
		}
		id, _ := row.Int(0, "T", "id")
		name, _ := row.Text(1, "T", "name")
		out = append(out, fmt.Sprint(id, name))
	}
	return strings.Join(out, " "), nil
}

// observed is a context whose middleware keeps the first word of every statement.
func observed() (context.Context, func() []string) {
	goCtx := middlewareScope()
	var mu sync.Mutex
	var seen []string
	keep := func(sql string) { mu.Lock(); defer mu.Unlock(); seen = append(seen, strings.Fields(sql)[0]) }
	RegisterMiddleware(goCtx, &MiddlewareDescriptor{
		SQLRead: func(sql string, args []any, next SeamNext[[]wire.WireValue]) ([]wire.WireValue, error) {
			keep(sql)
			return next(sql, args)
		},
		SQLWrite: func(sql string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
			keep(sql)
			return next(sql, args)
		},
	})
	return goCtx, func() []string { mu.Lock(); defer mu.Unlock(); return slices.Clone(seen) }
}

// @verifies FR-305
func TestWriteOutsideATransactionIsRefused(t *testing.T) {
	for dialect, db := range guardDBs(t) {
		goCtx, seen := observed()
		var acquired []string
		pool := newRecordPool("any", &acquired)
		execs := map[string]*ExecutionContext{
			"primary": ContextForDB(db), "observed": ContextForDBCtx(goCtx, db),
			"routed": ContextForRouting(RoutingConfig{Registry: SingleDefaultRegistry(pool)}, nil),
		}
		for path, exec := range execs {
			for name, write := range declaredWrites(dialect) {
				if err := write(BindLeafTransport(exec, dialect), exec); !isKind(err, outsideTransaction) || !strings.Contains(err.Error(), "call it inside Transaction()") {
					t.Errorf("%s, %s, %s: got %v", dialect, path, name, err)
				}
				for scope, ro := range map[string]*ExecutionContext{"WithReadOnly": exec.WithReadOnly(), "WithWriter": exec.WithWriter()} {
					if err := write(BindLeafTransport(ro, dialect), ro); !isKind(err, inReadOnlyScope) {
						t.Errorf("%s, %s, %s in %s: got %v", dialect, path, name, scope, err)
					}
				}
			}
		}
		if got := guardRows(t, db); got != "1a 2b" {
			t.Errorf("%s: the rows are %s", dialect, got)
		}
		if len(seen()) != 0 || len(acquired) != 0 {
			t.Errorf("%s: a middleware saw %q, and %d connections were taken", dialect, seen(), len(acquired))
		}
	}
}

func TestWriteInATransaction(t *testing.T) {
	undo := errors.New("undo")
	for dialect, db := range guardDBs(t) {
		exec := ContextForDB(db)
		for name, write := range declaredWrites(dialect) {
			var inside string
			_, err := WithTransaction(exec, func(tx *ExecutionContext) (int, error) {
				ctx := BindLeafTransport(tx, dialect)
				if err := write(ctx, tx); err != nil {
					return 0, err
				}
				for scope, ro := range map[string]*ExecutionContext{"WithReadOnly": tx.WithReadOnly(), "WithWriter": tx.WithWriter()} {
					if err := write(BindLeafTransport(ro, dialect), ro); !isKind(err, inReadOnlyScope) {
						t.Errorf("%s, %s in %s: got %v", dialect, name, scope, err)
					}
				}
				var err error
				if inside, err = guardRead(ctx); err != nil {
					return 0, err
				}
				return 0, undo
			})
			if !errors.Is(err, undo) || inside == "1a 2b" {
				t.Errorf("%s, %s: got %v, and saw %s", dialect, name, err, inside)
			}
			if got := guardRows(t, db); got != "1a 2b" {
				t.Fatalf("%s, %s: after the rollback the rows are %s", dialect, name, got)
			}
		}
	}
}

// The transaction of one database is not one of another, and the application's own *sql.Tx is one.
func TestWriteInAnotherTransaction(t *testing.T) {
	undo := errors.New("undo")
	for dialect, db := range guardDBs(t) {
		other := openGuardSqlite(t)
		seedGuard(t, other)
		otherCtx := BindLeafTransport(ContextForDB(other), "sqlite")
		_, err := WithTransaction(ContextForDB(db), func(tx *ExecutionContext) (int, error) {
			if err := guardInsert(BindLeafTransport(tx, dialect), 3, "c"); err != nil {
				return 0, err
			}
			if err := guardInsert(otherCtx, 3, "c"); !isKind(err, outsideTransaction) {
				t.Errorf("%s: a write on the other database: got %v", dialect, err)
			}
			_, err := Exec(BindLeafTransport(tx, dialect), &Options{DB: "other"}, "DELETE FROM "+guardTable)
			if err == nil || isKind(err, outsideTransaction) {
				t.Errorf("%s: a write that names another database: got %v", dialect, err)
			}
			return 0, undo
		})
		if !errors.Is(err, undo) || guardRows(t, db) != "1a 2b" || guardRows(t, other) != "1a 2b" {
			t.Errorf("%s: %v, %s, %s", dialect, err, guardRows(t, db), guardRows(t, other))
		}

		for _, commit := range []bool{false, true} {
			own, err := db.Begin()
			if err != nil {
				t.Fatal(err)
			}
			exec := ContextForDB(own)
			ctx := BindLeafTransport(exec, dialect)
			if err := guardInsert(ctx, 3, "c"); err != nil {
				t.Errorf("%s: a write in the application's transaction: %v", dialect, err)
			}
			if err := guardInsert(BindLeafTransport(exec.WithReadOnly(), dialect), 4, "d"); !isKind(err, inReadOnlyScope) {
				t.Errorf("%s: a read-only scope of it: got %v", dialect, err)
			}
			if _, err := Transaction(exec, dialect, DefaultTransactionOptions(), func(tx *ExecutionContext) (int, error) { return 0, nil }); err == nil {
				t.Errorf("%s: Transaction() in the application's transaction did not fail", dialect)
			}
			want, end := "1a 2b", own.Rollback
			if commit {
				want, end = "1a 2b 3c", own.Commit
			}
			if err := end(); err != nil {
				t.Fatal(err)
			}
			if got := guardRows(t, db); got != want {
				t.Errorf("%s: after its end (commit: %v) the rows are %s", dialect, commit, got)
			}
		}
		seedGuard(t, db)
	}
}

// A context the transaction's function leaves behind stays the context of a transaction that has ended.
func TestWriteAfterTheTransaction(t *testing.T) {
	for dialect, db := range guardDBs(t) {
		var left context.Context
		if _, err := WithTransaction(ContextForDB(db), func(tx *ExecutionContext) (int, error) { left = BindLeafTransport(tx, dialect); return 0, nil }); err != nil {
			t.Fatal(err)
		}
		if err := guardInsert(left, 3, "c"); !isKind(err, "transaction_closed") {
			t.Errorf("%s: got %v", dialect, err)
		}
	}
}

// replicated is a master and a replica that are two databases, whose rows tell them apart.
func replicated(t *testing.T, dialect string, master, replica *sql.DB, sticky StickyOptions) *ExecutionContext {
	t.Helper()
	for name, db := range map[string]*sql.DB{"master": master, "replica": replica} {
		for _, stmt := range []string{"DELETE FROM " + guardTable, "INSERT INTO " + guardTable + " (id, name) VALUES (0, '" + name + "')"} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatal(dialect, name, err)
			}
		}
	}
	registry, err := RegistryFromDefault(ReaderWriterPools{Reader: NewSQLDBPool(replica, defaultConnectTimeoutMillis), Writer: NewSQLDBPool(master, defaultConnectTimeoutMillis)}).Build()
	if err != nil {
		t.Fatal(err)
	}
	return ContextForRouting(RoutingConfig{Registry: registry, Sticky: NewWriterStickyClock(sticky)}, nil)
}

// replicaPairs opens the two databases of each dialect: two files, two schemas, two MySQL databases.
func replicaPairs(t *testing.T) map[string][2]*sql.DB {
	t.Helper()
	pairs := map[string][2]*sql.DB{"sqlite": {openGuardSqlite(t), openGuardSqlite(t)}}
	if !txIsoEnabled() {
		return pairs
	}
	live := liveDBs(t)
	open := map[string]func(name string) (*sql.DB, error){
		"postgres": func(name string) (*sql.DB, error) {
			return OpenPostgres(fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable&search_path=%s", envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
				envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb"), name))
		},
		"mysql": func(name string) (*sql.DB, error) {
			return OpenMysql(fmt.Sprintf("%s:%s@tcp(%s:%s)/%s", envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
				envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), name))
		},
	}
	for dialect, admin := range live {
		create, drop := "CREATE SCHEMA ", "DROP SCHEMA IF EXISTS %s CASCADE"
		if dialect == "mysql" {
			create, drop = "CREATE DATABASE ", "DROP DATABASE IF EXISTS %s"
		}
		var pair [2]*sql.DB
		for i, name := range []string{"scp_go_guard_master", "scp_go_guard_replica"} {
			for _, stmt := range []string{fmt.Sprintf(drop, name), create + name, "CREATE TABLE " + name + "." + guardTable + " (id INT PRIMARY KEY, name VARCHAR(20))"} {
				if _, err := admin.Exec(stmt); err != nil {
					t.Fatalf("%s: %v", stmt, err)
				}
			}
			db, err := open[dialect](name)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { CloseDBStmtCache(db); _ = db.Close(); _, _ = admin.Exec(fmt.Sprintf(drop, name)) })
			pair[i] = db
		}
		pairs[dialect] = pair
	}
	return pairs
}

func TestWritesGoToTheMaster(t *testing.T) {
	for dialect, pair := range replicaPairs(t) {
		master, replica := pair[0], pair[1]
		now := int64(1_000_000) // ms
		exec := replicated(t, dialect, master, replica, StickyOptions{UseWriterAfterTransaction: boolPtr(true), WriterStickyDuration: intPtr(5000), Now: func() int64 { return now }})
		ctx := BindLeafTransport(exec, dialect)
		reads := func(step, want string) {
			t.Helper()
			if got, err := guardRead(ctx); err != nil || got != want {
				t.Errorf("%s, %s: read %q %v, want %q", dialect, step, got, err, want)
			}
		}
		if err := guardInsert(ctx, 1, "outside"); !isKind(err, outsideTransaction) {
			t.Errorf("%s: outside a transaction: got %v", dialect, err)
		}
		reads("before a transaction", "0replica")
		if err := WithAmbientTransaction(ctx, func(tx context.Context) error {
			if err := guardInsert(tx, 1, "a"); err != nil {
				return err
			}
			got, err := guardRead(tx)
			if got != "0master 1a" {
				t.Errorf("%s: in the transaction: read %q %v", dialect, got, err)
			}
			return err
		}); err != nil {
			t.Fatal(dialect, err)
		}
		reads("after the commit", "0master 1a")
		now += 6000
		reads("after the sticky time", "0replica")
		if m, r := guardRows(t, master), guardRows(t, replica); m != "0master 1a" || r != "0replica" {
			t.Errorf("%s: the master has %q, the replica %q", dialect, m, r)
		}
	}
}

// One transaction is one connection with one BEGIN and one end, whatever it runs; what it wrote is seen by itself
// alone until then; and its connection is not left in a transaction, however it ended.
func TestTransactionOfStatements(t *testing.T) {
	undo := errors.New("undo")
	for dialect, db := range guardDBs(t) {
		goCtx, seen := observed()
		db.SetMaxOpenConns(4)
		var acquired []string
		var mu sync.Mutex
		pool := newLivePool("writer", db, &acquired, &mu)
		exec := ContextForRoutingCtx(goCtx, RoutingConfig{Registry: SingleDefaultRegistry(pool)})
		ctx := BindLeafTransport(exec, dialect)
		for _, c := range []struct {
			name string
			body func(ctx context.Context) error
			ends string
			want string
		}{
			{"commit", func(ctx context.Context) error {
				for id := int64(3); id <= 5; id++ {
					if err := guardInsert(ctx, id, "n"); err != nil {
						return err
					}
					if row, err := QueryRow(ctx, nil, "SELECT id, name FROM "+guardTable+" WHERE id = ?", guardCols, id); err != nil || row == nil {
						t.Errorf("%s: its own row %d: %v %v", dialect, id, row, err)
					}
					if got := guardRows(t, db); got != "1a 2b" {
						t.Errorf("%s: another connection sees %s", dialect, got)
					}
				}
				return nil
			}, "BEGIN INSERT SELECT INSERT SELECT INSERT SELECT COMMIT", "1a 2b 3n 4n 5n"},
			{"an error of the function", func(ctx context.Context) error { _ = guardInsert(ctx, 3, "n"); return undo }, "BEGIN INSERT ROLLBACK", "1a 2b"},
			{"a constraint", func(ctx context.Context) error { _ = guardInsert(ctx, 3, "n"); return guardInsert(ctx, 1, "n") }, "BEGIN INSERT INSERT ROLLBACK", "1a 2b"},
			{"the number of rows", func(ctx context.Context) error {
				_ = guardInsert(ctx, 3, "n")
				_, err := QueryOne(ctx, nil, "SELECT id, name FROM "+guardTable, guardCols)
				return err
			}, "BEGIN INSERT SELECT ROLLBACK", "1a 2b"},
			{"a refused write", func(ctx context.Context) error {
				_ = guardInsert(ctx, 3, "n")
				return guardInsert(BindLeafTransport(exec, dialect), 4, "n")
			}, "BEGIN INSERT ROLLBACK", "1a 2b"},
		} {
			seedGuard(t, db)
			before, taken := len(seen()), len(acquired)
			err := WithAmbientTransaction(ctx, c.body)
			if (err == nil) != (c.name == "commit") {
				t.Errorf("%s, %s: got %v", dialect, c.name, err)
			}
			if got := strings.Join(seen()[before:], " "); got != c.ends || len(acquired) != taken+1 {
				t.Errorf("%s, %s: ran %s on %d connections, want %s", dialect, c.name, got, len(acquired)-taken, c.ends)
			}
			if got := guardRows(t, db); got != c.want {
				t.Errorf("%s, %s: the rows are %s, want %s", dialect, c.name, got, c.want)
			}
			wantIdleOutsideATransaction(t, dialect, c.name, db)
		}
	}
}

// A transaction opened inside another one is part of it.
func TestNestedTransactionIsPartOfTheOuterOne(t *testing.T) {
	undo := errors.New("undo")
	for dialect, db := range guardDBs(t) {
		goCtx, seen := observed()
		ctx := BindLeafTransport(ContextForDBCtx(goCtx, db), dialect)
		for _, c := range []struct {
			name         string
			inner, outer error
			ends, want   string
		}{
			{"the outer one is undone", nil, undo, "ROLLBACK", "1a 2b"},
			{"both succeed", nil, nil, "COMMIT", "1a 2b 3n 4n 5n"},
			{"the error of the inner one is passed on", undo, nil, "ROLLBACK", "1a 2b"},
		} {
			seedGuard(t, db)
			before := len(seen())
			err := WithAmbientTransaction(ctx, func(outer context.Context) error {
				if err := guardInsert(outer, 3, "n"); err != nil {
					return err
				}
				if err := WithAmbientTransaction(outer, func(inner context.Context) error {
					if got, err := guardRead(inner); err != nil || got != "1a 2b 3n" {
						t.Errorf("%s, %s: the inner one sees %q %v", dialect, c.name, got, err)
					}
					if err := guardInsert(inner, 4, "n"); err != nil {
						return err
					}
					return c.inner
				}); err != nil {
					return err
				}
				if err := guardInsert(outer, 5, "n"); err != nil {
					return err
				}
				return c.outer
			})
			if want := errors.Join(c.inner, c.outer); (want == nil) != (err == nil) || (want != nil && !errors.Is(err, undo)) {
				t.Errorf("%s, %s: got %v", dialect, c.name, err)
			}
			ran := seen()[before:]
			begins := 0
			for _, word := range ran {
				if word == "BEGIN" {
					begins++
				}
			}
			if begins != 1 || ran[len(ran)-1] != c.ends {
				t.Errorf("%s, %s: ran %q", dialect, c.name, ran)
			}
			if got := guardRows(t, db); got != c.want {
				t.Errorf("%s, %s: the rows are %s, want %s", dialect, c.name, got, c.want)
			}
		}
	}
}

// wantIdleOutsideATransaction asks every connection of the pool for something it does differently in a transaction.
func wantIdleOutsideATransaction(t *testing.T, dialect, after string, db *sql.DB) {
	t.Helper()
	if n := db.Stats().InUse; n != 0 {
		t.Errorf("%s, after %s: %d connections in use", dialect, after, n)
	}
	for range db.Stats().Idle {
		conn, err := db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		run := func(stmt string) error { _, err := conn.ExecContext(context.Background(), stmt); return err }
		var outside bool
		switch dialect {
		case "postgres":
			outside = run("SAVEPOINT s") != nil
		case "mysql":
			outside = run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ") == nil
		default:
			outside = run("BEGIN") == nil && run("ROLLBACK") == nil
		}
		if !outside {
			t.Errorf("%s, after %s: a connection of the pool is in a transaction", dialect, after)
		}
	}
}

// meet waits until the other of two goroutines is here too.
func meet(t *testing.T, both chan struct{}) {
	select {
	case both <- struct{}{}:
	case <-both:
	case <-time.After(10 * time.Second):
		t.Error("the other transaction did not come")
	}
}

// Two transactions at the same time each keep to their own connection, and one that is cancelled leaves nothing.
func TestTransactionsAtTheSameTimeLive(t *testing.T) {
	undo := errors.New("undo")
	for dialect, db := range liveDBs(t) { // SQLite has one writer at a time
		setUpLive(t, db, guardTable, "CREATE TABLE "+guardTable+" (id INT PRIMARY KEY, name VARCHAR(20))")
		seedGuard(t, db)
		db.SetMaxOpenConns(4)
		both := make(chan struct{}) // the two meet here
		run := func(goCtx context.Context, id int64, end error) error {
			ctx := BindLeafTransport(ContextForDBCtx(goCtx, db), dialect)
			return WithAmbientTransaction(ctx, func(tx context.Context) error {
				if err := guardInsert(tx, id, "n"); err != nil {
					return err
				}
				meet(t, both)
				if got, err := guardRead(tx); err != nil || got != fmt.Sprintf("1a 2b %dn", id) {
					t.Errorf("%s: transaction %d sees %q %v", dialect, id, got, err)
				}
				meet(t, both)
				if err := guardInsert(tx, id+10, "n"); err != nil {
					return err
				}
				return end
			})
		}
		var wg sync.WaitGroup
		var kept, undone error
		wg.Go(func() { kept = run(context.Background(), 3, nil) })
		wg.Go(func() { undone = run(context.Background(), 4, undo) })
		wg.Wait()
		if got := guardRows(t, db); kept != nil || !errors.Is(undone, undo) || got != "1a 2b 3n 13n" {
			t.Errorf("%s: %v, %v, %s", dialect, kept, undone, got)
		}

		seedGuard(t, db)
		goCtx, cancel := context.WithCancel(context.Background())
		err := WithAmbientTransaction(BindLeafTransport(ContextForDBCtx(goCtx, db), dialect), func(tx context.Context) error {
			if err := guardInsert(tx, 3, "n"); err != nil {
				return err
			}
			cancel()
			return guardInsert(tx, 4, "n")
		})
		if got := guardRows(t, db); err == nil || got != "1a 2b" {
			t.Errorf("%s: cancelled: %v, %s", dialect, err, got)
		}
		wantIdleOutsideATransaction(t, dialect, "a cancelled transaction", db)
	}
}

// The guard takes nothing from the heap.
func TestWriteGuardAllocatesNothing(t *testing.T) {
	db := openGuardSqlite(t)
	own, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = own.Rollback() }()
	for name, exec := range map[string]*ExecutionContext{"a transaction": ContextForDB(db).WithTxConnection(newDBConnection(db)), "the application's": ContextForDB(own)} {
		if n := testing.AllocsPerRun(100, func() {
			if err := exec.checkWrite("", ""); err != nil {
				t.Fatal(err)
			}
		}); n != 0 {
			t.Errorf("%s: %v allocations", name, n)
		}
	}
}
