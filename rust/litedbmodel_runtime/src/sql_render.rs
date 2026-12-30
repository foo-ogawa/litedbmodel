//! The placeholders of a statement, as its database takes them.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use crate::value::Value;

/// Whether the byte before `i` continues an SQL identifier (`\w` or `$`): an `E` or a `$` right after one
/// belongs to the identifier and opens nothing.
// @implements SQL-1
fn after_word(sql: &[u8], i: usize) -> bool {
    i > 0 && (sql[i - 1].is_ascii_alphanumeric() || matches!(sql[i - 1], b'_' | b'$'))
}

/// The index just past the first `closer` at or after `from`.
// @implements SQL-1
fn end_after(sql: &str, from: usize, closer: &str) -> Option<usize> {
    sql[from..].find(closer).map(|at| from + at + closer.len())
}

/// The index just past the `'` that closes the escape string whose content starts at `i`: `\` escapes the
/// next character and `''` continues the string (unless nothing closes it later, in which case the last
/// `''` holds the closing `'`).
// @implements SQL-1
fn escape_string_end(sql: &[u8], mut i: usize) -> Option<usize> {
    let mut end = None;
    while i < sql.len() {
        match sql[i] {
            b'\\' => i += 2,
            b'\'' if sql.get(i + 1) == Some(&b'\'') => {
                end = Some(i + 1);
                i += 2;
            }
            b'\'' => return Some(i + 1),
            _ => i += 1,
        }
    }
    end
}

/// The index just past the text the character at `i` opens: a string, an escape string (`E'…'`), a quoted
/// name (in double quotes or backticks), a line or block comment or a dollar-quoted string
/// (`$tag$ … $tag$`). An opener that is never closed is an ordinary character: the scan resumes after it.
// @implements SQL-1
fn text_end(sql: &str, i: usize) -> usize {
    let bytes = sql.as_bytes();
    let end = match bytes[i] {
        b'\'' => {
            let escape =
                i > 0 && bytes[i - 1].eq_ignore_ascii_case(&b'e') && !after_word(bytes, i - 1);
            escape
                .then(|| escape_string_end(bytes, i + 1))
                .flatten()
                .or_else(|| end_after(sql, i + 1, "'"))
        }
        b'"' | b'`' => end_after(sql, i + 1, &sql[i..i + 1]),
        b'-' if sql[i..].starts_with("--") => {
            Some(sql[i..].find('\n').map_or(sql.len(), |at| i + at))
        }
        b'/' if sql[i..].starts_with("/*") => end_after(sql, i + 2, "*/"),
        b'$' if !after_word(bytes, i) && !bytes.get(i + 1).is_some_and(u8::is_ascii_digit) => {
            let tag = bytes[i + 1..]
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric() || **b == b'_')
                .count();
            let open = i + 1 + tag;
            (bytes.get(open) == Some(&b'$'))
                .then(|| end_after(sql, open + 1, &sql[i..=open]))
                .flatten()
        }
        _ => None,
    };
    end.unwrap_or(i + 1)
}

/// The statements of `sql`, split at each `;` that is no text ([`text_end`]).
// @implements TX-10-3
pub(crate) fn statements(sql: &str) -> impl Iterator<Item = &str> {
    let mut from = Some(0);
    std::iter::from_fn(move || {
        let start = from?;
        let mut i = start;
        while let Some(at) = sql[i..].find([';', '\'', '"', '`', '-', '/', '$']) {
            i += at;
            if sql.as_bytes()[i] == b';' {
                from = Some(i + 1);
                return Some(&sql[start..i]);
            }
            i = text_end(sql, i);
        }
        from = None;
        Some(&sql[start..])
    })
}

/// Where the placeholders of `sql` are, in order — the ONE reading of which `?` is a placeholder and which
/// is text ([`text_end`]). Port of the TS `replacePlaceholders`; `conformance/vectors/placeholders.tsv`
/// holds what the runtimes agree on.
// @implements SQL-1, SQL-1-1
pub(crate) fn placeholder_positions(sql: &str) -> impl Iterator<Item = usize> + '_ {
    let mut i = 0;
    std::iter::from_fn(move || loop {
        i += sql[i..].find(['?', '\'', '"', '`', '-', '/', '$'])?;
        if sql.as_bytes()[i] == b'?' {
            i += 1;
            return Some(i - 1);
        }
        i = text_end(sql, i);
    })
}

