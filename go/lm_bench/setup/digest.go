package setup

import (
	"context"
	"database/sql"
	"fmt"
	"hash/crc32"
	"reflect"
	"slices"
	"strconv"
	"strings"
)

// digestColumns is every column a read of the bench returns, in the order a row is written into its digest.
// @implements BENCH-1
var digestColumns = []string{"tenantid", "id", "commentid", "postid", "userid", "email", "name", "title", "content", "published", "authorid", "body", "createdat"}

// Digest is the CRC-32 of what a read returned: a line for each row (`name=value`, tab-separated, `\N` for a NULL), followed by
// those of its relations. Each list is sorted, for a read may leave the order of equal rows to the database. Every cell of every
// language prints it in its proof line, so run-cells.sh sees that all returned the same values, each under its parent. levels is how
// many relations, one in another, the read has.
// @implements BENCH-1
func Digest(result any, levels int) string {
	return fmt.Sprintf("%08x", crc32.ChecksumIEEE([]byte(digestRows(reflect.ValueOf(result), levels))))
}

// @implements BENCH-1
func digestRows(v reflect.Value, levels int) string {
	switch v.Kind() {
	case reflect.Invalid:
		return ""
	case reflect.Pointer, reflect.Interface:
		return digestRows(v.Elem(), levels)
	case reflect.Slice:
		rows := make([]string, v.Len())
		for i := range rows {
			rows[i] = digestRows(v.Index(i), levels)
		}
		slices.Sort(rows)
		return strings.Join(rows, "")
	}
	fields := map[string]reflect.Value{}
	fieldsOf(v, fields)
	var cells []string
	for _, name := range digestColumns {
		if f, ok := fields[name]; ok {
			cells = append(cells, name+"="+digestCell(f))
		}
	}
	line := strings.Join(cells, "\t") + "\n"
	if levels > 0 {
		for _, name := range []string{"Posts", "Comments"} {
			line += digestRows(relationOf(v, fields, name), levels-1)
		}
	}
	return line
}

// relationOf is the rows of a relation: a field of the hand-written cell, a method of a generated row.
// @implements BENCH-1
func relationOf(v reflect.Value, fields map[string]reflect.Value, name string) reflect.Value {
	if f, ok := fields[strings.ToLower(name)]; ok || !v.CanAddr() {
		return f
	}
	method := v.Addr().MethodByName(name)
	if !method.IsValid() {
		return reflect.Value{}
	}
	out := method.Call([]reflect.Value{reflect.ValueOf(context.Background())})
	if err, _ := out[1].Interface().(error); err != nil {
		panic(err)
	}
	return out[0]
}

// fieldsOf puts the fields of a struct, and of those embedded in it, under their names without case and underscores.
// @implements BENCH-1
func fieldsOf(v reflect.Value, into map[string]reflect.Value) {
	for i := range v.NumField() {
		if f := v.Type().Field(i); f.Anonymous {
			fieldsOf(v.Field(i), into)
		} else {
			into[strings.ToLower(strings.ReplaceAll(f.Name, "_", ""))] = v.Field(i)
		}
	}
}

// @implements BENCH-1
func digestCell(v reflect.Value) string {
	switch v.Kind() {
	case reflect.Pointer:
		if v.IsNil() {
			return `\N`
		}
		return digestCell(v.Elem())
	case reflect.Int64:
		return strconv.FormatInt(v.Int(), 10)
	case reflect.String:
		return v.String()
	}
	panic("a cell as " + v.Type().String())
}

// WrittenDigest is the CRC-32 of what a write left in the database: the lines of Doc.Written, sorted.
// @implements BENCH-1
func WrittenDigest(db *sql.DB, doc Doc) string {
	rows, err := db.Query(doc.Written)
	if err != nil {
		panic(err)
	}
	defer rows.Close()
	var lines []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			panic(err)
		}
		lines = append(lines, line+"\n")
	}
	if err := rows.Err(); err != nil {
		panic(err)
	}
	slices.Sort(lines)
	return fmt.Sprintf("%08x", crc32.ChecksumIEEE([]byte(strings.Join(lines, ""))))
}
