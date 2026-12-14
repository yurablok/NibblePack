// NibblePack tests: C++ reference bytes, reader walk, fuzz and object mode.
//
// Run: node --experimental-strip-types ts/tests.ts

import { Niblp } from "./NibblePack.ts";


function assert(condition: unknown, message: string): asserts condition {
    if (!condition) {
        throw new Error(message);
    }
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
    if (!Object.is(actual, expected)) {
        throw new Error(`${message}: ${String(actual)} !== ${String(expected)}`);
    }
}

function assertDeep(actual: unknown, expected: unknown, message: string): void {
    if (Object.is(actual, expected)) {
        return;
    }
    if (actual instanceof Uint8Array && expected instanceof Uint8Array) {
        assert(actual.length === expected.length, `${message}: bytes length`);
        for (let i = 0; i < actual.length; i++) {
            assert(actual[i] === expected[i], `${message}: byte ${i}`);
        }
        return;
    }
    if (Array.isArray(actual) && Array.isArray(expected)) {
        assert(actual.length === expected.length, `${message}: array length`);
        for (let i = 0; i < actual.length; i++) {
            assertDeep(actual[i], expected[i], `${message}[${i}]`);
        }
        return;
    }
    if (typeof actual === "object" && actual !== null
            && typeof expected === "object" && expected !== null) {
        const actualKeys = Object.keys(actual);
        const expectedKeys = Object.keys(expected);
        assertDeep(actualKeys, expectedKeys, `${message}: keys`);
        for (const key of actualKeys) {
            assertDeep(
                (actual as Record<string, unknown>)[key],
                (expected as Record<string, unknown>)[key],
                `${message}.${key}`);
        }
        return;
    }
    throw new Error(`${message}: ${String(actual)} !== ${String(expected)}`);
}


function bytesOfHex(hex: string): Uint8Array {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
}

function hexOf(bytes: Uint8Array): string {
    let hex = "";
    for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, "0").toUpperCase();
    }
    return hex;
}

const c_float64View = new DataView(new ArrayBuffer(8));

function bitsOf(value: number): bigint {
    c_float64View.setFloat64(0, value);
    return c_float64View.getBigUint64(0);
}

function floatOfBits(bits: bigint): number {
    c_float64View.setBigUint64(0, bits);
    return c_float64View.getFloat64(0);
}


