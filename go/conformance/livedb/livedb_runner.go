// litedbmodel SCP LIVE-DB conformance — the Go leg (#36 WS7g; leaf/emitter cutover #144, #163).
//
// What runs here is the module bc GENERATED for this language from the SAME declaration the TS leg
// runs (conformance/harness.ts → emitBehaviorModule → `bc generate --lang go-typed-native`, one module
// per live dialect, written by conformance/gen-livedb.ts). Nothing is replayed from a serialized
// bundle: a generated module needs a LIVE in-process handle, which is why the recorder-era
// bundle-replay model is gone.
//
// The ONLY hand-wiring is the two things that make the generated module callable: BIND
// a live *sql.DB (litedbmodel_runtime.BindLeafTransport returns the context the
// generated entries take) and CALL the endpoint by its SIGNATURE. The dispatch below is the sanctioned conformance-runner switch (CLAUDE.md §3.1) — a plain
// signature-direct call table on vector.entry, not a per-endpoint hand-written exec seam.
//
// Every vector is compared against what the TS leg observed on the SAME server for the SAME dialect
// (conformance/vectors-livedb/livedb.json): the ORDERED statements the runtime handed the driver (captured
// at the runtime's SQL seam via a middleware — the SAME seam the python/php taps use), the FULL nested
// typed result (relation children and their field VALUES included — a row count is not a check, #150),
// and the resulting DB state for a write.
//
// REAL DBs, no mock, NO silent skip: if PG or MySQL is unreachable this ERRORS OUT LOUDLY (exit 3).
// Emits the machine-readable JSON summary the orchestrator expects as its LAST stdout line:
//
//	{"lang":"go-livedb","suites":{"livedb-pg":{..},"livedb-mysql":{..}},"total_pass",...}
//
// Exit: 0 all pass, 1 any fail, 2 corpus-version mismatch, 3 DB unreachable.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"sort"
	"strconv"
	"strings"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	my "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/mysql"
	pg "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/postgres"
)

// SupportedCorpusVersion is the corpus schema version this leg supports (harness.CORPUS_VERSION —
// fail-closed on a mismatch, exactly as the python/php legs do).
const SupportedCorpusVersion = 5

// ── corpus shapes (the pure-JSON corpus; runner-side decode, values folded at compare) ─────────────

type corpusT struct {
	CorpusVersion int      `json:"corpusVersion"`
	Schema        []string `json:"schema"`
	Vectors       []vecT   `json:"vectors"`
}

type vecT struct {
	Name               string         `json:"name"`
	Dialect            string         `json:"dialect"`
	Entry              string         `json:"entry"`
	Input              map[string]any `json:"input"`
	ExpectedStatements []stmtT        `json:"expectedStatements"`
	ExpectedResult     any            `json:"expectedResult"`
	ExpectedDbState    []stateT       `json:"expectedDbState"`
}

type stmtT struct {
	Sql    string `json:"sql"`
	Params []any  `json:"params"`
}

type stateT struct {
	Query string `json:"query"`
	Rows  any    `json:"rows"`
}

// ── canonical comparison ───────────────────────────────────────────────────────────────────────────
//
// Two NUMERIC REPRESENTATIONS of one declared type are folded, and nothing else — a differing VALUE
// still compares unequal (the SAME rule as the python `_canon` / php `canonical`):
//   - {"$bigint":"N"} (how the TS reference encodes a bc `int` cell for JSON) folds to the integer N;
//   - an INTEGRAL float (a JS `number` for an int32 column, or a driver-scanned INTEGER cell) folds to
//     the integer it denotes. 10.5 still differs from 10.
// Object keys are sorted so key ORDER never enters the comparison (the generated struct fields are
// alpha-ordered; the corpus rows are DB-column-ordered — canon removes the difference).

func canon(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		if t {
			return "true"
		}
		return "false"
	case string:
		return strconv.Quote(t)
	case int64:
		return strconv.FormatInt(t, 10)
	case int:
		return strconv.Itoa(t)
	case float64:
		if t == float64(int64(t)) {
			return strconv.FormatInt(int64(t), 10)
		}
		return strconv.FormatFloat(t, 'g', -1, 64)
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return strconv.FormatInt(i, 10)
		}
		return t.String()
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			parts[i] = canon(e)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case map[string]any:
		// The bigint tag folds to its integer (the ONLY single-key object that is not a real record).
		if s, ok := t["$bigint"].(string); ok && len(t) == 1 {
			return s
		}
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, len(keys))
		for i, k := range keys {
			parts[i] = strconv.Quote(k) + ":" + canon(t[k])
		}
		return "{" + strings.Join(parts, ",") + "}"
	default:
		return fmt.Sprintf("<?%T>", v)
	}
}

