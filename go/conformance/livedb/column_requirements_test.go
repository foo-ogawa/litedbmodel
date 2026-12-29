// What a read gives with every condition left out, and of a NULL, on each database, with the module generated for it.
package main

import (
	"context"
	"encoding/json"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"

	rt "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"

	my "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/mysql"
	pg "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/postgres"
	lite "github.com/foo-ogawa/litedbmodel/go/v2/conformance/gen/sqlite"
)

// feedRow is a row of optionalOnlyFeed.
type feedRow struct {
	id     int64
	status *string
}

// subtitleRow is a post of a user, by a model that declares subtitle, a column the table does not have.
type subtitleRow struct {
	id              int64
	title, subtitle *string
}

func subtitleRows[U, P any](ctx context.Context, users []U, err error, posts func(*U, context.Context) ([]P, error), row func(P) subtitleRow) ([]subtitleRow, error) {
	all := []subtitleRow{}
	for i := range users {
		of, err := posts(&users[i], ctx)
		if err != nil {
			return nil, err
		}
		for _, post := range of {
			all = append(all, row(post))
		}
	}
	return all, err
}

// columnModule is the generated functions the scenarios call: every condition of feed is left out where it is nil.
type columnModule struct {
	feed    func(ctx context.Context, author *int64) ([]feedRow, error)
	namesOf func(ctx context.Context, id int64) error
	name    func(ctx context.Context) (*string, error)
	// bounds gives the number of the messages from a time on, and the time of the first one.
	bounds func(ctx context.Context, since int64) (int64, *int64, error)
	papers paperModule
	// subtitles gives the posts of every user.
	subtitles func(ctx context.Context) ([]subtitleRow, error)
}

// paperModule writes documents, and gives the text of each row that is read, which is nil for a row without one.
type paperModule struct {
	// keep writes doc alone, all of docs in a batch, and changed to a row that is there. A nil document is none.
	keep func(ctx context.Context, id int64, doc *paperDoc, docs map[int64]*paperDoc, changedId int64, changed *paperDoc) (map[int64]*string, error)
	text func(ctx context.Context, id int64, text string) (map[int64]*string, error)
}

// paperDoc is a document as an application holds it: a field with no value is not in the document, and mark is null there.
type paperDoc struct {
	Title string `json:"title"`
	Part  struct {
		Name  string    `json:"name"`
		Notes paperNote `json:"notes"`
		Sizes []float64 `json:"sizes"`
	} `json:"part"`
	Notes  paperNote `json:"notes"`
	Tags   []string  `json:"tags"`
	Size   float64   `json:"size"`
	Serial string    `json:"serial"`
	Shown  bool      `json:"shown"`
	Closed bool      `json:"closed"`
	Mark   *string   `json:"mark"`
}

type paperNote struct {
	Body *string `json:"body,omitempty"`
}

// docTexts is the text of the document of each row.
func docTexts[T any](rows []T, err error, row func(T) (int64, *string)) (map[int64]*string, error) {
	all := map[int64]*string{}
	for _, r := range rows {
		id, doc := row(r)
		all[id] = doc
	}
	return all, err
}

func feedRows[T any](rows []T, err error, row func(T) feedRow) ([]feedRow, error) {
	all := []feedRow{}
	for _, r := range rows {
		all = append(all, row(r))
	}
	return all, err
}

var sqlitePapers = func() paperModule {
	paper := func(d *paperDoc) *lite.Paper {
		if d == nil {
			return nil
		}
		part := lite.PaperPart{Name: d.Part.Name, Notes: lite.PaperNotes(d.Part.Notes), Sizes: d.Part.Sizes}
		return &lite.Paper{Title: d.Title, Part: part, Notes: lite.PaperNotes(d.Notes), Tags: d.Tags, Size: d.Size, Serial: d.Serial, Shown: d.Shown, Closed: d.Closed, Mark: d.Mark}
	}
	row := func(r lite.ConfPaper) (int64, *string) { return r.Id, r.Doc }
	return paperModule{
		keep: func(ctx context.Context, id int64, doc *paperDoc, docs map[int64]*paperDoc, changedId int64, changed *paperDoc) (map[int64]*string, error) {
			rows := []lite.PaperRow{}
			for id, doc := range docs {
				rows = append(rows, lite.PaperRow{Id: id, Doc: paper(doc)})
			}
			read, err := lite.KeepPapers(ctx, id, paper(doc), rows, changedId, paper(changed))
			return docTexts(read, err, row)
		},
		text: func(ctx context.Context, id int64, text string) (map[int64]*string, error) {
			read, err := lite.KeepPaperText(ctx, id, text)
			return docTexts(read, err, row)
		},
	}
}()