// Writer bytes and reader canonical walk for every int class, the TagR
// constants, floats, strings, bytes, nested containers and versions.
const c_reference: Readonly<Record<string, readonly [string, string]>> = {
    "int_small": ["10FF", "a(u:0)"],
    "int_1_2_3": ["1100FF", "a(u:1,u:2,u:3)"],
    "int_4_19": ["180491FF", "a(u:4,u:5,u:19)"],
    "int_20": ["18A4AF4F", "a(u:20,i:-20)"],
    "int_21": ["18A5AF7F", "a(u:21,i:-21)"],
    "int_127": ["19F7ADF5FF", "a(u:127,i:-127)"],
    "int_128": ["18A80AE80F", "a(u:128,i:-128)"],
    "int_10bit": ["19FF7A8AF7EF", "a(u:1023,i:-1024)"],
    "int_17bit": ["19FFF7FA88AFF7FEFF", "a(u:131071,i:-131072)"],
    "int_27bit": ["19FFFFF7FFA889BFF7FFFEFF", "a(u:134217727,i:-134217728)"],
    "int_38bit": ["19FFFFFF7FFFFA889BFFF7FFFFFEFF", "a(u:274877906943,i:-274877906944)"],
    "int_49bit": ["19FFFFFFF7FFFFFFA88885FFFFFFFFFFFEFF", "a(u:562949953421311,i:-562949953421312)"],
    "int_64": ["17D47D3F", "a(u:9223372036854775807,i:-9223372036854775808)"],
    "uint64": ["17D5FF", "a(u:18446744073709551615)"],
    "zeros": ["10000F", "a(u:0,u:0,u:0,u:0)"],
    "linear12": ["1100000000000F", "a(u:1,u:2,u:3,u:4,u:5,u:6,u:7,u:8,u:9,u:10,u:11,u:12)"],
    "jumps": ["107D57C7D5FF", "a(u:0,u:18446744073709551615,u:0,u:18446744073709551615)"],
    "extremes": ["17D07D17D37D47A81BC8B527CF", "a(i:-2147483648,u:2147483647,i:-9223372036854775808,u:9223372036854775807,u:5,i:-98765,u:0)"],
    "second_order": ["19C4BC13333F", "a(u:100,u:103,u:109,u:118,u:130,u:145)"],
    "mixed_int_float": ["11D8A001F321C41F", "a(u:1,f:4004000000000000,u:3,f:4012000000000000)"],
    "floats_basic": ["1D887FFF33D055C5BDFF7C75FF", "a(f:3FF8000000000000,f:4002000000000000,f:C00E000000000000,f:3FC0000000000000)"],
    "floats_zero": ["1EDF7FF34C437BFF", "a(f:0000000000000000,f:3FF0000000000000,f:BFF0000000000000,f:0000000000000000)"],
    "floats_hit": ["1DF7FF34EEEF", "a(f:3FF0000000000000,f:4000000000000000,f:4008000000000000,f:4010000000000000)"],
    "floats_nan_inf": ["1777879D887FFF33FF", "a(f:nan,f:inf,f:-inf,f:3FF8000000000000)"],
    "floats_negzero": ["1D01F3FEFF", "a(f:8000000000000000,f:8000000000000000)"],
    "floats_escape": ["1DF7FF34C41C8BDB3BFFFF", "a(f:3FF0000000000000,f:3FF0000000000000,f:419D6F0000000000)"],
    "floats_lossless": ["1C403FB999999999999AEEFF", "a(f:3FB999999999999A,f:3FC999999999999A,f:3FD3333333333334)"],
    "floats_default_tol": ["1DBFE7333F27EC41FF", "a(f:3FB9998000000000,f:3FC9998000000000,f:3FD3330000000000)"],
    "floats_prc": ["1D88C02F7F2DCD75FF", "a(f:405EE00000000000,f:405F200000000000)"],
    "floats_steps": ["1D887FFF33D8B7FF6C06FF", "a(f:3FF8000000000000,f:3FF4000000000000,f:4004000000000000)"],
    "floats_absolute": ["1C40BFF0000000000001C403FF0000000000000F", "a(f:BFF0000000000001,f:3FF0000000000000)"],
    "strings": ["1730007368656C6C6F0073D0BFD180D0B8D0B2D0B5D18220D0BCD0B8D1800073616263007378787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787800FF", "a(s:,s:68656C6C6F,s:D0BFD180D0B8D0B2D0B5D18220D0BCD0B8D180,s:616263,s:787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878787878)"],
    "bytes": ["17407430010203748CC6ABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABFF", "a(b:,b:010203,b:ABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABABAB)"],
    "bytes_sizes": ["11007481010203040574A101020304050F", "a(u:1,u:2,u:3,b:0102030405,b:0102030405,u:4)"],
    "arrays": ["171F7110F71715F712710FFFFF", "a(a(),a(u:1,u:2),a(a(u:1),a(u:2,a(u:3))))"],
    "maps": ["172F727361001FFF", "a(m(),m(s:61=u:1))"],
    "map_mixed": ["217378007379007161F7430908078C771B91F983FF", "m(u:1=s:78,s:79=a(u:1,u:2),b:090807=u:42,a()=u:9)"],
    "map_int_keys": ["2184B58B2AC38D4F", "m(u:1=u:10,u:2=u:20,u:3=u:30)"],
    "readme": ["27306E756D626572009F37306172726179007173737472696E67007072FFFF", "m(s:6E756D626572=u:123,s:6172726179=a(s:737472696E67,null,m()))"],
    "bools": ["1767576F", "a(true,false,true)"],
    "nulls": ["17070F", "a(null,null)"],
    "map_of_maps": ["273061007216F73062007216FF", "m(s:61=m(u:1=u:1),s:62=m(u:2=u:2))"],
    "float32_values": ["1DBFE7333F27CC8E6666DA8FF1CD732DE9F7FF9DDFC84E957F", "a(f:3FB9998000000000,f:BFF8000000000000,f:47EFF90000000000,f:8000000000000000,f:37A16C0000000000)"],
    "version_array": ["E3110F", "a(u:1,u:2)"],
    "version_map": ["E0273061001F", "m(s:61=u:1)"],
    "version_nested": ["EF273078007185FF", "m(s:78=a(u:9))"],
};


