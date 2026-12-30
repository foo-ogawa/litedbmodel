// The relations read when they are used ([Related]), by rows written by hand as the generated ones are.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type relUser struct {
	RowGroup
	Id   int64
	Name string
}

type relPost struct {
	RowGroup
	Id     int64
	UserId *int64
	Title  string
}

type relComment struct {
	Id     int64
	PostId *int64
}

var relUserFields = []Field{{Name: "id", Kind: "int"}, {Name: "name", Kind: "string"}}
var relPostFields = []Field{{Name: "id", Kind: "int"}, {Name: "user_id", Kind: "int", Nullable: true}, {Name: "title", Kind: "string"}}
var relCommentFields = []Field{{Name: "id", Kind: "int"}, {Name: "post_id", Kind: "int", Nullable: true}}

func relUsers(ctx context.Context, where string) ([]relUser, error) {
	return QueryRows(ctx, "SELECT id, name FROM rel_users"+where+" ORDER BY id", nil, "", "", 0, 0, nil, relUserFields, func(r *Reader) (out relUser, err error) {
		out.Id, _ = r.Int(0)
		out.Name, _ = r.Text(1)
		return out, nil
	})
}

func relPostsOf(ctx context.Context, keys []int64) ([]relPost, error) {
	return QueryRows(ctx, "SELECT id, user_id, title FROM rel_posts WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY id", []any{keys}, "", "", 0, 0, nil, relPostFields, readRelPost)
}

func readRelPost(r *Reader) (out relPost, err error) {
	out.Id, _ = r.Int(0)
	if id, state := r.Int(1); state == Value {
		out.UserId = &id
	}
	out.Title, _ = r.Text(2)
	return out, nil
}

func relCommentsOf(ctx context.Context, keys []int64) ([]relComment, error) {
	return Query(ctx, "SELECT id, post_id FROM rel_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id", []any{keys}, "", "", 0, 0, nil, relCommentFields, func(r *Reader) (out relComment, err error) {
		out.Id, _ = r.Int(0)
		if id, state := r.Int(1); state == Value {
			out.PostId = &id
		}
		return out, nil
	})
}

func postUser(p *relPost) *int64 { return p.UserId }

func userID(u *relUser) *int64 { return &u.Id }

func (u *relUser) Posts(ctx context.Context) ([]relPost, error) {
	return Related(ctx, &u.RowGroup, "posts", &u.Id, relPostsOf, postUser, userID)
}

func (p *relPost) Comments(ctx context.Context) ([]relComment, error) {
	return Related(ctx, &p.RowGroup, "comments", &p.Id, relCommentsOf, func(c *relComment) *int64 { return c.PostId }, func(p *relPost) *int64 { return &p.Id })
}

