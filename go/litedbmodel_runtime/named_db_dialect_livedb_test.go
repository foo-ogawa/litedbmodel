package litedbmodel_runtime

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// The statements of a database run in its own dialect: with a PostgreSQL default database and a SQLite one
// named "lite", a read and a write in a transaction on "lite" are rendered for SQLite (`?`, a list bound as
// one JSON text), and a read of the default one for PostgreSQL (`$1`, a list bound as an array).
// @verifies GEN-6, FR-037-01
func TestStatementsOfANamedDatabaseUseItsDialectLive_sqlite(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	file := filepath.Join(t.TempDir(), "lite.sqlite")
	built, err := BuildRoutingConfig([]ConnectionSetup{
		{Config: toConnectionConfig(pgConfOf(t)), PoolFactory: PgPoolFactory()},
		{Name: "lite", Config: ConnectionConfig{Driver: "sqlite", Database: file}, PoolFactory: sqlitePoolFactory},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = built.Close() }()
	// The dialect of each database, as the DBModel configuration of these two names it.
	built.Routing.dialects = map[string]string{defaultConnection: "postgres", "lite": "sqlite"}
	ctx := BindLeafTransport(testCtxRoutingCtx(context.Background(), built.Routing), "postgres")

	opts := func(db string) *wire.WireRow {
		name := wire.WireNull()
		if db != "" {
			name = wire.WireStr(db)
		}
		row := wire.WireRowOfFields([]wire.WireField{
			{Key: "db", Val: name}, {Key: "parts", Val: wire.WireNull()}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: wire.WireNull()},
		})
		return &row
	}
	lite := "lite"
	ids := wire.WireListOf([]wire.WireValue{wire.WireInt(1), wire.WireInt(2)})

	if _, err := RunSQL(ctx, "CREATE TABLE named_dialect (id INTEGER PRIMARY KEY, name TEXT)", nil, &lite); err != nil {
		t.Fatalf("create on lite: %v", err)
	}
	_, err = RunInTransaction(ctx, func(txCtx context.Context) (int64, error) {
		return writeSQL(txCtx, "INSERT INTO named_dialect (id, name) SELECT value, 'n' || value FROM json_each(?)",
			[]wire.WireValue{ids}, "", "", 0, 0, opts("lite"))
	}, &lite, nil)
	if err != nil {
		t.Fatalf("write on lite in a transaction: %v", err)
	}
	rows, err := executeSQL(ctx, "SELECT id, name FROM named_dialect WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
		[]wire.WireValue{ids}, "", "", 0, 0, opts("lite"))
	if err != nil {
		t.Fatalf("read on lite: %v", err)
	}
	if len(rows) != 2 || rowStr(t, rows[1], "name") != "n2" {
		t.Fatalf("read on lite = %v, want the 2 rows written", rows)
	}

	got, err := executeSQL(ctx, "SELECT n FROM unnest(?::bigint[]) AS n WHERE n = ?",
		[]wire.WireValue{ids, wire.WireInt(2)}, "", "", 0, 0, opts(""))
	if err != nil {
		t.Fatalf("read on the default database: %v", err)
	}
	if len(got) != 1 || rowInt(t, got[0], "n") != 2 {
		t.Fatalf("read on the default database = %v, want n = 2", got)
	}
}

// Two databases of different drivers configured through DBModel — a PostgreSQL default one (SetConfig) and a
// MySQL one (CreateDBBase) — each take a write in a transaction and a read, rendered for their own dialect
// (`$1` on PostgreSQL, `?` on MySQL).
// @verifies GEN-6, MDB-1-01, FR-037-01
func TestDBModelRunsTheStatementsOfEachDatabaseInItsDialectLive_mysql(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433, MySQL:3307)")
	}
	resetDBModel(t)
	if err := DBModel.SetConfig(pgConfOf(t), DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	my, err := DBModel.CreateDBBase(mysqlConfOf(t), DBConfigOptions{Connection: "my"})
	if err != nil {
		t.Fatalf("a database of another driver than the default one: %v", err)
	}
	opts := func(db string) *wire.WireRow {
		name := wire.WireNull()
		if db != "" {
			name = wire.WireStr(db)
		}
		row := wire.WireRowOfFields([]wire.WireField{
			{Key: "db", Val: name}, {Key: "parts", Val: wire.WireNull()}, {Key: "guard", Val: wire.WireNull()}, {Key: "cast", Val: wire.WireNull()},
		})
		return &row
	}
	const table = "go_dbmodel_dialect"
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		for _, db := range []string{"", "my"} {
			var name *string
			transaction := DBModel.Transaction
			if db != "" {
				name = &db
				transaction = func(ctx context.Context, fn func(txCtx context.Context) error, _ ...TransactionOptions) error {
					return my.Transaction(ctx, fn)
				}
			}
			for _, ddl := range []string{"DROP TABLE IF EXISTS " + table, "CREATE TABLE " + table + " (id INTEGER PRIMARY KEY, name VARCHAR(20))"} {
				if _, e := RunSQL(ctx, ddl, nil, name); e != nil {
					return fmt.Errorf("%q on %q: %w", ddl, db, e)
				}
			}
			if e := transaction(ctx, func(txCtx context.Context) error {
				_, e := writeSQL(txCtx, "INSERT INTO "+table+" (id, name) VALUES (?, ?)",
					[]wire.WireValue{wire.WireInt(1), wire.WireStr("row of " + db)}, "", "", 0, 0, opts(db))
				return e
			}); e != nil {
				return fmt.Errorf("write on %q: %w", db, e)
			}
			rows, e := executeSQL(ctx, "SELECT name FROM "+table+" WHERE id = ?", []wire.WireValue{wire.WireInt(1)}, "", "", 0, 0, opts(db))
			if e != nil {
				return fmt.Errorf("read on %q: %w", db, e)
			}
			if len(rows) != 1 || rowStr(t, rows[0], "name") != "row of "+db {
				t.Errorf("read on %q = %v, want the row written there", db, rows)
			}
			if _, e := RunSQL(ctx, "DROP TABLE "+table, nil, name); e != nil {
				return fmt.Errorf("drop on %q: %w", db, e)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
