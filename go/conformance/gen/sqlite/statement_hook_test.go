package conformance

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// sentDriver is the SQLite driver, and what it was given: SQLite keeps no list of the statements it ran.
type sentDriver struct {
	driver.Driver
	sent *[]sentStatement
}

type sentStatement struct {
	sql    string
	params []any
}

type sentConn struct {
	driver.Conn
	sent *[]sentStatement
}

func (d sentDriver) Open(name string) (driver.Conn, error) {
	conn, err := d.Driver.Open(name)
	return sentConn{conn, d.sent}, err
}

func (c sentConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	params := make([]any, len(args))
	for i, arg := range args {
		params[i] = arg.Value
	}
	*c.sent = append(*c.sent, sentStatement{query, params})
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, query, args)
}

type linesLog struct{ lines []string }

func (l *linesLog) Debug(msg string, args ...any) {
	l.lines = append(l.lines, fmt.Sprintln(msg, args))
}
func (l *linesLog) Info(string, ...any)  {}
func (l *linesLog) Warn(string, ...any)  {}
func (l *linesLog) Error(string, ...any) {}

// @verifies FR-022-03
func TestTheStatementAHookAndTheLoggerAreGivenIsTheOneSent_sqlite(t *testing.T) {
	plain, err := rt.OpenSqlite(filepath.Join(t.TempDir(), "own.db"), rt.SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer plain.Close()
	var sent []sentStatement
	sql.Register("sqlite-sent", sentDriver{plain.Driver(), &sent})
	db, err := sql.Open("sqlite-sent", filepath.Join(t.TempDir(), "sent.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE conf_posts (id INT PRIMARY KEY, author_id INT, title TEXT, status TEXT, created_at TEXT)"); err != nil {
		t.Fatal(err)
	}
	log := &linesLog{}
	config := rt.DBConfig{Driver: "sqlite", Database: filepath.Join(t.TempDir(), "config.db")}
	if err := rt.DBModel.SetConfig(config, rt.DBConfigOptions{Logger: log}); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rt.DBModel.SetConfig(config, rt.DBConfigOptions{}) }()

	goCtx, end := scopeOpen()
	defer end()

	_, err = rt.WithMiddlewareScope(goCtx, func(goCtx context.Context) (struct{}, error) {
		ctx := rt.BindLeafTransport(rt.ContextForDBCtx(goCtx, db), "sqlite")
		var hooked sentStatement
		rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
			hooked = sentStatement{sql, args}
			return next(sql, args)
		}}).Descriptor())
		for _, call := range []func(context.Context) error{
			func(ctx context.Context) error { _, err := Posts(ctx, 1); return err },
			func(ctx context.Context) error { _, err := PostsByIds(ctx, []int64{10, 11}); return err },
		} {
			sent, log.lines = nil, nil
			if err := call(ctx); err != nil {
				return struct{}{}, err
			}
			if len(hooked.params) != 1 || !reflect.DeepEqual(sent, []sentStatement{hooked}) {
				t.Errorf("the hook got %q, SQLite %q", hooked, sent)
			}
			if text := strings.Join(log.lines, ""); !strings.Contains(text, hooked.sql) || !strings.Contains(text, fmt.Sprint(hooked.params)) {
				t.Errorf("the logger got %s, the hook %q", text, hooked)
			}
		}
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