const c_cases: Readonly<Record<string, (writer: Niblp.Writer) => void>> = {
    int_small: (writer) => writer.array((array) => array.value(0)),
    int_1_2_3: (writer) => writer.array((array) => {
        array.value(1).value(2).value(3);
    }),
    int_4_19: (writer) => writer.array((array) => {
        array.value(4).value(5).value(19);
    }),
    int_20: (writer) => writer.array((array) => {
        array.value(20).value(-20);
    }),
    int_21: (writer) => writer.array((array) => {
        array.value(21).value(-21);
    }),
    int_127: (writer) => writer.array((array) => {
        array.value(127).value(-127);
    }),
    int_128: (writer) => writer.array((array) => {
        array.value(128).value(-128);
    }),
    int_10bit: (writer) => writer.array((array) => {
        array.value(1023).value(-1024);
    }),
    int_17bit: (writer) => writer.array((array) => {
        array.value(131071).value(-131072);
    }),
    int_27bit: (writer) => writer.array((array) => {
        array.value(134217727).value(-134217728);
    }),
    int_38bit: (writer) => writer.array((array) => {
        array.value((1n << 38n) - 1n).value(-(1n << 38n));
    }),
    int_49bit: (writer) => writer.array((array) => {
        array.value((1n << 49n) - 1n).value(-(1n << 49n));
    }),
    int_64: (writer) => writer.array((array) => {
        array.value((1n << 63n) - 1n).value(-(1n << 63n));
    }),
    uint64: (writer) => writer.array((array) => {
        array.value((1n << 64n) - 1n);
    }),
    zeros: (writer) => writer.array((array) => {
        array.value(0).value(0).value(0).value(0);
    }),
    linear12: (writer) => writer.array((array) => {
        for (let i = 1; i <= 12; i++) {
            array.value(i);
        }
    }),
    jumps: (writer) => writer.array((array) => {
        array.value(0).value((1n << 64n) - 1n)
            .value(0).value((1n << 64n) - 1n);
    }),
    extremes: (writer) => writer.array((array) => {
        array.value(-(1n << 31n)).value((1n << 31n) - 1n)
            .value(-(1n << 63n)).value((1n << 63n) - 1n)
            .value(5).value(-98765).value(0);
    }),
    second_order: (writer) => writer.array((array) => {
        array.value(100).value(103).value(109)
            .value(118).value(130).value(145);
    }),
    mixed_int_float: (writer) => writer.array((array) => {
        array.value(1).valueFloat64(2.5)
            .value(3).valueFloat64(4.5);
    }),
    floats_basic: (writer) => writer.array((array) => {
        array.valueFloat64(1.5).valueFloat64(2.25)
            .valueFloat64(-3.75).valueFloat64(0.125);
    }),
    floats_zero: (writer) => writer.array((array) => {
        array.valueFloat64(0.0).valueFloat64(1.0)
            .valueFloat64(-1.0).valueFloat64(0.0);
    }),
    floats_hit: (writer) => writer.array((array) => {
        array.valueFloat64(1.0).valueFloat64(2.0)
            .valueFloat64(3.0).valueFloat64(4.0);
    }),
    floats_nan_inf: (writer) => writer.array((array) => {
        array.valueFloat64(Number.NaN)
            .valueFloat64(Number.POSITIVE_INFINITY)
            .valueFloat64(Number.NEGATIVE_INFINITY)
            .valueFloat64(1.5);
    }),
    floats_negzero: (writer) => writer.array((array) => {
        array.valueFloat64(-0.0).valueFloat64(-0.0);
    }),
    floats_escape: (writer) => writer.array((array) => {
        array.valueFloat64(1.0).valueFloat64(1.0000000001)
            .valueFloat64(123456789.0);
    }),
    floats_lossless: (writer) => {
        writer.tolerance_prc(0.0);
        writer.array((array) => {
            array.valueFloat64(0.1).valueFloat64(0.2)
                .valueFloat64(0.30000000000000004);
        });
    },
    floats_default_tol: (writer) => writer.array((array) => {
        array.valueFloat64(0.1).valueFloat64(0.2).valueFloat64(0.3);
    }),
    floats_prc: (writer) => {
        writer.tolerance_prc(0.5);
        writer.array((array) => {
            array.valueFloat64(123.456).valueFloat64(124.456);
        });
    },
    floats_steps: (writer) => {
        writer.tolerance_prc(0.0);
        writer.array((array) => {
            array.valueFloat64(1.5).valueFloat64(1.25).valueFloat64(2.5);
        });
    },
    floats_absolute: (writer) => {
        writer.tolerance_prc(0.0);
        writer.array((array) => {
            array.valueFloat64(-1.0000000000000002).valueFloat64(1.0);
        });
    },
    float32_values: (writer) => {
        const values = [0.1, -1.5, 3.4e38, -0.0, 1e-40];
        writer.array((array) => {
            for (const value of values) {
                array.value(value, true);
            }
        });
    },
    strings: (writer) => writer.array((array) => {
        array.value("").value("hello").value("привет мир")
            .value("abc\x00def").value("x".repeat(300));
    }),
    bytes: (writer) => writer.array((array) => {
        array.bytes(new Uint8Array(0))
            .bytes(new Uint8Array([1, 2, 3]))
            .bytes(new Uint8Array(300).fill(0xAB));
    }),
    bytes_sizes: (writer) => {
        const bytes = new Uint8Array([1, 2, 3, 4, 5]);
        writer.array((array) => {
            array.value(1).value(2).value(3)
                .bytes(bytes).bytes(bytes).value(4);
        });
    },
    arrays: (writer) => writer.array((array) => {
        array.array();
        array.array((nested) => nested.value(1).value(2));
        array.array((nested) => {
            nested.array((deep) => deep.value(1));
            nested.array((deep) => {
                deep.value(2);
                deep.array((deeper) => deeper.value(3));
            });
        });
    }),
    maps: (writer) => writer.array((array) => {
        array.map();
        array.map((map) => map.key("a").value(1));
    }),
    map_mixed: (writer) => writer.map((map) => {
        map.key(1).value("x");
        map.key("y").array((array) => array.value(1).value(2));
        map.key(new Uint8Array([9, 8, 7])).value(42);
        map.key([9]).value(43);
    }),
    map_int_keys: (writer) => writer.map((map) => {
        map.key(1).value(10).key(2).value(20).key(3).value(30);
    }),
    readme: (writer) => writer.map((map) => {
        map.key("number").value(123);
        map.key("array").array((array) => {
            array.value("string").value(null).map();
        });
    }),
    bools: (writer) => writer.array((array) => {
        array.value(true).value(false).value(true);
    }),
    nulls: (writer) => writer.array((array) => {
        array.value(null).value(null);
    }),
    map_of_maps: (writer) => writer.map((map) => {
        map.key("a").map((nested) => nested.key(1).value(1));
        map.key("b").map((nested) => nested.key(2).value(2));
    }),
    version_array: (writer) => writer.array((array) => {
        array.value(1).value(2);
    }, 3),
    version_map: (writer) => writer.map((map) => {
        map.key("a").value(1);
    }, 0),
    version_nested: (writer) => writer.map((map) => {
        map.key("x").array((array) => array.value(9));
    }, 15),
};