var postgresPapers = func() paperModule {
	paper := func(d *paperDoc) *pg.Paper {
		if d == nil {
			return nil
		}
		part := pg.PaperPart{Name: d.Part.Name, Notes: pg.PaperNotes(d.Part.Notes), Sizes: d.Part.Sizes}
		return &pg.Paper{Title: d.Title, Part: part, Notes: pg.PaperNotes(d.Notes), Tags: d.Tags, Size: d.Size, Serial: d.Serial, Shown: d.Shown, Closed: d.Closed, Mark: d.Mark}
	}
	row := func(r pg.ConfPaper) (int64, *string) { return r.Id, r.Doc }
	return paperModule{
		keep: func(ctx context.Context, id int64, doc *paperDoc, docs map[int64]*paperDoc, changedId int64, changed *paperDoc) (map[int64]*string, error) {
			rows := []pg.PaperRow{}
			for id, doc := range docs {
				rows = append(rows, pg.PaperRow{Id: id, Doc: paper(doc)})
			}
			read, err := pg.KeepPapers(ctx, id, paper(doc), rows, changedId, paper(changed))
			return docTexts(read, err, row)
		},
		text: func(ctx context.Context, id int64, text string) (map[int64]*string, error) {
			read, err := pg.KeepPaperText(ctx, id, text)
			return docTexts(read, err, row)
		},
	}
}()

var mysqlPapers = func() paperModule {
	paper := func(d *paperDoc) *my.Paper {
		if d == nil {
			return nil
		}
		part := my.PaperPart{Name: d.Part.Name, Notes: my.PaperNotes(d.Part.Notes), Sizes: d.Part.Sizes}
		return &my.Paper{Title: d.Title, Part: part, Notes: my.PaperNotes(d.Notes), Tags: d.Tags, Size: d.Size, Serial: d.Serial, Shown: d.Shown, Closed: d.Closed, Mark: d.Mark}
	}
	row := func(r my.ConfPaper) (int64, *string) { return r.Id, r.Doc }
	return paperModule{
		keep: func(ctx context.Context, id int64, doc *paperDoc, docs map[int64]*paperDoc, changedId int64, changed *paperDoc) (map[int64]*string, error) {
			rows := []my.PaperRow{}
			for id, doc := range docs {
				rows = append(rows, my.PaperRow{Id: id, Doc: paper(doc)})
			}
			read, err := my.KeepPapers(ctx, id, paper(doc), rows, changedId, paper(changed))
			return docTexts(read, err, row)
		},
		text: func(ctx context.Context, id int64, text string) (map[int64]*string, error) {
			read, err := my.KeepPaperText(ctx, id, text)
			return docTexts(read, err, row)
		},
	}
}()

