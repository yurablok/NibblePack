# NibblePack

A schema-less binary serialization format, focused on second-order delta compression, nibble-compact encoding, and single-pass flow.  
The wire format is specified in [specification.md](docs/specification.md).

> Current status: the first experimental release.  

## Benefits and features

- Single-pass write and read, no intermediate DOM, no two-phase encoding.
- Compact nibble-based format (nibble = 4 bits), variable-length numbers, End-terminated containers (array & map), NUL-terminated UTF-8 strings, size-prefixed raw bytes.
- Second-order delta encoding (delta-of-delta) for ints and floats (useful for time-series), with automatic fall-back to absolute values, when it is cheaper.
- Optional rounding for floats, which significantly compacts float-data when precision is excessive (default tolerance is 0.01 %, can be set at any time).  
  The per-sample guarantee: `|decoded - original| <= tolerance * |original|`.
- Two float prediction modes, chosen per value by the smaller record:
  - Gorilla-like XOR (`FloatXOR` / `FloatXOR0`):
    - float => delta-of-delta => optional tolerance => XOR with previous => variable-length bits
    - variable-length bits => XOR with previous => delta-of-delta => float
  - Grid-step residual (`FloatSteps`):
    - float => delta-of-delta => opt. tolerance => snap to previous step => signed steps => var. bits
    - var. bits => signed steps => snap to previous step => delta-of-delta => float

## Measurements

Comparison of packing of data with three patterns:
- sin: classic sine, as an average data.
- tri: triangle, the easiest dynamic data for delta-coding.
- rand: random noise, the hardest dynamic data for delta-coding.