// withRelations runs body with users 1, 2 and 3, of whom 3 has no post, and the statements sent.
func withRelations(t *testing.T, body func(ctx context.Context, db *sql.DB, sent func() []string)) {
	t.Helper()
	db, err := OpenSqlite(t.TempDir()+"/rel.db", SqliteOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range []string{
		"CREATE TABLE rel_users (id INTEGER PRIMARY KEY, name TEXT)", "CREATE TABLE rel_posts (id INTEGER PRIMARY KEY, user_id INTEGER, title TEXT)", "CREATE TABLE rel_comments (id INTEGER PRIMARY KEY, post_id INTEGER)",
		"INSERT INTO rel_users VALUES (1, 'a'), (2, 'b'), (3, 'c')", "INSERT INTO rel_posts VALUES (10, 1, 'x'), (11, 1, 'y'), (12, 2, 'z'), (13, NULL, 'n')", "INSERT INTO rel_comments VALUES (100, 10), (101, 12), (102, 12)",
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	_, err = WithMiddlewareScope(context.Background(), func(ctx context.Context) (struct{}, error) {
		var mu sync.Mutex
		var log []string
		RegisterMiddleware(ctx, &MiddlewareDescriptor{SQLRead: func(sql string, args []any, next SeamNext[Rows]) (Rows, error) {
			mu.Lock()
			log = append(log, sql)
			mu.Unlock()
			return next(sql, args)
		}})
		body(BindLeafTransport(testCtxDBCtx(ctx, db), "sqlite"), db, func() []string {
			mu.Lock()
			defer mu.Unlock()
			got := log
			log = nil
			return got
		})
		return struct{}{}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func titles(posts []relPost) (out []string) {
	for _, p := range posts {
		out = append(out, p.Title)
	}
	return out
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// @verifies FR-030-02, FR-030-03, FR-001-02, FR-004-03, FR-030-04, REL-8-01
func TestARelationIsReadWhenItIsUsedForAllTheRowsReadTogether_sqlite(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		users := must(relUsers(ctx, ""))
		if got := sent(); len(got) != 1 {
			t.Fatalf("a relation not used was read: %q", got)
		}
		slices.Reverse(users) // the rows are the application's
		var got [][]string
		for i := range users {
			got = append(got, titles(must(users[i].Posts(ctx))))
		}
		if !reflect.DeepEqual(got, [][]string{nil, {"z"}, {"x", "y"}}) {
			t.Errorf("%v", got)
		}
		if got := sent(); len(got) != 1 {
			t.Errorf("one statement for the three: %q", got)
		}
		counts := map[int64]int{}
		for i := range users {
			for _, p := range must(users[i].Posts(ctx)) { // a copy of the row has its relations too
				counts[p.Id] = len(must(p.Comments(ctx)))
			}
		}
		if got := sent(); len(got) != 1 || !strings.Contains(got[0], "rel_comments") || !reflect.DeepEqual(counts, map[int64]int{10: 1, 11: 0, 12: 2}) {
			t.Errorf("%q %v", got, counts)
		}
		users[0].ClearRelations()
		must(users[1].Posts(ctx))
		if got := sent(); len(got) != 1 {
			t.Errorf("after ClearRelations: %q", got)
		}
	})
}

// @verifies REL-8, REL-5
func TestARelationOfARowTheApplicationMadeAndOfANullKey(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		user := relUser{Id: 2}
		if got := titles(must(user.Posts(ctx))); !reflect.DeepEqual(got, []string{"z"}) {
			t.Errorf("%v", got)
		}
		must(user.Posts(ctx))
		if got := sent(); len(got) != 1 {
			t.Errorf("%q", got)
		}
		none, err := Related(ctx, &user.RowGroup, "none", nil, relPostsOf, postUser, userID)
		if got := sent(); err != nil || none == nil || len(none) != 0 || len(got) != 0 {
			t.Errorf("%v %v %q", none, err, got)
		}
	})
}

// @verifies FR-004-01, REL-6-01, REL-6
func TestARelationUsedAtTheSameTimeIsReadOnce_sqlite(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		users := must(relUsers(ctx, ""))
		sent()
		var wg sync.WaitGroup
		for n := range 24 {
			wg.Go(func() {
				if _, err := users[n%3].Posts(ctx); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		if got := sent(); len(got) != 1 {
			t.Errorf("%d statements", len(got))
		}
	})
}

// @verifies REL-6, FR-004-04
func TestAFailureOfARelationIsNotKept_sqlite(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, _ func() []string) {
		users := must(relUsers(ctx, ""))
		fails := true
		started, end := make(chan struct{}), make(chan struct{})
		read := func(ctx context.Context, keys []int64) ([]relPost, error) {
			if fails {
				close(started)
				<-end
				return nil, errors.New("no")
			}
			return relPostsOf(ctx, keys)
		}
		posts := func() ([]relPost, error) {
			return Related(ctx, &users[0].RowGroup, "posts", &users[0].Id, read, postUser, userID)
		}
		got := make(chan error, 2)
		go func() { _, err := posts(); got <- err }()
		<-started
		go func() { _, err := posts(); got <- err }()
		time.Sleep(20 * time.Millisecond) // the second one waits by then
		close(end)
		for range 2 {
			if err := <-got; fmt.Sprint(err) != "no" {
				t.Errorf("%v", err)
			}
		}
		fails = false
		if got := titles(must(posts())); !reflect.DeepEqual(got, []string{"x", "y"}) {
			t.Errorf("%v", got)
		}
	})
}

// A read outside a transaction waits for the connection the transaction holds, so one in the transaction does not wait for it.
// @verifies REL-6
func TestARelationUsedInATransactionDoesNotWaitForOneOutside(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, _ func() []string) {
		users := must(relUsers(ctx, ""))
		outside := make(chan error, 1)
		started := time.Now()
		err := WithAmbientTransaction(ctx, func(tx context.Context) error {
			go func() { _, err := users[0].Posts(ctx); outside <- err }()
			time.Sleep(50 * time.Millisecond)
			_, err := users[1].Posts(tx)
			return err
		})
		if err != nil || time.Since(started) > 2*time.Second {
			t.Errorf("%v after %v", err, time.Since(started))
		}
		if err := <-outside; err != nil {
			t.Error(err)
		}
	})
}