var columnModules = map[string]columnModule{
	"sqlite": {
		feed: func(ctx context.Context, author *int64) ([]feedRow, error) {
			rows, err := lite.OptionalOnlyFeed(ctx, author, nil)
			return feedRows(rows, err, func(r lite.OptionalOnlyFeedConfPost) feedRow { return feedRow{r.Id, r.Status} })
		},
		namesOf: func(ctx context.Context, id int64) error { return failureOf(lite.NamesOf(ctx, id)) },
		name: func(ctx context.Context) (*string, error) {
			user, err := lite.UserWithPosts(ctx, 1)
			if err != nil {
				return nil, err
			}
			return user.Name, nil
		},
		bounds: func(ctx context.Context, since int64) (int64, *int64, error) {
			rows, err := lite.MessageBounds(ctx, since)
			if err != nil || len(rows) != 1 {
				return -1, nil, err
			}
			return rows[0].N, rows[0].First_at, nil
		},
		papers: sqlitePapers,
		subtitles: func(ctx context.Context) ([]subtitleRow, error) {
			users, err := lite.UsersWithModelSubtitle(ctx)
			return subtitleRows(ctx, users, err, (*lite.ConfUser).ModelSubtitlePosts, func(p lite.ConfModelSubtitle) subtitleRow {
				return subtitleRow{p.Id, p.Title, p.Subtitle}
			})
		},
	},
	"postgres": {
		feed: func(ctx context.Context, author *int64) ([]feedRow, error) {
			rows, err := pg.OptionalOnlyFeed(ctx, author, nil)
			return feedRows(rows, err, func(r pg.OptionalOnlyFeedConfPost) feedRow { return feedRow{r.Id, r.Status} })
		},
		namesOf: func(ctx context.Context, id int64) error { return failureOf(pg.NamesOf(ctx, id)) },
		name: func(ctx context.Context) (*string, error) {
			user, err := pg.UserWithPosts(ctx, 1)
			if err != nil {
				return nil, err
			}
			return user.Name, nil
		},
		bounds: func(ctx context.Context, since int64) (int64, *int64, error) {
			rows, err := pg.MessageBounds(ctx, since)
			if err != nil || len(rows) != 1 {
				return -1, nil, err
			}
			return rows[0].N, rows[0].First_at, nil
		},
		papers: postgresPapers,
		subtitles: func(ctx context.Context) ([]subtitleRow, error) {
			users, err := pg.UsersWithModelSubtitle(ctx)
			return subtitleRows(ctx, users, err, (*pg.ConfUser).ModelSubtitlePosts, func(p pg.ConfModelSubtitle) subtitleRow {
				return subtitleRow{p.Id, p.Title, p.Subtitle}
			})
		},
	},
	"mysql": {
		feed: func(ctx context.Context, author *int64) ([]feedRow, error) {
			rows, err := my.OptionalOnlyFeed(ctx, author, nil)
			return feedRows(rows, err, func(r my.OptionalOnlyFeedConfPost) feedRow { return feedRow{r.Id, r.Status} })
		},
		namesOf: func(ctx context.Context, id int64) error { return failureOf(my.NamesOf(ctx, id)) },
		name: func(ctx context.Context) (*string, error) {
			user, err := my.UserWithPosts(ctx, 1)
			if err != nil {
				return nil, err
			}
			return user.Name, nil
		},
		bounds: func(ctx context.Context, since int64) (int64, *int64, error) {
			rows, err := my.MessageBounds(ctx, since)
			if err != nil || len(rows) != 1 {
				return -1, nil, err
			}
			return rows[0].N, rows[0].First_at, nil
		},
		papers: mysqlPapers,
		subtitles: func(ctx context.Context) ([]subtitleRow, error) {
			users, err := my.UsersWithModelSubtitle(ctx)
			return subtitleRows(ctx, users, err, (*my.ConfUser).ModelSubtitlePosts, func(p my.ConfModelSubtitle) subtitleRow {
				return subtitleRow{p.Id, p.Title, p.Subtitle}
			})
		},
	},
}

// @verifies FR-013-02
func TestAReadWithEveryConditionLeftOutHasNoWhereAndGivesAllTheRows(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		sent, bound, ids := []string{}, 0, []string{}
		inRequest(t, ctx, func(ctx context.Context) error {
			return failureOf(rt.WithMiddlewareScope(ctx, func(ctx context.Context) (struct{}, error) {
				rt.RegisterMiddleware(ctx, rt.NewMiddleware(rt.MiddlewareConfig{Execute: func(_ any, next rt.ExecNext, sql string, args []any) (any, error) {
					sent, bound = append(sent, sql), bound+len(args)
					return next(sql, args)
				}}).Descriptor())
				rows, err := columnModules[db.kind].feed(ctx, nil)
				for _, row := range rows {
					ids = append(ids, strconv.FormatInt(row.id, 10))
				}
				return struct{}{}, err
			}))
		})
		if len(sent) != 1 || bound != 0 || strings.Contains(strings.ToUpper(sent[0]), "WHERE") {
			t.Errorf("sent %q with %d values", sent, bound)
		}
		if every := db.see(t, "SELECT id FROM conf_posts ORDER BY id"); len(every) != 3 || !reflect.DeepEqual(ids, every) {
			t.Errorf("read %v, the table has %v", ids, every)
		}
	})
}

// @verifies FR-019-02
func TestTheFailureOfANullInAColumnThatHoldsNoneNamesTheColumn(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		if rows := db.see(t, "SELECT id FROM conf_names WHERE id = 2 AND name IS NULL"); len(rows) != 1 {
			t.Fatalf("the table has no NULL: %v", rows)
		}
		var failure error
		inRequest(t, ctx, func(ctx context.Context) error {
			failure = columnModules[db.kind].namesOf(ctx, 2)
			return nil
		})
		if failure == nil || !regexp.MustCompile(`\bname\b`).MatchString(failure.Error()) {
			t.Errorf("the failure is %v", failure)
		}
	})
}

// @verifies FR-019-03
func TestANullInAColumnThatCanHoldOneIsTheNullOfTheLanguage(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		ownExec(t, db.outside, "UPDATE conf_users SET name = NULL WHERE id = 1", "UPDATE conf_posts SET status = NULL WHERE id = 10")
		inRequest(t, ctx, func(ctx context.Context) error {
			name, err := columnModules[db.kind].name(ctx)
			if err != nil {
				return err
			}
			if name != nil {
				t.Errorf("the name is %q", *name)
			}
			author := int64(1)
			rows, err := columnModules[db.kind].feed(ctx, &author)
			if err != nil {
				return err
			}
			if len(rows) != 2 || rows[0].status != nil || rows[1].status == nil || *rows[1].status != "draft" {
				t.Errorf("the rows are %+v", rows)
			}
			if n, first, err := columnModules[db.kind].bounds(ctx, 1e15); err != nil || n != 0 || first != nil {
				t.Errorf("no message has the bounds %d, %v, %v", n, first, err)
			}
			return nil
		})
	})
}

