//! Native database-parameter encoding for runtime values, and the JSON lists a column of SQLite or MySQL holds.

use std::borrow::Cow;
use std::fmt::Write as _;
use std::str::Chars;

use crate::cell::WireValue;
use crate::value::Value;

const JSON_SPACE: [char; 4] = [' ', '\t', '\n', '\r'];

/// The scalars of the JSON list `text` is the text of; `None` for any other text.
// @implements COL-8
pub(crate) fn json_list(text: &str) -> Option<Vec<WireValue>> {
    let list = text.trim_matches(JSON_SPACE).strip_prefix('[')?;
    let mut rest = list.strip_suffix(']')?.trim_matches(JSON_SPACE);
    let mut items = Vec::new();
    if rest.is_empty() {
        return Some(items);
    }
    loop {
        let (item, after) = json_scalar(rest)?;
        items.push(item);
        let after = after.trim_start_matches(JSON_SPACE);
        if after.is_empty() {
            return Some(items);
        }
        rest = after.strip_prefix(',')?.trim_start_matches(JSON_SPACE);
    }
}

/// The scalar `text` starts with, and what is after it.
fn json_scalar(text: &str) -> Option<(WireValue, &str)> {
    if let Some(body) = text.strip_prefix('"') {
        let mut chars = body.chars();
        return Some((
            WireValue::Str(json_string(&mut chars)?.into()),
            chars.as_str(),
        ));
    }
    let ends = |c: char| c == ',' || JSON_SPACE.contains(&c);
    let (word, after) = text.split_at(text.find(ends).unwrap_or(text.len()));
    let numeric = |c: char| c.is_ascii_digit() || "+-.eE".contains(c);
    let value = match word {
        "null" => WireValue::Null,
        "true" => WireValue::Bool(true),
        "false" => WireValue::Bool(false),
        n if n.chars().all(numeric) => match n.parse() {
            Ok(i) => WireValue::Int(i),
            Err(_) => WireValue::Float(n.parse().ok()?),
        },
        _ => return None,
    };
    Some((value, after))
}

/// The JSON string `chars` reads after its first `"`, to the last one.
fn json_string(chars: &mut Chars<'_>) -> Option<String> {
    let mut out = String::new();
    loop {
        let c = match chars.next()? {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                'b' => '\u{8}',
                'f' => '\u{c}',
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                'u' => match json_unit(chars)? {
                    high @ 0xD800..=0xDBFF => {
                        (chars.next()? == '\\' && chars.next()? == 'u').then_some(())?;
                        let low = json_unit(chars)?.checked_sub(0xDC00)?;
                        char::from_u32(0x10000 + ((high - 0xD800) << 10) + low)?
                    }
                    unit => char::from_u32(unit)?,
                },
                c @ ('"' | '\\' | '/') => c,
                _ => return None,
            },
            c => c,
        };
        out.push(c);
    }
}

/// The four hex digits of a `\u`.
fn json_unit(chars: &mut Chars<'_>) -> Option<u32> {
    (0..4).try_fold(0, |unit, _| Some(unit * 16 + chars.next()?.to_digit(16)?))
}

// @implements SQL-2
fn write_compact(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Int(i) => {
            let _ = write!(out, "{i}");
        }
        // A whole float is written as its integer. One past the i64 range has none, and stays a float, in the form of an
        // exponent (`{}` would write its digits as an integer's).
        Value::Float(f) if f.fract() == 0.0 && f.is_finite() => match i64::try_from(*f as i128) {
            Ok(n) => {
                let _ = write!(out, "{n}");
            }
            Err(_) => {
                let _ = write!(out, "{f:e}");
            }
        },
        Value::Float(f) => {
            let _ = write!(out, "{f}");
        }
        Value::Str(s) => write_json_string(s, out),
        Value::Arr(a) => {
            out.push('[');
            for (i, e) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_compact(e, out);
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
                write_compact(val, out);
            }
            out.push('}');
        }
    }
}

/// A value of a list param as MySQL takes it out of JSON: it rounds a fraction it reads as a number, so a float goes
/// as its text. `depth` is how many lists and records are still looked into — the fields or cells of an element: one
/// deeper is part of a document. NaN and the infinities, which MySQL cannot store, stay numbers, which no JSON text
/// holds, and the statement fails.
// @implements SQL-2, COL-3
pub(crate) fn mysql_value(v: &mut Value, depth: u8) {
    match v {
        Value::Float(f) if f.is_finite() => *v = Value::Str(f.to_string()),
        Value::Arr(items) if depth > 0 => items.iter_mut().for_each(|e| mysql_value(e, depth - 1)),
        Value::Obj(pairs) if depth > 0 => pairs
            .iter_mut()
            .for_each(|(_, e)| mysql_value(e, depth - 1)),
        _ => {}
    }
}

/// `v` as the text of a JSON document.
// @implements GEN-12-4
pub(crate) fn json_document(v: &Value) -> String {
    let mut out = String::new();
    write_compact(v, &mut out);
    out
}

/// A list param as ONE JSON array. `mysql_bool` writes a list of booleans as `1`/`0` (the TINYINT(1) form).
// @implements SQL-2, REL-1-1
pub fn array_param_json(elems: &[Value], mysql_bool: bool) -> String {
    let mut out = String::from("[");
    for (i, e) in elems.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match e {
            Value::Bool(b) if mysql_bool => out.push(if *b { '1' } else { '0' }),
            e => write_compact(e, &mut out),
        }
    }
    out.push(']');
    out
}

/// The params as they are sent to a database of `dialect`: PostgreSQL takes a list as an array, the others its JSON text.
// @implements SQL-2, REL-1-1
pub(crate) fn sent_params<'p>(params: &'p [Value], dialect: &str) -> Cow<'p, [Value]> {
    if dialect == "postgres" || !params.iter().any(|p| matches!(p, Value::Arr(_))) {
        return Cow::Borrowed(params);
    }
    let sent = |param: &Value| match param {
        Value::Arr(list) => Value::Str(array_param_json(list, dialect == "mysql")),
        other => other.clone(),
    };
    Cow::Owned(params.iter().map(sent).collect())
}

// @implements SQL-2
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
    use super::*;

    // @verifies SQL-2
    #[test]
    fn a_whole_float_is_its_integer_within_the_int_range_and_a_float_past_it() {
        let floats = [
            9_223_372_036_854_775_808.0,
            -9_223_372_036_854_777_856.0,
            1e30,
            -9_223_372_036_854_775_808.0,
            -9_007_199_254_740_992.0,
            1.5,
        ]
        .map(Value::Float);
        assert_eq!(
            array_param_json(&floats, false),
            "[9.223372036854776e18,-9.223372036854778e18,1e30,-9223372036854775808,-9007199254740992,1.5]"
        );
    }
}
