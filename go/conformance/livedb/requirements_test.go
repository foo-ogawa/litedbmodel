// What a request, a transaction and a writer do, on each database, with the module generated for it and the configuration of
// DBModel. The databases are this file's own: a writer, and a reader that never gets its writes.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	my "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/mysql"
	pg "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/postgres"
	selectstar "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/select_star"
	lite "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/sqlite"
)

const (
	ownWriter = "scp_requirements_go"
	ownReader = "scp_requirements_go_reader"
)

// ownModule is the generated functions the scenarios call; user gives the name of a user, the title of its first post and
// the new tags of that post.
type ownModule struct {
	createPost, createTag, renamePost, moveTag, removePost func(ctx context.Context, id int64) error
	user                                                   func(ctx context.Context) (name, title string, tags []int64, err error)
	isUser                                                 func(ctx context.Context) (bool, error)
	posts, postsByIDs, lockPost, lockByID, sharePost       func(ctx context.Context) error
	// reread gives the new tags of the post 10 as its relation has them: at first, after change, and once the relations were cleared.
	reread func(ctx context.Context, change func()) ([][]int64, error)
}

func failureOf[R any](_ R, err error) error { return err }

var ownModules = map[string]ownModule{
	"sqlite": {
		createPost: func(ctx context.Context, id int64) error {
			return failureOf(lite.CreatePost(ctx, id, 1, "t", "live", "2024-01-01"))
		},
		createTag: func(ctx context.Context, id int64) error {
			return failureOf(lite.CreateTags(ctx, []lite.TagRow{{Id: id, Post_id: 10}}))
		},
		renamePost: func(ctx context.Context, id int64) error { return failureOf(lite.RenamePost(ctx, "t", id)) },
		moveTag: func(ctx context.Context, id int64) error {
			return failureOf(lite.MoveTags(ctx, []lite.TagMove{{Id: id, Label: "moved"}}))
		},
		removePost: func(ctx context.Context, id int64) error { return failureOf(lite.RemovePost(ctx, id)) },
		user: func(ctx context.Context) (string, string, []int64, error) {
			u, err := lite.UserWithPosts(ctx, 1)
			if err != nil {
				return "", "", nil, err
			}
			ids := []int64{}
			posts, err := u.Posts(ctx)
			if err != nil {
				return "", "", nil, err
			}
			tags, err := posts[0].Tags(ctx)
			for _, tag := range tags {
				ids = append(ids, tag.Id)
			}
			return *u.Name, *posts[0].Title, newTags(ids), err
		},
		isUser: func(ctx context.Context) (bool, error) {
			u, err := lite.UserWithPosts(ctx, 1)
			return u != nil, err
		},
		posts:      func(ctx context.Context) error { return failureOf(lite.Posts(ctx, 1)) },
		postsByIDs: func(ctx context.Context) error { return failureOf(lite.PostsByIds(ctx, []int64{10, 11})) },
		lockPost:   func(ctx context.Context) error { return failureOf(lite.PostsForUpdate(ctx, 10)) },
		lockByID:   func(ctx context.Context) error { return failureOf(lite.PostsByIdsForUpdate(ctx, []int64{10})) },
		sharePost:  func(ctx context.Context) error { return failureOf(lite.PostsForShare(ctx, 10)) },
		reread: func(ctx context.Context, change func()) ([][]int64, error) {
			posts, err := lite.PostsByIds(ctx, []int64{10})
			if err != nil {
				return nil, err
			}
			return rereadTags(change, posts[0].ClearRelations, func() ([]int64, error) {
				tags, err := posts[0].Tags(ctx)
				ids := []int64{}
				for _, tag := range tags {
					ids = append(ids, tag.Id)
				}
				return newTags(ids), err
			})
		},
	},
	"postgres": {
		createPost: func(ctx context.Context, id int64) error {
			return failureOf(pg.CreatePost(ctx, id, 1, "t", "live", "2024-01-01"))
		},
		createTag: func(ctx context.Context, id int64) error {
			return failureOf(pg.CreateTags(ctx, []pg.TagRow{{Id: id, Post_id: 10}}))
		},
		renamePost: func(ctx context.Context, id int64) error { return failureOf(pg.RenamePost(ctx, "t", id)) },
		moveTag: func(ctx context.Context, id int64) error {
			return failureOf(pg.MoveTags(ctx, []pg.TagMove{{Id: id, Label: "moved"}}))
		},
		removePost: func(ctx context.Context, id int64) error { return failureOf(pg.RemovePost(ctx, id)) },
		user: func(ctx context.Context) (string, string, []int64, error) {
			u, err := pg.UserWithPosts(ctx, 1)
			if err != nil {
				return "", "", nil, err
			}
			ids := []int64{}
			posts, err := u.Posts(ctx)
			if err != nil {
				return "", "", nil, err
			}
			tags, err := posts[0].Tags(ctx)
			for _, tag := range tags {
				ids = append(ids, tag.Id)
			}
			return *u.Name, *posts[0].Title, newTags(ids), err
		},
		isUser: func(ctx context.Context) (bool, error) {
			u, err := pg.UserWithPosts(ctx, 1)
			return u != nil, err
		},
		posts:      func(ctx context.Context) error { return failureOf(pg.Posts(ctx, 1)) },
		postsByIDs: func(ctx context.Context) error { return failureOf(pg.PostsByIds(ctx, []int64{10, 11})) },
		lockPost:   func(ctx context.Context) error { return failureOf(pg.PostsForUpdate(ctx, 10)) },
		lockByID:   func(ctx context.Context) error { return failureOf(pg.PostsByIdsForUpdate(ctx, []int64{10})) },
		sharePost:  func(ctx context.Context) error { return failureOf(pg.PostsForShare(ctx, 10)) },
		reread: func(ctx context.Context, change func()) ([][]int64, error) {
			posts, err := pg.PostsByIds(ctx, []int64{10})
			if err != nil {
				return nil, err
			}
			return rereadTags(change, posts[0].ClearRelations, func() ([]int64, error) {
				tags, err := posts[0].Tags(ctx)
				ids := []int64{}
				for _, tag := range tags {
					ids = append(ids, tag.Id)
				}
				return newTags(ids), err
			})
		},
	},
	"mysql": {
		createPost: func(ctx context.Context, id int64) error {
			return failureOf(my.CreatePost(ctx, id, 1, "t", "live", "2024-01-01"))
		},
		createTag: func(ctx context.Context, id int64) error {
			return failureOf(my.CreateTags(ctx, []my.TagRow{{Id: id, Post_id: 10}}))
		},
		renamePost: func(ctx context.Context, id int64) error { return failureOf(my.RenamePost(ctx, "t", id)) },
		moveTag: func(ctx context.Context, id int64) error {
			return failureOf(my.MoveTags(ctx, []my.TagMove{{Id: id, Label: "moved"}}))
		},
		removePost: func(ctx context.Context, id int64) error { return failureOf(my.RemovePost(ctx, id)) },
		user: func(ctx context.Context) (string, string, []int64, error) {
			u, err := my.UserWithPosts(ctx, 1)
			if err != nil {
				return "", "", nil, err
			}
			ids := []int64{}
			posts, err := u.Posts(ctx)
			if err != nil {
				return "", "", nil, err
			}
			tags, err := posts[0].Tags(ctx)
			for _, tag := range tags {
				ids = append(ids, tag.Id)
			}
			return *u.Name, *posts[0].Title, newTags(ids), err
		},
		isUser: func(ctx context.Context) (bool, error) {
			u, err := my.UserWithPosts(ctx, 1)
			return u != nil, err
		},
		posts:      func(ctx context.Context) error { return failureOf(my.Posts(ctx, 1)) },
		postsByIDs: func(ctx context.Context) error { return failureOf(my.PostsByIds(ctx, []int64{10, 11})) },
		lockPost:   func(ctx context.Context) error { return failureOf(my.PostsForUpdate(ctx, 10)) },
		lockByID:   func(ctx context.Context) error { return failureOf(my.PostsByIdsForUpdate(ctx, []int64{10})) },
		sharePost:  func(ctx context.Context) error { return failureOf(my.PostsForShare(ctx, 10)) },
		reread: func(ctx context.Context, change func()) ([][]int64, error) {
			posts, err := my.PostsByIds(ctx, []int64{10})
			if err != nil {
				return nil, err
			}
			return rereadTags(change, posts[0].ClearRelations, func() ([]int64, error) {
				tags, err := posts[0].Tags(ctx)
				ids := []int64{}
				for _, tag := range tags {
					ids = append(ids, tag.Id)
				}
				return newTags(ids), err
			})
		},
	},
}

// deadlocks is the failure of a deadlock, given by a statement.
var deadlocks = map[string]string{
	"postgres": "DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$",
	"mysql":    "SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'again'",
}

func rereadTags(change, clear func(), read func() ([]int64, error)) ([][]int64, error) {
	all := [][]int64{}
	for _, before := range []func(){func() {}, change, clear} {
		before()
		ids, err := read()
		if err != nil {
			return nil, err
		}
		all = append(all, ids)
	}
	return all, nil
}

func newTags(ids []int64) []int64 {
	added := []int64{}
	for _, id := range ids {
		if id >= 900 {
			added = append(added, id)
		}
	}
	return added
}

// ownDatabase is the two databases of one kind, the generated module, and the application's own connections to them.
type ownDatabase struct {
	ownModule
	kind           string
	writer, reader rt.DBConfig
	outside        *sql.DB
}

