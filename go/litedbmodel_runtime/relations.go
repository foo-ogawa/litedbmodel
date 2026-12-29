// The relations of rows that were read: read when they are used, for all the rows read together ([Related]).

package litedbmodel_runtime

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
)

// RowGroup is what a row keeps of the rows it was read with: the relations read for them. The generated row of a model with
// relations embeds it. That of a row the application made is empty.
// @implements REL-8
type RowGroup struct{ group *rowGroup }

func (g *RowGroup) join(group *rowGroup) { g.group = group }

func (g *RowGroup) own() *RowGroup { return g }

// LoadedOneKeyed is the `loadedOneKeyed` leaf: [loaded] of the one row a method read, whose key is key.
// @implements REL-8
func LoadedOneKeyed[P, C, K any, Q interface {
	*P
	own() *RowGroup
}](_ context.Context, parent P, name string, children []C, key *K) (P, error) {
	var keys []*K
	if key != nil {
		keys = []*K{key}
	}
	loaded(Q(&parent).own(), name, children, nil, keys)
	return parent, nil
}

// LoadedManyKeyed is the `loadedManyKeyed` leaf: [loaded] of the rows a method read together, for keys. childKeys is the key
// each child is of.
// @implements REL-8
func LoadedManyKeyed[P, C, K any, Q interface {
	*P
	own() *RowGroup
}](_ context.Context, parents []P, name string, children []C, childKeys []*K, keys []K) ([]P, error) {
	if len(parents) > 0 {
		of := make([]*K, len(keys))
		for i := range keys {
			of[i] = &keys[i]
		}
		loaded(Q(&parents[0]).own(), name, children, childKeys, of)
	}
	return parents, nil
}

// Held is the children a method has read for the row of key, by [LoadedOneKeyed] or [LoadedManyKeyed]: they are made already.
// @implements REL-8
func Held[P, C, K any, Q interface {
	*P
	own() *RowGroup
}](_ context.Context, row P, name string, key *K, _ []Field, _ func(*Reader) (C, error)) ([]C, error) {
	if key == nil {
		return []C{}, nil
	}
	children := relationOf[C](Q(&row).own().group, relationName{name: name}).children.Load()
	if children.index == nil {
		return children.all, nil
	}
	return children.of(children.index.find(keyIDOf(keyCells(key, make([]keyCell, 0, 4))))), nil
}

// PairOf is the key of two values, nil when one of them is.
// @implements REL-1
func PairOf[A, B any](a *A, b *B) *F__Pair[A, B] {
	if a == nil || b == nil {
		return nil
	}
	return &F__Pair[A, B]{A: *a, B: *b}
}

