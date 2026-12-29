// LIVE-DB (PG:5433, MySQL:3307) and SQLite: reads of no row to 50,000, lists of 20,000 values, and writes of 20,000 rows, with
// the generated entries (test/fixtures/large-volume.sql). Gated behind LITEDBMODEL_TX_ISOLATION=1 like the other live legs.
package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	my "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/mysql"
	pg "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/postgres"
	lite "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/sqlite"
)

const largeList = 20_000

// largeEntries are the generated entries of one database: each read gives the ids of its rows.
type largeEntries struct {
	name    string
	open    func(t *testing.T) *sql.DB
	posts   func(ctx context.Context, author int64) ([]int64, error)
	byIds   func(ctx context.Context, ids []int64) ([]int64, error)
	parents func(ctx context.Context) (users []int64, posts [][]int64, err error)
	create  func(ctx context.Context) error
	relabel func(ctx context.Context) ([][]int64, error)
}

func idsOf[T any](rows []T, id func(*T) int64) []int64 {
	out := make([]int64, len(rows))
	for i := range rows {
		out[i] = id(&rows[i])
	}
	return out
}

func largeDialects() []largeEntries {
	label := func(id int64) *string { s := fmt.Sprintf("tag %d", id); return &s }
	upTo := upFrom(1, largeList)
	return []largeEntries{
		{
			name: "postgres",
			open: func(t *testing.T) *sql.DB { return openLive(t, rt.OpenPostgres, pgDSN()) },
			posts: func(ctx context.Context, author int64) ([]int64, error) {
				rows, err := pg.Posts(ctx, author)
				return idsOf(rows, func(r *pg.ConfPost) int64 { return r.Id }), err
			},
			byIds: func(ctx context.Context, ids []int64) ([]int64, error) {
				rows, err := pg.PostsByIds(ctx, ids)
				return idsOf(rows, func(r *pg.PostsByIdsConfPost) int64 { return r.Id }), err
			},
			parents: func(ctx context.Context) (users []int64, posts [][]int64, err error) {
				rows, err := pg.UsersWithPosts(ctx)
				for i := range rows {
					of, err := rows[i].Posts(ctx)
					if err != nil {
						return nil, nil, err
					}
					users = append(users, rows[i].Id)
					posts = append(posts, idsOf(of, func(r *pg.ConfPost) int64 { return r.Id }))
				}
				return users, posts, err
			},
			create: func(ctx context.Context) error {
				rows := make([]pg.TagRow, largeList)
				for i, id := range upTo {
					rows[i] = pg.TagRow{Id: id, Post_id: id, Label: label(id)}
				}
				_, err := pg.CreateTags(ctx, rows)
				return err
			},
			relabel: func(ctx context.Context) ([][]int64, error) {
				rows := make([]pg.TagLabel, largeList)
				for i, id := range upTo {
					rows[i] = pg.TagLabel{Id: id, Label: fmt.Sprintf("new %d", id)}
				}
				keys, err := pg.RelabelTagsReturning(ctx, rows)
				return keys.Values, err
			},
		},
		{
			name: "mysql",
			open: func(t *testing.T) *sql.DB { return openLive(t, rt.OpenMysql, mysqlDSN()) },
			posts: func(ctx context.Context, author int64) ([]int64, error) {
				rows, err := my.Posts(ctx, author)
				return idsOf(rows, func(r *my.ConfPost) int64 { return r.Id }), err
			},
			byIds: func(ctx context.Context, ids []int64) ([]int64, error) {
				rows, err := my.PostsByIds(ctx, ids)
				return idsOf(rows, func(r *my.PostsByIdsConfPost) int64 { return r.Id }), err
			},
			parents: func(ctx context.Context) (users []int64, posts [][]int64, err error) {
				// Without the tags of the posts: a prepared statement of MySQL takes 65,535 keys at most.
				rows, err := my.UsersWithPostsByIds(ctx, upTo)
				for i := range rows {
					of, err := rows[i].Posts(ctx)
					if err != nil {
						return nil, nil, err
					}
					users = append(users, rows[i].Id)
					posts = append(posts, idsOf(of, func(r *my.ConfPost) int64 { return r.Id }))
				}
				return users, posts, err
			},
			create: func(ctx context.Context) error {
				rows := make([]my.TagRow, largeList)
				for i, id := range upTo {
					rows[i] = my.TagRow{Id: id, Post_id: id, Label: label(id)}
				}
				_, err := my.CreateTags(ctx, rows)
				return err
			},
			relabel: func(ctx context.Context) ([][]int64, error) {
				rows := make([]my.TagLabel, largeList)
				for i, id := range upTo {
					rows[i] = my.TagLabel{Id: id, Label: fmt.Sprintf("new %d", id)}
				}
				keys, err := my.RelabelTagsReturning(ctx, rows)
				return keys.Values, err
			},
		},
		{
			name: "sqlite",
			open: func(t *testing.T) *sql.DB {
				return openLive(t, func(file string) (*sql.DB, error) { return rt.OpenSqlite(file, rt.SqliteOptions{}) }, filepath.Join(t.TempDir(), "large.db"))
			},
			posts: func(ctx context.Context, author int64) ([]int64, error) {
				rows, err := lite.Posts(ctx, author)
				return idsOf(rows, func(r *lite.ConfPost) int64 { return r.Id }), err
			},
			byIds: func(ctx context.Context, ids []int64) ([]int64, error) {
				rows, err := lite.PostsByIds(ctx, ids)
				return idsOf(rows, func(r *lite.PostsByIdsConfPost) int64 { return r.Id }), err
			},
			parents: func(ctx context.Context) (users []int64, posts [][]int64, err error) {
				rows, err := lite.UsersWithPosts(ctx)
				for i := range rows {
					of, err := rows[i].Posts(ctx)
					if err != nil {
						return nil, nil, err
					}
					users = append(users, rows[i].Id)
					posts = append(posts, idsOf(of, func(r *lite.ConfPost) int64 { return r.Id }))
				}
				return users, posts, err
			},
			create: func(ctx context.Context) error {
				rows := make([]lite.TagRow, largeList)
				for i, id := range upTo {
					rows[i] = lite.TagRow{Id: id, Post_id: id, Label: label(id)}
				}
				_, err := lite.CreateTags(ctx, rows)
				return err
			},
			relabel: func(ctx context.Context) ([][]int64, error) {
				rows := make([]lite.TagLabel, largeList)
				for i, id := range upTo {
					rows[i] = lite.TagLabel{Id: id, Label: fmt.Sprintf("new %d", id)}
				}
				keys, err := lite.RelabelTagsReturning(ctx, rows)
				return keys.Values, err
			},
		},
	}
}

