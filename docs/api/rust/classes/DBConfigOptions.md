[API](../README.md) / DBConfigOptions

# Struct: DBConfigOptions

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

What [`DBModel::set_config`] and [`DBModel::create_db_base`] take besides the connection (the TypeScript
`DBConfigOptions`).

## Implements

- `Clone`
- `Default`
- `Debug`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="connection"></a> `connection` | `Option<String>` | The name of the database [`DBModel::create_db_base`] registers: the name a model's `connection` and a statement carry. [`DBModel::set_config`] configures the default database. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="writer_config"></a> `writer_config` | `Option<`[`DBConfig`](../classes/DBConfig.md)`>` | A separate writer database: reads go to `DBConfig`, writes to this one. A field this one leaves out (`None`, an empty `database`) is `DBConfig`'s. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="logger"></a> `logger` | `Option<std::sync::Arc<dyn`[`LogReceiver`](../interfaces/LogReceiver.md)`>>` | Receives the library's log messages. The process has one: [`DBModel::set_config`] takes it. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |

