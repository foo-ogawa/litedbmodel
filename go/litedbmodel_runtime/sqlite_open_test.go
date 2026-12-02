package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

// pragmaValue reads one PRAGMA on one connection.
func pragmaValue(t *testing.T, c *sql.Conn, name string) string {
	t.Helper()
	var v string
	if err := c.QueryRowContext(context.Background(), "PRAGMA "+name).Scan(&v); err != nil {
		t.Fatalf("PRAGMA %s: %v", name, err)
	}
	return strings.ToLower(v)
}

// twoConns checks out two connections of db at the same time (so they are distinct).
func twoConns(t *testing.T, db *sql.DB) []*sql.Conn {
	t.Helper()
	var conns []*sql.Conn
	for i := 0; i < 2; i++ {
		c, err := db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		conns = append(conns, c)
	}
	return conns
}

func TestOpenSqlitePragmasOnEveryConnection(t *testing.T) {
	off := false
	cases := []struct {
		name string
		opts SqliteOptions
		want map[string]string
	}{
		{"defaults", SqliteOptions{MaxOpenConns: 4},
			map[string]string{"journal_mode": "wal", "synchronous": "2", "busy_timeout": "5000", "foreign_keys": "1"}},
		{"specified", SqliteOptions{JournalMode: "truncate", Synchronous: "normal", BusyTimeoutMillis: 1234, ForeignKeys: &off, MaxOpenConns: 4},
			map[string]string{"journal_mode": "truncate", "synchronous": "1", "busy_timeout": "1234", "foreign_keys": "0"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db, err := OpenSqlite(filepath.Join(t.TempDir(), "t.db"), tc.opts)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			for i, c := range twoConns(t, db) {
				for pragma, want := range tc.want {
					if got := pragmaValue(t, c, pragma); got != want {
						t.Errorf("conn %d: PRAGMA %s = %q, want %q", i, pragma, got, want)
					}
				}
			}
		})
	}
}

// Negative control: a plain sql.Open (no _pragma) does not give WAL / busy_timeout.
func TestOpenSqliteNegativeControl(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "plain.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	for i, c := range twoConns(t, db) {
		if got := pragmaValue(t, c, "journal_mode"); got == "wal" {
			t.Errorf("conn %d: plain open has journal_mode wal", i)
		}
		if got := pragmaValue(t, c, "busy_timeout"); got == "5000" {
			t.Errorf("conn %d: plain open has busy_timeout 5000", i)
		}
	}
}

func TestOpenSqliteRejectsInvalid(t *testing.T) {
	dir := t.TempDir()
	for name, tc := range map[string]struct {
		path string
		opts SqliteOptions
	}{
		"empty path":    {"", SqliteOptions{}},
		"query in path": {filepath.Join(dir, "a?b.db"), SqliteOptions{}},
		"journal":       {filepath.Join(dir, "a.db"), SqliteOptions{JournalMode: "wal); drop"}},
		"synchronous":   {filepath.Join(dir, "a.db"), SqliteOptions{Synchronous: "x"}},
		"busy":          {filepath.Join(dir, "a.db"), SqliteOptions{BusyTimeoutMillis: -1}},
	} {
		if db, err := OpenSqlite(tc.path, tc.opts); err == nil {
			_ = db.Close()
			t.Errorf("%s: want error", name)
		}
	}
}