func onOwnDatabases(t *testing.T, kinds []string, run func(t *testing.T, ctx context.Context, db ownDatabase)) {
	for _, kind := range kinds {
		t.Run(kind, func(t *testing.T) {
			if kind != "sqlite" {
				concurrencyGated(t)
			}
			db := ownDatabase{ownModule: ownModules[kind], kind: kind}
			db.writer, db.reader = ownConfig(t, kind, ownWriter), ownConfig(t, kind, ownReader)
			if kind != "sqlite" {
				admin := ownConfig(t, kind, map[string]string{"postgres": envOr("TEST_DB_NAME", "testdb"), "mysql": "mysql"}[kind])
				conn := openOwn(t, admin)
				for _, name := range []string{ownReader, ownWriter} {
					ownExec(t, conn, "DROP DATABASE IF EXISTS "+name+map[string]string{"postgres": " WITH (FORCE)"}[kind], "CREATE DATABASE "+name)
				}
			}
			for name, config := range map[string]rt.DBConfig{"reader": db.reader, "writer": db.writer} {
				conn := openOwn(t, config)
				seedCorpusSchema(t, conn)
				ownExec(t, conn, "UPDATE conf_users SET name = '"+name+"'", "UPDATE conf_posts SET title = '"+name+"'")
				if name == "writer" {
					db.outside = conn
				}
			}
			ownSetConfig(t, db.writer, rt.DBConfigOptions{})
			// The pools are closed before the databases are dropped by the next test.
			t.Cleanup(func() {
				_ = rt.DBModel.SetConfig(rt.DBConfig{Driver: "sqlite", Database: ":memory:"}, rt.DBConfigOptions{})
			})
			run(t, context.Background(), db)
		})
	}
}

func ownConfig(t *testing.T, kind, database string) rt.DBConfig {
	t.Helper()
	port := func(name, def string) int {
		n, err := strconv.Atoi(envOr(name, def))
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	switch kind {
	case "postgres":
		return rt.DBConfig{Driver: kind, Host: envOr("TEST_DB_HOST", "127.0.0.1"), Port: port("TEST_DB_PORT", "5433"), Database: database,
			User: envOr("TEST_DB_USER", "testuser"), Password: envOr("TEST_DB_PASSWORD", "testpass")}
	case "mysql":
		return rt.DBConfig{Driver: kind, Host: envOr("TEST_MYSQL_HOST", "127.0.0.1"), Port: port("TEST_MYSQL_PORT", "3307"), Database: database,
			User: envOr("TEST_MYSQL_ROOT_USER", "root"), Password: envOr("TEST_MYSQL_ROOT_PASSWORD", "testpass")}
	}
	return rt.DBConfig{Driver: kind, Database: filepath.Join(t.TempDir(), database+".db")}
}

func openOwn(t *testing.T, c rt.DBConfig) *sql.DB {
	t.Helper()
	switch c.Driver {
	case "postgres":
		return openLive(t, rt.OpenPostgres, fmt.Sprintf("postgres://%s:%s@%s:%d/%s?sslmode=disable", c.User, c.Password, c.Host, c.Port, c.Database))
	case "mysql":
		return openLive(t, rt.OpenMysql, fmt.Sprintf("%s:%s@tcp(%s:%d)/%s", c.User, c.Password, c.Host, c.Port, c.Database))
	}
	return openLive(t, func(path string) (*sql.DB, error) { return rt.OpenSqlite(path, rt.SqliteOptions{}) }, c.Database)
}

func ownExec(t *testing.T, conn *sql.DB, statements ...string) {
	t.Helper()
	for _, statement := range statements {
		if _, err := conn.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
}

func ownSetConfig(t *testing.T, config rt.DBConfig, options rt.DBConfigOptions) {
	t.Helper()
	if err := rt.DBModel.SetConfig(config, options); err != nil {
		t.Fatal(err)
	}
}

// see is the first column of the rows, as another connection sees them.
func (db ownDatabase) see(t *testing.T, query string) []string {
	t.Helper()
	rows, err := db.outside.Query(query)
	if err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	defer rows.Close()
	values := []string{}
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		values = append(values, v)
	}
	return values
}

func (db ownDatabase) wantTags(t *testing.T, when string, want ...string) {
	t.Helper()
	if got := db.see(t, "SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id"); !reflect.DeepEqual(got, append([]string{}, want...)) {
		t.Errorf("%s another connection sees the tags %v, want %v", when, got, want)
	}
}

func inRequest(t *testing.T, ctx context.Context, body func(ctx context.Context) error) {
	t.Helper()
	if err := rt.Middleware.Run(ctx, body); err != nil {
		t.Fatal(err)
	}
}

var errUndo = errors.New("undo")

// undone runs work in a transaction that fails after it.
func undone(t *testing.T, ctx context.Context, work func(ctx context.Context) error) {
	t.Helper()
	err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
		if err := work(tx); err != nil {
			return err
		}
		return errUndo
	})
	if err != errUndo { //nolint:errorlint // the failure of the function itself
		t.Errorf("the failure is %v, want that of the function", err)
	}
}

var (
	everyDatabase = []string{"sqlite", "postgres", "mysql"}
	servers       = []string{"postgres", "mysql"}
)

// breaks ends the session the statements of ctx run on, from outside.
func (db ownDatabase) breaks(t *testing.T, ctx context.Context) error {
	ask, end := "SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend(%v, 5000)"
	if db.kind == "mysql" {
		ask, end = "SELECT CONNECTION_ID() AS id", "KILL %v"
	}
	found, err := rt.DBModel.Execute(ctx, ask, nil)
	if err != nil {
		return err
	}
	ownExec(t, db.outside, fmt.Sprintf(end, found.Rows[0]["id"]))
	time.Sleep(100 * time.Millisecond)
	return nil
}

// @verifies TX-4, FR-040
func TestAConnectionThatBrokeBeforeTheBeginIsReplacedAndOneThatBreaksLaterIsNot(t *testing.T) {
	onOwnDatabases(t, []string{"postgres", "mysql"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		options := rt.DefaultTransactionOptions()
		options.RetryOnError, options.RetryLimit = false, 1
		inRequest(t, ctx, func(ctx context.Context) error {
			if err := db.breaks(t, ctx); err != nil {
				return err
			}
			runs := 0
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error { runs++; return db.createTag(tx, 900) }, options)
			if err != nil || runs != 1 {
				t.Errorf("a connection that broke before the BEGIN: %d runs, %v", runs, err)
			}
			db.wantTags(t, "after the transaction", "900")
			err = rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				runs++
				return errors.Join(db.createTag(tx, 901), db.breaks(t, tx), db.createTag(tx, 902))
			}, options)
			if err == nil || runs != 2 {
				t.Errorf("a connection that broke in the transaction: %d runs, %v", runs, err)
			}
			db.wantTags(t, "after the failure", "900")
			return nil
		})
	})
}

// @verifies TX-4, FR-033-03
func TestAConnectionThatWasGivenIsNotReplacedWhenItBreaks(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			runs := 0
			on := func(before, inside func(ctx context.Context) error) {
				options := rt.DefaultTransactionOptions()
				var err error
				if options.Connection, err = rt.DBModel.AcquireConnection(ctx); err != nil {
					t.Fatal(err)
				}
				if err := before(ctx); err != nil {
					t.Fatal(err)
				}
				err = rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					runs++
					if err := errors.Join(db.createTag(tx, 900), inside(tx)); err != nil {
						return err
					}
					return db.createTag(tx, 901)
				}, options)
				if err == nil {
					t.Error("a transaction on a connection that broke ended with success")
				}
			}
			breaks := func(ctx context.Context) error { return db.breaks(t, ctx) }
			stays := func(context.Context) error { return nil }
			on(breaks, stays)
			on(func(ctx context.Context) error {
				err := breaks(ctx)
				if _, failed := rt.DBModel.Execute(ctx, "SELECT 1 AS one", nil); failed == nil {
					t.Error("a statement on a connection that broke ended with success")
				}
				return err // the request has another one by now
			}, stays)
			if runs != 0 {
				t.Errorf("it broke before the BEGIN: %d runs", runs)
			}
			on(stays, breaks)
			if runs != 1 {
				t.Errorf("it broke in the transaction: %d runs", runs)
			}
			on(stays, func(ctx context.Context) error { // it breaks, and the ROLLBACK shows it
				if err := breaks(ctx); err != nil {
					return err
				}
				return errors.New("deadlock detected")
			})
			if runs != 2 {
				t.Errorf("it broke at a deadlock: %d runs", runs)
			}
			return nil
		})
		db.wantTags(t, "after the failures")
	})
}

// @verifies CONF-8, CONF-10
func TestTextGoesInUTF8WhateverEncodingTheDatabaseGivesItsClients(t *testing.T) {
	onOwnDatabases(t, []string{"postgres"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownExec(t, db.outside, "ALTER DATABASE "+ownWriter+" SET client_encoding = 'LATIN1'")
		ownSetConfig(t, db.writer, rt.DBConfigOptions{}) // connections made anew
		const text = "日本語é𠮷"
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				got, err := rt.DBModel.Execute(tx, "UPDATE conf_posts SET title = ? WHERE id = 10 RETURNING title", []any{text})
				if err == nil && got.Rows[0]["title"] != text {
					t.Errorf("read %q, want %q", got.Rows[0]["title"], text)
				}
				return err
			})
		})
		var bytes string
		if err := db.outside.QueryRow("SELECT encode(convert_to(title, 'UTF8'), 'hex') FROM conf_posts WHERE id = 10").Scan(&bytes); err != nil || bytes != fmt.Sprintf("%x", text) {
			t.Errorf("the database has %s, want %x (%v)", bytes, text, err)
		}
	})
}