function canonical(value: Niblp.Value): string {
    if (value.isNull()) {
        return "null";
    }
    if (value.isBool()) {
        return value.asBool() ? "true" : "false";
    }
    if (value.isUint()) {
        return `u:${value.asUint()}`;
    }
    if (value.isInt()) {
        return `i:${value.asInt()}`;
    }
    if (value.isFloat()) {
        const number = value.asFloat64();
        if (Number.isNaN(number)) {
            return "f:nan";
        }
        if (!Number.isFinite(number)) {
            return 0.0 < number ? "f:inf" : "f:-inf";
        }
        return `f:${bitsOf(number).toString(16).padStart(16, "0").toUpperCase()}`;
    }
    if (value.isString()) {
        return `s:${hexOf(value.asStringBytes())}`;
    }
    if (value.isBytes()) {
        return `b:${hexOf(value.asBytes())}`;
    }
    if (value.isArray()) {
        const parts: string[] = [];
        value.array((_idx, element) => {
            parts.push(canonical(element));
        });
        return `a(${parts.join(",")})`;
    }
    if (value.isMap()) {
        const parts: string[] = [];
        value.map((key, element) => {
            parts.push(`${canonical(key)}=${canonical(element)}`);
        });
        return `m(${parts.join(",")})`;
    }
    return "?";
}