// OneOf is the first of the rows a relation has, nil when it has none.
// @implements REL-8
func OneOf[C any](rows []C, err error) (*C, error) {
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

// rowGroup is shared by the rows read together. It has the list of them as it was returned, not a copy: the keys of a
// relation are taken from it when the relation is first used.
// @implements REL-8
type rowGroup struct {
	rows      any // []P, nil for a row the application made
	mu        sync.Mutex
	relations map[relationName]any // *relation[C]
}

// relationName is a relation of the rows read together, or, with a key, that of one row whose key was changed since.
type relationName struct {
	name string
	key  keyID
}

// QueryRows is [Query] for rows with relations: each has a reference to what they share for [Related].
// @implements REL-8
func QueryRows[T any, P interface {
	*T
	join(*rowGroup)
}](ctx context.Context, sql string, params []any, call string, lead string, at int64, paramsAt int64, declared *F__ExecOptions, fields []Field, read func(*Reader) (T, error)) ([]T, error) {
	group := &rowGroup{}
	out := []T{}
	err := queryEach(ctx, sql, params, methodSite{call, lead, at, paramsAt}, declared, fields, func(r *Reader) error {
		v, err := read(r)
		if err != nil {
			return err
		}
		out = append(out, v)
		P(&out[len(out)-1]).join(group) // in its place: v itself would be put on the heap
		return nil
	}, func() { out = out[:0] })
	if err != nil {
		return nil, err
	}
	group.rows = out
	return out, nil
}

// keysOf are the keys ownKey gives the rows of the group, and that of the row that asks, which the list may no longer have.
func keysOf[K, P any](g *rowGroup, key *K, ownKey func(*P) *K) []*K {
	rows, _ := g.rows.([]P)
	keys := make([]*K, 0, len(rows)+1)
	for i := range rows {
		keys = append(keys, ownKey(&rows[i]))
	}
	return append(keys, key)
}

// relation is one relation of the rows read together.
// @implements REL-8, REL-6
type relation[C any] struct {
	children atomic.Pointer[relationChildren[C]]
	known    atomic.Pointer[keyIndex] // the keys they were read for, nil until asked for
	mu       sync.Mutex
	load     *relationLoad
}

// relationChildren are the children of the rows read together, by key. index is nil when they are all of one row.
type relationChildren[C any] struct {
	index  *keyIndex
	starts []int
	all    []C
}

// relationLoad is a read of a relation that has not ended.
type relationLoad struct {
	ended chan struct{}
	tx    stmtConn // the connection of the transaction it reads in, nil outside one
	err   error
}

// relationOf is the relation name of the group.
func relationOf[C any](g *rowGroup, name relationName) *relation[C] {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.relations == nil {
		g.relations = map[relationName]any{}
	}
	found, ok := g.relations[name].(*relation[C])
	if !ok {
		found = &relation[C]{}
		g.relations[name] = found
	}
	return found
}

// Related is the children the row of key has in the relation name. They are read when a row first uses the relation, by
// read, for all the rows it was read with, whose keys ownKey gives; childKey is the key a child is of. Those that ask while
// they are being read wait for them. A failure is not kept. A nil key has none, and sends nothing. A row whose key was
// changed since the relation was read reads for itself.
// @implements REL-8, REL-6, REL-5
func Related[C, K, P any](ctx context.Context, row *RowGroup, name string, key *K, read func(context.Context, []K) ([]C, error), childKey func(*C) *K, ownKey func(*P) *K) ([]C, error) {
	return RelatedByText[C, K, P](ctx, row, name, key, read, childKey, ownKey, nil, false)
}

// RelatedByText is [Related] of a relation whose key has a text, which the database may take for equal to one that is written
// otherwise: equal asks it for the keys equal to those without a child ([keysToMatch], which always is of).
// @implements REL-8, REL-1
func RelatedByText[C, K, P any](ctx context.Context, row *RowGroup, name string, key *K, read func(context.Context, []K) ([]C, error), childKey func(*C) *K, ownKey func(*P) *K, equal func(context.Context, []K) ([]F__Pair[int64, K], error), always bool) ([]C, error) {
	if key == nil {
		return []C{}, nil
	}
	if row.group == nil { // a row the application made
		row.group = &rowGroup{}
	}
	rel := relationOf[C](row.group, relationName{name: name})
	children, err := rel.of(ctx, func(ctx context.Context) (*relationChildren[C], error) {
		keys := keysOf(row.group, key, ownKey)
		distinct, err := Distinct(ctx, keys)
		if err != nil {
			return nil, err
		}
		found, err := read(ctx, distinct)
		if err != nil {
			return nil, err
		}
		// The keys this read was for: a row whose key is changed later is not one of them.
		rel.known.Store(keysIndex(keys))
		if len(distinct) == 1 {
			return &relationChildren[C]{all: found}, nil
		}
		childKeys := make([]*K, len(found))
		for i := range found {
			childKeys[i] = childKey(&found[i])
		}
		if equal != nil {
			if asked := keysToMatch(distinct, childKeys, always); len(asked) > 0 {
				equalTo, err := equal(ctx, asked)
				if err != nil {
					return nil, err
				}
				found, childKeys = withEqualKeys(found, childKeys, asked, equalTo)
			}
		}
		return childrenByKey(found, childKeys), nil
	})
	if err != nil {
		return nil, err
	}
	id := keyIDOf(keyCells(key, make([]keyCell, 0, 4)))
	if children.index != nil {
		if n := children.index.find(id); n >= 0 {
			return children.of(n), nil
		}
	}
	if rel.known.Load().find(id) < 0 {
		children, err = relationOf[C](row.group, relationName{name, id}).of(ctx, func(ctx context.Context) (*relationChildren[C], error) {
			found, err := read(ctx, []K{*key})
			return &relationChildren[C]{all: found}, err
		})
		if err != nil {
			return nil, err
		}
	}
	if children.index != nil {
		return []C{}, nil
	}
	return children.all[:len(children.all):len(children.all)], nil // an append to it is the application's own
}

// KeysToMatch is the `keysToMatch` leaf ([keysToMatch]).
// @implements REL-1
func KeysToMatch[K any](_ context.Context, keys []K, childKeys []*K, always bool) ([]K, error) {
	return keysToMatch(keys, childKeys, always), nil
}

// WithEqualKeys is the `withEqualKeys` leaf: [withEqualKeys], each child after its key. One without a key is of none.
// @implements REL-1
func WithEqualKeys[K, C any](_ context.Context, children []C, childKeys []*K, asked []K, equal []F__Pair[int64, K]) ([]F__Pair[K, C], error) {
	children, childKeys = withEqualKeys(children, childKeys, asked, equal)
	keyed := make([]F__Pair[K, C], 0, len(children))
	for i, key := range childKeys {
		if key != nil {
			keyed = append(keyed, F__Pair[K, C]{A: *key, B: children[i]})
		}
	}
	return keyed, nil
}

// keysToMatch are those of keys, each there once, to ask the database about, which of its keys are equal to them: all, when a
// child has a key that is written as none of them is; else, with always, those without a child; else none.
// @implements REL-1
func keysToMatch[K any](keys []K, childKeys []*K, always bool) []K {
	index := newKeyIndex()
	for i := range keys {
		index.add(identityOf(&keys[i]))
	}
	met := make([]bool, len(keys))
	for _, key := range childKeys {
		if key == nil {
			continue
		}
		n := index.find(identityOf(key))
		if n < 0 {
			return keys
		}
		met[n] = true
	}
	asks := always && slices.Contains(met, true)
	var asked []K
	for i := range keys {
		if asks && !met[i] {
			asked = append(asked, keys[i])
		}
	}
	return asked
}

// withEqualKeys are the children in their order, each with its key, and once more with every other key of asked the database
// takes for equal to that: equal has the number of the key in asked, from 1, and the key of a child.
// @implements REL-1
func withEqualKeys[C, K any](children []C, childKeys []*K, asked []K, equal []F__Pair[int64, K]) ([]C, []*K) {
	index := newKeyIndex()
	var others [][]*K
	for i := range equal {
		id, key := identityOf(&equal[i].B), &asked[equal[i].A-1]
		if identityOf(key) == id {
			continue
		}
		n, isNew := index.add(id)
		if isNew {
			others = append(others, nil)
		}
		if !slices.Contains(others[n], key) {
			others[n] = append(others[n], key)
		}
	}
	all, keys := make([]C, 0, len(children)), make([]*K, 0, len(children))
	for i, key := range childKeys {
		all, keys = append(all, children[i]), append(keys, key)
		if key == nil {
			continue
		}
		if n := index.find(identityOf(key)); n >= 0 {
			for _, other := range others[n] {
				all, keys = append(all, children[i]), append(keys, other)
			}
		}
	}
	return all, keys
}

func identityOf[K any](key *K) keyID { return keyIDOf(keyCells(key, make([]keyCell, 0, 4))) }

// keysIndex is the identities of keys.
func keysIndex[K any](keys []*K) *keyIndex {
	index := newKeyIndex()
	numbered(keys, index)
	return index
}

// loaded gives the rows of a group the children a method read for them, for keys, as [Related] would. childKeys is nil when
// they are all of one row.
// @implements REL-8
func loaded[C, K any](row *RowGroup, name string, children []C, childKeys []*K, keys []*K) {
	of := &relationChildren[C]{all: children}
	if childKeys != nil {
		of = childrenByKey(children, childKeys)
	}
	rel := relationOf[C](row.group, relationName{name: name})
	rel.known.Store(keysIndex(keys))
	rel.children.Store(of)
}

// ClearRelations has the relations of a row, and of those it was read with, read again when they are next used.
// @implements REL-7
func (g *RowGroup) ClearRelations() {
	if g.group != nil {
		g.group.mu.Lock()
		defer g.group.mu.Unlock()
		g.group.relations = nil
	}
}

// of is the children, read by read when no one has.
// @implements REL-8, REL-6
func (r *relation[C]) of(ctx context.Context, read func(context.Context) (*relationChildren[C], error)) (*relationChildren[C], error) {
	for {
		if children := r.children.Load(); children != nil {
			return children, nil
		}
		var tx stmtConn
		if bound, err := leafBindingOf(ctx); err == nil {
			tx = bound.exec.pinned
		}
		r.mu.Lock()
		load := r.load
		// A read outside this transaction may be waiting for the connection the transaction holds.
		if load == nil || (tx != nil && load.tx != tx) {
			mine := &relationLoad{ended: make(chan struct{}), tx: tx}
			if load == nil {
				r.load = mine
			}
			r.mu.Unlock()
			return r.read(ctx, mine, read)
		}
		r.mu.Unlock()
		select {
		case <-load.ended:
			// The one that read gave up; this one did not.
			if load.err != nil && !errors.Is(load.err, context.Canceled) && !errors.Is(load.err, context.DeadlineExceeded) {
				return nil, load.err
			}
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (r *relation[C]) read(ctx context.Context, mine *relationLoad, read func(context.Context) (*relationChildren[C], error)) (*relationChildren[C], error) {
	defer func() { // also when read panics
		r.mu.Lock()
		if r.load == mine {
			r.load = nil
		}
		r.mu.Unlock()
		close(mine.ended)
	}()
	children, err := read(ctx)
	if err != nil {
		mine.err = err
		return nil, err
	}
	r.children.Store(children)
	return children, nil
}

// childrenByKey groups children by the key of each. The lists are cut from one allocation, each capped at its own end.
// @implements REL-1
func childrenByKey[C, K any](children []C, keys []*K) *relationChildren[C] {
	index := newKeyIndex()
	of := numbered(keys, index)
	ends := make([]int, index.n+1)
	for _, n := range of {
		if n >= 0 {
			ends[n+1]++
		}
	}
	for n := range index.n {
		ends[n+1] += ends[n]
	}
	starts := slices.Clone(ends)
	all := make([]C, ends[index.n])
	for i, n := range of {
		if n >= 0 {
			all[ends[n]] = children[i]
			ends[n]++
		}
	}
	return &relationChildren[C]{index: index, starts: starts, all: all}
}

// of is the children of the key of number n, none for -1.
func (c *relationChildren[C]) of(n int32) []C {
	if n < 0 {
		return []C{}
	}
	return c.all[c.starts[n]:c.starts[n+1]:c.starts[n+1]]
}
