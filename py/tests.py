"""Byte-compatibility tests against the C++ NibblePack codec.

The reference blobs and canonical decodings below were produced by the C++
implementation (cpp/NibblePack.cpp, 46 cases covering every int class, the
TagR constants, strings/bytes with the size chain, nested containers, and the
float XOR/steps/absolute paths). The Python Writer must reproduce the exact
bytes; the Python Reader must produce the identical walk.

Run: python py/tests.py
"""

import math
import struct

from NibblePack import Writer, Reader, _bits_of, INT64_MIN, UINT64_MAX

REFERENCE = {
    "int_small": ("10FF", "a(u:0)"),
    "int_1_2_3": ("1100FF", "a(u:1,u:2,u:3)"),
    "int_4_19": ("180491FF", "a(u:4,u:5,u:19)"),
    "int_20": ("18A4AF4F", "a(u:20,i:-20)"),
    "int_21": ("18A5AF7F", "a(u:21,i:-21)"),
    "int_127": ("19F7ADF5FF", "a(u:127,i:-127)"),
    "int_128": ("18A80AE80F", "a(u:128,i:-128)"),
    "int_10bit": ("19FF7A8AF7EF", "a(u:1023,i:-1024)"),
    "int_17bit": ("19FFF7FA88AFF7FEFF", "a(u:131071,i:-131072)"),
    "int_27bit": ("19FFFFF7FFA889BFF7FFFEFF", "a(u:134217727,i:-134217728)"),
    "int_38bit": ("19FFFFFF7FFFFA889BFFF7FFFFFEFF", "a(u:274877906943,i:-274877906944)"),
    "int_49bit": ("19FFFFFFF7FFFFFFA88885FFFFFFFFFFFEFF", "a(u:562949953421311,i:-562949953421312)"),
    "int_64": ("17D47D3F", "a(u:9223372036854775807,i:-9223372036854775808)"),
    "uint64": ("17D5FF", "a(u:18446744073709551615)"),
    "zeros": ("10000F", "a(u:0,u:0,u:0,u:0)"),
    "linear12": ("1100000000000F", "a(u:1,u:2,u:3,u:4,u:5,u:6,u:7,u:8,u:9,u:10,u:11,u:12)"),
    "jumps": ("107D57C7D5FF", "a(u:0,u:18446744073709551615,u:0,u:18446744073709551615)"),
    "extremes": ("17D07D17D37D47A81BC8B527CF", "a(i:-2147483648,u:2147483647,i:-9223372036854775808,u:9223372036854775807,u:5,i:-98765,u:0)"),
    "second_order": ("19C4BC13333F", "a(u:100,u:103,u:109,u:118,u:130,u:145)"),
    "mixed_int_float": ("11D8A001F321C41F", "a(u:1,f:4004000000000000,u:3,f:4012000000000000)"),
    "floats_basic": ("1D887FFF33D055C5BDFF7C75FF", "a(f:3FF8000000000000,f:4002000000000000,f:C00E000000000000,f:3FC0000000000000)"),
    "floats_zero": ("1EDF7FF34C437BFF", "a(f:0000000000000000,f:3FF0000000000000,f:BFF0000000000000,f:0000000000000000)"),
    "floats_hit": ("1DF7FF34EEEF", "a(f:3FF0000000000000,f:4000000000000000,f:4008000000000000,f:4010000000000000)"),
    "floats_nan_inf": ("1777879D887FFF33FF", "a(f:nan,f:inf,f:-inf,f:3FF8000000000000)"),
    "floats_negzero": ("1D01F3FEFF", "a(f:8000000000000000,f:8000000000000000)"),
    "floats_escape": ("1DF7FF34C41C8BDB3BFFFF", "a(f:3FF0000000000000,f:3FF0000000000000,f:419D6F0000000000)"),
    "floats_lossless": ("1C403FB999999999999AEEFF", "a(f:3FB999999999999A,f:3FC999999999999A,f:3FD3333333333334)"),
    "floats_default_tol": ("1DBFE7333F27EC41FF", "a(f:3FB9998000000000,f:3FC9998000000000,f:3FD3330000000000)"),
    "floats_prc": ("1D88C02F7F2DCD75FF", "a(f:405EE00000000000,f:405F200000000000)"),
    "floats_steps": ("1D887FFF33D8B7FF6C06FF", "a(f:3FF8000000000000,f:3FF4000000000000,f:4004000000000000)"),
    "floats_absolute": ("1C40BFF0000000000001C403FF0000000000000F", "a(f:BFF0000000000001,f:3FF0000000000000)"),
    "strings": ("1730007368656C6C6F0073D0BFD180D0B8D0B2D0B5D18220D0BCD0B8D1800073616263007378787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787800FF", "a(s:,s:68656C6C6F,s:D0BFD180D0B8D0B2D0B5D18220D0BCD0B8D180,s:616263,s:787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878)"),
    "bytes": ("17407430010203748CC6ABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABFF", "a(b:,b:010203,b:ABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABAB)"),
    "bytes_sizes": ("11007481010203040574A101020304050F", "a(u:1,u:2,u:3,b:0102030405,b:0102030405,u:4)"),
    "arrays": ("171F7110F71715F712710FFFFF", "a(a(),a(u:1,u:2),a(a(u:1),a(u:2,a(u:3))))"),
    "maps": ("172F727361001FFF", "a(m(),m(s:61=u:1))"),
    "map_mixed": ("217378007379007161F7430908078C771B91F983FF", "m(u:1=s:78,s:79=a(u:1,u:2),b:090807=u:42,a()=u:9)"),
    "map_int_keys": ("2184B58B2AC38D4F", "m(u:1=u:10,u:2=u:20,u:3=u:30)"),
    "readme": ("27306E756D626572009F37306172726179007173737472696E67007072FFFF", "m(s:6E756D626572=u:123,s:6172726179=a(s:737472696E67,null,m()))"),
    "bools": ("1767576F", "a(true,false,true)"),
    "nulls": ("17070F", "a(null,null)"),
    "map_of_maps": ("273061007216F73062007216FF", "m(s:61=m(u:1=u:1),s:62=m(u:2=u:2))"),
    "float32_values": ("1DBFE7333F27CC8E6666DA8FF1CD732DE9F7FF9DDFC84E957F", "a(f:3FB9998000000000,f:BFF8000000000000,f:47EFF90000000000,f:8000000000000000,f:37A16C0000000000)"),
    "version_array": ("E3110F", "a(u:1,u:2)"),
    "version_map": ("E0273061001F", "m(s:61=u:1)"),
    "version_nested": ("EF273078007185FF", "m(s:78=a(u:9))"),
}


