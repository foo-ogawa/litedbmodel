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