/// Rewrite each placeholder ([`placeholder_positions`]) to the dialect placeholder form: PostgreSQL `$N`,
/// MySQL/SQLite keep `?`.
// @implements SQL-1, SQL-1-2
pub(crate) fn render_placeholders(sql: &str, dialect_name: &str) -> String {
    if dialect_name != "postgres" {
        return sql.to_string();
    }
    let mut out = String::with_capacity(sql.len());
    let mut start = 0;
    for (n, at) in placeholder_positions(sql).enumerate() {
        out.push_str(&sql[start..at]);
        out.push('$');
        out.push_str(&(n + 1).to_string());
        start = at + 1;
    }
    out.push_str(&sql[start..]);
    out
}

/// MySQL reads a list compared with a DECIMAL column as a JSON_TABLE of DECIMAL(65,s), where s is the most digits one of
/// its values has after the point. The generated code writes this type and starts a statement that has one with the mark.
// @implements SQL-2, COL-3
pub(crate) const DECIMAL_LIST: &str = "DECIMAL(65,s)";
const DECIMAL_MARK: &str = "/*d*/";

/// MySQL takes a list as one `?` for each of its values. The generated code writes the part of a statement that is said once
/// for each value between [`LIST_START`] and [`LIST_END`], where each `?` takes a list, and starts such a statement with this.
// @implements SQL-2
const LIST_MARK: &str = "/*v*/";
const LIST_START: &str = "/*[*/";
const LIST_END: &str = "/*]*/";

/// In such a part, the number of the value from 1; and how a time is read.
// @implements SQL-2, REL-1, COND-14
const VALUE_NUMBER: &str = "/*n*/";
const TIME: &str = " AS DATETIME(6))";
/// In such a part, that the nulls of its list are left out, unless it has nothing else; and the part that is NULL where its list
/// has a null, and FALSE where it has none.
// @implements SQL-2, COND-10
const NULLS_LEFT_OUT: &str = "/*0*/";
const HAS_NULL: &str = "/*1*/?";
/// In such a part, that its list is NULL where it is not one of several values with a time of no day (10:11:12); and the part that is
/// FALSE where its list is such a one, and TRUE where it is none.
// @implements SQL-2, COND-10
const TIMES_OF_DAY: &str = "/*3*/";
const NO_TIMES_OF_DAY: &str = "/*3*/?";
/// What is around the values of a list for a column of times, where each is a time of no day: the column is one of these.
// @implements SQL-2, COND-14
const OF_DAY: [&str; 2] = [
    "SELECT v FROM JSON_TABLE(JSON_ARRAY(",
    "), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times",
];
/// What is around the values of a list with a time of no day. A prepared statement compares the params of an `IN` with a TIME column
/// as texts of six decimals, which are none of its texts.
// @implements SQL-2, COND-10
const TIMES: [&str; 2] = [
    "SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(",
    "), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times",
];
/// How a value of a DECIMAL column is read, whose scale is written for each, and in most of them; and a number no such column
/// holds: one more digit after the point than a column has.
// @implements SQL-2, COL-3
const DECIMAL: &str = "CAST(? AS DECIMAL(65,s))";
const DECIMAL_COMMON: &str = "CAST(? AS DECIMAL(65,30))";
const NO_DECIMAL: &str = "0.0000000000000000000000000000001";

