package conformance

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A call of a generated function with an argument of another type does not compile.
// @verifies FR-023-02
func TestACallWithAnotherTypeDoesNotCompile_postgres(t *testing.T) {
	refuses(t, "_, _ = Page(context.Background(), \"1\", 0)", "cannot use \"1\"")
}

// The type of a column declared without `?` holds no null.
// @verifies FR-019-01
func TestANullInAColumnThatHoldsNoneDoesNotCompile_postgres(t *testing.T) {
	refuses(t, "rows, _ := NamesOf(context.Background(), 1); rows[0].Name = nil", "cannot use nil as string value")
}

// refuses asks that the package does not compile with a function of this body in it.
func refuses(t *testing.T, body, message string) {
	t.Helper()
	here, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	wrong := filepath.Join(dir, "wrong.go")
	source := "package conformance\n\nimport \"context\"\n\nfunc wrong() { " + body + " }\n"
	if err := os.WriteFile(wrong, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	overlay, err := json.Marshal(map[string]map[string]string{"Replace": {filepath.Join(here, "zz_wrong.go"): wrong}})
	if err != nil {
		t.Fatal(err)
	}
	overlayFile := filepath.Join(dir, "overlay.json")
	if err := os.WriteFile(overlayFile, overlay, 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("go", "build", "-overlay", overlayFile, ".").CombinedOutput()
	if err == nil || !strings.Contains(string(out), message) {
		t.Fatalf("it compiled, or failed otherwise: %v\n%s", err, out)
	}
}
