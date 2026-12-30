package hand

import (
	"context"
	"fmt"

	"github.com/foo-ogawa/litedbmodel/go/v2/lm_bench/layers/replay"
)

// row reads the cells of a row by position, and keeps the first failure.
// @implements BENCH-2
type row struct {
	replay.Reader
	err error
}

// @implements BENCH-2
func (r *row) int(i int) int64 {
	n, state := r.Int(i)
	if state != replay.Value && r.err == nil {
		r.err = fmt.Errorf("column %d: expected an integer", i)
	}
	return n
}

// @implements BENCH-2
func (r *row) text(i int) *string {
	s, state := r.Text(i)
	if state == replay.Null {
		return nil
	}
	if state != replay.Value && r.err == nil {
		r.err = fmt.Errorf("column %d: expected a text", i)
	}
	return &s
}

// readAll makes a T of each row a statement reads.
// @implements BENCH-2
func readAll[T any](sql string, params []any, make1 func(*row) T) ([]T, error) {
	rows, err := replay.Read(sql, params)
	if err != nil {
		return nil, err
	}
	out := make([]T, len(rows))
	r := &row{}
	for i := range rows {
		r.Cells = rows[i]
		if out[i] = make1(r); r.err != nil {
			return nil, r.err
		}
	}
	return out, nil
}

// @implements BENCH-2
func userOf(r *row) User { return User{ID: r.int(0), Email: r.text(1), Name: r.text(2)} }

// Layer1 are the operations over leaves that answer from memory.
// @implements BENCH-2
func Layer1() map[string]func(context.Context) (any, error) {
	sql := map[string][]string{}
	for _, op := range replay.Ops {
		for _, s := range replay.Statements(op) {
			sql[op] = append(sql[op], s.Text)
		}
	}
	findUnique, findAll := sql["findUnique"][0], sql["findAll"][0]
	create, createMany := sql["create"][0], sql["createMany"][0]
	email, created, newUsers := replay.InputOf("findUnique").Email, replay.InputOf("create"), replay.InputOf("createMany").Rows
	return map[string]func(context.Context) (any, error){
		"findUnique": func(context.Context) (any, error) {
			users, err := readAll(findUnique, []any{email}, userOf)
			if err != nil || len(users) == 0 {
				return (*User)(nil), err
			}
			return &users[0], nil
		},
		"findAll": func(context.Context) (any, error) { return readAll(findAll, nil, userOf) },
		"create": func(context.Context) (any, error) {
			_, err := replay.Write(create, []any{created.Email, created.Name})
			return nil, err
		},
		"createMany": func(context.Context) (any, error) {
			emails, names := make([]string, len(newUsers)), make([]string, len(newUsers))
			for i, u := range newUsers {
				emails[i], names[i] = u.Email, u.Name
			}
			_, err := replay.Write(createMany, []any{emails, names})
			return nil, err
		},
	}
}