/// `sql` with each part written as many times as its lists are long, and their values as its params, in the order of the text;
/// `None` without the mark. The lists of one part are of one length: a list for each column of a key. An empty list, and one
/// that was left out, is one NULL, which no row is equal to. One time alone is written twice: with an index MySQL finds by
/// `= ?` the rows of a time with fewer decimals.
// @implements SQL-2, COND-10, COND-14
pub(crate) fn laid_out(sql: &str, params: &mut Vec<Value>) -> Option<String> {
    let mut pieces = sql.strip_prefix(LIST_MARK)?.split(LIST_START);
    let mut given = std::mem::take(params).into_iter();
    let mut text = String::with_capacity(sql.len());
    let head = pieces.next().unwrap_or_default();
    text.push_str(head);
    params.extend(given.by_ref().take(placeholder_positions(head).count()));
    for piece in pieces {
        let (part, rest) = piece.split_once(LIST_END).unwrap_or((piece, ""));
        let mut lists: Vec<Vec<Value>> = given
            .by_ref()
            .take(part.matches('?').count())
            .map(|list| match list {
                Value::Arr(values) if !values.is_empty() => values,
                _ => vec![Value::Null],
            })
            .collect();
        let holds = !part.contains(TIMES_OF_DAY) || are_times_of_day(&lists[0]);
        let told = match part {
            HAS_NULL if lists[0].contains(&Value::Null) => Some("NULL"),
            HAS_NULL => Some("FALSE"),
            NO_TIMES_OF_DAY => Some(if holds { "FALSE" } else { "TRUE" }),
            _ => None,
        };
        if let Some(told) = told {
            text.push_str(told);
            text.push_str(rest);
            params.extend(given.by_ref().take(placeholder_positions(rest).count()));
            continue;
        }
        if !holds {
            lists = vec![vec![Value::Null]];
        }
        if part.contains(NULLS_LEFT_OUT) {
            for list in &mut lists {
                list.retain(|v| *v != Value::Null);
                if list.is_empty() {
                    list.push(Value::Null);
                }
            }
        }
        let whole = part.replace(NULLS_LEFT_OUT, "").replace(TIMES_OF_DAY, "");
        let of_day = whole == "CAST(? AS DATETIME(6))"
            && lists[0].iter().any(is_time_of_day)
            && lists[0]
                .iter()
                .all(|v| *v == Value::Null || is_time_of_day(v));
        let part = if of_day { "?" } else { whole.as_str() };
        let numbered = part.contains(VALUE_NUMBER);
        if part.contains(TIME)
            && !numbered
            && lists.iter().all(|l| l.len() == 1 && l[0] != Value::Null)
        {
            lists.iter_mut().for_each(|l| l.push(l[0].clone()));
        }
        let rows = lists.first().map_or(0, Vec::len);
        let times = part == "?" && are_times_of_day(&lists[0]);
        let around = if of_day {
            OF_DAY
        } else if times {
            TIMES
        } else {
            ["", ""]
        };
        text.push_str(around[0]);
        let mut lists: Vec<_> = lists.into_iter().map(Vec::into_iter).collect();
        for r in 0..rows {
            text.push_str(if r > 0 { ", " } else { "" });
            let mut row = part;
            if let Some((before, after)) = row.split_once(VALUE_NUMBER) {
                text.push_str(before);
                text.push_str(&(r + 1).to_string());
                row = after;
            }
            for value in lists.iter_mut().filter_map(Iterator::next) {
                let at = row.find('?').unwrap_or(row.len());
                let decimal = row[..at].ends_with("CAST(") && row[at - 5..].starts_with(DECIMAL);
                let (from, to) = if decimal {
                    (at - 5, at - 5 + DECIMAL.len())
                } else {
                    (at, at + 1)
                };
                text.push_str(&row[..from]);
                row = &row[to..];
                let place = if decimal {
                    decimal_place(&value)
                } else {
                    Cow::Borrowed("?")
                };
                text.push_str(&place);
                if place.contains('?') {
                    params.push(value);
                }
            }
            text.push_str(row);
        }
        text.push_str(around[1]);
        text.push_str(rest);
        params.extend(given.by_ref().take(placeholder_positions(rest).count()));
    }
    Some(text)
}

/// Has `list` several values, and is a time of no day one?
// @implements SQL-2, COND-10
fn are_times_of_day(list: &[Value]) -> bool {
    list.len() > 1 && list.iter().any(is_time_of_day)
}

/// Is `value` a text that starts as a time of no day does: digits, a colon and a digit?
// @implements SQL-2, COND-10
fn is_time_of_day(value: &Value) -> bool {
    let Value::Str(text) = value else {
        return false;
    };
    let text = text.trim_start();
    let Some((hours, rest)) = text.strip_prefix('-').unwrap_or(text).split_once(':') else {
        return false;
    };
    !hours.is_empty()
        && hours.bytes().all(|b| b.is_ascii_digit())
        && rest.starts_with(|c: char| c.is_ascii_digit())
}

