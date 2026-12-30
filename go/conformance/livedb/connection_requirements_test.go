// The generated calls on a *sql.DB the application opened itself, on each database.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// openApplications opens the database of c as an application does, on one connection, with settings of its own.
func openApplications(t *testing.T, c rt.DBConfig) *sql.DB {
	t.Helper()
	open := func(driver, dsn string, settings ...string) *sql.DB {
		db, err := sql.Open(driver, dsn)
		if err != nil {
			t.Fatal(err)
		}
		db.SetMaxOpenConns(1)
		t.Cleanup(func() { _ = db.Close() })
		ownExec(t, db, settings...)
		return db
	}
	switch c.Driver {
	case "postgres":
		return open("pgx", fmt.Sprintf("postgres://%s:%s@%s:%d/%s?sslmode=disable", c.User, c.Password, c.Host, c.Port, c.Database),
			"SET application_name = 'mine'", "SET TimeZone = 'Asia/Tokyo'", "SET statement_timeout = 54321")
	case "mysql":
		return open("mysql", fmt.Sprintf("%s:%s@tcp(%s:%d)/%s", c.User, c.Password, c.Host, c.Port, c.Database),
			"SET SESSION time_zone = '+09:00'", "SET SESSION lock_wait_timeout = 54321", "SET SESSION sql_mode = 'STRICT_ALL_TABLES'")
	}
	return open("sqlite", c.Database, "PRAGMA foreign_keys = OFF", "PRAGMA cache_size = 321")
}

// settingsOf is the number of the connection of db and every setting of it, and its pool.
func settingsOf(t *testing.T, kind string, db *sql.DB) []string {
	t.Helper()
	all := []string{}
	for _, query := range map[string][]string{
		"sqlite":   {"PRAGMA foreign_keys", "PRAGMA cache_size", "PRAGMA journal_mode", "PRAGMA synchronous"},
		"postgres": {"SELECT pg_backend_pid()", "SELECT name || '=' || setting FROM pg_settings ORDER BY name"},
		"mysql": {"SELECT CONNECTION_ID()", `SELECT CONCAT(VARIABLE_NAME, '=', VARIABLE_VALUE) FROM performance_schema.session_variables
			WHERE VARIABLE_NAME NOT IN ('timestamp', 'gtid_executed', 'statement_id') ORDER BY VARIABLE_NAME`},
	}[kind] {
		all = append(all, ownDatabase{outside: db}.see(t, query)...)
	}
	stats := db.Stats()
	return append(all, fmt.Sprintf("max %d, open %d, in use %d", stats.MaxOpenConnections, stats.OpenConnections, stats.InUse))
}

// @verifies FR-042-01, FR-042-02
func TestAConnectionOfTheApplicationRunsTheCallsAndIsLeftAsItWas(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		// The configured database is another one: a call that does not use the connection reads and writes that.
		ownSetConfig(t, db.reader, rt.DBConfigOptions{})
		mine := openApplications(t, db.writer)
		before := settingsOf(t, db.kind, mine)
		inRequest(t, ctx, func(ctx context.Context) error {
			ctx = rt.BindLeafTransport(rt.ContextForDBCtx(ctx, mine), db.kind)
			if name, _, _, err := db.user(ctx); err != nil || name != "writer" {
				t.Errorf("read the user %q, %v", name, err)
			}
			if err := rt.WithAmbientTransaction(ctx, func(tx context.Context) error { return db.createTag(tx, 900) }); err != nil {
				return err
			}
			err := rt.WithAmbientTransaction(ctx, func(tx context.Context) error {
				if err := db.createTag(tx, 901); err != nil {
					return err
				}
				return errUndo
			})
			if !errors.Is(err, errUndo) {
				t.Errorf("the failure of the transaction is %v", err)
			}
			if _, _, tags, err := db.user(ctx); err != nil || !reflect.DeepEqual(tags, []int64{900}) {
				t.Errorf("read the tags %v, %v", tags, err)
			}
			return nil
		})
		if after := settingsOf(t, db.kind, mine); !reflect.DeepEqual(after, before) {
			t.Errorf("the connection was changed:\n%v\n%v", before, after)
		}
		db.wantTags(t, "after the calls", "900")
	})
}

// @verifies FR-042-02
func TestATransactionWhoseGivenConnectionBreaksFailsAndRunsOnNoOther(t *testing.T) {
	onOwnDatabases(t, servers, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownSetConfig(t, db.writer, rt.DBConfigOptions{})
		mine := openApplications(t, db.writer)
		ask, end := "SELECT pg_backend_pid() AS id", "SELECT pg_terminate_backend(%v, 5000)"
		if db.kind == "mysql" {
			ask, end = "SELECT CONNECTION_ID() AS id", "KILL %v"
		}
		inRequest(t, ctx, func(ctx context.Context) error {
			runs := 0
			err := rt.WithAmbientTransaction(rt.BindLeafTransport(rt.ContextForDBCtx(ctx, mine), db.kind), func(tx context.Context) error {
				runs++
				found, err := rt.DBModel.Execute(tx, ask, nil)
				if err != nil {
					return err
				}
				if err := db.createTag(tx, 900); err != nil {
					return err
				}
				ownExec(t, db.outside, fmt.Sprintf(end, found.Rows[0]["id"]))
				time.Sleep(100 * time.Millisecond)
				return db.createTag(tx, 901)
			})
			if err == nil || runs != 1 {
				t.Errorf("a connection that broke: %d runs, %v", runs, err)
			}
			return nil
		})
		db.wantTags(t, "after the transaction")
	})
}
