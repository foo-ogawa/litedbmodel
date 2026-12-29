// litedbmodel SCP LIVE-DB conformance — the Go leg (#36 WS7g; leaf/emitter cutover #144, #163).
//
// What runs here is the module bc GENERATED for this language from the SAME declaration the TS leg
// runs (conformance/declarations.ts → lowerBehaviors → `bc generate --lang go-typed-native`, one module
// per dialect, written by conformance/gen-livedb.ts). Nothing is replayed from a serialized
// bundle: a leaf-executed module needs a LIVE in-process handle, which is why the recorder-era
// bundle-replay model is gone.
//
// The ONLY hand-wiring is the two things that make the generated module callable: BIND the op-agnostic
// leaf transport to a live *sql.DB (litedbmodel_runtime.BindLeafTransport returns the context the
// generated entries take) and CALL the generated function a vector names, with the vector's input as its arguments.
//
// Every vector is compared against what the TS leg observed on the SAME database for the SAME dialect
// (conformance/vectors-livedb/livedb.json): the ORDERED statements the leaf handed the driver (captured
// at the runtime's SQL seam via a middleware — the SAME seam the python/php taps use), the FULL nested
// typed result (relation children and their field VALUES included — a row count is not a check, #150),
// and the resulting DB state for a write.
//
// REAL DBs, no mock, NO silent skip: if PG or MySQL is unreachable this ERRORS OUT LOUDLY (exit 3).
// SQLite is a database file in a temporary directory, removed when the runner ends.
// Emits the machine-readable JSON summary the orchestrator expects as its LAST stdout line:
//
//	{"lang":"go-livedb","suites":{"livedb-sqlite":{..},"livedb-pg":{..},"livedb-mysql":{..}},"total_pass",...}
//
// Exit: 0 all pass, 1 any fail, 2 corpus-version mismatch, 3 DB unreachable.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	my "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/mysql"
	pg "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/postgres"
	lite "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/sqlite"
)

// SupportedCorpusVersion is the corpus schema version this leg supports (harness.CORPUS_VERSION —
// fail-closed on a mismatch, exactly as the python/php legs do).
// @implements GEN-2, GEN-15
const SupportedCorpusVersion = 5

// ── corpus shapes (the pure-JSON corpus; runner-side decode, values folded at compare) ─────────────

// @implements GEN-2, GEN-15
type corpusT struct {
	CorpusVersion int      `json:"corpusVersion"`
	Schema        []string `json:"schema"`
	// What a database applies after them.
	OwnSchema map[string][]string `json:"ownSchema"`
	Vectors   []vecT              `json:"vectors"`
}

// @implements GEN-2, GEN-15
type vecT struct {
	Name               string         `json:"name"`
	Dialect            string         `json:"dialect"`
	Entry              string         `json:"entry"`
	Input              map[string]any `json:"input"`
	ExpectedStatements []stmtT        `json:"expectedStatements"`
	ExpectedResult     any            `json:"expectedResult"`
	ExpectedDbState    []stateT       `json:"expectedDbState"`
	ExpectedError      any            `json:"expectedError"`
}

// @implements GEN-2, GEN-15
type stmtT struct {
	Sql    string `json:"sql"`
	Params []any  `json:"params"`
}

// @implements GEN-2, GEN-15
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

// @implements GEN-2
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
// @implements GEN-2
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
			if !t.Field(i).Anonymous { // what a row keeps of the rows it was read with
				m[declaredName(t.Field(i).Name)] = reflectToAny(rv.Field(i))
			}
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

// declaredName is the name a column is declared by, of its field: `F_Body` is that of one that begins with a capital.
// @implements GEN-2
func declaredName(field string) string {
	if name, capital := strings.CutPrefix(field, "F_"); capital {
		return name
	}
	return lowerFirst(field)
}

// @implements GEN-2
func lowerFirst(s string) string {
	if s == "" {
		return s
	}
	return strings.ToLower(s[:1]) + s[1:]
}

// ── the generated functions, by the entry of a vector ───────────────────────────────────────────────

// entry is one method of the declaration: the function generated of it for each dialect (the same signature), and the
// names of its arguments, which a Go function does not keep.
// @implements GEN-2
type entry struct {
	lite, pg, my any
	args         []string
}

