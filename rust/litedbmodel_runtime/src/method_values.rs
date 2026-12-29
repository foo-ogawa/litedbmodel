//! What a method hook reads and sets of a statement: the values it writes and the rows it gave
//! ([`crate::middleware::MethodCall`]).

use crate::cell::{WireList, WireRow, WireValue};
use crate::leaves::field_mut;

/// The statement of a [`crate::middleware::MethodCall`], as the hooks set it.
// @implements GEN-13
#[derive(Default)]
pub(crate) struct MethodValues {
    /// The model with the kind: `User.create`.
    name: String,
    /// Where the values of the columns are, as the emitter wrote them (`places` of src/scp/emit/emitter.ts).
    places: String,
    /// One param is the list of a column's values, one for each record.
    batch: bool,
    params: Vec<WireValue>,
    parts: Option<Vec<WireRow>>,
    /// The list of the records of a batch, once a hook set a value of them.
    records: Option<WireValue>,
    rows: Vec<WireValue>,
    /// A hook gave the rows.
    given: bool,
    /// The statement gives no rows a hook could replace.
    rowless: bool,
    /// The first thing a hook set that cannot be. It fails the operation.
    failed: Option<String>,
}

/// Where a value is: a field of the records, or a param — of the statement itself, or of an item of a part.
// @implements GEN-13
#[derive(Clone, Copy)]
enum Place {
    Records,
    Param(usize),
    Item {
        part: usize,
        item: usize,
        param: usize,
    },
}

// @implements GEN-13
fn field<'r>(row: &'r WireRow, name: &str) -> &'r WireValue {
    let found = row.entries.iter().find(|(k, _)| k == name);
    found.map_or(&WireValue::Null, |(_, v)| v)
}

// @implements GEN-13
fn items(list: &WireValue) -> &[WireValue] {
    match list {
        WireValue::List(l) => &l.items,
        _ => &[],
    }
}

// @implements GEN-13
fn params_of(item: &WireValue) -> &[WireValue] {
    match item {
        WireValue::Row(r) => items(field(r, "params")),
        _ => &[],
    }
}

/// Whether a param is the list of the records of a batch: no other param is a list of rows.
// @implements GEN-13
fn is_records(p: &WireValue) -> bool {
    matches!(items(p).first(), Some(WireValue::Row(_)))
}

/// `records` for the list of them among `params`.
// @implements GEN-13
fn put_records(params: &mut WireValue, records: &WireValue) {
    if let WireValue::List(l) = params {
        put(&mut l.items, records);
    }
}

// @implements GEN-13
fn put(params: &mut [WireValue], records: &WireValue) {
    for p in params.iter_mut().filter(|p| is_records(p)) {
        *p = records.clone();
    }
}

// @implements GEN-13
impl MethodValues {
    // @implements GEN-13
    pub(crate) fn new(name: &str, places: &str) -> Self {
        MethodValues {
            places: places.to_string(),
            batch: name.ends_with(".createMany") || name.ends_with(".updateMany"),
            name: name.to_string(),
            rowless: places.ends_with('!'),
            ..MethodValues::default()
        }
    }

    /// The statement the hooks run around. `rowless`: it gives a number, not rows.
    // @implements GEN-13
    pub(crate) fn begin(
        &mut self,
        params: Vec<WireValue>,
        parts: Option<Vec<WireRow>>,
        rowless: bool,
    ) {
        (self.params, self.parts) = (params, parts);
        self.rowless |= rowless;
    }

    /// The params and the parts of the statement, with the values the hooks set.
    // @implements GEN-13
    pub(crate) fn statement(&self) -> (Vec<WireValue>, Option<Vec<WireRow>>) {
        (self.params.clone(), self.parts.clone())
    }

    /// The reads of the `keys` record of a write on MySQL take the records the hooks set too.
    // @implements GEN-13, CRUD-4-1
    pub(crate) fn set_keys(&self, keys: &mut WireRow) {
        let Some(records) = &self.records else { return };
        for name in ["before", "after", "duplicates"] {
            if let Some(WireValue::Row(read)) = field_mut(keys, name) {
                if let Some(params) = field_mut(read, "params") {
                    put_records(params, records);
                }
            }
        }
    }

    /// The statement gave `rows`.
    // @implements GEN-13
    pub(crate) fn gave(&mut self, rows: Vec<WireValue>) {
        (self.rows, self.given) = (rows, false);
    }

    // @implements GEN-13
    pub(crate) fn rows(&self) -> &[WireValue] {
        &self.rows
    }

    /// The rows of the operation: a hook's, or, when the statement `ran`, its own.
    // @implements GEN-13
    pub(crate) fn take_rows(&mut self, ran: bool) -> Option<Vec<WireValue>> {
        (ran || self.given).then(|| std::mem::take(&mut self.rows))
    }

    // @implements GEN-13
    pub(crate) fn failed(&self) -> Option<String> {
        self.failed.clone()
    }

    // @implements GEN-13
    pub(crate) fn fail(&mut self, why: String) {
        let why = format!("litedbmodel middleware: {} {why}", self.name);
        self.failed.get_or_insert(why);
    }

    // @implements GEN-13
    pub(crate) fn set_rows(&mut self, rows: Vec<WireValue>) -> Result<(), String> {
        (self.rows, self.given) = (rows, true);
        if self.rowless {
            return Err("gives back no rows of its statement to replace".to_string());
        }
        Ok(())
    }

