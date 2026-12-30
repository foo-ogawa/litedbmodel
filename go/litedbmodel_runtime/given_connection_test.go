package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// A database with the empty table t, configured as the default one, and how the application opens a connection to it
// and asks for its session.
type givenDatabase struct {
	name    string
	config  func(t *testing.T) DBConfig
	open    func(config DBConfig) (*sql.DB, error)
	session string
}

const givenTable = "scp_given_go"

func givenDatabases() []givenDatabase {
	return []givenDatabase{
		{"sqlite", func(t *testing.T) DBConfig {
			return DBConfig{Driver: "sqlite", Database: t.TempDir() + "/given.sqlite"}
		},
			func(c DBConfig) (*sql.DB, error) { return sql.Open("sqlite", c.Database) }, "SELECT 1 AS s"},
		{"postgres", pgConfOf, func(c DBConfig) (*sql.DB, error) {
			return sql.Open("pgx", fmt.Sprintf("postgres://%s:%s@%s:%d/%s?sslmode=disable", c.User, c.Password, c.Host, c.Port, c.Database))
		}, "SELECT pg_backend_pid() AS s"},
		{"mysql", mysqlConfOf, func(c DBConfig) (*sql.DB, error) {
			return sql.Open("mysql", fmt.Sprintf("%s:%s@tcp(%s:%d)/%s?clientFoundRows=true", c.User, c.Password, c.Host, c.Port, c.Database))
		}, "SELECT CONNECTION_ID() AS s"},
	}
}

func onEachGivenDatabase(t *testing.T, run func(t *testing.T, ctx context.Context, d givenDatabase, app *sql.DB)) {
	for _, d := range givenDatabases() {
		t.Run(d.name, func(t *testing.T) {
			if d.name != "sqlite" && os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
				t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433, MySQL:3307)")
			}
			resetDBModel(t)
			config := d.config(t)
			app, err := d.open(config)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			for _, ddl := range []string{"DROP TABLE IF EXISTS " + givenTable, "CREATE TABLE " + givenTable + " (id INTEGER PRIMARY KEY)"} {
				if _, err := app.Exec(ddl); err != nil {
					t.Fatal(err)
				}
			}
			if err := DBModel.SetConfig(config, DBConfigOptions{}); err != nil {
				t.Fatal(err)
			}
			if err := Middleware.Run(context.Background(), func(ctx context.Context) error { run(t, ctx, d, app); return nil }); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func givenRead(t *testing.T, ctx context.Context, column, text string) []int64 {
	t.Helper()
	rows, err := executeSQL(ctx, text, nil, "", "", 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	values := []int64{}
	for _, row := range rows {
		values = append(values, rowInt(t, row, column))
	}
	return values
}

func givenIDs(t *testing.T, ctx context.Context) []int64 {
	t.Helper()
	return givenRead(t, ctx, "id", "SELECT id FROM "+givenTable+" ORDER BY id")
}

func givenWrite(ctx context.Context, id int64) error {
	_, err := writeSQL(ctx, "INSERT INTO "+givenTable+" (id) VALUES (?)", []wire.WireValue{wire.WireInt(id)}, "", "", 0, 0, nil)
	return err
}

func onConnection(conn *AcquiredConnection) TransactionOptions {
	options := DefaultTransactionOptions()
	options.Connection = conn
	options.RetryDurationMs = 0
	return options
}

func wantFailure(t *testing.T, err error, text string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), text) {
		t.Errorf("failure = %v, want one with %q", err, text)
	}
}

// @verifies TX-7, TX-7-2, FR-033-01, FR-033-02
func TestATransactionRunsOnTheConnectionAcquired(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, d givenDatabase, _ *sql.DB) {
		conn, err := DBModel.AcquireConnection(ctx)
		if err != nil {
			t.Fatal(err)
		}
		before := givenRead(t, ctx, "s", d.session)
		var inside []int64
		work := func(tx context.Context) error {
			inside = givenRead(t, tx, "s", d.session)
			return givenWrite(tx, 1)
		}
		if err := DBModel.Transaction(ctx, work, onConnection(conn)); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(inside, before) {
			t.Errorf("the transaction ran on the session %v, want %v", inside, before)
		}
		undo := errors.New("undo")
		if err := DBModel.Transaction(ctx, func(tx context.Context) error { return errors.Join(givenWrite(tx, 2), undo) }, onConnection(conn)); !errors.Is(err, undo) {
			t.Errorf("failure = %v, want that of the function", err)
		}
		if got := givenIDs(t, ctx); !slices.Equal(got, []int64{1}) {
			t.Errorf("rows = %v, want [1]", got)
		}
		conn.Release(nil)
		conn.Release(nil)
		if got := givenRead(t, ctx, "s", d.session); !slices.Equal(got, before) {
			t.Errorf("after its release the request runs on the session %v, want %v", got, before)
		}
		wantFailure(t, DBModel.Transaction(ctx, work, onConnection(conn)), "was released")

		dropped, err := DBModel.AcquireConnection(ctx)
		if err != nil {
			t.Fatal(err)
		}
		dropped.Release(errors.New("broken"))
		if got := givenRead(t, ctx, "s", d.session); d.name != "sqlite" && slices.Equal(got, before) {
			t.Errorf("the connection released with a failure is still used")
		}
	})
}

