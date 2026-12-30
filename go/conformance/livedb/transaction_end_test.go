// How a transaction ends, on each database, and what becomes of a connection whose statement took too long, or that broke: the
// scenarios the other languages run too. The databases are those of requirements_test.go.
package main

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

const saveTag = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, 10, 'new')"

func wantClosed(t *testing.T, what string, err error) {
	t.Helper()
	var failure *rt.SqlFailure
	if !errors.As(err, &failure) || failure.Kind != "transaction_closed" {
		t.Errorf("%s: %v, want transaction_closed", what, err)
	}
}

// An INSERT that was sent would be saved: its connection is outside a transaction by then.
// @verifies FR-039-01, FR-039-02
func TestAStatementAfterTheEndOfItsTransactionFailsAndIsNotSent(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			var ended context.Context
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				ended = tx
				return failureOf(rt.DBModel.Execute(tx, saveTag, []any{900}))
			})
			wantClosed(t, "after the end", failureOf(rt.DBModel.Execute(ended, saveTag, []any{901})))
			return err
		})
		db.wantTags(t, "after the end", "900")
	})
}

// @verifies FR-039-03
func TestACommitThatAMiddlewareDoesNotPassOnIsNoSuccess(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					if sql == "COMMIT" {
						return nil, nil
					}
					return next(sql, args)
				}}).Descriptor())
				err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					return failureOf(rt.DBModel.Execute(tx, saveTag, []any{900}))
				})
				if err == nil || !strings.Contains(err.Error(), "COMMIT") {
					t.Errorf("the transaction gives %v", err)
				}
				return struct{}{}, nil
			}))
		})
		db.wantTags(t, "after it")
	})
}

// @verifies FR-039-01
func TestATransactionWithAStatementThatHasNotFinishedFailsAndSavesNothing(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		slow := map[string]string{
			"postgres": "INSERT INTO conf_tags (id, post_id, label) SELECT 901, 10, 'new' FROM pg_sleep(0.5)",
			"mysql":    "INSERT INTO conf_tags (id, post_id, label) SELECT 901 + SLEEP(0.5), 10, 'new'",
		}[db.kind]
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				sent := make(chan struct{})
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					if sql == slow {
						time.AfterFunc(100*time.Millisecond, func() { close(sent) })
					}
					return next(sql, args)
				}}).Descriptor())
				err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					err := failureOf(rt.DBModel.Execute(tx, saveTag, []any{900}))
					go func() { _, _ = rt.DBModel.Execute(tx, slow, nil) }()
					<-sent
					return err
				})
				wantClosed(t, "the transaction", err)
				return struct{}{}, nil
			}))
		})
		db.wantTags(t, "after it")
	})
}

// onLimited is a request of a configuration of one connection, whose statements may run for a second.
func onLimited(t *testing.T, run func(t *testing.T, ctx context.Context, db ownDatabase, session func(context.Context) string)) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		one := 1
		config := db.writer
		config.Max, config.QueryTimeout = &one, &one
		ownSetConfig(t, config, rt.DBConfigOptions{})
		run(t, ctx, db, func(ctx context.Context) string {
			t.Helper()
			rows, err := rt.DBModel.Query(ctx, map[string]string{"postgres": "SELECT pg_backend_pid() AS s", "mysql": "SELECT CONNECTION_ID() AS s"}[db.kind], nil)
			if err != nil {
				t.Fatal(err)
			}
			return fmt.Sprint(rows[0]["s"])
		})
	})
}

// @verifies FR-040-02, FR-040-03
func TestAConnectionIsUsedAgainAfterAStatementOverItsTimeFailed(t *testing.T) {
	onLimited(t, func(t *testing.T, ctx context.Context, db ownDatabase, session func(context.Context) string) {
		// The limit of MySQL is not one of SLEEP().
		slow := map[string][2]string{
			"postgres": {"SELECT pg_sleep(20)", "statement timeout"},
			"mysql": {"SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c" +
				" WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''", "maximum statement execution time exceeded"},
		}[db.kind]
		inRequest(t, ctx, func(ctx context.Context) error {
			used := session(ctx)
			from := time.Now()
			if _, err := rt.DBModel.Query(ctx, slow[0], nil); err == nil || !strings.Contains(err.Error(), slow[1]) || time.Since(from) > 5*time.Second {
				t.Errorf("after %v: %v, want %q", time.Since(from), err, slow[1])
			}
			after := session(ctx)
			var in string
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				in = session(tx)
				return failureOf(rt.DBModel.Execute(tx, saveTag, []any{900}))
			})
			if got := []string{after, in}; !reflect.DeepEqual(got, []string{used, used}) {
				t.Errorf("after the failure the request used %v, and before it %s", got, used)
			}
			return err
		})
		db.wantTags(t, "after the transaction", "900")
	})
}