// dispatch is what this runner can call. It is a table, so that entryCoverage can say what it misses before a single query
// runs.
// @implements GEN-2
var dispatch = map[string]entry{
	"posts":                        {lite.Posts, pg.Posts, my.Posts, []string{"authorId"}},
	"postsFrom":                    {lite.PostsFrom, pg.PostsFrom, my.PostsFrom, nil},
	"postsTop":                     {lite.PostsTop, pg.PostsTop, my.PostsTop, nil},
	"page":                         {lite.Page, pg.Page, my.Page, []string{"limit", "offset"}},
	"postsByIds":                   {lite.PostsByIds, pg.PostsByIds, my.PostsByIds, []string{"ids"}},
	"pageGiven":                    {lite.PageGiven, pg.PageGiven, my.PageGiven, []string{"limit", "offset"}},
	"selectUpper":                  {lite.SelectUpper, pg.SelectUpper, my.SelectUpper, nil},
	"selectRenamed":                {lite.SelectRenamed, pg.SelectRenamed, my.SelectRenamed, nil},
	"selectCoalesced":              {lite.SelectCoalesced, pg.SelectCoalesced, my.SelectCoalesced, nil},
	"selectDistinct":               {lite.SelectDistinct, pg.SelectDistinct, my.SelectDistinct, nil},
	"selectTableStar":              {lite.SelectTableStar, pg.SelectTableStar, my.SelectTableStar, nil},
	"selectSpaced":                 {lite.SelectSpaced, pg.SelectSpaced, my.SelectSpaced, nil},
	"selectJoined":                 {lite.SelectJoined, pg.SelectJoined, my.SelectJoined, nil},
	"pageOfAuthors":                {lite.PageOfAuthors, pg.PageOfAuthors, my.PageOfAuthors, []string{"authorIds", "limit", "offset", "status"}},
	"postsByIdsJoined":             {lite.PostsByIdsJoined, pg.PostsByIdsJoined, my.PostsByIdsJoined, []string{"ids", "limit"}},
	"lastOfStatuses":               {lite.LastOfStatuses, pg.LastOfStatuses, my.LastOfStatuses, []string{"statuses"}},
	"firstNotesOf":                 {lite.FirstNotesOf, pg.FirstNotesOf, my.FirstNotesOf, []string{"authorIds"}},
	"feed":                         {lite.Feed, pg.Feed, my.Feed, []string{"authorId", "status", "since"}},
	"pagedFeed":                    {lite.PagedFeed, pg.PagedFeed, my.PagedFeed, []string{"authorId", "limit", "offset", "minId", "status"}},
	"eitherFeed":                   {lite.EitherFeed, pg.EitherFeed, my.EitherFeed, []string{"authorId", "status", "title"}},
	"optionalOnlyFeed":             {lite.OptionalOnlyFeed, pg.OptionalOnlyFeed, my.OptionalOnlyFeed, []string{"authorId", "status"}},
	"quotedOrderFeed":              {lite.QuotedOrderFeed, pg.QuotedOrderFeed, my.QuotedOrderFeed, []string{"authorId", "limit", "minId"}},
	"quotedWhereOrderFeed":         {lite.QuotedWhereOrderFeed, pg.QuotedWhereOrderFeed, my.QuotedWhereOrderFeed, []string{"status"}},
	"viewFeed":                     {lite.ViewFeed, pg.ViewFeed, my.ViewFeed, []string{"status"}},
	"usersWithPosts":               {lite.UsersWithPosts, pg.UsersWithPosts, my.UsersWithPosts, nil},
	"authorsRead":                  {lite.AuthorsRead, pg.AuthorsRead, my.AuthorsRead, nil},
	"usersIn":                      {lite.UsersIn, pg.UsersIn, my.UsersIn, []string{"ids"}},
	"userOf":                       {lite.UserOf, pg.UserOf, my.UserOf, []string{"id"}},
	"postsIn":                      {lite.PostsIn, pg.PostsIn, my.PostsIn, []string{"ids"}},
	"membersIn":                    {lite.MembersIn, pg.MembersIn, my.MembersIn, []string{"ids"}},
	"slotsIn":                      {lite.SlotsIn, pg.SlotsIn, my.SlotsIn, []string{"ids"}},
	"switchesIn":                   {lite.SwitchesIn, pg.SwitchesIn, my.SwitchesIn, []string{"ids"}},
	"match":                        {lite.Match, pg.Match, my.Match, []string{"ids"}},
	"yield":                        {lite.Yield, pg.Yield, my.Yield, []string{"ids"}},
	"lambda":                       {lite.Lambda, pg.Lambda, my.Lambda, []string{"type", "self"}},
	"global":                       {lite.Global, pg.Global, my.Global, []string{"words"}},
	"del":                          {lite.Del, pg.Del, my.Del, []string{"words"}},
	"is":                           {lite.Is, pg.Is, my.Is, []string{"ids"}},
	"except":                       {lite.Except, pg.Except, my.Except, []string{"rows"}},
	"exec":                         {lite.Exec, pg.Exec, my.Exec, []string{"rows"}},
	"raise":                        {lite.Raise, pg.Raise, my.Raise, []string{"rows"}},
	"move":                         {lite.Move, pg.Move, my.Move, []string{"id", "type", "fn", "self", "def", "err", "ctx"}},
	"print":                        {lite.Print, pg.Print, my.Print, []string{"rows"}},
	"import":                       {lite.Import, pg.Import, my.Import, []string{"sql", "params", "input"}},
	"shelvesIn":                    {lite.ShelvesIn, pg.ShelvesIn, my.ShelvesIn, []string{"ids"}},
	"matesIn":                      {lite.MatesIn, pg.MatesIn, my.MatesIn, []string{"ids"}},
	"oldMatesIn":                   {lite.OldMatesIn, pg.OldMatesIn, my.OldMatesIn, []string{"ids"}},
	"matesRead":                    {lite.MatesRead, pg.MatesRead, my.MatesRead, nil},
	"tokensIn":                     {lite.TokensIn, pg.TokensIn, my.TokensIn, []string{"ids"}},
	"tokenUsesIn":                  {lite.TokenUsesIn, pg.TokenUsesIn, my.TokenUsesIn, []string{"ids"}},
	"tokensRead":                   {lite.TokensRead, pg.TokensRead, my.TokensRead, nil},
	"writersIn":                    {lite.WritersIn, pg.WritersIn, my.WritersIn, []string{"ids"}},
	"writersRead":                  {lite.WritersRead, pg.WritersRead, my.WritersRead, nil},
	"payersIn":                     {lite.PayersIn, pg.PayersIn, my.PayersIn, []string{"ids"}},
	"paymentsIn":                   {lite.PaymentsIn, pg.PaymentsIn, my.PaymentsIn, []string{"ids"}},
	"payersRead":                   {lite.PayersRead, pg.PayersRead, my.PayersRead, nil},
	"paymentsRead":                 {lite.PaymentsRead, pg.PaymentsRead, my.PaymentsRead, nil},
	"createLamp":                   {lite.CreateLamp, pg.CreateLamp, my.CreateLamp, []string{"id", "lit", "level"}},
	"createLamps":                  {lite.CreateLamps, pg.CreateLamps, my.CreateLamps, []string{"rows"}},
	"relevelLamps":                 {lite.RelevelLamps, pg.RelevelLamps, my.RelevelLamps, []string{"rows"}},
	"switchLampsOfLevels":          {lite.SwitchLampsOfLevels, pg.SwitchLampsOfLevels, my.SwitchLampsOfLevels, []string{"rows"}},
	"switchLampsAt":                {lite.SwitchLampsAt, pg.SwitchLampsAt, my.SwitchLampsAt, []string{"level", "lit"}},
	"removeLampsAt":                {lite.RemoveLampsAt, pg.RemoveLampsAt, my.RemoveLampsAt, []string{"levels"}},
	"lampsAt":                      {lite.LampsAt, pg.LampsAt, my.LampsAt, []string{"level"}},
	"lampsAtLevels":                {lite.LampsAtLevels, pg.LampsAtLevels, my.LampsAtLevels, []string{"levels"}},
	"lampsOfKeys":                  {lite.LampsOfKeys, pg.LampsOfKeys, my.LampsOfKeys, []string{"keys"}},
	"bookingsOfKeys":               {lite.BookingsOfKeys, pg.BookingsOfKeys, my.BookingsOfKeys, []string{"keys"}},
	"blobsOfSomeKeys":              {lite.BlobsOfSomeKeys, pg.BlobsOfSomeKeys, my.BlobsOfSomeKeys, []string{"keys"}},
	"itemsIn":                      {lite.ItemsIn, pg.ItemsIn, my.ItemsIn, []string{"ids"}},
	"profilesIn":                   {lite.ProfilesIn, pg.ProfilesIn, my.ProfilesIn, []string{"ids"}},
	"biosRead":                     {lite.BiosRead, pg.BiosRead, my.BiosRead, nil},
	"members":                      {lite.Members, pg.Members, my.Members, nil},
	"plainMembers":                 {lite.PlainMembers, pg.PlainMembers, my.PlainMembers, nil},
	"postsRead":                    {lite.PostsRead, pg.PostsRead, my.PostsRead, nil},
	"userWithPosts":                {lite.UserWithPosts, pg.UserWithPosts, my.UserWithPosts, []string{"id"}},
	"postOfAuthor":                 {lite.PostOfAuthor, pg.PostOfAuthor, my.PostOfAuthor, []string{"id"}},
	"postsWithAuthor":              {lite.PostsWithAuthor, pg.PostsWithAuthor, my.PostsWithAuthor, nil},
	"notes":                        {lite.Notes, pg.Notes, my.Notes, nil},
	"notesByAuthor":                {lite.NotesByAuthor, pg.NotesByAuthor, my.NotesByAuthor, []string{"authorId"}},
	"usersWithFilteredRelations":   {lite.UsersWithFilteredRelations, pg.UsersWithFilteredRelations, my.UsersWithFilteredRelations, nil},
	"membersOf":                    {lite.MembersOf, pg.MembersOf, my.MembersOf, []string{"groupId"}},
	"itemsOf":                      {lite.ItemsOf, pg.ItemsOf, my.ItemsOf, []string{"memberIds", "groupId"}},
	"typedRows":                    {lite.TypedRows, pg.TypedRows, my.TypedRows, nil},
	"stampsAt":                     {lite.StampsAt, pg.StampsAt, my.StampsAt, []string{"at"}},
	"stampsIn":                     {lite.StampsIn, pg.StampsIn, my.StampsIn, []string{"times"}},
	"slotsWithBookings":            {lite.SlotsWithBookings, pg.SlotsWithBookings, my.SlotsWithBookings, nil},
	"createPost":                   {lite.CreatePost, pg.CreatePost, my.CreatePost, []string{"id", "authorId", "title", "status", "createdAt"}},
	"renamePost":                   {lite.RenamePost, pg.RenamePost, my.RenamePost, []string{"title", "id"}},
	"renamePostInTransaction":      {lite.RenamePostInTransaction, pg.RenamePostInTransaction, my.RenamePostInTransaction, []string{"title", "id", "tries"}},
	"renameUnpublished":            {lite.RenameUnpublished, pg.RenameUnpublished, my.RenameUnpublished, []string{"id", "title"}},
	"removePost":                   {lite.RemovePost, pg.RemovePost, my.RemovePost, []string{"id"}},
	"createTags":                   {lite.CreateTags, pg.CreateTags, my.CreateTags, []string{"rows"}},
	"authorReport":                 {lite.AuthorReport, pg.AuthorReport, my.AuthorReport, []string{"since", "until", "authors", "limit", "offset"}},
	"countReported":                {lite.CountReported, pg.CountReported, my.CountReported, []string{"since", "until", "posts"}},
	"messageBounds":                {lite.MessageBounds, pg.MessageBounds, my.MessageBounds, []string{"since"}},
	"messageStats":                 {lite.MessageStats, pg.MessageStats, my.MessageStats, []string{"since"}},
	"messageStatsOf":               {lite.MessageStatsOf, pg.MessageStatsOf, my.MessageStatsOf, []string{"since", "toBox", "limit", "offset"}},
	"partsBetween":                 {lite.PartsBetween, pg.PartsBetween, my.PartsBetween, []string{"first", "end"}},
	"usersWithPostOfStatusPage":    {lite.UsersWithPostOfStatusPage, pg.UsersWithPostOfStatusPage, my.UsersWithPostOfStatusPage, []string{"status", "limit", "offset"}},
	"partsNotGonePage":             {lite.PartsNotGonePage, pg.PartsNotGonePage, my.PartsNotGonePage, []string{"limit", "offset"}},
	"partsOfDepthPage":             {lite.PartsOfDepthPage, pg.PartsOfDepthPage, my.PartsOfDepthPage, []string{"low", "high", "limit", "offset"}},
	"partsNamedLikePage":           {lite.PartsNamedLikePage, pg.PartsNamedLikePage, my.PartsNamedLikePage, []string{"pattern", "limit", "offset"}},
	"partsOfHeightPage":            {lite.PartsOfHeightPage, pg.PartsOfHeightPage, my.PartsOfHeightPage, []string{"low", "below", "limit", "offset"}},
	"partsOfKindPage":              {lite.PartsOfKindPage, pg.PartsOfKindPage, my.PartsOfKindPage, []string{"kind", "limit", "offset"}},
	"postCountsOfView":             {lite.PostCountsOfView, pg.PostCountsOfView, my.PostCountsOfView, []string{"posts"}},
	"rawPostCounts":                {lite.RawPostCounts, pg.RawPostCounts, my.RawPostCounts, []string{"since"}},
	"readStats":                    {lite.ReadStats, pg.ReadStats, my.ReadStats, []string{"since"}},
	"usersBySubqueries":            {lite.UsersBySubqueries, pg.UsersBySubqueries, my.UsersBySubqueries, []string{"titles", "other"}},
	"usersWithoutNote":             {lite.UsersWithoutNote, pg.UsersWithoutNote, my.UsersWithoutNote, []string{"body"}},
	"createTagsLabelled":           {lite.CreateTagsLabelled, pg.CreateTagsLabelled, my.CreateTagsLabelled, []string{"rows", "label"}},
	"shiftTags":                    {lite.ShiftTags, pg.ShiftTags, my.ShiftTags, []string{"rows", "by"}},
	"createFile":                   {lite.CreateFile, pg.CreateFile, my.CreateFile, []string{"id", "body"}},
	"createFiles":                  {lite.CreateFiles, pg.CreateFiles, my.CreateFiles, []string{"rows", "sought"}},
	"replaceFiles":                 {lite.ReplaceFiles, pg.ReplaceFiles, my.ReplaceFiles, []string{"id", "body", "rows", "sought"}},
	"removeTags":                   {lite.RemoveTags, pg.RemoveTags, my.RemoveTags, []string{"ids"}},
	"renameNote":                   {lite.RenameNote, pg.RenameNote, my.RenameNote, []string{"body", "id"}},
	"removeNote":                   {lite.RemoveNote, pg.RemoveNote, my.RemoveNote, []string{"id"}},
	"removeNotes":                  {lite.RemoveNotes, pg.RemoveNotes, my.RemoveNotes, []string{"ids"}},
	"renameNotes":                  {lite.RenameNotes, pg.RenameNotes, my.RenameNotes, []string{"rows"}},
	"renameNotesReturning":         {lite.RenameNotesReturning, pg.RenameNotesReturning, my.RenameNotesReturning, []string{"rows"}},
	"moveNotes":                    {lite.MoveNotes, pg.MoveNotes, my.MoveNotes, []string{"rows"}},
	"moveTags":                     {lite.MoveTags, pg.MoveTags, my.MoveTags, []string{"rows"}},
	"createStamps":                 {lite.CreateStamps, pg.CreateStamps, my.CreateStamps, []string{"rows"}},
	"moveStamps":                   {lite.MoveStamps, pg.MoveStamps, my.MoveStamps, []string{"rows"}},
	"createPostReturning":          {lite.CreatePostReturning, pg.CreatePostReturning, my.CreatePostReturning, []string{"id", "authorId", "title", "status", "createdAt"}},
	"renamePostReturning":          {lite.RenamePostReturning, pg.RenamePostReturning, my.RenamePostReturning, []string{"title", "id"}},
	"removePostReturning":          {lite.RemovePostReturning, pg.RemovePostReturning, my.RemovePostReturning, []string{"id"}},
	"restatusPostsReturning":       {lite.RestatusPostsReturning, pg.RestatusPostsReturning, my.RestatusPostsReturning, []string{"status", "authorId"}},
	"removePostsByAuthorReturning": {lite.RemovePostsByAuthorReturning, pg.RemovePostsByAuthorReturning, my.RemovePostsByAuthorReturning, []string{"authorId"}},
	"createDoc":                    {lite.CreateDoc, pg.CreateDoc, my.CreateDoc, []string{"docId", "title"}},
	"createLine":                   {lite.CreateLine, pg.CreateLine, my.CreateLine, []string{"orderId", "lineNo", "sku"}},
	"createTagsReturning":          {lite.CreateTagsReturning, pg.CreateTagsReturning, my.CreateTagsReturning, []string{"rows"}},
	"createNewTagsReturning":       {lite.CreateNewTagsReturning, pg.CreateNewTagsReturning, my.CreateNewTagsReturning, []string{"rows"}},
	"relabelTagsReturning":         {lite.RelabelTagsReturning, pg.RelabelTagsReturning, my.RelabelTagsReturning, []string{"rows"}},
	"removeTagsReturning":          {lite.RemoveTagsReturning, pg.RemoveTagsReturning, my.RemoveTagsReturning, []string{"ids"}},
	"accountOf":                    {lite.AccountOf, pg.AccountOf, my.AccountOf, []string{"email"}},
	"renameAccount":                {lite.RenameAccount, pg.RenameAccount, my.RenameAccount, []string{"id", "name"}},
	"saveAccount":                  {lite.SaveAccount, pg.SaveAccount, my.SaveAccount, []string{"id", "email", "name"}},
	"matchingParts":                {lite.MatchingParts, pg.MatchingParts, my.MatchingParts, []string{"above", "below", "low", "high", "unequal", "pattern", "unlike", "kinds", "others"}},
	"partsByHelpers":               {lite.PartsByHelpers, pg.PartsByHelpers, my.PartsByHelpers, []string{"kinds"}},
	"postsTagged":                  {lite.PostsTagged, pg.PostsTagged, my.PostsTagged, []string{"label", "minTag", "title"}},
	"newestTaggedOf":               {lite.NewestTaggedOf, pg.NewestTaggedOf, my.NewestTaggedOf, []string{"author"}},
	"phrasesWith":                  {lite.PhrasesWith, pg.PhrasesWith, my.PhrasesWith, []string{"rows", "text"}},
	"eitherPage":                   {lite.EitherPage, pg.EitherPage, my.EitherPage, []string{"above", "status", "authorId", "limit", "offset"}},
	"stampsWrittenAt":              {lite.StampsWrittenAt, pg.StampsWrittenAt, my.StampsWrittenAt, []string{"first", "at", "second", "later"}},
	"stampsWrittenAfter":           {lite.StampsWrittenAfter, pg.StampsWrittenAfter, my.StampsWrittenAfter, []string{"first", "at", "second", "later"}},
	"newestPostOf":                 {lite.NewestPostOf, pg.NewestPostOf, my.NewestPostOf, []string{"authorId"}},
	"postsOfIds":                   {lite.PostsOfIds, pg.PostsOfIds, my.PostsOfIds, []string{"ids"}},
	"noteBlobsReturning":           {lite.NoteBlobsReturning, pg.NoteBlobsReturning, my.NoteBlobsReturning, []string{"rows"}},
	"noteBlobs":                    {lite.NoteBlobs, pg.NoteBlobs, my.NoteBlobs, []string{"rows"}},
	"blobsOfKeys":                  {lite.BlobsOfKeys, pg.BlobsOfKeys, my.BlobsOfKeys, []string{"keys"}},
	"removeTagsNotInSql":           {lite.RemoveTagsNotInSql, pg.RemoveTagsNotInSql, my.RemoveTagsNotInSql, []string{"ids"}},
	"removeTagsInSql":              {lite.RemoveTagsInSql, pg.RemoveTagsInSql, my.RemoveTagsInSql, []string{"ids"}},
	"postsNotInSql":                {lite.PostsNotInSql, pg.PostsNotInSql, my.PostsNotInSql, []string{"ids"}},
	"postsInSql":                   {lite.PostsInSql, pg.PostsInSql, my.PostsInSql, []string{"ids"}},
	"filesOfBodies":                {lite.FilesOfBodies, pg.FilesOfBodies, my.FilesOfBodies, []string{"rows", "bodies"}},
	"filesNotOfBodies":             {lite.FilesNotOfBodies, pg.FilesNotOfBodies, my.FilesNotOfBodies, []string{"rows", "bodies"}},
	"removeFilesOfBodies":          {lite.RemoveFilesOfBodies, pg.RemoveFilesOfBodies, my.RemoveFilesOfBodies, []string{"rows", "bodies"}},
	"removeFilesNotOfBodies":       {lite.RemoveFilesNotOfBodies, pg.RemoveFilesNotOfBodies, my.RemoveFilesNotOfBodies, []string{"rows", "bodies"}},
	"postsOfNeitherTitle":          {lite.PostsOfNeitherTitle, pg.PostsOfNeitherTitle, my.PostsOfNeitherTitle, []string{"title"}},
	"postsOfTitleOrSql":            {lite.PostsOfTitleOrSql, pg.PostsOfTitleOrSql, my.PostsOfTitleOrSql, []string{"title"}},
	"postsOfIdOrSql":               {lite.PostsOfIdOrSql, pg.PostsOfIdOrSql, my.PostsOfIdOrSql, []string{"id"}},
	"countPosts":                   {lite.CountPosts, pg.CountPosts, my.CountPosts, []string{"status"}},
	"firstTwoPage":                 {lite.FirstTwoPage, pg.FirstTwoPage, my.FirstTwoPage, []string{"minId", "limit", "offset"}},
	"rawNotes":                     {lite.RawNotes, pg.RawNotes, my.RawNotes, []string{"minId"}},
	"usersWithAnyNote":             {lite.UsersWithAnyNote, pg.UsersWithAnyNote, my.UsersWithAnyNote, nil},
	"namesOf":                      {lite.NamesOf, pg.NamesOf, my.NamesOf, []string{"id"}},
	"entries":                      {lite.Entries, pg.Entries, my.Entries, nil},
	"writeEntries":                 {lite.WriteEntries, pg.WriteEntries, my.WriteEntries, []string{"id", "title", "createdAt", "renamedId", "renamed"}},
	"postAuthors":                  {lite.PostAuthors, pg.PostAuthors, my.PostAuthors, nil},
	"createArchivedNote":           {lite.CreateArchivedNote, pg.CreateArchivedNote, my.CreateArchivedNote, []string{"id", "authorId", "body"}},
	"saveNote":                     {lite.SaveNote, pg.SaveNote, my.SaveNote, []string{"id", "authorId", "body"}},
	"stampNow":                     {lite.StampNow, pg.StampNow, my.StampNow, []string{"id", "clearedId"}},
	"createTwoTags":                {lite.CreateTwoTags, pg.CreateTwoTags, my.CreateTwoTags, []string{"id", "otherId", "postId", "label", "otherLabel"}},
	"relabelTwoTags":               {lite.RelabelTwoTags, pg.RelabelTwoTags, my.RelabelTwoTags, []string{"id", "otherId", "label", "otherLabel"}},
	"createTagsAndRemove":          {lite.CreateTagsAndRemove, pg.CreateTagsAndRemove, my.CreateTagsAndRemove, []string{"rows", "gone"}},
	"writtenTags":                  {lite.WrittenTags, pg.WrittenTags, my.WrittenTags, []string{"id", "label", "gone", "absent"}},
	"writtenByDdl":                 {lite.WrittenByDdl, pg.WrittenByDdl, my.WrittenByDdl, nil},
	"linesOf":                      {lite.LinesOf, pg.LinesOf, my.LinesOf, []string{"orderId", "lineNo", "otherOrderId", "otherLineNo"}},
	"postsOfStatuses":              {lite.PostsOfStatuses, pg.PostsOfStatuses, my.PostsOfStatuses, []string{"id", "status", "otherId"}},
	"relineLines":                  {lite.RelineLines, pg.RelineLines, my.RelineLines, []string{"lineNo", "sku", "otherSku"}},
	"removeLines":                  {lite.RemoveLines, pg.RemoveLines, my.RemoveLines, []string{"rows"}},
	"relineBySkus":                 {lite.RelineBySkus, pg.RelineBySkus, my.RelineBySkus, []string{"sku"}},
	"removeBySkus":                 {lite.RemoveBySkus, pg.RemoveBySkus, my.RemoveBySkus, []string{}},
	"linesBySkus":                  {lite.LinesBySkus, pg.LinesBySkus, my.LinesBySkus, []string{"all"}},
	"ratesWithUses":                {lite.RatesWithUses, pg.RatesWithUses, my.RatesWithUses, []string{}},
	"ratesOfKeys":                  {lite.RatesOfKeys, pg.RatesOfKeys, my.RatesOfKeys, []string{"keys"}},
	"addRates":                     {lite.AddRates, pg.AddRates, my.AddRates, []string{"rows"}},
	"addRatesOnce":                 {lite.AddRatesOnce, pg.AddRatesOnce, my.AddRatesOnce, []string{"rows"}},
	"renameRates":                  {lite.RenameRates, pg.RenameRates, my.RenameRates, []string{"keys", "to", "g"}},
	"removeRates":                  {lite.RemoveRates, pg.RemoveRates, my.RemoveRates, []string{"keys", "g"}},
	"sumsOf":                       {lite.SumsOf, pg.SumsOf, my.SumsOf, []string{"ids"}},
	"sumsNotOf":                    {lite.SumsNotOf, pg.SumsNotOf, my.SumsNotOf, []string{"ids"}},
	"renameSums":                   {lite.RenameSums, pg.RenameSums, my.RenameSums, []string{"rows"}},
	"removeSums":                   {lite.RemoveSums, pg.RemoveSums, my.RemoveSums, []string{"ids"}},
	"lotsOfCodes":                  {lite.LotsOfCodes, pg.LotsOfCodes, my.LotsOfCodes, []string{"codes"}},
	"lotsNotOfDays":                {lite.LotsNotOfDays, pg.LotsNotOfDays, my.LotsNotOfDays, []string{"days"}},
	"lotsOfTimes":                  {lite.LotsOfTimes, pg.LotsOfTimes, my.LotsOfTimes, []string{"times"}},
	"lotsNotOfFlags":               {lite.LotsNotOfFlags, pg.LotsNotOfFlags, my.LotsNotOfFlags, []string{"flags"}},
	"lotsOfAny":                    {lite.LotsOfAny, pg.LotsOfAny, my.LotsOfAny, []string{"codes", "days", "times"}},
	"lotsJoinedByCodes":            {lite.LotsJoinedByCodes, pg.LotsJoinedByCodes, my.LotsJoinedByCodes, []string{"codes"}},
	"lotsJoinedByTimes":            {lite.LotsJoinedByTimes, pg.LotsJoinedByTimes, my.LotsJoinedByTimes, []string{"at", "times"}},
	"lotsJoinedNotByTimes":         {lite.LotsJoinedNotByTimes, pg.LotsJoinedNotByTimes, my.LotsJoinedNotByTimes, []string{"at", "times"}},
	"lotsJoinedButOf":              {lite.LotsJoinedButOf, pg.LotsJoinedButOf, my.LotsJoinedButOf, []string{"codes", "times"}},
	"lotNotesEither":               {lite.LotNotesEither, pg.LotNotesEither, my.LotNotesEither, []string{"codes", "times", "id"}},
	"lotNotesEitherNot":            {lite.LotNotesEitherNot, pg.LotNotesEitherNot, my.LotNotesEitherNot, []string{"codes", "id"}},
	"removeLotNotesEither":         {lite.RemoveLotNotesEither, pg.RemoveLotNotesEither, my.RemoveLotNotesEither, []string{"codes", "id"}},
	"lotsKeyedByCode":              {lite.LotsKeyedByCode, pg.LotsKeyedByCode, my.LotsKeyedByCode, []string{"first", "second", "code"}},
	"lotsKeyedByDay":               {lite.LotsKeyedByDay, pg.LotsKeyedByDay, my.LotsKeyedByDay, []string{"first", "second", "day"}},
	"firstTwoKeyed":                {lite.FirstTwoKeyed, pg.FirstTwoKeyed, my.FirstTwoKeyed, []string{"first", "second", "title"}},
	"reportKeyed":                  {lite.ReportKeyed, pg.ReportKeyed, my.ReportKeyed, []string{"since", "until", "first", "second", "author"}},
	"recodeLots":                   {lite.RecodeLots, pg.RecodeLots, my.RecodeLots, []string{"codes", "to"}},
	"removeLotsNotOfDays":          {lite.RemoveLotsNotOfDays, pg.RemoveLotsNotOfDays, my.RemoveLotsNotOfDays, []string{"days"}},
	"removeLotsOfTimes":            {lite.RemoveLotsOfTimes, pg.RemoveLotsOfTimes, my.RemoveLotsOfTimes, []string{"times"}},
	"labelsOfNumber":               {lite.LabelsOfNumber, pg.LabelsOfNumber, my.LabelsOfNumber, []string{"n"}},
	"labelsKeyed":                  {lite.LabelsKeyed, pg.LabelsKeyed, my.LabelsKeyed, []string{"first", "second", "n"}},
	"labelsCast":                   {lite.LabelsCast, pg.LabelsCast, my.LabelsCast, []string{"n"}},
	"labelsOfNumbers":              {lite.LabelsOfNumbers, pg.LabelsOfNumbers, my.LabelsOfNumbers, []string{"ns"}},
	"labelsOfFraction":             {lite.LabelsOfFraction, pg.LabelsOfFraction, my.LabelsOfFraction, []string{"n"}},
	"labelsOfFlag":                 {lite.LabelsOfFlag, pg.LabelsOfFlag, my.LabelsOfFlag, []string{"flag"}},
	"removePickedLines":            {lite.RemovePickedLines, pg.RemovePickedLines, my.RemovePickedLines, []string{}},
	"viewedLines":                  {lite.ViewedLines, pg.ViewedLines, my.ViewedLines, []string{}},
	"relabelTagsGiven":             {lite.RelabelTagsGiven, pg.RelabelTagsGiven, my.RelabelTagsGiven, []string{"rows"}},
	"relabelTagsGivenInSlices":     {lite.RelabelTagsGivenInSlices, pg.RelabelTagsGivenInSlices, my.RelabelTagsGivenInSlices, []string{"rows"}},
	"saveAccountsInSlices":         {lite.SaveAccountsInSlices, pg.SaveAccountsInSlices, my.SaveAccountsInSlices, []string{"rows"}},
	"writeCards":                   {lite.WriteCards, pg.WriteCards, my.WriteCards, []string{"id", "doc", "otherId", "other", "rows"}},
	"boxesWithAll":                 {lite.BoxesWithAll, pg.BoxesWithAll, my.BoxesWithAll, []string{"ids"}},
	"boxesAlone":                   {lite.BoxesAlone, pg.BoxesAlone, my.BoxesAlone, []string{"ids"}},
	"plainBoxes":                   {lite.PlainBoxes, pg.PlainBoxes, my.PlainBoxes, []string{"ids"}},
	"createDefaultSetting":         {lite.CreateDefaultSetting, pg.CreateDefaultSetting, my.CreateDefaultSetting, []string{"id", "note"}},
	"createDefaultSettings":        {lite.CreateDefaultSettings, pg.CreateDefaultSettings, my.CreateDefaultSettings, []string{"rows"}},
	"createSetting":                {lite.CreateSetting, pg.CreateSetting, my.CreateSetting, []string{"id", "note", "label", "amount"}},
	"createNotedSettings":          {lite.CreateNotedSettings, pg.CreateNotedSettings, my.CreateNotedSettings, []string{"rows"}},
	"createSettings":               {lite.CreateSettings, pg.CreateSettings, my.CreateSettings, []string{"rows"}},
	"changeSetting":                {lite.ChangeSetting, pg.ChangeSetting, my.ChangeSetting, []string{"id", "note", "label", "amount"}},
	"changeSettings":               {lite.ChangeSettings, pg.ChangeSettings, my.ChangeSettings, []string{"rows"}},
	"settingsOf":                   {lite.SettingsOf, pg.SettingsOf, my.SettingsOf, []string{"note", "label"}},
	"settingsOfEither":             {lite.SettingsOfEither, pg.SettingsOfEither, my.SettingsOfEither, []string{"note", "label"}},
	"countSettings":                {lite.CountSettings, pg.CountSettings, my.CountSettings, []string{"note"}},
	"changeSettingsOf":             {lite.ChangeSettingsOf, pg.ChangeSettingsOf, my.ChangeSettingsOf, []string{"note", "amount"}},
	"removeSettingsOf":             {lite.RemoveSettingsOf, pg.RemoveSettingsOf, my.RemoveSettingsOf, []string{"note", "label"}},
	"wordsLike":                    {lite.WordsLike, pg.WordsLike, my.WordsLike, []string{"word", "words", "unlike"}},
	"wordsWithUses":                {lite.WordsWithUses, pg.WordsWithUses, my.WordsWithUses, []string{"words"}},
	"wordsByTemplate":              {lite.WordsByTemplate, pg.WordsByTemplate, my.WordsByTemplate, []string{"word", "words", "use"}},
	"writeWord":                    {lite.WriteWord, pg.WriteWord, my.WriteWord, []string{"word", "id", "note", "renamed", "gone"}},
	"writeWords":                   {lite.WriteWords, pg.WriteWords, my.WriteWords, []string{"rows", "changed", "saved", "uses", "gone"}},
	"relationUsers":                {lite.RelationUsers, pg.RelationUsers, my.RelationUsers, nil},
	"plainUsers":                   {lite.PlainUsers, pg.PlainUsers, my.PlainUsers, nil},
	"usersWithPostCount":           {lite.UsersWithPostCount, pg.UsersWithPostCount, my.UsersWithPostCount, []string{"ids"}},
	"linksWithUser":                {lite.LinksWithUser, pg.LinksWithUser, my.LinksWithUser, []string{"ids"}},
	"memberRelations":              {lite.MemberRelations, pg.MemberRelations, my.MemberRelations, []string{"ids"}},
	"itemsWithMember":              {lite.ItemsWithMember, pg.ItemsWithMember, my.ItemsWithMember, []string{"ids"}},
	"declaredPosts":                {lite.DeclaredPosts, pg.DeclaredPosts, my.DeclaredPosts, []string{"ids"}},
	"postsWithAuthorCount":         {lite.PostsWithAuthorCount, pg.PostsWithAuthorCount, my.PostsWithAuthorCount, []string{"ids"}},
	"usersWithTableTitle":          {lite.UsersWithTableTitle, pg.UsersWithTableTitle, my.UsersWithTableTitle, nil},
	"usersWithModelSubtitle":       {lite.UsersWithModelSubtitle, pg.UsersWithModelSubtitle, my.UsersWithModelSubtitle, nil},
	"usersWithPostsByIds":          {lite.UsersWithPostsByIds, pg.UsersWithPostsByIds, my.UsersWithPostsByIds, []string{"ids"}},
	"roundTripColumns":             {lite.RoundTripColumns, pg.RoundTripColumns, my.RoundTripColumns, []string{"row"}},
	"changeArrays":                 {lite.ChangeArrays, pg.ChangeArrays, my.ChangeArrays, []string{"rows", "changes"}},
	"createArrays":                 {lite.CreateArrays, pg.CreateArrays, my.CreateArrays, []string{"rows"}},
	"roundTripKeys":                {lite.RoundTripKeys, pg.RoundTripKeys, my.RoundTripKeys, []string{"rows", "n", "at"}},
	"postsByTuples":                {lite.PostsByTuples, pg.PostsByTuples, my.PostsByTuples, []string{"first", "end"}},
	"postsByMixedBounds":           {lite.PostsByMixedBounds, pg.PostsByMixedBounds, my.PostsByMixedBounds, []string{"first", "end"}},
	"countByMixedBounds":           {lite.CountByMixedBounds, pg.CountByMixedBounds, my.CountByMixedBounds, []string{"first", "end"}},
	"updateByMixedBounds":          {lite.UpdateByMixedBounds, pg.UpdateByMixedBounds, my.UpdateByMixedBounds, []string{"first", "end", "title"}},
	"deleteByMixedBounds":          {lite.DeleteByMixedBounds, pg.DeleteByMixedBounds, my.DeleteByMixedBounds, []string{"first", "end"}},
	"matchingPartsPage":            {lite.MatchingPartsPage, pg.MatchingPartsPage, my.MatchingPartsPage, []string{"above", "below", "low", "high", "unequal", "pattern", "unlike", "kinds", "others", "limit", "offset"}},
	"usersBySubqueriesPage":        {lite.UsersBySubqueriesPage, pg.UsersBySubqueriesPage, my.UsersBySubqueriesPage, []string{"titles", "other", "limit", "offset"}},
	"bigOf":                        {lite.BigOf, pg.BigOf, my.BigOf, []string{"id"}},
	"bigsOfIds":                    {lite.BigsOfIds, pg.BigsOfIds, my.BigsOfIds, []string{"ids"}},
	"bigsOfN":                      {lite.BigsOfN, pg.BigsOfN, my.BigsOfN, []string{"n"}},
	"bigsOfNs":                     {lite.BigsOfNs, pg.BigsOfNs, my.BigsOfNs, []string{"ns"}},
	"createBig":                    {lite.CreateBig, pg.CreateBig, my.CreateBig, []string{"id", "n", "body"}},
	"createBigs":                   {lite.CreateBigs, pg.CreateBigs, my.CreateBigs, []string{"rows"}},
	"changeBig":                    {lite.ChangeBig, pg.ChangeBig, my.ChangeBig, []string{"id", "n", "body"}},
	"changeBigs":                   {lite.ChangeBigs, pg.ChangeBigs, my.ChangeBigs, []string{"rows"}},
	"removeBig":                    {lite.RemoveBig, pg.RemoveBig, my.RemoveBig, []string{"id"}},
	"removeBigs":                   {lite.RemoveBigs, pg.RemoveBigs, my.RemoveBigs, []string{"ids"}},
	"countNotesOf":                 {lite.CountNotesOf, pg.CountNotesOf, my.CountNotesOf, []string{"authorId"}},
	"newestNoteOf":                 {lite.NewestNoteOf, pg.NewestNoteOf, my.NewestNoteOf, []string{"authorId"}},
	"notesOfIds":                   {lite.NotesOfIds, pg.NotesOfIds, my.NotesOfIds, []string{"ids"}},
	"entriesInOrder":               {lite.EntriesInOrder, pg.EntriesInOrder, my.EntriesInOrder, nil},
	"readersWithNotes":             {lite.ReadersWithNotes, pg.ReadersWithNotes, my.ReadersWithNotes, nil},
	"readerWithNotes":              {lite.ReaderWithNotes, pg.ReaderWithNotes, my.ReaderWithNotes, []string{"id"}},
	"postsByCasts":                 {lite.PostsByCasts, pg.PostsByCasts, my.PostsByCasts, []string{"id", "ids", "status"}},
	"relabelTagsInSlices":          {lite.RelabelTagsInSlices, pg.RelabelTagsInSlices, my.RelabelTagsInSlices, []string{"rows"}},
	"writeByLists":                 {lite.WriteByLists, pg.WriteByLists, my.WriteByLists, []string{"ids", "others", "label"}},
	"usersWithCappedPosts":         {lite.UsersWithCappedPosts, pg.UsersWithCappedPosts, my.UsersWithCappedPosts, nil},
	"createNewDoc":                 {lite.CreateNewDoc, pg.CreateNewDoc, my.CreateNewDoc, []string{"docId", "title"}},
	"createNewTagDrafts":           {lite.CreateNewTagDrafts, pg.CreateNewTagDrafts, my.CreateNewTagDrafts, []string{"rows"}},
	"saveAccountReturning":         {lite.SaveAccountReturning, pg.SaveAccountReturning, my.SaveAccountReturning, []string{"id", "email", "name"}},
	"saveTagsReturning":            {lite.SaveTagsReturning, pg.SaveTagsReturning, my.SaveTagsReturning, []string{"rows"}},
	"linesOfKeys":                  {lite.LinesOfKeys, pg.LinesOfKeys, my.LinesOfKeys, []string{"rows"}},
	"cappedPostsOf":                {lite.CappedPostsOf, pg.CappedPostsOf, my.CappedPostsOf, []string{"authorId"}},
	"cappedPage":                   {lite.CappedPage, pg.CappedPage, my.CappedPage, []string{"limit"}},
	"usersWithLimitedPosts":        {lite.UsersWithLimitedPosts, pg.UsersWithLimitedPosts, my.UsersWithLimitedPosts, nil},
	"usersWithRelationLimits":      {lite.UsersWithRelationLimits, pg.UsersWithRelationLimits, my.UsersWithRelationLimits, nil},
	"queryOfAuthor":                {lite.QueryOfAuthor, pg.QueryOfAuthor, my.QueryOfAuthor, []string{"authorId", "minId", "limit", "offset"}},
	"authorTotals":                 {lite.AuthorTotals, pg.AuthorTotals, my.AuthorTotals, []string{"minId"}},
	"changeUser":                   {lite.ChangeUser, pg.ChangeUser, my.ChangeUser, []string{"id", "name", "post_count"}},
	"createCountedUsers":           {lite.CreateCountedUsers, pg.CreateCountedUsers, my.CreateCountedUsers, []string{"rows"}},
	"postsOfQuery":                 {lite.PostsOfQuery, pg.PostsOfQuery, my.PostsOfQuery, []string{"authorId", "limit", "title"}},
	"removePosts":                  {lite.RemovePosts, pg.RemovePosts, my.RemovePosts, []string{"ids", "status"}},
	"removePostsOfEither":          {lite.RemovePostsOfEither, pg.RemovePostsOfEither, my.RemovePostsOfEither, []string{"ids", "authorId", "status"}},
	"removeUsersNotPosted":         {lite.RemoveUsersNotPosted, pg.RemoveUsersNotPosted, my.RemoveUsersNotPosted, []string{"status"}},
	"removeUsersWithPost":          {lite.RemoveUsersWithPost, pg.RemoveUsersWithPost, my.RemoveUsersWithPost, []string{"status"}},
	"renameUsersPosted":            {lite.RenameUsersPosted, pg.RenameUsersPosted, my.RenameUsersPosted, []string{"to", "status"}},
	"renameUsersWithoutPost":       {lite.RenameUsersWithoutPost, pg.RenameUsersWithoutPost, my.RenameUsersWithoutPost, []string{"to", "status"}},
	"retitlePosts":                 {lite.RetitlePosts, pg.RetitlePosts, my.RetitlePosts, []string{"ids", "to", "status"}},
	"retitlePostsOfEither":         {lite.RetitlePostsOfEither, pg.RetitlePostsOfEither, my.RetitlePostsOfEither, []string{"ids", "to", "authorId", "status"}},
	"someUsersPosted":              {lite.SomeUsersPosted, pg.SomeUsersPosted, my.SomeUsersPosted, []string{"minId", "limit", "name", "status"}},
	"usersNotPosted":               {lite.UsersNotPosted, pg.UsersNotPosted, my.UsersNotPosted, []string{"status", "title"}},
	"usersOfParts":                 {lite.UsersOfParts, pg.UsersOfParts, my.UsersOfParts, []string{"gone", "kind"}},
	"usersOfPosts":                 {lite.UsersOfPosts, pg.UsersOfPosts, my.UsersOfPosts, []string{"status", "title"}},
	"usersPosted":                  {lite.UsersPosted, pg.UsersPosted, my.UsersPosted, []string{"status", "title"}},
	"usersWithNarrowedPosts":       {lite.UsersWithNarrowedPosts, pg.UsersWithNarrowedPosts, my.UsersWithNarrowedPosts, nil},
	"usersWithPost":                {lite.UsersWithPost, pg.UsersWithPost, my.UsersWithPost, []string{"status", "title"}},
	"usersWithoutPost":             {lite.UsersWithoutPost, pg.UsersWithoutPost, my.UsersWithoutPost, []string{"status", "title"}},
}