// @verifies GEN-14-02
func TestAColumnTheTableDoesNotHaveIsTheNullOfTheLanguageInARowOfARelation(t *testing.T) {
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		inRequest(t, ctx, func(ctx context.Context) error {
			rows, err := columnModules[db.kind].subtitles(ctx)
			if err != nil {
				return err
			}
			ids, titles := []int64{}, []string{}
			for _, row := range rows {
				if row.subtitle != nil {
					t.Errorf("the subtitle of %d is %q", row.id, *row.subtitle)
				}
				if row.title != nil {
					ids, titles = append(ids, row.id), append(titles, *row.title)
				}
			}
			if want := db.see(t, "SELECT title FROM conf_posts ORDER BY id"); !reflect.DeepEqual(ids, []int64{10, 11, 12}) || !reflect.DeepEqual(titles, want) {
				t.Errorf("the posts are %v with the titles %q, and the table has %q", ids, titles, want)
			}
			return nil
		})
	})
}

// @verifies FR-011-02
func TestADocumentIsReadAsItWasWrittenAndANullInOneIsNoNullOfTheColumn(t *testing.T) {
	parsed := func(t *testing.T, text string) any {
		t.Helper()
		var v any
		numbers := json.NewDecoder(strings.NewReader(text))
		numbers.UseNumber()
		if err := numbers.Decode(&v); err != nil {
			t.Fatalf("%s: %v", text, err)
		}
		return v
	}
	onOwnDatabases(t, everyDatabase, func(t *testing.T, ctx context.Context, db ownDatabase) {
		if db.kind == "postgres" { // the type a JSON column has there; the table of the corpus is JSON
			ownExec(t, db.outside, "ALTER TABLE conf_papers ALTER COLUMN doc TYPE JSONB")
		}
		doc := paperDoc{Title: "水 \"a\\b\" 'c'\n🌱", Tags: []string{}, Size: 1234.5678, Serial: "9007199254740993", Shown: true}
		doc.Part.Sizes = []float64{0.1, -2.5}
		other, body, mark := doc, "b", "m"
		other.Notes.Body, other.Tags, other.Mark = &body, []string{"", "水"}, &mark
		text := func(d paperDoc) string {
			all, err := json.Marshal(d)
			if err != nil {
				t.Fatal(err)
			}
			return string(all)
		}
		texts := map[int64]string{7: text(doc), 8: "{}", 9: "[]", 10: "null", 11: `[{"a": [1, null, "null"]}, 9007199254740993]`}
		read := map[int64]*string{}
		inRequest(t, ctx, func(ctx context.Context) error {
			return rt.DBModel.Transaction(ctx, func(ctx context.Context) error {
				keep := columnModules[db.kind].papers
				if _, err := keep.keep(ctx, 1, &doc, map[int64]*paperDoc{2: &doc, 3: nil, 4: &doc, 5: nil}, 4, &other); err != nil {
					return err
				}
				var err error
				if read, err = keep.keep(ctx, 6, nil, nil, 5, &doc); err != nil {
					return err
				}
				for id, text := range texts {
					row, err := keep.text(ctx, id, text)
					if err != nil {
						return err
					}
					read[id] = row[id]
				}
				return nil
			})
		})
		texts[1], texts[2], texts[4], texts[5] = text(doc), text(doc), text(other), text(doc)
		for id, want := range texts {
			if got := read[id]; got == nil || !reflect.DeepEqual(parsed(t, *got), parsed(t, want)) {
				t.Errorf("the document %d is read as %s, and was written as %s", id, shownText(got), want)
			}
		}
		if len(read) != 11 || read[3] != nil || read[6] != nil {
			t.Errorf("read %d rows, and those without a document as %s and %s", len(read), shownText(read[3]), shownText(read[6]))
		}
		if none := db.see(t, "SELECT id FROM conf_papers WHERE doc IS NULL ORDER BY id"); !reflect.DeepEqual(none, []string{"3", "6"}) {
			t.Errorf("the column is NULL in the rows %v", none)
		}
	})
}

func shownText(text *string) string {
	if text == nil {
		return "nil"
	}
	return *text
}
