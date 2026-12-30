//! The placeholders of a statement, as its database takes them.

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
/// SQLite keep `?`.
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

/// The generated code writes this type and starts a statement that has one with the mark.
// @implements SQL-2, COL-3
pub(crate) const DECIMAL_LIST: &str = "DECIMAL(65,s)";
const DECIMAL_MARK: &str = "/*d*/";

/// `sql` as its database takes it: of a statement of generated code with the mark, without it and with the scales of its
/// lists written from `params`; else [`finalize_sql`].
// @implements SQL-1, SQL-2, COL-3
pub(crate) fn final_sql<'a>(sql: &'a str, dialect_name: &str, params: &[Value]) -> FinalSql<'a> {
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
        let sql = "a = ? AND 'x?D' = 'x' AND id IN (SELECT value FROM json_each(?) WHERE CAST(value AS DECIMAL(65,s)) > 0)";
        assert_eq!(
            write_scales(sql, &[Value::Int(1), list]),
            sql.replace("65,s", "65,3")
        );
        let sql = "WITH rows AS (SELECT value FROM json_each(?)) SELECT CAST(value AS DECIMAL(65,s)) /* '$[0]' */, CAST(value AS DECIMAL(65,s)) /* '$[1]' */ FROM rows";
        let tuples = Value::Str(r#"[[1,"2.25"],["3.5",4]]"#.into());
        let expected = sql.replacen("65,s", "65,1", 1).replacen("65,s", "65,2", 1);
        assert_eq!(write_scales(sql, &[tuples]), expected);
        let sql = "WITH rows AS (SELECT value FROM json_each(?)) SELECT CAST(value AS DECIMAL(65,s)) FROM rows";
        assert_eq!(
            write_scales(sql, &[Value::Null]),
            sql.replace("65,s", "65,0")
        );
    }
}