// taggedInt is an integer that a JSON number of the corpus cannot hold.
// @implements GEN-2
var taggedInt = regexp.MustCompile(`\{"\$bigint":"(-?\d+)"\}`)

// callEntry calls the function of one vector. Each argument is read from the input as its declared type: one the input
// leaves out is the null of an optional one.
// @implements GEN-2
func callEntry(ctx context.Context, dialect, name string, in map[string]any) (any, error) {
	e, ok := dispatch[name]
	if !ok {
		return nil, fmt.Errorf("unknown entry %q", name)
	}
	fn := reflect.ValueOf(map[string]any{"sqlite": e.lite, "postgres": e.pg, "mysql": e.my}[dialect])
	args := []reflect.Value{reflect.ValueOf(ctx)}
	for i, arg := range e.args {
		value := reflect.New(fn.Type().In(i + 1))
		text, err := json.Marshal(in[arg])
		if err != nil {
			return nil, err
		}
		text = taggedInt.ReplaceAll(text, []byte("$1"))
		if err := json.Unmarshal(text, value.Interface()); err != nil {
			return nil, fmt.Errorf("%s: argument %q: %w", name, arg, err)
		}
		args = append(args, value.Elem())
	}
	out := fn.Call(args)
	err, _ := out[1].Interface().(error)
	return out[0].Interface(), err
}

