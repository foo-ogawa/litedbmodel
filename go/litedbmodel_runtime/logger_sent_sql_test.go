package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

type sentLog struct{ statements []string }

func (l *sentLog) Debug(msg string, _ ...any) {
	if statement, ok := strings.CutPrefix(msg, "SQL: "); ok {
		l.statements = append(l.statements, statement)
	}
}
func (*sentLog) Info(string, ...any)  {}
func (*sentLog) Warn(string, ...any)  {}
func (*sentLog) Error(string, ...any) {}

// The logger of SetConfig reports the statements as they are sent to the database, whatever a middleware
// makes of them.
// @verifies CONF-3, CONF-3-1, MW-1-1, FR-022-03
func TestTheLoggerReportsTheStatementsSentToTheDatabase(t *testing.T) {
	for name, c := range map[string]struct {
		passesCommit bool
		rewrite      string
		sent         []string
	}{
		"a middleware does not pass COMMIT on": {false, "", []string{"BEGIN", "SELECT v FROM t", "INSERT INTO t (v) VALUES (1)", "ROLLBACK"}},
		"a middleware rewrites the SQL":        {true, " /* mine */", []string{"BEGIN /* mine */", "SELECT v FROM t /* mine */", "INSERT INTO t (v) VALUES (1) /* mine */", "COMMIT /* mine */"}},
	} {
		t.Run(name, func(t *testing.T) {
			resetDBModel(t)
			db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "log.sqlite"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Close() })
			if _, err := db.Exec("CREATE TABLE t (v INT)"); err != nil {
				t.Fatal(err)
			}
			log := &sentLog{}
			setLogger(log)
			_, err = WithMiddlewareScope(context.Background(), func(scope context.Context) (any, error) {
				RegisterMiddleware(scope, &MiddlewareDescriptor{
					SQLRead: func(statement string, args []any, next SeamNext[Rows]) (Rows, error) {
						return next(statement+c.rewrite, args)
					},
					SQLWrite: func(statement string, args []any, next SeamNext[RunInfo]) (RunInfo, error) {
						if statement == "COMMIT" && !c.passesCommit {
							return RunInfo{}, nil
						}
						return next(statement+c.rewrite, args)
					},
				})
				return Transaction(ContextForDBCtx(scope, db), "sqlite", TransactionOptions{}, func(tx *ExecutionContext) (string, error) {
					if _, err := RawQuery(tx, "SELECT v FROM t", nil); err != nil {
						return "", err
					}
					_, err := RawExecute(tx, "INSERT INTO t (v) VALUES (1)", nil, RawExecuteOptions{})
					return "", err
				})
			})
			if (err == nil) != c.passesCommit {
				t.Fatalf("the transaction: %v", err)
			}
			if !equalStrs(log.statements, c.sent) {
				t.Errorf("the log shows %q, want %q", log.statements, c.sent)
			}
		})
	}
}