// @verifies FR-008-02, FR-008-04, TX-9-01
func TestAWriteOutsideATransactionFailsAndSendsNothing(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		sent := []string{}
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					sent = append(sent, sql)
					return next(sql, args)
				}}).Descriptor())
				for name, write := range map[string]func(context.Context, int64) error{
					"create": db.createPost, "createMany": db.createTag, "update": db.renamePost, "updateMany": db.moveTag, "delete": db.removePost,
				} {
					err := write(ctx, 10)
					var failure *rt.SqlFailure
					if !errors.As(err, &failure) || failure.Kind != rt.KindWriteOutsideTransaction || !strings.Contains(err.Error(), "requires a transaction") {
						t.Errorf("%s: %v", name, err)
					}
				}
				return struct{}{}, nil
			}))
		})
		if len(sent) != 0 {
			t.Errorf("sent %q", sent)
		}
	})
}

// @verifies FR-008-03
func TestAWriteAmongTheReadsThatGoToTheWriterFailsAndSendsNothing(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		sent := []string{}
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					sent = append(sent, sql)
					return next(sql, args)
				}}).Descriptor())
				err := rt.DBModel.WithWriter(ctx, func(ctx context.Context) error { return db.createTag(ctx, 900) })
				var failure *rt.SqlFailure
				if !errors.As(err, &failure) || failure.Kind != rt.KindWriteInReadOnlyContext {
					t.Errorf("the write: %v", err)
				}
				return struct{}{}, nil
			}))
		})
		if len(sent) != 0 {
			t.Errorf("sent %q", sent)
		}
		db.wantTags(t, "after the write")
	})
}

// @verifies FR-007-03
func TestWithRollbackOnlyTheFunctionSeesItsWriteAndNoWriteIsKept(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		var tags []int64
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				err := db.createTag(tx, 900)
				var readErr error
				_, _, tags, readErr = db.user(tx)
				return errors.Join(err, readErr)
			}, rt.TransactionOptions{RollbackOnly: true})
		})
		if !slices.Equal(tags, []int64{900}) {
			t.Errorf("the function gives the tags %v, want [900]", tags)
		}
		db.wantTags(t, "after the transaction")
	})
}

// @verifies FR-006-01
func TestARequestOfAWebServerIsAScope(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, _ context.Context, db ownDatabase) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			err := rt.DBModel.Transaction(r.Context(), func(tx context.Context) error { return db.createTag(tx, 900) })
			name, _, tags, readErr := db.user(r.Context())
			fmt.Fprintf(w, "%s %v %v", name, tags, errors.Join(err, readErr))
		}))
		defer server.Close()
		answer, err := http.Get(server.URL)
		if err != nil {
			t.Fatal(err)
		}
		defer answer.Body.Close()
		if body, err := io.ReadAll(answer.Body); err != nil || string(body) != "writer [900] <nil>" {
			t.Errorf("the server answers %q %v", body, err)
		}
		db.wantTags(t, "after the request", "900")
	})
}

// @verifies FR-037-01, FR-037-03
func TestTwoDatabasesHaveConnectionsAndTransactionsOfTheirOwn(t *testing.T) {
	const insert, read = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, 10, 'new')", "SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id"
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		other, err := rt.DBModel.CreateDBBase(db.reader, rt.DBConfigOptions{Connection: "other"})
		if err != nil {
			t.Fatal(err)
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			wantBoth := func(when, want string) {
				t.Helper()
				mine, err := rt.DBModel.Query(ctx, read, nil)
				theirs, otherErr := other.Query(ctx, read, nil)
				if got := fmt.Sprint(mine, theirs, errors.Join(err, otherErr)); got != want+" <nil>" {
					t.Errorf("%s: %s, want %s", when, got, want)
				}
			}
			if session := map[string]string{"postgres": "SELECT pg_backend_pid() AS s", "mysql": "SELECT CONNECTION_ID() AS s"}[db.kind]; session != "" {
				mine, err := rt.DBModel.Query(ctx, session, nil)
				theirs, otherErr := other.Query(ctx, session, nil)
				if err != nil || otherErr != nil || fmt.Sprint(mine) == fmt.Sprint(theirs) {
					t.Errorf("the sessions are %v %v and %v %v", mine, err, theirs, otherErr)
				}
			}
			of := func(ctx context.Context, id int) error { return failureOf(rt.DBModel.Execute(ctx, insert, []any{id})) }
			ofOther := func(ctx context.Context, id int) error { return failureOf(other.Execute(ctx, insert, []any{id})) }
			if err := rt.DBModel.Transaction(ctx, func(tx context.Context) error { return of(tx, 900) }); err != nil {
				return err
			}
			wantBoth("after a transaction of the default database", "[map[id:900]] []")
			if err := other.Transaction(ctx, func(tx context.Context) error { return ofOther(tx, 901) }); err != nil {
				return err
			}
			wantBoth("after a transaction of the other", "[map[id:900]] [map[id:901]]")
			undone(t, ctx, func(tx context.Context) error { return of(tx, 902) })
			wantBoth("after a ROLLBACK of the default database", "[map[id:900]] [map[id:901]]")
			if err := other.Transaction(ctx, func(tx context.Context) error { return errors.Join(ofOther(tx, 903), errUndo) }); !errors.Is(err, errUndo) {
				t.Errorf("the failure of the other: %v", err)
			}
			wantBoth("after a ROLLBACK of the other", "[map[id:900]] [map[id:901]]")
			return nil
		})
		db.wantTags(t, "in the default database", "900")
	})
}

// ownRows is the rows a generated function gives, each as a pointer to it.
func ownRows(t *testing.T, ctx context.Context, kind, entry string, ids ...int) (rows []reflect.Value) {
	t.Helper()
	got, err := callEntry(ctx, kind, entry, map[string]any{"ids": ids})
	if err != nil {
		t.Fatal(err)
	}
	for i := range reflect.ValueOf(got).Len() {
		rows = append(rows, reflect.ValueOf(got).Index(i).Addr())
	}
	return rows
}

// ownRelation is one column of the rows of a relation, which is read of the row by its method.
func ownRelation(ctx context.Context, row reflect.Value, relation, column string) (string, error) {
	of, err := withRelations(ctx, row, map[string]any{relation: nil})
	if err != nil {
		return "", err
	}
	cells := []any{}
	for _, child := range of.(map[string]any)[relation].([]any) {
		cells = append(cells, child.(map[string]any)[column])
	}
	return canon(cells), nil
}

// @verifies FR-030-08, FR-037-02
func TestARelationToATableOfAnotherSchemaAndToOneOfAnotherDatabaseGivesItsRows(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		if _, err := rt.DBModel.CreateDBBase(db.reader, rt.DBConfigOptions{Connection: "other"}); err != nil {
			t.Fatal(err)
		}
		ownExec(t, openOwn(t, db.reader), "UPDATE conf_items SET id = id + 100")
		db.outside.SetMaxOpenConns(1) // a database is attached to a connection
		attach := map[string]string{
			"sqlite": "ATTACH DATABASE '" + filepath.Join(t.TempDir(), "other.db") + "' AS scp_other", "postgres": "CREATE SCHEMA scp_other", "mysql": "CREATE DATABASE scp_other",
		}[db.kind]
		if db.kind == "mysql" {
			ownExec(t, db.outside, "DROP DATABASE IF EXISTS scp_other")
		}
		ownExec(t, db.outside, attach, "CREATE TABLE scp_other.conf_badges (id INT PRIMARY KEY, member_id INT NOT NULL, label TEXT)",
			"INSERT INTO scp_other.conf_badges (id, member_id, label) VALUES (1, 1, 'gold'), (2, 2, 'tin'), (3, 1, 'iron')")
		inRequest(t, ctx, func(ctx context.Context) error {
			if db.kind == "sqlite" {
				if _, err := rt.DBModel.Execute(ctx, attach, nil); err != nil {
					return err
				}
			}
			got := ""
			for _, member := range ownRows(t, ctx, db.kind, "membersIn", 1, 2) {
				labels, err := ownRelation(ctx, member, "badges", "label")
				if err != nil {
					return err
				}
				ids, err := ownRelation(ctx, member, "otherItems", "id")
				if err != nil {
					return err
				}
				got += labels + ids
			}
			if want := `["gold","iron"][101,102]["tin"][103,104]`; got != want {
				t.Errorf("%s, want %s", got, want)
			}
			return nil
		})
	})
}