// gap is one corpus entry the dispatch table cannot serve, with how many vectors would have failed.
// @implements GEN-2
type gap struct {
	entry   string
	vectors int
}

// entryCoverage compares the corpus against `dispatch`: how many DISTINCT entries it uses, and which
// of them have no arm. One walk, and the only place that comparison is made — main asserts it before
// connecting, and `--check-coverage` reports it as a gate.
// @implements GEN-2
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

// ── statement TAP: the SQL the leaf transport handed the driver, at the runtime SQL seam ───────────
//
// A middleware on the runtime's OWN execute/run seam — the SAME layer the python `_TapDriver` and php
// middleware tap. What it records is the exact driver-bound form: the dynamic (SKIP) WHERE already
// assembled, `?`→`$N` already rendered and the array params already encoded. Schema + DB-state queries
// run OFF this seam (raw *sql.DB / a snapshot taken before), so a vector's log is only its own ops.

// @implements GEN-2, GEN-15
var stmtLog []stmtT

// @implements GEN-2, GEN-15
func recordStmt(sqlText string, args []any) {
	// Copy the args into the plain-JSON tree canon compares (encode/no-encode is folded there).
	params := make([]any, len(args))
	for i, a := range args {
		params[i] = argToAny(a)
	}
	stmtLog = append(stmtLog, stmtT{Sql: sqlText, Params: params})
}