    // @implements GEN-13
    pub(crate) fn values(&self, column: &str) -> Option<Vec<WireValue>> {
        let (place, _, in_hex) = self.place(column)?;
        let values = self.values_at(place, column);
        if !in_hex {
            return Some(values);
        }
        Some(values.iter().map(crate::cast::base64_of_hex).collect())
    }

    // @implements GEN-13
    pub(crate) fn set(&mut self, column: &str, mut values: Vec<WireValue>) -> Result<(), String> {
        let refused = |why: String| format!("cannot set {column}: {why}");
        let (place, settable, in_hex) = self
            .place(column)
            .ok_or_else(|| refused("the statement has no value of the column".to_string()))?;
        if !settable {
            return Err(refused(
                "the value is a key of the statement, or some records leave it out".to_string(),
            ));
        }
        let count = self.values_at(place, column).len();
        if values.len() != 1 && values.len() != count {
            return Err(refused(format!(
                "{} values for {count} records",
                values.len()
            )));
        }
        if values.len() == 1 {
            values = vec![values.remove(0); count];
        }
        if in_hex {
            for value in &mut values {
                match value {
                    WireValue::Null => {}
                    WireValue::Str(text) => {
                        *text = crate::leaves::hex_text(text)
                            .map_err(|e| refused(e.message))?
                            .into();
                    }
                    _ => return Err(refused("bytes are given as a base64 text".to_string())),
                }
            }
        }
        if let Place::Records = place {
            self.set_records(column, values);
            return Ok(());
        }
        let value = if self.batch {
            WireValue::List(WireList { items: values })
        } else {
            values.remove(0)
        };
        match place {
            Place::Records => unreachable!("set above"),
            Place::Param(at) => self.params[at] = value,
            Place::Item { part, item, param } => {
                let part = &mut self.parts.as_mut().expect("the place is in a part")[part];
                if let Some(WireValue::List(items)) = field_mut(part, "items") {
                    if let WireValue::Row(item) = &mut items.items[item] {
                        if let Some(WireValue::List(params)) = field_mut(item, "params") {
                            params.items[param] = value;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    // @implements GEN-13
    fn set_records(&mut self, column: &str, values: Vec<WireValue>) {
        let mut records = self.records().to_vec();
        for (record, value) in records.iter_mut().zip(values) {
            if let WireValue::Row(row) = record {
                if let Some(cell) = field_mut(row, column) {
                    *cell = value;
                }
            }
        }
        let records = WireValue::List(WireList { items: records });
        put(&mut self.params, &records);
        for part in self.parts.iter_mut().flatten() {
            if let Some(params) = field_mut(part, "tailParams") {
                put_records(params, &records);
            }
        }
        self.records = Some(records);
    }

    /// Where the value of `column` is, whether a hook can set it, and whether it is bytes in hex.
    // @implements GEN-13
    fn place(&self, column: &str) -> Option<(Place, bool, bool)> {
        for place in self.places.split(',') {
            let Some(end) = place.find(['=', '!']) else {
                continue;
            };
            if end == 0 || &place[..end] != column {
                continue;
            }
            let at = place[end + 1..].trim_end_matches('x');
            let found = if at == "@" {
                (!self.records().is_empty()).then_some(Place::Records)
            } else {
                at.parse().ok().and_then(|n| self.param_at(n))
            };
            return found.map(|found| (found, place.as_bytes()[end] == b'=', place.ends_with('x')));
        }
        None
    }

    /// The param numbered `n` through the whole statement; `None` when this call leaves it out.
    // @implements GEN-13
    fn param_at(&self, mut n: usize) -> Option<Place> {
        if n < self.params.len() {
            return Some(Place::Param(n));
        }
        n -= self.params.len();
        for (part, p) in self.parts.iter().flatten().enumerate() {
            for (item, i) in items(field(p, "items")).iter().enumerate() {
                let count = params_of(i).len();
                if n < count {
                    let skipped = matches!(i, WireValue::Row(r) if *field(r, "skipped") == WireValue::Bool(true));
                    return (!skipped).then_some(Place::Item {
                        part,
                        item,
                        param: n,
                    });
                }
                n -= count;
            }
            n = n.checked_sub(items(field(p, "tailParams")).len())?;
        }
        None
    }

    // @implements GEN-13
    fn values_at(&self, place: Place, column: &str) -> Vec<WireValue> {
        let value = match place {
            Place::Records => {
                let cell = |r: &WireValue| match r {
                    WireValue::Row(r) => field(r, column).clone(),
                    _ => WireValue::Null,
                };
                return self.records().iter().map(cell).collect();
            }
            Place::Param(at) => &self.params[at],
            Place::Item { part, item, param } => {
                let part = &self.parts.as_ref().expect("the place is in a part")[part];
                &params_of(&items(field(part, "items"))[item])[param]
            }
        };
        if self.batch {
            items(value).to_vec()
        } else {
            vec![value.clone()]
        }
    }

    /// The records of a batch, which a param of the statement or of one of its parts is.
    // @implements GEN-13
    fn records(&self) -> &[WireValue] {
        let parts = self.parts.iter().flatten();
        let tails = parts.flat_map(|p| items(field(p, "tailParams")));
        let found = self.params.iter().chain(tails).find(|p| is_records(p));
        found.map_or(&[], items)
    }
}
