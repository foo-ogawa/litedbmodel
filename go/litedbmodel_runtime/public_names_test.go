// The public names of the Go runtime are the exported names of the two packages generated code imports, and the API
// reference (docs/api/go) lists them. Nothing else of the runtime can be imported.
package litedbmodel_runtime_test

import (
	"go/importer"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

// @implements API-1
const runtimeModule = "github.com/foo-ogawa/litedbmodel/go/v2"

// documentedGoNames are the names the API reference lists: the pages its index links, and the types and variables the
// index writes in full.
// @implements API-1
func documentedGoNames(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile("../../docs/api/go/README.md")
	if err != nil {
		t.Fatal(err)
	}
	index := string(data)
	names := map[string]bool{}
	for _, m := range regexp.MustCompile(`\]\((?:classes|interfaces|functions)/(\w+)\.md\)`).FindAllStringSubmatch(index, -1) {
		names[m[1]] = true
	}
	written := index[strings.Index(index, "\n## Type Aliases"):]
	for _, m := range regexp.MustCompile(`(?m)^### (\w+)$`).FindAllStringSubmatch(written, -1) {
		names[m[1]] = true
	}
	return sorted(names)
}

// @implements API-1
func sorted(set map[string]bool) []string {
	names := make([]string, 0, len(set))
	for name := range set {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// exportedGoNames are the names another module can write after the import of a package, as the type checker reads them.
// @implements API-1
func exportedGoNames(t *testing.T) []string {
	t.Helper()
	load := importer.ForCompiler(token.NewFileSet(), "source", nil)
	names := map[string]bool{}
	for _, path := range []string{"/litedbmodel_runtime", "/litedbmodel_runtime/wire"} {
		pkg, err := load.Import(runtimeModule + path)
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range pkg.Scope().Names() {
			if token.IsExported(name) {
				names[name] = true
			}
		}
	}
	return sorted(names)
}

// @verifies API-1-01
func TestTheExportedNamesAreTheOnesTheAPIReferenceLists(t *testing.T) {
	exported, listed := exportedGoNames(t), documentedGoNames(t)
	var unlisted, missing []string
	for _, name := range exported {
		if !slices.Contains(listed, name) {
			unlisted = append(unlisted, name)
		}
	}
	for _, name := range listed {
		if !slices.Contains(exported, name) {
			missing = append(missing, name)
		}
	}
	if len(unlisted) != 0 || len(missing) != 0 {
		t.Fatalf("exported and not listed: %v; listed and not exported: %v", unlisted, missing)
	}
}

// @verifies API-1, CONF-3-1
func TestTheNamesAnApplicationWritesArePublic(t *testing.T) {
	exported := exportedGoNames(t)
	for _, name := range []string{
		"DBModel", "Middleware", "TransactionOptions", "Logger", "NewMiddleware", "RawExecute", "RawQuery",
		"SqlFailure", "LimitExceededError", "SqlOutsideScopeError", "ExecutionContext", "LogReceiver",
		// the types of the configuration, the drivers and the pool factories
		"DBConfig", "DBConfigOptions", "ConnectionConfig", "ConnectionSetup", "RoutingConfig", "PoolFactory",
		"PgPoolFactory", "MysqlPoolFactory", "OpenPostgres", "OpenMysql", "OpenSqlite",
	} {
		if !slices.Contains(exported, name) {
			t.Errorf("%s is not public", name)
		}
	}
	if _, ok := reflect.TypeOf(litedbmodel_runtime.DBModel).MethodByName("Transaction"); !ok {
		t.Error("DBModel has no transaction function")
	}
	// The entry points of the leaves below `RawExecute` and `RawQuery`, which an application does not use.
	for _, name := range []string{"Execute", "Run", "RunGuarded", "WithTransaction", "ContextForDB"} {
		if slices.Contains(exported, name) {
			t.Errorf("%s is public", name)
		}
	}
}

// What generated code alone uses is in the packages it imports: they are the only packages of the runtime.
// @verifies API-1
func TestGeneratedCodeImportsOnlyThePublicPackages(t *testing.T) {
	public := []string{runtimeModule + "/litedbmodel_runtime", runtimeModule + "/litedbmodel_runtime/wire"}
	files, err := filepath.Glob("../conformance/gen/*/behaviors.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("no generated code: %v", err)
	}
	for _, file := range files {
		parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, spec := range parsed.Imports {
			path, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				t.Fatal(err)
			}
			if own := runtimeModule + strings.TrimPrefix(filepath.ToSlash(filepath.Dir(file)), "..") + "/models"; strings.HasPrefix(path, runtimeModule) && !slices.Contains(append(public, own), path) {
				t.Errorf("%s imports %s", file, path)
			}
		}
	}
	var packages []string
	err = filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() && path == "internal" {
			return fs.SkipDir // no other module can import it
		}
		if err == nil && entry.IsDir() {
			packages = append(packages, path)
		}
		return err
	})
	if err != nil || !slices.Equal(packages, []string{".", "wire"}) {
		t.Fatalf("the packages of the runtime: %v (%v)", packages, err)
	}
}

