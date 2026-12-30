package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// A transaction whose BEGIN, COMMIT or ROLLBACK a middleware does not simply pass on: what Transaction gives, what is
// saved, and whether the connection it leaves is outside the transaction.

var (
	errMiddleware = errors.New("the middleware: Deadlock found")
	errFunction   = errors.New("the function")
)

const (
	notPassed     = "does not pass it on"
	failsBefore   = "fails before it"
	failsAfter    = "fails after it"
	runsTwice     = "runs it twice"
	changesAnswer = "changes the answer"
	hidesFailure  = "hides its failure"
)

// txOutcome is what Transaction gives ("value", or what its failure says), and the rows that are saved.
type txOutcome struct {
	gives string
	saved string
}

var txControlOutcomes = map[string]map[string]txOutcome{
	"BEGIN": {
		notPassed: {"did not pass 'BEGIN' on to the database", ""}, failsBefore: {"the middleware", ""}, failsAfter: {"the middleware", ""},
		runsTwice: {"value", "1"}, changesAnswer: {"value", "1"},
	},
	"INSERT": {
		notPassed: {"value", ""}, failsBefore: {"the middleware", ""}, failsAfter: {"the middleware", ""},
		runsTwice: {"value", "1 1"}, changesAnswer: {"value", "1"},
	},
	"COMMIT": {
		notPassed: {"did not pass 'COMMIT' on to the database", ""}, failsBefore: {"the middleware", ""}, failsAfter: {"the middleware", "1"},
		runsTwice: {"value", "1"}, changesAnswer: {"value", "1"},
	},
	"ROLLBACK": {
		notPassed: {"the function", ""}, failsBefore: {"the function", ""}, failsAfter: {"the function", ""},
		runsTwice: {"the function", ""}, changesAnswer: {"the function", ""},
	},
	"ROLLBACK (rollbackOnly)": {
		notPassed: {"value", ""}, failsBefore: {"the middleware", ""}, failsAfter: {"the middleware", ""},
		runsTwice: {"value", ""}, changesAnswer: {"value", ""},
	},
}

// SQLite refuses the second one of a BEGIN, a COMMIT or a ROLLBACK, and the middleware lets that failure through.
var sqliteTwice = map[string]txOutcome{
	"BEGIN":                   {"within a transaction", ""},
	"COMMIT":                  {"no transaction is active", "1"},
	"ROLLBACK (rollbackOnly)": {"no transaction is active", ""},
}

