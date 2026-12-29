//! A cell and a row of a statement, as the runtime passes them on: from a driver to a middleware, which sees them as rows, and
//! to the text of a JSON param.

use std::borrow::Cow;

#[derive(Debug, Clone, PartialEq)]
pub enum WireValue {
    Str(Cow<'static, str>),
    Int(i64),
    Float(f64),
    Bool(bool),
    Null,
    Row(WireRow),
    List(WireList),
}
#[derive(Debug, Clone, PartialEq)]
pub struct WireRow {
    pub entries: Vec<(Cow<'static, str>, WireValue)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireList {
    pub items: Vec<WireValue>,
}

impl WireValue {
    pub fn int(n: i64) -> Self {
        WireValue::Int(n)
    }
    pub fn float(n: f64) -> Self {
        WireValue::Float(n)
    }
}
impl WireRow {
    pub fn take(&mut self, key: &str) -> Option<WireValue> {
        let i = self.entries.iter().position(|(k, _)| k == key)?;
        Some(self.entries.swap_remove(i).1)
    }
}
