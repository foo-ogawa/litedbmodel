// What the hooks of a middleware do, written once for the five languages (conformance/vectors-livedb/hooks.json): here on the
// modules generated for Go. SQLite, PostgreSQL and MySQL, the two servers as in concurrency_test.go.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

type hookT struct {
	On, At, Model, Fail string
	Where, Was, Set     []any
	Text                []string
	Stop                bool
	First               *bool
}

// passed says what the hook lets through: next runs, unless the hook fails or does not go on.
func (h hookT) passed(next func() (any, error), none any) (any, error) {
	switch {
	case h.Fail != "":
		return nil, errors.New(h.Fail)
	case h.Stop:
		return none, nil
	}
	return next()
}

type relationsT map[string]relationsT
type hookScenarioT struct {
	Name, Entry, Fails, Table, Columns string
	Input                              map[string]any
	Relations                          relationsT
	Hook                               hookT
	Second                             *hookT
	Off                                string
	Elsewhere                          bool
	Ids, Count, Rows                   any
	Sent                               []string
}
type hooksT struct {
	Scenarios  []hookScenarioT
	Statements struct {
		Calls []string
		Raw   []any
	}
}

func readVectors[T any](t *testing.T, name string) (out T) {
	t.Helper()
	data, err := os.ReadFile("../../../conformance/vectors-livedb/" + name)
	if err == nil {
		err = json.Unmarshal(data, &out)
	}
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return out
}

func rowsWithoutTheFirst(t *testing.T, rows rt.Rows) rt.Rows {
	t.Helper()
	rest, err := rt.NewRows(rows.Maps()[1:])
	if err != nil {
		t.Fatal(err)
	}
	return rest
}

// register registers the middlewares of a scenario in the process, and takes off those it says.
func (s hookScenarioT) register(t *testing.T) {
	t.Helper()
	process := context.Background()
	if s.Elsewhere {
		_, _ = rt.WithMiddlewareScope(process, func(scope context.Context) (struct{}, error) {
			rt.RegisterMiddleware(scope, rt.NewMiddleware(middlewareOf(t, s.Hook)).Descriptor())
			return struct{}{}, nil
		})
		return
	}
	off := rt.RegisterMiddleware(process, rt.NewMiddleware(middlewareOf(t, s.Hook)).Descriptor())
	if s.Second != nil {
		rt.RegisterMiddleware(process, rt.NewMiddleware(middlewareOf(t, *s.Second)).Descriptor())
	}
	switch s.Off {
	case "first":
		off()
	case "all":
		rt.ClearMiddlewares()
	}
}

// middlewareOf is the middleware of a scenario.
func middlewareOf(t *testing.T, h hookT) rt.MiddlewareConfig {
	t.Helper()
	switch h.On {
	case "execute":
		return rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, statement string, args []any) (any, error) {
			if !strings.HasPrefix(statement, h.At) {
				return next(statement, args)
			}
			out, err := h.passed(func() (any, error) { return next(statement, args) }, rt.Rows{})
			if err == nil && h.First != nil {
				return rowsWithoutTheFirst(t, out.(rt.Rows)), nil
			}
			return out, err
		}}
	case "query":
		return rt.MiddlewareConfig{Methods: map[rt.MethodKind]rt.MethodFn{rt.MethodQuery: func(_ any, next rt.MethodNext, args ...any) (any, error) {
			return next(strings.Replace(args[0].(string), h.Text[0], h.Text[1], 1), args[1])
		}}}
	}
	return rt.MiddlewareConfig{Methods: map[rt.MethodKind]rt.MethodFn{rt.MethodKind(h.On): func(model any, next rt.MethodNext, args ...any) (any, error) {
		call := args[0].(*rt.MethodCall)
		if h.Model != "" && model != h.Model {
			return next(call)
		}
		if h.Where != nil {
			call.Where(h.Where[0].(string), h.Where[1:]...)
		}
		if h.Was != nil {
			if was, _ := call.Values(h.Was[0].(string)); canon(was) != canon(h.Was[1:]) {
				t.Errorf("values: %v, want %v", canon(was), canon(h.Was[1:]))
			}
		}
		if h.Set != nil {
			call.Set(h.Set[0].(string), h.Set[1:]...)
		}
		out, err := h.passed(func() (any, error) { return next(call) }, nil)
		if err == nil && h.First != nil {
			call.SetRows(rowsWithoutTheFirst(t, call.Rows()))
		}
		return out, err
	}}}
}