// @verifies TX-7, FR-033-01, FR-033-02, FR-042-01
func TestATransactionRunsOnAConnectionTheApplicationOpened(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, d givenDatabase, app *sql.DB) {
		own, err := app.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer own.Close()
		conn := ConnectionOf(own)
		var inside []int64
		if err := DBModel.Transaction(ctx, func(tx context.Context) error {
			inside = givenRead(t, tx, "s", d.session)
			return givenWrite(tx, 1)
		}, onConnection(conn)); err != nil {
			t.Fatal(err)
		}
		undo := errors.New("undo")
		if err := DBModel.Transaction(ctx, func(tx context.Context) error { return errors.Join(givenWrite(tx, 2), undo) }, onConnection(conn)); !errors.Is(err, undo) {
			t.Errorf("failure = %v, want that of the function", err)
		}
		var session, rows int64
		if err := own.QueryRowContext(ctx, d.session).Scan(&session); err != nil {
			t.Fatalf("the connection is not the application's any more: %v", err)
		}
		if err := own.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+givenTable).Scan(&rows); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(inside, []int64{session}) || rows != 1 {
			t.Errorf("the transaction ran on the session %v and left %d rows, want %d and 1", inside, rows, session)
		}
		if got := givenIDs(t, ctx); !slices.Equal(got, []int64{1}) {
			t.Errorf("rows = %v, want [1]", got)
		}
	})
}

// @verifies TX-7-1
func TestInsideATransactionTheConnectionIsThatOfTheTransaction(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, _ givenDatabase, app *sql.DB) {
		own, err := app.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer own.Close()
		conn := ConnectionOf(own)
		inner := func(tx context.Context) error {
			return DBModel.Transaction(tx, func(in context.Context) error { return givenWrite(in, 1) }, onConnection(conn))
		}
		if err := DBModel.Transaction(ctx, inner, onConnection(conn)); err != nil {
			t.Fatal(err)
		}
		if got := givenIDs(t, ctx); !slices.Equal(got, []int64{1}) {
			t.Errorf("rows = %v, want [1]", got)
		}
		wantFailure(t, DBModel.Transaction(ctx, inner), "different connection")
	})
}