def _int_small(w):
    w.array(lambda a: a.value(0))


def _int_1_2_3(w):
    w.array(lambda a: a.value(1).value(2).value(3))


def _int_4_19(w):
    w.array(lambda a: a.value(4).value(5).value(19))


def _int_20(w):
    w.array(lambda a: a.value(20).value(-20))


def _int_21(w):
    w.array(lambda a: a.value(21).value(-21))


def _int_127(w):
    w.array(lambda a: a.value(127).value(-127))


def _int_128(w):
    w.array(lambda a: a.value(128).value(-128))


def _int_10bit(w):
    w.array(lambda a: a.value(1023).value(-1024))


def _int_17bit(w):
    w.array(lambda a: a.value(131071).value(-131072))


def _int_27bit(w):
    w.array(lambda a: a.value(134217727).value(-134217728))


def _int_38bit(w):
    w.array(lambda a: a.value((1 << 38) - 1).value(-(1 << 38)))


def _int_49bit(w):
    w.array(lambda a: a.value((1 << 49) - 1).value(-(1 << 49)))


def _int_64(w):
    w.array(lambda a: a.value((1 << 63) - 1).value(-(1 << 63)))


def _uint64(w):
    w.array(lambda a: a.value((1 << 64) - 1))


def _zeros(w):
    w.array(lambda a: a.value(0).value(0).value(0).value(0))


