package litedbmodel_runtime

import "sync"

// maxTexts is how many SQL texts a [textMemo] remembers. A statement's text is fixed by its declaration except for an
// optional WHERE, so a program has few of them.
// @implements SQL-1, CRUD-4
const maxTexts = 1024

// textMemo remembers what was derived from a SQL text. The zero value is ready to use.
// @implements SQL-1, CRUD-4
type textMemo[T any] struct {
	mu    sync.RWMutex
	texts map[string]T
}

// @implements SQL-1, CRUD-4
func (m *textMemo[T]) of(sql string, derive func(string) T) T {
	m.mu.RLock()
	v, ok := m.texts[sql]
	m.mu.RUnlock()
	if ok {
		return v
	}
	v = derive(sql)
	m.mu.Lock()
	if m.texts == nil || len(m.texts) >= maxTexts {
		m.texts = map[string]T{}
	}
	m.texts[sql] = v
	m.mu.Unlock()
	return v
}
