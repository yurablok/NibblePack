""" NibblePack for Python.

    from NibblePack import Writer, Reader

    writer = Writer()
    writer.map(lambda m: (
        m.key("number").value(123),
        m.key("array").array(lambda a: (
            a.value("string").value(None).map(None),
        )),
    ))

    reader = Reader()
    reader.assign(writer.buffer)
    reader.parse(lambda value:
        value.is_map()
        and value.map(lambda key, value:
            key.is_string()
            and (key.as_string() != "number" or ... parse_number(value) ...)
            and (key.as_string() != "array" or (
                value.is_array()
                and value.array(... parse_array_item ...)
            ))
        )
    )
"""

import math
import struct

UINT64_MAX = (1 << 64) - 1
INT64_MAX = (1 << 63) - 1
INT64_MIN = -(1 << 63)
UINT32_MAX = (1 << 32) - 1


class Tag:
    """The type nibble (top level and after TagV::Tag)."""
    Null = 0
    Array = 1
    Map = 2
    String = 3
    Bytes = 4
    False_ = 5
    True_ = 6
    NaN = 7
    pInf = 8
    mInf = 9
    ResetToValue = 10    # absolute value follows; resets the chain
    FloatZero = 11       # +0.0 into the float chain
    IntZero = 12         # 0 into the int chain
    ResetTo = 13         # a TagR nibble follows: resets to an extreme constant
    Version = 14         # optional version's nibble
    End = 15


class TagR:
    """Extreme constants after Tag::ResetTo (they re-seed both chain values)."""
    ResetToInt32Min = 0
    ResetToInt32Max = 1
    ResetToUInt32Max = 2
    ResetToInt64Min = 3
    ResetToInt64Max = 4
    ResetToUInt64Max = 5

    _VALUES = (
        -(1 << 31),                     # INT32_MIN
        (1 << 31) - 1,                  # INT32_MAX
        UINT32_MAX,                     # 2^32 - 1
        INT64_MIN,                      # -(2^63)
        INT64_MAX,                      # 2^63 - 1
        UINT64_MAX,                     # 2^64 - 1
    )


class TagV:
    """The value nibble (container elements)."""
    Int_p0 = 0      # 0xxx
    Int_p1 = 1      # 0xxx
    Int_p2 = 2      # 0xxx
    Int_p3 = 3      # 0xxx
    Int_m3 = 4      # 0xxx
    Int_m2 = 5      # 0xxx
    Int_m1 = 6      # 0xxx
    Tag = 7         # 0111
    VarIntP0 = 8    # 10sx
    VarIntP1 = 9    # 10sx
    VarIntM0 = 10   # 10sx
    VarIntM1 = 11   # 10sx
    FloatSteps = 12 # 1100
    FloatXOR = 13   # 1101
    FloatXOR0 = 14  # 1110
    End = 15        # 1111


class VarInt:
    """Int payload variants: tag nibbles + 3-bit groups + 4-bit groups."""
    #  0 .. 3
    p0 = 0
    p1 = 1
    p2 = 2
    p3 = 3
    # -3 .. -1
    m3 = 4
    m2 = 5
    m1 = 6
    #  4 .. 19
    p4_19 = 7
    # -19 .. -4
    m19_4 = 8
    # ±int  +2  7 bits 1.5 B   10±x 1xxx 0xxx
    pInt7 = 10
    mInt7 = 11
    # ±int  +3 10 bits   2 B   10±x 1xxx 1xxx 0xxx
    pInt10 = 12
    mInt10 = 13
    # ±int  +7 17 bits   3 B   10±x 1xxx 1xxx 1xxx 0xxx xxxx
    pInt17 = 14
    mInt17 = 15
    # ±int +10 27 bits 4.5 B   10±x 1xxx 1xxx 1xxx 1xxx 1xxx 0xxx xxxx xxxx
    pInt27 = 16
    mInt27 = 17
    # ±int +11 38 bits   6 B   10±x 1xxx 1xxx 1xxx 1xxx 1xxx 1xxx 0xxx xxxx xxxx xxxx xxxx
    pInt38 = 18
    mInt38 = 19
    # ±int +11 49 bits 7.5 B   10±x 1xxx 1xxx 1xxx 1xxx 1xxx 1xxx 1xxx 0xxx xxxx xxxx xxxx xxxx xxxx xxxx
    pInt49 = 20
    mInt49 = 21
    # ±int +15 64 bits   9 B   10±x 1xxx 1xxx 1xxx 1xxx 0xxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx xxxx
    pInt64 = 22
    mInt64 = 23