/// What stands for `value`, compared with a DECIMAL column: none of its digits is written in the statement.
// @implements SQL-2, COL-3
fn decimal_place(value: &Value) -> Cow<'static, str> {
    let Value::Str(text) = value else {
        return Cow::Borrowed(DECIMAL_COMMON);
    };
    match digits_of(text) {
        // Of a text that is no number it is not known whether a number is one.
        None => Cow::Borrowed("NULL"),
        Some((whole, fraction)) if whole <= 35 && fraction <= 30 => Cow::Borrowed(DECIMAL_COMMON),
        Some((whole, fraction)) if fraction > 30 || whole + fraction > 65 => {
            Cow::Borrowed(NO_DECIMAL)
        }
        Some((_, fraction)) => Cow::Owned(DECIMAL.replace('s', &fraction.to_string())),
    }
}

/// How many digits the number `text` writes has before the point and after it, the zeros at its ends left out; `None` where it
/// is no number.
// @implements SQL-2, COL-3
fn digits_of(text: &str) -> Option<(i64, i64)> {
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let unsigned = |s: &'_ str| -> usize { usize::from(s.starts_with(['-', '+'])) };
    let text = text.trim_ascii();
    let (mantissa, moved) = match text.split_once(['e', 'E']) {
        None => (text, 0),
        Some((mantissa, exponent)) => {
            let size = &exponent[unsigned(exponent)..];
            if size.is_empty() || !digits(size) {
                return None;
            }
            // One too long to count is one of more digits than a column has.
            let size = size.parse::<i64>().map_or(1 << 20, |n| n.min(1 << 20));
            (
                mantissa,
                if exponent.starts_with('-') {
                    -size
                } else {
                    size
                },
            )
        }
    };
    let mantissa = &mantissa[unsigned(mantissa)..];
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if whole.len() + fraction.len() == 0 || !digits(whole) || !digits(fraction) {
        return None;
    }
    let count = |s: &str| i64::try_from(s.len()).unwrap_or(i64::MAX >> 1);
    Some((
        (count(whole.trim_start_matches('0')) + moved).max(0),
        (count(fraction.trim_end_matches('0')) - moved).max(0),
    ))
}

/// `sql` as its database takes it: of a statement of generated code with the mark, without it and with the scales of its
/// lists written from `params`; else [`finalize_sql`].
// @implements SQL-1, SQL-2, COL-3
pub(crate) fn final_sql<'a>(
    sql: &'a str,
    dialect_name: &str,
    params: &mut Vec<Value>,
) -> FinalSql<'a> {
    if let Some(text) = laid_out(sql, params) {
        let scaled = text
            .strip_prefix(DECIMAL_MARK)
            .map(|t| write_scales(t, params));
        return FinalSql::Rendered(scaled.unwrap_or(text).into());
    }
    match sql.strip_prefix(DECIMAL_MARK) {
        Some(text) => FinalSql::Rendered(write_scales(text, params).into()),
        None => finalize_sql(sql, dialect_name),
    }
}

/// `sql` with the scale of each [`DECIMAL_LIST`] outside a text, from the values of the list the `?` before it takes (the
/// list, or its JSON), at the path that follows it (`$`, `$[n]` or `$.name`): 30 at most.
// @implements SQL-2, COL-3
pub(crate) fn write_scales(sql: &str, params: &[Value]) -> String {
    let mut out = String::with_capacity(sql.len());
    let (mut start, mut i, mut taken) = (0, 0, 0);
    while let Some(at) = sql[i..].find(['?', '\'', '"', '`', '-', '/', '$', 'D']) {
        i += at;
        match sql.as_bytes()[i] {
            b'?' => {
                taken += 1;
                i += 1;
            }
            b'D' if taken > 0 && sql[i..].starts_with(DECIMAL_LIST) => {
                let path = sql[i + DECIMAL_LIST.len()..]
                    .split('\'')
                    .nth(1)
                    .unwrap_or("$");
                out.push_str(&sql[start..i]);
                out.push_str(&format!(
                    "DECIMAL(65,{})",
                    scale_of(&params[taken - 1], path)
                ));
                i += DECIMAL_LIST.len();
                start = i;
            }
            b'D' => i += 1,
            _ => i = text_end(sql, i),
        }
    }
    out.push_str(&sql[start..]);
    out
}

/// Where the values of a path are in each element of a list.
#[derive(Clone, Copy)]
enum At<'p> {
    Element,
    Cell(usize),
    Field(&'p str),
}

