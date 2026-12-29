//! A PostgreSQL server that answers from memory: a driver connects to it as to any other, and gets the rows of
//! `.rows.json` in PostgreSQL's binary format. Once the statements are prepared it allocates nothing.

use crate::layers::{text, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::{Arc, Mutex};

// @implements BENCH-2
struct Answer {
    /// ParameterDescription, and RowDescription or NoData.
    description: Vec<u8>,
    /// The DataRows, and CommandComplete.
    rows: Vec<u8>,
}

/// The parameters of the last statement that was run, as the driver encoded them.
// @implements BENCH-2
pub type Sent = Arc<Mutex<Vec<u8>>>;

/// Listen in the directory `dir`, as the port 5432 of the host `dir`.
// @implements BENCH-2
pub fn serve(answers: &Value, dir: &str) -> Sent {
    let mut by_text = HashMap::new();
    for op in answers["ops"].as_object().unwrap().values() {
        for s in op["statements"].as_array().unwrap() {
            let sql = dollar(&text(&s["sql"]));
            let answer = answer(&sql, s);
            by_text.insert(sql, answer);
        }
    }
    // The statements of a transaction, for a driver that prepares them too.
    for sql in ["BEGIN", "COMMIT", "ROLLBACK"] {
        let (mut description, mut rows) = (Vec::new(), Vec::new());
        message(&mut description, b't', |out| out.extend([0; 2]));
        message(&mut description, b'n', |_| {});
        message(&mut rows, b'C', |out| {
            out.extend(format!("{sql}\0").as_bytes())
        });
        by_text.insert(sql.to_string(), Answer { description, rows });
    }
    let (by_text, sent) = (Arc::new(by_text), Sent::default());
    let listener = UnixListener::bind(format!("{dir}/.s.PGSQL.5432")).unwrap();
    let given = sent.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let (by_text, sent) = (by_text.clone(), given.clone());
            std::thread::spawn(move || session(stream.unwrap(), &by_text, &sent));
        }
    });
    sent
}

/// `sql` with PostgreSQL's placeholders.
// @implements BENCH-2
pub fn dollar(sql: &str) -> String {
    let mut parts = sql.split('?');
    let mut out = parts.next().unwrap().to_string();
    for (i, part) in parts.enumerate() {
        out += &format!("${}{part}", i + 1);
    }
    out
}

// @implements BENCH-2
fn message(out: &mut Vec<u8>, kind: u8, body: impl FnOnce(&mut Vec<u8>)) {
    out.push(kind);
    let at = out.len();
    out.extend([0; 4]);
    body(out);
    let len = (out.len() - at) as i32;
    out[at..at + 4].copy_from_slice(&len.to_be_bytes());
}

/// The oid and the size of a column type of `.rows.json`.
// @implements BENCH-2
fn column_type(name: &str) -> (i32, i16) {
    match name {
        "int2" => (21, 2),
        "int4" => (23, 4),
        "timestamp" => (1114, 8),
        _ => (1043, -1),
    }
}

// @implements BENCH-2
fn answer(sql: &str, statement: &Value) -> Answer {
    let columns = statement["columns"].as_array().unwrap();
    let mut description = Vec::new();
    // bigint, bigint[], json, varchar[] or varchar: what the statements of the bench take.
    let param = |before: &str, after: &str| match after {
        _ if before.ends_with("LIMIT ") => 20,
        a if a.starts_with("::bigint[]") => 1016,
        a if a.starts_with("::json") => 114,
        _ if sql.contains("UNNEST") => 1015,
        _ => 1043,
    };
    let parts: Vec<&str> = sql.split('$').collect();
    let params: Vec<i32> = (parts.windows(2))
        .map(|p| param(p[0], &p[1][1..]))
        .collect();
    message(&mut description, b't', |out| {
        out.extend((params.len() as i16).to_be_bytes());
        params.iter().for_each(|oid| out.extend(oid.to_be_bytes()));
    });
    let mut rows = Vec::new();
    if columns.is_empty() {
        message(&mut description, b'n', |_| {});
    } else {
        message(&mut description, b'T', |out| {
            out.extend((columns.len() as i16).to_be_bytes());
            for column in columns {
                let (oid, size) = column_type(column["type"].as_str().unwrap());
                out.extend(text(&column["name"]).as_bytes());
                out.extend([0; 7]); // the end of the name, and no table and column number
                out.extend(oid.to_be_bytes());
                out.extend(size.to_be_bytes());
                out.extend((-1i32).to_be_bytes());
                out.extend(0i16.to_be_bytes());
            }
        });
    }
    for row in statement["rows"].as_array().unwrap() {
        message(&mut rows, b'D', |out| {
            out.extend((columns.len() as i16).to_be_bytes());
            for (cell, column) in row.as_array().unwrap().iter().zip(columns) {
                let bytes = match column["type"].as_str().unwrap() {
                    "int2" => (cell.as_i64().unwrap() as i16).to_be_bytes().to_vec(),
                    "int4" => (cell.as_i64().unwrap() as i32).to_be_bytes().to_vec(),
                    "timestamp" => microseconds(cell.as_str().unwrap()).to_be_bytes().to_vec(),
                    _ => text(cell).into_bytes(),
                };
                out.extend((bytes.len() as i32).to_be_bytes());
                out.extend(bytes);
            }
        });
    }
    let affected = &statement["affected"];
    let tag = if columns.is_empty() {
        "INSERT 0"
    } else {
        "SELECT"
    };
    message(&mut rows, b'C', |out| {
        out.extend(format!("{tag} {affected}\0").as_bytes())
    });
    Answer { description, rows }
}