// reflectToAny lowers a bc-generated typed result (structs of *float64 / *string / int64 / nested
// slices + pointers) into the plain `any` tree canon compares. A struct field's WIRE KEY is its Go
// field name with the first letter lowercased — bc capitalizes the wire key's first letter to make the
// field exported, so the inverse recovers it (Author_id → author_id, Id → id, LastInsertRowid →
// lastInsertRowid). No column of this corpus needs any other transform.
func reflectToAny(rv reflect.Value) any {
	switch rv.Kind() {
	case reflect.Interface, reflect.Ptr:
		if rv.IsNil() {
			return nil
		}
		return reflectToAny(rv.Elem())
	case reflect.Slice, reflect.Array:
		out := make([]any, rv.Len())
		for i := 0; i < rv.Len(); i++ {
			out[i] = reflectToAny(rv.Index(i))
		}
		return out
	case reflect.Struct:
		m := make(map[string]any, rv.NumField())
		t := rv.Type()
		for i := 0; i < t.NumField(); i++ {
			m[lowerFirst(t.Field(i).Name)] = reflectToAny(rv.Field(i))
		}
		return m
	case reflect.String:
		return rv.String()
	case reflect.Bool:
		return rv.Bool()
	case reflect.Float32, reflect.Float64:
		return rv.Float()
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return rv.Int()
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return int64(rv.Uint())
	default:
		return nil
	}
}

func lowerFirst(s string) string {
	if s == "" {
		return s
	}
	return strings.ToLower(s[:1]) + s[1:]
}

// bcToAny lowers a runtime read result (bc.Value rows: *bc.Obj + float64/string/bool/nil) into the
// plain `any` tree — used for the post-write DB-state assertion, which reads through the runtime seam.
func bcToAny(v any) any {
	switch t := v.(type) {
	case nil, bool, string, float64, int64:
		return t
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = bcToAny(e)
		}
		return out
	default:
		rv := reflect.ValueOf(v)
		// *bc.Obj is an ordered map (exported Keys []string + Vals map[string]Value); read it via
		// reflection so the runner needs no compile dependency on bc's Obj internals.
		if rv.Kind() == reflect.Ptr && !rv.IsNil() {
			rv = rv.Elem()
		}
		if rv.Kind() == reflect.Struct {
			keysF := rv.FieldByName("Keys")
			valsF := rv.FieldByName("Vals")
			if keysF.IsValid() && valsF.IsValid() && keysF.Kind() == reflect.Slice {
				m := make(map[string]any, keysF.Len())
				for i := 0; i < keysF.Len(); i++ {
					k := keysF.Index(i).String()
					m[k] = bcToAny(valsF.MapIndex(reflect.ValueOf(k)).Interface())
				}
				return m
			}
		}
		if rv.Kind() == reflect.Slice {
			out := make([]any, rv.Len())
			for i := 0; i < rv.Len(); i++ {
				out[i] = bcToAny(rv.Index(i).Interface())
			}
			return out
		}
		return v
	}
}

// ── input decode (corpus JSON → the entry's positional native args) ────────────────────────────────

func i64(m map[string]any, k string) int64 {
	f, _ := m[k].(float64)
	return int64(f)
}

// optStr maps an optional predicate input (Feed's `status` / `since`) to a *string — nil when the key
// is absent (the SKIP-drop case) or JSON null.
func optStr(m map[string]any, k string) *string {
	v, ok := m[k]
	if !ok || v == nil {
		return nil
	}
	s, _ := v.(string)
	return &s
}

// optI64 is the INT twin of optStr (PagedFeed's `minId` cursor) — nil on an absent / null key.
func optI64(m map[string]any, k string) *int64 {
	v, ok := m[k]
	if !ok || v == nil {
		return nil
	}
	f, _ := v.(float64)
	n := int64(f)
	return &n
}