// idsWith is the id of each row, with those of the rows of its relations; row is what [reflectToAny] gives.
func idsWith(v any, relations relationsT, order []string) any {
	if rows, ok := v.([]any); ok {
		out := make([]any, len(rows))
		for i, row := range rows {
			out[i] = idsWith(row, relations, order)
		}
		return out
	}
	row := v.(map[string]any)
	if len(relations) == 0 {
		return row["id"]
	}
	out := []any{row["id"]}
	for _, name := range order {
		if below, ok := relations[name]; ok {
			out = append(out, idsWith(row[name], below, order))
		}
	}
	return out
}

// wanted is the relations to read, as [withRelations] takes them: those of each row ids has.
func wanted(ids any, relations relationsT, order []string) any {
	all, _ := ids.([]any)
	if len(all) == 0 || len(relations) == 0 {
		return nil
	}
	if _, rows := all[0].([]any); rows {
		out := make([]any, len(all))
		for i, row := range all {
			out[i] = wanted(row, relations, order)
		}
		return out
	}
	out := map[string]any{}
	for _, name := range order {
		if below, ok := relations[name]; ok {
			out[name] = wanted(all[1+len(out)], below, order)
		}
	}
	return out
}

// onHookDatabases runs a test on each database: run seeds it, runs body in a request, and gives its failure
// and the statements that reached the database.
func onHookDatabases(t *testing.T, test func(t *testing.T, dialect string, db *sql.DB, run func(t *testing.T, inTransaction bool, body func(ctx context.Context) error) ([]stmtT, error))) {
	corpus := readVectors[corpusT](t, "livedb.json")
	for dialect, open := range map[string]func() (*sql.DB, error){
		"sqlite": func() (*sql.DB, error) {
			return rt.OpenSqlite(filepath.Join(t.TempDir(), "hooks.db"), rt.SqliteOptions{})
		},
		"postgres": func() (*sql.DB, error) { return rt.OpenPostgres(pgDSN()) },
		"mysql":    func() (*sql.DB, error) { return rt.OpenMysql(mysqlDSN()) },
	} {
		t.Run(dialect, func(t *testing.T) {
			if dialect != "sqlite" {
				concurrencyGated(t)
			}
			db, err := open()
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Close() })
			test(t, dialect, db, func(t *testing.T, inTransaction bool, body func(ctx context.Context) error) ([]stmtT, error) {
				t.Helper()
				if err := applySchema(db, append(slices.Clone(corpus.Schema), corpus.OwnSchema[dialect]...)); err != nil {
					t.Fatal(err)
				}
				var sent []stmtT
				recorder := rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, statement string, args []any) (any, error) {
					sent = append(sent, stmtT{Sql: statement, Params: argToAny(args).([]any)})
					return next(statement, args)
				}}
				_, failure := rt.WithMiddlewareScope(context.Background(), func(scope context.Context) (struct{}, error) {
					rt.RegisterMiddleware(scope, rt.NewMiddleware(recorder).Descriptor())
					call := func(ctx context.Context) error {
						bound := rt.BindLeafTransport(rt.ContextForDBCtx(ctx, db), dialect)
						if inTransaction {
							return rt.WithAmbientTransaction(bound, body)
						}
						return body(bound)
					}
					return struct{}{}, rt.Middleware.Run(scope, call)
				})
				return sent, failure
			})
		})
	}
}