// argToAny lowers ONE driver-bound arg into the plain tree. A PG array param binds as a Go []any
// (native array); every other dialect binds a scalar or a JSON-string array. Nested arrays recurse.
// @implements GEN-2, GEN-15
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

// @implements GEN-2, GEN-15
type tally struct {
	Pass int `json:"pass"`
	Fail int `json:"fail"`
}

// withRelations is got as [reflectToAny] has it, with the relations want has, in the order of their names, each read as an
// application reads it: by the method of the row.
// @implements GEN-2, REL-8
func withRelations(ctx context.Context, got reflect.Value, want any) (any, error) {
	switch got.Kind() {
	case reflect.Interface, reflect.Ptr:
		if got.IsNil() {
			return nil, nil
		}
		return withRelations(ctx, got.Elem(), want)
	case reflect.Slice:
		wanted, _ := want.([]any)
		out := make([]any, got.Len())
		for i := range out {
			var of any
			if i < len(wanted) {
				of = wanted[i]
			}
			var err error
			if out[i], err = withRelations(ctx, got.Index(i), of); err != nil {
				return nil, err
			}
		}
		return out, nil
	case reflect.Struct:
		own := reflectToAny(got).(map[string]any)
		wanted, _ := want.(map[string]any)
		for _, name := range slices.Sorted(maps.Keys(wanted)) {
			of := wanted[name]
			if _, ok := own[name]; ok || !got.CanAddr() {
				continue
			}
			method := got.Addr().MethodByName(strings.ToUpper(name[:1]) + name[1:])
			if !method.IsValid() {
				continue
			}
			read := method.Call([]reflect.Value{reflect.ValueOf(ctx)})
			if err, _ := read[1].Interface().(error); err != nil {
				return nil, err
			}
			var err error
			if own[name], err = withRelations(ctx, read[0], of); err != nil {
				return nil, err
			}
		}
		return own, nil
	}
	return reflectToAny(got), nil
}