func i64s(m map[string]any, k string) []int64 {
	arr, _ := m[k].([]any)
	out := make([]int64, len(arr))
	for i, e := range arr {
		f, _ := e.(float64)
		out[i] = int64(f)
	}
	return out
}

func records(m map[string]any) []map[string]any {
	arr, _ := m["rows"].([]any)
	out := make([]map[string]any, len(arr))
	for i, e := range arr {
		out[i], _ = e.(map[string]any)
	}
	return out
}

// entryFn is one endpoint of the dispatch TABLE below: the bound context, the dialect flag and the vector's input,
// returning what the generated method returned. Every body is a signature-direct call on the
// dialect's generated package (CLAUDE.md §3.1) — the table only decides WHICH one runs.
type entryFn func(ctx context.Context, postgres bool, in map[string]any) (any, error)

// dispatch is the conformance runner's endpoint table — the sanctioned harness form (CLAUDE.md §3,
// the same shape python/php already have with `ops[vector["entry"]]`). It is a TABLE and not a
// `switch` for one reason: the set of entries this runner can dispatch is then a VALUE, so
// `missingEntries` can assert the corpus is covered before a single query runs. A `switch` ends in
// a catch-all, so a missed endpoint compiled and surfaced only as a failing vector on a live
// database — and the static scanner that used to look for it was fooled twice by comment and
// string syntax it did not model (#201, #222).
//
// The batch endpoints bind a per-dialect input shape (PG columnar arrays vs MySQL/SQLite one record
// array), so those bodies branch on `postgres`.
var dispatch = map[string]entryFn{
	"posts": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.Posts(ctx, i64(in, "authorId"))
		}
		return my.Posts(ctx, i64(in, "authorId"))
	},
	"postsTop": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.PostsTop(ctx)
		}
		return my.PostsTop(ctx)
	},
	"page": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.Page(ctx, i64(in, "limit"), i64(in, "offset"))
		}
		return my.Page(ctx, i64(in, "limit"), i64(in, "offset"))
	},
	"postsByIds": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.PostsByIds(ctx, i64s(in, "ids"))
		}
		return my.PostsByIds(ctx, i64s(in, "ids"))
	},
	"feed": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.Feed(ctx, i64(in, "authorId"), optStr(in, "status"), optStr(in, "since"))
		}
		return my.Feed(ctx, i64(in, "authorId"), optStr(in, "status"), optStr(in, "since"))
	},
	"pagedFeed": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.PagedFeed(ctx, i64(in, "authorId"), optI64(in, "minId"), optStr(in, "status"), i64(in, "limit"), i64(in, "offset"))
		}
		return my.PagedFeed(ctx, i64(in, "authorId"), optI64(in, "minId"), optStr(in, "status"), i64(in, "limit"), i64(in, "offset"))
	},
	"optionalOnlyFeed": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.OptionalOnlyFeed(ctx, optI64(in, "authorId"), optStr(in, "status"))
		}
		return my.OptionalOnlyFeed(ctx, optI64(in, "authorId"), optStr(in, "status"))
	},
	"quotedOrderFeed": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.QuotedOrderFeed(ctx, i64(in, "authorId"), optI64(in, "minId"), i64(in, "limit"))
		}
		return my.QuotedOrderFeed(ctx, i64(in, "authorId"), optI64(in, "minId"), i64(in, "limit"))
	},
	"quotedWhereOrderFeed": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.QuotedWhereOrderFeed(ctx, optStr(in, "status"))
		}
		return my.QuotedWhereOrderFeed(ctx, optStr(in, "status"))
	},
	"viewFeed": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.ViewFeed(ctx, optStr(in, "status"))
		}
		return my.ViewFeed(ctx, optStr(in, "status"))
	},
	"usersWithPosts": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.UsersWithPosts(ctx)
		}
		return my.UsersWithPosts(ctx)
	},
	"racksWithBins": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RacksWithBins(ctx, i64(in, "siteId"))
		}
		return my.RacksWithBins(ctx, i64(in, "siteId"))
	},
	"postsWithAuthor": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.PostsWithAuthor(ctx)
		}
		return my.PostsWithAuthor(ctx)
	},
	"notes": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.Notes(ctx)
		}
		return my.Notes(ctx)
	},
	"notesByAuthor": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.NotesByAuthor(ctx, i64(in, "authorId"))
		}
		return my.NotesByAuthor(ctx, i64(in, "authorId"))
	},
	"usersWithFilteredRelations": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.UsersWithFilteredRelations(ctx)
		}
		return my.UsersWithFilteredRelations(ctx)
	},
	"createPost": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreatePost(ctx, optI64(in, "id"), optI64(in, "authorId"), optStr(in, "title"), optStr(in, "status"), optStr(in, "createdAt"))
		}
		return my.CreatePost(ctx, optI64(in, "id"), optI64(in, "authorId"), optStr(in, "title"), optStr(in, "status"), optStr(in, "createdAt"))
	},
	"renamePost": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RenamePost(ctx, optStr(in, "title"), i64(in, "id"))
		}
		return my.RenamePost(ctx, optStr(in, "title"), i64(in, "id"))
	},
	"removePost": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemovePost(ctx, i64(in, "id"))
		}
		return my.RemovePost(ctx, i64(in, "id"))
	},
	"createPostReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreatePostReturning(ctx, optI64(in, "id"), optI64(in, "authorId"), optStr(in, "title"), optStr(in, "status"), optStr(in, "createdAt"))
		}
		return my.CreatePostReturning(ctx, optI64(in, "id"), optI64(in, "authorId"), optStr(in, "title"), optStr(in, "status"), optStr(in, "createdAt"))
	},
	"renamePostReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RenamePostReturning(ctx, optStr(in, "title"), i64(in, "id"))
		}
		return my.RenamePostReturning(ctx, optStr(in, "title"), i64(in, "id"))
	},
	"removePostReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemovePostReturning(ctx, i64(in, "id"))
		}
		return my.RemovePostReturning(ctx, i64(in, "id"))
	},
	"createDoc": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreateDoc(ctx, optStr(in, "docId"), optStr(in, "title"))
		}
		return my.CreateDoc(ctx, optStr(in, "docId"), optStr(in, "title"))
	},
	"createLine": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreateLine(ctx, optI64(in, "orderId"), optI64(in, "lineNo"), optStr(in, "sku"))
		}
		return my.CreateLine(ctx, optI64(in, "orderId"), optI64(in, "lineNo"), optStr(in, "sku"))
	},
	"restatusPostsReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RestatusPostsReturning(ctx, optStr(in, "status"), i64(in, "authorId"))
		}
		return my.RestatusPostsReturning(ctx, optStr(in, "status"), i64(in, "authorId"))
	},
	"removePostsByAuthorReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemovePostsByAuthorReturning(ctx, i64(in, "authorId"))
		}
		return my.RemovePostsByAuthorReturning(ctx, i64(in, "authorId"))
	},
	"typedRows": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.TypedRows(ctx)
		}
		return my.TypedRows(ctx)
	},
	"removeTags": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemoveTags(ctx, i64s(in, "ids"))
		}
		return my.RemoveTags(ctx, i64s(in, "ids"))
	},
	"removeTagsReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemoveTagsReturning(ctx, i64s(in, "ids"))
		}
		return my.RemoveTagsReturning(ctx, i64s(in, "ids"))
	},
	"createTags": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreateTags(ctx, optI64s(in, "rows_id"), optI64s(in, "rows_post_id"), optStrs(in, "rows_label"))
		}
		rows := make([]my.CreateTagsRecord, 0)
		for _, r := range records(in) {
			rows = append(rows, my.CreateTagsRecord{Id: optI64(r, "id"), Post_id: optI64(r, "post_id"), Label: optStr(r, "label")})
		}
		return my.CreateTags(ctx, rows)
	},
	"createTagsReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreateTagsReturning(ctx, optI64s(in, "rows_id"), optI64s(in, "rows_post_id"), optStrs(in, "rows_label"))
		}
		rows := make([]my.CreateTagsReturningRecord, 0)
		for _, r := range records(in) {
			rows = append(rows, my.CreateTagsReturningRecord{Id: optI64(r, "id"), Post_id: optI64(r, "post_id"), Label: optStr(r, "label")})
		}
		return my.CreateTagsReturning(ctx, rows)
	},
	"relabelTagsReturning": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RelabelTagsReturning(ctx, optI64s(in, "rows_id"), optStrs(in, "rows_label"))
		}
		rows := make([]my.RelabelTagsReturningRecord, 0)
		for _, r := range records(in) {
			rows = append(rows, my.RelabelTagsReturningRecord{Id: optI64(r, "id"), Label: optStr(r, "label")})
		}
		return my.RelabelTagsReturning(ctx, rows)
	},
	"renameNote": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RenameNote(ctx, optStr(in, "body"), i64(in, "id"))
		}
		return my.RenameNote(ctx, optStr(in, "body"), i64(in, "id"))
	},
	"removeNote": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemoveNote(ctx, i64(in, "id"))
		}
		return my.RemoveNote(ctx, i64(in, "id"))
	},
	"removeNotes": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RemoveNotes(ctx, i64s(in, "ids"))
		}
		return my.RemoveNotes(ctx, i64s(in, "ids"))
	},
	"renameNotes": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.RenameNotes(ctx, optI64s(in, "rows_id"), optStrs(in, "rows_body"))
		}
		rows := make([]my.RenameNotesRecord, 0)
		for _, r := range records(in) {
			rows = append(rows, my.RenameNotesRecord{Body: optStr(r, "body"), Id: optI64(r, "id")})
		}
		return my.RenameNotes(ctx, rows)
	},
	"createStamps": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.CreateStamps(ctx, optI64s(in, "rows_id"), optStrs(in, "rows_at"))
		}
		rows := make([]my.CreateStampsRecord, 0)
		for _, r := range records(in) {
			rows = append(rows, my.CreateStampsRecord{At: optStr(r, "at"), Id: optI64(r, "id")})
		}
		return my.CreateStamps(ctx, rows)
	},
	"moveStamps": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.MoveStamps(ctx, optI64s(in, "rows_id"), optStrs(in, "rows_at"))
		}
		rows := make([]my.MoveStampsRecord, 0)
		for _, r := range records(in) {
			rows = append(rows, my.MoveStampsRecord{At: optStr(r, "at"), Id: optI64(r, "id")})
		}
		return my.MoveStamps(ctx, rows)
	},
	"stampsAt": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		if postgres {
			return pg.StampsAt(ctx, *optStr(in, "at"))
		}
		return my.StampsAt(ctx, *optStr(in, "at"))
	},
	"stampsIn": func(ctx context.Context, postgres bool, in map[string]any) (any, error) {
		times := make([]string, 0)
		for _, t := range optStrs(in, "times") {
			times = append(times, *t)
		}
		if postgres {
			return pg.StampsIn(ctx, times)
		}
		return my.StampsIn(ctx, times)
	},
}

