package litedbmodel_runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The settings of the connections, given to DBModel.SetConfig and seen from the database: the logger, and what WriterConfig
// leaves out. TypeScript, Python, PHP and Rust have the same scenarios.

// settingsConfig gives the configuration of the database of kind.
func settingsConfig(t *testing.T, kind string) DBConfig {
	t.Helper()
	if kind == "sqlite" {
		return DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), "db.sqlite")}
	}
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433, MySQL:3307)")
	}
	if kind == "postgres" {
		return pgConfOf(t)
	}
	return mysqlConfOf(t)
}

// settingsLog keeps the statements and the failures a logger gets.
type settingsLog struct{ statements, failures []string }

func (l *settingsLog) Debug(msg string, _ ...any) {
	if statement, ok := strings.CutPrefix(msg, "SQL: "); ok {
		l.statements = append(l.statements, statement)
	}
}
func (l *settingsLog) Info(string, ...any)           {}
func (l *settingsLog) Warn(string, ...any)           {}
func (l *settingsLog) Error(msg string, args ...any) { l.failures = append(l.failures, msg) }

// @verifies FR-041-04, CONF-3-01
func TestTheLoggerGetsEachStatementTheEndOfEachTransactionAndEachFailure(t *testing.T) {
	const table = "connection_settings_go"
	const missing = "SELECT v FROM " + table + "_none"
	insert := func(v int) string { return fmt.Sprintf("INSERT INTO %s (v) VALUES (%d)", table, v) }
	execute := func(ctx context.Context, statement string) error {
		_, err := DBModel.Execute(ctx, statement, nil)
		return err
	}
	for _, kind := range []string{"sqlite", "postgres", "mysql"} {
		t.Run(kind, func(t *testing.T) {
			resetDBModel(t)
			config, log := settingsConfig(t, kind), &settingsLog{}
			request := func(options DBConfigOptions, body func(ctx context.Context) error) {
				t.Helper()
				if err := errors.Join(DBModel.SetConfig(config, options), Middleware.Run(context.Background(), body)); err != nil {
					t.Fatal(err)
				}
			}
			request(DBConfigOptions{}, func(ctx context.Context) error {
				return errors.Join(execute(ctx, "DROP TABLE IF EXISTS "+table), execute(ctx, "CREATE TABLE "+table+" (v INT)"))
			})
			request(DBConfigOptions{Logger: log}, func(ctx context.Context) error {
				if err := DBModel.Transaction(ctx, func(tx context.Context) error { return execute(tx, insert(1)) }); err != nil {
					return err
				}
				undo := errors.New("undo")
				if err := DBModel.Transaction(ctx, func(tx context.Context) error { return errors.Join(execute(tx, insert(2)), undo) }); !errors.Is(err, undo) {
					t.Errorf("the failed transaction gives %v", err)
				}
				if len(log.failures) != 0 {
					t.Errorf("failures before one: %q", log.failures)
				}
				inside := DBModel.Transaction(ctx, func(tx context.Context) error { return execute(tx, missing) })
				if outside := execute(ctx, missing); inside == nil || outside == nil {
					t.Errorf("a read of a table that is not there: in a transaction %v, outside %v", inside, outside)
				}
				return nil
			})
			request(DBConfigOptions{}, func(ctx context.Context) error { return execute(ctx, "DROP TABLE "+table) })

			want := []string{"BEGIN", insert(1), "COMMIT", "BEGIN", insert(2), "ROLLBACK", "BEGIN", missing, "ROLLBACK", missing}
			if !slices.Equal(log.statements, want) {
				t.Errorf("the logger got %q, want %q", log.statements, want)
			}
			if len(log.failures) != 2 || !strings.Contains(log.failures[0], missing) || !strings.Contains(log.failures[1], missing) {
				t.Errorf("the failures the logger got: %q", log.failures)
			}
		})
	}
}

// @verifies FR-041-03, CONF-8
func TestASettingTheWriterLeavesOutIsThatOfTheMainConfiguration(t *testing.T) {
	// The database of the writer (one every server has), and what a session of it says of its settings.
	for kind, writer := range map[string]struct{ database, settings, queryTime string }{
		"postgres": {"postgres", "SELECT current_database() AS db, current_user AS usr, current_setting('statement_timeout') AS time", "7s"},
		"mysql":    {"information_schema", "SELECT DATABASE() AS db, SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr, @@SESSION.max_execution_time AS time", "7000"},
	} {
		t.Run(kind, func(t *testing.T) {
			resetDBModel(t)
			config := settingsConfig(t, kind)
			one, seven := 1, 7
			config.Max, config.Timeout, config.QueryTimeout = &one, &one, &seven
			if err := DBModel.SetConfig(config, DBConfigOptions{WriterConfig: &DBConfig{Database: writer.database}}); err != nil {
				t.Fatal(err)
			}
			// onWriter runs the statement in a transaction of a request of its own, and then does.
			onWriter := func(then func(row map[string]any)) error {
				return Middleware.Run(context.Background(), func(ctx context.Context) error {
					return DBModel.Transaction(ctx, func(tx context.Context) error {
						rows, err := DBModel.Query(tx, writer.settings, nil)
						if err == nil {
							then(rows[0])
						}
						return err
					})
				})
			}
			var waited time.Duration
			var failure error
			err := onWriter(func(row map[string]any) {
				if got, want := fmt.Sprint(row["db"], " ", row["usr"], " ", row["time"]), writer.database+" "+config.User+" "+writer.queryTime; got != want {
					t.Errorf("the writer has %q, want %q", got, want)
				}
				// The writer has one connection too, and a request waits for it as long.
				start := time.Now()
				failure = onWriter(func(map[string]any) {})
				waited = time.Since(start)
			})
			if err != nil {
				t.Fatal(err)
			}
			if failure == nil || waited < 900*time.Millisecond || waited > 3*time.Second {
				t.Errorf("a second request on the writer: %v after %v, want a failure after 1s", failure, waited)
			}
			// A QueryTimeout of 0 in the writer's config is not given.
			zero := 0
			if err := DBModel.SetConfig(config, DBConfigOptions{WriterConfig: &DBConfig{Database: writer.database, QueryTimeout: &zero}}); err != nil {
				t.Fatal(err)
			}
			if err := onWriter(func(row map[string]any) {
				if got := fmt.Sprint(row["time"]); got != writer.queryTime {
					t.Errorf("with a QueryTimeout of 0 the writer has %q, want %q", got, writer.queryTime)
				}
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