func upFrom(from int64, n int) []int64 {
	out := make([]int64, n)
	for i := range out {
		out[i] = from + int64(i)
	}
	return out
}

func largeSchema(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile("../../../test/fixtures/large-volume.sql")
	if err != nil {
		t.Fatal(err)
	}
	return slices.DeleteFunc(strings.Split(string(data), "\n"), func(line string) bool { return line == "" || strings.HasPrefix(line, "--") })
}

// @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
func TestALargeNumberOfRowsAndOfValuesLive(t *testing.T) {
	concurrencyGated(t)
	for _, d := range largeDialects() {
		t.Run(d.name, func(t *testing.T) {
			db, schema := d.open(t), largeSchema(t)
			run := func(statements []string) {
				for _, s := range statements {
					if _, err := db.Exec(s); err != nil {
						t.Fatalf("%.60s: %v", s, err)
					}
				}
			}
			run(schema)
			defer run(schema[:4])
			ctx, end := request(db, d.name)
			defer end()

			for _, c := range []struct{ author, first, rows int64 }{{20_001, 0, 0}, {5, 53_001, 1}, {2, 50_001, 999}, {3, 51_000, 1_000}, {4, 52_000, 1_001}, {1, 1, 50_000}} {
				if ids, err := d.posts(ctx, c.author); err != nil || !slices.Equal(ids, upFrom(c.first, int(c.rows))) {
					t.Errorf("the posts of %d: %d rows, %v; want %d", c.author, len(ids), err, c.rows)
				}
			}

			list := upFrom(40_001, largeList)
			if ids, err := d.byIds(ctx, list); err != nil || !slices.Equal(ids, list) {
				t.Errorf("a list of %d ids: %d rows, %v", largeList, len(ids), err)
			}

			users, posts, err := d.parents(ctx)
			if err != nil || !slices.Equal(users, upFrom(1, largeList)) {
				t.Fatalf("%d users, %v; want %d", len(users), err, largeList)
			}
			for i, of := range posts {
				want := upFrom(int64(52_997+i), 1)
				if i < 4 {
					want = [][]int64{upFrom(1, 50_000), upFrom(50_001, 999), upFrom(51_000, 1_000), upFrom(52_000, 1_001)}[i]
				}
				if !slices.Equal(of, want) {
					t.Fatalf("user %d has %d posts, want %d", i+1, len(of), len(want))
				}
			}

			var keys [][]int64
			if err := rt.WithAmbientTransaction(ctx, func(tx context.Context) (err error) {
				if err := d.create(tx); err != nil {
					return err
				}
				keys, err = d.relabel(tx)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			slices.SortFunc(keys, slices.Compare)
			if len(keys) != largeList || keys[0][0] != 1 || keys[largeList-1][0] != largeList {
				t.Errorf("%d keys came back, want 1 to %d", len(keys), largeList)
			}
			var n int
			var last string
			if err := db.QueryRow("SELECT COUNT(*), MIN(CASE WHEN id = 20000 THEN label END) FROM conf_tags WHERE label LIKE 'new %'").Scan(&n, &last); err != nil || n != largeList || last != "new 20000" {
				t.Errorf("%d rows, the last %q, %v; want %d", n, last, err, largeList)
			}
		})
	}
}
