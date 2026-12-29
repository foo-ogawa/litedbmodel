//! A statement of generated code with a DECIMAL list has its mark removed and its scales written, on a read with no hook too.

use litedbmodel_runtime::generated::{query, BehaviorError, Field, Param, Reader};
use litedbmodel_runtime::{for_driver, with_ambient_context, SqliteDriver};

const NAME: &[Field] = &[Field {
    name: "name",
    kind: "string",
    nullable: false,
    optional: false,
    children: &[],
}];

// @verifies SQL-2
#[test]
fn a_read_without_a_hook_writes_the_scales_of_its_decimal_lists() {
    let driver = SqliteDriver::in_memory(&[]).unwrap();
    with_ambient_context(&for_driver(&driver), || {
        let sql =
            "/*d*/SELECT value AS name FROM json_each(?) WHERE CAST(value AS DECIMAL(65,s)) > 1";
        let rows = query(
            sql,
            vec![Param::from(vec![String::from("1.5"), String::from("0.5")])],
            "",
            "",
            0,
            0,
            None,
            NAME,
            |r: &Reader<'_>| Ok::<_, BehaviorError>(r.text(0).unwrap()),
        )
        .unwrap();
        assert_eq!(rows, ["1.5"]);
    });
}
