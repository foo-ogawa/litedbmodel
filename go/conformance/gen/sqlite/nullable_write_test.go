package conformance

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// A written column that is declared nullable is `*T` in the generated signature, and nil writes NULL.
// A NOT NULL / WHERE-operand value keeps the plain scalar.

// The signatures are asserted at compile time: `body` is nullable (`*string`), the WHERE key `id` is `int64`.
var (
	_ func(context.Context, *string, int64) (*struct{}, error) = RenameNote
	_ func(context.Context, int64) (*struct{}, error)          = RemoveNote
)

func openNullableDB(t *testing.T) (*sql.DB, context.Context, func()) {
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
	goCtx, end := scopeOpen()
	exec := rt.ContextForDBCtx(goCtx, db)
	t.Cleanup(end)
	return db, rt.BindLeafTransport(exec, "sqlite"), end
}

// countWhere reads through db directly, so it first ends the connection scope that holds the one connection
// (later statements of the request take a connection each).
func countWhere(t *testing.T, db *sql.DB, end func(), query string) int {
	t.Helper()
	end()
	var n int
	if err := db.QueryRow(query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// write runs one generated write in a transaction of its own.
func write(ctx context.Context, fn func(context.Context) (any, error)) error {
	return rt.WithAmbientTransaction(ctx, func(ctx context.Context) error { _, err := fn(ctx); return err })
}

// @verifies GEN-4
func TestUpdateWritesNullForNilArgument(t *testing.T) {
	db, ctx, end := openNullableDB(t)
	if err := write(ctx, func(ctx context.Context) (any, error) { return RenameNote(ctx, nil, 1) }); err != nil {
		t.Fatal(err)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_notes WHERE id = 1 AND body IS NULL"); got != 1 {
		t.Fatalf("NULL not written: IS NULL count = %d, want 1", got)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_notes WHERE body = ''"); got != 0 {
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
	if err := write(ctx, func(ctx context.Context) (any, error) { return RenameNote(ctx, &v, 1) }); err != nil {
		t.Fatal(err)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_notes WHERE id = 1 AND body = 'z'"); got != 1 {
		t.Fatalf("a non-nil value was not written: %d", got)
	}
}

// @verifies GEN-4
func TestUpdateManyWritesNullForNilField(t *testing.T) {
	db, ctx, end := openNullableDB(t)
	b := "kept"
	if err := write(ctx, func(ctx context.Context) (any, error) {
		return RenameNotes(ctx, []NoteBody{{Id: 1, Body: nil}, {Id: 2, Body: &b}})
	}); err != nil {
		t.Fatal(err)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_notes WHERE id = 1 AND body IS NULL"); got != 1 {
		t.Fatalf("updateMany did not write NULL: %d", got)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_notes WHERE id = 2 AND body = 'kept'"); got != 1 {
		t.Fatalf("updateMany lost the non-nil value: %d", got)
	}
}

// @verifies GEN-4
func TestCreateManyWritesNullForNilField(t *testing.T) {
	db, ctx, end := openNullableDB(t)
	if err := write(ctx, func(ctx context.Context) (any, error) {
		return CreateTags(ctx, []TagRow{{Id: 3, Post_id: 7, Label: nil}})
	}); err != nil {
		t.Fatal(err)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_tags WHERE id = 3 AND label IS NULL"); got != 1 {
		t.Fatalf("createMany did not write NULL: %d", got)
	}
}

// @verifies GEN-4
func TestCreateWritesNullForNilArgument(t *testing.T) {
	db, ctx, end := openNullableDB(t)
	if _, err := db.Exec("CREATE TABLE conf_docs (doc_id TEXT, title TEXT)"); err != nil {
		t.Fatal(err)
	}
	if err := write(ctx, func(ctx context.Context) (any, error) { return CreateDoc(ctx, "d", nil) }); err != nil {
		t.Fatal(err)
	}
	if got := countWhere(t, db, end, "SELECT count(*) FROM conf_docs WHERE doc_id = 'd' AND title IS NULL"); got != 1 {
		t.Fatalf("create did not write NULL: %d", got)
	}
}

// scopeOpen opens a Middleware.Run scope that stays open until end is called, and returns its context.
func scopeOpen() (goCtx context.Context, end func()) {
	ready, done, fin := make(chan context.Context), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(fin)
		_ = rt.Middleware.Run(context.Background(), func(c context.Context) error {
			ready <- c
			<-done
			return nil
		})
	}()
	return <-ready, func() {
		select {
		case <-done:
		default:
			close(done)
		}
		<-fin
	}
}

// @verifies FR-010-01
func TestFindAndItsRelationReturnTheDeclaredStructs_sqlite(t *testing.T) {
	db, ctx, _ := openNullableDB(t)
	for _, ddl := range []string{
		"CREATE TABLE conf_users (id INT PRIMARY KEY, name TEXT, post_count INT)",
		"INSERT INTO conf_users VALUES (7, 'Ann', 1)",
		"CREATE TABLE conf_posts (id INT PRIMARY KEY, author_id INT, title TEXT, status TEXT, created_at TEXT)",
		"INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')",
	} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	// The models and their columns: ConfPostModel / ConfUserModel of conformance/declarations.ts.
	var posts []ConfPost
	posts, err := Posts(ctx, 7)
	if err != nil {
		t.Fatal(err)
	}
	if len(posts) != 1 {
		t.Fatalf("posts = %+v, want one row", posts)
	}
	if p := posts[0]; p.Id != 3 || p.Author_id == nil || *p.Author_id != 7 || p.Title == nil || *p.Title != "first" ||
		p.Status != nil || p.Created_at == nil || *p.Created_at != "2026-02-01" {
		t.Fatalf("post = %+v", p)
	}
	var loaded []ConfPost
	loaded, err = PostsWithAuthor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded) != 1 || loaded[0].Id != 3 {
		t.Fatalf("posts with author = %+v", loaded)
	}
	var author *ConfUser
	author, err = loaded[0].Author(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if author == nil || author.Id != 7 || author.Name == nil || *author.Name != "Ann" || author.Post_count == nil || *author.Post_count != 1 {
		t.Fatalf("author = %+v", author)
	}
}

// README.md@a93f47ca line 948 (LimitExceededError) and line 978 ("LIMIT N+1"): the relation has a hardLimit of 2, so 3 of the 5
// rows are read. Count is the rows read.
// @verifies LIMIT-1-01, FR-031-01
func TestAReadOverItsLimitFailsAndReadsNoMoreThanOneRowOver_sqlite(t *testing.T) {
	db, ctx, _ := openNullableDB(t)
	for _, ddl := range []string{
		"CREATE TABLE conf_users (id INT PRIMARY KEY, name TEXT, post_count INT)",
		"INSERT INTO conf_users VALUES (7, 'Ann', 5)",
		"CREATE TABLE conf_posts (id INT PRIMARY KEY, author_id INT, title TEXT, status TEXT, created_at TEXT)",
		"INSERT INTO conf_posts VALUES (1, 7, 'a', NULL, ''), (2, 7, 'b', NULL, ''), (3, 7, 'c', NULL, ''), (4, 7, 'd', NULL, ''), (5, 7, 'e', NULL, '')",
	} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	_, err := UsersWithCappedPosts(ctx)
	var over *rt.LimitExceededError
	if !errors.As(err, &over) {
		t.Fatalf("err = %v, want a *LimitExceededError", err)
	}
	if over.Limit != 2 || over.Count != 3 {
		t.Fatalf("limit %d, rows read %d, want 2 and 3", over.Limit, over.Count)
	}
}

// CHANGELOG.md@a93f47ca lines 505-507: a value of another type than the declared one is the failure TYPE_MISMATCH. `id` is declared
// an integer, and the row holds a text.
// @verifies COL-8-1
func TestAValueOfAnotherTypeIsATypeMismatch(t *testing.T) {
	db, ctx, _ := openNullableDB(t)
	for _, ddl := range []string{
		"CREATE TABLE conf_posts (id, author_id INT, title TEXT, status TEXT, created_at TEXT)",
		"INSERT INTO conf_posts VALUES ('abc', 7, 'first', NULL, '2026-02-01')",
	} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	_, err := Posts(ctx, 7)
	var failure *BehaviorError
	if !errors.As(err, &failure) || failure.Code != "TYPE_MISMATCH" || failure.Detail == nil || failure.Detail.Field != "id" {
		t.Fatalf("err = %v, want TYPE_MISMATCH of id", err)
	}
}