// A user's module outside this one, holding the generated code of its models and declarations typed by the public
// names, builds against this module as a dependency.
// @verifies API-1-02
func TestAModelOfTheUserCompilesAgainstTheModule(t *testing.T) {
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	read := func(path string) string {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	app := t.TempDir()
	write := func(path, text string) {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(app, path)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(app, path), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// The user's go.mod: the requirements of this module's own, and the module itself from this tree.
	manifest := strings.Replace(read(filepath.Join(root, "go.mod")), "module "+runtimeModule, "module example.com/app", 1)
	manifest = regexp.MustCompile(`(?m)^retract .*$`).ReplaceAllString(manifest, "") // of the versions of this module
	write("go.mod", manifest+"\nrequire "+runtimeModule+" v2.0.0\n\nreplace "+runtimeModule+" => "+strconv.Quote(root)+"\n")
	write("go.sum", read(filepath.Join(root, "go.sum")))
	gen := filepath.Join(root, "conformance/gen/sqlite")
	for _, file := range []string{"behaviors.go", "behaviors_rows.go", "models/models.go"} {
		write("models/"+file, strings.ReplaceAll(read(filepath.Join(gen, file)), strconv.Quote(runtimeModule+"/conformance/gen/sqlite/models"), strconv.Quote("example.com/app/models/models")))
	}
	write("app.go", `package app

import (
	"context"

	models "example.com/app/models"
	db "github.com/foo-ogawa/litedbmodel/go/v2/litedbmodel_runtime"
)

var (
	Config  = db.DBConfig{Driver: "sqlite", Database: ":memory:"}
	Options db.TransactionOptions
	Failure *db.SqlFailure
	Limit   *db.LimitExceededError
	Log     db.LogReceiver
	Logged  = db.Logger(db.LoggerOptions{})
)

func Posts(ctx context.Context, author int64) (posts []models.ConfPost, tags []models.ConfTag, err error) {
	if err = db.DBModel.SetConfig(Config, db.DBConfigOptions{Logger: Log}); err != nil {
		return nil, nil, err
	}
	err = db.Middleware.Run(ctx, func(ctx context.Context) error {
		return db.DBModel.Transaction(ctx, func(ctx context.Context) error {
			posts, err = models.Posts(ctx, author)
			for i := range posts {
				if tags, err = posts[i].Tags(ctx); err != nil {
					return err
				}
			}
			return err
		}, Options)
	})
	return posts, tags, err
}
`)
	build := exec.Command("go", "build", "./...")
	build.Dir = app
	build.Env = append(os.Environ(), "GOFLAGS=-mod=mod -buildvcs=false", "GOPROXY=off", "GOWORK=off")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
