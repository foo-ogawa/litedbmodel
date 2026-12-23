package litedbmodel_runtime

import "strconv"

// JSONRow writes the fields of one record of a batch write: one call per column, in the order they are to appear. The
// Opt functions write NULL for nil.
type JSONRow struct {
	b     []byte
	first bool
}

// JSONRows is the records of a batch write as the one JSON text the statement expands. write is called once per
// record, in order, and writes its fields.
func JSONRows[T any](records []T, write func(w *JSONRow, record *T)) string {
	w := JSONRow{b: []byte{'['}}
	for i := range records {
		if i > 0 {
			w.b = append(w.b, ',')
		}
		w.b = append(w.b, '{')
		w.first = true
		write(&w, &records[i])
		w.b = append(w.b, '}')
	}
	return string(append(w.b, ']'))
}

func (w *JSONRow) key(name string) {
	if !w.first {
		w.b = append(w.b, ',')
	}
	w.first = false
	w.b = append(appendJSONString(w.b, name), ':')
}

func (w *JSONRow) null(name string) {
	w.key(name)
	w.b = append(w.b, "null"...)
}

// Text writes a string: a text, a decimal, a time, a UUID or a JSON column's text.
func (w *JSONRow) Text(name, v string) {
	w.key(name)
	w.b = appendJSONString(w.b, v)
}

func (w *JSONRow) OptText(name string, v *string) {
	if v == nil {
		w.null(name)
		return
	}
	w.Text(name, *v)
}

func (w *JSONRow) Int(name string, v int64) {
	w.key(name)
	w.b = strconv.AppendInt(w.b, v, 10)
}

func (w *JSONRow) OptInt(name string, v *int64) {
	if v == nil {
		w.null(name)
		return
	}
	w.Int(name, *v)
}

// Float writes a float; a whole one as an integer.
func (w *JSONRow) Float(name string, v float64) {
	w.key(name)
	w.b = appendJSONFloat(w.b, v)
}

func (w *JSONRow) OptFloat(name string, v *float64) {
	if v == nil {
		w.null(name)
		return
	}
	w.Float(name, *v)
}

// FloatText writes a float as a string: MySQL rounds a fraction it reads out of JSON as a number.
func (w *JSONRow) FloatText(name string, v float64) {
	w.key(name)
	w.b = appendJSONFloatText(w.b, v)
}

func (w *JSONRow) OptFloatText(name string, v *float64) {
	if v == nil {
		w.null(name)
		return
	}
	w.FloatText(name, *v)
}

func (w *JSONRow) Bool(name string, v bool) {
	w.key(name)
	w.b = strconv.AppendBool(w.b, v)
}

func (w *JSONRow) OptBool(name string, v *bool) {
	if v == nil {
		w.null(name)
		return
	}
	w.Bool(name, *v)
}