// @verifies TX-7, TX-11, FR-033-03
func TestAConnectionErrorOnAConnectionGivenIsNotRetried(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, _ givenDatabase, _ *sql.DB) {
		conn, err := DBModel.AcquireConnection(ctx)
		if err != nil {
			t.Fatal(err)
		}
		runs := 0
		err = DBModel.Transaction(ctx, func(context.Context) error { runs++; return errors.New("connection reset by peer") }, onConnection(conn))
		wantFailure(t, err, "reset by peer")
		if runs != 1 {
			t.Errorf("the function ran %d times, want 1", runs)
		}
	})
}

// @verifies CONF-14
func TestThePoolOfADatabase(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, _ givenDatabase, _ *sql.DB) {
		other, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t, "a", "b")}, DBConfigOptions{Connection: "other"})
		if err != nil {
			t.Fatal(err)
		}
		pool, err := DBModel.Pool(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if pool.Stats().OpenConnections < 0 || pool.QueryRow("SELECT COUNT(*) FROM "+givenTable).Err() != nil {
			t.Error("the pool is not that of the default database")
		}
		second, err := other.Pool(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var rows int
		if err := second.QueryRow("SELECT COUNT(*) FROM t").Scan(&rows); err != nil || rows != 2 {
			t.Errorf("the pool of the other database reads %d rows (%v), want 2", rows, err)
		}
	})
}

// @verifies TX-10-3, TX-10-03
func TestATransactionOnAConnectionWithOneTheApplicationBeganIsRefusedAndThatOneStays(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, _ givenDatabase, app *sql.DB) {
		conn, err := app.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		run := func(text string) {
			t.Helper()
			if _, err := conn.ExecContext(ctx, text); err != nil {
				t.Fatal(err)
			}
		}
		work := func(tx context.Context) error { return givenWrite(tx, 2) }
		run("BEGIN")
		run("INSERT INTO " + givenTable + " (id) VALUES (1)")
		wantFailure(t, DBModel.Transaction(ctx, work, onConnection(ConnectionOf(conn))), "within a transaction")
		run("ROLLBACK")
		if got := givenIDs(t, ctx); len(got) != 0 {
			t.Errorf("rows = %v, want none", got)
		}
		if err := DBModel.Transaction(ctx, work, onConnection(ConnectionOf(conn))); err != nil {
			t.Fatal(err)
		}
		if got := givenIDs(t, ctx); !slices.Equal(got, []int64{2}) {
			t.Errorf("rows = %v, want [2]", got)
		}
	})
}

// @verifies TX-7, TX-7-3, FR-033-04
func TestAConnectionOfAnotherDatabaseIsRefused(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, _ givenDatabase, _ *sql.DB) {
		other, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t)}, DBConfigOptions{Connection: "other"})
		if err != nil {
			t.Fatal(err)
		}
		conn, err := other.AcquireConnection(ctx)
		if err != nil {
			t.Fatal(err)
		}
		err = DBModel.Transaction(ctx, func(tx context.Context) error { return givenWrite(tx, 1) }, onConnection(conn))
		wantFailure(t, err, "another database")
		if got := givenIDs(t, ctx); len(got) != 0 {
			t.Errorf("rows = %v, want none", got)
		}
	})
}

// @verifies TX-7-2
func TestAConnectionReleasedWithAFailureInItsTransactionTakesTheTransactionWithIt(t *testing.T) {
	onEachGivenDatabase(t, func(t *testing.T, ctx context.Context, _ givenDatabase, _ *sql.DB) {
		conn, err := DBModel.AcquireConnection(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var waited time.Duration
		err = DBModel.Transaction(ctx, func(tx context.Context) error {
			if err := givenWrite(tx, 1); err != nil {
				return err
			}
			started := time.Now()
			conn.Release(errors.New("broken"))
			waited = time.Since(started)
			return nil
		}, onConnection(conn))
		if err == nil || waited > 5*time.Second {
			t.Errorf("the transaction gave %v, and the release took %s", err, waited)
		}
		if got := givenIDs(t, ctx); len(got) != 0 {
			t.Errorf("rows = %v, want none", got)
		}
	})
}