// callEntry runs one vector's endpoint. The catch-all is kept as a runtime guard, but it is no
// longer the only thing standing between a missed endpoint and a live-DB failure: main asserts
// coverage from the same table before connecting.
func callEntry(ctx context.Context, dialect, entry string, in map[string]any) (any, error) {
	fn, ok := dispatch[entry]
	if !ok {
		return nil, fmt.Errorf("unknown entry %q", entry)
	}
	return fn(ctx, dialect == "postgres", in)
}

// gap is one corpus entry the dispatch table cannot serve, with how many vectors would have failed.
type gap struct {
	entry   string
	vectors int
}

// entryCoverage compares the corpus against `dispatch`: how many DISTINCT entries it uses, and which
// of them have no arm. One walk, and the only place that comparison is made — main asserts it before
// connecting, and `--check-coverage` reports it as a gate.
func entryCoverage(corpus corpusT) (used int, missing []gap) {
	counts := map[string]int{}
	order := []string{}
	for _, v := range corpus.Vectors {
		if _, seen := counts[v.Entry]; !seen {
			order = append(order, v.Entry)
		}
		counts[v.Entry]++
	}
	sort.Strings(order)
	for _, e := range order {
		if _, ok := dispatch[e]; !ok {
			missing = append(missing, gap{entry: e, vectors: counts[e]})
		}
	}
	return len(order), missing
}