function testReference(): void {
    const referenceNames = Object.keys(c_reference).sort();
    const caseNames = Object.keys(c_cases).sort();
    assertDeep(caseNames, referenceNames, "reference/case names");

    for (const [name, [wantHex, wantCanon]] of Object.entries(c_reference)) {
        const writer = new Niblp.Writer();
        c_cases[name](writer);
        const gotHex = hexOf(writer.buffer);
        assertEqual(gotHex, wantHex, `${name}: writer`);

        const reader = new Niblp.Reader();
        reader.assign(bytesOfHex(wantHex));
        const parts: string[] = [];
        reader.parse((value) => {
            parts.push(canonical(value));
        });
        assertEqual(parts.join(""), wantCanon, `${name}: reader`);
    }
}


function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
    };
}

function randomUint64(random: () => number): bigint {
    let value = 0n;
    for (let i = 0; i < 2; i++) {
        value = (value << 32n)
            | BigInt(Math.floor(random() * 0x100000000));
    }
    return value;
}

function randomBytes(random: () => number, size_B: number): Uint8Array {
    const bytes = new Uint8Array(size_B);
    for (let i = 0; i < size_B; i++) {
        bytes[i] = Math.floor(random() * 0x100);
    }
    return bytes;
}

function randomString(random: () => number, size: number): string {
    let text = "";
    for (let i = 0; i < size; i++) {
        text += String.fromCharCode(32 + Math.floor(random() * 95));
    }
    return text;
}

function randomScalar(random: () => number): unknown {
    switch (Math.floor(random() * 6)) {
    case 0: {
        const bits = randomUint64(random);
        return random() < 0.5
            ? BigInt.asIntN(64, bits)
            : BigInt.asUintN(64, bits);
    }
    case 1:
        return floatOfBits(randomUint64(random));
    case 2:
        return randomString(random, Math.floor(random() * 20));
    case 3:
        return randomBytes(random, Math.floor(random() * 32));
    case 4:
        return random() < 0.5;
    default:
        return null;
    }
}

function snapshot(value: Niblp.Value): unknown {
    if (value.isNull()) {
        return null;
    }
    if (value.isBool()) {
        return ["bool", value.asBool()];
    }
    if (value.isUint()) {
        return ["uint", value.asUint()];
    }
    if (value.isInt()) {
        return ["int", value.asInt()];
    }
    if (value.isFloat()) {
        const number = value.asFloat64();
        return Number.isNaN(number) ? ["nan"] : ["float", bitsOf(number)];
    }
    if (value.isString()) {
        return ["str", value.asString()];
    }
    if (value.isBytes()) {
        return ["bytes", value.asBytes()];
    }
    throw new Error("unexpected value kind");
}

function expectedSnapshot(value: unknown): unknown {
    if (value === null) {
        return null;
    }
    if (typeof value === "boolean") {
        return ["bool", value];
    }
    if (typeof value === "bigint") {
        return value < 0n ? ["int", value] : ["uint", value];
    }
    if (typeof value === "number") {
        return Number.isNaN(value) ? ["nan"] : ["float", bitsOf(value)];
    }
    if (typeof value === "string") {
        return ["str", value];
    }
    if (value instanceof Uint8Array) {
        return ["bytes", value];
    }
    throw new Error("unexpected input value");
}

