package conformance

import (
	"context"
	"errors"
	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime/wire"
)

type BehaviorError = wire.BehaviorError
type ErrorDetail = wire.ErrorDetail

// opFailed wraps a leaf failure as the node's Failure under its Error Policy Kind, carrying the
// leaf's message and structured detail through unchanged (the runner transports the Error Value, it
// does not synthesize or re-interpret it). The leaf's *BehaviorError is found anywhere in the error
// chain, so a transport that wraps it (fmt.Errorf("…: %w", be)) still delivers its Detail.
func opFailed(node string, policy string, e error) *BehaviorError {
	// The Kind names itself in the message, and 'retry' says it gave up — the runtime owns the attempts
	// (scp-error.md: tuning is Runtime-owned), so what the plan reports is the exhausted retry.
	where := "operation '" + node + "' failed under '" + policy + "' policy"
	if policy == "retry" {
		where += " (exhausted)"
	}
	var be *BehaviorError
	if errors.As(e, &be) {
		return &BehaviorError{Code: "OP_FAILED", Message: where + ": " + be.Message, Detail: be.Detail, Cause: e}
	}
	return &BehaviorError{Code: "OP_FAILED", Message: where + ": " + e.Error(), Cause: e}
}

type PostsRow struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type PostsTopRow struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type PageRow struct {
	Id    *int64  // "id"
	Title *string // "title"
}

type PostsByIdsRow struct {
	Id    *int64  // "id"
	Title *string // "title"
}

type FeedRow struct {
	Author_id *int64  // "author_id"
	Id        *int64  // "id"
	Status    *string // "status"
	Title     *string // "title"
}

type PagedFeedRow struct {
	Author_id *int64  // "author_id"
	Id        *int64  // "id"
	Status    *string // "status"
	Title     *string // "title"
}

type OptionalOnlyFeedRow struct {
	Author_id *int64  // "author_id"
	Id        *int64  // "id"
	Status    *string // "status"
}

type QuotedOrderFeedRow struct {
	Author_id *int64  // "author_id"
	Id        *int64  // "id"
	Status    *string // "status"
	Title     *string // "title"
}

type QuotedWhereOrderFeedRow struct {
	Id     *int64  // "id"
	Status *string // "status"
	Title  *string // "title"
}

type ViewFeedRow struct {
	Author_id *int64  // "author_id"
	Id        *int64  // "id"
	Status    *string // "status"
	Title     *string // "title"
}

type UsersWithPostsRowColumns struct {
	Id   *int64  // "id"
	Name *string // "name"
}

type UsersWithPostsRow_postsColumns struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithPostsRow_posts_tags struct {
	Id      *int64  // "id"
	Label   *string // "label"
	Post_id *int64  // "post_id"
}

type UsersWithPostsRow_posts struct {
	Author_id  *int64                         // "author_id"
	Created_at *string                        // "created_at"
	Id         *int64                         // "id"
	Status     *string                        // "status"
	Tags       []UsersWithPostsRow_posts_tags // "tags"
	Title      *string                        // "title"
}

type UsersWithPostsRow struct {
	Id    *int64                    // "id"
	Name  *string                   // "name"
	Posts []UsersWithPostsRow_posts // "posts"
}

type RacksWithBinsRowColumns struct {
	Rack_no *int64 // "rack_no"
	Site_id *int64 // "site_id"
}

type RacksWithBinsRow_binsColumns struct {
	Bin_no  *int64 // "bin_no"
	Rack_no *int64 // "rack_no"
	Site_id *int64 // "site_id"
}

type RacksWithBinsRow_bins_items struct {
	Bin_no  *int64 // "bin_no"
	Item_no *int64 // "item_no"
	Site_id *int64 // "site_id"
}

type RacksWithBinsRow_bins struct {
	Bin_no  *int64                        // "bin_no"
	Items   []RacksWithBinsRow_bins_items // "items"
	Rack_no *int64                        // "rack_no"
	Site_id *int64                        // "site_id"
}

type RacksWithBinsRow struct {
	Bins    []RacksWithBinsRow_bins // "bins"
	Rack_no *int64                  // "rack_no"
	Site_id *int64                  // "site_id"
}

type PostsWithAuthorRowColumns struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type PostsWithAuthorRow_author struct {
	Id         *int64  // "id"
	Name       *string // "name"
	Post_count *int64  // "post_count"
}

type PostsWithAuthorRow struct {
	Author     *PostsWithAuthorRow_author // "author"
	Author_id  *int64                     // "author_id"
	Created_at *string                    // "created_at"
	Id         *int64                     // "id"
	Status     *string                    // "status"
	Title      *string                    // "title"
}

type NotesRow struct {
	Archived  *int64  // "archived"
	Author_id *int64  // "author_id"
	Body      *string // "body"
	Id        *int64  // "id"
}

type NotesByAuthorRow struct {
	Archived  *int64  // "archived"
	Author_id *int64  // "author_id"
	Body      *string // "body"
	Id        *int64  // "id"
}

type UsersWithFilteredRelationsRowColumns struct {
	Id   *int64  // "id"
	Name *string // "name"
}

type UsersWithFilteredRelationsRow_livePosts struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithFilteredRelationsRowWith1 struct {
	Id        *int64                                         // "id"
	LivePosts []UsersWithFilteredRelationsRowWith1_livePosts // "livePosts"
	Name      *string                                        // "name"
}

type UsersWithFilteredRelationsRowWith1_livePosts struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithFilteredRelationsRow_notes struct {
	Archived  *int64  // "archived"
	Author_id *int64  // "author_id"
	Body      *string // "body"
	Id        *int64  // "id"
}

type UsersWithFilteredRelationsRowWith2 struct {
	Id        *int64                                         // "id"
	LivePosts []UsersWithFilteredRelationsRowWith2_livePosts // "livePosts"
	Name      *string                                        // "name"
	Notes     []UsersWithFilteredRelationsRowWith2_notes     // "notes"
}

type UsersWithFilteredRelationsRowWith2_livePosts struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithFilteredRelationsRowWith2_notes struct {
	Archived  *int64  // "archived"
	Author_id *int64  // "author_id"
	Body      *string // "body"
	Id        *int64  // "id"
}

type UsersWithFilteredRelationsRow_latestNote struct {
	Archived  *int64  // "archived"
	Author_id *int64  // "author_id"
	Body      *string // "body"
	Id        *int64  // "id"
}

type UsersWithFilteredRelationsRow struct {
	Id         *int64                                     // "id"
	LatestNote []UsersWithFilteredRelationsRow_latestNote // "latestNote"
	LivePosts  []UsersWithFilteredRelationsRow_livePosts  // "livePosts"
	Name       *string                                    // "name"
	Notes      []UsersWithFilteredRelationsRow_notes      // "notes"
}