// ── statement TAP: the SQL the runtime handed the driver, at the runtime SQL seam ───────────
//
// A middleware on the runtime's OWN execute/run seam — the SAME layer the python `_TapDriver` and php
// middleware tap. What it records is the exact driver-bound form: the dynamic (SKIP) WHERE already
// assembled, `?`→`$N` already rendered and the array params already encoded. Schema + DB-state queries
// run OFF this seam (raw *sql.DB / a snapshot taken before), so a vector's log is only its own ops.

var stmtLog []stmtT

func recordStmt(sqlText string, args []any) {
	if sqlText == "BEGIN" || sqlText == "COMMIT" { // the transaction's, and no part of a vector
		return
	}
	// Copy the args into the plain-JSON tree canon compares (encode/no-encode is folded there).
	params := make([]any, len(args))
	for i, a := range args {
		params[i] = argToAny(a)
	}
	stmtLog = append(stmtLog, stmtT{Sql: sqlText, Params: params})
}

// argToAny lowers ONE driver-bound arg into the plain tree. A PG array param binds as a Go []any
// (native array); every other dialect binds a scalar or a JSON-string array. Nested arrays recurse.
func argToAny(a any) any {
	switch t := a.(type) {
	case nil, bool, string, float64, int64, int:
		return t
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = argToAny(e)
		}
		return out
	default:
		rv := reflect.ValueOf(a)
		if rv.Kind() == reflect.Pointer { // an element of a nullable column's array
			if rv.IsNil() {
				return nil
			}
			return argToAny(rv.Elem().Interface())
		}
		if rv.Kind() == reflect.Slice {
			out := make([]any, rv.Len())
			for i := 0; i < rv.Len(); i++ {
				out[i] = argToAny(rv.Index(i).Interface())
			}
			return out
		}
		switch rv.Kind() {
		case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
			return rv.Int()
		case reflect.Float32, reflect.Float64:
			return rv.Float()
		}
		return a
	}
}