def _linear12(w):
    def body(a):
        for i in range(1, 13):
            a.value(i)
    w.array(body)


def _jumps(w):
    w.array(lambda a: a.value(0).value((1 << 64) - 1).value(0).value((1 << 64) - 1))


def _extremes(w):
    w.array(lambda a: a.value(-(1 << 31)).value((1 << 31) - 1)
            .value(-(1 << 63)).value((1 << 63) - 1)
            .value(5).value(-98765).value(0))


def _second_order(w):
    w.array(lambda a: a.value(100).value(103).value(109)
            .value(118).value(130).value(145))


def _mixed_int_float(w):
    w.array(lambda a: a.value(1).value(2.5).value(3).value(4.5))


def _floats_basic(w):
    w.array(lambda a: a.value(1.5).value(2.25).value(-3.75).value(0.125))


def _floats_zero(w):
    w.array(lambda a: a.value(0.0).value(1.0).value(-1.0).value(0.0))


def _floats_hit(w):
    w.array(lambda a: a.value(1.0).value(2.0).value(3.0).value(4.0))


def _floats_nan_inf(w):
    w.array(lambda a: a.value(math.nan).value(math.inf)
            .value(-math.inf).value(1.5))


def _floats_negzero(w):
    w.array(lambda a: a.value(-0.0).value(-0.0))


def _floats_escape(w):
    w.array(lambda a: a.value(1.0).value(1.0000000001).value(123456789.0))


def _floats_lossless(w):
    w.tolerance_prc(0.0)
    w.array(lambda a: a.value(0.1).value(0.2).value(0.30000000000000004))


def _floats_default_tol(w):
    w.array(lambda a: a.value(0.1).value(0.2).value(0.3))


def _floats_prc(w):
    w.tolerance_prc(0.5)
    w.array(lambda a: a.value(123.456).value(124.456))


def _floats_steps(w):
    w.tolerance_prc(0.0)
    w.array(lambda a: a.value(1.5).value(1.25).value(2.5))


def _floats_absolute(w):
    w.tolerance_prc(0.0)
    w.array(lambda a: a.value(-1.0000000000000002).value(1.0))


def _float32_values(w):
    vals = (0.1, -1.5, 3.4e38, -0.0, 1e-40)
    w.array(lambda a: [a.value(x, f32=True) for x in vals])


def _strings(w):
    w.array(lambda a: a.value("").value("hello").value("привет мир")
            .value("abc\x00def").value("x" * 300))


def _bytes(w):
    def body(a):
        a.bytes(b"").bytes(b"\x01\x02\x03").bytes(b"\xAB" * 300)
    w.array(body)


def _bytes_sizes(w):
    def body(a):
        t = b"\x01\x02\x03\x04\x05"
        a.value(1).value(2).value(3).bytes(t).bytes(t).value(4)
    w.array(body)


def _arrays(w):
    def body(a):
        a.array(None)
        a.array(lambda a2: a2.value(1).value(2))

        def deep2(a2):
            a2.array(lambda a3: a3.value(1))

            def deep3(a3):
                a3.value(2)
                a3.array(lambda a4: a4.value(3))
            a2.array(deep3)
        a.array(deep2)
    w.array(body)


def _maps(w):
    def body(a):
        a.map(None)
        a.map(lambda m: m.key("a").value(1))
    w.array(body)


def _map_mixed(w):
    def body(m):
        m.key(1).value("x")
        m.key("y").array(lambda a: a.value(1).value(2))
        m.key_bytes(b"\x09\x08\x07").value(42)
        m.key_array(lambda a: a.value(9)).value(43)
    w.map(body)


