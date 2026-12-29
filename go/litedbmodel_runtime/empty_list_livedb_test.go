// LIVE-DB (PG:5433): the executeSQL leaf with a list that has no values.

package litedbmodel_runtime

import (
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// rowsOnPg is how many rows sql returns for params on live PostgreSQL.
func rowsOnPg(t *testing.T, sql string, params ...wire.WireValue) int {
	t.Helper()
	db := openPgIso(t)
	defer db.Close()
	rows, err := executeSQL(BindLeafTransport(testCtxDB(db), "postgres"), sql, params, "", "", 0, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	return len(rows)
}

// @verifies COND-10-1, SQL-2
func TestAnyOfNoDeclaredTypeTakesAnEmptyListAgainstAnIntegerColumn(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	if n := rowsOnPg(t, "SELECT id FROM (VALUES (1)) AS t (id) WHERE id = ANY(?)", wire.WireListOf(nil)); n != 0 {
		t.Fatalf("got %d rows, want 0", n)
	}
}

// README.md@a93f47ca lines 664-666: the functions called in place of the JSONB operators with a question mark.
// @verifies SQL-1-1
func TestTheFunctionsOfTheJsonbOperatorsWithAQuestionMarkRunOnPg(t *testing.T) {
	if !txIsoEnabled() {
		t.Skip("skipped (set LITEDBMODEL_TX_ISOLATION=1 + docker up: PG:5433)")
	}
	const docs = `SELECT doc FROM (VALUES ('{"a": 1, "b": 2}'::jsonb), ('{"b": 1}'::jsonb), ('{"c": 1}'::jsonb)) AS t (doc) WHERE `
	for _, c := range []struct {
		where string
		keys  []wire.WireValue
		want  int
	}{
		{"jsonb_exists(doc, ?)", []wire.WireValue{wire.WireStr("a")}, 1},
		{"jsonb_exists_any(doc, ARRAY[?, ?])", []wire.WireValue{wire.WireStr("a"), wire.WireStr("c")}, 2},
		{"jsonb_exists_all(doc, ARRAY[?, ?])", []wire.WireValue{wire.WireStr("a"), wire.WireStr("b")}, 1},
	} {
		if n := rowsOnPg(t, docs+c.where, c.keys...); n != c.want {
			t.Errorf("%s: got %d rows, want %d", c.where, n, c.want)
		}
	}
}