// ── one leg ────────────────────────────────────────────────────────────────────────────────────────

type tally struct {
	Pass int `json:"pass"`
	Fail int `json:"fail"`
}

func runVector(db *sql.DB, ctx *rt.ExecutionContext, v vecT) (bool, string) {
	stmtLog = nil
	var result any
	call := func(ctx context.Context) (err error) {
		result, err = callEntry(ctx, v.Dialect, v.Entry, v.Input)
		return err
	}
	bound := rt.BindLeafTransport(ctx, v.Dialect)
	var callErr error
	if len(v.ExpectedDbState) > 0 { // a write
		callErr = rt.WithAmbientTransaction(bound, call)
	} else {
		callErr = call(bound)
	}
	// Snapshot the vector's statements BEFORE any DB-state query (which runs through the same seam).
	got := make([]stmtT, len(stmtLog))
	copy(got, stmtLog)

	var problems []string
	if callErr != nil {
		return false, "threw: " + callErr.Error()
	}
	// Statements.
	gotStmts := stmtsToAny(got)
	wantStmts := stmtsToAny(v.ExpectedStatements)
	if canon(gotStmts) != canon(wantStmts) {
		problems = append(problems, "statements "+canon(gotStmts)+" != "+canon(wantStmts))
	}
	// The FULL typed result (nested children + their values, #150).
	gotRes := reflectToAny(reflect.ValueOf(result))
	if canon(gotRes) != canon(v.ExpectedResult) {
		problems = append(problems, "result "+canon(gotRes)+" != "+canon(v.ExpectedResult))
	}
	// DB state after a write, read through the runtime seam (typed rows).
	for _, s := range v.ExpectedDbState {
		res, err := rt.RawExecute(ctx, s.Query, nil, rt.RawExecuteOptions{})
		if err != nil {
			problems = append(problems, fmt.Sprintf("db-state '%s' query error: %v", s.Query, err))
			continue
		}
		// RawExecute lifts the seam rows to bc objects; bcToAny lowers the []bc.Value via reflection (its slice
		// branch), so no separate []any copy is needed.
		gotRows := bcToAny(res.Rows)
		if canon(gotRows) != canon(s.Rows) {
			problems = append(problems, fmt.Sprintf("db-state '%s': %s != %s", s.Query, canon(gotRows), canon(s.Rows)))
		}
	}
	return len(problems) == 0, strings.Join(problems, "; ")
}

