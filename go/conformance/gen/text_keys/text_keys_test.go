package textkeys

import (
	"cmp"
	"context"
	"database/sql"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// LIVE-DB (PG:5433): a CHAR(n), an ENUM, a VARCHAR and a TEXT column as the keys of relations and of batches, and as the
// values of batches (conformance/text-keys.ts).
// @verifies REL-1, SQL-2, RAW-2-02, GEN-12-4
func TestTextColumnsAreKeysAndValues(t *testing.T) {
	if os.Getenv("LITEDBMODEL_TX_ISOLATION") != "1" {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	env := func(name, other string) string { return cmp.Or(os.Getenv(name), other) }
	db, err := rt.OpenPostgres(fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		env("TEST_DB_USER", "testuser"), env("TEST_DB_PASSWORD", "testpass"),
		env("TEST_DB_HOST", "localhost"), env("TEST_DB_PORT", "5433"), env("TEST_DB_NAME", "testdb")))
	if err != nil {
		t.Fatal(err)
	}
	drop := []string{"DROP TABLE IF EXISTS tk_numbers", "DROP TYPE IF EXISTS tk_number", "DROP TABLE IF EXISTS tk_docs", "DROP TABLE IF EXISTS tk_tagged", "DROP TABLE IF EXISTS tk_items", "DROP TABLE IF EXISTS tk_codes", "DROP TYPE IF EXISTS tk_kind"}
	t.Cleanup(func() { run(t, db, drop...); _ = db.Close() })
	run(t, db, append(drop,
		"CREATE TYPE tk_number AS ENUM ('7', '8')",
		"CREATE TABLE tk_numbers (id INT PRIMARY KEY, kind tk_number, code CHAR(6), name VARCHAR(40), note TEXT)",
		"INSERT INTO tk_numbers VALUES (1, '7', '7', '7', '7'), (2, '8', '7', '7', '7'), (3, '8', '8', '1e+21', '1.5e+21'), (4, '8', '8', '1e-7', '1.5e-7'), (5, '8', '8', '100000000000000000000', '0.000001'), (6, '8', '8', '0.1', '-0.1'), (7, '8', '8', '1', '0'), (8, '8', '8', '621984972275886.2', '9'), (9, '8', '8', '1.0', '0.0')",
		"CREATE TYPE tk_kind AS ENUM ('new', 'old')",
		"CREATE TABLE tk_docs (id BIGINT PRIMARY KEY, doc JSONB)",
		"CREATE TABLE tk_tagged (id INT, tags TEXT[])",
		"INSERT INTO tk_tagged VALUES (1, ARRAY['a', 'b'])",
		"CREATE TABLE tk_codes (code CHAR(6) PRIMARY KEY, kind tk_kind, name VARCHAR(20), note TEXT)",
		"CREATE TABLE tk_items (id INT PRIMARY KEY, code CHAR(6), kind tk_kind, name VARCHAR(20), note TEXT)",
		"INSERT INTO tk_codes VALUES ('AB', 'new', 'a', 'x'), ('CD', 'old', 'b', 'y'), ('ABCDEF', 'new', 'c', 'z')",
		"INSERT INTO tk_items VALUES (1, 'AB', 'new', 'a', 'x'), (2, 'AB', 'old', 'a', 'x'), (3, 'CD', 'old', 'b', 'x'), (4, 'ABCDEF', 'new', 'c', 'z'), (5, 'ABCDEF', 'new', 'c', 'z')",
	)...)

	err = rt.Middleware.Run(context.Background(), func(goCtx context.Context) error {
		ctx := rt.BindLeafTransport(rt.ContextForDBCtx(goCtx, db), "postgres")
		codes, err := Load(ctx)
		if err != nil {
			return err
		}
		var got []string
		for _, c := range codes {
			of := []string{strings.TrimRight(c.Code, " ") + ":"}
			for _, relation := range []func(context.Context) ([]Item, error){c.ByCode, c.ByKind, c.ByBoth, c.ByText, c.First, c.FirstOfBoth} {
				items, err := relation(ctx)
				if err != nil {
					return err
				}
				of = append(of, fmt.Sprint(ids(items)))
			}
			got = append(got, strings.Join(of, " "))
		}
		want := []string{
			"AB: [1 2] [1 4 5] [1] [1 2] [1] [1]",
			"ABCDEF: [4 5] [1 4 5] [4 5] [4 5] [4] [4]",
			"CD: [3] [2 3] [3] [] [3] [3]",
		}
		if !slices.Equal(got, want) {
			t.Errorf("the relations = %q, want %q", got, want)
		}

		// An array column declared as a text fails where it is read.
		if rows, err := TagsAsText(ctx); err == nil || !strings.Contains(err.Error(), "tags: expected string, got arr") {
			t.Errorf("TagsAsText = %+v, %v, want a type mismatch", rows, err)
		}

		withNew, err := LoadNew(ctx)
		if err != nil {
			return err
		}
		var counts []int
		for _, c := range withNew {
			items, err := c.NewItems(ctx)
			if err != nil {
				return err
			}
			counts = append(counts, len(items))
		}
		if !slices.Equal(counts, []int{1, 2, 0}) {
			t.Errorf("the relation to a query = %v, want 1, 2 and 0 rows", counts)
		}

		for _, find := range []struct {
			by   func(context.Context, []string) ([]Code, error)
			keys []string
			want int
		}{{ByCodes, []string{codes[0].Code, "CD"}, 2}, {ByCodes, []string{}, 0}, {ByKinds, []string{"new"}, 2}, {ByKinds, []string{}, 0}} {
			rows, err := find.by(ctx, find.keys)
			if err != nil {
				return err
			}
			if len(rows) != find.want {
				t.Errorf("the rows of %q = %+v, want %d", find.keys, rows, find.want)
			}
		}

		err = rt.WithAmbientTransaction(ctx, func(ctx context.Context) error {
			for _, write := range []func() (*struct{}, error){
				func() (*struct{}, error) {
					return Add(ctx, []NewCode{{Code: "EF", Kind: "old", Name: "d", Note: "w"}, {Code: "GH", Kind: "new", Name: "e", Note: ""}})
				},
				func() (*struct{}, error) {
					return Rename(ctx, []CodeName{{Code: codes[0].Code, Kind: "new", Name: "A"}, {Code: "CD", Kind: "new", Name: "not this"}})
				},
				func() (*struct{}, error) {
					return SetKinds(ctx, []CodeKind{{Code: codes[0].Code, Kind: "old"}, {Code: "EF", Kind: "new"}})
				},
				func() (*struct{}, error) { return Add(ctx, []NewCode{}) },
				func() (*struct{}, error) { return Rename(ctx, []CodeName{}) },
				func() (*struct{}, error) { return SetKinds(ctx, []CodeKind{}) },
			} {
				if _, err := write(); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		rows, err := ByKinds(ctx, []string{"new", "old"})
		if err != nil {
			return err
		}
		got = nil
		for _, r := range rows {
			got = append(got, strings.Join([]string{strings.TrimRight(r.Code, " "), *r.Kind, *r.Name, *r.Note}, " "))
		}
		if want := []string{"AB old A x", "ABCDEF new c z", "CD old b y", "EF new d w", "GH new e "}; !slices.Equal(got, want) {
			t.Errorf("after the writes = %q, want %q", got, want)
		}

		// A string argument of a JSON column is written as the text of its document, by a create and by a batch.
		if err := rt.WithAmbientTransaction(ctx, func(ctx context.Context) error {
			_, err := AddDocs(ctx, 1, `{"a":1}`, []NewDoc{{Id: 2, Doc: `{"a":2}`}})
			return err
		}); err != nil {
			return err
		}
		var docs string
		if err := db.QueryRow("SELECT string_agg(jsonb_typeof(doc) || ':' || (doc->>'a'), ' ' ORDER BY id) FROM tk_docs").Scan(&docs); err != nil {
			return err
		}
		if docs != "object:1 object:2" {
			t.Errorf("the documents = %q", docs)
		}

		// A statement with numbered placeholders takes its values by number.
		if _, err := Renumber(ctx, "c", "n"); err != nil {
			return err
		}
		for _, find := range []struct {
			name, note string
			want       int
		}{{"A", "x", 1}, {"x", "A", 0}, {"c", "n", 1}, {"b", "y", 1}} {
			rows, err := Numbered(ctx, find.name, find.note)
			if err != nil {
				return err
			}
			if len(rows) != find.want {
				t.Errorf("Numbered(%q, %q) = %+v, want %d", find.name, find.note, rows, find.want)
			}
		}

		// A number compared with a text is sent as the text JavaScript has of it.
		numbers := func(rows []Number, err error) string {
			of := []int64{}
			for _, r := range rows {
				of = append(of, r.Id)
			}
			return fmt.Sprint(of, err)
		}
		if got := numbers(NumbersOf(ctx, 7)); got != "[1] <nil>" {
			t.Errorf("NumbersOf(7) = %s", got)
		}
		for i, of := range [][2]float64{{1e21, 1.5e21}, {1e-7, 1.5e-7}, {1e20, 1e-6}, {0.1, -0.1}, {1, 0}, {621984972275886.25, 9}} {
			if got, want := numbers(FractionsOf(ctx, of[0], of[1])), fmt.Sprintf("[%d] <nil>", i+3); got != want {
				t.Errorf("FractionsOf(%v) = %s, want %s", of, got, want)
			}
		}
		if got := numbers(FractionsIn(ctx, []float64{1e21, 1e-7, 1e20, 0.1, 1, 621984972275886.25})); got != "[3 4 5 6 7 8] <nil>" {
			t.Errorf("FractionsIn = %s", got)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func run(t *testing.T, db *sql.DB, statements ...string) {
	t.Helper()
	for _, s := range statements {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

func ids(items []Item) []int64 {
	out := make([]int64, len(items))
	for i, item := range items {
		out[i] = item.Id
	}
	return out
}