// @verifies FR-004-01, FR-004-04, FR-001-02
func TestARelationThatFailsDoesSoForEachUseThatWaitedAndTheNextUseReadsItAgain(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		var sent atomic.Int32
		_, _ = rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
			rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, statement string, args []any) (any, error) {
				if strings.Contains(statement, "conf_posts") {
					sent.Add(1)
					time.Sleep(100 * time.Millisecond) // the other uses wait by then
				}
				return next(statement, args)
			}}).Descriptor())
			inRequest(t, ctx, func(ctx context.Context) error {
				users := ownRows(t, ctx, db.kind, "usersIn", 1, 2, 3)
				// What eight uses at the same time are given.
				used := func(statements int32, want ...string) {
					t.Helper()
					got := make([]string, 8)
					var wg sync.WaitGroup
					for n := range got {
						wg.Go(func() {
							titles, err := ownRelation(ctx, users[n%3], "livePosts", "title")
							if err != nil && strings.Contains(err.Error(), "conf_posts") {
								titles = "failed"
							}
							got[n] = titles
						})
					}
					wg.Wait()
					for n := range got {
						if got[n] != want[n%3] {
							t.Errorf("use %d: %s, want %s", n, got[n], want[n%3])
						}
					}
					if sent.Load() != statements {
						t.Errorf("%d statements, want %d", sent.Load(), statements)
					}
				}
				ownExec(t, db.outside, "ALTER TABLE conf_posts RENAME TO conf_posts_away")
				used(1, "failed", "failed", "failed")
				ownExec(t, db.outside, "ALTER TABLE conf_posts_away RENAME TO conf_posts")
				used(2, `["writer"]`, `["writer"]`, "[]")
				used(2, `["writer"]`, `["writer"]`, "[]")
				return nil
			})
			return struct{}{}, nil
		})
	})
}

// @verifies FR-037-02
func TestARelationToAModelOfAnotherDatabaseGivesItsRows(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		if _, err := rt.DBModel.CreateDBBase(db.reader, rt.DBConfigOptions{Connection: "other"}); err != nil {
			t.Fatal(err)
		}
		keys := map[string]string{
			"sqlite": "IN (SELECT value FROM json_each(?))", "postgres": "= ANY(?::bigint[])",
			"mysql": "IN (SELECT j.v FROM JSON_TABLE(?, '$[*]' COLUMNS(v BIGINT PATH '$')) j)",
		}[db.kind]
		type post struct {
			author int64
			title  string
		}
		// The posts of the users of the default database, as a generated function reads them: in one statement that names `of`.
		posts := func(ctx context.Context, of *string) (string, error) {
			users, err := rt.Query(ctx, "SELECT id FROM conf_users ORDER BY id", nil, "", "", 0, 0, nil, []rt.Field{{Name: "id"}},
				func(r *rt.Reader) (int64, error) { id, _ := r.Int(0); return id, nil })
			if err != nil {
				return "", err
			}
			parents := make([]*int64, len(users))
			for i := range users {
				parents[i] = &users[i]
			}
			ids, err := rt.Distinct(ctx, parents)
			if err != nil {
				return "", err
			}
			children, err := rt.Query(ctx, "SELECT author_id, title FROM conf_posts WHERE author_id "+keys+" ORDER BY id", []any{ids}, "", "", 0, 0, &rt.F__ExecOptions{Db: of},
				[]rt.Field{{Name: "author_id"}, {Name: "title"}}, func(r *rt.Reader) (post, error) {
					author, _ := r.Int(0)
					title, _ := r.Text(1)
					return post{author, title}, nil
				})
			if err != nil {
				return "", err
			}
			type userPosts struct {
				user  int64
				posts []post
			}
			pairs := make([]userPosts, len(users))
			for i, user := range users {
				pairs[i].user = user
				for _, child := range children {
					if child.author == user {
						pairs[i].posts = append(pairs[i].posts, child)
					}
				}
			}
			return fmt.Sprint(pairs), nil
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			other := "other"
			for name, of := range map[string]*string{"reader": &other, "writer": nil} {
				want := fmt.Sprintf("[{1 [{1 %[1]s} {1 %[1]s}]} {2 [{2 %[1]s}]} {3 []}]", name)
				if got, err := posts(ctx, of); err != nil || got != want {
					t.Errorf("the posts of the %s: %s %v, want %s", name, got, err, want)
				}
			}
			return nil
		})
	})
}

// @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
func TestAnotherConnectionSeesTheRowsOfATransactionFromItsCommitOn(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		wantOwn := func(ctx context.Context) {
			t.Helper()
			if _, _, tags, err := db.user(ctx); err != nil || !reflect.DeepEqual(tags, []int64{900}) {
				t.Errorf("the request sees the tags %v %v, want [900]", tags, err)
			}
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				err := db.createTag(tx, 900)
				wantOwn(tx)
				db.wantTags(t, "before the commit")
				return err
			})
			db.wantTags(t, "after the commit", "900")
			wantOwn(ctx)
			return err
		})
	})
}

// @verifies FR-007-02, FR-007-04
func TestTheWritesOfAnInnerTransactionGoWhenTheOuterOneFails(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		nested := func(tx context.Context) error {
			return errors.Join(db.createTag(tx, 900), rt.DBModel.Transaction(tx, func(in context.Context) error { return db.createTag(in, 901) }))
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			undone(t, ctx, nested)
			db.wantTags(t, "after the failure")
			err := rt.DBModel.Transaction(ctx, nested)
			db.wantTags(t, "after the commit", "900", "901")
			return err
		})
	})
}

// @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
func TestOnceTheWriterWasUsedTheReadsOfTheRequestGoToIt(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownSetConfig(t, db.reader, rt.DBConfigOptions{WriterConfig: &db.writer})
		wantFrom := func(ctx context.Context, when, want string) error {
			name, title, _, err := db.user(ctx)
			if name != want || title != want {
				t.Errorf("%s: read from %q, and the relation from %q, want %q", when, name, title, want)
			}
			return err
		}
		for name, use := range map[string]func(ctx context.Context) error{
			"a transaction": func(ctx context.Context) error {
				return rt.DBModel.Transaction(ctx, func(tx context.Context) error { return wantFrom(tx, "in the transaction", "writer") })
			},
			"a read sent to the writer": func(ctx context.Context) error {
				return rt.DBModel.WithWriter(ctx, func(ctx context.Context) error { return wantFrom(ctx, "in WithWriter", "writer") })
			},
			"raw SQL that may write": func(ctx context.Context) error {
				return failureOf(rt.DBModel.Execute(ctx, "UPDATE conf_posts SET status = 'live' WHERE id = 10", nil))
			},
		} {
			inRequest(t, ctx, func(ctx context.Context) error {
				return errors.Join(wantFrom(ctx, "before "+name, "reader"), use(ctx), wantFrom(ctx, "after "+name, "writer"))
			})
		}
	})
}

// @verifies FR-005-01, FR-005-02
func TestTheRelationsTheTransactionsAndTheRawSQLOfARequestUseOneConnection(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		session := map[string]string{"postgres": "SELECT pg_backend_pid() AS s", "mysql": "SELECT CONNECTION_ID() AS s"}[db.kind]
		sessions := map[string]string{
			"postgres": "SELECT pid FROM pg_stat_activity WHERE datname = '" + ownWriter + "' AND pid <> pg_backend_pid()",
			"mysql":    "SELECT id FROM information_schema.processlist WHERE db = '" + ownWriter + "' AND id <> CONNECTION_ID()",
		}[db.kind]
		db.outside.SetMaxOpenConns(1)
		inRequest(t, ctx, func(ctx context.Context) error {
			used := []string{}
			note := func(ctx context.Context) error {
				_, _, _, err := db.user(ctx)
				rows, rawErr := rt.DBModel.Query(ctx, session, nil)
				if rawErr == nil {
					used = append(used, fmt.Sprint(rows[0]["s"]))
				}
				return errors.Join(err, rawErr)
			}
			err := errors.Join(note(ctx), rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				return errors.Join(note(tx), db.createTag(tx, 900))
			}), note(ctx))
			if open := db.see(t, sessions); len(used) != 3 || !reflect.DeepEqual(open, used[:1]) || used[1] != used[0] || used[2] != used[0] {
				t.Errorf("the request used the sessions %v, and has %v open", used, open)
			}
			return err
		})
	})
}

// @verifies FR-032-04, TX-10
func TestADeadlockIsTriedTheTimesThatAreSetAndItsFailureIsGiven(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		deadlock := deadlocks[db.kind]
		at := []time.Time{}
		run := func(options rt.TransactionOptions) error {
			at = at[:0]
			return rt.Middleware.Run(ctx, func(ctx context.Context) error {
				return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					at = append(at, time.Now())
					return failureOf(rt.DBModel.Execute(tx, deadlock, nil))
				}, options)
			})
		}
		options := rt.DefaultTransactionOptions()
		options.RetryLimit, options.RetryDurationMs = 3, 40
		if err := run(options); err == nil || !strings.Contains(err.Error(), "again") {
			t.Errorf("failure: %v", err)
		}
		if len(at) != 3 || at[1].Sub(at[0]) < 40*time.Millisecond || at[2].Sub(at[1]) < 80*time.Millisecond {
			t.Errorf("tried at %v", at)
		}
		options.RetryOnError = false
		if err := run(options); err == nil || len(at) != 1 {
			t.Errorf("without RetryOnError: %d times, %v", len(at), err)
		}
	})
}

type statementLog struct{ text string }

func (l *statementLog) Debug(msg string, args ...any) { l.text += fmt.Sprintln(msg, args) }
func (l *statementLog) Info(string, ...any)           {}
func (l *statementLog) Warn(string, ...any)           {}
func (l *statementLog) Error(string, ...any)          {}

// sentDB keeps the statements, with their params, that the runtime gives to database/sql: SQLite has no list of them.
type sentDB struct {
	db   *sql.DB
	sent *[][]any
}

func (d sentDB) Query(query string, args ...any) (*sql.Rows, error) {
	*d.sent = append(*d.sent, []any{query, args})
	return d.db.Query(query, args...)
}