func stmtsToAny(ss []stmtT) any {
	out := make([]any, len(ss))
	for i, s := range ss {
		params := make([]any, len(s.Params))
		for j, p := range s.Params {
			params[j] = normalizeJSONParam(p)
		}
		out[i] = map[string]any{"sql": s.Sql, "params": params}
	}
	return out
}

// normalizeJSONParam parses a param that is a JSON-DOCUMENT string (a `?`-bound json_each / JSON_TABLE
// payload — the batch-record and IN-list array param MySQL binds as ONE JSON text) into its structural
// value, so canon compares it by CONTENT with its object keys sorted — exactly as canon already
// compares every result/db-state object. It runs on BOTH the observed and the expected side (both flow
// through this function), so it never changes WHICH statements match; it only stops a param's JSON key
// ORDER from mattering. The module bc generates writes a record in the order of its declared type
// (id,label,post_id) whereas the TS reference the corpus was captured from keeps the order of the
// input (id,post_id,label); the JSON object those two produce is the SAME logical param (JSON_TABLE
// extracts by `$.name`, never by position), so a byte compare of the serialization would flag a
// non-contract detail. A wrong value, a missing/extra key, or a non-JSON param still fails (only order
// is neutralized). A scalar param (number/plain string) is left untouched.
func normalizeJSONParam(p any) any {
	s, ok := p.(string)
	if !ok {
		return p
	}
	t := strings.TrimSpace(s)
	if t == "" || (t[0] != '[' && t[0] != '{') {
		return p
	}
	var parsed any
	if err := json.Unmarshal([]byte(s), &parsed); err != nil {
		return p
	}
	return parsed
}

func runLeg(dialect string, db *sql.DB, corpus corpusT) tally {
	t := tally{}
	var vectors []vecT
	for _, v := range corpus.Vectors {
		if v.Dialect == dialect {
			vectors = append(vectors, v)
		}
	}
	fmt.Fprintf(os.Stderr, "\nlivedb-%s — %d vectors (real %s)\n", dialect, len(vectors), dialect)
	ctx := rt.ContextForDB(db)
	for _, v := range vectors {
		// Every vector starts from the SAME seeded state the TS leg captured from (raw, OFF the seam).
		if err := applySchema(db, corpus.Schema); err != nil {
			t.Fail++
			fmt.Fprintf(os.Stderr, "  XX  %s\n      seed: %v\n", v.Name, err)
			continue
		}
		ok, detail := runVector(db, ctx, v)
		if ok {
			t.Pass++
			fmt.Fprintf(os.Stderr, "  ok  %s\n", v.Name)
		} else {
			t.Fail++
			fmt.Fprintf(os.Stderr, "  XX  %s\n      %s\n", v.Name, detail)
		}
	}
	return t
}

func applySchema(db *sql.DB, schema []string) error {
	for _, s := range schema {
		if _, err := db.Exec(s); err != nil {
			return fmt.Errorf("%q: %w", s, err)
		}
	}
	return nil
}

// ── main ───────────────────────────────────────────────────────────────────────────────────────────

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func pgDSN() string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"),
		envOr("TEST_DB_NAME", "testdb"))
}

func mysqlDSN() string { return mysqlDSNOn(envOr("TEST_MYSQL_DB", "testdb")) }

// mysqlDSNOn is [mysqlDSN] on the named database of the same server.
func mysqlDSNOn(database string) string {
	return fmt.Sprintf("%s:%s@tcp(%s:%s)/%s?multiStatements=false",
		envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
		envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), database)
}

func printSummary(suites map[string]tally, totalPass, totalFail int, versionMismatch bool) {
	out, _ := json.Marshal(map[string]any{
		"lang":             "go-livedb",
		"suites":           suites,
		"total_pass":       totalPass,
		"total_fail":       totalFail,
		"version_mismatch": versionMismatch,
	})
	fmt.Println(string(out))
}