/// A timestamp as PostgreSQL sends it: the microseconds since 2000.
// @implements BENCH-2
fn microseconds(at: &str) -> i64 {
    let parse = |s: &str| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").unwrap();
    (parse(at) - parse("2000-01-01 00:00:00"))
        .num_microseconds()
        .unwrap()
}

/// The text at the start of `body`, and what follows it.
// @implements BENCH-2
fn text_at(body: &[u8]) -> (&str, &[u8]) {
    let end = body.iter().position(|b| *b == 0).unwrap();
    (std::str::from_utf8(&body[..end]).unwrap(), &body[end + 1..])
}

// @implements BENCH-2
fn session(mut stream: UnixStream, answers: &HashMap<String, Answer>, sent: &Sent) {
    let mut head = [0u8; 5];
    let mut body = vec![0u8; 1 << 20];
    let mut out: Vec<u8> = Vec::with_capacity(1 << 20);
    let mut prepared: HashMap<String, &Answer> = HashMap::new();
    let mut bound: Option<&Answer> = None;
    // The startup message has no type.
    stream.read_exact(&mut head[1..]).unwrap();
    let mut kind = 0;
    loop {
        let len = i32::from_be_bytes(head[1..].try_into().unwrap()) as usize - 4;
        if stream.read_exact(&mut body[..len]).is_err() {
            return;
        }
        let body = &body[..len];
        match kind {
            0 => {
                message(&mut out, b'R', |out| out.extend([0; 4]));
                message(&mut out, b'Z', |out| out.push(b'I'));
            }
            b'P' => {
                let (name, rest) = text_at(body);
                let sql = text_at(rest).0;
                let answer = answers.get(sql);
                let answer = answer.unwrap_or_else(|| panic!("no answer is held for: {sql}"));
                prepared.insert(name.to_string(), answer);
                message(&mut out, b'1', |_| {});
            }
            b'D' => out.extend(&prepared[text_at(&body[1..]).0].description),
            b'B' => {
                let (name, params) = text_at(text_at(body).1);
                bound = Some(prepared[name]);
                // Of the parameters: their formats, then their count, then each.
                let formats = u16::from_be_bytes([params[0], params[1]]) as usize;
                if params[2 + formats * 2..4 + formats * 2] != [0, 0] {
                    let mut sent = sent.lock().unwrap();
                    sent.clear();
                    sent.extend(params);
                }
                message(&mut out, b'2', |_| {});
            }
            b'E' => out.extend(&bound.unwrap().rows),
            b'C' => message(&mut out, b'3', |_| {}),
            b'S' => message(&mut out, b'Z', |out| out.push(b'I')),
            b'Q' => {
                message(&mut out, b'C', |out| out.extend(body));
                message(&mut out, b'Z', |out| out.push(b'I'));
            }
            b'X' => return,
            other => panic!("the message {} is not of this bench", other as char),
        }
        if matches!(kind, 0 | b'S' | b'Q') {
            stream.write_all(&out).unwrap();
            out.clear();
        }
        if stream.read_exact(&mut head).is_err() {
            return;
        }
        kind = head[0];
    }
}