/// The most digits after the point of the values at `path` of `list`: 30 at most.
// @implements SQL-2, COL-3
fn scale_of(list: &Value, path: &str) -> usize {
    let at = match path.strip_prefix("$[").and_then(|p| p.strip_suffix(']')) {
        Some(n) => n.parse().map_or(At::Element, At::Cell),
        None => path.strip_prefix("$.").map_or(At::Element, At::Field),
    };
    let decimals = |v: &Value| match v {
        Value::Str(s) => decimals_of(s),
        Value::Float(f) => decimals_of(&f.to_string()),
        _ => 0,
    };
    let scale = match list {
        Value::Arr(items) => items
            .iter()
            .map(|e| match (e, at) {
                (Value::Arr(tuple), At::Cell(n)) => tuple.get(n).map_or(0, decimals),
                (Value::Obj(record), At::Field(name)) => record
                    .iter()
                    .find(|(f, _)| f == name)
                    .map_or(0, |(_, v)| decimals(v)),
                _ => decimals(e),
            })
            .max()
            .unwrap_or(0),
        Value::Str(json) => json_decimals(json, at),
        Value::Null => 0, // a list left out matches no row, at any scale
        _ => 30,
    };
    scale.min(30)
}

/// [`scale_of`] of the JSON text of a list: the scalars at `at` of its elements.
// @implements SQL-2, COL-3
fn json_decimals(json: &str, at: At<'_>) -> usize {
    let bytes = json.as_bytes();
    let (mut i, mut depth, mut index, mut key, mut most) = (0, 0, 0, "", 0);
    let wanted = |depth: usize, index: usize, key: &str| match at {
        At::Element => depth == 1,
        At::Cell(n) => depth == 2 && index == n,
        At::Field(name) => depth == 2 && key == name,
    };
    while i < bytes.len() {
        match bytes[i] {
            b'[' | b'{' => {
                depth += 1;
                if depth == 2 {
                    index = 0;
                }
                i += 1;
            }
            b']' | b'}' => {
                depth -= 1;
                i += 1;
            }
            b',' => {
                if depth == 2 {
                    index += 1;
                }
                i += 1;
            }
            b':' => i += 1,
            b'"' => {
                let mut end = i + 1;
                while end < bytes.len() && bytes[end] != b'"' {
                    end += if bytes[end] == b'\\' { 2 } else { 1 };
                }
                let text = &json[i + 1..end.min(json.len())];
                if bytes.get(end + 1) == Some(&b':') {
                    if depth == 2 {
                        key = text;
                    }
                } else if wanted(depth, index, key) {
                    most = most.max(decimals_of(text));
                }
                i = end + 1;
            }
            _ => {
                let end = json[i..]
                    .find([',', ']', '}'])
                    .map_or(json.len(), |n| i + n);
                if wanted(depth, index, key) {
                    most = most.max(decimals_of(&json[i..end]));
                }
                i = end;
            }
        }
    }
    most
}

/// The digits the number `text` writes has after the point, the zeros at its end left out.
// @implements SQL-2, COL-3
fn decimals_of(text: &str) -> usize {
    let text = text.trim_start();
    let text = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((text, ""));
    let fraction = mantissa.split_once('.').map_or("", |(_, f)| f);
    let digits = fraction
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(fraction.len());
    let kept = fraction[..digits].trim_end_matches('0').len() as i64;
    usize::try_from(kept - exponent.trim_end().parse::<i64>().unwrap_or(0)).unwrap_or(0)
}

/// A statement's text as its database takes it.
// @implements SQL-1
pub(crate) enum FinalSql<'a> {
    AsWritten(&'a str),
    Rendered(Rc<str>),
}

// @implements SQL-1
impl std::ops::Deref for FinalSql<'_> {
    type Target = str;
    // @implements SQL-1
    fn deref(&self) -> &str {
        match self {
            FinalSql::AsWritten(sql) => sql,
            FinalSql::Rendered(sql) => sql,
        }
    }
}

/// How many texts a [`TextMemo`] remembers. A statement's text is fixed by its declaration except for an optional
/// WHERE, so a program has few of them.
// @implements SQL-1
const MAX_TEXTS: usize = 1024;

/// What a thread derived from SQL texts.
// @implements SQL-1
pub(crate) struct TextMemo<T>(RefCell<HashMap<String, T>>);