func (d sentDB) Exec(query string, args ...any) (sql.Result, error) {
	*d.sent = append(*d.sent, []any{query, args})
	return d.db.Exec(query, args...)
}

// @verifies FR-022-03
func TestTheStatementAHookAndTheLoggerAreGivenIsTheOneTheDatabaseGets(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		last := map[string]string{
			"postgres": "SELECT query FROM pg_stat_activity WHERE datname = '" + ownWriter + "' AND pid <> pg_backend_pid()",
			"mysql": "SELECT p.sql_text FROM performance_schema.prepared_statements_instances p JOIN performance_schema.threads t ON t.thread_id = p.owner_thread_id" +
				" WHERE t.processlist_db = '" + ownWriter + "' AND t.processlist_id <> CONNECTION_ID()",
		}[db.kind]
		db.outside.SetMaxOpenConns(1)
		log := &statementLog{}
		ownSetConfig(t, db.writer, rt.DBConfigOptions{Logger: log})
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				var hooked string
				var params []any
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					hooked, params = sql, args
					return next(sql, args)
				}}).Descriptor())
				sent := [][]any{}
				if db.kind == "sqlite" {
					ctx = rt.BindLeafTransport(rt.ContextForDBCtx(ctx, sentDB{db.outside, &sent}), db.kind)
				}
				for i, call := range []func(context.Context) error{db.posts, db.postsByIDs} {
					log.text = ""
					if err := call(ctx); err != nil {
						return struct{}{}, err
					}
					if db.kind == "sqlite" {
						if got := sent[len(sent)-1]; !reflect.DeepEqual(got, []any{hooked, params}) {
							t.Errorf("the hook got %q %#v, the database %#v", hooked, params, got)
						}
					} else if got := db.see(t, last); !slices.Contains(got, hooked) {
						t.Errorf("the hook got %q %v, the database %q", hooked, params, got)
					}
					// The list of two is one parameter, and on MySQL one for each value.
					want := 1
					if db.kind == "mysql" {
						want += i
					}
					if len(params) != want {
						t.Errorf("the hook got the params %v", params)
					}
					if text := log.text; !strings.Contains(text, hooked) || !strings.Contains(text, fmt.Sprint(params)) {
						t.Errorf("the logger got %s, the hook %q %v", text, hooked, params)
					}
				}
				return struct{}{}, nil
			}))
		})
	})
}

// @verifies RAW-1-01, RAW-2-01, FR-008-05, FR-022-01, TX-9-1
func TestSQLWrittenByHandRunsAsAPartOfTheTransactionItIsIn(t *testing.T) {
	const insert, count = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, ?, ?)", "SELECT COUNT(*) AS n FROM conf_tags WHERE id >= ?"
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		add := func(ctx context.Context, id int) error {
			res, err := rt.DBModel.Execute(ctx, insert, []any{id, 10, "new"})
			if len(res.Rows) != 0 || res.RowCount != 1 {
				t.Errorf("a write gives %+v", res)
			}
			return err
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			work := func(tx context.Context) error {
				err := add(tx, 900)
				if rows, rerr := rt.DBModel.Query(tx, count, []any{900}); rerr != nil || fmt.Sprint(rows) != "[map[n:1]]" {
					t.Errorf("in the transaction: %v %v", rows, rerr)
				}
				db.wantTags(t, "before the commit")
				return err
			}
			undone(t, ctx, work)
			db.wantTags(t, "after the failure")
			err := rt.DBModel.Transaction(ctx, work)
			db.wantTags(t, "after the commit", "900")
			err = errors.Join(err, add(ctx, 901))
			if read, rerr := rt.DBModel.Execute(ctx, count, []any{900}); rerr != nil || fmt.Sprint(read.Rows, read.RowCount) != "[map[n:2]] 1" {
				t.Errorf("outside a transaction: %v %v", read, rerr)
			}
			db.wantTags(t, "after a write outside a transaction", "900", "901")
			return err
		})
	})
}

// @verifies FR-043-03, FR-043-05
func TestARowReadAgainIsAsItIsNow(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			for _, want := range []string{"writer", "changed"} {
				ownExec(t, db.outside, "UPDATE conf_users SET name = '"+want+"' WHERE id = 1")
				if name, _, _, err := db.user(ctx); err != nil || name != want {
					t.Errorf("read %q %v, want %q", name, err, want)
				}
			}
			ownExec(t, db.outside, "DELETE FROM conf_users WHERE id = 1")
			is, err := db.isUser(ctx)
			if is {
				t.Error("the row that is gone was read")
			}
			return err
		})
	})
}

// @verifies FR-043-04
func TestARelationIsAsItIsNowWhenItIsReadAgain(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			got, err := db.reread(ctx, func() { ownExec(t, db.outside, "INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')") })
			if want := [][]int64{{}, {}, {900}}; !reflect.DeepEqual(got, want) {
				t.Errorf("the new tags at first, after the change and once cleared: %v, want %v", got, want)
			}
			return err
		})
	})
}

// @verifies FR-006-03, FR-018-03
func TestTwoRequestsAtTheSameTimeAreApart(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		other := func(read func(ctx context.Context)) {
			done := make(chan struct{})
			go func() {
				defer close(done)
				inRequest(t, ctx, func(ctx context.Context) error { read(ctx); return nil })
			}()
			<-done
		}
		write := func(tx context.Context, during func(ctx context.Context)) error {
			return rt.DBModel.Transaction(tx, func(tx context.Context) error {
				defer other(during)
				return db.createTag(tx, 900)
			})
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			return write(ctx, func(ctx context.Context) {
				if _, _, tags, err := db.user(ctx); err != nil || len(tags) != 0 {
					t.Errorf("the other request sees the tags %v %v before the commit", tags, err)
				}
			})
		})
		ownSetConfig(t, db.reader, rt.DBConfigOptions{WriterConfig: &db.writer})
		inRequest(t, ctx, func(ctx context.Context) error {
			fromReader := func(ctx context.Context) {
				if name, title, _, err := db.user(ctx); err != nil || name != "reader" || title != "reader" {
					t.Errorf("the other request reads from %q and %q %v", name, title, err)
				}
			}
			err := rt.DBModel.Transaction(ctx, func(context.Context) error { other(fromReader); return nil })
			other(fromReader)
			name, _, _, readErr := db.user(ctx)
			if name != "writer" {
				t.Errorf("the request that used the writer reads from %q", name)
			}
			return errors.Join(err, readErr)
		})
	})
}

// @verifies FR-008-01
func TestAWriteAndTheReadsOfWhatItWroteGoToTheWriterInTheTransaction(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownSetConfig(t, db.reader, rt.DBConfigOptions{WriterConfig: &db.writer})
		write := func(tx context.Context) error {
			err := db.createTag(tx, 900)
			name, title, tags, readErr := db.user(tx)
			if name != "writer" || title != "writer" || !slices.Equal(tags, []int64{900}) {
				t.Errorf("the transaction reads %q, %q and the tags %v", name, title, tags)
			}
			return errors.Join(err, readErr)
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			undone(t, ctx, write)
			db.wantTags(t, "after the transaction that was undone")
			return rt.DBModel.Transaction(ctx, write)
		})
		db.wantTags(t, "after the transaction", "900")
	})
}

// @verifies FR-032-05
func TestADuplicateKeyIsNotTriedAgain(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		tries := 0
		err := rt.Middleware.Run(ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				tries++
				return errors.Join(db.createTag(tx, 900), failureOf(rt.DBModel.Execute(tx, "INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'again')", nil)))
			})
		})
		if err == nil || tries != 1 {
			t.Errorf("%d tries, %v", tries, err)
		}
		db.wantTags(t, "after the failure")
	})
}

// @verifies FR-005-03, FR-005-05
func TestARequestTakesTheConnectionsItUsesAndGivesThemBack(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		// With one connection to each database, a request that took one that is not given back fails after a second.
		reader, writer, one := db.reader, db.writer, 1
		reader.Max, writer.Max, reader.Timeout, writer.Timeout = &one, &one, &one, &one
		ownSetConfig(t, reader, rt.DBConfigOptions{WriterConfig: &writer})
		read := func(ctx context.Context) error { return failureOf(db.isUser(ctx)) }
		write := func(ctx context.Context) error { return rt.DBModel.Transaction(ctx, read) }
		request := func(use func(ctx context.Context) error, end func(context.CancelFunc) error) error {
			ctx, cancel := context.WithCancel(ctx)
			defer cancel()
			return rt.Middleware.Run(ctx, func(ctx context.Context) error {
				if err := use(ctx); err != nil {
					t.Error(err)
				}
				return end(cancel)
			})
		}
		succeed := func(context.CancelFunc) error { return nil }
		for name, end := range map[string]func(context.CancelFunc) error{
			"success": succeed, "failure": func(context.CancelFunc) error { return errUndo }, "cancellation": func(cancel context.CancelFunc) error { cancel(); return nil },
		} {
			for _, use := range []func(ctx context.Context) error{read, write} {
				if err := request(use, end); err != nil && !errors.Is(err, errUndo) && !errors.Is(err, context.Canceled) {
					t.Errorf("%s: %v", name, err)
				}
			}
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(context.Context) error { return request(read, succeed) }) // the writer is taken
		})
	})
}

