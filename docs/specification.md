# NibblePack Wire Format Specification

## 1. Conventions

- The stream is a sequence of 4-bit units (**nibbles**). The first nibble of a
  byte is its bits 7..4 (MSB-first), the second is bits 3..0.
- **Containers** are `End`-terminated (no length prefix). Array elements and map
  key/value pairs are read until `End`.
- **Strings** are `NUL`-terminated and zero-copy.
- **Bytes** are length-prefixed and also zero-copy.
- **Integers** are delta-coded and lossless. **Floats** are quantized first
  (lossy by default, `tolerance = 0.01 %`; `tolerance = 0` makes them
  lossless), then second-order predicted and coded per value with a bitwise
  XOR against the prediction or a whole number of grid steps from it.
- The int chain and the float chain are **separate** second-order predictors;
  each has a single global base for the whole top-level value.
- Multi-bit fields (varint payloads, trail bytes) are big-endian.

## 2. Grammar

```abnf
stream     := Version? Tag                 ; one top-level value
element    := TagV                         ; inside containers
special    := TagV::Tag Tag                ; False .. IntZero
chain-special := TagV::Tag Tag::ResetTo TagR   ; three nibbles: 7, D, TagR
Version    := Tag::Version nibble          ; container version 0..15 (§3)
container  := (TagV::Tag)? (Array | Map) element* TagV::End
```

- `Tag` alone means any member of the `Tag` enum; `Tag::X` means that
  specific nibble value. The same holds for `TagV` and `TagR`.

- The **top level** is a `Tag` nibble directly (usually `Tag::Array` or
  `Tag::Map`).
- Every **container element** (and every nested container header) is a `TagV`
  nibble; a nested array/map starts with `TagV::Tag` followed by a `Tag`
  nibble.
- After the closing `Tag::End` of the top-level container the writer pads the
  stream to a byte boundary with `End` nibbles (`1111`).

## 3. Tag (the type nibble)

Emitted at the top level, and after `TagV::Tag` for nested values.

```
0000  Null              the null value
0001  Array             array, elements follow, TagV::End-terminated
0010  Map               map, key/value pairs follow, TagV::End-terminated
0011  String            NUL-terminated, zero-copy (see §7)
0100  Bytes             length-prefixed (see §7)
0101  False             boolean false
0110  True              boolean true
0111  NaN               quiet NaN, the chains are not touched
1000  pInf              +infinity, the chains are not touched
1001  mInf              -infinity, the chains are not touched
1010  ResetToValue      the chain resets by the next TagV (see §5/§6)
1011  FloatZero         +0.0 decoded; pushed into the float chain (§6)
1100  IntZero           0 decoded; pushed into the int chain (§5)
1101  ResetTo           one TagR nibble follows (see §5)
1110  Version           one nibble follows: the container version, 0..15
1111  End               end of container / end of stream
```

`TagR` (after `Tag::ResetTo`): `0000` Int32Min, `0001` Int32Max,
`0010` UInt32Max, `0011` Int64Min, `0100` Int64Max, `0101` UInt64Max.
The decoded `TagR` constant re-seeds both int chain values; the zero
constants (`IntZero` / `FloatZero`) instead shift the chain
like a delta with the value 0 (§5).

## 4. TagV (the value nibble: container elements)

```
0000  \
....   small int        int deltas -3..+3 (absolute after a reset)
0110  /
0111  Tag               a nested Tag nibble follows
10sx  VarInt            int delta (absolute after a reset), s = sign, x = payload top bit
1100  FloatSteps        float: grid steps, sign + |n| (§6)
1101  FloatXOR          float: XOR != 0, payload + trailing zeros (§6)
1110  FloatXOR0         float: value == prediction (XOR == 0)
1111  End               end of container
```

## 5. Int encoding

The chain state is a pair of second-order values `p1`, `p2` over **Int65** —
a 65-bit sign-magnitude integer (`[-UINT64_MAX, +UINT64_MAX]`, zero is
canonical `+0`), which covers both the int64 and uint64 ranges.

There are two independent chains following the same rules: the **value
chain** (int values and int map keys) and the **size chain** (the sizes of
bytes, §7). Sizes predict sizes, so a blob payload never disturbs the
prediction for the values, and vice versa; repeated chunk sizes ride as a
delta 0.

```
base  = 2*p1 - p2
delta = value - base
```

Any overflow of the Int65 arithmetic forces the absolute encoding. Also, the absolute encoding is applied when it is cheaper than the delta. The chain then shifts:
- after a **delta**: `p2 <- p1`, `p1 <- value` (second order);
- after an **absolute or reset**: `p1 = p2 = value` (the next delta
  degenerates to a first difference);