// @implements GEN-2, GEN-15
func runVector(db *sql.DB, ctx *rt.ExecutionContext, v vecT) (bool, string) {
	var result any
	var got []stmtT
	call := func(goCtx context.Context) (err error) {
		stmtLog = nil
		result, err = callEntry(goCtx, v.Dialect, v.Entry, v.Input)
		if err == nil {
			// Its relations are read in the call, twice: one that is loaded sends nothing.
			given := reflect.ValueOf(result)
			if result, err = withRelations(goCtx, given, v.ExpectedResult); err == nil {
				var again any
				if again, err = withRelations(goCtx, given, v.ExpectedResult); err == nil && canon(again) != canon(result) {
					err = fmt.Errorf("the relations read again are %s, and were %s", canon(again), canon(result))
				}
			}
		}
		got = stmtLog // before COMMIT and any DB-state query, which run through the same seam
		return err
	}
	bound := rt.BindLeafTransport(ctx, v.Dialect)
	var callErr error
	if v.ExpectedDbState != nil { // a write
		callErr = rt.WithAmbientTransaction(bound, call)
	} else {
		callErr = call(bound)
	}

	var problems []string
	fails := canon(v.ExpectedResult) == `{"$fails":true}` // with the error of its own language
	if callErr != nil && !fails {
		return false, "threw: " + callErr.Error()
	}
	if v.ExpectedError != nil {
		if got := limitError(callErr); canon(got) != canon(v.ExpectedError) {
			problems = append(problems, fmt.Sprintf("error %s from %v != %s", canon(got), callErr, canon(v.ExpectedError)))
		}
	}
	// Statements.
	gotStmts := stmtsToAny(got)
	wantStmts := stmtsToAny(v.ExpectedStatements)
	if v.ExpectedStatements != nil && canon(gotStmts) != canon(wantStmts) {
		problems = append(problems, "statements "+canon(gotStmts)+" != "+canon(wantStmts))
	}
	// The FULL typed result (nested children + their values, #150).
	gotRes := result
	if (callErr == nil || !fails) && canon(gotRes) != canon(v.ExpectedResult) {
		problems = append(problems, "result "+canon(gotRes)+" != "+canon(v.ExpectedResult))
	}
	// DB state after a write, read through the runtime seam (typed rows).
	for _, s := range v.ExpectedDbState {
		res, err := rt.RawExecute(ctx, s.Query, nil, rt.RawExecuteOptions{})
		if err != nil {
			problems = append(problems, fmt.Sprintf("db-state '%s' query error: %v", s.Query, err))
			continue
		}
		gotRows := make([]any, len(res.Rows))
		for i, row := range res.Rows {
			gotRows[i] = row
		}
		if canon(gotRows) != canon(s.Rows) {
			problems = append(problems, fmt.Sprintf("db-state '%s': %s != %s", s.Query, canon(gotRows), canon(s.Rows)))
		}
	}
	return len(problems) == 0, strings.Join(problems, "; ")
}

