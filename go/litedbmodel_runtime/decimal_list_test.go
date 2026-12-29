package litedbmodel_runtime

import "testing"

// @verifies SQL-2
func TestDecimalListScales(t *testing.T) {
	for _, c := range []struct {
		sql  string
		args []any
		want string
	}{
		{"a = ? AND 'x?D' = 'x' AND id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,s) PATH '$')) jt) -- it's ?",
			[]any{1, `["1","0.50","1e-3"]`},
			"a = ? AND 'x?D' = 'x' AND id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,3) PATH '$')) jt) -- it's ?"},
		{"SELECT 1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,s) PATH '$[0]', c1 DECIMAL(65,s) PATH '$[1]')) jt",
			[]any{`[[1,"2.25"],["3.5",4]]`},
			"SELECT 1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,1) PATH '$[0]', c1 DECIMAL(65,2) PATH '$[1]')) jt"},
		{"SELECT 1 FROM JSON_TABLE(?, '$[*]' COLUMNS(k DECIMAL(65,s) PATH '$.k')) v",
			[]any{`[{"a":"0.123","k":"-7.5"},{"k":8,"a":"x,]"}]`},
			"SELECT 1 FROM JSON_TABLE(?, '$[*]' COLUMNS(k DECIMAL(65,1) PATH '$.k')) v"},
		{"SELECT 1 FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,s) PATH '$')) jt",
			[]any{nil},
			"SELECT 1 FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,0) PATH '$')) jt"},
	} {
		if got := scaled(decimalMark+c.sql, c.args); got != c.want {
			t.Errorf("got  %s\nwant %s", got, c.want)
		}
	}
}