- the **zero constants** (`IntZero` / `FloatZero`) follow the
  delta rule with the value `0`: `p2 <- p1`, `p1 <- 0`, pushed into the
  respective chain (the size chain inside a bytes header). The second-order
  prediction continues through the zero, so on a linear crossing it hits the
  next sample exactly (the next delta is 0).

### Classes

| delta range                      | class      | pattern                          | nibbles | bytes |
|----------------------------------|------------|----------------------------------|---------|-------|
| -3 .. +3                         | int3       | `Int_p0`..`Int_m1` (n < 4 ? n : n−7) | 1   | 0.5   |
| +4 .. +19 / -4 .. -19            | int5       | `10xx` `0xxx` (5-bit code)       | 2       | 1     |
| up to ±127                       | int7       | `10sx` `1xxx` `0xxx`             | 3       | 1.5   |
| up to ±2^10-1                    | int10      | `10sx` `1xxx` `1xxx` `0xxx`      | 4       | 2     |
| up to ±2^17-1                    | int17      | `10sx` `1xxx`*3 `0xxx` `xxxx`    | 6       | 3     |
| up to ±2^27-1                    | int27      | `10sx` `1xxx`*5 `0xxx` `xxxx`*2  | 9       | 4.5   |
| up to ±2^38-1                    | int38      | `10sx` `1xxx`*6 `0xxx` `xxxx`*4  | 12      | 6     |
| up to ±2^49-1                    | int49      | `10sx` `1xxx`*7 `0xxx` `xxxx`*6  | 15      | 7.5   |
| up to ±2^64-1                    | int64      | `10sx` `1xxx`*4 `0xxx` `xxxx`*12 | 18      | 9     |

- For `int7`..`int64`: `s` is the sign (`0` = +, `1` = -), `x` is the top bit
  of the magnitude, the rest travels in the 3-bit groups and 4-bit nibbles
  (§7). The magnitude is sent without an implicit 1.

### Constant tokens

Fired only when **cheaper** than the chosen delta/absolute encoding:

- value `0` => `TagV::Tag` + `Tag::IntZero` — 2 nibbles;
- one of the six extremes => `TagV::Tag` + `Tag::ResetTo` + TagR — 3 nibbles.

### Absolute

`TagV::Tag` + `Tag::ResetToValue` + the varint of the value itself.  
Used when the delta is impossible or more expensive than the absolute (`nibblesCount + 2` nibbles).

## 6. Float encoding

The float chain keeps `p1`, `p2` (doubles) and the previous trailing-zeros
count. The prediction is

```
P = 2*p1 - p2
```

Every finite value is first quantized (§6.5), then written in one of two
modes:

- **FloatXOR** (`1101`) — the Gorilla-style XOR of the value and the
  prediction, with the trailing zeros stripped;
- **FloatSteps** (`1100`) — a whole number of `u`-steps (see §6.2) from
  the snapped prediction.

`FloatXOR0` (`1110`) is the zero-XOR token. Both modes share the same class
ladder; the low bit of the float tag selects the mode, so the payload has no
hidden bit.

Special values do not touch the float chain:

- NaN, `+Inf`, `-Inf` => the corresponding `Tag` token;
- `q == +0.0` => `TagV::Tag` + `Tag::FloatZero`; the chain pushes zero;
- a pending `Tag::ResetToValue` before a float clears `p1`/`p2`; the next
  value cannot use FloatSteps because `p1` has no step (`p1 = ±0`).

### 6.1. FloatXOR (1101)

```
x = bits(q) XOR bits(P)
```

- `x == 0` => **FloatXOR0** (`1110`): the value equals the prediction; the
  chain pushes `P`. No payload follows.
- otherwise:
  - `trail = countr_zero(x)`, `mlen = 64 - countl_zero(x) - trail`;
  - the payload is `v = x >> trail` (the leading 1 included), written in the
    class field below and zero-padded at the top to the class size;
  - then the trailing-zeros nibble(s): `d = trail - prevTrail`; if
    `-7 <= d <= 7` a single nibble `d + 7`; otherwise the escape `1111` plus
    an absolute 8-bit trail (`hi`, `lo`);
  - the chain pushes `q` and stores `trail` as the new reference.

### 6.2. FloatSteps (1100)

```
e  = unit_exp(p1)          // exponent of the least significant set bit of p1
u  = 2^e                   // the step: largest power of two dividing p1
P' = floor(P / u + 0.5) * u
n  = (q - P') / u
```

`u` is the step of the ruler set by `p1`: the least significant set bit of
`p1`, i.e. the largest power of two that divides it (for example, `p1 = 1.5`
gives `u = 0.5`; `p1 = 1.25` gives `u = 0.25`). The same rule applies to
normals and subnormals; `p1 = ±0` has no step and disables the mode. The
decoder already knows `p1`, so `u` is never transmitted. `P'` is the
prediction rounded to that step and `n` is the whole number of steps from
`P'` to `q`.