// A transaction that runs when the request is cancelled is carried through, and gives its connection back.
// @verifies FR-005-05, REQ-2
func TestATransactionIsCarriedThroughWhenItsRequestIsCancelled(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		config, one := db.writer, 1
		config.Max, config.Timeout = &one, &one
		ownSetConfig(t, config, rt.DBConfigOptions{})
		cancelled, cancel := context.WithCancel(ctx)
		defer cancel()
		err := rt.Middleware.Run(cancelled, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				if err := db.createTag(tx, 900); err != nil {
					return err
				}
				cancel()
				return db.createTag(tx, 901)
			})
		})
		if err != nil {
			t.Errorf("the transaction of the cancelled request: %v", err)
		}
		db.wantTags(t, "after the cancellation", "900", "901")
		inRequest(t, ctx, func(ctx context.Context) error { // on the one connection
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error { return db.createTag(tx, 902) })
		})
	})
}

// @verifies GEN-14-04
func TestAGeneratedReadKeepsEachValueUnderItsNameWhenTheColumnsMove(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		config, one := db.writer, 1
		config.Max = &one
		ownSetConfig(t, config, rt.DBConfigOptions{})
		ownExec(t, db.outside,
			"CREATE TABLE accounts_extra (id INT, email VARCHAR(9), name VARCHAR(9), note VARCHAR(9))",
			"INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x')")
		// `email` goes to the end, and the columns after it move to the front; then a column goes first (MySQL), and one goes.
		moves := [][]string{{"DROP COLUMN email", "ADD COLUMN email VARCHAR(9)"}}
		if db.kind == "mysql" {
			moves = append(moves, []string{"ADD COLUMN early VARCHAR(9) DEFAULT 'early' FIRST"})
		}
		moves = append(moves, []string{"DROP COLUMN note"})
		text := func(p *string) string {
			if p == nil {
				return "<nil>"
			}
			return *p
		}
		read := func(ctx context.Context) (got string, err error) {
			rows, err := selectstar.Extra(ctx)
			for _, r := range rows {
				got += fmt.Sprintf("%d %s %s;", r.Id, text(r.Email), text(r.Name))
			}
			return got, err
		}
		inTransaction := func(ctx context.Context) (got string, err error) {
			err = rt.DBModel.Transaction(ctx, func(tx context.Context) (err error) { got, err = read(tx); return err })
			return got, err
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			check := func(move []string, times int) {
				for _, run := range []func(context.Context) (string, error){read, inTransaction} {
					for range times {
						if got, err := run(ctx); err != nil || got != "1 e1 n1;" {
							t.Errorf("after %q: %q %v", move, got, err)
						}
					}
				}
			}
			check(nil, 8)
			for _, move := range moves {
				for _, change := range move {
					ownExec(t, db.outside, "ALTER TABLE accounts_extra "+change)
				}
				ownExec(t, db.outside, "UPDATE accounts_extra SET email = 'e1'")
				check(move, 3)
			}
			return nil
		})
	})
}

// @verifies SQL-4, PERF-1-1
func TestTheReadsGoOnWhileColumnsAreAddedAndDropped(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		config, one := db.writer, 1
		config.Max = &one
		ownSetConfig(t, config, rt.DBConfigOptions{})
		read := func(ctx context.Context) (string, error) {
			rows, err := rt.DBModel.Query(ctx, "SELECT * FROM conf_users WHERE id = ?", []any{1})
			return fmt.Sprint(rows), err
		}
		runs := map[string]func(ctx context.Context) (string, error){
			"outside a transaction": read,
			"in a transaction": func(ctx context.Context) (got string, err error) {
				err = rt.DBModel.Transaction(ctx, func(tx context.Context) (err error) { got, err = read(tx); return err })
				return got, err
			},
		}
		for name, run := range runs {
			inRequest(t, ctx, func(ctx context.Context) error {
				first, err := read(ctx)
				for _, change := range []string{"ADD COLUMN extra INT", "DROP COLUMN extra"} {
					ownExec(t, db.outside, "ALTER TABLE conf_users "+change)
					for range 3 {
						got, err := run(ctx)
						if err != nil || strings.Contains(got, "extra:<nil>") != strings.HasPrefix(change, "ADD") || strings.Replace(got, "extra:<nil> ", "", 1) != first {
							t.Errorf("%s, after %s: %s %v", name, change, got, err)
						}
					}
				}
				return err
			})
		}
	})
}

// @verifies TX-8, SQL-4
func TestAProcedureThatSavedAPartAndFailedIsNotCalledAgain(t *testing.T) {
	onOwnDatabases(t, []string{"postgres"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownExec(t, db.outside, "CREATE PROCEDURE own_p() LANGUAGE plpgsql AS $$ BEGIN INSERT INTO conf_tags (id, post_id, label) SELECT COALESCE(MAX(id), 899) + 1, 10, 'p' FROM conf_tags WHERE id >= 900; COMMIT; PERFORM * FROM no_such_table; END $$")
		inRequest(t, ctx, func(ctx context.Context) error {
			for range 3 {
				if _, err := rt.DBModel.Execute(ctx, "CALL own_p()", nil); err == nil || !strings.Contains(err.Error(), "no_such_table") {
					t.Errorf("%v", err)
				}
			}
			return nil
		})
		db.wantTags(t, "after three calls", "900", "901", "902")
	})
}

// @verifies FR-036-04
func TestRawSQLReachesTheReaderWhenItHasTheFormOfAReadAndTheWriterWhenItMayWrite(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownSetConfig(t, db.reader, rt.DBConfigOptions{WriterConfig: &db.writer})
		const from = "FROM conf_users WHERE id = 1"
		writes := []string{"DELETE " + from + " RETURNING name AS n"}
		if db.kind != "sqlite" {
			writes = append([]string{"SELECT name AS n " + from + " FOR UPDATE", "SELECT name AS n " + from + " FOR SHARE"}, writes...)
		}
		reads := []string{"SELECT name AS n " + from, "SELECT LOWER(name) AS n " + from, "WITH u AS (SELECT name " + from + ") SELECT name AS n FROM u"}
		for i, sql := range append(reads, writes...) {
			want := "[map[n:reader]]"
			if i >= len(reads) {
				want = "[map[n:writer]]"
			}
			inRequest(t, ctx, func(ctx context.Context) error {
				rows, err := rt.DBModel.Query(ctx, sql, nil)
				if fmt.Sprint(rows) != want {
					t.Errorf("%s: %v, want %s", sql, rows, want)
				}
				return err
			})
		}
	})
}

// @verifies FR-036-04
func TestASelectWithIntoReachesTheWriter(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownSetConfig(t, db.reader, rt.DBConfigOptions{WriterConfig: &db.writer})
		sent := map[string][2]string{
			"postgres": {"SELECT name AS n INTO TEMP own_into FROM conf_users WHERE id = 1", "SELECT n FROM own_into"},
			"mysql":    {"SELECT name INTO @own_into FROM conf_users WHERE id = 1", "SELECT @own_into AS n"},
		}[db.kind]
		inRequest(t, ctx, func(ctx context.Context) error {
			if _, err := rt.DBModel.Execute(ctx, sent[0], nil); err != nil {
				return err
			}
			rows, err := rt.DBModel.Query(ctx, sent[1], nil)
			if fmt.Sprint(rows) != "[map[n:writer]]" {
				t.Errorf("read %v", rows)
			}
			return err
		})
	})
}

// @verifies FR-006-02
func TestSQLOutsideARequestIsAnErrorAndATransactionIsARequestOfItsOwn(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		_, _, _, readErr := db.user(ctx)
		for name, err := range map[string]error{"raw SQL": failureOf(rt.DBModel.Execute(ctx, "SELECT 1 AS one", nil)), "a read": readErr} {
			if outside := (rt.SqlOutsideScopeError{}); !errors.As(err, &outside) {
				t.Errorf("%s outside a request: %v", name, err)
			}
		}
		if err := rt.DBModel.Transaction(ctx, func(tx context.Context) error { return db.createTag(tx, 900) }); err != nil {
			t.Error(err)
		}
		err := rt.DBModel.WithWriter(ctx, func(ctx context.Context) error {
			_, _, tags, err := db.user(ctx)
			if !slices.Equal(tags, []int64{900}) {
				t.Errorf("a read sent to the writer gives the tags %v", tags)
			}
			return err
		})
		if err != nil {
			t.Error(err)
		}
		db.wantTags(t, "after the transaction", "900")
	})
}

// @verifies FR-032-01
func TestAWriteWhoseConnectionIsLostIsNotSentAgain(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ask, end, sleep := "SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend(%v, 5000)", "pg_sleep(1)"
		if db.kind == "mysql" {
			ask, end, sleep = "SELECT CONNECTION_ID() AS id", "KILL %v", "(SELECT SLEEP(1)) AS s"
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			found, err := rt.DBModel.Execute(ctx, ask, nil)
			if err != nil {
				return err
			}
			ended := make(chan error, 1)
			go func() {
				time.Sleep(300 * time.Millisecond)
				ended <- failureOf(db.outside.Exec(fmt.Sprintf(end, found.Rows[0]["id"])))
			}()
			if failureOf(rt.DBModel.Execute(ctx, "INSERT INTO conf_tags (id, post_id, label) SELECT 900, 10, 'w' FROM "+sleep, nil)) == nil {
				t.Error("the write did not fail")
			}
			return <-ended
		})
		db.wantTags(t, "after the failure") // sent again, it would have been saved
	})
}

