[API](../README.md) / MysqlOptions

# Class: MysqlOptions

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The MySQL-only connection security settings (the TS ``DBConfig.mysql2``). ``ssl`` connects over TLS,
and a server without TLS fails the connection. ``server_public_key`` is the server's trusted RSA public
key (PEM text), which encrypts the password of a connection without TLS. ``allow_public_key_retrieval``
lets the driver ask the server for that key: PyMySQL does so whenever it needs the key and cannot be told
not to, so ``None`` and ``True`` are that, and ``False`` fails the pool unless ``ssl`` or
``server_public_key`` keeps it from asking.

## Extends

- `NamedTuple`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl?` | `Optional[`[`MysqlSsl`](../classes/MysqlSsl.md)`]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |
| <a id="server_public_key"></a> `server_public_key?` | `Optional[str]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |
| <a id="allow_public_key_retrieval"></a> `allow_public_key_retrieval?` | `Optional[bool]` |  | [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py) |