The record payload is `sign + |n|`: the sign is the top bit of the class
field, the magnitude is right-aligned in the remaining bits. No exponent is
transmitted: the decoder reconstructs `q = P' + n*u`, and the exponent of
`q` follows from that sum. When `P'` and `q` share a binade and `u` is the
grid step, `n` is a delta of the significand; at a coarser `u` it is a delta
in grid steps. There is no trail field.

The encoder sends FloatSteps only when `P' + n*u == q` **bit-exactly**;
otherwise the value falls back to FloatXOR or the absolute escape. `n = 0`
is allowed and uses the positive sign.

The chain pushes `q`; `prevTrail` is unchanged.

### 6.3. Absolute escape

The smallest FloatSteps class (one 3-bit group and one nibble) with the
reserved payload `sign = 1, |n| = 0` — `1100 0100 0000` — is followed by 16
nibbles of the raw 64-bit `q` (big-endian). It is used when neither mode can
represent the payload (more than 52 payload bits). The chain pushes `q`;
`prevTrail` is unchanged.

### 6.4. Classes

Both modes use the same class ladder. A record is the tag `110x` (`x = 0`
FloatSteps, `x = 1` FloatXOR), then `1xxx` groups (all but the last), one
`0xxx` group (the last), then `xxxx` payload nibbles; `1xxx`*n means the group
repeated n times. The payload is written MSB-first and zero-padded at the top
to the class size. The smallest class that fits the payload is used.

| payload bits | pattern                              | nibbles |
|--------------|--------------------------------------|---------|
| 1..7         | `110x` `0xxx` `xxxx`                 | 3       |
| 8..10        | `110x` `1xxx` `0xxx` `xxxx`          | 4       |
| 11..17       | `110x` `1xxx`*2 `0xxx` `xxxx`*2      | 6       |
| 18..24       | `110x` `1xxx`*3 `0xxx` `xxxx`*3      | 8       |
| 25..31       | `110x` `1xxx`*4 `0xxx` `xxxx`*4      | 10      |
| 32..38       | `110x` `1xxx`*5 `0xxx` `xxxx`*5      | 12      |
| 39..45       | `110x` `1xxx`*6 `0xxx` `xxxx`*6      | 14      |
| 46..52       | `110x` `1xxx`*7 `0xxx` `xxxx`*7      | 16      |

The nibble count is the tag plus the groups plus the payload nibbles. A
FloatXOR record adds the trailing-zeros nibble(s) after the payload; a
FloatSteps record has no trail field. Payloads that need more than 52 bits
use the absolute escape.

trail (the count of trailing zeros of the XOR delta):
- `1111` `xxxx` `xxxx` => the escape + the absolute 8-bit trail (hi, lo)
- `xxxx` => `d = trail - prevTrail` in -7..+7: the nibble is `d + 7`

`prevTrail` starts at 0 and is updated only by FloatXOR records; FloatXOR0,
FloatZero, FloatSteps and the absolute escape leave it unchanged.

### 6.5. Tolerance => k (the quantization grid)

`tolerance` is a fraction of the value (`0` = lossless; the default is
`0.0001 | 0.01 %`). The writer quantizes to the nearest point of the
k-significant-bit grid with
```c
k = ceil(-log2(tolerance)), capped to [1, 53]
```
computed straight from the IEEE exponent field (`1023 - exp`, subnormals and
out-of-range tolerances clamp to the caps: `tolerance <= 0` or NaN => lossless,
`+inf` => 1 = the coarsest grid, `-inf` => 53 = lossless).
The quantization rounds the raw bits half-up to multiples of `2^shift`,
where `shift = 53 - k` (`shift = 0` is the identity):
```c
q = ((bits(number) + (1 << (shift-1))) >> shift) << shift
```
which preserves the sign and guarantees `|q - y| <= tolerance * |y|` per
sample (the drift budget). FloatXOR, FloatSteps and the absolute escape
encode the quantized `q` exactly; the only loss is this quantization.

## 7. String and bytes layout

```
String: TagV::Tag, Tag::String, align, raw bytes, NUL
Bytes:  TagV::Tag, Tag::Bytes, int value: the size, align, raw bytes
```

`align` pads with a **zero** nibble when the stream is mid-byte, so the raw
data always starts byte-aligned; the reader rejects a non-zero pad nibble.
An empty string is just the NUL. The `size` of bytes is a regular int
value over its own **size chain** (§5): a delta against the prediction,
or an absolute after a reset — the value chain is not touched.

## 8. Examples

### `[0, 1, -1, 0]` => `10 14 3F`