// The rows are the application's: it may change their keys, or take them out of the list, and each still has its own rows.
// @verifies REL-8, REL-5
func TestARowWhoseKeyOrListWasChangedHasItsOwnRows_sqlite(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		users := must(relUsers(ctx, " WHERE id <> 2"))
		must(users[0].Posts(ctx)) // read for 1 and 3
		sent()
		users[1].Id = 2 // not one of the keys that were read
		if got, n := titles(must(users[1].Posts(ctx))), sent(); !reflect.DeepEqual(got, []string{"z"}) || len(n) != 1 {
			t.Errorf("a key changed after the read: %v", got)
		}

		all := must(relUsers(ctx, ""))
		first := all[0]
		all = append(all[:0], all[1:]...) // the list no longer has the first row
		sent()
		if got := titles(must(first.Posts(ctx))); !reflect.DeepEqual(got, []string{"x", "y"}) {
			t.Errorf("a row taken out: %v", got)
		}
		if got := titles(must(all[0].Posts(ctx))); !reflect.DeepEqual(got, []string{"z"}) || len(sent()) != 1 {
			t.Errorf("the rows left: %v", got)
		}
	})
}

// @verifies REL-8
func TestARelationAMethodReadSendsNothing(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		posts := must(relPostsOf(ctx, []int64{1, 3})) // what a method that read users 1 and 3 reads
		keys := make([]*int64, len(posts))
		for i := range posts {
			keys[i] = posts[i].UserId
		}
		users := must(LoadedManyKeyed(ctx, must(relUsers(ctx, " WHERE id <> 2")), "posts", posts, keys, []int64{1, 3}))
		sent()
		var got [][]string
		for i := range users {
			got = append(got, titles(must(users[i].Posts(ctx))))
		}
		if !reflect.DeepEqual(got, [][]string{{"x", "y"}, nil}) || len(sent()) != 0 {
			t.Errorf("%v", got)
		}
		users[1].Id = 2 // the method did not read for it
		if got, n := titles(must(users[1].Posts(ctx))), sent(); !reflect.DeepEqual(got, []string{"z"}) || len(n) != 1 {
			t.Errorf("a key changed after the method read: %v %q", got, n)
		}
		one := must(relUsers(ctx, " WHERE id = 1"))
		sent()
		row := must(LoadedOneKeyed(ctx, one[0], "posts", must(relPostsOf(ctx, []int64{1})), &one[0].Id))
		sent()
		if got := titles(must(row.Posts(ctx))); !reflect.DeepEqual(got, []string{"x", "y"}) || len(sent()) != 0 {
			t.Errorf("one row the method read: %v", got)
		}
		row.Id = 2
		if got := titles(must(row.Posts(ctx))); !reflect.DeepEqual(got, []string{"z"}) || len(sent()) != 1 {
			t.Errorf("its key changed: %v", got)
		}
		none := must(LoadedManyKeyed(ctx, []relUser{}, "posts", posts, keys, []int64{}))
		if len(none) != 0 {
			t.Errorf("%v", none)
		}
	})
}

// @verifies REL-8, REL-5
func TestARelationOfTwoColumns(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		type key = F__Pair[int64, string]
		posts := must(QueryRows(ctx, "SELECT id, user_id, title FROM rel_posts ORDER BY id", nil, "", "", 0, 0, nil, relPostFields, readRelPost))
		sent()
		keyOf := func(p *relPost) *key {
			if p.UserId == nil {
				return nil
			}
			return &key{A: *p.UserId, B: p.Title}
		}
		read := func(ctx context.Context, keys []key) ([]relPost, error) {
			return Query(ctx, "SELECT id, user_id, title FROM rel_posts WHERE (user_id, title) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) ORDER BY id", []any{must(Tuples(ctx, keys))}, "", "", 0, 0, nil, relPostFields, readRelPost)
		}
		var got [][]string
		for i := range posts {
			got = append(got, titles(must(Related(ctx, &posts[i].RowGroup, "same", keyOf(&posts[i]), read, keyOf, keyOf))))
		}
		if !reflect.DeepEqual(got, [][]string{{"x"}, {"y"}, {"z"}, nil}) || len(sent()) != 1 {
			t.Errorf("%v", got)
		}
	})
}

