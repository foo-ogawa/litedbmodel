package litedbmodel_runtime

import (
	"database/sql/driver"
	"strings"
	"testing"
)

// The re-select of a batch write is narrowed only where the write's own comparison can name other rows.
func TestMysqlReselectNarrowedByTheKindOfTheKeyValues(t *testing.T) {
	rs, err := buildMysqlReselect("INSERT INTO t (id, name) SELECT JSON_UNQUOTE(jt.id), JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '$[*]' " +
		"COLUMNS(id JSON PATH '$.id', name JSON PATH '$.name')) jt RETURNING id /*scp:pk=id;ai=*/")
	if err != nil {
		t.Fatal(err)
	}
	for ids, narrowed := range map[string]bool{
		"1,2,-3,9007199254740991": false,
		"9007199254740992":        true,
		"9007199254740993":        true,
		"-1234567890123456781":    true,
		`1,"2"`:                   true,
		`"12345678901234567.81"`:  true,
		"1,1.5":                   true,
	} {
		records := strings.Split(ids, ",")
		for i, id := range records {
			records[i] = `{"id":` + id + `,"name":"n"}`
		}
		args := []driver.NamedValue{{Ordinal: 1, Value: "[" + strings.Join(records, ",") + "]"}}
		query, values := narrowedSelect(rs, args)
		if (query != rs.selectSQL) != narrowed {
			t.Errorf("ids %s: narrowed = %v, want %v", ids, query != rs.selectSQL, narrowed)
		}
		if !narrowed && len(values) != 1 {
			t.Errorf("ids %s: binds %d values", ids, len(values))
		}
	}
	// A key's name inside another value is not a key.
	for key, narrowed := range map[string]bool{"1": false, `"1"`: true, "1152921504606846976": true} {
		payload := `[{"name":"say \"id\":\"9\", \"id\":1.5","id":` + key + `}]`
		query, _ := narrowedSelect(rs, []driver.NamedValue{{Ordinal: 1, Value: payload}})
		if (query != rs.selectSQL) != narrowed {
			t.Errorf("key %s beside a text naming it: narrowed = %v, want %v", key, query != rs.selectSQL, narrowed)
		}
	}
}
