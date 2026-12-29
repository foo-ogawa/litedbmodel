// Bytes given to a statement written by hand are the bytes a PostgreSQL bytea takes, and a text to a column of another type.
//
// Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PostgreSQL:5433), like the other live go suites.
package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"testing"
)

// @verifies(go) SQL-2, RAW-2
func TestPgBytes(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("live database test")
	}
	db, err := sql.Open("pgx", fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"), envOr("TEST_DB_NAME", "testdb")))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx := BindLeafTransport(testCtxDBCtx(context.Background(), db), "postgres")
	// holds writes each value to a column of the type, and reads the ids that = and = ANY find for it.
	holds := func(t *testing.T, column string, values []any, text string) (stored []string) {
		tbl := fmt.Sprintf("scp_bytes_%s_%d", strings.ToLower(column), os.Getpid())
		if _, err := db.Exec("CREATE TABLE " + tbl + " (id INT PRIMARY KEY, v " + column + ")"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = db.Exec("DROP TABLE " + tbl) })
		for id, v := range values {
			if _, err := RunInTransaction(ctx, func(tx context.Context) (int64, error) {
				res, err := executeRaw(tx, "", "INSERT INTO "+tbl+" (id, v) VALUES (?, ?)", []any{int64(id), v})
				return res.RowCount, err
			}, nil, nil); err != nil {
				t.Fatalf("%s %q: %v", column, v, err)
			}
		}
		for id, v := range values {
			for where, param := range map[string]any{"v = ?": v, "v = ANY(?)": []any{v}} {
				rows, err := queryRaw(ctx, "", "SELECT id, "+text+" AS v FROM "+tbl+" WHERE "+where, []any{param})
				if err != nil || len(rows) != 1 || rows[0]["id"] != int64(id) {
					t.Fatalf("%s %q by %s: %v, %v", column, v, where, rows, err)
				}
				if where == "v = ?" {
					stored = append(stored, fmt.Sprint(rows[0]["v"]))
				}
			}
		}
		return stored
	}

	t.Run("bytea", func(t *testing.T) {
		want := []string{"5c783431", "41", "5c3130315c", "00ff41", "410042", "ff", ""}
		values := make([]any, len(want))
		for i, h := range want {
			b, err := hex.DecodeString(h)
			if err != nil {
				t.Fatal(err)
			}
			values[i] = b
		}
		if got := holds(t, "BYTEA", values, "encode(v, 'hex')"); fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("got %q, want %q", got, want)
		}
	})
	for column, text := range map[string]string{
		"TEXT": `a\x41`, "JSONB": `{"a": 1}`, "UUID": "00000000-0000-4000-8000-000000000001", "INT": "5", "NUMERIC": "1.5", "DATE": "2026-01-02",
	} {
		t.Run(column, func(t *testing.T) {
			if got := holds(t, column, []any{[]byte(text)}, "v::text"); fmt.Sprint(got) != fmt.Sprint([]string{text}) {
				t.Fatalf("got %q, want %q", got, text)
			}
		})
	}
}