// killSession ends the session `id` from outside.
func (db ownDatabase) killSession(t *testing.T, id string) {
	t.Helper()
	kill := map[string]string{"postgres": "SELECT pg_terminate_backend(%s)", "mysql": "KILL %s"}[db.kind]
	alive := map[string]string{
		"postgres": "SELECT pid FROM pg_stat_activity WHERE pid = %s", "mysql": "SELECT id FROM information_schema.processlist WHERE id = %s",
	}[db.kind]
	ownExec(t, db.outside, fmt.Sprintf(kill, id))
	for until := time.Now().Add(5 * time.Second); len(db.see(t, fmt.Sprintf(alive, id))) != 0; {
		if time.Now().After(until) {
			t.Fatalf("the session %s is still there", id)
		}
	}
}

// @verifies FR-040-01
func TestAConnectionThatBrokeInATransactionTakesTheTransactionWithIt(t *testing.T) {
	onLimited(t, func(t *testing.T, ctx context.Context, db ownDatabase, session func(context.Context) string) {
		inRequest(t, ctx, func(ctx context.Context) error {
			lost := 0
			// The function goes on after the failures.
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				used := session(tx)
				err := failureOf(rt.DBModel.Execute(tx, saveTag, []any{900}))
				db.killSession(t, used)
				for _, id := range []any{901, 902} {
					if failureOf(rt.DBModel.Execute(tx, saveTag, []any{id})) != nil {
						lost++
					}
				}
				return err
			})
			if err == nil || lost != 2 {
				t.Errorf("%d statements failed, and the transaction gives %v", lost, err)
			}
			return nil
		})
		db.wantTags(t, "after it")
	})
}

// @verifies FR-040-01, FR-040-04
func TestAConnectionThatBrokeWhileNobodyUsedItIsNotTheOneOfTheNextRequest(t *testing.T) {
	onLimited(t, func(t *testing.T, ctx context.Context, db ownDatabase, session func(context.Context) string) {
		for name, next := range map[string]func(ctx context.Context) error{
			"a read": func(ctx context.Context) error { return db.posts(ctx) },
			"a write": func(ctx context.Context) error {
				return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					return failureOf(rt.DBModel.Execute(tx, saveTag, []any{900}))
				}, rt.TransactionOptions{RetryOnError: false})
			},
		} {
			var broken string
			inRequest(t, ctx, func(ctx context.Context) error {
				broken = session(ctx)
				return nil
			})
			db.killSession(t, broken)
			inRequest(t, ctx, func(ctx context.Context) error {
				if err := next(ctx); err != nil {
					t.Errorf("%s after the connection broke: %v", name, err)
				} else if used := session(ctx); used == broken {
					t.Errorf("%s used the broken connection %s", name, used)
				}
				return nil
			})
		}
		db.wantTags(t, "after the write", "900")
	})
}

// @verifies FR-040-01, FR-040-04
func TestConnectionsThatBrokeTogetherFailNoLaterRequestOfAStatementThatIsNotSentAgain(t *testing.T) {
	onLimited(t, func(t *testing.T, ctx context.Context, db ownDatabase, session func(context.Context) string) {
		three := 3
		config := db.writer
		config.Max = &three
		ownSetConfig(t, config, rt.DBConfigOptions{})
		var together, ended sync.WaitGroup
		together.Add(three)
		broken := make([]string, three)
		for i := range broken {
			ended.Go(func() {
				inRequest(t, ctx, func(ctx context.Context) error {
					broken[i] = session(ctx)
					together.Done()
					together.Wait()
					return nil
				})
			})
		}
		ended.Wait()
		for _, id := range broken {
			db.killSession(t, id)
		}
		for range broken {
			inRequest(t, ctx, func(ctx context.Context) error {
				if err := failureOf(rt.DBModel.Execute(ctx, "CREATE TABLE IF NOT EXISTS broken_u (v INTEGER)", nil)); err != nil {
					t.Errorf("after %v broke: %v", broken, err)
				} else if used := session(ctx); slices.Contains(broken, used) {
					t.Errorf("the broken connection %s was used", used)
				}
				return nil
			})
		}
	})
}