// @verifies FR-043-01, CRUD-9-01
func TestARowReadWithForUpdateIsLockedUntilTheTransactionEnds(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		for _, read := range []func(context.Context) error{db.lockPost, db.lockByID} {
			rowIsLocked(t, ctx, db, read)
		}
	})
}

func rowIsLocked(t *testing.T, ctx context.Context, db ownDatabase, read func(context.Context) error) {
	t.Helper()
	rename := func(id int) error {
		return failureOf(db.outside.Exec(fmt.Sprintf("UPDATE conf_posts SET title = 'other' WHERE id = %d", id)))
	}
	renamed := make(chan error, 1)
	inRequest(t, ctx, func(ctx context.Context) error {
		return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
			if err := read(tx); err != nil {
				return err
			}
			go func() { renamed <- rename(10) }()
			if db.kind != "sqlite" { // which locks the writes to every row
				if err := rename(12); err != nil { // a row that was not read
					return err
				}
			}
			select {
			case err := <-renamed:
				t.Errorf("another connection wrote the row before the transaction ended: %v", err)
				renamed <- err
			case <-time.After(300 * time.Millisecond):
			}
			return nil
		})
	})
	if err := <-renamed; err != nil {
		t.Error(err)
	}
	if got := db.see(t, "SELECT title FROM conf_posts WHERE id = 10"); !slices.Equal(got, []string{"other"}) {
		t.Errorf("the title after the transaction: %v", got)
	}
}

// @verifies FR-043-01, CRUD-9-02
func TestARowReadWithForShareIsSharedWithAnotherReadAndAWriteOfItWaits(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		shared := make(chan error, 1)
		written := make(chan error, 1)
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				if err := db.sharePost(tx); err != nil {
					return err
				}
				go func() {
					shared <- failureOf(db.outside.Exec("SELECT id FROM conf_posts WHERE id = 10 FOR SHARE"))
					written <- failureOf(db.outside.Exec("UPDATE conf_posts SET title = 'other' WHERE id = 10"))
				}()
				select {
				case err := <-shared:
					if err != nil {
						return err
					}
				case <-time.After(10 * time.Second):
					t.Error("another shared lock waited")
					return nil
				}
				select {
				case err := <-written:
					t.Errorf("another connection wrote the row before the transaction ended: %v", err)
					written <- err
				case <-time.After(300 * time.Millisecond):
				}
				return nil
			})
		})
		if err := <-written; err != nil {
			t.Error(err)
		}
		if got := db.see(t, "SELECT title FROM conf_posts WHERE id = 10"); !slices.Equal(got, []string{"other"}) {
			t.Errorf("the title after the transaction: %v", got)
		}
	})
}

// @verifies RAW-2-2
func TestRawSQLSetsAndReleasesASavepointOnMySQL(t *testing.T) {
	onOwnDatabases(t, []string{"mysql"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				if err := db.createTag(tx, 900); err != nil {
					return err
				}
				if _, err := rt.DBModel.Execute(tx, "SAVEPOINT s", nil); err != nil {
					return err
				}
				if err := db.createTag(tx, 901); err != nil {
					return err
				}
				_, err := rt.DBModel.Execute(tx, "RELEASE SAVEPOINT s", nil)
				return err
			})
		})
		db.wantTags(t, "after the savepoint was released", "900", "901")
	})
}

// @verifies SQL-1-2
func TestTheValuesOfNumberedPlaceholdersGoByTheirNumbersOnPostgres(t *testing.T) {
	onOwnDatabases(t, []string{"postgres"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			for _, c := range []struct {
				sql    string
				params []any
				want   string
			}{
				{"SELECT $2::int AS a, $1::int AS b", []any{1, 2}, "[map[a:2 b:1]]"},
				{"SELECT $2::int - $1::int AS d, $1::int + $1::int AS s", []any{1, 5}, "[map[d:4 s:2]]"},
			} {
				if rows, err := rt.DBModel.Query(ctx, c.sql, c.params); err != nil || fmt.Sprint(rows) != c.want {
					t.Errorf("%s: %v, %v", c.sql, rows, err)
				}
			}
			return nil
		})
	})
}

// @verifies SEC-2
func TestAFailureOnMySQLHoldsNeitherTheStatementNorItsValues(t *testing.T) {
	onOwnDatabases(t, []string{"mysql"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			_, err := rt.DBModel.Query(ctx, "SELECT nope_column FROM conf_tags WHERE label = ?", []any{"a-secret-value"})
			if err == nil {
				t.Fatal("the statement did not fail")
			}
			if text := fmt.Sprintf("%+v", err); !strings.Contains(text, "Unknown column 'nope_column'") || strings.Contains(text, "a-secret-value") || strings.Contains(text, "conf_tags") {
				t.Errorf("the failure: %s", text)
			}
			return nil
		})
	})
}

// @verifies FR-043-01, CRUD-9-01, TX-14
func TestALockIsRefusedAtOnceInATransactionThatHasReadOnSqlite(t *testing.T) {
	onOwnDatabases(t, []string{"sqlite"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownExec(t, db.outside, "PRAGMA journal_mode = WAL")
		inRequest(t, ctx, func(ctx context.Context) error {
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				if err := db.posts(tx); err != nil {
					return err
				}
				ownExec(t, db.outside, "UPDATE conf_posts SET title = 'other' WHERE id = 10")
				return db.lockPost(tx)
			})
			var failure *rt.SqlFailure
			if !errors.As(err, &failure) || failure.Kind != rt.KindRetryable {
				t.Errorf("a lock after a write of another connection: %v", err)
			}
			return nil
		})
	})
}

// @verifies MDB-1-01, FR-037-01, FR-037-03
func TestATransactionOfAnotherDatabaseEndsByItself(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		other, err := rt.DBModel.CreateDBBase(db.reader, rt.DBConfigOptions{Connection: "other"})
		if err != nil {
			t.Fatal(err)
		}
		inOther := func(ctx context.Context) error {
			return other.Transaction(ctx, func(tx context.Context) error {
				_, err := other.Execute(tx, "INSERT INTO conf_tags (id, label, post_id) VALUES (901, 'other', 10)", nil)
				return err
			})
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			undone(t, ctx, func(tx context.Context) error {
				return errors.Join(db.createTag(tx, 900), inOther(tx), db.createTag(tx, 902))
			})
			read, err := other.Query(ctx, "SELECT id FROM conf_tags WHERE id >= 900", nil)
			if err != nil || len(read) != 1 {
				t.Errorf("the other database has the rows %v, %v", read, err)
			}
			return nil
		})
		db.wantTags(t, "after the outer one was undone")
	})
}

// @verifies TX-10-4, TX-1, TX-10
func TestAFunctionThatSavedItsWritesItselfIsNotRunAgain(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		saves := []string{"COMMIT", "-- app\nCOMMIT /* go to end */"}
		if db.kind == "mysql" {
			saves = append(saves, "CREATE TABLE own_t (id INT)", "CREATE TABLE conf_tags (id INT)") // the second is there already
		}
		for _, statement := range saves {
			ownExec(t, db.outside, "DELETE FROM conf_tags WHERE id >= 900")
			runs := 0
			options := rt.DefaultTransactionOptions()
			options.RetryDurationMs = 1
			deadlock := errors.New("deadlock detected")
			err := rt.Middleware.Run(ctx, func(ctx context.Context) error {
				return rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					runs++
					err := db.createTag(tx, 900)
					_, _ = rt.DBModel.Execute(tx, statement, nil)
					return errors.Join(err, deadlock)
				}, options)
			})
			if !errors.Is(err, deadlock) || runs != 1 {
				t.Errorf("%s: %d runs, %v", statement, runs, err)
			}
			db.wantTags(t, "after "+statement, "900")
		}
	})
}

// PostgreSQL undoes the whole transaction on the failure of a statement; the others undo the statement alone.
// @verifies TX-10-4, TX-13, FR-007-01
func TestAFailureHandledBeforeACommitOfItsOwnIsToldThatNothingWasSaved(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ends := []string{"COMMIT", "/* app */ COMMIT"}
		if db.kind != "sqlite" {
			ends = append(ends, "COMMIT AND CHAIN")
		}
		for _, end := range ends {
			ownExec(t, db.outside, "DELETE FROM conf_tags WHERE id >= 900")
			runs := 0
			fails := func(tx context.Context) error {
				if db.createTag(tx, 900) == nil {
					return errors.New("the second write of a key did not fail")
				}
				return nil
			}
			inRequest(t, ctx, func(ctx context.Context) error {
				err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					runs++
					return errors.Join(db.createTag(tx, 900), fails(tx), failureOf(rt.DBModel.Execute(tx, end, nil)))
				})
				var failure *rt.SqlFailure
				if lost := errors.As(err, &failure) && failure.Kind == "transaction_rolled_back"; lost != (db.kind == "postgres") || (err != nil && !lost) || runs != 1 {
					t.Errorf("%s: %d runs, %v", end, runs, err)
				}
				if db.kind == "postgres" {
					db.wantTags(t, "after "+end)
				} else {
					db.wantTags(t, "after "+end, "900")
				}
				ownExec(t, db.outside, "DELETE FROM conf_tags WHERE id >= 900")
				// A savepoint keeps the transaction
				err = rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					run := func(sql string) error { return failureOf(rt.DBModel.Execute(tx, sql, nil)) }
					return errors.Join(db.createTag(tx, 900), run("SAVEPOINT s"), fails(tx), run("ROLLBACK TO SAVEPOINT s"), run(end))
				})
				db.wantTags(t, "after a savepoint and "+end, "900")
				return err
			})
		}
	})
}