```cpp
0001  Tag::Array
0000  TagV::Int_p0   delta = 0 (cold chain: base = 0)
0001  TagV::Int_p1   delta = 1 - 0 = +1
0100  TagV::Int_m3   delta = -1 - 2 = -3                    (base was 2*1-0)
0011  TagV::Int_p3   delta = 0 - (-3) = +3                  (base was 2*(-1)-1)
1111  Tag::End
```

### `[1.0, -1.0, 0.0]` => `1D F7 FF 34 C4 37 BF`

```cpp
0001        Tag::Array
1101        FloatXOR, x = bits(1.0) XOR bits(0) = 0x3FF0.., mlen = 10 => class (2,1)
1111        group: 0b111 (continuation)
0111        group: 0b111 (last)
1111        payload nibble: 0b1111; payload = 0x3FF (10 bits)
1111        trail escape
0011        high nibble = 3
0100        low nibble = 4 -> trail = 0x34 = 52
1100        FloatSteps; P = 2.0, u = 1 (from p1 = 1.0), P' = 2.0, n = -3
0100        group: sign = 1, magnitude high bits 00 (last group)
0011        payload nibble: magnitude = 3 -> q = 2.0 - 3*1 = -1.0
0111        TagV::Tag
1011        Tag::FloatZero -> q = 0.0
1111        TagV::End
```

`1.0` is an ordinary FloatXOR record: the payload is 10 bits (`0x3FF`) and
the trail is sent as an escape because `52 - 0 > 7`. `-1.0` is cheaper as a
steps: the prediction is `2.0`, the step from `p1 = 1.0` is `u = 1`, and
`n = -3` fits in the 7-bit class. `0.0` is the FloatZero token.

### `[-1.0000000000000002]` (lossless) => `1C 40 BF F0 00 00 00 00 00 01 FF`

```cpp
0001        Tag::Array
1100        FloatSteps
0100 0000   reserved payload: sign = 1, |n| = 0
1011 1111 1111 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0001   raw bits of -1.0000000000000002
1111        TagV::End
1111        Tag::End (padding to a byte boundary)
```

The first value has no `u` step yet (`p1 = 0`), and its XOR needs all 64 bits
(the sign bit is set and `trail = 0`), so both prediction modes are
unavailable. The absolute escape carries the raw bits.

### `[INT32_MIN, 0]` => `17 D0 7C FF`

```cpp
0001  Tag::Array
0111  TagV::Tag
1101  Tag::ResetTo
0000  TagR::ResetToInt32Min   (the reset token is cheaper than the absolute)
0111  TagV::Tag
1100  Tag::IntZero            (delta would cost 14 nibbles, the token is 2)
1111  TagV::End
1111  Tag::End (padding)
```

### `["hi", <12 34 56>]` => `17 30 68 69 00 74 30 12 34 56 FF`

```cpp
0001         Tag::Array
0111 0011    TagV::Tag + Tag::String
0000         align nibble
0110 1000    'h'
0110 1001    'i'
0000 0000    '\0'
0111 0100    TagV::Tag + Tag::Bytes
0011         size = 3 (cold-chain delta, Int_p3)
0000         align nibble
0001 0010    0x12
0011 0100    0x34
0101 0110    0x56
1111         TagV::End
1111         Tag::End (padding)
```

### `{"a": 1, 2: "b"}` => `27 30 61 00 10 73 62 00 FF`

```cpp
0010         Tag::Map
0111 0011    TagV::Tag + Tag::String      key "a"
0000         align nibble
0110 0001    'a'
0000 0000    '\0'
0001         TagV::Int_p1                 value 1 (cold-chain delta +1)
0000         TagV::Int_p0                 key 2 (base = 2*1 - 0 = 2, delta = 0)
0111 0011    TagV::Tag + Tag::String      value "b"
0110 0010    'b'
0000 0000    '\0'
1111         TagV::End
1111         Tag::End (padding)
```

## 9. Robustness contract

- The reader never reads past the buffer: every nibble read is bounds-checked
  (container ends, varint fields, trail bytes); a truncated stream simply
  ends the parse.
- The alignment nibble must be `0`; otherwise the parse stops.
- Unknown nibble values stop the parse (an assert fires in debug builds).  
  TODO: Error handling.
- A float class is valid only for the 8 patterns in §6.4 (at most `1xxx`*7);
  a FloatSteps record with no `u` step (p1 = ±0) or a non-finite snapped
  prediction stops the parse.
- Int deltas are exact. FloatXOR and the absolute escape are bit-exact;
  FloatSteps is accepted only with a bit-exact reconstruction. The only
  float loss is the optional tolerance quantization, bounded by
  `tolerance * |value|` per sample.