// @implements SQL-1
impl<T: Clone> TextMemo<T> {
    // @implements SQL-1
    pub(crate) fn of<E>(
        &self,
        sql: &str,
        derive: impl FnOnce(&str) -> Result<T, E>,
    ) -> Result<T, E> {
        let mut known = self.0.borrow_mut();
        if let Some(value) = known.get(sql) {
            return Ok(value.clone());
        }
        let value = derive(sql)?;
        if known.len() >= MAX_TEXTS {
            known.clear();
        }
        known.insert(sql.to_string(), value.clone());
        Ok(value)
    }
}

// @implements SQL-1
impl<T> Default for TextMemo<T> {
    // @implements SQL-1
    fn default() -> Self {
        TextMemo(RefCell::default())
    }
}

/// The text of a statement that is final: `?` → `$N` on PostgreSQL.
// @implements SQL-1, SQL-2, REL-1-1
pub(crate) fn finalize_sql<'a>(sql: &'a str, dialect_name: &str) -> FinalSql<'a> {
    if dialect_name != "postgres" {
        return FinalSql::AsWritten(sql);
    }
    thread_local!(static RENDERED: TextMemo<Rc<str>> = TextMemo::default());
    let render =
        |sql: &str| Ok::<_, std::convert::Infallible>(render_placeholders(sql, "postgres").into());
    match RENDERED.with(|rendered| rendered.of(sql, render)) {
        Ok(text) => FinalSql::Rendered(text),
        Err(never) => match never {},
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// `conformance/vectors/placeholders.tsv`: one vector per line, the text, a tab, its PostgreSQL
    /// render (U+2424 stands for a newline).
    pub(crate) fn placeholder_vectors() -> Vec<(String, String)> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../conformance/vectors/placeholders.tsv"
        );
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(|line| {
                let (text, rendered) = line.split_once('\t').unwrap();
                (text.replace('␤', "\n"), rendered.replace('␤', "\n"))
            })
            .collect()
    }

    // @verifies SQL-1
    #[test]
    fn placeholder_vectors_render() {
        let vectors = placeholder_vectors();
        assert!(!vectors.is_empty());
        for (text, rendered) in &vectors {
            assert_eq!(&render_placeholders(text, "postgres"), rendered);
            assert_eq!(&render_placeholders(text, "sqlite"), text);
        }
    }

    // @verifies SQL-2
    #[test]
    fn the_scales_of_decimal_lists_are_of_their_values() {
        let list = Value::Arr(["1", "0.50", "1e-3"].map(|s| Value::Str(s.into())).to_vec());
        let sql = "a = ? AND 'x?D' = 'x' AND id IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,s) PATH '$')) jt)";
        assert_eq!(
            write_scales(sql, &[Value::Int(1), list]),
            sql.replace("65,s", "65,3")
        );
        let sql = "(a, b) IN (SELECT c0, c1 FROM JSON_TABLE(?, '$[*]' COLUMNS(c0 DECIMAL(65,s) PATH '$[0]', c1 DECIMAL(65,s) PATH '$[1]')) jt)";
        let tuples = Value::Str(r#"[[1,"2.25"],["3.5",4]]"#.into());
        let expected = sql.replacen("65,s", "65,1", 1).replacen("65,s", "65,2", 1);
        assert_eq!(write_scales(sql, &[tuples]), expected);
        let sql = "k IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DECIMAL(65,s) PATH '$')) jt)";
        assert_eq!(
            write_scales(sql, &[Value::Null]),
            sql.replace("65,s", "65,0")
        );
    }

    // @verifies SQL-2, COND-10
    #[test]
    fn a_part_is_written_once_for_each_value_of_its_lists() {
        let ints = |of: &[i64]| Value::Arr(of.iter().map(|n| Value::Int(*n)).collect());
        let texts = Value::Arr(["x", "y"].map(|s| Value::Str(s.into())).to_vec());
        let (x, y) = (Value::Str("x".into()), Value::Str("y".into()));
        let int = Value::Int;
        let text = |s: &str| Value::Str(s.into());
        for (sql, mut params, expected, bound) in [
            (
                "/*v*/a = ? AND b IN (/*[*/?/*]*/) AND c = ?",
                vec![int(1), ints(&[2, 3]), int(4)],
                "a = ? AND b IN (?, ?) AND c = ?",
                vec![int(1), int(2), int(3), int(4)],
            ),
            (
                "/*v*/(a, b) IN (/*[*/(?, ?)/*]*/)",
                vec![ints(&[1, 2]), texts],
                "(a, b) IN ((?, ?), (?, ?))",
                vec![int(1), x, int(2), y],
            ),
            (
                "/*v*/a NOT IN (/*[*/?/*]*/)",
                vec![ints(&[])],
                "a NOT IN (?)",
                vec![Value::Null],
            ),
            (
                "/*v*/(a, b) IN (/*[*/(?, ?)/*]*/) AND c = ?",
                vec![Value::Null, Value::Null, int(5)],
                "(a, b) IN ((?, ?)) AND c = ?",
                vec![Value::Null, Value::Null, int(5)],
            ),
            (
                "/*v*/a = '?' /* ? */ AND b IN (/*[*/?/*]*/)",
                vec![ints(&[1, 2])],
                "a = '?' /* ? */ AND b IN (?, ?)",
                vec![int(1), int(2)],
            ),
            ("/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", vec![Value::Arr(vec![text("1.5"), Value::Null, text("1e-30")]), text("z")], "a IN (CAST(? AS DECIMAL(65,30)), CAST(? AS DECIMAL(65,30)), CAST(? AS DECIMAL(65,30))) AND b = ?", vec![text("1.5"), Value::Null, text("1e-30"), text("z")]),
            ("/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", vec![Value::Arr(vec![text("9999999999999999999999999999999999999999"), text("9999999999999999999999999999999999999999.25")]), text("z")], "a IN (CAST(? AS DECIMAL(65,0)), CAST(? AS DECIMAL(65,2))) AND b = ?", vec![text("9999999999999999999999999999999999999999"), text("9999999999999999999999999999999999999999.25"), text("z")]),
            ("/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", vec![Value::Arr(vec![text("999999999999999999999999999999999999999999999999999999999999999999"), text("1e-31"), text(&"9".repeat(5000)), text("1e999999999999999999999999999999")]), text("z")], "a IN (0.0000000000000000000000000000001, 0.0000000000000000000000000000001, 0.0000000000000000000000000000001, 0.0000000000000000000000000000001) AND b = ?", vec![text("z")]),
            ("/*v*/a IN (/*[*/CAST(? AS DECIMAL(65,s))/*]*/) AND b = ?", vec![Value::Arr(vec![text("1') OR ('1'='1"), text("0) OR (1=1"), text("１２"), text(""), text("abc"), text("1 2"), text("1e"), text("-"), text(&"x".repeat(5000))]), text("z")], "a IN (NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AND b = ?", vec![text("z")]),
            ("/*v*/a = ? AND k IN (/*[*/?/*]*/) AND b = ?", vec![Value::Int(1), Value::Arr(vec![text("10:11:12"), Value::Null, text("x")]), text("z")], "a = ? AND k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times) AND b = ?", vec![Value::Int(1), text("10:11:12"), Value::Null, text("x"), text("z")]),
            ("/*v*/k IN (/*[*/?/*]*/)", vec![Value::Arr(vec![text("-100:00:00")])], "k IN (?)", vec![text("-100:00:00")]),
            ("/*v*/k IN (/*[*/?/*]*/)", vec![Value::Arr(vec![text("2026-01-02 10:11:12"), text("a:1"), text(":1"), text("1:")])], "k IN (?, ?, ?, ?)", vec![text("2026-01-02 10:11:12"), text("a:1"), text(":1"), text("1:")]),
            ("/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", vec![Value::Arr(vec![text("a"), Value::Null, text("b")]), Value::Arr(vec![text("a"), Value::Null, text("b")]), text("z")], "(k IN (?, ?) OR NULL) AND b = ?", vec![text("a"), text("b"), text("z")]),
            ("/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", vec![Value::Arr(vec![text("a")]), Value::Arr(vec![text("a")]), text("z")], "(k IN (?) OR FALSE) AND b = ?", vec![text("a"), text("z")]),
            ("/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", vec![Value::Arr(vec![Value::Null]), Value::Arr(vec![Value::Null]), text("z")], "(k IN (?) OR NULL) AND b = ?", vec![Value::Null, text("z")]),
            ("/*v*/(k IN (/*[*/?/*0*//*]*/) OR /*[*//*1*/?/*]*/) AND b = ?", vec![Value::Arr(vec![]), Value::Arr(vec![]), text("z")], "(k IN (?) OR NULL) AND b = ?", vec![Value::Null, text("z")]),
            ("/*v*/k IN (/*[*/CAST(? AS DECIMAL(65,s))/*0*//*]*/)", vec![Value::Arr(vec![text("1.5"), Value::Null])], "k IN (CAST(? AS DECIMAL(65,30)))", vec![text("1.5")]),
            ("/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", vec![Value::Arr(vec![text("a"), text("7"), Value::Null]), Value::Arr(vec![text("a"), text("7"), Value::Null]), Value::Arr(vec![text("a"), text("7"), Value::Null]), text("z")], "NOT (k IN (?, ?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?", vec![text("a"), text("7"), Value::Null, text("z")]),
            ("/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", vec![Value::Arr(vec![text("10:11:12")]), Value::Arr(vec![text("10:11:12")]), Value::Arr(vec![text("10:11:12")]), text("z")], "NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?", vec![text("10:11:12"), Value::Null, text("z")]),
            ("/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", vec![Value::Arr(vec![text("a"), Value::Null, text("10:11")]), Value::Arr(vec![text("a"), Value::Null, text("10:11")]), Value::Arr(vec![text("a"), Value::Null, text("10:11")]), text("z")], "NOT (k IN (SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(?, ?), '$[*]' COLUMNS(v JSON PATH '$')) _lm_times) OR NOT FALSE AND (k, 1) IN ((?, 1), (?, 1))) AND b = ?", vec![text("a"), text("10:11"), text("a"), text("10:11"), text("z")]),
            ("/*v*/NOT (k IN (/*[*/?/*0*//*]*/) OR NOT /*[*//*3*/?/*]*/ AND (k, 1) IN (/*[*/(?/*0*//*3*/, 1)/*]*/)) AND b = ?", vec![Value::Arr(vec![]), Value::Arr(vec![]), Value::Arr(vec![]), text("z")], "NOT (k IN (?) OR NOT TRUE AND (k, 1) IN ((?, 1))) AND b = ?", vec![Value::Null, Value::Null, text("z")]),
            ("/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?", vec![Value::Arr(vec![text("10:11:12")]), text("z")], "k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times) AND b = ?", vec![text("10:11:12"), text("z")]),
            ("/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?", vec![Value::Arr(vec![text("08:05:00"), Value::Null, text("-1:00:00.25")]), text("z")], "k NOT IN (SELECT v FROM JSON_TABLE(JSON_ARRAY(?, ?, ?), '$[*]' COLUMNS(v TIME(6) PATH '$')) _lm_times) AND b = ?", vec![text("08:05:00"), Value::Null, text("-1:00:00.25"), text("z")]),
            ("/*v*/k NOT IN (/*[*/CAST(? AS DATETIME(6))/*]*/) AND b = ?", vec![Value::Arr(vec![text("10:11:12"), text("2026-01-02 10:11:12")]), text("z")], "k NOT IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6))) AND b = ?", vec![text("10:11:12"), text("2026-01-02 10:11:12"), text("z")]),
            ("/*v*/VALUES /*[*/ROW(/*n*/, CAST(? AS DECIMAL(65,s)), ?)/*]*/", vec![Value::Arr(vec![text("1"), text("2")]), Value::Arr(vec![text("x"), text("y")])], "VALUES ROW(1, CAST(? AS DECIMAL(65,30)), ?), ROW(2, CAST(? AS DECIMAL(65,30)), ?)", vec![text("1"), text("x"), text("2"), text("y")]),
            ("/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)", vec![Value::Arr(vec![text("2026-01-02 03:04:05.4")])], "a IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6)))", vec![text("2026-01-02 03:04:05.4"), text("2026-01-02 03:04:05.4")]),
            ("/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)", vec![Value::Arr(vec![text("2026-01-02"), text("2026-01-03")])], "a IN (CAST(? AS DATETIME(6)), CAST(? AS DATETIME(6)))", vec![text("2026-01-02"), text("2026-01-03")]),
            ("/*v*/a IN (/*[*/CAST(? AS DATETIME(6))/*]*/)", vec![Value::Arr(vec![])], "a IN (CAST(? AS DATETIME(6)))", vec![Value::Null]),
        ] {
            assert_eq!(laid_out(sql, &mut params).as_deref(), Some(expected));
            assert_eq!(params, bound);
        }
        let mut params = vec![ints(&[1])];
        assert_eq!(laid_out("SELECT 1 WHERE a IN (?)", &mut params), None);
        assert_eq!(params, [ints(&[1])]);
    }
}
