//! A MySQL server that answers from memory: the writes of `.rows.json`, with the numbers of rows and the insert id it
//! holds. Once the statements are prepared it allocates nothing.

use crate::layers::{text, Value};
use crate::server::Sent;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::Arc;

/// Version 10 of the protocol, a server of version 8.0 with none but the capabilities the answers here need:
/// LONG_PASSWORD, PROTOCOL_41 and DEPRECATE_EOF.
// @implements BENCH-2
const HANDSHAKE: &[u8] =
    b"\x0a8.0.0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\x01\x02\x2d\x02\0\0\x01\0\0\0\0\0\0\0\0\0\0\0";
/// The definition of a parameter: empty names, and the type VAR_STRING.
// @implements BENCH-2
const PARAM: &[u8] = b"\0\0\0\0\0\0\x0c\x2d\0\0\0\0\0\xfd\0\0\0\0\0";
// @implements BENCH-2
const NOTHING: [u8; 2] = [0, 0];

/// Listen on a port of the loopback, and give its number.
// @implements BENCH-2
pub fn serve(answers: &Value) -> (u16, Sent) {
    // Of a write, by its text: the number of rows, and the insert id. Both are of one byte.
    let mut by_text = HashMap::new();
    let insert_id = answers["insertId"].as_u64().unwrap() as u8;
    for op in answers["ops"].as_object().unwrap().values() {
        for s in op["statements"].as_array().unwrap() {
            let affected = s["affected"].as_u64().unwrap() as u8;
            by_text.insert(text(&s["sql"]), [affected, insert_id]);
        }
    }
    let (by_text, sent) = (Arc::new(by_text), Sent::default());
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let given = sent.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let (by_text, sent) = (by_text.clone(), given.clone());
            std::thread::spawn(move || session(stream.unwrap(), &by_text, &sent));
        }
    });
    (port, sent)
}

/// A packet, numbered after those before it.
// @implements BENCH-2
fn packet(out: &mut Vec<u8>, number: &mut u8, body: &[&[u8]]) {
    let len = body.iter().map(|b| b.len()).sum::<usize>() as u32;
    out.extend(&len.to_le_bytes()[..3]);
    out.push(*number);
    body.iter().for_each(|b| out.extend(*b));
    *number += 1;
}

/// The packet of a statement that ran, in an open transaction and without a warning.
// @implements BENCH-2
fn ok(out: &mut Vec<u8>, number: &mut u8, wrote: [u8; 2]) {
    packet(out, number, &[&[0], &wrote, &[3, 0, 0, 0]]);
}

// @implements BENCH-2
fn session(mut stream: TcpStream, answers: &HashMap<String, [u8; 2]>, sent: &Sent) {
    stream.set_nodelay(true).unwrap();
    let mut head = [0u8; 4];
    let mut body = vec![0u8; 1 << 16];
    let mut out: Vec<u8> = Vec::with_capacity(1 << 16);
    let mut prepared: Vec<[u8; 2]> = Vec::new();
    packet(&mut out, &mut 0, &[HANDSHAKE]);
    let mut greeted = false;
    loop {
        stream.write_all(&out).unwrap();
        out.clear();
        if stream.read_exact(&mut head).is_err() {
            return;
        }
        let len = u32::from_le_bytes([head[0], head[1], head[2], 0]) as usize;
        stream.read_exact(&mut body[..len]).unwrap();
        let mut number = head[3] + 1;
        match body[0] {
            _ if !greeted => {
                greeted = true;
                ok(&mut out, &mut number, NOTHING);
            }
            0x01 => return,
            // A statement of the connection or of a transaction.
            0x03 => ok(&mut out, &mut number, NOTHING),
            0x16 => {
                let sql = std::str::from_utf8(&body[1..len]).unwrap();
                let wrote = answers.get(sql);
                prepared.push(*wrote.unwrap_or_else(|| panic!("no answer is held for: {sql}")));
                let id = (prepared.len() as u32).to_le_bytes();
                let params = sql.matches('?').count();
                let counts = [0, 0, params as u8, 0, 0, 0, 0];
                packet(&mut out, &mut number, &[&[0], &id, &counts]);
                for _ in 0..params {
                    packet(&mut out, &mut number, &[PARAM]);
                }
            }
            0x17 => {
                let id = u32::from_le_bytes(body[1..5].try_into().unwrap());
                let mut sent = sent.lock().unwrap();
                sent.clear();
                sent.extend(&body[5..len]);
                ok(&mut out, &mut number, prepared[id as usize - 1]);
            }
            other => panic!("the command {other} is not of this bench"),
        }
    }
}