def _map_int_keys(w):
    w.map(lambda m: m.key(1).value(10).key(2).value(20).key(3).value(30))


def _readme(w):
    def body(m):
        m.key("number").value(123)
        m.key("array").array(lambda a: a.value("string").value(None).map(None))
    w.map(body)


def _bools(w):
    w.array(lambda a: a.value(True).value(False).value(True))


def _nulls(w):
    w.array(lambda a: a.value(None).value(None))


def _map_of_maps(w):
    def body(m):
        m.key("a").map(lambda m2: m2.key(1).value(1))
        m.key("b").map(lambda m2: m2.key(2).value(2))
    w.map(body)


def _version_array(w):
    w.array(lambda a: a.value(1).value(2), 3)


def _version_map(w):
    w.map(lambda m: m.key("a").value(1), 0)


def _version_nested(w):
    def body(m):
        m.key("x").array(lambda a: a.value(9))
    w.map(body, 15)


CASES = {
    "int_small": _int_small,
    "int_1_2_3": _int_1_2_3,
    "int_4_19": _int_4_19,
    "int_20": _int_20,
    "int_21": _int_21,
    "int_127": _int_127,
    "int_128": _int_128,
    "int_10bit": _int_10bit,
    "int_17bit": _int_17bit,
    "int_27bit": _int_27bit,
    "int_38bit": _int_38bit,
    "int_49bit": _int_49bit,
    "int_64": _int_64,
    "uint64": _uint64,
    "zeros": _zeros,
    "linear12": _linear12,
    "jumps": _jumps,
    "extremes": _extremes,
    "second_order": _second_order,
    "mixed_int_float": _mixed_int_float,
    "floats_basic": _floats_basic,
    "floats_zero": _floats_zero,
    "floats_hit": _floats_hit,
    "floats_nan_inf": _floats_nan_inf,
    "floats_negzero": _floats_negzero,
    "floats_escape": _floats_escape,
    "floats_lossless": _floats_lossless,
    "floats_default_tol": _floats_default_tol,
    "floats_prc": _floats_prc,
    "floats_steps": _floats_steps,
    "floats_absolute": _floats_absolute,
    "float32_values": _float32_values,
    "strings": _strings,
    "bytes": _bytes,
    "bytes_sizes": _bytes_sizes,
    "arrays": _arrays,
    "maps": _maps,
    "map_mixed": _map_mixed,
    "map_int_keys": _map_int_keys,
    "readme": _readme,
    "bools": _bools,
    "nulls": _nulls,
    "map_of_maps": _map_of_maps,
    "version_array": _version_array,
    "version_map": _version_map,
    "version_nested": _version_nested,
}


def canonical(v):
    """Mirrors the C++ dump format (floats as raw IEEE bit patterns)."""
    if v.is_null():
        return "null"
    if v.is_bool():
        return "true" if v.as_bool() else "false"
    if v.is_uint():
        return "u:%d" % v.as_uint()
    if v.is_int():
        return "i:%d" % v.as_int()
    if v.is_float():
        d = v.as_float64()
        if math.isnan(d):
            return "f:nan"
        if math.isinf(d):
            return "f:inf" if d > 0 else "f:-inf"
        return "f:%016X" % _bits_of(d)
    if v.is_string():
        return "s:" + v.as_string_bytes().hex().upper()
    if v.is_bytes():
        return "b:" + v.as_bytes().hex().upper()
    if v.is_array():
        parts = []
        v.array(lambda i, e: parts.append(canonical(e)))
        return "a(" + ",".join(parts) + ")"
    if v.is_map():
        parts = []
        v.map(lambda k, e: parts.append(canonical(k) + "=" + canonical(e)))
        return "m(" + ",".join(parts) + ")"
    return "?"


