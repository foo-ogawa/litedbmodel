//! Native database-parameter encoding for runtime values. This module has no parser or IR evaluator.

use std::fmt::Write as _;

use behavior_contracts::Value;

pub fn compact_value(v: &Value) -> String {
    let mut out = String::new();
    write_compact(v, &mut out, false);
    out
}

/// `v` as JSON. With `mysql`, a fraction is its digits in a text, which MySQL reads exactly: out of a JSON number it
/// reads one to about 16 digits, and so stores another number. NaN and the infinities, which it has no value for, stay
/// what no JSON text holds, and the statement fails.
fn write_compact(v: &Value, out: &mut String, mysql: bool) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Int(i) => {
            let _ = write!(out, "{i}");
        }
        Value::Float(f)
            if mysql
                && f.is_finite()
                && (f.fract() != 0.0 || f.abs() >= 9_223_372_036_854_775_808.0) =>
        {
            let _ = write!(out, "\"{f:?}\"");
        }
        Value::Float(f) if f.fract() == 0.0 && f.abs() < 9_223_372_036_854_775_808.0 => {
            let _ = write!(out, "{}", *f as i64);
        }
        Value::Float(f) => {
            let _ = write!(out, "{f:?}");
        }
        Value::Str(s) => write_json_string(s, out),
        Value::Arr(a) => {
            out.push('[');
            for (i, e) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_compact(e, out, mysql);
            }
            out.push(']');
        }
        Value::Obj(pairs) => {
            out.push('{');
            for (i, (k, val)) in pairs.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json_string(k, out);
                out.push(':');
                write_compact(val, out, mysql);
            }
            out.push('}');
        }
    }
}

/// A list param as ONE JSON array. `mysql` writes a list of booleans as `1`/`0` (the TINYINT(1) form), and a fraction as
/// its digits in a text ([`write_compact`]).
pub fn array_param_json(elems: &[Value], mysql: bool) -> String {
    let mut out = String::from("[");
    for (i, e) in elems.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match e {
            Value::Bool(b) if mysql => out.push(if *b { '1' } else { '0' }),
            e => write_compact(e, &mut out, mysql),
        }
    }
    out.push(']');
    out
}

pub(crate) fn write_json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::{array_param_json, compact_value};
    use behavior_contracts::Value;

    #[test]
    fn a_whole_number_past_64_bits_is_written_as_it_is() {
        let numbers = [
            3.0,
            -(2f64.powi(63)),
            2f64.powi(63),
            1e19,
            1e20,
            -1e20,
            1e300,
            0.1,
            1e-30,
        ];
        let values: Vec<Value> = numbers.iter().map(|n| Value::Float(*n)).collect();
        let db = rusqlite::Connection::open_in_memory().unwrap();
        let read = |sql: &str, json: String| -> Vec<f64> {
            let mut statement = db.prepare(sql).unwrap();
            let rows = statement.query_map([json], |row| row.get(0)).unwrap();
            rows.map(Result::unwrap).collect()
        };
        let list = array_param_json(&values, false);
        assert_eq!(
            read("SELECT CAST(value AS REAL) FROM json_each(?)", list),
            numbers
        );
        let rows = Value::Arr(
            values
                .into_iter()
                .map(|v| Value::Obj(vec![("d".into(), v)]))
                .collect(),
        );
        assert_eq!(
            read(
                "SELECT CAST(json_extract(value, '$.d') AS REAL) FROM json_each(?)",
                compact_value(&rows)
            ),
            numbers
        );
    }
}