| Float algorithm | Lossy compression | Lossless compression | Decode | Random access | Best for |
|---|---|---|---|---|---|
| **NibblePack** | 2.1-8.0x, **per-sample drift budget** | **0.9-6.6x** | **very fast** | chain replay | general time series, streaming |
| Gorilla (2015-08) | - | 1-1.4x<br>(12x on paper's pairs) | **very fast** | chain replay | general time series |
| Chimp (2022-07) | - | 1-1.8x | **~2x faster decode than Gorilla** | chain replay | general time series |
| Elf (2023-03) | - | 0.9-1.7x;<br>~2.5x on 2-decimal prices | fast | chain replay | general time series |
| ALP (2024-06) | - | 1.1-1.5x;<br>zstd-level on decimal columns | **SIMD/GPU-friendly, ~10x faster decode than zstd** | **O(1) by bit offset** | decimal-heavy columnar data |
| Dolphin (2026-02) | - | 1-1.7x | fast | chain replay | general time series |
| SZ3 (2023-04) | **10-100x**, **error bound** | - | medium | block | scientific arrays |
| ZFP (2014-12) | preset rate, **error bound** (e.g. 4-16 bits/value) | - | **very fast** | block | scientific grids |
| LeCo (2024-06) | - | strong on correlated series | fast | block | offline block storage |

Ratios are corpus-averaged over described patterns, on the same basis (bytes vs raw float64).  
NibblePack ratios are min/max of per-pattern averages over the 19 amplitudes, all three patterns included.

![alt text](docs/int.webp)
Packing of int values, bytes on the Y-axis, amplitude on the X-axis (e.g.: 3 is ±100, 4 is ±1000, 19 is ±1e+18).  
Each horizontal step is a 10'000-point packet, and multiplies the amplitude by 10; sin and tri have a 100-point period.

![alt text](docs/float32.webp)
Packing of float32 values, bytes on the Y-axis, amplitude on the X-axis (e.g.: 3 is ±100, 4 is ±1000, 19 is ±1e+18), continuous-green is lossy 0.01 % tolerance, dotted-green is lossless.

![alt text](docs/float64.webp)
Packing of float64 values, bytes on the Y-axis, amplitude on the X-axis (e.g.: 3 is ±100, 4 is ±1000, 19 is ±1e+18), continuous-green is lossy 0.01 % tolerance, dotted-green is lossless.

## C++ example

```jsonc
{
  "number": 123,
  "array": [
    "string",
    null,
    {}
  ]
}
```

```cpp
#include "NibblePack.hpp"

Niblp::Writer writer;
writer.map([](Niblp::Map writer) {
    writer
    .key("number").value(123)
    .key("array").array([](Niblp::Array writer) {
        writer
        .value("string")
        .value(nullptr)
        .map(nullptr);
    });
});
writer.buffer.data();
writer.buffer.size();
```

For faster key matching, it is recommended to use
[switch-str](https://github.com/yurablok/switch-str.git).

```cpp
Niblp::Reader reader;
reader.assign(writer.buffer.data(), writer.buffer.size());
reader.parse([](const Niblp::Value& value) {
    assert(value.is_map());
    value.map([](const Niblp::Value& key, const Niblp::Value& value) {
        assert(key.is_string());
        switch_str(key.as_string(), "number", "array") {
        case_str("number"):
            if (not value.is_number()) {
                return;
            }
            assert(value.as_int() == 123);
            assert(value.as_float32() == 123.0f);
            break;
        case_str("array"):
            if (not value.is_array()) {
                return;
            }
            value.array([](uint32_t index, const Niblp::Value& value) {
                switch (index) {
                case 0:  assert(value.is_string()); break;
                case 1:  assert(value.is_null());   break;
                case 2:  assert(value.is_map());    break;
                default: break;
                }
            });
        default:
            break;
        }
    });
});
```

## Python example

```jsonc
{
  "number": 123,
  "array": [
    "string",
    null,
    {}
  ]
}
```

```py
from NibblePack import Writer

writer = Writer()
writer.map(lambda writer:
    writer
    .key("number").value(123)
    .key("array").array(lambda writer:
        writer
        .value("string")
        .value(None)
        .map(None)
    )
)
writer.buffer
len(writer.buffer)
```

```py
from NibblePack import Reader

def parse_number(value):
    if not value.is_number():
        return
    assert value.as_int() == 123
    assert value.as_float32() == 123.0

def parse_array_item(index, value):
    match index:
        case 0:
            assert value.is_string()
        case 1:
            assert value.is_null()
        case 2:
            assert value.is_map()

reader = Reader()
reader.assign(writer.buffer)
reader.parse(lambda value:
    value.is_map()
    and value.map(lambda key, value:
        key.is_string()
        and (key.as_string() != "number" or parse_number(value))
        and (key.as_string() != "array" or (
            value.is_array()
            and value.array(parse_array_item)
        ))
    )
)
```

## TypeScript example

```jsonc
{
  "number": 123,
  "array": [
    "string",
    null,
    {}
  ]
}
```

Object-based API:

```ts
import { Niblp } from "./NibblePack.ts";

const writer = new Niblp.Writer();
writer.write({
    number: 123,
    array: [
        "string",
        null,
        {}
    ]
});

const reader = new Niblp.Reader();
reader.assign(writer.buffer);
const packet = reader.parse() as {
    number: number;
    array: [
        string,
        null,
        Record<string, never>
    ];
};
```

Callback-based DOM-less API:

```ts
import { Niblp } from "./NibblePack.ts";

const writer = new Niblp.Writer();
writer.map((map) => {
    map
    .key("number").value(123)
    .key("array").array((array) => {
        array
        .value("string")
        .value(null)
        .map();
    });
});
writer.buffer;


const reader = new Niblp.Reader();
reader.assign(writer.buffer);
reader.parse((value) => {
    if (!value.isMap()) {
        return;
    }
    value.map((key, value) => {
        if (!key.isString()) {
            return;
        }
        switch (key.asString()) {
        case "number":
            if (!value.isNumber()) {
                return;
            }
            console.assert(value.asInt() === 123n);
            console.assert(value.asFloat32() === 123.0);
            break;
        case "array":
            if (!value.isArray()) {
                return;
            }
            value.array((index, value) => {
                switch (index) {
                case 0:
                    console.assert(value.isString());
                    break;
                case 1:
                    console.assert(value.isNull());
                    break;
                case 2:
                    console.assert(value.isMap());
                    break;
                default:
                    break;
                }
            });
            break;
        default:
            break;
        }
    });
});
```

## PostgreSQL Example

### Build

```sh
cmake --build --preset <preset>
# or
cmake --build --preset <preset> -DPostgreSQL_ROOT=<path>
```

### Install

```sh
cmake --build --preset <preset> --target INSTALL
```
Or place files manually. For example:
```
build/<preset>/pg_nibblepack.so|dll           =>  <PostgreSQL>/lib/
build/<preset>/pg_nibblepack.control          =>  <PostgreSQL>/share/extension/
build/<preset>/pg_nibblepack--0.1-pg19.0.sql  =>  <PostgreSQL>/share/extension/
```

### DataBase for testing

```sh
cd PostgreSQL/bin
./initdb -D ~/PgData -E=UTF8 --locale=C --locale-provider=icu --icu-locale=und -U postgres
./postgres -D ~/PgData
```

```sh
cd PostgreSQL/bin
./psql -U postgres
```

```sql
DROP EXTENSION IF EXISTS pg_nibblepack CASCADE;
CREATE EXTENSION pg_nibblepack;
# ALTER EXTENSION pg_nibblepack UPDATE; - is not ready for now

CREATE EXTENSION IF NOT EXISTS pg_nibblepack;
# to check:
SELECT * FROM pg_extension WHERE extname = 'pg_nibblepack';

CREATE DATABASE test;
\l+
\c test

CREATE TABLE IF NOT EXISTS trends (id int8 GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, time_ms timestamptz, data bytea);
\dt+
\d+ trends
```

###

```json
{
  "a": [ 1, 2 ],
   5 : [ 3, 4 ]
}
```
```sql
INSERT INTO trends (time_ms, data)
VALUES (now(), decode('273061007110F271A13FFF', 'hex'));

SELECT t.id, t.value
FROM nibble_unpack((
  SELECT data FROM trends
), width := 1) AS t(id text, value float8);
```
```
 id | value
----+-------
  a |     1
  a |     2
  5 |     3
  5 |     4
```
Default `width` is 2:
```sql
SELECT t.id, t.time_ms, t.value
FROM nibble_unpack((
  SELECT data FROM trends
)) AS t(id text, time_ms int8, value float8);
```
```
 id | time_ms | value
----+---------+-------
  a |       1 |     2
  5 |       3 |     4
```

###

```jsonc
{
  "a": [ 1, 2, [ 3, 4 ] ], // auto depth-first traverse
  "b": [ 2, 1, 4 ],        // expected N*2 elements => NULL-padded
  "c": {}                  // not an array => ignore
}
```
`width := 2`:
```
  a | 1 | 2
  a | 3 | 4
  b | 2 | 1
  b | 4 | NULL
```

Also valid packed structures (traversed depth-first):
```
[ 1, 2, 3 ]

{
  "a": [
    { "t": 1, "v": 2 }
  ]
}
```