// limitError is the fields of the *LimitExceededError that err is, or wraps; nil when there is none.
// @implements GEN-2, GEN-15, LIMIT-1
func limitError(err error) any {
	var e *rt.LimitExceededError
	if !errors.As(err, &e) {
		return nil
	}
	out := map[string]any{"name": "LimitExceededError", "limit": e.Limit, "count": e.Count, "context": string(e.Context)}
	if e.Model != "" {
		out["model"] = e.Model
	}
	if e.Relation != "" {
		out["relation"] = e.Relation
	}
	return out
}

// @implements GEN-2, GEN-15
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
// @implements GEN-2, GEN-15
func normalizeJSONParam(p any) any {
	if b, ok := p.(bool); ok { // to a database without a boolean they are the same
		if b {
			return int64(1)
		}
		return int64(0)
	}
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
	// JSON_TABLE reads `true` and `1` as one value of a column, in an element of a list, in a tuple of keys and in a
	// record of a batch.
	bit := func(v any) any {
		if v == true {
			return int64(1)
		} else if v == false {
			return int64(0)
		}
		return v
	}
	if items, ok := parsed.([]any); ok {
		for i, item := range items {
			if record, ok := item.(map[string]any); ok {
				for k, v := range record {
					record[k] = bit(v)
				}
			} else if tuple, ok := item.([]any); ok {
				for j, v := range tuple {
					tuple[j] = bit(v)
				}
			} else {
				items[i] = bit(item)
			}
		}
	}
	return parsed
}

