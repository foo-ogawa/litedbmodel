package litedbmodel_runtime

import (
	"context"
	"fmt"
	"strings"
	"testing"
)

// A value that is not of its type fails with the type.
// @verifies SEC-4
func TestAConversionFailureNamesTheType(t *testing.T) {
	const value = "MARK-7391"
	_, array := pgArray("{\""+value, "text")
	_, date := DateText(context.Background(), value, "utcDate")
	for want, err := range map[string]error{"expected text array, got a string of another form": array, "expected ISO 8601 text, got a string of another form": date} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("got %v, want %q", err, want)
		}
		if shown := fmt.Sprintf("%+v %#v", err, err); strings.Contains(shown, "MARK") {
			t.Errorf("the failure shows the value: %s", shown)
		}
	}
}