def _snapshot(e):
    """Extract the value synchronously: the Value is a reusable view (like
    the C++ one), so it must not outlive the handler call."""
    if e.is_null():
        return ("null",)
    if e.is_bool():
        return ("bool", e.as_bool())
    if e.is_uint():
        return ("uint", e.as_uint())
    if e.is_int():
        return ("int", e.as_int())
    if e.is_float():
        d = e.as_float64()
        if math.isnan(d):
            return ("nan",)
        return ("float", _bits_of(d))
    if e.is_string():
        return ("str", e.as_string())
    if e.is_bytes():
        return ("bytes", e.as_bytes())
    return ("?",)


def _fuzz():
    """Deterministic fuzz: random int64/uint64, float bit patterns (NaN, inf,
    denormals), strings and bytes - a lossless round-trip, then the lossy
    per-sample drift guarantee."""
    import random
    rng = random.Random(20261201)

    def expected(v):
        if v is None:
            return ("null",)
        if isinstance(v, bool):
            return ("bool", v)
        if isinstance(v, int):
            return ("int", v) if v < 0 else ("uint", v)
        if isinstance(v, float):
            if math.isnan(v):
                return ("nan",)
            return ("float", _bits_of(v))
        if isinstance(v, str):
            return ("str", v)
        return ("bytes", bytes(v))

    # lossless: exact round-trip
    values = []
    for _ in range(2000):
        kind = rng.randrange(6)
        if kind == 0:
            values.append(rng.randint(INT64_MIN, UINT64_MAX))
        elif kind == 1:
            bits = rng.getrandbits(64)
            values.append(struct.unpack("<d", struct.pack("<Q", bits))[0])
        elif kind == 2:
            values.append("s%d" % rng.randrange(10 ** 6))
        elif kind == 3:
            values.append(rng.randbytes(rng.randrange(64)))
        elif kind == 4:
            values.append(None)
        else:
            values.append(rng.randrange(2) == 1)
    w = Writer()
    w.tolerance_prc(0.0)

    def body(a):
        for v in values:
            a.value(v)
    w.array(body)
    r = Reader()
    r.assign(w.buffer)
    back = []
    r.parse(lambda v: v.array(lambda i, e: back.append(_snapshot(e))))
    assert len(back) == len(values)
    for orig, got in zip(values, back):
        assert got == expected(orig), (orig, got)

    # lossy: the per-sample drift guarantee |decoded - original| <= tol*|original|
    tol = 0.01
    values2 = [rng.random() * (10.0 ** rng.randint(-9, 9)) * rng.choice([1, -1])
               for _ in range(2000)]
    w2 = Writer()
    w2.tolerance_prc(tol * 100.0)

    def body2(a):
        for v in values2:
            a.value(v)
    w2.array(body2)
    r2 = Reader()
    r2.assign(w2.buffer)
    back2 = []
    r2.parse(lambda v: v.array(lambda i, e: back2.append(e.as_float64())))
    assert len(back2) == len(values2)
    for orig, got in zip(values2, back2):
        assert abs(got - orig) <= tol * abs(orig), (orig, got, tol * abs(orig))


def main():
    assert set(REFERENCE) == set(CASES), (set(REFERENCE) ^ set(CASES))
    for name, (hex_str, want) in REFERENCE.items():
        w = Writer()
        CASES[name](w)
        got_hex = bytes(w.buffer).hex().upper()
        assert got_hex == hex_str, (name, "writer", got_hex, hex_str)
        r = Reader()
        r.assign(bytes.fromhex(hex_str))
        parts = []
        # the C++ dump canon appends each handler call to one string with
        # no separator; version stamps are skipped by the reader itself
        r.parse(lambda v: parts.append(canonical(v)))
        got = "".join(parts)
        assert got == want, (name, "reader", got, want)
    _fuzz()
    print("OK: %d reference cases (writer bytes + reader walk match the C++) "
          "and the fuzz round-trips" % len(REFERENCE))


if __name__ == "__main__":
    main()