function testFuzz(): void {
    const random = mulberry32(20261201);
    const values: unknown[] = [];
    for (let i = 0; i < 2000; i++) {
        values.push(randomScalar(random));
    }

    const writer = new Niblp.Writer();
    writer.tolerance_prc(0.0);
    writer.array((array) => {
        for (const value of values) {
            array.value(value);
        }
    });

    const reader = new Niblp.Reader();
    reader.assign(writer.buffer);
    const decoded: unknown[] = [];
    reader.parse((top) => {
        top.array((_idx, element) => {
            decoded.push(snapshot(element));
        });
    });
    assertEqual(decoded.length, values.length, "fuzz: count");
    for (let i = 0; i < values.length; i++) {
        assertDeep(decoded[i], expectedSnapshot(values[i]), `fuzz[${i}]`);
    }

    const tolerance = 0.01;
    const lossy: number[] = [];
    for (let i = 0; i < 2000; i++) {
        const amplitude = 10 ** (Math.floor(random() * 19) - 9);
        lossy.push(random() * amplitude * (random() < 0.5 ? -1.0 : 1.0));
    }

    const lossyWriter = new Niblp.Writer();
    lossyWriter.tolerance_prc(tolerance * 100.0);
    lossyWriter.array((array) => {
        for (const value of lossy) {
            array.valueFloat64(value);
        }
    });

    const lossyReader = new Niblp.Reader();
    lossyReader.assign(lossyWriter.buffer);
    const drift: number[] = [];
    lossyReader.parse((top) => {
        top.array((_idx, element) => {
            drift.push(element.asFloat64());
        });
    });
    assertEqual(drift.length, lossy.length, "fuzz drift: count");
    for (let i = 0; i < lossy.length; i++) {
        const error = Math.abs(drift[i] - lossy[i]);
        assert(error <= tolerance * Math.abs(lossy[i]), `fuzz drift[${i}]`);
    }
}


