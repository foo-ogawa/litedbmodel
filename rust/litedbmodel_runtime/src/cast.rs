//! The columns a statement's rows declare as a type their database has no value of (the TS `CastColumns`): MySQL and
//! SQLite store a BOOLEAN as `0` / `1`, SQLite a DECIMAL as an integer or a float. They are read as that type here.
//! A `passthrough` column is read as text: the drivers read a value of bytes as its base64 text ([`base64_text`]),
//! and any other value is the database's text of it.

use crate::cell::WireValue;

/// The names of the columns to read as a bool / as decimal text / as text (passthrough).
#[derive(Clone)]
// @implements COL-8, GEN-12
pub(crate) struct CastColumns {
    pub(crate) bools: Vec<String>,
    pub(crate) texts: Vec<String>,
    pub(crate) passthroughs: Vec<String>,
}

/// Read `cast`'s columns of `rows` as their declared type, in place.
// @implements COL-8, GEN-12
pub(crate) fn cast_columns(rows: &mut [WireValue], cast: &CastColumns) {
    for column in &cast.bools {
        cast_column(rows, column, bool_of);
    }
    for column in &cast.texts {
        cast_column(rows, column, number_text);
    }
    // A text (a time, the base64 of bytes, any text the database printed) and NULL stay; a number is its digits, a
    // PostgreSQL boolean t / f.
    for column in &cast.passthroughs {
        cast_column(rows, column, |v| match v {
            WireValue::Bool(b) => Some(WireValue::Str(if *b { "t" } else { "f" }.into())),
            v => number_text(v),
        });
    }
}

/// The integer a BOOLEAN is stored as, as the boolean.
pub(crate) fn bool_of(v: &WireValue) -> Option<WireValue> {
    match v {
        WireValue::Int(0) => Some(WireValue::Bool(false)),
        WireValue::Int(1) => Some(WireValue::Bool(true)),
        _ => None,
    }
}

/// A number as its decimal text: Rust prints the shortest digits, and no exponent.
// @implements GEN-12
pub(crate) fn number_text(v: &WireValue) -> Option<WireValue> {
    match v {
        WireValue::Int(n) => Some(WireValue::Str(n.to_string().into())),
        WireValue::Float(f) => Some(WireValue::Str(f.to_string().into())),
        _ => None,
    }
}

/// Replace the cells of one column. Of two columns of one name the later one is the value.
// @implements COL-8, GEN-12
fn cast_column(rows: &mut [WireValue], column: &str, to: impl Fn(&WireValue) -> Option<WireValue>) {
    let mut at = usize::MAX;
    for row in rows {
        let WireValue::Row(row) = row else { continue };
        if row.entries.get(at).is_none_or(|(name, _)| name != column) {
            match row.entries.iter().rposition(|(name, _)| name == column) {
                Some(found) => at = found,
                None => continue,
            }
        }
        let cell = &mut row.entries[at].1;
        if let Some(value) = to(cell) {
            *cell = value;
        }
    }
}

// @implements GEN-12
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// The bytes of a base64 text, as [`base64_text`] writes it; `None` of any other text.
// @implements GEN-12-5
pub(crate) fn bytes_of_base64(text: &str) -> Option<Vec<u8>> {
    let digits = text.trim_end_matches('=');
    if !text.len().is_multiple_of(4) || text.len() - digits.len() > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    for chunk in digits.as_bytes().chunks(4) {
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() {
            n |= (ALPHABET.iter().position(|a| a == c)? as u32) << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        if bytes[chunk.len()..].iter().any(|b| *b != 0) {
            return None;
        }
        out.extend_from_slice(&bytes[1..chunk.len()]);
    }
    Some(out)
}

/// A value of bytes (a BYTEA, a BLOB, a BINARY) as the drivers read it: its base64 text (standard alphabet, padded).
// @implements GEN-12
pub(crate) fn base64_text(bytes: &[u8]) -> WireValue {
    let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..4 {
            text.push(if i <= chunk.len() {
                char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize])
            } else {
                '='
            });
        }
    }
    WireValue::Str(text.into())
}

/// The base64 text of a value [`crate::leaves::hex_text`] wrote in hex; NULL stays.
// @implements GEN-12-5, GEN-13
pub(crate) fn base64_of_hex(value: &WireValue) -> WireValue {
    let WireValue::Str(hex) = value else {
        return value.clone();
    };
    let byte = |i| u8::from_str_radix(&hex[i..i + 2], 16).expect("hex_text wrote it");
    base64_text(&(0..hex.len()).step_by(2).map(byte).collect::<Vec<u8>>())
}

#[cfg(test)]
mod tests {
    use super::*;

    // @verifies GEN-12
    #[test]
    fn base64_text_pads_as_the_standard_alphabet_does() {
        for (bytes, want) in [
            (&b""[..], ""),
            (b"\x00\x01\xff", "AAH/"),
            (b"a", "YQ=="),
            (b"ab", "YWI="),
            (b"abcd", "YWJjZA=="),
        ] {
            assert_eq!(base64_text(bytes), WireValue::Str(want.into()));
        }
    }
}
