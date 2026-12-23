//! The JSON text of a bound value, and the text of a number.

use std::fmt::Write as _;

use behavior_contracts::Value;

pub(crate) fn write_value(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Int(i) => {
            let _ = write!(out, "{i}"); // writing to a String does not fail
        }
        Value::Float(f) => write_float(*f, out),
        Value::Str(s) => write_json_string(s, out),
        Value::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out);
            }
            out.push(']');
        }
        Value::Obj(fields) => {
            out.push('{');
            for (i, (name, value)) in fields.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json_string(name, out);
                out.push(':');
                write_value(value, out);
            }
            out.push('}');
        }
    }
}

/// A float as a JSON number: its shortest decimal, without an exponent; a whole one without a point.
pub(crate) fn write_float(f: f64, out: &mut String) {
    let _ = write!(out, "{}", if f == 0.0 { 0.0 } else { f }); // no "-0"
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

/// The text of JavaScript's `String(f)`, which every language returns for a decimal that SQLite holds as a float.
pub(crate) fn js_number_text(f: f64) -> String {
    let size = f.abs();
    match () {
        _ if f.is_nan() => "NaN".into(),
        _ if f.is_infinite() => if f > 0.0 { "Infinity" } else { "-Infinity" }.into(),
        _ if f == 0.0 => "0".into(), // -0 too
        _ if size >= 1e21 => format!("{f:e}").replace('e', "e+"),
        _ if size < 1e-6 => format!("{f:e}"),
        _ => f.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_number_texts() {
        for (f, text) in [
            (500.0, "500"),
            (12.5, "12.5"),
            (-0.0, "0"),
            (1e21, "1e+21"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (-2.5e-9, "-2.5e-9"),
        ] {
            assert_eq!(js_number_text(f), text);
        }
    }

    #[test]
    fn a_float_beyond_an_i64_keeps_its_value() {
        let mut out = String::new();
        write_value(
            &Value::Arr(vec![
                Value::Float(9.3e18),
                Value::Float(2.0),
                Value::Float(0.1),
            ]),
            &mut out,
        );
        assert_eq!(out, "[9300000000000000000,2,0.1]");
    }
}
