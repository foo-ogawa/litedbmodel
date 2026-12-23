package conformance

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// A written column that is declared nullable is `*T` in the generated signature, and nil writes NULL.
// A NOT NULL / WHERE-operand value keeps the plain scalar.

// The signatures are asserted at compile time: `body` is nullable (`*string`), the WHERE key `id` is `int64`.
var (
	_ func(context.Context, *string, int64) ([]WriteSummary, error) = RenameNote
	_ func(context.Context, int64) ([]WriteSummary, error)          = RemoveNote
)

func openNullableDB(t *testing.T) (*sql.DB, context.Context) {
	t.Helper()
	db, err := rt.OpenSqlite(filepath.Join(t.TempDir(), "n.db"), rt.SqliteOptions{MaxOpenConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	for _, ddl := range []string{
		"CREATE TABLE conf_notes (id INT PRIMARY KEY, author_id INT NOT NULL, body TEXT, archived INT NOT NULL)",
		"CREATE TABLE conf_tags (id INT PRIMARY KEY, post_id INT NOT NULL, label TEXT)",
		"INSERT INTO conf_notes VALUES (1, 7, 'a', 0), (2, 7, 'b', 0)",
		"INSERT INTO conf_tags VALUES (1, 7, 'x'), (2, 7, 'y')",
	} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	return db, rt.BindLeafTransport(rt.ContextForDB(db), "sqlite")
}

// written runs one write in a transaction of its own.
func written(t *testing.T, ctx context.Context, write func(tx context.Context) error) {
	t.Helper()
	if err := rt.WithAmbientTransaction(ctx, write); err != nil {
		t.Fatal(err)
	}
}

func countWhere(t *testing.T, db *sql.DB, query string) int {
	t.Helper()
	var n int
	if err := db.QueryRow(query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestUpdateWritesNullForNilArgument(t *testing.T) {
	db, ctx := openNullableDB(t)
	written(t, ctx, func(ctx context.Context) error { _, err := RenameNote(ctx, nil, 1); return err })
	if got := countWhere(t, db, "SELECT count(*) FROM conf_notes WHERE id = 1 AND body IS NULL"); got != 1 {
		t.Fatalf("NULL not written: IS NULL count = %d, want 1", got)
	}
	if got := countWhere(t, db, "SELECT count(*) FROM conf_notes WHERE body = ''"); got != 0 {
		t.Fatalf("an empty string was written instead of NULL: %d row(s)", got)
	}
	rows, err := Notes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].Body != nil || rows[1].Body == nil || *rows[1].Body != "b" {
		t.Fatalf("read back = %+v", rows)
	}
	v := "z"
	written(t, ctx, func(ctx context.Context) error { _, err := RenameNote(ctx, &v, 1); return err })
	if got := countWhere(t, db, "SELECT count(*) FROM conf_notes WHERE id = 1 AND body = 'z'"); got != 1 {
		t.Fatalf("a non-nil value was not written: %d", got)
	}
}

func TestUpdateManyWritesNullForNilField(t *testing.T) {
	db, ctx := openNullableDB(t)
	id1, id2, b := int64(1), int64(2), "kept"
	written(t, ctx, func(ctx context.Context) error {
		_, err := RenameNotes(ctx, []RenameNotesRecord{{Id: &id1, Body: nil}, {Id: &id2, Body: &b}})
		return err
	})
	if got := countWhere(t, db, "SELECT count(*) FROM conf_notes WHERE id = 1 AND body IS NULL"); got != 1 {
		t.Fatalf("updateMany did not write NULL: %d", got)
	}
	if got := countWhere(t, db, "SELECT count(*) FROM conf_notes WHERE id = 2 AND body = 'kept'"); got != 1 {
		t.Fatalf("updateMany lost the non-nil value: %d", got)
	}
}

func TestCreateManyWritesNullForNilField(t *testing.T) {
	db, ctx := openNullableDB(t)
	id, post := int64(3), int64(7)
	written(t, ctx, func(ctx context.Context) error {
		_, err := CreateTags(ctx, []CreateTagsRecord{{Id: &id, Post_id: &post, Label: nil}})
		return err
	})
	if got := countWhere(t, db, "SELECT count(*) FROM conf_tags WHERE id = 3 AND label IS NULL"); got != 1 {
		t.Fatalf("createMany did not write NULL: %d", got)
	}
}

func TestCreateWritesNullForNilArgument(t *testing.T) {
	db, ctx := openNullableDB(t)
	if _, err := db.Exec("CREATE TABLE conf_docs (doc_id TEXT, title TEXT)"); err != nil {
		t.Fatal(err)
	}
	written(t, ctx, func(ctx context.Context) error { _, err := CreateDoc(ctx, nil, nil); return err })
	if got := countWhere(t, db, "SELECT count(*) FROM conf_docs WHERE doc_id IS NULL AND title IS NULL"); got != 1 {
		t.Fatalf("create did not write NULL: %d", got)
	}
}