// @implements GEN-2, GEN-15
func runLeg(dialect string, db *sql.DB, corpus corpusT) tally {
	t := tally{}
	var vectors []vecT
	for _, v := range corpus.Vectors {
		if v.Dialect == dialect {
			vectors = append(vectors, v)
		}
	}
	fmt.Fprintf(os.Stderr, "\nlivedb-%s — %d vectors (real %s)\n", dialect, len(vectors), dialect)
	for _, v := range vectors {
		// Every vector starts from the SAME seeded state the TS leg captured from (raw, OFF the seam).
		seed := append(slices.Clone(corpus.Schema), corpus.OwnSchema[dialect]...)
		if dialect == "sqlite" {
			// One transaction: a commit of a database file is a sync to disk.
			seed = []string{strings.Join(append(append([]string{"BEGIN"}, seed...), "COMMIT"), ";")}
		}
		if err := applySchema(db, seed); err != nil {
			t.Fail++
			fmt.Fprintf(os.Stderr, "  XX  %s\n      seed: %v\n", v.Name, err)
			continue
		}
		var ok bool
		var detail string
		_ = rt.Middleware.Run(context.Background(), func(goCtx context.Context) error { // one connection scope per vector
			ok, detail = runVector(db, rt.ContextForDBCtx(goCtx, db), v)
			return nil
		})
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

// @implements GEN-2
func applySchema(db *sql.DB, schema []string) error {
	for _, s := range schema {
		if _, err := db.Exec(s); err != nil {
			return fmt.Errorf("%q: %w", s, err)
		}
	}
	return nil
}

// ── main ───────────────────────────────────────────────────────────────────────────────────────────

// @implements CI-1
func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// @implements CI-1
func pgDSN() string {
	return fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable",
		envOr("TEST_DB_USER", "testuser"), envOr("TEST_DB_PASSWORD", "testpass"),
		envOr("TEST_DB_HOST", "localhost"), envOr("TEST_DB_PORT", "5433"),
		envOr("TEST_DB_NAME", "testdb"))
}

// @implements CI-1
func mysqlDSN() string { return mysqlDSNOn(envOr("TEST_MYSQL_DB", "testdb")) }

// mysqlDSNOn is [mysqlDSN] on the named database of the same server.
// @implements CI-1
func mysqlDSNOn(database string) string {
	return fmt.Sprintf("%s:%s@tcp(%s:%s)/%s?multiStatements=false",
		envOr("TEST_MYSQL_USER", "testuser"), envOr("TEST_MYSQL_PASSWORD", "testpass"),
		envOr("TEST_MYSQL_HOST", "127.0.0.1"), envOr("TEST_MYSQL_PORT", "3307"), database)
}

// @implements GEN-2, GEN-15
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

// @implements GEN-2, GEN-15
func main() { os.Exit(run()) }

// run runs the corpus on the three databases, and returns the exit code: 0 when every vector gives what it records.
func run() int {
	time.Local = time.UTC // the zone the corpus is recorded in
	fmt.Fprintln(os.Stderr, "litedbmodel SCP LIVE-DB conformance — Go runner (bc-generated modules, SQLite file + real PG + MySQL)")

	corpusPath := envOr("LITEDBMODEL_LIVEDB_VECTORS", "")
	if corpusPath == "" {
		fmt.Fprintln(os.Stderr, "FATAL: LITEDBMODEL_LIVEDB_VECTORS is not set")
		return 2
	}
	data, err := os.ReadFile(corpusPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: cannot read corpus %s: %v\n", corpusPath, err)
		return 2
	}
	var corpus corpusT
	if err := json.Unmarshal(data, &corpus); err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: cannot parse corpus: %v\n", err)
		return 2
	}
	if corpus.CorpusVersion != SupportedCorpusVersion {
		fmt.Fprintf(os.Stderr, "FAIL-CLOSED: corpusVersion %d != %d\n", corpus.CorpusVersion, SupportedCorpusVersion)
		printSummary(map[string]tally{}, 0, 0, true)
		return 2
	}

	// Every entry the corpus uses has an arm — asserted HERE, with the corpus parsed and no database
	// touched yet, which is the only point where the question is both answerable and free. An endpoint
	// added to conformance/declarations.ts needs a new row in `dispatch`; without this the miss reached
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
		return 2
	}
	if checkOnly {
		fmt.Printf("✅ go livedb runner: every one of the %d entries the %d-vector corpus uses has an arm in the dispatch table (%d arms declared)\n",
			used, len(corpus.Vectors), len(dispatch))
		return 0
	}

	pgdb, err := rt.OpenPostgres(pgDSN())
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: Postgres unreachable — %v\n", err)
		return 3
	}
	defer pgdb.Close()
	mydb, err := rt.OpenMysql(mysqlDSN())
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: MySQL unreachable — %v\n", err)
		return 3
	}
	defer mydb.Close()

	// The statement tap is registered once, process-globally (the seam middleware the leaf funnels
	// through). Schema + DB-state run OFF this seam, so a vector's log holds only its own ops.
	mw := rt.NewMiddleware(rt.MiddlewareConfig{
		Execute: func(_ any, next rt.ExecNext, sqlText string, args []any) (any, error) {
			recordStmt(sqlText, args)
			return next(sqlText, args)
		},
	})
	unregister := rt.RegisterMiddleware(context.Background(), mw.Descriptor())
	defer unregister()

	dir, err := os.MkdirTemp("", "livedb")
	if err != nil {
		fmt.Fprintf(os.Stderr, "FATAL: no temporary directory for SQLite — %v\n", err)
		return 3
	}
	litedb, err := rt.OpenSqlite(filepath.Join(dir, "livedb.db"), rt.SqliteOptions{})
	if err != nil {
		_ = os.RemoveAll(dir)
		fmt.Fprintf(os.Stderr, "FATAL: SQLite cannot open — %v\n", err)
		return 3
	}

	suites := map[string]tally{}
	suites["livedb-sqlite"] = runLeg("sqlite", litedb, corpus)
	// Closed before the directory is removed.
	_ = litedb.Close()
	_ = os.RemoveAll(dir)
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
		return 1
	}
	return 0
}
