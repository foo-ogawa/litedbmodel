[API](../README.md) / LogReceiver

# Interface: LogReceiver

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

What ``DBModel.set_config(..., logger=...)`` takes: an object with these four methods, each taking a
message and arguments — a standard ``logging.Logger`` is one.

## Extends

- `Protocol`

## Methods

### debug()

```python
def debug(self, message: str, *args: Any) -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `str` |
| `...*args` | `Any` |

#### Returns

`None`

***

### info()

```python
def info(self, message: str, *args: Any) -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `str` |
| `...*args` | `Any` |

#### Returns

`None`

***

### warning()

```python
def warning(self, message: str, *args: Any) -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `str` |
| `...*args` | `Any` |

#### Returns

`None`

***

### error()

```python
def error(self, message: str, *args: Any) -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `str` |
| `...*args` | `Any` |

#### Returns

`None`

