//! What stands in for RETURNING on MySQL, which has none: a write, and the reads of the primary keys of its rows, on one
//! connection (pool-executor.ts `mysqlReturning`). The connection is a pooled one of this crate ([`crate::livedb`]) or one the
//! application opened ([`crate::user_connection`]).

use crate::cell::{WireRow, WireValue};
use crate::driver::{intern_wire_keys, RunInfo};
use crate::errors::SqlFailure;
use crate::seam::{KeyRead, ReadSpec, WrittenKeys};
use crate::sql_render::write_scales;
use crate::value::Value;

/// The connection the statements of one write run on.
// @implements CRUD-4-1
pub(crate) trait MysqlConnection {
    /// Is a transaction open on it?
    fn in_transaction(&self) -> bool;
    /// Run `BEGIN`, `COMMIT` or `ROLLBACK`.
    async fn control(&mut self, sql: &str) -> Result<(), SqlFailure>;
    /// The rows of a read, the passthrough columns `binary` as text.
    async fn read(
        &mut self,
        sql: &str,
        params: &[Value],
        binary: &[String],
    ) -> Result<Vec<WireValue>, SqlFailure>;
    async fn write(&mut self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure>;
}

/// MySQL's duplicate-key error (`ER_DUP_ENTRY`): the row a [`WrittenKeys::skips_duplicate`] write left out.
// @implements CRUD-5-1
const MYSQL_ER_DUP_ENTRY: &str = "1062";

/// `DELETE FROM t WHERE … RETURNING …` of the application's own SQL (mysql-returning.ts `deleteReturning`): the
/// DELETE, and its rows read, and locked, before it ([`WrittenKeys::before`]). The other writes need the primary key
/// of the table, which a text does not say: MySQL is sent their RETURNING, and refuses it. A statement that does not
/// begin with `DELETE` is looked at no further.
// @implements RAW-2-1
fn delete_returning(sql: &str, params: &[Value]) -> Option<(String, WrittenKeys)> {
    let head = sql.trim_start();
    if !head
        .get(..6)
        .is_some_and(|w| w.eq_ignore_ascii_case("delete"))
    {
        return None;
    }
    let words = crate::middleware::sql_words(sql);
    let (delete, from) = (words.first()?, words.get(1)?);
    let gap = |a: usize, b: usize| a < b && sql[a..b].chars().all(char::is_whitespace);
    if crate::middleware::leading_word(sql, &words) != Some("delete")
        || from.0 != "from"
        || !gap(delete.2, from.1)
    {
        return None;
    }
    let table_at = sql.len() - sql[from.2..].trim_start().len();
    let table_end = sql[table_at..]
        .find(char::is_whitespace)
        .map_or(sql.len(), |i| table_at + i);
    if table_at == from.2 || table_end == table_at {
        return None;
    }
    // A word with a whitespace on each side, after the table.
    let spaced = |w: &&(String, usize, usize)| {
        w.1 > table_end
            && sql[..w.1].ends_with(char::is_whitespace)
            && sql[w.2..].starts_with(char::is_whitespace)
    };
    // The last RETURNING with columns after it.
    let (returning, columns) = words.iter().rev().filter(spaced).find_map(|w| {
        let after = sql[w.2..].chars().next().map_or(0, char::len_utf8);
        (w.0 == "returning" && w.2 + after < sql.len()).then(|| (w, &sql[w.2 + after..]))
    })?;
    let end = returning.1
        - sql[..returning.1]
            .chars()
            .next_back()
            .map_or(0, char::len_utf8);
    if !words
        .iter()
        .filter(spaced)
        .any(|w| w.0 == "where" && w.2 < end)
    {
        return None;
    }
    let (table, rest) = (&sql[table_at..table_end], &sql[table_end..end]);
    let keys = WrittenKeys {
        before: Some(KeyRead {
            sql: format!("SELECT {columns} FROM {table}{rest} FOR UPDATE"),
            params: params.to_vec(),
        }),
        counted: true,
        ..WrittenKeys::default()
    };
    Some((sql[delete.1..end].to_string(), keys))
}

/// The rows of a statement MySQL has no RETURNING for: a write given the plan of the keys of the rows it writes
/// ([`ReadSpec::returning`]), and the application's own `DELETE … RETURNING` ([`delete_returning`]), its read and its DELETE
/// in one transaction: the one open on `conn`, or one of their own. `None`: any other statement, which goes as it is written
/// (MySQL answers a RETURNING with its syntax error).
// @implements CRUD-4, RAW-2-1
pub(crate) async fn returned(
    conn: &mut impl MysqlConnection,
    sql: &str,
    params: &[Value],
    read: Option<&ReadSpec>,
) -> Option<Result<Vec<WireValue>, SqlFailure>> {
    if let Some(keys) = read.and_then(|r| r.returning.as_ref()) {
        let binary = read.map_or(&[][..], |r| &r.binary);
        return Some(keys_written(conn, sql, params, keys, binary).await);
    }
    let (delete, keys) = delete_returning(sql, params)?;
    if conn.in_transaction() {
        return Some(keys_written(conn, &delete, params, &keys, &[]).await);
    }
    if let Err(failure) = conn.control("BEGIN").await {
        return Some(Err(failure));
    }
    let rows = keys_written(conn, &delete, params, &keys, &[]).await;
    // The failure of the statement is the one returned; a ROLLBACK a pooled connection fails marks it broken.
    let ended = conn
        .control(if rows.is_ok() { "COMMIT" } else { "ROLLBACK" })
        .await;
    Some(rows.and_then(|rows| ended.map(|()| rows)))
}

/// Run a write on ONE connection, inside its transaction, and return the keys of the rows it wrote as `keys` says
/// (pool-executor.ts `mysqlReturning`). The statements run on `conn` alone, so a read sees the write before COMMIT.
// @implements CRUD-4-1
async fn keys_written(
    conn: &mut impl MysqlConnection,
    sql: &str,
    params: &[Value],
    keys: &WrittenKeys,
    binary: &[String],
) -> Result<Vec<WireValue>, SqlFailure> {
    if let Some(before) = &keys.before {
        let rows = conn.read(&before.sql, &before.params, binary).await?;
        if rows.is_empty() {
            return Ok(rows);
        }
        let wrote = conn.write(sql, params).await?;
        return checked(keys, sql, rows, wrote.changes);
    }
    if !keys.anchor_sql.is_empty() {
        conn.read(&keys.anchor_sql, &[], &[]).await?;
    }
    let Some(duplicates) = &keys.duplicates else {
        return Ok(insert(conn, sql, params, keys, binary, &[])
            .await?
            .unwrap_or_default());
    };
    let of = |first: i64, last: i64, without: &str| {
        [
            Value::Int(first),
            Value::Int(last),
            Value::Str(without.to_owned()),
        ]
    };
    let all = i64::from(u32::MAX);
    if let Some(rows) = insert(conn, sql, params, keys, binary, &of(1, all, "[]")).await? {
        return Ok(rows);
    }
    let (found, left_out) = duplicated(conn, &params[..1], &duplicates.sql).await?;
    if !left_out.is_empty() {
        let without = format!("{left_out:?}");
        if let Some(rows) = insert(conn, sql, params, keys, binary, &of(1, all, &without)).await? {
            return Ok(rows);
        }
    }
    // One is a duplicate by an index that was left out, or of a row written meanwhile.
    let without = format!("{found:?}");
    let length = conn
        .read("SELECT JSON_LENGTH(?) AS n", &params[..1], &[])
        .await?;
    let n = length.first().map_or(Ok(0), |row| integer(row, 0))?;
    let mut written = Vec::new();
    let halves = |first: i64, last: i64| {
        let middle = (first + last) / 2;
        [(middle + 1, last), (first, middle)]
            .into_iter()
            .filter(move |_| first < last)
    };
    let mut left: Vec<(i64, i64)> = halves(1, n).collect();
    while let Some((first, last)) = left.pop() {
        match insert(conn, sql, params, keys, binary, &of(first, last, &without)).await? {
            Some(rows) => written.extend(rows),
            None => left.extend(halves(first, last)),
        }
    }
    Ok(written)
}

/// The cell of a row by its place.
// @implements CRUD-5-1
fn cell(row: &WireValue, at: usize) -> Option<&WireValue> {
    match row {
        WireValue::Row(row) => row.entries.get(at).map(|(_, value)| value),
        _ => None,
    }
}

// @implements CRUD-5-1
fn integer(row: &WireValue, at: usize) -> Result<i64, SqlFailure> {
    match cell(row, at) {
        Some(WireValue::Int(n)) => Ok(*n),
        Some(WireValue::Bool(b)) => Ok(i64::from(*b)),
        other => Err(SqlFailure::driver(format!(
            "MySQL: an integer was asked for, and {other:?} was read"
        ))),
    }
}

/// The numbers of the records of `list`, the JSON the write takes, that have the key of a row, and of those with a record
/// before them that is not left out. `ask` is [`WrittenKeys::duplicates`].
// @implements CRUD-5-1
async fn duplicated(
    conn: &mut impl MysqlConnection,
    list: &[Value],
    ask: &str,
) -> Result<(Vec<i64>, Vec<i64>), SqlFailure> {
    let answer = conn.read(ask, &[], &[]).await?;
    let (mut found, mut left_out) = (Vec::new(), Vec::new());
    let Some(WireValue::Str(statement)) = answer.first().and_then(|row| cell(row, 0)) else {
        return Ok((found, left_out));
    };
    let rows = conn.read(&write_scales(statement, list), list, &[]).await?;
    let mut taken = std::collections::HashSet::new();
    for row in &rows {
        let (n, is_found) = (integer(row, 0)?, integer(row, 1)? != 0);
        let keys = match cell(row, 2) {
            Some(WireValue::Str(keys)) => keys.as_ref(),
            _ => "",
        };
        if is_found {
            found.push(n);
        }
        if is_found || keys.split(',').any(|k| taken.contains(k)) {
            left_out.push(n);
        } else {
            taken.extend(keys.split(','));
        }
    }
    Ok((found, left_out))
}

/// Unless the write must write as many rows as were read (`counted`), and wrote `affected`: `rows`.
// @implements CRUD-4-1
fn checked(
    keys: &WrittenKeys,
    sql: &str,
    rows: Vec<WireValue>,
    affected: i64,
) -> Result<Vec<WireValue>, SqlFailure> {
    if keys.counted && rows.len() as i64 != affected {
        let head: String = sql.chars().take(60).collect();
        return Err(SqlFailure::driver(format!(
            "MySQL: the write wrote {affected} row(s), and {} key(s) were read: '{head}…'",
            rows.len()
        )));
    }
    Ok(rows)
}

/// Insert the records `of` says ([`WrittenKeys::duplicates`]), and the keys of the rows. `None`: a duplicate key, and nothing is written.
// @implements CRUD-4, CRUD-5-1
async fn insert(
    conn: &mut impl MysqlConnection,
    sql: &str,
    params: &[Value],
    keys: &WrittenKeys,
    binary: &[String],
    of: &[Value],
) -> Result<Option<Vec<WireValue>>, SqlFailure> {
    let wrote = match conn.write(sql, &[params, of].concat()).await {
        Ok(wrote) => wrote,
        // Only the statement is rolled back.
        Err(e) if keys.skips_duplicate && e.db_code().as_deref() == Some(MYSQL_ER_DUP_ENTRY) => {
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    if keys.duplicates.is_some() && wrote.changes == 0 {
        return Ok(Some(Vec::new())); // It left out every record.
    }
    let id = wrote.last_insert_rowid;
    if let Some(after) = &keys.after {
        let bound = if keys.anchor_sql.is_empty() {
            [&after.params, of].concat()
        } else {
            vec![Value::Int(id)]
        };
        let rows = conn.read(&after.sql, &bound, binary).await?;
        return checked(keys, sql, rows, wrote.changes).map(Some);
    }
    let names = std::iter::once(keys.id_column.as_str()).filter(|c| !c.is_empty());
    let entries = intern_wire_keys(names)
        .into_iter()
        .map(|name| (name.into(), WireValue::Int(id)))
        .collect();
    Ok(Some(vec![WireValue::Row(WireRow { entries })]))
}

/// What a transaction-control statement leaves on its connection: `Some(true)` a transaction open (BEGIN, START
/// TRANSACTION, a COMMIT / ROLLBACK `AND CHAIN`), `Some(false)` none (`COMMIT [WORK] [AND NO CHAIN]`, the same of
/// ROLLBACK), `None` as it was (a ROLLBACK to a savepoint, a SET, a SAVEPOINT). A form of COMMIT / ROLLBACK not
/// named here leaves it as it was, so a transaction open before it is seen open after it.
// @implements TX-10
pub(crate) fn tx_effect(sql: &str) -> Option<bool> {
    let words: Vec<String> = sql
        .trim()
        .trim_end_matches(';')
        .split_ascii_whitespace()
        .map(str::to_ascii_uppercase)
        .collect();
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["BEGIN", ..] | ["START", "TRANSACTION", ..] => Some(true),
        ["COMMIT" | "ROLLBACK", rest @ ..] => match rest.strip_prefix(&["WORK"]).unwrap_or(rest) {
            [] | ["AND", "NO", "CHAIN"] => Some(false),
            ["AND", "CHAIN"] => Some(true),
            _ => None,
        },
        _ => None,
    }
}