// What was read stays, as the rows do, until ClearRelations.
// @verifies REL-7
func TestARelationReadInATransactionStaysAfterItsRollback(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, sent func() []string) {
		users, undo := must(relUsers(ctx, "")), errors.New("undo")
		err := WithAmbientTransaction(ctx, func(tx context.Context) error {
			must(RunSQL(tx, "INSERT INTO rel_posts VALUES (14, 3, 'w')", nil, nil))
			if got := titles(must(users[2].Posts(tx))); !reflect.DeepEqual(got, []string{"w"}) {
				t.Errorf("in the transaction: %v", got)
			}
			return undo
		})
		sent()
		if got := titles(must(users[2].Posts(ctx))); !errors.Is(err, undo) || !reflect.DeepEqual(got, []string{"w"}) || len(sent()) != 0 {
			t.Errorf("after it: %v %v", got, err)
		}
		users[2].ClearRelations()
		if got := must(users[2].Posts(ctx)); len(got) != 0 {
			t.Errorf("read again: %v", got)
		}
	})
}

// @verifies REL-8
func TestARelationUsedOutsideTheScopeFailsAndIsReadInside(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, _ func() []string) {
		users := must(relUsers(ctx, ""))
		if _, err := users[0].Posts(context.Background()); err == nil {
			t.Error("no failure")
		}
		if got := titles(must(users[0].Posts(ctx))); !reflect.DeepEqual(got, []string{"x", "y"}) {
			t.Errorf("%v", got)
		}
	})
}

// @verifies REL-8
func TestAnAppendToTheChildrenOfARowIsItsOwn(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, _ func() []string) {
		users := must(relUsers(ctx, " WHERE id = 1"))
		one := append(must(users[0].Posts(ctx)), relPost{Title: "one"})
		_ = append(must(users[0].Posts(ctx)), relPost{Title: "two"})
		if got := titles(one); !reflect.DeepEqual(got, []string{"x", "y", "one"}) {
			t.Errorf("%v", got)
		}
	})
}

// @verifies FR-030-05, REL-8
func TestARowWhoseKeyWasChangedHasTheChildrenOfItsKey_sqlite(t *testing.T) {
	withRelations(t, func(ctx context.Context, db *sql.DB, sent func() []string) {
		want := func(user *relUser, id int64, titlesOf ...string) {
			t.Helper()
			user.Id = id
			if got := titles(must(user.Posts(ctx))); !reflect.DeepEqual(got, titlesOf) {
				t.Errorf("the posts of %d: %v, want %v", id, got, titlesOf)
			}
		}
		for _, where := range []string{" WHERE id = 1", ""} {
			for _, used := range []bool{false, true} {
				user := &must(relUsers(ctx, where))[0]
				if used {
					want(user, 1, "x", "y")
				}
				want(user, 2, "z")
				must(db.Exec("INSERT INTO rel_posts VALUES (20, 9, 'nine')"))
				want(user, 9, "nine")
				sent()
				want(user, 9, "nine")
				if got := sent(); len(got) != 0 {
					t.Errorf("%q", got)
				}
				// A row changed before its relation was first used was read for the key it had then.
				want(user, 1, "x", "y")
				if got := sent(); len(got) > 0 == used {
					t.Errorf("used %v: %q", used, got)
				}
				must(db.Exec("DELETE FROM rel_posts WHERE id = 20"))
			}
		}
		made := &relUser{}
		want(made, 1, "x", "y")
		want(made, 2, "z")
	})
}

// @verifies GEN-14
func TestOfTwoColumnsOfOneNameTheLaterIsTheValueWithAMiddlewareToo(t *testing.T) {
	withRelations(t, func(ctx context.Context, db *sql.DB, _ func() []string) {
		plain := BindLeafTransport(testCtxDBCtx(context.Background(), db), "sqlite")
		for name, ctx := range map[string]context.Context{"a middleware": ctx, "none": plain} {
			ids := must(Query(ctx, "SELECT u.id, p.id, p.title FROM rel_users u JOIN rel_posts p ON p.user_id = u.id ORDER BY p.id", nil, "", "", 0, 0, nil, relUserFields[:1], func(r *Reader) (int64, error) { id, _ := r.Int(0); return id, nil }))
			if !reflect.DeepEqual(ids, []int64{10, 11, 12}) {
				t.Errorf("with %s: %v", name, ids)
			}
		}
	})
}

// Writing a column that is no key while a relation is first used is no race: only the key columns are read. Run with -race.
// @verifies REL-8
func TestWritingAColumnThatIsNoKeyWhileARelationIsFirstUsed_sqlite(t *testing.T) {
	withRelations(t, func(ctx context.Context, _ *sql.DB, _ func() []string) {
		users := must(relUsers(ctx, ""))
		var wg sync.WaitGroup
		wg.Go(func() {
			for i := range users {
				users[i].Name = "written"
			}
		})
		if got := titles(must(users[0].Posts(ctx))); !reflect.DeepEqual(got, []string{"x", "y"}) {
			t.Errorf("%v", got)
		}
		wg.Wait()
	})
}