// @verifies MW-1-1, MW-1-01, TX-4, TX-10
func TestATransactionWhoseStatementAMiddlewareDoesNotSimplyPassOn(t *testing.T) {
	const table = "tx_control_middleware_go"
	for _, dialect := range []string{"sqlite", "postgres", "mysql"} {
		t.Run(dialect, func(t *testing.T) {
			own, outside := txControlDatabases(t, dialect)
			own.SetMaxOpenConns(1)
			run := func(statement string) {
				t.Helper()
				if _, err := outside.Exec(statement); err != nil {
					t.Fatalf("%s: %v", statement, err)
				}
			}
			saved := func() string {
				t.Helper()
				rows, err := outside.Query("SELECT v FROM " + table + " ORDER BY v")
				if err != nil {
					t.Fatal(err)
				}
				defer rows.Close()
				var out []string
				for rows.Next() {
					var v int
					if err := rows.Scan(&v); err != nil {
						t.Fatal(err)
					}
					out = append(out, fmt.Sprint(v))
				}
				return strings.Join(out, " ")
			}
			run("DROP TABLE IF EXISTS " + table)
			run("CREATE TABLE " + table + " (v INT)")
			t.Cleanup(func() { _, _ = outside.Exec("DROP TABLE IF EXISTS " + table) })

			// attempt runs a transaction of one INSERT with the middleware on the statement that starts with at, then one
			// of its own on the same connection; it gives what the first gave, what it saved, and how often its function ran.
			attempt := func(at, act string, rollbackOnly bool, fail error, inserts int) (string, string, int) {
				t.Helper()
				armed := true
				middleware := func(statement string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
					if !armed || !strings.HasPrefix(statement, at) {
						return next(statement, args)
					}
					switch act {
					case notPassed:
						return RunInfo{Changes: 9}, nil
					case failsBefore:
						return RunInfo{}, errMiddleware
					}
					info, err := next(statement, args)
					switch {
					case act == hidesFailure:
						return RunInfo{}, nil
					case err != nil:
						return info, err
					case act == failsAfter:
						return RunInfo{}, errMiddleware
					case act == runsTwice:
						return next(statement, args)
					}
					return RunInfo{Changes: 9}, nil
				}
				var gives, kept string
				runs := 0
				_, err := WithMiddlewareScope(context.Background(), func(scope context.Context) (any, error) {
					RegisterMiddleware(scope, &MiddlewareDescriptor{SQLWrite: middleware})
					ctx := ContextForDBCtx(scope, own)
					value, err := Transaction(ctx, dialect, TransactionOptions{RetryOnError: true, RetryLimit: 3, RetryDurationMs: 1, RollbackOnly: rollbackOnly}, func(tx *ExecutionContext) (string, error) {
						for range inserts {
							if _, err := RawExecute(tx, "INSERT INTO "+table+" (v) VALUES (1)", nil, RawExecuteOptions{}); err != nil {
								return "", err
							}
						}
						runs++
						return "value", fail
					})
					gives, kept = value, saved()
					if err != nil {
						gives = err.Error()
					}
					armed = false
					return Transaction(ctx, dialect, TransactionOptions{}, func(tx *ExecutionContext) (any, error) {
						return RawExecute(tx, "INSERT INTO "+table+" (v) VALUES (5)", nil, RawExecuteOptions{})
					})
				})
				if err != nil {
					t.Fatalf("the next transaction: %v", err)
				}
				if got, want := saved(), strings.TrimSpace(kept+" 5"); got != want {
					t.Fatalf("after the next transaction [%s] is saved, want [%s]", got, want)
				}
				run("DELETE FROM " + table)
				return gives, kept, runs
			}

			for statement, acts := range txControlOutcomes {
				for act, want := range acts {
					t.Run(statement+": the middleware "+act, func(t *testing.T) {
						if twice, ok := sqliteTwice[statement]; ok && dialect == "sqlite" && act == runsTwice {
							want = twice
						}
						var fail error
						if statement == "ROLLBACK" {
							fail = errFunction
						}
						at, _, rollbackOnly := strings.Cut(statement, " ")
						gives, kept, runs := attempt(at, act, rollbackOnly, fail, 1)
						if !strings.Contains(gives, want.gives) || kept != want.saved {
							t.Fatalf("gives %q and saves [%s], want %q and [%s]", gives, kept, want.gives, want.saved)
						}
						// The failure of the middleware is one a transaction is run again for, but not when it is saved
						if kept != "" && runs != 1 {
							t.Fatalf("the function ran %d times", runs)
						}
					})
				}
			}

			if dialect == "postgres" { // has a constraint that is checked by the COMMIT
				t.Run("the failure of the COMMIT is given, when the middleware hides it", func(t *testing.T) {
					run("ALTER TABLE " + table + " ADD CONSTRAINT " + table + "_once UNIQUE (v) DEFERRABLE INITIALLY DEFERRED")
					if gives, kept, _ := attempt("COMMIT", hidesFailure, false, nil, 2); !strings.Contains(gives, table+"_once") || kept != "" {
						t.Fatalf("gives %q and saves [%s]", gives, kept)
					}
				})
			}
		})
	}
}

// txControlDatabases opens one database twice: for the transactions, and to look at it from outside.
func txControlDatabases(t *testing.T, dialect string) (own, outside *sql.DB) {
	t.Helper()
	if dialect != "sqlite" && !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up)")
	}
	file := filepath.Join(t.TempDir(), "db.sqlite")
	open := func() *sql.DB {
		switch dialect {
		case "postgres":
			return openPgIso(t)
		case "mysql":
			return openMysqlReturningDSN(t, "")
		}
		db, err := sql.Open("sqlite", file)
		if err != nil {
			t.Fatal(err)
		}
		return db
	}
	own, outside = open(), open()
	t.Cleanup(func() { _, _ = own.Close(), outside.Close() })
	return own, outside
}
