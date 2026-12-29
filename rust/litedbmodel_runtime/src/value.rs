//! The values a statement binds ([`Value`]) and the rows it reads ([`Row`]).

use crate::cell::{WireRow, WireValue};
use crate::errors::SqlFailure;

/// A value a statement binds, or a column's value.
// @implements API-1
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Arr(Vec<Value>),
    /// Key / value pairs, in the order they were inserted.
    Obj(Vec<(String, Value)>),
}

// @implements API-1
impl Value {
    // @implements API-1
    pub(crate) fn type_name(&self) -> &'static str {
        match self {
            Value::Null => "null",
            Value::Bool(_) => "bool",
            Value::Int(_) => "int",
            Value::Float(_) => "float",
            Value::Str(_) => "string",
            Value::Arr(_) => "arr",
            Value::Obj(_) => "obj",
        }
    }
}

// @implements API-1
impl From<WireValue> for Value {
    // @implements API-1
    fn from(w: WireValue) -> Self {
        match w {
            WireValue::Str(s) => Value::Str(s.into_owned()),
            WireValue::Int(n) => Value::Int(n),
            WireValue::Float(f) => Value::Float(f),
            WireValue::Bool(b) => Value::Bool(b),
            WireValue::Null => Value::Null,
            WireValue::Row(r) => Value::Obj(
                r.entries
                    .into_iter()
                    .map(|(k, v)| (k.into_owned(), v.into()))
                    .collect(),
            ),
            WireValue::List(l) => Value::Arr(l.items.into_iter().map(Value::from).collect()),
        }
    }
}

// @implements API-1
impl From<Value> for WireValue {
    // @implements API-1
    fn from(v: Value) -> Self {
        match v {
            Value::Null => WireValue::Null,
            Value::Bool(b) => WireValue::Bool(b),
            Value::Int(n) => WireValue::Int(n),
            Value::Float(f) => WireValue::Float(f),
            Value::Str(s) => WireValue::Str(s.into()),
            Value::Arr(items) => WireValue::List(crate::cell::WireList {
                items: items.into_iter().map(WireValue::from).collect(),
            }),
            Value::Obj(pairs) => WireValue::Row(WireRow {
                entries: pairs
                    .into_iter()
                    .map(|(k, v)| (k.into(), v.into()))
                    .collect(),
            }),
        }
    }
}

/// One row, as [`crate::raw_query`] returns it and a middleware receives it.
// @implements API-1
#[derive(Debug, Clone, PartialEq)]
pub struct Row(WireValue);

// @implements API-1
impl Row {
    /// A row of these columns: the one a middleware returns in place of the statement's own.
    // @implements API-1
    pub fn new<K: Into<String>>(columns: impl IntoIterator<Item = (K, Value)>) -> Self {
        Row(WireValue::Row(WireRow {
            entries: columns
                .into_iter()
                .map(|(k, v)| (k.into().into(), v.into()))
                .collect(),
        }))
    }

    /// The value of a column. Fails when the row has no such column, or its value is not a `T`. Of two columns of one
    /// name it is the later one's.
    // @implements API-1
    pub fn get<T: FromColumn>(&self, column: &str) -> Result<T, SqlFailure> {
        let failed = |message: String| SqlFailure {
            wrapped: None,
            kind: "driver_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message,
        };
        let cell = match &self.0 {
            WireValue::Row(r) => r.entries.iter().rfind(|(name, _)| name == column),
            _ => None,
        };
        let (_, value) = cell.ok_or_else(|| failed(format!("the row has no column {column}")))?;
        let value = Value::from(value.clone());
        let found = value.type_name();
        T::from_column(value).ok_or_else(|| {
            let wanted = std::any::type_name::<T>();
            failed(format!("column {column} is a {found}, not a {wanted}"))
        })
    }

    // @implements API-1
    pub(crate) fn from_wire(rows: Vec<WireValue>) -> Vec<Row> {
        rows.into_iter().map(Row).collect()
    }

    // @implements API-1
    pub(crate) fn into_wire(rows: Vec<Row>) -> Vec<WireValue> {
        rows.into_iter().map(|row| row.0).collect()
    }
}

/// A type [`Row::get`] reads a column as.
// @implements API-1
pub trait FromColumn: Sized {
    /// `None` when the value is not one of this type.
    // @implements API-1
    fn from_column(value: Value) -> Option<Self>;
}

// @implements API-1
macro_rules! from_column {
    ($($ty:ty: $variant:ident),*) => {$(
        impl FromColumn for $ty {
            fn from_column(value: Value) -> Option<Self> {
                match value {
                    Value::$variant(v) => Some(v),
                    _ => None,
                }
            }
        }
    )*};
}
// @implements API-1
from_column!(bool: Bool, i64: Int, f64: Float, String: Str);

// @implements API-1
impl FromColumn for Value {
    // @implements API-1
    fn from_column(value: Value) -> Option<Self> {
        Some(value)
    }
}

// @implements API-1
impl<T: FromColumn> FromColumn for Option<T> {
    // @implements API-1
    fn from_column(value: Value) -> Option<Self> {
        match value {
            Value::Null => Some(None),
            v => T::from_column(v).map(Some),
        }
    }
}

// @implements API-1
impl<T: FromColumn> FromColumn for Vec<T> {
    // @implements API-1
    fn from_column(value: Value) -> Option<Self> {
        match value {
            Value::Arr(items) => items.into_iter().map(T::from_column).collect(),
            _ => None,
        }
    }
}
