[API](../README.md) / PostgresOptions

# Class: PostgresOptions

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The PostgreSQL-only connection settings (the TS ``DBConfig.postgres``). ``ssl`` connects over TLS only,
whatever ``PGSSLMODE`` says; without it libpq reads ``PGSSLMODE`` and its other environment variables.

## Extends

- `NamedTuple`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl?` | `Optional[`[`PostgresSsl`](../classes/PostgresSsl.md)`]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |

