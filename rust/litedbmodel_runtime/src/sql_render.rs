//! Native SQL placeholder and deferred PostgreSQL array-cast rendering.

use behavior_contracts::Value;

#[doc(hidden)]
pub const PG_ARRAY_CAST_TOKEN: &str = "@@PG_ARRAY_CAST@@";

/// Whether the byte before `i` continues an SQL identifier (`\w` or `$`): an `E` or a `$` right after one
/// belongs to the identifier and opens nothing.
fn after_word(sql: &[u8], i: usize) -> bool {
    i > 0 && (sql[i - 1].is_ascii_alphanumeric() || matches!(sql[i - 1], b'_' | b'$'))
}

/// The index just past the first `closer` at or after `from`.
fn end_after(sql: &str, from: usize, closer: &str) -> Option<usize> {
    sql[from..].find(closer).map(|at| from + at + closer.len())
}

/// The index just past the `'` that closes the escape string whose content starts at `i`: `\` escapes the
/// next character and `''` continues the string (unless nothing closes it later, in which case the last
/// `''` holds the closing `'`).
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

/// Where the placeholders of `sql` are, in order — the ONE reading of which `?` is a placeholder and which
/// is text ([`text_end`]). Port of the TS `replacePlaceholders`; `conformance/vectors/placeholders.tsv`
/// holds what the runtimes agree on.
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
pub fn render_placeholders(sql: &str, dialect_name: &str) -> String {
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

fn infer_pg_array_type(values: &[Value]) -> &'static str {
    match values.first() {
        None => "text[]",
        Some(Value::Bool(_)) => "boolean[]",
        Some(Value::Int(_)) => "bigint[]",
        Some(Value::Float(_)) => {
            if values
                .iter()
                .all(|v| matches!(v, Value::Float(f) if f.fract() == 0.0))
            {
                "bigint[]"
            } else {
                "numeric[]"
            }
        }
        _ => "text[]",
    }
}

#[doc(hidden)]
fn resolve_pg_array_cast(sql: &str, values: &[Value]) -> String {
    let Some(at) = sql.find(PG_ARRAY_CAST_TOKEN) else {
        return sql.to_string();
    };
    let (head, after) = (&sql[..at], &sql[at + PG_ARRAY_CAST_TOKEN.len()..]);
    // An EMPTY list tells no type, and a guessed `text[]` does not compare with a non-text column, so
    // `= ANY(?)` is left uncast: PostgreSQL then types the param from the column.
    match head.strip_suffix("::") {
        Some(uncast) if values.is_empty() && uncast.ends_with("ANY(?") => {
            format!("{uncast}{after}")
        }
        _ => format!("{head}{}{after}", infer_pg_array_type(values)),
    }
}

/// The render-layer steps that can only run once a statement's SQL text AND its bound params are
/// final (spec §8): resolve each deferred PostgreSQL array-cast token from the array param that fills
/// it, left-to-right, then rewrite `?` → `$N`.
///
/// Every execution path renders through here so none can skip a step. The native leaf transport used
/// to call [`render_placeholders`] alone and [`resolve_pg_array_cast`] was reachable from nowhere at
/// all, so every relation child read on PostgreSQL reached the server with a literal
/// `= ANY($1::@@PG_ARRAY_CAST@@)`.
pub fn finalize_sql(sql: &str, params: &[Value], dialect_name: &str) -> String {
    render_placeholders(
        &resolve_pg_array_casts(sql, params, dialect_name),
        dialect_name,
    )
}

/// Gives each PostgreSQL array whose type the statement leaves open the type its values tell, left to right.
pub(crate) fn resolve_pg_array_casts(sql: &str, params: &[Value], dialect_name: &str) -> String {
    let mut out = sql.to_string();
    if dialect_name == "postgres" {
        for p in params {
            if let Value::Arr(items) = p {
                out = resolve_pg_array_cast(&out, items);
            }
        }
    }
    out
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

    #[test]
    fn placeholder_vectors_render() {
        let vectors = placeholder_vectors();
        assert!(!vectors.is_empty());
        for (text, rendered) in &vectors {
            assert_eq!(&render_placeholders(text, "postgres"), rendered);
            assert_eq!(&crate::dialect::to_dollar_placeholders(text), rendered);
            assert_eq!(&render_placeholders(text, "mysql"), text);
        }
    }

    /// A deferred array cast holds every value of the list.
    #[test]
    fn deferred_array_cast() {
        let (i, f) = (Value::Int, Value::Float);
        for (values, expected) in [
            (vec![], ""),
            (vec![i(1), i(3_000_000_000)], "::bigint[]"),
            (vec![f(5.0), f(6.0)], "::bigint[]"),
            (vec![f(5.0), f(1.5)], "::numeric[]"),
            (vec![Value::Bool(true)], "::boolean[]"),
            (vec![Value::Str("a".into())], "::text[]"),
        ] {
            assert_eq!(
                resolve_pg_array_cast("x = ANY(?::@@PG_ARRAY_CAST@@)", &values),
                format!("x = ANY(?{expected})")
            );
        }
    }
}
