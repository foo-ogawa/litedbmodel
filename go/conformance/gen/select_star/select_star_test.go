package selectstar

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// A row is read by column name: a table's column order, and a column the declared row does not have, change
// nothing. Runs the generated hand-written `SELECT *` reads (conformance/select-star.ts).
// @verifies GEN-14, GEN-14-01
func TestSelectStarReadsRowsByColumnName(t *testing.T) {
	db, err := rt.OpenSqlite(filepath.Join(t.TempDir(), "s.db"), rt.SqliteOptions{MaxOpenConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, ddl := range []string{
		"CREATE TABLE accounts_reversed (name TEXT, email TEXT, id INTEGER)",
		"INSERT INTO accounts_reversed VALUES ('n1', 'e1', 1), (NULL, 'e2', 2)",
		"CREATE TABLE accounts_extra (id INTEGER, email TEXT, name TEXT, note TEXT)",
		"INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x'), (2, 'e2', NULL, 'y')",
		"CREATE TABLE flags (id INTEGER, active BOOLEAN, price DECIMAL(12,2))",
		"INSERT INTO flags VALUES (1, 1, 500), (2, 0, 0.1), (3, NULL, 0.0000001), (4, 1, 1234567890.12), (5, 0, NULL)",
	} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	err = rt.Middleware.Run(context.Background(), func(goCtx context.Context) error {
		ctx := rt.BindLeafTransport(rt.ContextForDBCtx(goCtx, db), "sqlite")
		for name, read := range map[string]func(context.Context) ([]Account, error){"reversed": Reversed, "extra": Extra} {
			rows, err := read(ctx)
			if err != nil {
				return err
			}
			if len(rows) != 2 || rows[0].Id != 1 || *rows[0].Email != "e1" || *rows[0].Name != "n1" ||
				rows[1].Id != 2 || *rows[1].Email != "e2" || rows[1].Name != nil {
				t.Errorf("%s = %+v", name, rows)
			}
		}
		// `cast`: a BOOLEAN and a DECIMAL column read as declared.
		flags, err := Declared(ctx)
		if err != nil {
			return err
		}
		var got []string
		for _, f := range flags {
			active, price := "null", "null"
			if f.Active != nil {
				active = fmt.Sprint(*f.Active)
			}
			if f.Price != nil {
				price = *f.Price
			}
			got = append(got, active+" "+price)
		}
		if want := []string{"true 500", "false 0.1", "null 0.0000001", "true 1234567890.12", "false null"}; !slices.Equal(got, want) {
			t.Errorf("declared = %q, want %q", got, want)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