// @verifies TX-10-4, TX-1, TX-13
func TestAFunctionThatSavedAPartAndHandledADeadlockAfterItIsNotRunAgain(t *testing.T) {
	for _, last := range []string{"", "COMMIT"} {
		onOwnDatabases(t, []string{"postgres", "mysql"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
			runs := 0
			options := rt.DefaultTransactionOptions()
			options.RetryDurationMs = 1
			inRequest(t, ctx, func(ctx context.Context) error {
				err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					runs++
					run := func(sql string) error { return failureOf(rt.DBModel.Execute(tx, sql, nil)) }
					err := errors.Join(db.createTag(tx, 900), run("COMMIT AND CHAIN"), db.createTag(tx, 901))
					if run(deadlocks[db.kind]) == nil {
						err = errors.New("the deadlock did not fail")
					}
					if last != "" {
						err = errors.Join(err, run(last))
					}
					return err
				}, options)
				var failure *rt.SqlFailure
				if !errors.As(err, &failure) || failure.Kind != "transaction_rolled_back" || runs != 1 {
					t.Errorf("%q: %d runs, %v", last, runs, err)
				}
				db.wantTags(t, "after the failure", "900")
				return nil
			})
		})
	}
}

// @verifies TX-1, FR-007-01
func TestARollbackToASavepointOfItsOwnLeavesTheTransactionOpen(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				run := func(sql string) error { return failureOf(rt.DBModel.Execute(tx, sql, nil)) }
				err := errors.Join(db.createTag(tx, 900), run("SAVEPOINT s"), db.createTag(tx, 901), run("ROLLBACK\nTO SAVEPOINT s"), db.createTag(tx, 902))
				db.wantTags(t, "before the commit")
				return err
			})
			db.wantTags(t, "after the commit", "900", "902")
			return err
		})
	})
}

// @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
func TestAfterAnEndOfItsOwnTheFunctionWritesInNoTransactionButTheNextOne(t *testing.T) {
	for end, saved := range map[string][]string{"COMMIT": {"900"}, "/* app */ ROLLBACK": {}} {
		onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
			ended := func(tx context.Context) error {
				return errors.Join(db.createTag(tx, 900), failureOf(rt.DBModel.Execute(tx, end, nil)))
			}
			inRequest(t, ctx, func(ctx context.Context) error {
				forget := func() { ownExec(t, db.outside, "DELETE FROM conf_tags WHERE id >= 900") }
				for _, write := range []func(tx context.Context) error{
					func(tx context.Context) error { return db.createTag(tx, 901) },
					func(tx context.Context) error {
						return failureOf(rt.DBModel.Execute(tx, "DELETE FROM conf_tags", nil))
					},
				} {
					err := rt.DBModel.Transaction(ctx, func(tx context.Context) error { return errors.Join(ended(tx), write(tx)) })
					var failure *rt.SqlFailure
					if !errors.As(err, &failure) || failure.Kind != rt.KindWriteOutsideTransaction || !strings.Contains(err.Error(), "ended its transaction") {
						t.Errorf("a write after %s: %v", end, err)
					}
					db.wantTags(t, "after the failure", saved...)
					forget()
				}
				err := rt.DBModel.Transaction(ctx, func(tx context.Context) error {
					err := ended(tx)
					_, _, tags, readErr := db.user(tx)
					if fmt.Sprint(tags) != fmt.Sprint(saved) {
						t.Errorf("after %s the function reads the tags %v, want %v", end, tags, saved)
					}
					return errors.Join(err, readErr)
				})
				forget()
				undone(t, ctx, func(tx context.Context) error {
					return errors.Join(ended(tx), failureOf(rt.DBModel.Execute(tx, "BEGIN", nil)), db.createTag(tx, 901))
				})
				db.wantTags(t, "after the failure of another BEGIN", saved...)
				forget()
				err = errors.Join(err, rt.DBModel.Transaction(ctx, ended))
				db.wantTags(t, "after "+end, saved...)
				err = errors.Join(err, rt.DBModel.Transaction(ctx, func(tx context.Context) error { return db.createTag(tx, 901) }))
				db.wantTags(t, "after the next transaction", append(append([]string{}, saved...), "901")...)
				return err
			})
		})
	}
}

// A temporary table is of the connection that made it, and hides the table of its name.
// @verifies FR-005-01, FR-005-02
func TestOnSqliteTheRelationsTheTransactionsAndTheRawSQLUseOneConnection(t *testing.T) {
	onOwnDatabases(t, []string{"sqlite"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			if err := failureOf(rt.DBModel.Execute(ctx, "CREATE TEMP TABLE conf_tags AS SELECT 950 AS id, 10 AS post_id, 'temp' AS label", nil)); err != nil {
				return err
			}
			read := func(ctx context.Context) error {
				_, _, tags, err := db.user(ctx)
				raw, rawErr := rt.DBModel.Query(ctx, "SELECT id FROM conf_tags WHERE id >= 900", nil)
				if !reflect.DeepEqual(tags, []int64{950}) || len(raw) != 1 {
					t.Errorf("the relation gives the tags %v, and raw SQL %d rows", tags, len(raw))
				}
				return errors.Join(err, rawErr)
			}
			return errors.Join(read(ctx), rt.DBModel.Transaction(ctx, read))
		})
		db.wantTags(t, "after the request")
	})
}

// @verifies FR-032-03
func TestAConnectionLostAtTheCommitIsNotTriedAgain(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ask, end := "SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend(%v, 5000)"
		if db.kind == "mysql" {
			ask, end = "SELECT CONNECTION_ID() AS id", "KILL %v"
		}
		runs, id := 0, any(nil)
		_, err := rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
			rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
				if sql == "COMMIT" {
					ownExec(t, db.outside, fmt.Sprintf(end, id))
				}
				return next(sql, args)
			}}).Descriptor())
			return struct{}{}, rt.DBModel.Transaction(ctx, func(tx context.Context) error {
				runs++
				found, err := rt.DBModel.Execute(tx, ask, nil)
				if err != nil {
					return err
				}
				id = found.Rows[0]["id"]
				return db.createTag(tx, 900)
			})
		})
		if err == nil || runs != 1 {
			t.Errorf("%d runs, %v", runs, err)
		}
		db.wantTags(t, "after the failure")
	})
}

// @verifies CRUD-4-1
func TestAMiddlewareIsGivenTheWriteMySQLIsSentWithoutReturning(t *testing.T) {
	onOwnDatabases(t, []string{"mysql"}, func(t *testing.T, ctx context.Context, db ownDatabase) {
		var writes []string
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					if strings.HasPrefix(sql, "DELETE") {
						writes = append(writes, sql)
					}
					return next(sql, args)
				}}).Descriptor())
				undone(t, ctx, func(tx context.Context) error { return failureOf(my.RemovePostsByAuthorReturning(tx, 1)) })
				return struct{}{}, nil
			}))
		})
		if len(writes) != 1 || strings.Contains(writes[0], "RETURNING") {
			t.Errorf("the middleware got %q", writes)
		}
	})
}

// @verifies TX-10-3, TX-10-03
func TestATransactionAfterABeginOfTheApplicationIsNotBegunAndThatTransactionStays(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			run := func(sql string) error { return failureOf(rt.DBModel.Execute(ctx, sql, nil)) }
			work := func(tx context.Context) error { return db.createTag(tx, 901) }
			refused := func(ctx context.Context, options ...rt.TransactionOptions) {
				t.Helper()
				if err := rt.DBModel.Transaction(ctx, work, options...); err == nil || !strings.Contains(err.Error(), "within a transaction") {
					t.Errorf("a transaction inside that of the application: %v", err)
				}
			}
			err := errors.Join(run("/* app */ begin"), run("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)"))
			refused(ctx)
			if _, _, tags, readErr := db.user(ctx); readErr != nil || fmt.Sprint(tags) != "[900]" {
				t.Errorf("the transaction of the application reads the tags %v, %v", tags, readErr)
			}
			err = errors.Join(err, run("ROLLBACK"))
			db.wantTags(t, "after the ROLLBACK")

			conn, takeErr := rt.DBModel.AcquireConnection(ctx)
			err = errors.Join(err, takeErr, run("BEGIN"))
			refused(ctx)
			refused(ctx, rt.TransactionOptions{Connection: conn})
			err = errors.Join(err, run("COMMIT"), rt.DBModel.Transaction(ctx, work, rt.TransactionOptions{Connection: conn}))
			db.wantTags(t, "after the next transaction", "901")

			// MySQL ends it before it creates a table
			err = errors.Join(err, run("BEGIN"), run("CREATE TABLE conf_own (id INT)"))
			if db.kind == "mysql" {
				err = errors.Join(err, rt.DBModel.Transaction(ctx, func(context.Context) error { return nil }))
			} else {
				refused(ctx)
			}
			return errors.Join(err, run("COMMIT"))
		})
	})
}

// @verifies TX-10-3
func TestATransactionTheApplicationLeftOpenEndsWithItsRequest(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			run := func(sql string) error { return failureOf(rt.DBModel.Execute(ctx, sql, nil)) }
			return errors.Join(run("BEGIN"), run("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)"))
		})
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(tx context.Context) error { return db.createTag(tx, 901) })
		})
		db.wantTags(t, "after the next request", "901")
	})
}