function testObjectMode(): void {
    const readme = new Niblp.Writer();
    readme.write({ number: 123, array: ["string", null, {}] });
    assertEqual(
        hexOf(readme.buffer),
        c_reference.readme[0],
        "object readme: writer");

    const readmeReader = new Niblp.Reader();
    readmeReader.assign(readme.buffer);
    assertDeep(
        readmeReader.parse(),
        { number: 123, array: ["string", null, {}] },
        "object readme: reader");

    const intKeysWriter = new Niblp.Writer();
    intKeysWriter.write(new Map<unknown, unknown>([
        [1, 10],
        [2, 20],
        [3, 30],
    ]));
    assertEqual(
        hexOf(intKeysWriter.buffer),
        c_reference.map_int_keys[0],
        "object int keys: writer");

    const intKeysReader = new Niblp.Reader();
    intKeysReader.assign(intKeysWriter.buffer);
    assertDeep(
        intKeysReader.parse(),
        { "1": 10, "2": 20, "3": 30 },
        "object int keys: reader");

    const exotic = new Map<unknown, unknown>([
        [new Uint8Array([1, 2]), "bytes-key"],
        ["s", 1n],
    ]);
    const exoticWriter = new Niblp.Writer();
    exoticWriter.write(exotic);
    const exoticReader = new Niblp.Reader();
    exoticReader.assign(exoticWriter.buffer);
    const exoticValue = exoticReader.parse();
    assert(exoticValue instanceof Map, "object exotic: Map expected");
    const keys = [...exoticValue.keys()];
    assertDeep(keys[0], new Uint8Array([1, 2]), "object exotic: key");
    assertEqual(exoticValue.get("s"), 1, "object exotic: value");

    const protoInput: Record<string, unknown> = Object.create(null);
    protoInput["__proto__"] = "safe";
    const protoWriter = new Niblp.Writer();
    protoWriter.write(protoInput);
    const protoReader = new Niblp.Reader();
    protoReader.assign(protoWriter.buffer);
    const protoOutput = protoReader.parse() as Record<string, unknown>;
    assertEqual(protoOutput["__proto__"], "safe", "object __proto__");
    assertEqual(Object.getPrototypeOf(protoOutput), Object.prototype,
        "object __proto__: prototype");
    assertEqual(({} as Record<string, unknown>)["polluted"], undefined,
        "object __proto__: pollution");

    const bigintWriter = new Niblp.Writer();
    bigintWriter.write({
        uint: (1n << 64n) - 1n,
        int: -(1n << 63n),
        small: 42,
        negative: -42,
    });
    const bigintReader = new Niblp.Reader();
    bigintReader.assign(bigintWriter.buffer);
    assertDeep(bigintReader.parse(), {
        uint: (1n << 64n) - 1n,
        int: -(1n << 63n),
        small: 42,
        negative: -42,
    }, "object bigint");

    const roundTrip = new Niblp.Writer();
    roundTrip.tolerance_prc(0.0);
    const source = {
        n: 123,
        f: 1.5,
        neg: -0.125,
        s: "привет",
        b: false,
        z: null,
        bytes: new Uint8Array([1, 2, 3]),
        arr: [1, "x", true, [2], { y: 3 }],
    };
    roundTrip.write(source);
    const roundTripReader = new Niblp.Reader();
    roundTripReader.assign(roundTrip.buffer);
    assertDeep(roundTripReader.parse(), source, "object round-trip");

    const scalars: Array<[unknown, unknown]> = [
        [0, 0],
        [123, 123],
        [-123, -123],
        [(1n << 64n) - 1n, (1n << 64n) - 1n],
        [-(1n << 63n), -(1n << 63n)],
        ["hello", "hello"],
        [true, true],
        [false, false],
        [null, null],
        [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])],
    ];
    for (const [input, expected] of scalars) {
        const writer = new Niblp.Writer();
        writer.write(input);
        const reader = new Niblp.Reader();
        reader.assign(writer.buffer);
        assertDeep(reader.parse(), expected, `object scalar ${String(input)}`);
    }

    const floatWriter = new Niblp.Writer();
    floatWriter.tolerance_prc(0.0);
    floatWriter.write(1.5);
    const floatReader = new Niblp.Reader();
    floatReader.assign(floatWriter.buffer);
    assertEqual(floatReader.parse(), 1.5, "object scalar float");

    const negZeroWriter = new Niblp.Writer();
    negZeroWriter.write(-0.0);
    const negZeroReader = new Niblp.Reader();
    negZeroReader.assign(negZeroWriter.buffer);
    assert(Object.is(negZeroReader.parse(), -0.0), "object scalar -0.0");

    const nanWriter = new Niblp.Writer();
    nanWriter.write(Number.NaN);
    const nanReader = new Niblp.Reader();
    nanReader.assign(nanWriter.buffer);
    assert(Number.isNaN(nanReader.parse()), "object scalar NaN");

    for (const infinity of [
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
    ]) {
        const writer = new Niblp.Writer();
        writer.write(infinity);
        const reader = new Niblp.Reader();
        reader.assign(writer.buffer);
        assertEqual(reader.parse(), infinity, "object scalar infinity");
    }

    const explicitWriter = new Niblp.Writer();
    explicitWriter.array((array) => {
        array.valueFloat32(3.0).valueFloat64(4.0);
    });
    const explicitReader = new Niblp.Reader();
    explicitReader.assign(explicitWriter.buffer);
    const kinds: string[] = [];
    explicitReader.parse((top) => {
        top.array((_idx, element) => {
            kinds.push(element.isFloat() ? "f" : "i");
        });
    });
    assertDeep(kinds, ["f", "f"], "explicit float methods");

    const reuseReader = new Niblp.Reader();
    reuseReader.assign(bytesOfHex(c_reference.int_1_2_3[0]));
    assertDeep(reuseReader.parse(), [1, 2, 3], "reuse: object");
    reuseReader.reset();
    const walked: number[] = [];
    reuseReader.parse((top) => {
        top.array((_idx, element) => {
            walked.push(Number(element.asInt()));
        });
    });
    assertDeep(walked, [1, 2, 3], "reuse: callback");
}


testReference();
testFuzz();
testObjectMode();
console.log(
    `OK: ${Object.keys(c_reference).length} reference cases, fuzz, object mode`);
