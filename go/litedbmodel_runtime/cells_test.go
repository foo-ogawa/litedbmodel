// The statement leaves on cells: what the tests of the statements call, and compare.

package litedbmodel_runtime

import (
	"context"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/internal/wire"
)

// @implements GEN-10, LIMIT-1
func capGuardOf(v wire.WireValue) *capGuard {
	if v.IsNull() {
		return nil
	}
	return &capGuard{limit: int(v.Get("limit").AsInt()), model: v.Get("model").AsString(), relation: v.Get("relation").AsString()}
}

// @implements GEN-15
func execOptionsOf(v *wire.WireRow, bound leafBinding) execOptions {
	if v == nil {
		return execOptions{}
	}
	db, cast := v.Get("db").AsString(), v.Get("cast")
	return execOptions{db: db, parts: v.Get("parts").Items, guard: capGuardOf(v.Get("guard")), cast: cast, read: passthroughSpec(cast, bound, db)}
}

func executeSQL(ctx context.Context, sql string, params []wire.WireValue, call string, lead string, at int64, paramsAt int64, declared *wire.WireRow) ([]wire.WireValue, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return nil, err
	}
	return readRows(ctx, bound, sql, params, execOptionsOf(declared, bound), false, nil, methodSite{call, lead, at, paramsAt})
}

func writeReturningSQL(ctx context.Context, sql string, params []wire.WireValue, keys *wire.WireRow, call string, lead string, at int64, paramsAt int64, declared *wire.WireRow) ([]wire.WireValue, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return nil, err
	}
	return readRows(ctx, bound, sql, params, execOptionsOf(declared, bound), true, keys, methodSite{call, lead, at, paramsAt})
}

func writeSQL(ctx context.Context, sql string, params []wire.WireValue, call string, lead string, at int64, paramsAt int64, declared *wire.WireRow) (int64, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return 0, err
	}
	return writeRows(ctx, bound, sql, params, execOptionsOf(declared, bound), methodSite{call, lead, at, paramsAt})
}