type UsersWithCappedPostsRowColumns struct {
	Id   *int64  // "id"
	Name *string // "name"
}

type UsersWithCappedPostsRow_cappedPosts struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithCappedPostsRow struct {
	CappedPosts []UsersWithCappedPostsRow_cappedPosts // "cappedPosts"
	Id          *int64                                // "id"
	Name        *string                               // "name"
}

type UsersWithUncappedPostsRowColumns struct {
	Id   *int64  // "id"
	Name *string // "name"
}

type UsersWithUncappedPostsRow_uncappedPosts struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithUncappedPostsRow struct {
	Id            *int64                                    // "id"
	Name          *string                                   // "name"
	UncappedPosts []UsersWithUncappedPostsRow_uncappedPosts // "uncappedPosts"
}

type UsersWithTopPostsRowColumns struct {
	Id   *int64  // "id"
	Name *string // "name"
}

type UsersWithTopPostsRow_topPosts struct {
	Author_id  *int64  // "author_id"
	Created_at *string // "created_at"
	Id         *int64  // "id"
	Status     *string // "status"
	Title      *string // "title"
}

type UsersWithTopPostsRow struct {
	Id       *int64                          // "id"
	Name     *string                         // "name"
	TopPosts []UsersWithTopPostsRow_topPosts // "topPosts"
}

type WriteSummary struct {
	Changes         int64 // "changes"
	LastInsertRowid int64 // "lastInsertRowid"
}

type CreatePostReturningRow struct {
	Id    *int64  // "id"
	Title *string // "title"
}

type RenamePostReturningRow struct {
	Id    *int64  // "id"
	Title *string // "title"
}

type RemovePostReturningRow struct {
	Id    *int64  // "id"
	Title *string // "title"
}

type RestatusPostsReturningRow struct {
	Id     *int64  // "id"
	Status *string // "status"
}

type RemovePostsByAuthorReturningRow struct {
	Id    *int64  // "id"
	Title *string // "title"
}

type TypedRowsRow struct {
	Flag  *int64  // "flag"
	Id    *int64  // "id"
	Label *string // "label"
	Ts    *string // "ts"
}

type CreateTagsRecord struct {
	Id      *int64  // "id"
	Label   *string // "label"
	Post_id *int64  // "post_id"
}

type CreateDocRow struct {
	Doc_id *string // "doc_id"
	Title  *string // "title"
}

type CreateLineRow struct {
	Line_no  *int64  // "line_no"
	Order_id *int64  // "order_id"
	Sku      *string // "sku"
}

type CreateTagsReturningRow struct {
	Id    *int64  // "id"
	Label *string // "label"
}

type CreateTagsReturningRecord struct {
	Id      *int64  // "id"
	Label   *string // "label"
	Post_id *int64  // "post_id"
}

type RelabelTagsReturningRow struct {
	Id    *int64  // "id"
	Label *string // "label"
}

type RelabelTagsReturningRecord struct {
	Id    *int64  // "id"
	Label *string // "label"
}

type RemoveTagsReturningRow struct {
	Id    *int64  // "id"
	Label *string // "label"
}

type RenameNotesRecord struct {
	Body *string // "body"
	Id   *int64  // "id"
}

type CreateStampsRecord struct {
	At *string // "at"
	Id *int64  // "id"
}

type MoveStampsRecord struct {
	At *string // "at"
	Id *int64  // "id"
}

type StampsAtRow struct {
	Id *int64 // "id"
}

type StampsInRow struct {
	Id *int64 // "id"
}

var columnsPosts_n0 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsPostsTop_n0 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsPage_n0 = []string{"id", "title"}

var columnsPostsByIds_n0 = []string{"id", "title"}

var columnsFeed_n0 = []string{"id", "author_id", "title", "status"}

var columnsPagedFeed_n0 = []string{"id", "author_id", "title", "status"}

var columnsOptionalOnlyFeed_n0 = []string{"id", "author_id", "status"}

var columnsQuotedOrderFeed_n0 = []string{"id", "author_id", "status", "title"}

var columnsQuotedWhereOrderFeed_n0 = []string{"id", "status", "title"}

var columnsViewFeed_n0 = []string{"id", "author_id", "status", "title"}

var columnsUsersWithPosts_n0 = []string{"id", "name"}

var columnsUsersWithPosts_n2 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsUsersWithPosts_n4 = []string{"id", "post_id", "label"}

var columnsRacksWithBins_n0 = []string{"site_id", "rack_no"}

var columnsRacksWithBins_n2 = []string{"site_id", "bin_no", "rack_no"}

var columnsRacksWithBins_n4 = []string{"site_id", "item_no", "bin_no"}

var columnsPostsWithAuthor_n0 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsPostsWithAuthor_n2 = []string{"id", "name", "post_count"}

var columnsNotes_n0 = []string{"id", "author_id", "body", "archived"}

var columnsNotesByAuthor_n0 = []string{"id", "author_id", "body", "archived"}

var columnsUsersWithFilteredRelations_n0 = []string{"id", "name"}

var columnsUsersWithFilteredRelations_n2 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsUsersWithFilteredRelations_n5 = []string{"id", "author_id", "body", "archived"}

var columnsUsersWithFilteredRelations_n8 = []string{"id", "author_id", "body", "archived"}

var columnsUsersWithCappedPosts_n0 = []string{"id", "name"}

var columnsUsersWithCappedPosts_n2 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsUsersWithUncappedPosts_n0 = []string{"id", "name"}

var columnsUsersWithUncappedPosts_n2 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsUsersWithTopPosts_n0 = []string{"id", "name"}

var columnsUsersWithTopPosts_n2 = []string{"id", "author_id", "title", "status", "created_at"}

var columnsCreatePostReturning_n0 = []string{"id", "title"}

var columnsRenamePostReturning_n0 = []string{"id", "title"}

var columnsRemovePostReturning_n0 = []string{"id", "title"}

var columnsRestatusPostsReturning_n0 = []string{"id", "status"}

var columnsRemovePostsByAuthorReturning_n0 = []string{"id", "title"}

var columnsTypedRows_n0 = []string{"id", "ts", "flag", "label"}

var columnsCreateDoc_n0 = []string{"doc_id", "title"}

var columnsCreateLine_n0 = []string{"order_id", "line_no", "sku"}

var columnsCreateTagsReturning_n0 = []string{"id", "label"}

var columnsRelabelTagsReturning_n0 = []string{"id", "label"}

var columnsRemoveTagsReturning_n0 = []string{"id", "label"}

var columnsStampsAt_n0 = []string{"id"}

var columnsStampsIn_n0 = []string{"id"}

