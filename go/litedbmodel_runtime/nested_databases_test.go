package litedbmodel_runtime

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// Inside a transaction of one database, a statement of a model of another runs on its own: in the transaction open on that,
// outside any when there is none, where a write is refused.
// @verifies MDB-1-01, GEN-6, TX-9, FR-037-01
func TestAStatementInATransactionOfAnotherDatabaseRunsOnItsOwn_sqlite(t *testing.T) {
	resetDBModel(t)
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t, "of default")}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	a, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t)}, DBConfigOptions{Connection: "a"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t, "of b", "of b")}, DBConfigOptions{Connection: "b"}); err != nil {
		t.Fatal(err)
	}
	insert := func(ctx context.Context, db string) error {
		_, err := execPayload(ctx, namedStatement(db, "INSERT INTO t (id, v) VALUES (9, 'x')", true))
		return err
	}
	counts := func(ctx context.Context) [3]int {
		return [3]int{namedCount(t, ctx, ""), namedCount(t, ctx, "a"), namedCount(t, ctx, "b")}
	}
	err = Middleware.Run(context.Background(), func(ctx context.Context) error {
		if err := a.Transaction(ctx, func(tx context.Context) error {
			if got := counts(tx); got != [3]int{1, 0, 2} {
				t.Errorf("rows read in a transaction of a: %v", got)
			}
			for _, db := range []string{"", "b"} {
				if err := insert(tx, db); err == nil || !strings.Contains(err.Error(), "requires a transaction") {
					t.Errorf("a write of %q, which has no transaction: %v", db, err)
				}
			}
			return insert(tx, "a")
		}); err != nil {
			return err
		}
		if err := DBModel.Transaction(ctx, func(tx context.Context) error {
			return a.Transaction(tx, func(in context.Context) error { return insert(in, "") })
		}); err != nil {
			return err
		}
		if got := counts(ctx); got != [3]int{2, 1, 2} {
			t.Errorf("rows at the end: %v", got)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Inside a transaction of one database, a transaction of another opens on that one and ends by itself; one of a database
// that has a transaction open joins it.
// @verifies MDB-1-01, TX-10-2, GEN-6
func TestTheTransactionsOfTwoDatabasesNest(t *testing.T) {
	resetDBModel(t)
	if err := DBModel.SetConfig(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t)}, DBConfigOptions{}); err != nil {
		t.Fatal(err)
	}
	bases := map[string]*DBBase{}
	for _, name := range []string{"a", "b"} {
		base, err := DBModel.CreateDBBase(DBConfig{Driver: "sqlite", Database: sqliteFileWithRows(t)}, DBConfigOptions{Connection: name})
		if err != nil {
			t.Fatal(err)
		}
		bases[name] = base
	}
	write := func(ctx context.Context, db, id string) error {
		_, err := execPayload(ctx, namedStatement(db, "INSERT INTO t (id, v) VALUES ("+id+", 'x')", true))
		return err
	}
	undo := errors.New("undo")
	for _, c := range []struct {
		name string
		run  func(ctx context.Context) error
		want map[string]int // the rows each database gets
	}{
		{"both commit", func(ctx context.Context) error {
			return bases["a"].Transaction(ctx, func(tx context.Context) error {
				return errors.Join(write(tx, "a", "1"), bases["b"].Transaction(tx, func(in context.Context) error {
					return errors.Join(write(in, "b", "2"), write(in, "a", "3"))
				}), write(tx, "a", "4"))
			})
		}, map[string]int{"a": 3, "b": 1}},
		{"the outer one is rolled back", func(ctx context.Context) error {
			err := bases["a"].Transaction(ctx, func(tx context.Context) error {
				return errors.Join(write(tx, "a", "11"), bases["b"].Transaction(tx, func(in context.Context) error { return write(in, "b", "12") }), undo)
			})
			if errors.Is(err, undo) {
				return nil
			}
			return err
		}, map[string]int{"b": 1}},
		{"the default database inside another", func(ctx context.Context) error {
			return bases["a"].Transaction(ctx, func(tx context.Context) error {
				return DBModel.Transaction(tx, func(in context.Context) error { return write(in, "", "21") })
			})
		}, map[string]int{"": 1}},
		{"the first database again, inside the second", func(ctx context.Context) error {
			return bases["a"].Transaction(ctx, func(tx context.Context) error {
				return bases["b"].Transaction(tx, func(in context.Context) error {
					return bases["a"].Transaction(in, func(back context.Context) error {
						return errors.Join(write(back, "a", "31"), write(back, "b", "32"))
					})
				})
			})
		}, map[string]int{"a": 1, "b": 1}},
	} {
		t.Run(c.name, func(t *testing.T) {
			err := Middleware.Run(context.Background(), func(ctx context.Context) error {
				before := map[string]int{"": namedCount(t, ctx, ""), "a": namedCount(t, ctx, "a"), "b": namedCount(t, ctx, "b")}
				if err := c.run(ctx); err != nil {
					return err
				}
				for db, n := range before {
					if got := namedCount(t, ctx, db) - n; got != c.want[db] {
						t.Errorf("database %q got %d rows, want %d", db, got, c.want[db])
					}
				}
				return nil
			})
			if err != nil {
				t.Error(err)
			}
		})
	}
}
