package litedbmodel_runtime

import (
	"fmt"
	"strings"
	"testing"
)

// @verifies SQL-2, COND-10
func TestAPartOfAStatementIsWrittenOnceForEachValueOfItsLists(t *testing.T) {
	valuesOf := func(v any) []any { list, _ := v.([]any); return list }
	for _, c := range []struct {
		sql    string
		params []any
		want   string
		bound  []any
	}{
		{"SELECT 1 WHERE a IN (?)", []any{[]any{1}}, "SELECT 1 WHERE a IN (?)", []any{[]any{1}}},
		{"/*v*/a = ? AND b IN (/*[*/?/*]*/) AND c = ?", []any{1, []any{2, 3}, 4}, "a = ? AND b IN (?, ?) AND c = ?", []any{1, 2, 3, 4}},
		{"/*v*/(a, b) IN (/*[*/(?, ?)/*]*/)", []any{[]any{1, 2}, []any{"x", "y"}}, "(a, b) IN ((?, ?), (?, ?))", []any{1, "x", 2, "y"}},
		{"/*v*/a NOT IN (/*[*/?/*]*/)", []any{[]any{}}, "a NOT IN (?)", []any{nil}},
		{"/*v*/(a, b) IN (/*[*/(?, ?)/*]*/) AND c = ?", []any{nil, nil, 5}, "(a, b) IN ((?, ?)) AND c = ?", []any{nil, nil, 5}},
		{"/*v*/a = '?' /* ? */ AND b IN (/*[*/?/*]*/)", []any{[]any{1, 2}}, "a = '?' /* ? */ AND b IN (?, ?)", []any{1, 2}},
		{"/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", []any{[]any{"1.5", nil, "1e-30"}, "z"}, "a IN (CAST(? AS DECIMAL(65,30)), CAST(? AS DECIMAL(65,30)), CAST(? AS DECIMAL(65,30))) AND b = ?", []any{"1.5", nil, "1e-30", "z"}},
		{"/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", []any{[]any{"9999999999999999999999999999999999999999", "9999999999999999999999999999999999999999.25"}, "z"}, "a IN (CAST(? AS DECIMAL(65,0)), CAST(? AS DECIMAL(65,2))) AND b = ?", []any{"9999999999999999999999999999999999999999", "9999999999999999999999999999999999999999.25", "z"}},
		{"/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", []any{[]any{"999999999999999999999999999999999999999999999999999999999999999999", "1e-31", strings.Repeat("9", 5000), "1e999999999999999999999999999999"}, "z"}, "a IN (0.0000000000000000000000000000001, 0.0000000000000000000000000000001, 0.0000000000000000000000000000001, 0.0000000000000000000000000000001) AND b = ?", []any{"z"}},
		{"/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", []any{[]any{"1') OR ('1'='1", "0) OR (1=1", "１２", "", "abc", "1 2", "1e", "-", strings.Repeat("x", 5000)}, "z"}, "a IN (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AND b = ?", []any{"z"}},
		{"/*v*/a = ? AND k IN (/*[*/?/*]*/) AND b = ?", []any{1, []any{"10:11:12", nil, "x"}, "z"}, "a = ? AND k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times) AND b = ?", []any{1, "10:11:12", nil, "x", "z"}},
		{"/*v*/k IN (/*[*/?/*]*/)", []any{[]any{"-100:00:00"}}, "k IN (?)", []any{"-100:00:00"}},
		{"/*v*/k IN (/*[*/?/*]*/)", []any{[]any{"2026-01-02 10:11:12", "a:1", ":1", "1:"}}, "k IN (?, ?, ?, ?)", []any{"2026-01-02 10:11:12", "a:1", ":1", "1:"}},
		{"/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", []any{[]any{"a", nil, "b"}, []any{"a", nil, "b"}, "z"}, "(k IN (?, ?) OR NULL) AND b = ?", []any{"a", "b", "z"}},
		{"/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", []any{[]any{"a"}, []any{"a"}, "z"}, "(k IN (?) OR FALSE) AND b = ?", []any{"a", "z"}},
		{"/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", []any{[]any{nil}, []any{nil}, "z"}, "(k IN (?) OR NULL) AND b = ?", []any{nil, "z"}},
		{"/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", []any{[]any{}, []any{}, "z"}, "(k IN (?) OR NULL) AND b = ?", []any{nil, "z"}},
		{"/*v*/k IN (/*[*/CAST(? AS DECIMAL(65,s))/*0*//*]*/)", []any{[]any{"1.5", nil}}, "k IN (CAST(? AS DECIMAL(65,30)))", []any{"1.5"}},
		{"/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", []any{[]any{"a", "7", nil}, []any{"a", "7", nil}, []any{"a", "7", nil}, "z"}, "NOT (k IN (?, ?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?", []any{"a", "7", nil, "z"}},
		{"/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", []any{[]any{"10:11:12"}, []any{"10:11:12"}, []any{"10:11:12"}, "z"}, "NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?", []any{"10:11:12", nil, "z"}},
		{"/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", []any{[]any{"a", nil, "10:11"}, []any{"a", nil, "10:11"}, []any{"a", nil, "10:11"}, "z"}, "NOT (k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times) OR NOT FALSE AND (k, 1) IN ((?, 1), (?, 1))) AND b = ?", []any{"a", "10:11", "a", "10:11", "z"}},
		{"/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", []any{[]any{}, []any{}, []any{}, "z"}, "NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?", []any{nil, nil, "z"}},
		{"/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?", []any{[]any{"10:11:12"}, "z"}, "k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times) AND b = ?", []any{"10:11:12", "z"}},
		{"/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?", []any{[]any{"08:05:00", nil, "-1:00:00.25"}, "z"}, "k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times) AND b = ?", []any{"08:05:00", nil, "-1:00:00.25", "z"}},
		{"/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?", []any{[]any{"10:11:12", "2026-01-02 10:11:12"}, "z"}, "k NOT IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6))) AND b = ?", []any{"10:11:12", "2026-01-02 10:11:12", "z"}},
		{"/*v*/VALUES /*[*/ROW(/*n*/, CAST(? AS DECIMAL(65,s)), ?)/*]*/", []any{[]any{"1", "2"}, []any{"x", "y"}}, "VALUES ROW(1, CAST(? AS DECIMAL(65,30)), ?), ROW(2, CAST(? AS DECIMAL(65,30)), ?)", []any{"1", "x", "2", "y"}},
		{"/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)", []any{[]any{"2026-01-02 03:04:05.4"}}, "a IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6)))", []any{"2026-01-02 03:04:05.4", "2026-01-02 03:04:05.4"}},
		{"/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)", []any{[]any{"2026-01-02", "2026-01-03"}}, "a IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6)))", []any{"2026-01-02", "2026-01-03"}},
		{"/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)", []any{[]any{}}, "a IN (CAST(? AS DATETIME(6)))", []any{nil}},
	} {
		sql, bound := finalOf(c.sql, len(c.params), "mysql", func(i int) any { return c.params[i] }, func(i int) []any { return valuesOf(c.params[i]) })
		if sql != c.want || fmt.Sprint(bound) != fmt.Sprint(c.bound) {
			t.Errorf("%s:\n got %s %v\nwant %s %v", c.sql, sql, bound, c.want, c.bound)
		}
	}
}