// @verifies GEN-13, MW-2, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
func TestTheHooksOfTheCorpus(t *testing.T) {
	scenarios := readVectors[hooksT](t, "hooks.json").Scenarios
	onHookDatabases(t, func(t *testing.T, dialect string, db *sql.DB, run func(*testing.T, bool, func(context.Context) error) ([]stmtT, error)) {
		for _, s := range scenarios {
			t.Run(s.Name, func(t *testing.T) {
				defer rt.ClearMiddlewares()
				s.register(t)
				order := []string{"livePosts", "notes", "latestNote", "posts", "tags"}
				var got any
				sent, failure := run(t, s.Table != "", func(ctx context.Context) error {
					result, err := callEntry(ctx, dialect, s.Entry, s.Input)
					if err == nil {
						got, err = withRelations(ctx, reflect.ValueOf(result), wanted(s.Ids, s.Relations, order))
					}
					return err
				})
				if (failure == nil) != (s.Fails == "") || (failure != nil && !strings.Contains(failure.Error(), s.Fails)) {
					t.Fatalf("fails: %v, want %q", failure, s.Fails)
				}
				switch {
				case failure != nil:
				case s.Count != nil:
					if canon(got) != canon(s.Count) {
						t.Errorf("count: %v, want %v", got, s.Count)
					}
				case s.Ids != nil:
					if ids := idsWith(got, s.Relations, order); canon(ids) != canon(s.Ids) {
						t.Errorf("ids: %v, want %v", canon(ids), canon(s.Ids))
					}
				}
				words := []string{}
				for _, statement := range sent {
					word, _, _ := strings.Cut(statement.Sql, " ")
					if !slices.Contains([]string{"BEGIN", "COMMIT", "ROLLBACK"}, word) {
						words = append(words, strings.Replace(word, "WITH", "SELECT", 1))
					}
				}
				if !slices.Equal(words, s.Sent) {
					t.Errorf("sent: %v, want %v", words, s.Sent)
				}
				if s.Table != "" {
					if rows := rowsNow(t, db, "SELECT "+s.Columns+" FROM "+s.Table+" ORDER BY id"); canon(rows) != canon(s.Rows) {
						t.Errorf("rows: %v, want %v", canon(rows), canon(s.Rows))
					}
				}
			})
		}
	})
}

func rowsNow(t *testing.T, db *sql.DB, query string) []any {
	t.Helper()
	rows, err := db.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := []any{}
	for rows.Next() {
		var id int64
		var text string
		if err := rows.Scan(&id, &text); err != nil {
			t.Fatal(err)
		}
		out = append(out, []any{id, text})
	}
	return out
}

// @verifies MW-1-1, FR-034-02
func TestAHookOfTheStatementsSeesEachOneOfATransactionWithItsParameters(t *testing.T) {
	statements := readVectors[hooksT](t, "hooks.json").Statements
	corpus := readVectors[corpusT](t, "livedb.json")
	onHookDatabases(t, func(t *testing.T, dialect string, _ *sql.DB, run func(*testing.T, bool, func(context.Context) error) ([]stmtT, error)) {
		raw := statements.Raw[0].(string)
		if dialect == "postgres" {
			raw = strings.Replace(raw, "?", "$1", 1) // a statement written by hand is in the words of the driver
		}
		want := []stmtT{{Sql: "BEGIN"}}
		var vectors []vecT
		for _, name := range statements.Calls {
			at := slices.IndexFunc(corpus.Vectors, func(v vecT) bool { return v.Name == name+" ["+dialect+"]" })
			vectors = append(vectors, corpus.Vectors[at])
			want = append(want, corpus.Vectors[at].ExpectedStatements...)
		}
		want = append(want, stmtT{Sql: raw, Params: statements.Raw[1:]}, stmtT{Sql: "COMMIT"})
		sent, failure := run(t, true, func(ctx context.Context) error {
			for _, v := range vectors {
				if _, err := callEntry(ctx, dialect, v.Entry, v.Input); err != nil {
					return err
				}
			}
			_, err := rt.DBModel.Query(ctx, raw, statements.Raw[1:])
			return err
		})
		if failure != nil {
			t.Fatal(failure)
		}
		for _, all := range [][]stmtT{sent, want} {
			for i := range all {
				if all[i].Params == nil {
					all[i].Params = []any{}
				}
			}
		}
		if got, expected := canon(stmtsToAny(sent)), canon(stmtsToAny(want)); got != expected {
			t.Errorf("sent %s\nwant %s", got, expected)
		}
	})
}