func Posts(ctx context.Context, authorId int64) ([]PostsRow, error) {
	result := []PostsRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id = ? ORDER BY id ASC", columnsPosts_n0, authorId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := PostsRow{}
		if item.Author_id, err = row.OptInt(1, "PostsRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "PostsRow", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "PostsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "PostsRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "PostsRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func PostsTop(ctx context.Context) ([]PostsTopRow, error) {
	result := []PostsTopRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id ASC LIMIT 2", columnsPostsTop_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := PostsTopRow{}
		if item.Author_id, err = row.OptInt(1, "PostsTopRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "PostsTopRow", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "PostsTopRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "PostsTopRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "PostsTopRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func Page(ctx context.Context, limit int64, offset int64) ([]PageRow, error) {
	result := []PageRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, title FROM conf_posts ORDER BY id ASC LIMIT ? OFFSET ?", columnsPage_n0, limit, offset) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := PageRow{}
		if item.Id, err = row.OptInt(0, "PageRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "PageRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func PostsByIds(ctx context.Context, ids []int64) ([]PostsByIdsRow, error) {
	result := []PostsByIdsRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, title FROM conf_posts WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsPostsByIds_n0, ids) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := PostsByIdsRow{}
		if item.Id, err = row.OptInt(0, "PostsByIdsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "PostsByIdsRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func Feed(ctx context.Context, authorId int64, status *string, since *string) ([]FeedRow, error) {
	result := []FeedRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Where: &rt.DynamicWhere{Lead: "AND", Predicates: []rt.Predicate{{Args: []any{status}, SQL: "status = ?", Skip: status == nil}, {Args: []any{since}, SQL: "created_at >= ?", Skip: since == nil}}, Tail: " ORDER BY id ASC", TailArgs: []any{}}}, "SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ?", columnsFeed_n0, authorId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := FeedRow{}
		if item.Author_id, err = row.OptInt(1, "FeedRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "FeedRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "FeedRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "FeedRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func PagedFeed(ctx context.Context, authorId int64, minId *int64, status *string, limit int64, offset int64) ([]PagedFeedRow, error) {
	result := []PagedFeedRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Where: &rt.DynamicWhere{Lead: "AND", Predicates: []rt.Predicate{{Args: []any{minId}, SQL: "id >= ?", Skip: minId == nil}, {Args: []any{status}, SQL: "status = ?", Skip: status == nil}}, Tail: " ORDER BY id ASC LIMIT ? OFFSET ?", TailArgs: []any{limit, offset}}}, "SELECT id, author_id, title, status FROM conf_posts WHERE author_id = ?", columnsPagedFeed_n0, authorId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := PagedFeedRow{}
		if item.Author_id, err = row.OptInt(1, "PagedFeedRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "PagedFeedRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "PagedFeedRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "PagedFeedRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func OptionalOnlyFeed(ctx context.Context, authorId *int64, status *string) ([]OptionalOnlyFeedRow, error) {
	result := []OptionalOnlyFeedRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Where: &rt.DynamicWhere{Lead: "WHERE", Predicates: []rt.Predicate{{Args: []any{authorId}, SQL: "author_id = ?", Skip: authorId == nil}, {Args: []any{status}, SQL: "status = ?", Skip: status == nil}}, Tail: " ORDER BY id ASC", TailArgs: []any{}}}, "SELECT id, author_id, status FROM conf_posts", columnsOptionalOnlyFeed_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := OptionalOnlyFeedRow{}
		if item.Author_id, err = row.OptInt(1, "OptionalOnlyFeedRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "OptionalOnlyFeedRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(2, "OptionalOnlyFeedRow", "status"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func QuotedOrderFeed(ctx context.Context, authorId int64, minId *int64, limit int64) ([]QuotedOrderFeedRow, error) {
	result := []QuotedOrderFeedRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Where: &rt.DynamicWhere{Lead: "AND", Predicates: []rt.Predicate{{Args: []any{minId}, SQL: "id >= ?", Skip: minId == nil}}, Tail: " ORDER BY CASE WHEN status = '?' THEN 0 ELSE 1 END, id ASC LIMIT ?", TailArgs: []any{limit}}}, "SELECT id, author_id, status, title FROM conf_posts WHERE author_id = ?", columnsQuotedOrderFeed_n0, authorId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := QuotedOrderFeedRow{}
		if item.Author_id, err = row.OptInt(1, "QuotedOrderFeedRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "QuotedOrderFeedRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(2, "QuotedOrderFeedRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(3, "QuotedOrderFeedRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func QuotedWhereOrderFeed(ctx context.Context, status *string) ([]QuotedWhereOrderFeedRow, error) {
	result := []QuotedWhereOrderFeedRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Where: &rt.DynamicWhere{Lead: "WHERE", Predicates: []rt.Predicate{{Args: []any{status}, SQL: "status = ?", Skip: status == nil}}, Tail: " ORDER BY CASE WHEN title = ' WHERE ' THEN 0 ELSE 1 END, id ASC", TailArgs: []any{}}}, "SELECT id, status, title FROM conf_posts", columnsQuotedWhereOrderFeed_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := QuotedWhereOrderFeedRow{}
		if item.Id, err = row.OptInt(0, "QuotedWhereOrderFeedRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(1, "QuotedWhereOrderFeedRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "QuotedWhereOrderFeedRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func ViewFeed(ctx context.Context, status *string) ([]ViewFeedRow, error) {
	result := []ViewFeedRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Where: &rt.DynamicWhere{Lead: "WHERE", Predicates: []rt.Predicate{{Args: []any{status}, SQL: "status = ?", Skip: status == nil}}, Tail: " ORDER BY id ASC", TailArgs: []any{}}}, "WITH derived AS (SELECT id, author_id, title, status, created_at FROM conf_posts WHERE title <> ' WHERE ' ORDER BY id ASC LIMIT 2) SELECT id, author_id, status, title FROM derived", columnsViewFeed_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := ViewFeedRow{}
		if item.Author_id, err = row.OptInt(1, "ViewFeedRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "ViewFeedRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(2, "ViewFeedRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(3, "ViewFeedRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func UsersWithPosts(ctx context.Context) ([]UsersWithPostsRow, error) {
	conf_users := []UsersWithPostsRow{}
	var mismatch error
	type conf_usersPositions struct {
		first int
		more  []int
	}
	conf_usersKeys := []int64{}
	conf_usersByKey := map[int64]conf_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, name FROM conf_users ORDER BY id ASC", columnsUsersWithPosts_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := UsersWithPostsRow{Posts: []UsersWithPostsRow_posts{}}
		if item.Id, err = row.OptInt(0, "UsersWithPostsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(1, "UsersWithPostsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_users)
		conf_users = append(conf_users, item)
		if item.Id == nil {
			continue
		}
		if prior, ok := conf_usersByKey[*item.Id]; ok {
			prior.more = append(prior.more, pos)
			conf_usersByKey[*item.Id] = prior
		} else {
			conf_usersByKey[*item.Id] = conf_usersPositions{first: pos}
			conf_usersKeys = append(conf_usersKeys, *item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_usersKeys) == 0 {
		return conf_users, nil
	}

	type postsPositions struct {
		first [2]int
		more  [][2]int
	}
	postsKeys := []int64{}
	postsByKey := map[int64]postsPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsUsersWithPosts_n2, conf_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithPostsRow_posts{Tags: []UsersWithPostsRow_posts_tags{}}
		if item.Author_id, err = row.OptInt(1, "UsersWithPostsRow_posts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "UsersWithPostsRow_posts", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithPostsRow_posts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "UsersWithPostsRow_posts", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "UsersWithPostsRow_posts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Created_at != nil {
					value := *child.Created_at
					child.Created_at = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
				if child.Status != nil {
					value := *child.Status
					child.Status = &value
				}
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			pos := [2]int{owner, len(conf_users[owner].Posts)}
			conf_users[owner].Posts = append(conf_users[owner].Posts, child)
			if item.Id == nil {
				continue
			}
			if prior, ok := postsByKey[*item.Id]; ok {
				prior.more = append(prior.more, pos)
				postsByKey[*item.Id] = prior
			} else {
				postsByKey[*item.Id] = postsPositions{first: pos}
				postsKeys = append(postsKeys, *item.Id)
			}
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(postsKeys) == 0 {
		return conf_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT id, post_id, label FROM conf_tags WHERE post_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsUsersWithPosts_n4, postsKeys) {
		if err != nil {
			return nil, opFailed("n4", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithPostsRow_posts_tags{}
		if item.Id, err = row.OptInt(0, "UsersWithPostsRow_posts_tags", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Label, err = row.OptText(2, "UsersWithPostsRow_posts_tags", "label"); err != nil {
			mismatch = err
			continue
		}
		if item.Post_id, err = row.OptInt(1, "UsersWithPostsRow_posts_tags", "post_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Post_id == nil {
			continue
		}
		found, ok := postsByKey[*item.Post_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
				if child.Label != nil {
					value := *child.Label
					child.Label = &value
				}
				valuePost_id := *child.Post_id
				child.Post_id = &valuePost_id
			}
			conf_users[owner[0]].Posts[owner[1]].Tags = append(conf_users[owner[0]].Posts[owner[1]].Tags, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_users, nil
}

func RacksWithBins(ctx context.Context, siteId int64) ([]RacksWithBinsRow, error) {
	conf_racks := []RacksWithBinsRow{}
	var mismatch error
	type conf_racksPositions struct {
		first int
		more  []int
	}
	conf_racksKeys := [][]int64{}
	conf_racksByKey := map[[2]int64]conf_racksPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT site_id, rack_no FROM conf_racks WHERE site_id = ? ORDER BY rack_no ASC", columnsRacksWithBins_n0, siteId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := RacksWithBinsRow{Bins: []RacksWithBinsRow_bins{}}
		if item.Rack_no, err = row.OptInt(1, "RacksWithBinsRow", "rack_no"); err != nil {
			mismatch = err
			continue
		}
		if item.Site_id, err = row.OptInt(0, "RacksWithBinsRow", "site_id"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_racks)
		conf_racks = append(conf_racks, item)
		if item.Site_id == nil || item.Rack_no == nil {
			continue
		}
		key := [2]int64{*item.Site_id, *item.Rack_no}
		if prior, ok := conf_racksByKey[key]; ok {
			prior.more = append(prior.more, pos)
			conf_racksByKey[key] = prior
		} else {
			conf_racksByKey[key] = conf_racksPositions{first: pos}
			conf_racksKeys = append(conf_racksKeys, []int64{*item.Site_id, *item.Rack_no})
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_racksKeys) == 0 {
		return conf_racks, nil
	}

	type binsPositions struct {
		first [2]int
		more  [][2]int
	}
	binsKeys := [][]int64{}
	binsByKey := map[[2]int64]binsPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT site_id, bin_no, rack_no FROM conf_bins WHERE (conf_bins.site_id, conf_bins.rack_no) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY bin_no ASC", columnsRacksWithBins_n2, conf_racksKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := RacksWithBinsRow_bins{Items: []RacksWithBinsRow_bins_items{}}
		if item.Bin_no, err = row.OptInt(1, "RacksWithBinsRow_bins", "bin_no"); err != nil {
			mismatch = err
			continue
		}
		if item.Rack_no, err = row.OptInt(2, "RacksWithBinsRow_bins", "rack_no"); err != nil {
			mismatch = err
			continue
		}
		if item.Site_id, err = row.OptInt(0, "RacksWithBinsRow_bins", "site_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Site_id == nil || item.Rack_no == nil {
			continue
		}
		found, ok := conf_racksByKey[[2]int64{*item.Site_id, *item.Rack_no}]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Bin_no != nil {
					value := *child.Bin_no
					child.Bin_no = &value
				}
				valueRack_no := *child.Rack_no
				child.Rack_no = &valueRack_no
				valueSite_id := *child.Site_id
				child.Site_id = &valueSite_id
			}
			pos := [2]int{owner, len(conf_racks[owner].Bins)}
			conf_racks[owner].Bins = append(conf_racks[owner].Bins, child)
			if item.Site_id == nil || item.Bin_no == nil {
				continue
			}
			key := [2]int64{*item.Site_id, *item.Bin_no}
			if prior, ok := binsByKey[key]; ok {
				prior.more = append(prior.more, pos)
				binsByKey[key] = prior
			} else {
				binsByKey[key] = binsPositions{first: pos}
				binsKeys = append(binsKeys, []int64{*item.Site_id, *item.Bin_no})
			}
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(binsKeys) == 0 {
		return conf_racks, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT site_id, item_no, bin_no FROM conf_items WHERE (conf_items.site_id, conf_items.bin_no) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 DECIMAL(65,30) PATH '$[1]')) jt) ORDER BY item_no ASC", columnsRacksWithBins_n4, binsKeys) {
		if err != nil {
			return nil, opFailed("n4", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := RacksWithBinsRow_bins_items{}
		if item.Bin_no, err = row.OptInt(2, "RacksWithBinsRow_bins_items", "bin_no"); err != nil {
			mismatch = err
			continue
		}
		if item.Item_no, err = row.OptInt(1, "RacksWithBinsRow_bins_items", "item_no"); err != nil {
			mismatch = err
			continue
		}
		if item.Site_id, err = row.OptInt(0, "RacksWithBinsRow_bins_items", "site_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Site_id == nil || item.Bin_no == nil {
			continue
		}
		found, ok := binsByKey[[2]int64{*item.Site_id, *item.Bin_no}]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueBin_no := *child.Bin_no
				child.Bin_no = &valueBin_no
				if child.Item_no != nil {
					value := *child.Item_no
					child.Item_no = &value
				}
				valueSite_id := *child.Site_id
				child.Site_id = &valueSite_id
			}
			conf_racks[owner[0]].Bins[owner[1]].Items = append(conf_racks[owner[0]].Bins[owner[1]].Items, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_racks, nil
}

func PostsWithAuthor(ctx context.Context) ([]PostsWithAuthorRow, error) {
	conf_posts := []PostsWithAuthorRow{}
	var mismatch error
	type conf_postsPositions struct {
		first int
		more  []int
	}
	conf_postsKeys := []int64{}
	conf_postsByKey := map[int64]conf_postsPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, title, status, created_at FROM conf_posts ORDER BY id ASC", columnsPostsWithAuthor_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := PostsWithAuthorRow{}
		if item.Author_id, err = row.OptInt(1, "PostsWithAuthorRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "PostsWithAuthorRow", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "PostsWithAuthorRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "PostsWithAuthorRow", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "PostsWithAuthorRow", "title"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_posts)
		conf_posts = append(conf_posts, item)
		if item.Author_id == nil {
			continue
		}
		if prior, ok := conf_postsByKey[*item.Author_id]; ok {
			prior.more = append(prior.more, pos)
			conf_postsByKey[*item.Author_id] = prior
		} else {
			conf_postsByKey[*item.Author_id] = conf_postsPositions{first: pos}
			conf_postsKeys = append(conf_postsKeys, *item.Author_id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_postsKeys) == 0 {
		return conf_posts, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT id, name, post_count FROM conf_users WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)", columnsPostsWithAuthor_n2, conf_postsKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := PostsWithAuthorRow_author{}
		if item.Id, err = row.OptInt(0, "PostsWithAuthorRow_author", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(1, "PostsWithAuthorRow_author", "name"); err != nil {
			mismatch = err
			continue
		}
		if item.Post_count, err = row.OptInt(2, "PostsWithAuthorRow_author", "post_count"); err != nil {
			mismatch = err
			continue
		}
		if item.Id == nil {
			continue
		}
		found, ok := conf_postsByKey[*item.Id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			if conf_posts[owner].Author != nil {
				continue
			}
			child := item
			if i < len(found.more) {
				valueId := *child.Id
				child.Id = &valueId
				if child.Name != nil {
					value := *child.Name
					child.Name = &value
				}
				if child.Post_count != nil {
					value := *child.Post_count
					child.Post_count = &value
				}
			}
			conf_posts[owner].Author = &child
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_posts, nil
}

func Notes(ctx context.Context) ([]NotesRow, error) {
	result := []NotesRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, body, archived FROM conf_notes WHERE (archived = ?) ORDER BY id ASC", columnsNotes_n0, int64(0)) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := NotesRow{}
		if item.Archived, err = row.OptInt(3, "NotesRow", "archived"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id, err = row.OptInt(1, "NotesRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Body, err = row.OptText(2, "NotesRow", "body"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "NotesRow", "id"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func NotesByAuthor(ctx context.Context, authorId int64) ([]NotesByAuthorRow, error) {
	result := []NotesByAuthorRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, body, archived FROM conf_notes WHERE author_id = ? AND (archived = ?) ORDER BY id ASC", columnsNotesByAuthor_n0, authorId, int64(0)) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := NotesByAuthorRow{}
		if item.Archived, err = row.OptInt(3, "NotesByAuthorRow", "archived"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id, err = row.OptInt(1, "NotesByAuthorRow", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Body, err = row.OptText(2, "NotesByAuthorRow", "body"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "NotesByAuthorRow", "id"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func UsersWithFilteredRelations(ctx context.Context) ([]UsersWithFilteredRelationsRow, error) {
	conf_users := []UsersWithFilteredRelationsRow{}
	var mismatch error
	type conf_usersPositions struct {
		first int
		more  []int
	}
	conf_usersKeys := []int64{}
	conf_usersByKey := map[int64]conf_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, name FROM conf_users ORDER BY id ASC", columnsUsersWithFilteredRelations_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := UsersWithFilteredRelationsRow{LivePosts: []UsersWithFilteredRelationsRow_livePosts{}, Notes: []UsersWithFilteredRelationsRow_notes{}, LatestNote: []UsersWithFilteredRelationsRow_latestNote{}}
		if item.Id, err = row.OptInt(0, "UsersWithFilteredRelationsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(1, "UsersWithFilteredRelationsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_users)
		conf_users = append(conf_users, item)
		if item.Id == nil {
			continue
		}
		if prior, ok := conf_usersByKey[*item.Id]; ok {
			prior.more = append(prior.more, pos)
			conf_usersByKey[*item.Id] = prior
		} else {
			conf_usersByKey[*item.Id] = conf_usersPositions{first: pos}
			conf_usersKeys = append(conf_usersKeys, *item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_usersKeys) == 0 {
		return conf_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND status = ? ORDER BY id ASC", columnsUsersWithFilteredRelations_n2, conf_usersKeys, "live") {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithFilteredRelationsRow_livePosts{}
		if item.Author_id, err = row.OptInt(1, "UsersWithFilteredRelationsRow_livePosts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "UsersWithFilteredRelationsRow_livePosts", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithFilteredRelationsRow_livePosts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "UsersWithFilteredRelationsRow_livePosts", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "UsersWithFilteredRelationsRow_livePosts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Created_at != nil {
					value := *child.Created_at
					child.Created_at = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
				if child.Status != nil {
					value := *child.Status
					child.Status = &value
				}
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			conf_users[owner].LivePosts = append(conf_users[owner].LivePosts, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, body, archived FROM conf_notes WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?) ORDER BY id ASC", columnsUsersWithFilteredRelations_n5, conf_usersKeys, int64(0)) {
		if err != nil {
			return nil, opFailed("n5", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithFilteredRelationsRow_notes{}
		if item.Archived, err = row.OptInt(3, "UsersWithFilteredRelationsRow_notes", "archived"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id, err = row.OptInt(1, "UsersWithFilteredRelationsRow_notes", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Body, err = row.OptText(2, "UsersWithFilteredRelationsRow_notes", "body"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithFilteredRelationsRow_notes", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Archived != nil {
					value := *child.Archived
					child.Archived = &value
				}
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Body != nil {
					value := *child.Body
					child.Body = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
			}
			conf_users[owner].Notes = append(conf_users[owner].Notes, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	for row, err := range rt.Query(ctx, nil, "WITH ranked AS (SELECT id, author_id, body, archived, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id DESC) AS _rn FROM conf_notes WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?)) SELECT id, author_id, body, archived FROM ranked WHERE _rn <= 1", columnsUsersWithFilteredRelations_n8, conf_usersKeys, int64(0)) {
		if err != nil {
			return nil, opFailed("n8", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithFilteredRelationsRow_latestNote{}
		if item.Archived, err = row.OptInt(3, "UsersWithFilteredRelationsRow_latestNote", "archived"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id, err = row.OptInt(1, "UsersWithFilteredRelationsRow_latestNote", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Body, err = row.OptText(2, "UsersWithFilteredRelationsRow_latestNote", "body"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithFilteredRelationsRow_latestNote", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				if child.Archived != nil {
					value := *child.Archived
					child.Archived = &value
				}
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Body != nil {
					value := *child.Body
					child.Body = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
			}
			conf_users[owner].LatestNote = append(conf_users[owner].LatestNote, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_users, nil
}

func UsersWithCappedPosts(ctx context.Context) ([]UsersWithCappedPostsRow, error) {
	conf_users := []UsersWithCappedPostsRow{}
	var mismatch error
	type conf_usersPositions struct {
		first int
		more  []int
	}
	conf_usersKeys := []int64{}
	conf_usersByKey := map[int64]conf_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, name FROM conf_users ORDER BY id ASC", columnsUsersWithCappedPosts_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := UsersWithCappedPostsRow{CappedPosts: []UsersWithCappedPostsRow_cappedPosts{}}
		if item.Id, err = row.OptInt(0, "UsersWithCappedPostsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(1, "UsersWithCappedPostsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_users)
		conf_users = append(conf_users, item)
		if item.Id == nil {
			continue
		}
		if prior, ok := conf_usersByKey[*item.Id]; ok {
			prior.more = append(prior.more, pos)
			conf_usersByKey[*item.Id] = prior
		} else {
			conf_usersByKey[*item.Id] = conf_usersPositions{first: pos}
			conf_usersKeys = append(conf_usersKeys, *item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_usersKeys) == 0 {
		return conf_users, nil
	}

	for row, err := range rt.Query(ctx, &rt.Options{Limit: &rt.RelationCap{Limit: int64(2), Model: "conf_posts", Relation: "cappedPosts"}}, "SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsUsersWithCappedPosts_n2, conf_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithCappedPostsRow_cappedPosts{}
		if item.Author_id, err = row.OptInt(1, "UsersWithCappedPostsRow_cappedPosts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "UsersWithCappedPostsRow_cappedPosts", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithCappedPostsRow_cappedPosts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "UsersWithCappedPostsRow_cappedPosts", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "UsersWithCappedPostsRow_cappedPosts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Created_at != nil {
					value := *child.Created_at
					child.Created_at = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
				if child.Status != nil {
					value := *child.Status
					child.Status = &value
				}
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			conf_users[owner].CappedPosts = append(conf_users[owner].CappedPosts, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_users, nil
}

func UsersWithUncappedPosts(ctx context.Context) ([]UsersWithUncappedPostsRow, error) {
	conf_users := []UsersWithUncappedPostsRow{}
	var mismatch error
	type conf_usersPositions struct {
		first int
		more  []int
	}
	conf_usersKeys := []int64{}
	conf_usersByKey := map[int64]conf_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, name FROM conf_users ORDER BY id ASC", columnsUsersWithUncappedPosts_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := UsersWithUncappedPostsRow{UncappedPosts: []UsersWithUncappedPostsRow_uncappedPosts{}}
		if item.Id, err = row.OptInt(0, "UsersWithUncappedPostsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(1, "UsersWithUncappedPostsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_users)
		conf_users = append(conf_users, item)
		if item.Id == nil {
			continue
		}
		if prior, ok := conf_usersByKey[*item.Id]; ok {
			prior.more = append(prior.more, pos)
			conf_usersByKey[*item.Id] = prior
		} else {
			conf_usersByKey[*item.Id] = conf_usersPositions{first: pos}
			conf_usersKeys = append(conf_usersKeys, *item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_usersKeys) == 0 {
		return conf_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "SELECT id, author_id, title, status, created_at FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) ORDER BY id ASC", columnsUsersWithUncappedPosts_n2, conf_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithUncappedPostsRow_uncappedPosts{}
		if item.Author_id, err = row.OptInt(1, "UsersWithUncappedPostsRow_uncappedPosts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "UsersWithUncappedPostsRow_uncappedPosts", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithUncappedPostsRow_uncappedPosts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "UsersWithUncappedPostsRow_uncappedPosts", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "UsersWithUncappedPostsRow_uncappedPosts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Created_at != nil {
					value := *child.Created_at
					child.Created_at = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
				if child.Status != nil {
					value := *child.Status
					child.Status = &value
				}
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			conf_users[owner].UncappedPosts = append(conf_users[owner].UncappedPosts, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_users, nil
}

func UsersWithTopPosts(ctx context.Context) ([]UsersWithTopPostsRow, error) {
	conf_users := []UsersWithTopPostsRow{}
	var mismatch error
	type conf_usersPositions struct {
		first int
		more  []int
	}
	conf_usersKeys := []int64{}
	conf_usersByKey := map[int64]conf_usersPositions{}
	for row, err := range rt.Query(ctx, nil, "SELECT id, name FROM conf_users ORDER BY id ASC", columnsUsersWithTopPosts_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := UsersWithTopPostsRow{TopPosts: []UsersWithTopPostsRow_topPosts{}}
		if item.Id, err = row.OptInt(0, "UsersWithTopPostsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Name, err = row.OptText(1, "UsersWithTopPostsRow", "name"); err != nil {
			mismatch = err
			continue
		}
		pos := len(conf_users)
		conf_users = append(conf_users, item)
		if item.Id == nil {
			continue
		}
		if prior, ok := conf_usersByKey[*item.Id]; ok {
			prior.more = append(prior.more, pos)
			conf_usersByKey[*item.Id] = prior
		} else {
			conf_usersByKey[*item.Id] = conf_usersPositions{first: pos}
			conf_usersKeys = append(conf_usersKeys, *item.Id)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	if len(conf_usersKeys) == 0 {
		return conf_users, nil
	}

	for row, err := range rt.Query(ctx, nil, "WITH ranked AS (SELECT id, author_id, title, status, created_at, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id ASC) AS _rn FROM conf_posts WHERE author_id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)) SELECT id, author_id, title, status, created_at FROM ranked WHERE _rn <= 1", columnsUsersWithTopPosts_n2, conf_usersKeys) {
		if err != nil {
			return nil, opFailed("n2", "fail", err)
		}
		if mismatch != nil {
			continue
		}
		item := UsersWithTopPostsRow_topPosts{}
		if item.Author_id, err = row.OptInt(1, "UsersWithTopPostsRow_topPosts", "author_id"); err != nil {
			mismatch = err
			continue
		}
		if item.Created_at, err = row.OptText(4, "UsersWithTopPostsRow_topPosts", "created_at"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "UsersWithTopPostsRow_topPosts", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(3, "UsersWithTopPostsRow_topPosts", "status"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(2, "UsersWithTopPostsRow_topPosts", "title"); err != nil {
			mismatch = err
			continue
		}
		if item.Author_id == nil {
			continue
		}
		found, ok := conf_usersByKey[*item.Author_id]
		if !ok {
			continue
		}
		for i := 0; i <= len(found.more); i++ {
			owner := found.first
			if i > 0 {
				owner = found.more[i-1]
			}
			child := item
			if i < len(found.more) {
				valueAuthor_id := *child.Author_id
				child.Author_id = &valueAuthor_id
				if child.Created_at != nil {
					value := *child.Created_at
					child.Created_at = &value
				}
				if child.Id != nil {
					value := *child.Id
					child.Id = &value
				}
				if child.Status != nil {
					value := *child.Status
					child.Status = &value
				}
				if child.Title != nil {
					value := *child.Title
					child.Title = &value
				}
			}
			conf_users[owner].TopPosts = append(conf_users[owner].TopPosts, child)
		}
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return conf_users, nil
}

func CreatePost(ctx context.Context, id *int64, authorId *int64, title *string, status *string, createdAt *string) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO conf_posts (author_id, created_at, id, status, title) VALUES (?, ?, ?, ?, ?)", authorId, createdAt, id, status, title)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RenamePost(ctx context.Context, title *string, id int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE conf_posts SET title = ? WHERE id = ?", title, id)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RemovePost(ctx context.Context, id int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "DELETE FROM conf_posts WHERE id = ?", id)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func CreatePostReturning(ctx context.Context, id *int64, authorId *int64, title *string, status *string, createdAt *string) (CreatePostReturningRow, error) {
	row, err := rt.QueryOne(ctx, &rt.Options{Write: true}, "INSERT INTO conf_posts (author_id, created_at, id, status, title) VALUES (?, ?, ?, ?, ?) RETURNING id, title /*scp:pk=id;ai=*/", columnsCreatePostReturning_n0, authorId, createdAt, id, status, title)
	if err != nil {
		return CreatePostReturningRow{}, opFailed("n0", "fail", err)
	}
	item := CreatePostReturningRow{}
	if item.Id, err = row.OptInt(0, "CreatePostReturningRow", "id"); err != nil {
		return CreatePostReturningRow{}, err
	}
	if item.Title, err = row.OptText(1, "CreatePostReturningRow", "title"); err != nil {
		return CreatePostReturningRow{}, err
	}
	return item, nil
}

func RenamePostReturning(ctx context.Context, title *string, id int64) (*RenamePostReturningRow, error) {
	row, err := rt.QueryRow(ctx, &rt.Options{Write: true}, "UPDATE conf_posts SET title = ? WHERE id = ? RETURNING id, title /*scp:pk=id;ai=*/", columnsRenamePostReturning_n0, title, id)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	item := &RenamePostReturningRow{}
	if item.Id, err = row.OptInt(0, "RenamePostReturningRow", "id"); err != nil {
		return nil, err
	}
	if item.Title, err = row.OptText(1, "RenamePostReturningRow", "title"); err != nil {
		return nil, err
	}
	return item, nil
}

func RemovePostReturning(ctx context.Context, id int64) (*RemovePostReturningRow, error) {
	row, err := rt.QueryRow(ctx, &rt.Options{Write: true}, "DELETE FROM conf_posts WHERE id = ? RETURNING id, title /*scp:pk=id;ai=*/", columnsRemovePostReturning_n0, id)
	if err != nil {
		return nil, opFailed("n0", "fail", err)
	}
	if row == nil {
		return nil, nil
	}
	item := &RemovePostReturningRow{}
	if item.Id, err = row.OptInt(0, "RemovePostReturningRow", "id"); err != nil {
		return nil, err
	}
	if item.Title, err = row.OptText(1, "RemovePostReturningRow", "title"); err != nil {
		return nil, err
	}
	return item, nil
}

func RestatusPostsReturning(ctx context.Context, status *string, authorId int64) ([]RestatusPostsReturningRow, error) {
	result := []RestatusPostsReturningRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Write: true}, "UPDATE conf_posts SET status = ? WHERE author_id = ? RETURNING id, status /*scp:pk=id;ai=*/", columnsRestatusPostsReturning_n0, status, authorId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := RestatusPostsReturningRow{}
		if item.Id, err = row.OptInt(0, "RestatusPostsReturningRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Status, err = row.OptText(1, "RestatusPostsReturningRow", "status"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func RemovePostsByAuthorReturning(ctx context.Context, authorId int64) ([]RemovePostsByAuthorReturningRow, error) {
	result := []RemovePostsByAuthorReturningRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Write: true}, "DELETE FROM conf_posts WHERE author_id = ? RETURNING id, title /*scp:pk=id;ai=*/", columnsRemovePostsByAuthorReturning_n0, authorId) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := RemovePostsByAuthorReturningRow{}
		if item.Id, err = row.OptInt(0, "RemovePostsByAuthorReturningRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Title, err = row.OptText(1, "RemovePostsByAuthorReturningRow", "title"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func TypedRows(ctx context.Context) ([]TypedRowsRow, error) {
	result := []TypedRowsRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id, ts, flag, label FROM conf_typed ORDER BY id ASC", columnsTypedRows_n0) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := TypedRowsRow{}
		if item.Flag, err = row.OptInt(2, "TypedRowsRow", "flag"); err != nil {
			mismatch = err
			continue
		}
		if item.Id, err = row.OptInt(0, "TypedRowsRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Label, err = row.OptText(3, "TypedRowsRow", "label"); err != nil {
			mismatch = err
			continue
		}
		if item.Ts, err = row.OptText(1, "TypedRowsRow", "ts"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func CreateTags(ctx context.Context, rows []CreateTagsRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO conf_tags (id, label, post_id) SELECT CAST(jt.id AS DECIMAL(65,30)), JSON_UNQUOTE(jt.label), CAST(jt.post_id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', label JSON PATH '$.label', post_id JSON PATH '$.post_id')) jt", rt.JSONRows(rows, func(w *rt.JSONRow, r *CreateTagsRecord) { w.OptInt("id", r.Id); w.OptInt("post_id", r.Post_id); w.OptText("label", r.Label) }))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RemoveTags(ctx context.Context, ids []int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "DELETE FROM conf_tags WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt)", ids)
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func CreateDoc(ctx context.Context, docId *string, title *string) (CreateDocRow, error) {
	row, err := rt.QueryOne(ctx, &rt.Options{Write: true}, "INSERT INTO conf_docs (doc_id, title) VALUES (?, ?) RETURNING doc_id, title /*scp:pk=doc_id;ai=*/", columnsCreateDoc_n0, docId, title)
	if err != nil {
		return CreateDocRow{}, opFailed("n0", "fail", err)
	}
	item := CreateDocRow{}
	if item.Doc_id, err = row.OptText(0, "CreateDocRow", "doc_id"); err != nil {
		return CreateDocRow{}, err
	}
	if item.Title, err = row.OptText(1, "CreateDocRow", "title"); err != nil {
		return CreateDocRow{}, err
	}
	return item, nil
}

func CreateLine(ctx context.Context, orderId *int64, lineNo *int64, sku *string) (CreateLineRow, error) {
	row, err := rt.QueryOne(ctx, &rt.Options{Write: true}, "INSERT INTO conf_lines (line_no, order_id, sku) VALUES (?, ?, ?) RETURNING order_id, line_no, sku /*scp:pk=order_id,line_no;ai=*/", columnsCreateLine_n0, lineNo, orderId, sku)
	if err != nil {
		return CreateLineRow{}, opFailed("n0", "fail", err)
	}
	item := CreateLineRow{}
	if item.Line_no, err = row.OptInt(1, "CreateLineRow", "line_no"); err != nil {
		return CreateLineRow{}, err
	}
	if item.Order_id, err = row.OptInt(0, "CreateLineRow", "order_id"); err != nil {
		return CreateLineRow{}, err
	}
	if item.Sku, err = row.OptText(2, "CreateLineRow", "sku"); err != nil {
		return CreateLineRow{}, err
	}
	return item, nil
}

func CreateTagsReturning(ctx context.Context, rows []CreateTagsReturningRecord) ([]CreateTagsReturningRow, error) {
	result := []CreateTagsReturningRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Write: true}, "INSERT INTO conf_tags (id, label, post_id) SELECT CAST(jt.id AS DECIMAL(65,30)), JSON_UNQUOTE(jt.label), CAST(jt.post_id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(id JSON PATH '$.id', label JSON PATH '$.label', post_id JSON PATH '$.post_id')) jt RETURNING id, label /*scp:pk=id;ai=*/", columnsCreateTagsReturning_n0, rt.JSONRows(rows, func(w *rt.JSONRow, r *CreateTagsReturningRecord) { w.OptInt("id", r.Id); w.OptInt("post_id", r.Post_id); w.OptText("label", r.Label) })) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := CreateTagsReturningRow{}
		if item.Id, err = row.OptInt(0, "CreateTagsReturningRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Label, err = row.OptText(1, "CreateTagsReturningRow", "label"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func RelabelTagsReturning(ctx context.Context, rows []RelabelTagsReturningRecord) ([]RelabelTagsReturningRow, error) {
	result := []RelabelTagsReturningRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Write: true}, "UPDATE conf_tags AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', label JSON PATH '$.label')) AS v ON u.id = v.id SET u.label = JSON_UNQUOTE(v.label) RETURNING id, label /*scp:pk=id;ai=*/", columnsRelabelTagsReturning_n0, rt.JSONRows(rows, func(w *rt.JSONRow, r *RelabelTagsReturningRecord) { w.OptInt("id", r.Id); w.OptText("label", r.Label) })) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := RelabelTagsReturningRow{}
		if item.Id, err = row.OptInt(0, "RelabelTagsReturningRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Label, err = row.OptText(1, "RelabelTagsReturningRow", "label"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func RemoveTagsReturning(ctx context.Context, ids []int64) ([]RemoveTagsReturningRow, error) {
	result := []RemoveTagsReturningRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, &rt.Options{Write: true}, "DELETE FROM conf_tags WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) RETURNING id, label /*scp:pk=id;ai=*/", columnsRemoveTagsReturning_n0, ids) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := RemoveTagsReturningRow{}
		if item.Id, err = row.OptInt(0, "RemoveTagsReturningRow", "id"); err != nil {
			mismatch = err
			continue
		}
		if item.Label, err = row.OptText(1, "RemoveTagsReturningRow", "label"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func RenameNote(ctx context.Context, body *string, id int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE conf_notes SET body = ? WHERE id = ? AND (archived = ?)", body, id, int64(0))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RemoveNote(ctx context.Context, id int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "DELETE FROM conf_notes WHERE id = ? AND (archived = ?)", id, int64(0))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RemoveNotes(ctx context.Context, ids []int64) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "DELETE FROM conf_notes WHERE id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,30) PATH '$')) jt) AND (archived = ?)", ids, int64(0))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func RenameNotes(ctx context.Context, rows []RenameNotesRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE conf_notes AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', body JSON PATH '$.body')) AS v ON u.id = v.id SET u.body = JSON_UNQUOTE(v.body) WHERE (u.archived = ?)", rt.JSONRows(rows, func(w *rt.JSONRow, r *RenameNotesRecord) { w.OptInt("id", r.Id); w.OptText("body", r.Body) }), int64(0))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func CreateStamps(ctx context.Context, rows []CreateStampsRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "INSERT INTO conf_stamps (at, id) SELECT JSON_UNQUOTE(jt.at), CAST(jt.id AS DECIMAL(65,30)) FROM JSON_TABLE(?, '$[*]' COLUMNS(at JSON PATH '$.at', id JSON PATH '$.id')) jt", rt.JSONRows(rows, func(w *rt.JSONRow, r *CreateStampsRecord) { w.OptInt("id", r.Id); w.OptText("at", r.At) }))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func MoveStamps(ctx context.Context, rows []MoveStampsRecord) (WriteSummary, error) {
	row, err := rt.Exec(ctx, nil, "UPDATE conf_stamps AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', at JSON PATH '$.at')) AS v ON u.id = v.id SET u.at = JSON_UNQUOTE(v.at)", rt.JSONRows(rows, func(w *rt.JSONRow, r *MoveStampsRecord) { w.OptInt("id", r.Id); w.OptText("at", r.At) }))
	if err != nil {
		return WriteSummary{}, opFailed("n0", "fail", err)
	}
	return WriteSummary{Changes: row.Changes, LastInsertRowid: row.LastInsertRowid}, nil
}

func StampsAt(ctx context.Context, at string) ([]StampsAtRow, error) {
	result := []StampsAtRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id FROM conf_stamps WHERE at = ? ORDER BY id ASC", columnsStampsAt_n0, at) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := StampsAtRow{}
		if item.Id, err = row.OptInt(0, "StampsAtRow", "id"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}

func StampsIn(ctx context.Context, times []string) ([]StampsInRow, error) {
	result := []StampsInRow{}
	var mismatch error
	for row, err := range rt.Query(ctx, nil, "SELECT id FROM conf_stamps WHERE at IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(?, '$[*]' COLUMNS(v JSON PATH '$')) jt) ORDER BY id ASC", columnsStampsIn_n0, times) {
		if err != nil {
			return nil, opFailed("n0", "fail", err)
		}
		if mismatch != nil {
			// Keep reading because a statement failure or an exceeded limit takes precedence over a type mismatch.
			continue
		}
		item := StampsInRow{}
		if item.Id, err = row.OptInt(0, "StampsInRow", "id"); err != nil {
			mismatch = err
			continue
		}
		result = append(result, item)
	}
	if mismatch != nil {
		return nil, mismatch
	}
	return result, nil
}