# The int3 window [-3..+3] and the int5 windows [+4..+19] / [-19..-4].
_INT3_MIN = -3
_INT3_MAX = 3
_INT3_NOM = -_INT3_MIN          # 3 negative codes
_INT3_NOP = _INT3_MAX + 1       # 4 positive codes
#assert _INT3_NOM + _INT3_NOP <= 1 << 3
_INT5_SUM = _INT3_NOM + _INT3_NOP + (1 << 5)
_INT5_MIN = -(_INT5_SUM // 2)   # -19
_INT5_MAX = _INT5_SUM // 2      # 19
_INT5_FOM = _INT3_MIN - 1       # first of minus: -4
_INT5_FOP = _INT3_MAX + 1       # first of plus: 4
_INT5_NOM = -_INT5_MIN + _INT5_FOM + 1   # 16 negative codes
_INT5_NOP = _INT5_MAX - _INT5_FOP + 1    # 16 positive codes
#assert _INT5_NOM + _INT5_NOP == 1 << 5


class Int65:
    """65-bit sign-magnitude integer [-UINT64_MAX, +UINT64_MAX], zero is +0."""

    __slots__ = ("mag", "neg")

    def __init__(self, mag=0, neg=False):
        self.mag = mag
        self.neg = neg

    def sub(self, b):
        """r = self - b; returns None when the uint64 magnitude overflows."""
        if self.neg != b.neg:
            # opposite signs: magnitudes add, the result keeps this sign
            if self.mag > UINT64_MAX - b.mag:
                return None
            return Int65(self.mag + b.mag, self.neg)
        # same sign: magnitudes subtract, the larger one sets the sign
        if self.mag >= b.mag:
            r = Int65(self.mag - b.mag, self.neg)
        else:
            r = Int65(b.mag - self.mag, not self.neg)
        if r.mag == 0:
            r.neg = False
        return r

    def add(self, b):
        """r = self + b, implemented as self - (-b); same overflow contract."""
        return self.sub(Int65(b.mag, not b.neg))

    def __eq__(self, other):
        return isinstance(other, Int65) and self.mag == other.mag \
            and self.neg == other.neg

    def __repr__(self):
        return "Int65(%d)" % self.to_int()

    def to_int(self):
        return -self.mag if self.neg else self.mag


class _Chain:
    """A mutable second-order chain pair (p1, p2) — the C++ Int65& pair."""

    __slots__ = ("p1", "p2")

    def __init__(self):
        self.p1 = Int65()
        self.p2 = Int65()

    def reset(self):
        self.p1 = Int65()
        self.p2 = Int65()


def _bits_of(x):
    """double -> raw IEEE-754 bits."""
    return struct.unpack("<Q", struct.pack("<d", x))[0]


def _bits_to_float(bits):
    return struct.unpack("<d", struct.pack("<Q", bits & UINT64_MAX))[0]


def _float_grid_shift(tolerance_prc):
    """k = ceil(-log2(tolerance_prc * 0.01)) clamped to [1, 53], as 53 - k."""
    tolerance = float(tolerance_prc) * 0.01
    if not tolerance > 0.0:  # also catches NaN - a NaN comparison is false
        return 0
    n = 1023 - ((_bits_of(tolerance) >> 52) & 0x7FF)
    k = 1 if n < 1 else (53 if n > 52 else n)
    return 53 - k


def _f32_of(x):
    """narrow to the nearest float32, widened back to double (the §6 wire value)."""
    return struct.unpack("<f", struct.pack("<f", x))[0]


_FLOAT_COUNT4 = (1, 1, 2, 3, 4, 5, 6, 7)
_FLOAT_CAPS = tuple(3 * (i + 1) + 4 * c for i, c in enumerate(_FLOAT_COUNT4))


def _unit_exp2(bits):
    """Exponent of the least significant set bit; None for +/-0."""
    if bits == 0 or bits == (1 << 63):
        return None
    exponent = (bits >> 52) & 0x7FF
    trail = _countr_zero(bits)
    if exponent == 0:
        return trail - 1074
    return exponent - 1075 + trail


def _snap(prediction, exponent):
    """The prediction rounded to the 2^exponent grid; None when not finite."""
    try:
        scaled = math.ldexp(prediction, -exponent)
        if not math.isfinite(scaled):
            return None
        return math.ldexp(math.floor(scaled + 0.5), exponent)
    except OverflowError:
        return None


def _try_ldexp(value, exponent):
    try:
        return math.ldexp(value, exponent)
    except OverflowError:
        return math.inf if value > 0 else -math.inf


def _float_class(bits):
    """(count3b, count4b) for a payload of at most 52 bits; None otherwise."""
    for k, capacity in enumerate(_FLOAT_CAPS):
        if bits <= capacity:
            return k + 1, _FLOAT_COUNT4[k]
    return None


def _countl_zero(x):
    return 64 - x.bit_length()


def _countr_zero(x):
    return (x & -x).bit_length() - 1


class _Variant:
    UNDEFINED = 0
    ARRAY = 1
    MAP = 2
    UINT = 3
    INT = 4
    FLOAT = 5
    NULL = 6
    BOOL = 7
    STRING = 8
    BYTES = 9


class Value:
    """A decoded value; the accessors mirror the C++ Value."""

    def __init__(self, reader):
        self._reader = reader
        self._variant = _Variant.UNDEFINED
        self._u64 = 0
        self._i64 = 0
        self._f64 = 0.0
        self._boolean = False
        self._offset_B = 0
        self._size_B = 0

    def is_array(self):
        return self._variant == _Variant.ARRAY

    def is_map(self):
        return self._variant == _Variant.MAP

    def array(self, handler=None):
        """Walks the elements; handler(idx, value) or None to skip."""
        reader = self._reader
        idx = 0
        value = Value(reader)
        while reader._next_tag_v(value):
            if handler is not None:
                prev_nibble_idx = reader._nibble_idx
                handler(idx, value)
                if reader._nibble_idx == prev_nibble_idx:
                    if value.is_array():
                        value.array()
                    elif value.is_map():
                        value.map()
            elif value.is_array():
                value.array()
            elif value.is_map():
                value.map()
            idx += 1

    def map(self, handler=None):
        """Walks the key/value pairs; handler(key, value) or None to skip."""
        reader = self._reader
        key = Value(reader)
        value = Value(reader)
        while reader._next_tag_v(key):
            if not reader._next_tag_v(value):
                break
            if handler is not None:
                prev_nibble_idx = reader._nibble_idx
                handler(key, value)
                if reader._nibble_idx == prev_nibble_idx:
                    if value.is_array():
                        value.array()
                    elif value.is_map():
                        value.map()
            elif value.is_array():
                value.array()
            elif value.is_map():
                value.map()

    def is_number(self):
        return self.is_int() or self.is_float()

    def is_null(self):
        return self._variant == _Variant.NULL

    def is_int(self):
        return self._variant in (_Variant.INT, _Variant.UINT)

    def as_int(self):
        # the C++ reinterprets the uint64 union as int64
        if self._variant == _Variant.UINT:
            return self._u64 - (1 << 64) if self._u64 > INT64_MAX else self._u64
        return self._i64

    def is_uint(self):
        return self._variant == _Variant.UINT

    def as_uint(self):
        return self._u64

    def is_float(self):
        return self._variant == _Variant.FLOAT

    def as_float32(self):
        return struct.unpack("f", struct.pack("f", self.as_float64()))[0]

    def as_float64(self):
        if self._variant == _Variant.UINT:
            return float(self._u64)
        if self._variant == _Variant.INT:
            return float(self._i64)
        return self._f64

    def is_bool(self):
        return self._variant == _Variant.BOOL

    def as_bool(self):
        return self._boolean

    def is_string(self):
        return self._variant == _Variant.STRING

    def as_string(self):
        raw = self._reader._data[self._offset_B:self._offset_B + self._size_B]
        return raw.decode("utf-8", "replace")

    def as_string_bytes(self):
        """The raw bytes of the string, as the C++ string_view would show."""
        return self._reader._data[self._offset_B:self._offset_B + self._size_B]

    def is_bytes(self):
        return self._variant == _Variant.BYTES

    def as_bytes(self):
        return self._reader._data[self._offset_B:self._offset_B + self._size_B]

    def size_bytes_B(self):
        return self._size_B


class Reader:
    """Single-pass decoder; parse() walks the top-level values."""

    def __init__(self):
        self._prev_float = 0.0
        self._prev2_float = 0.0
        self._prev_trail_zeros = 0
        self._prev_int = Int65()
        self._prev2_int = Int65()
        self._prev_size = Int65()
        self._prev2_size = Int65()
        self._data = b""
        self._size_B = 0
        self._nibble_idx = 0
        self._reset = False
        self._size_chain = False

    def assign(self, data):
        self._data = bytes(data)
        self._size_B = len(self._data)
        self.reset()

    def reset(self):
        self._nibble_idx = 0
        self._prev_int = Int65()
        self._prev2_int = Int65()
        self._prev_size = Int65()
        self._prev2_size = Int65()
        self._prev_float = 0.0
        self._prev2_float = 0.0
        self._prev_trail_zeros = 0
        self._reset = False

    def parse(self, handler=None):
        value = Value(self)
        while self._next_tag(value):
            if value.is_array():
                if handler is not None:
                    prev_nibble_idx = self._nibble_idx
                    handler(value)
                    if self._nibble_idx == prev_nibble_idx:
                        value.array()
                else:
                    value.array()
            elif value.is_map():
                if handler is not None:
                    prev_nibble_idx = self._nibble_idx
                    handler(value)
                    if self._nibble_idx == prev_nibble_idx:
                        value.map()
                else:
                    value.map()
            elif handler is not None:
                handler(value)

    def _nibble(self):
        byte = self._data[self._nibble_idx // 2]
        if self._nibble_idx & 1:
            self._nibble_idx += 1
            return byte & 0x0F
        self._nibble_idx += 1
        return byte >> 4

    def _fail(self):
        self._nibble_idx = self._size_B * 2
        return False

    def _next_tag(self, value):
        value._variant = _Variant.UNDEFINED
        if self._size_B <= self._nibble_idx // 2:
            return False
        tag = self._nibble()
        if tag == Tag.Null:
            value._variant = _Variant.NULL
            return True
        if tag == Tag.Array:
            value._variant = _Variant.ARRAY
            return True
        if tag == Tag.Map:
            value._variant = _Variant.MAP
            return True
        if tag == Tag.String:
            if (self._nibble_idx & 1) != 0 and (
                    self._size_B <= self._nibble_idx // 2
                    or self._nibble() != 0):
                return self._fail()
            offset_B = self._nibble_idx // 2
            if self._size_B <= offset_B:
                return self._fail()
            end = self._data.find(0, offset_B, self._size_B)
            if end < 0:
                return self._fail()
            size_B = end - offset_B
            self._nibble_idx = (offset_B + size_B + 1) * 2
            value._variant = _Variant.STRING
            value._offset_B = offset_B
            value._size_B = size_B
            return True
        if tag == Tag.Bytes:
            size_value = Value(self)
            self._size_chain = True
            size_ok = self._next_tag_v(size_value)
            self._size_chain = False
            if not size_ok or not size_value.is_uint():
                return self._fail()
            size_B = size_value.as_uint()
            if (self._nibble_idx & 1) != 0 and (
                    self._size_B <= self._nibble_idx // 2
                    or self._nibble() != 0):
                return self._fail()
            offset_B = self._nibble_idx // 2
            if size_B > self._size_B - offset_B:
                return self._fail()
            self._nibble_idx = (offset_B + size_B) * 2
            value._variant = _Variant.BYTES
            value._offset_B = offset_B
            value._size_B = size_B
            return True
        if tag == Tag.False_:
            value._variant = _Variant.BOOL
            value._boolean = False
            return True
        if tag == Tag.True_:
            value._variant = _Variant.BOOL
            value._boolean = True
            return True
        if tag == Tag.FloatZero:
            self._prev2_float = self._prev_float
            self._prev_float = 0.0
            value._variant = _Variant.FLOAT
            value._f64 = 0.0
            return True
        if tag == Tag.IntZero:
            if self._size_chain:
                self._prev2_size = self._prev_size
                self._prev_size = Int65()
            else:
                self._prev2_int = self._prev_int
                self._prev_int = Int65()
            value._variant = _Variant.UINT
            value._u64 = 0
            return True
        if tag == Tag.ResetTo:
            if self._nibble_idx // 2 >= self._size_B:
                return self._fail()
            tagr = self._nibble()
            if tagr >= len(TagR._VALUES):
                return self._fail()
            v = Int65(abs(TagR._VALUES[tagr]), TagR._VALUES[tagr] < 0)
            if self._size_chain:
                self._prev2_size = v
                self._prev_size = v
            else:
                self._prev2_int = v
                self._prev_int = v
            if v.neg:
                value._variant = _Variant.INT
                value._i64 = -v.mag
            else:
                value._variant = _Variant.UINT
                value._u64 = v.mag
            return True
        if tag == Tag.NaN:
            value._variant = _Variant.FLOAT
            value._f64 = math.nan
            return True
        if tag == Tag.pInf:
            value._variant = _Variant.FLOAT
            value._f64 = math.inf
            return True
        if tag == Tag.mInf:
            value._variant = _Variant.FLOAT
            value._f64 = -math.inf
            return True
        if tag == Tag.ResetToValue:
            self._reset = True
            return self._next_tag_v(value)
        if tag == Tag.Version:
            # The optional version's nibble is skipped: the stamp is
            # consumed here and the following tag is delivered instead.
            if self._size_B <= self._nibble_idx // 2:
                self._nibble_idx = self._size_B * 2
                return False
            self._nibble()
            return self._next_tag(value)
        # anything else
        return self._fail()

    def _next_tag_v(self, value):
        value._variant = _Variant.UNDEFINED
        size_chain = self._size_chain
        # Tag::ResetToValue resets the chain; the next token sets both chain
        # values, so the second-order prediction degenerates to the 1st diff.
        chain_cold = False

        def mutate(p1, p2):
            if size_chain:
                self._prev_size, self._prev2_size = p1, p2
            else:
                self._prev_int, self._prev2_int = p1, p2

        def add(delta):
            nonlocal chain_cold
            p1, p2 = (self._prev_size, self._prev2_size) if size_chain \
                else (self._prev_int, self._prev2_int)
            base = Int65(p1.mag * 2, p1.neg).sub(p2)
            y = base.add(Int65(delta, False)) if base is not None else None
            if y is None:
                self._fail()
                return False
            # prev2 = (cold ? y : the old p1); prev = y
            mutate(y, y if chain_cold else p1)
            chain_cold = False
            return True

        def sub(delta):
            nonlocal chain_cold
            p1, p2 = (self._prev_size, self._prev2_size) if size_chain \
                else (self._prev_int, self._prev2_int)
            base = Int65(p1.mag * 2, p1.neg).sub(p2)
            y = base.sub(Int65(delta, False)) if base is not None else None
            if y is None:
                self._fail()
                return False
            mutate(y, y if chain_cold else p1)
            chain_cold = False
            return True

        def set_value():
            p1 = self._prev_size if size_chain else self._prev_int
            if p1.neg:
                value._variant = _Variant.INT
                value._i64 = -p1.mag
            else:
                value._variant = _Variant.UINT
                value._u64 = p1.mag

        while self._nibble_idx // 2 < self._size_B:
            tagv = self._nibble()
            if self._reset:
                self._reset = False
                if tagv <= TagV.Int_m1 or TagV.VarIntP0 <= tagv <= TagV.VarIntM1:
                    # an int token: the chain starts cold
                    mutate(Int65(), Int65())
                    chain_cold = True
                elif tagv in (TagV.FloatSteps, TagV.FloatXOR):
                    self._prev_float = 0.0
                    self._prev2_float = 0.0
                    chain_cold = True
                else:
                    return self._fail()
            if tagv <= TagV.Int_m1:                     # int3 window [-3..+3]
                delta = tagv if tagv <= TagV.Int_p3 else tagv - 7
                ok = add(delta) if delta >= 0 else sub(-delta)
                if not ok:
                    return False
                set_value()
                return True
            if tagv in (TagV.VarIntP0, TagV.VarIntP1, TagV.VarIntM0, TagV.VarIntM1):
                negative = tagv >= TagV.VarIntM0
                bits = tagv & 0x1
                count3b = 0
                while self._nibble_idx // 2 < self._size_B:
                    nbl = self._nibble()
                    count3b += 1
                    bits = (bits << 3) | (nbl & 0x7)
                    if (nbl & 0x8) != 0:
                        continue
                    if count3b == 1:
                        # int5: the second tag bit is a payload bit
                        bits |= (tagv & 0x2) << 3
                        if bits < _INT5_NOP:
                            ok = add(bits + _INT5_FOP)
                        else:
                            ok = sub(bits - _INT5_NOP - _INT5_FOM)
                        if not ok:
                            return False
                        set_value()
                        return True
                    count4b = {2: 0, 3: 0, 4: 1, 5: 12, 6: 2, 7: 4, 8: 6}.get(count3b)
                    if count4b is None:
                        return self._fail()
                    for _ in range(count4b):
                        if self._size_B <= self._nibble_idx // 2:
                            return self._fail()
                        bits = (bits << 4) | self._nibble()
                    ok = sub(bits) if negative else add(bits)
                    if not ok:
                        return False
                    set_value()
                    return True
                break
            if tagv == TagV.FloatXOR0:
                P = 2.0 * self._prev_float - self._prev2_float
                self._prev2_float = self._prev_float
                self._prev_float = P
                value._variant = _Variant.FLOAT
                value._f64 = self._prev_float
                return True
            if tagv in (TagV.FloatSteps, TagV.FloatXOR):
                steps = tagv == TagV.FloatSteps
                bits = 0
                count3b = 0
                while self._nibble_idx // 2 < self._size_B:
                    nbl = self._nibble()
                    count3b += 1
                    bits = (bits << 3) | (nbl & 0x7)
                    if (nbl & 0x8) != 0:
                        continue
                    count4b = {1: 1, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5,
                               7: 6, 8: 7}.get(count3b)
                    if count4b is None:
                        return self._fail()
                    for _ in range(count4b):
                        if self._size_B <= self._nibble_idx // 2:
                            return self._fail()
                        bits = (bits << 4) | self._nibble()
                    if steps:
                        capacity = 3 * count3b + 4 * count4b
                        if count3b == 1 and count4b == 1 and bits == (1 << 6):
                            raw = 0
                            for _ in range(16):
                                if self._size_B <= self._nibble_idx // 2:
                                    return self._fail()
                                raw = (raw << 4) | self._nibble()
                            y = _bits_to_float(raw)
                        else:
                            anchor = _unit_exp2(_bits_of(self._prev_float))
                            if anchor is None:
                                return self._fail()
                            P = 2.0 * self._prev_float - self._prev2_float
                            snapped = _snap(P, anchor)
                            if snapped is None:
                                return self._fail()
                            sign = (bits >> (capacity - 1)) & 0x1
                            magnitude = bits & ((1 << (capacity - 1)) - 1)
                            n = -magnitude if sign else magnitude
                            y = snapped + _try_ldexp(n, anchor)
                        self._prev2_float = self._prev_float
                        self._prev_float = y
                        value._variant = _Variant.FLOAT
                        value._f64 = y
                        return True
                    if self._size_B <= self._nibble_idx // 2:
                        return self._fail()
                    t = self._nibble()
                    if t == 0xF:
                        if self._size_B <= self._nibble_idx // 2:
                            return self._fail()
                        hi = self._nibble()
                        if self._size_B <= self._nibble_idx // 2:
                            return self._fail()
                        lo = self._nibble()
                        trail = hi * 16 + lo
                    else:
                        trail = self._prev_trail_zeros + t - 7
                    bits = (bits << trail) & UINT64_MAX
                    P = 2.0 * self._prev_float - self._prev2_float
                    y = _bits_to_float(_bits_of(P) ^ bits)
                    self._prev2_float = self._prev_float
                    self._prev_float = y
                    self._prev_trail_zeros = trail
                    value._variant = _Variant.FLOAT
                    value._f64 = self._prev_float
                    return True
                break
            if tagv == TagV.Tag:
                return self._next_tag(value)
            if tagv == TagV.End:
                return False
            return self._fail()
        return False


class Array:
    """Chainable array scope; value()/bytes()/array()/map() return self."""

    def __init__(self, writer):
        self._writer = writer

    def value(self, v, f32=False):
        self._writer.value(v, f32=f32)
        return self

    def bytes(self, data, size_B=None):
        self._writer._bytes_value(data, size_B)
        return self

    def array(self, handler=None):
        w = self._writer
        w._nibble(TagV.Tag)
        w._nibble(Tag.Array)
        if handler is not None:
            handler(Array(w))
        w._nibble(TagV.End)
        return self

    def map(self, handler=None):
        w = self._writer
        w._nibble(TagV.Tag)
        w._nibble(Tag.Map)
        if handler is not None:
            handler(Map(w))
        w._nibble(TagV.End)
        return self


class MapValue:
    """The right side of a map entry; value()/... return the Map to continue."""

    def __init__(self, writer, map_):
        self._writer = writer
        self._map = map_

    def value(self, v, f32=False):
        self._writer.value(v, f32=f32)
        return self._map

    def bytes(self, data, size_B=None):
        self._writer._bytes_value(data, size_B)
        return self._map

    def array(self, handler=None):
        w = self._writer
        w._nibble(TagV.Tag)
        w._nibble(Tag.Array)
        if handler is not None:
            handler(Array(w))
        w._nibble(TagV.End)
        return self._map

    def map(self, handler=None):
        w = self._writer
        w._nibble(TagV.Tag)
        w._nibble(Tag.Map)
        if handler is not None:
            handler(Map(w))
        w._nibble(TagV.End)
        return self._map


class Map:
    """Chainable map scope; key() returns the MapValue of the entry."""

    def __init__(self, writer):
        self._writer = writer

    def key(self, k):
        if isinstance(k, (bytes, bytearray, memoryview)):
            return self.key_bytes(k)
        self._writer.value(k)
        return MapValue(self._writer, self)

    def key_bytes(self, data, size_B=None):
        w = self._writer
        w._nibble(TagV.Tag)
        w._nibble(Tag.Bytes)
        w._value_int(len(data) if size_B is None else size_B,
                     False, w._chain_size)
        w._allign()
        w._write_raw(data if size_B is None else data[:size_B])
        return MapValue(w, self)

    def key_array(self, handler=None):
        w = self._writer
        w._nibble(TagV.Tag)
        w._nibble(Tag.Array)
        if handler is not None:
            handler(Array(w))
        w._nibble(TagV.End)
        return MapValue(w, self)


class Writer:
    """Single-pass encoder; buffer accumulates the packed bytes."""

    def __init__(self):
        self.buffer = bytearray()
        self._float_grid_shift = _float_grid_shift(0.01)
        self._prev_float = 0.0
        self._prev2_float = 0.0
        self._prev_trail_zeros = 0
        self._chain_int = _Chain()
        self._chain_size = _Chain()
        self._is_high_nibble_empty = True

    def tolerance_prc(self, prc=None):
        if prc is None:
            if self._float_grid_shift == 0:
                return 0.0
            k = 53 - self._float_grid_shift
            return _bits_to_float((1023 - k) << 52) * 100.0
        self._float_grid_shift = _float_grid_shift(prc)

    def reset(self):
        self.buffer.clear()
        self._is_high_nibble_empty = True
        self._chain_int.reset()
        self._chain_size.reset()
        self._prev_float = 0.0
        self._prev2_float = 0.0
        self._prev_trail_zeros = 0

    def array(self, handler=None, version=-1):
        if 0 <= version <= 0xF:
            self._nibble(Tag.Version)
            self._nibble(version)
        self._nibble(Tag.Array)
        if handler is not None:
            handler(Array(self))
        self._nibble(TagV.End)
        if not self._is_high_nibble_empty:
            self._nibble(Tag.End)

    def map(self, handler=None, version=-1):
        if 0 <= version <= 0xF:
            self._nibble(Tag.Version)
            self._nibble(version)
        self._nibble(Tag.Map)
        if handler is not None:
            handler(Map(self))
        self._nibble(TagV.End)
        if not self._is_high_nibble_empty:
            self._nibble(Tag.End)

    def value(self, v, f32=False):
        if f32:
            v = _f32_of(v) # narrow to float32
        if v is None:
            self._nibble(TagV.Tag)
            self._nibble(Tag.Null)
            return
        if isinstance(v, bool):  # before int: bool is an int in Python
            self._nibble(TagV.Tag)
            self._nibble(Tag.True_ if v else Tag.False_)
            return
        if isinstance(v, int):
            if INT64_MIN <= v < 0:
                self._value_int(-v, True, self._chain_int)
            elif 0 <= v <= UINT64_MAX:
                self._value_int(v, False, self._chain_int)
            else:
                raise ValueError("int64/uint64 range expected: %r" % (v,))
            return
        if isinstance(v, float):
            self._value_float(v)
            return
        if isinstance(v, str):
            self._value_string(v)
            return
        if isinstance(v, (bytes, bytearray, memoryview)):
            self._bytes_value(v)
            return
        raise TypeError("unsupported value type: %r" % type(v))

    def _nibble(self, n):
        if self._is_high_nibble_empty:
            self.buffer.append((n << 4) & 0xFF)
            self._is_high_nibble_empty = False
        else:
            self.buffer[-1] |= n & 0x0F
            self._is_high_nibble_empty = True

    def _allign(self):
        if not self._is_high_nibble_empty:
            self._nibble(0)

    def _write_raw(self, data):
        # assert: the high nibble must be empty (the caller alligns)
        self.buffer += bytes(data)

    def _bytes_value(self, data, size_B=None):
        if size_B is None:
            size_B = len(data)
        self._nibble(TagV.Tag)
        self._nibble(Tag.Bytes)
        self._value_int(size_B, False, self._chain_size)
        self._allign()
        self._write_raw(data[:size_B])

    def _value_string(self, s):
        self._nibble(TagV.Tag)
        self._nibble(Tag.String)
        self._allign()
        raw = s.encode("utf-8")
        cut = raw.find(0)
        if cut >= 0:
            raw = raw[:cut]
        self._write_raw(raw)
        self._write_raw(b"\x00")

    def _match_int(self, magnitude, negative):
        if negative:
            # -3 .. -1
            if magnitude <= -_INT3_MIN:
                return VarInt.m1 - (magnitude - 1)
            # -19 .. -4
            if magnitude <= -_INT5_MIN:
                return VarInt.m19_4
        else:
            # 0 .. 3
            if magnitude <= _INT3_MAX:
                return VarInt.p0 + magnitude
            # 4 .. 19
            if magnitude <= _INT5_MAX:
                return VarInt.p4_19
        count = 64 - _countl_zero(magnitude)
        if count <= 10:
            if count <= 7:
                return VarInt.mInt7 if negative else VarInt.pInt7
            else:
                return VarInt.mInt10 if negative else VarInt.pInt10
        if count <= 27:
            if count <= 17:
                return VarInt.mInt17 if negative else VarInt.pInt17
            else:
                return VarInt.mInt27 if negative else VarInt.pInt27
        if count <= 38:
            return VarInt.mInt38 if negative else VarInt.pInt38
        if count <= 49:
            return VarInt.mInt49 if negative else VarInt.pInt49
        return VarInt.mInt64 if negative else VarInt.pInt64

    _NIBBLES_COUNT = {
        VarInt.p0: 1, VarInt.p1: 1, VarInt.p2: 1, VarInt.p3: 1,
        VarInt.m3: 1, VarInt.m2: 1, VarInt.m1: 1,
        VarInt.m19_4: 2, VarInt.p4_19: 2,
        VarInt.pInt7: 3, VarInt.mInt7: 3,
        VarInt.pInt10: 4, VarInt.mInt10: 4,
        VarInt.pInt17: 6, VarInt.mInt17: 6,
        VarInt.pInt27: 9, VarInt.mInt27: 9,
        VarInt.pInt38: 12, VarInt.mInt38: 12,
        VarInt.pInt49: 15, VarInt.mInt49: 15,
        VarInt.pInt64: 18, VarInt.mInt64: 18,
    }

    def _value_int(self, magnitude, negative, chain):
        """The heart of the int encoding; chain is the mutable (p1, p2) pair."""
        # Second-order predictor: base = 2*p1 - p2 over sign-magnitude pairs;
        # any overflow on the way forces the absolute encoding.
        p1, p2 = chain.p1, chain.p2
        delta_possible = p1.mag <= UINT64_MAX // 2
        base = None
        if delta_possible:
            base = Int65(p1.mag * 2, p1.neg).sub(p2)
            delta_possible = base is not None
        delta = None
        if delta_possible:
            delta = Int65(magnitude, negative).sub(base)
            delta_possible = delta is not None

        number_variant = self._match_int(magnitude, negative)
        number_nibbles = self._NIBBLES_COUNT[number_variant] + 2

        variant = VarInt.pInt64
        delta_nibbles = 0xFFFFFFFF
        if delta_possible:
            variant = self._match_int(delta.mag, delta.neg)
            delta_nibbles = self._NIBBLES_COUNT[variant]
        absolute = (not delta_possible) or number_nibbles < delta_nibbles
        # Constant reset tokens: 2 nibbles for zero, 3 for the extremes. They
        # are used only when cheaper than the chosen delta/absolute encoding.
        chosen_nibbles = number_nibbles if absolute else delta_nibbles
        if magnitude == 0:
            if 2 < chosen_nibbles:
                self._nibble(TagV.Tag)
                self._nibble(Tag.IntZero)
                chain.p2 = p1
                chain.p1 = Int65()
                return
        else:
            tagr = -1
            if negative:
                if magnitude == (1 << 31):
                    tagr = TagR.ResetToInt32Min
                elif magnitude == (1 << 63):
                    tagr = TagR.ResetToInt64Min
            else:
                if magnitude == (1 << 31) - 1:
                    tagr = TagR.ResetToInt32Max
                elif magnitude == (1 << 32) - 1:
                    tagr = TagR.ResetToUInt32Max
                elif magnitude == (1 << 63) - 1:
                    tagr = TagR.ResetToInt64Max
                elif magnitude == UINT64_MAX:
                    tagr = TagR.ResetToUInt64Max
            if tagr >= 0 and 3 < chosen_nibbles:
                self._nibble(TagV.Tag)
                self._nibble(Tag.ResetTo)
                self._nibble(tagr)
                chain.p2 = Int65(magnitude, negative)
                chain.p1 = Int65(magnitude, negative)
                return
        if absolute:
            variant = number_variant
            self._nibble(TagV.Tag)
            self._nibble(Tag.ResetToValue)
        # After a delta, the chain shifts by one (p2 becomes the old p1).
        # After an absolute, both chain values become the value itself,
        # so the next delta degenerates to the first difference.
        val = Int65(magnitude, negative)
        chain.p2 = val if absolute else p1
        chain.p1 = val
        payload = val if absolute else delta
        self._write_int(variant, payload.neg, payload.mag)

    _WRITE_INT_SHAPES = {
        VarInt.pInt7: (2, 0), VarInt.mInt7: (2, 0),
        VarInt.pInt10: (3, 0), VarInt.mInt10: (3, 0),
        VarInt.pInt17: (4, 1), VarInt.mInt17: (4, 1),
        VarInt.pInt27: (6, 2), VarInt.mInt27: (6, 2),
        VarInt.pInt38: (7, 4), VarInt.mInt38: (7, 4),
        VarInt.pInt49: (8, 6), VarInt.mInt49: (8, 6),
        VarInt.pInt64: (5, 12), VarInt.mInt64: (5, 12),
    }

    def _write_int(self, variant, negative, bits):
        if variant <= VarInt.m1:  # int3 window: the value rides the tag
            self._nibble(variant)
            return
        if variant == VarInt.p4_19:
            b = bits - _INT5_FOP
            self._nibble(TagV.VarIntP0 | ((b >> 3) & 0x3))
            self._nibble(b & 0x7)
            return
        if variant == VarInt.m19_4:
            b = _INT5_NOP + _INT5_FOM + bits
            self._nibble(TagV.VarIntP0 | ((b >> 3) & 0x3))
            self._nibble(b & 0x7)
            return
        count3b, count4b = self._WRITE_INT_SHAPES[variant]
        highest = (bits >> (count3b * 3 + count4b * 4)) & 0x1
        self._nibble((TagV.VarIntM0 if negative else TagV.VarIntP0) | highest)
        for i in range(count3b):
            shift = (count3b - i - 1) * 3 + count4b * 4
            var = 0x8 if i < count3b - 1 else 0x0
            self._nibble(var | ((bits >> shift) & 0x7))
        for i in range(count4b):
            shift = (count4b - i - 1) * 4
            self._nibble((bits >> shift) & 0xF)

    def _write_float_payload(self, value, count3b, count4b):
        for i in range(count3b):
            shift = (count3b - i - 1) * 3 + count4b * 4
            var = 0x8 if i < count3b - 1 else 0x0
            self._nibble(var | ((value >> shift) & 0x7))
        for i in range(count4b):
            shift = (count4b - i - 1) * 4
            self._nibble((value >> shift) & 0xF)

    def _value_float(self, number):
        if math.isnan(number):
            self._nibble(TagV.Tag)
            self._nibble(Tag.NaN)
            return
        if math.isinf(number):
            self._nibble(TagV.Tag)
            self._nibble(Tag.pInf if number > 0.0 else Tag.mInf)
            return
        # Optional rounding to the nearest value of the k-significant-bit
        # grid set by tolerance_prc(): rounds with a relative error of at
        # most 2^-k <= tolerance; the shift 0 stands for lossless.
        q = number
        shift = self._float_grid_shift
        if shift != 0:
            half = 1 << (shift - 1)
            q = _bits_to_float(((_bits_of(number) + half) >> shift) << shift)
        qb = _bits_of(q)
        P = 2.0 * self._prev_float - self._prev2_float
        x = qb ^ _bits_of(P)
        if x == 0:
            self._nibble(TagV.FloatXOR0)
            self._prev2_float = self._prev_float
            self._prev_float = P
            return
        if qb == 0:
            self._nibble(TagV.Tag)
            self._nibble(Tag.FloatZero)
            self._prev2_float = self._prev_float
            self._prev_float = 0.0
            return

        trail = _countr_zero(x)
        mlen = 64 - _countl_zero(x) - trail
        d = trail - self._prev_trail_zeros
        xor_class = _float_class(mlen)
        xor_cost = None
        if xor_class is not None:
            xor_cost = 1 + xor_class[0] + xor_class[1] \
                + (1 if -7 <= d <= 7 else 3)

        # The step count is a whole number of u-steps from the snapped
        # prediction; it is sent only when the decoder reproduces q bit-exactly.
        steps_n = None
        steps_class = None
        steps_cost = None
        anchor = _unit_exp2(_bits_of(self._prev_float))
        if anchor is not None and math.isfinite(P):
            snapped = _snap(P, anchor)
            if snapped is not None:
                scaled = _try_ldexp(q - snapped, -anchor)
                if math.isfinite(scaled):
                    n = math.floor(scaled + 0.5) if scaled != 0.0 else 0
                    if n == scaled and -(1 << 62) <= n < (1 << 62):
                        n = int(n)
                        if _bits_of(snapped + _try_ldexp(n, anchor)) == qb:
                            steps_n = n
                            steps_class = _float_class(
                                1 + abs(n).bit_length() if n else 1)
                            if steps_class is not None:
                                steps_cost = 1 + steps_class[0] \
                                    + steps_class[1]

        if xor_cost is not None and xor_cost <= 19 \
                and (steps_cost is None or xor_cost <= steps_cost):
            self._nibble(TagV.FloatXOR)
            self._write_float_payload(x >> trail, *xor_class)
            if -7 <= d <= 7:
                self._nibble(d + 7)
            else:
                self._nibble(0xF)
                self._nibble((trail >> 4) & 0xF)
                self._nibble(trail & 0xF)
            self._prev2_float = self._prev_float
            self._prev_float = q
            self._prev_trail_zeros = trail
            return
        if steps_cost is not None and steps_cost <= 19:
            count3b, count4b = steps_class
            capacity = 3 * count3b + 4 * count4b
            magnitude = abs(steps_n)
            payload = (magnitude & ((1 << (capacity - 1)) - 1)) \
                | ((1 if steps_n < 0 else 0) << (capacity - 1))
            self._nibble(TagV.FloatSteps)
            self._write_float_payload(payload, count3b, count4b)
            self._prev2_float = self._prev_float
            self._prev_float = q
            return
        # Neither prediction mode fits: an absolute 64-bit value behind the
        # reserved steps payload (sign 1, magnitude 0).
        self._nibble(TagV.FloatSteps)
        self._write_float_payload(1 << 6, 1, 1)
        for i in range(16):
            self._nibble((qb >> (60 - i * 4)) & 0xF)
        self._prev2_float = self._prev_float
        self._prev_float = q
