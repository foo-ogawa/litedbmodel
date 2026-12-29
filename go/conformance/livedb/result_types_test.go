package main

import (
	"context"
	"reflect"
	"testing"

	my "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/mysql"
	pg "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/postgres"
	lite "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/sqlite"
)

// A row that was read, what it relates to, the keys of rows that were written, and rows whose columns are computed.
// @verifies FR-010-02
func TestARelationAKeyAndAComputedColumnHaveAnOrdinaryType(t *testing.T) {
	type rows struct{ author, tags, one, list, post, keys, report, stat any }
	for db, of := range map[string]rows{
		"sqlite":   {(*lite.ConfPost).Author, (*lite.ConfPost).Tags, func(*lite.ConfPost, context.Context) (*lite.ConfUser, error) { return nil, nil }, func(*lite.ConfPost, context.Context) ([]lite.ConfTag, error) { return nil, nil }, lite.ConfPost{}, lite.ConfPostPkeyResult{}, lite.ConfAuthorReport{}, lite.ConfMessageBounds{}},
		"postgres": {(*pg.ConfPost).Author, (*pg.ConfPost).Tags, func(*pg.ConfPost, context.Context) (*pg.ConfUser, error) { return nil, nil }, func(*pg.ConfPost, context.Context) ([]pg.ConfTag, error) { return nil, nil }, pg.ConfPost{}, pg.ConfPostPkeyResult{}, pg.ConfAuthorReport{}, pg.ConfMessageBounds{}},
		"mysql":    {(*my.ConfPost).Author, (*my.ConfPost).Tags, func(*my.ConfPost, context.Context) (*my.ConfUser, error) { return nil, nil }, func(*my.ConfPost, context.Context) ([]my.ConfTag, error) { return nil, nil }, my.ConfPost{}, my.ConfPostPkeyResult{}, my.ConfAuthorReport{}, my.ConfMessageBounds{}},
	} {
		t.Run(db, func(t *testing.T) {
			for _, relation := range [][2]any{{of.author, of.one}, {of.tags, of.list}} {
				if got, want := reflect.TypeOf(relation[0]), reflect.TypeOf(relation[1]); got != want {
					t.Errorf("a relation is read by %v, not by %v", got, want)
				}
			}
			for _, field := range []struct {
				row  any
				name string
				want any
			}{
				{of.post, "Id", int64(0)},
				{of.keys, "Values", [][]int64{}},
				{of.report, "Total", int64(0)},
				{of.report, "Author", ""},
				{of.stat, "First_at", (*int64)(nil)},
			} {
				row := reflect.TypeOf(field.row)
				got, ok := row.FieldByName(field.name)
				if !ok || got.Type != reflect.TypeOf(field.want) {
					t.Errorf("%v.%s is of %v, not of %T", row, field.name, got.Type, field.want)
				}
			}
		})
	}
}