func main() {
	fmt.Fprintln(os.Stderr, "litedbmodel SCP LIVE-DB conformance — Go runner (bc-generated modules, real PG + MySQL)")

	corpusPath := envOr("LITEDBMODEL_LIVEDB_VECTORS", "")
	if corpusPath == "" {
		fmt.Fprintln(os.Stderr, "FATAL: LITEDBMODEL_LIVEDB_VECTORS is not set")
		os.Exit(2)
	}
	data, err := os.ReadFile(corpusPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: cannot read corpus %s: %v\n", corpusPath, err)
		os.Exit(2)
	}
	var corpus corpusT
	if err := json.Unmarshal(data, &corpus); err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: cannot parse corpus: %v\n", err)
		os.Exit(2)
	}
	if corpus.CorpusVersion != SupportedCorpusVersion {
		fmt.Fprintf(os.Stderr, "FAIL-CLOSED: corpusVersion %d != %d\n", corpus.CorpusVersion, SupportedCorpusVersion)
		printSummary(map[string]tally{}, 0, 0, true)
		os.Exit(2)
	}

	// Every entry the corpus uses has an arm — asserted HERE, with the corpus parsed and no database
	// touched yet, which is the only point where the question is both answerable and free. An endpoint
	// added to conformance/harness.ts needs a new arm in `dispatch`; without this the miss reached
	// `callEntry`'s catch-all and surfaced as a failing VECTOR, after docker was up and the other three
	// language legs had run. `--check-coverage` stops here, so the same assertion is a gate that needs
	// no server (#222).
	used, missing := entryCoverage(corpus)
	checkOnly := len(os.Args) > 1 && os.Args[1] == "--check-coverage"
	if len(missing) > 0 {
		fmt.Fprintf(os.Stderr, "FAIL-CLOSED: %d of the %d entries this corpus uses have NO arm in the dispatch table:\n", len(missing), used)
		for _, m := range missing {
			fmt.Fprintf(os.Stderr, "    %s   (%d vector(s))\n", m.entry, m.vectors)
		}
		fmt.Fprintln(os.Stderr, "Add each to `dispatch` in go/conformance/livedb/livedb_runner.go.")
		if !checkOnly {
			printSummary(map[string]tally{}, 0, 0, true)
		}
		os.Exit(2)
	}
	if checkOnly {
		fmt.Printf("✅ go livedb runner: every one of the %d entries the %d-vector corpus uses has an arm in the dispatch table (%d arms declared)\n",
			used, len(corpus.Vectors), len(dispatch))
		return
	}

	pgdb, err := rt.OpenPostgres(pgDSN())
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: Postgres unreachable — %v\n", err)
		os.Exit(3)
	}
	defer pgdb.Close()
	mydb, err := rt.OpenMysql(mysqlDSN())
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: MySQL unreachable — %v\n", err)
		os.Exit(3)
	}
	defer mydb.Close()

	// The statement tap is registered once, process-globally (the seam middleware every statement funnels
	// through). Schema + DB-state run OFF this seam, so a vector's log holds only its own ops.
	mw := rt.NewMiddleware(rt.MiddlewareConfig{
		Execute: func(_ any, next rt.ExecNext, sqlText string, args []any) (any, error) {
			recordStmt(sqlText, args)
			return next(sqlText, args)
		},
	})
	unregister := rt.RegisterMiddleware(context.Background(), mw.Descriptor())
	defer unregister()

	suites := map[string]tally{}
	suites["livedb-pg"] = runLeg("postgres", pgdb, corpus)
	suites["livedb-mysql"] = runLeg("mysql", mydb, corpus)

	totalPass, totalFail := 0, 0
	for _, t := range suites {
		totalPass += t.Pass
		totalFail += t.Fail
	}
	fmt.Fprintf(os.Stderr, "\n%d passed, %d failed / %d live-DB vectors\n", totalPass, totalFail, totalPass+totalFail)
	printSummary(suites, totalPass, totalFail, false)
	if totalFail > 0 {
		os.Exit(1)
	}
}

// optI64s maps a NULL-able column array (PG's one-array-per-column UNNEST bind) to []*int64 — a nil
// element for a JSON null.
func optI64s(m map[string]any, k string) []*int64 {
	arr, _ := m[k].([]any)
	out := make([]*int64, len(arr))
	for i, e := range arr {
		if f, ok := e.(float64); ok {
			n := int64(f)
			out[i] = &n
		}
	}
	return out
}

// optStrs is the TEXT twin of optI64s.
func optStrs(m map[string]any, k string) []*string {
	arr, _ := m[k].([]any)
	out := make([]*string, len(arr))
	for i, e := range arr {
		if s, ok := e.(string); ok {
			out[i] = &s
		}
	}
	return out
}
