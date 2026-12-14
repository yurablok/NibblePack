// NibblePack for TypeScript.
//
// Callback mode:
//   import { Niblp } from "./NibblePack.ts";
//
//   const writer = new Niblp.Writer();
//   writer.map((map) => {
//       map.key("number").value(123);
//       map.key("array").array((array) => array.value("string").value(null));
//   });
//
//   const reader = new Niblp.Reader();
//   reader.assign(writer.buffer);
//   reader.parse((value) => {
//       value.map((key, value) => { ... });
//   });
//
// Object mode uses plain JavaScript values. Integer-valued safe numbers encode
// as ints; callback mode exposes valueFloat32()/valueFloat64() to force a float.
//   writer.write({ number: 123, array: ["string", null, {}] });
//   const packet = reader.parse() as Packet;
//
// A decoded map becomes a plain object when every key is a string or an
// integer (integer keys become property names); otherwise it becomes a Map.
// Callback accessors return bigint for ints; object mode narrows safe values
// to number, and larger ones stay bigint.
//
// See docs/specification.md for the wire format.

const c_tag = {
    Null: 0,
    Array: 1,
    Map: 2,
    String: 3,
    Bytes: 4,
    False: 5,
    True: 6,
    NaN: 7,
    pInf: 8,
    mInf: 9,
    ResetToValue: 10,
    FloatZero: 11,
    IntZero: 12,
    ResetTo: 13,
    Version: 14,
    End: 15,
} as const;

const c_tagV = {
    Int_p0: 0,      // 0xxx
    Int_p1: 1,      // 0xxx
    Int_p2: 2,      // 0xxx
    Int_p3: 3,      // 0xxx
    Int_m3: 4,      // 0xxx
    Int_m2: 5,      // 0xxx
    Int_m1: 6,      // 0xxx
    Tag: 7,         // 0111
    VarIntP0: 8,    // 10sx
    VarIntP1: 9,    // 10sx
    VarIntM0: 10,   // 10sx
    VarIntM1: 11,   // 10sx
    FloatSteps: 12, // 1100
    FloatXOR: 13,   // 1101
    FloatXOR0: 14,  // 1110
    End: 15,
} as const;

const c_tagR = {
    Int32Min: 0,
    Int32Max: 1,
    UInt32Max: 2,
    Int64Min: 3,
    Int64Max: 4,
    UInt64Max: 5,
} as const;

const c_tagRValues = [
    -(1n << 31n),           // Int32Min
    (1n << 31n) - 1n,       // Int32Max
    (1n << 32n) - 1n,       // UInt32Max
    -(1n << 63n),           // Int64Min
    (1n << 63n) - 1n,       // Int64Max
    (1n << 64n) - 1n,       // UInt64Max
] as const;

const c_varInt = {
    p0: 0,
    p1: 1,
    p2: 2,
    p3: 3,
    m3: 4,
    m2: 5,
    m1: 6,
    p4_19: 7,
    m19_4: 8,
    pInt7: 10,
    mInt7: 11,
    pInt10: 12,
    mInt10: 13,
    pInt17: 14,
    mInt17: 15,
    pInt27: 16,
    mInt27: 17,
    pInt38: 18,
    mInt38: 19,
    pInt49: 20,
    mInt49: 21,
    pInt64: 22,
    mInt64: 23,
} as const;

const c_variant = {
    Undefined: 0,
    Array: 1,
    Map: 2,
    Uint: 3,
    Int: 4,
    Float: 5,
    Null: 6,
    Bool: 7,
    String: 8,
    Bytes: 9,
} as const;

type VarInt = typeof c_varInt[keyof typeof c_varInt];
type Variant = typeof c_variant[keyof typeof c_variant];

const c_uint64Max = (1n << 64n) - 1n;
const c_int64Max = (1n << 63n) - 1n;
const c_int64Min = -(1n << 63n);
const c_uint64Range = 1n << 64n;
const c_numberMinSafe = BigInt(Number.MIN_SAFE_INTEGER);
const c_numberMaxSafe = BigInt(Number.MAX_SAFE_INTEGER);

const c_int5Nop = 16n;
const c_int5Fop = 4n;
const c_int5Fom = -4n;

const c_varIntCount4: Readonly<Record<number, number | undefined>> = {
    2: 0,
    3: 0,
    4: 1,
    5: 12,
    6: 2,
    7: 4,
    8: 6,
};

const c_varFloatCount4 = [1, 1, 2, 3, 4, 5, 6, 7] as const;
const c_floatCaps = [7, 10, 17, 24, 31, 38, 45, 52] as const;

const c_textEncoder = new TextEncoder();
const c_textDecoder = new TextDecoder("utf-8");
const c_nul = new Uint8Array(1);
const c_emptyBytes = new Uint8Array(0);

const c_float64View = new DataView(new ArrayBuffer(8));
const c_float32View = new DataView(new ArrayBuffer(4));

function bitsOf(value: number): bigint {
    c_float64View.setFloat64(0, value);
    return c_float64View.getBigUint64(0);
}

function floatOfBits(bits: bigint): number {
    c_float64View.setBigUint64(0, bits & c_uint64Max);
    return c_float64View.getFloat64(0);
}

function bits32Of(value: number): number {
    c_float32View.setFloat32(0, value);
    return c_float32View.getUint32(0);
}

function float32OfBits(bits: number): number {
    c_float32View.setUint32(0, bits >>> 0);
    return c_float32View.getFloat32(0);
}

function countlZero(bits: bigint): number {
    let count = 0;
    for (let mask = 1n << 63n;
            (bits & mask) === 0n && count < 64; mask >>= 1n) {
        count++;
    }
    return count;
}

function countrZero(bits: bigint): number {
    let count = 0;
    let value = bits;
    while ((value & 1n) === 0n && count < 64) {
        value >>= 1n;
        count++;
    }
    return count;
}

function ldexp(value: number, exponent: number): number {
    if (value === 0 || !Number.isFinite(value)) {
        return value;
    }
    if (exponent < -1074) {
        return value > 0 ? 0 : -0;
    }
    if (exponent <= 1023) {
        return value * Math.pow(2, exponent);
    }
    const head = value * Math.pow(2, 1023);
    if (!Number.isFinite(head)) {
        return head;
    }
    return head * Math.pow(2, exponent - 1023);
}

function unitExp2(bits: bigint): number | null {
    if (bits === 0n || bits === (1n << 63n)) {
        return null;
    }
    const exponent = Number((bits >> 52n) & 0x7FFn);
    const trail = countrZero(bits);
    return exponent === 0 ? trail - 1074 : exponent - 1075 + trail;
}

function snapPrediction(prediction: number, exponent: number): number | null {
    const scaled = ldexp(prediction, -exponent);
    if (!Number.isFinite(scaled)) {
        return null;
    }
    const snapped = ldexp(Math.floor(scaled + 0.5), exponent);
    return Number.isFinite(snapped) ? snapped : null;
}

function floatClass(bits: number): readonly [number, number] | null {
    for (let k = 0; k < c_floatCaps.length; k++) {
        if (bits <= c_floatCaps[k]) {
            return [k + 1, c_varFloatCount4[k]];
        }
    }
    return null;
}

function floatSteps(q: number, prediction: number, p1Bits: bigint):
        bigint | null {
    // The whole number of u-steps from the snapped prediction, or null
    // when the decoder would not reproduce q bit-exactly.
    const exponent = unitExp2(p1Bits);
    if (exponent === null || !Number.isFinite(prediction)) {
        return null;
    }
    const snapped = snapPrediction(prediction, exponent);
    if (snapped === null) {
        return null;
    }
    const scaled = ldexp(q - snapped, -exponent);
    if (!Number.isFinite(scaled)) {
        return null;
    }
    const rounded = scaled === 0 ? 0 : Math.floor(scaled + 0.5);
    if (rounded !== scaled || !(Math.abs(rounded) < 2 ** 62)) {
        return null;
    }
    const n = BigInt(rounded);
    const tick = ldexp(Number(n), exponent);
    if (!Number.isFinite(tick)) {
        return null;
    }
    return bitsOf(snapped + tick) === bitsOf(q) ? n : null;
}

function intToJs(value: bigint): number | bigint {
    return c_numberMinSafe <= value && value <= c_numberMaxSafe
        ? Number(value)
        : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function checkBytesSize(data: Uint8Array, size_B: number): void {
    if (size_B < 0 || data.length < size_B) {
        throw new RangeError("NibblePack: invalid bytes size");
    }
}

function mapToJs(entries: readonly (readonly [unknown, unknown])[]): unknown {
    const object: Record<string, unknown> = {};
    for (const [key, value] of entries) {
        let property: string;
        if (typeof key === "string") {
            property = key;
        }
        else if (typeof key === "number" && Number.isInteger(key)) {
            property = String(key);
        }
        else if (typeof key === "bigint") {
            property = key.toString();
        }
        else {
            return mapOf(entries);
        }
        if (Object.prototype.hasOwnProperty.call(object, property)) {
            return mapOf(entries);
        }
        // defineProperty keeps a "__proto__" key an own data property
        Object.defineProperty(object, property, {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
        });
    }
    return object;
}

function mapOf(entries: readonly (readonly [unknown, unknown])[]): Map<unknown, unknown> {
    const map = new Map<unknown, unknown>();
    for (const [key, value] of entries) {
        map.set(key, value);
    }
    return map;
}

function matchInt(magnitude: bigint, negative: boolean): VarInt {
    if (negative) {
        if (magnitude <= 3n) {
            return (c_varInt.m1 - Number(magnitude - 1n)) as VarInt;
        }
        if (magnitude <= 19n) {
            return c_varInt.m19_4;
        }
    }
    else {
        if (magnitude <= 3n) {
            return (c_varInt.p0 + Number(magnitude)) as VarInt;
        }
        if (magnitude <= 19n) {
            return c_varInt.p4_19;
        }
    }
    const count = 64 - countlZero(magnitude);
    if (count <= 10) {
        return count <= 7
            ? (negative ? c_varInt.mInt7 : c_varInt.pInt7)
            : (negative ? c_varInt.mInt10 : c_varInt.pInt10);
    }
    if (count <= 27) {
        return count <= 17
            ? (negative ? c_varInt.mInt17 : c_varInt.pInt17)
            : (negative ? c_varInt.mInt27 : c_varInt.pInt27);
    }
    if (count <= 38) {
        return negative ? c_varInt.mInt38 : c_varInt.pInt38;
    }
    if (count <= 49) {
        return negative ? c_varInt.mInt49 : c_varInt.pInt49;
    }
    return negative ? c_varInt.mInt64 : c_varInt.pInt64;
}

function nibblesCount(variant: VarInt): number {
    if (variant <= c_varInt.m1) {
        return 1;
    }
    if (variant === c_varInt.p4_19 || variant === c_varInt.m19_4) {
        return 2;
    }
    if (variant === c_varInt.pInt7 || variant === c_varInt.mInt7) {
        return 3;
    }
    if (variant === c_varInt.pInt10 || variant === c_varInt.mInt10) {
        return 4;
    }
    if (variant === c_varInt.pInt17 || variant === c_varInt.mInt17) {
        return 6;
    }
    if (variant === c_varInt.pInt27 || variant === c_varInt.mInt27) {
        return 9;
    }
    if (variant === c_varInt.pInt38 || variant === c_varInt.mInt38) {
        return 12;
    }
    if (variant === c_varInt.pInt49 || variant === c_varInt.mInt49) {
        return 15;
    }
    return 18;
}

function floatGridShift(tolerance_prc: number): number {
    if (!(tolerance_prc > 0.0)) { // also catches NaN
        return 0;
    }
    const tolerance = tolerance_prc * 0.01;
    const exponent = Number((bitsOf(tolerance) >> 52n) & 0x7FFn);
    const n = 1023 - exponent;
    const k = n < 1 ? 1 : (n > 52 ? 53 : n);
    return 53 - k;
}


class Int65 {
    readonly mag: bigint;
    readonly neg: boolean;

    constructor(mag: bigint = 0n, neg: boolean = false) {
        this.mag = mag;
        this.neg = neg;
    }

    sub(other: Int65): Int65 | null {
        if (this.neg !== other.neg) {
            if (c_uint64Max - other.mag < this.mag) {
                return null;
            }
            return new Int65(this.mag + other.mag, this.neg);
        }
        if (other.mag <= this.mag) {
            const mag = this.mag - other.mag;
            return new Int65(mag, mag === 0n ? false : this.neg);
        }
        const mag = other.mag - this.mag;
        return new Int65(mag, mag === 0n ? false : !this.neg);
    }

    add(other: Int65): Int65 | null {
        return this.sub(new Int65(other.mag, !other.neg));
    }
}

class IntChain {
    p1 = new Int65();
    p2 = new Int65();

    reset(): void {
        this.p1 = new Int65();
        this.p2 = new Int65();
    }
}


class Writer {
    private data = new Uint8Array(1024);
    private size_B = 0;
    private isHighNibbleEmpty = true;
    private gridShift = floatGridShift(0.01);
    private prevFloat = 0.0;
    private prev2Float = 0.0;
    private prevTrailZeros = 0;
    private readonly intChain = new IntChain();
    private readonly sizeChain = new IntChain();

    get buffer(): Uint8Array {
        return this.data.subarray(0, this.size_B);
    }

    reset(): void {
        this.size_B = 0;
        this.isHighNibbleEmpty = true;
        this.intChain.reset();
        this.sizeChain.reset();
        this.prevFloat = 0.0;
        this.prev2Float = 0.0;
        this.prevTrailZeros = 0;
    }

    tolerance_prc(): number;
    tolerance_prc(prc: number): void;
    tolerance_prc(prc?: number): number | void {
        if (prc === undefined) {
            if (this.gridShift <= 0) {
                return 0.0;
            }
            const k = 53 - this.gridShift;
            return floatOfBits(BigInt(1023 - k) << 52n) * 100.0;
        }
        this.gridShift = floatGridShift(prc);
    }

    array(handler?: (array: ArrayWriter) => void, version: number = -1): void {
        if (Number.isInteger(version) && 0 <= version && version <= 0xF) {
            this.nibble(c_tag.Version);
            this.nibble(version);
        }
        this.nibble(c_tag.Array);
        if (handler) {
            handler(new ArrayWriter(this));
        }
        this.nibble(c_tagV.End);
        if (!this.isHighNibbleEmpty) {
            this.nibble(c_tag.End);
        }
    }

    map(handler?: (map: MapWriter) => void, version: number = -1): void {
        if (Number.isInteger(version) && 0 <= version && version <= 0xF) {
            this.nibble(c_tag.Version);
            this.nibble(version);
        }
        this.nibble(c_tag.Map);
        if (handler) {
            handler(new MapWriter(this));
        }
        this.nibble(c_tagV.End);
        if (!this.isHighNibbleEmpty) {
            this.nibble(c_tag.End);
        }
    }

    write(value: unknown): void {
        if (Array.isArray(value)) {
            this.array((array) => {
                for (const item of value) {
                    array.value(item);
                }
            });
            return;
        }
        if (value instanceof Map) {
            const entries = value.entries();
            this.map((map) => this.writeMapEntries(map, entries));
            return;
        }
        if (isRecord(value)) {
            const entries = Object.entries(value);
            this.map((map) => this.writeMapEntries(map, entries));
            return;
        }
        this.writeScalarTop(value);
        if (!this.isHighNibbleEmpty) {
            this.nibble(c_tag.End);
        }
    }

    /** @internal */
    writeValueElement(value: unknown, f32: boolean = false): void {
        if (f32) {
            if (typeof value !== "number") {
                throw new TypeError("NibblePack: f32 requires a number");
            }
            this.valueFloat32(value);
            return;
        }
        if (Array.isArray(value)) {
            this.writeArrayElement(value);
            return;
        }
        if (value instanceof Map) {
            const entries = value.entries();
            this.writeMapElement(entries);
            return;
        }
        if (isRecord(value)) {
            const entries = Object.entries(value);
            this.writeMapElement(entries);
            return;
        }
        this.writeScalarElement(value);
    }

    /** @internal */
    writeArrayContainer(handler?: (array: ArrayWriter) => void): void {
        this.nibble(c_tagV.Tag);
        this.nibble(c_tag.Array);
        if (handler) {
            handler(new ArrayWriter(this));
        }
        this.nibble(c_tagV.End);
    }

    /** @internal */
    writeMapContainer(handler?: (map: MapWriter) => void): void {
        this.nibble(c_tagV.Tag);
        this.nibble(c_tag.Map);
        if (handler) {
            handler(new MapWriter(this));
        }
        this.nibble(c_tagV.End);
    }

    /** @internal */
    writeBytes(data: Uint8Array): void {
        this.nibble(c_tagV.Tag);
        this.nibble(c_tag.Bytes);
        this.valueInt(BigInt(data.length), false, this.sizeChain);
        this.align();
        this.writeRaw(data);
    }

    /** @internal */
    valueFloat32(value: number): void {
        let quantized = Math.fround(value);
        if (Number.isNaN(quantized)) {
            this.valueSpecial(c_tag.NaN);
            return;
        }
        if (!Number.isFinite(quantized)) {
            this.valueSpecial(0.0 < quantized ? c_tag.pInf : c_tag.mInf);
            return;
        }
        const shift = this.gridShift;
        if (28 < shift) {
            const shift32 = shift - 29;
            const bits = bits32Of(quantized);
            if (0 < shift32 && ((bits >>> 23) & 0xFF) !== 0) {
                const half = 1 << (shift32 - 1);
                const rounded = ((((bits + half) >>> 0) >>> shift32)
                    << shift32) >>> 0;
                if (((rounded >>> 23) & 0xFF) !== 0xFF) {
                    quantized = float32OfBits(rounded);
                }
                else {
                    this.writeFloat(this.quantizeFloat(quantized, shift));
                    return;
                }
            }
            else if (0 < shift32) {
                quantized = Math.fround(this.quantizeFloat(quantized, shift));
            }
        }
        this.writeFloat(quantized);
    }

    /** @internal */
    valueFloat64(value: number): void {
        if (Number.isNaN(value)) {
            this.valueSpecial(c_tag.NaN);
            return;
        }
        if (!Number.isFinite(value)) {
            this.valueSpecial(0.0 < value ? c_tag.pInf : c_tag.mInf);
            return;
        }
        this.writeFloat(this.quantizeFloat(value, this.gridShift));
    }

    private writeMapEntries(map: MapWriter,
            entries: Iterable<readonly [unknown, unknown]>): void {
        for (const [key, value] of entries) {
            map.key(key).value(value);
        }
    }

    private writeArrayElement(items: readonly unknown[]): void {
        this.writeArrayContainer((array) => {
            for (const item of items) {
                array.value(item);
            }
        });
    }

    private writeMapElement(entries: Iterable<readonly [unknown, unknown]>): void {
        this.writeMapContainer((map) => this.writeMapEntries(map, entries));
    }

    private writeScalarTop(value: unknown): void {
        if (value === null) {
            this.nibble(c_tag.Null);
            return;
        }
        switch (typeof value) {
        case "boolean":
            this.nibble(value ? c_tag.True : c_tag.False);
            return;
        case "bigint":
            this.valueIntTop(value);
            return;
        case "number":
            if (Number.isNaN(value)) {
                this.nibble(c_tag.NaN);
            }
            else if (!Number.isFinite(value)) {
                this.nibble(0.0 < value ? c_tag.pInf : c_tag.mInf);
            }
            else if (Number.isSafeInteger(value) && !Object.is(value, -0.0)) {
                this.valueIntTop(BigInt(value));
            }
            else {
                this.valueFloatTop(value);
            }
            return;
        case "string":
            this.valueStringTop(value);
            return;
        case "object":
            if (value instanceof Uint8Array) {
                this.valueBytesTop(value);
                return;
            }
            break;
        default:
            break;
        }
        throw new TypeError("NibblePack: unsupported value");
    }

    private writeScalarElement(value: unknown): void {
        if (value === null) {
            this.valueNull();
            return;
        }
        switch (typeof value) {
        case "boolean":
            this.valueBool(value);
            return;
        case "bigint":
            this.checkIntRange(value);
            this.valueInt(value < 0n ? -value : value, value < 0n, this.intChain);
            return;
        case "number":
            if (Number.isSafeInteger(value) && !Object.is(value, -0.0)) {
                const int65 = BigInt(value);
                this.valueInt(int65 < 0n ? -int65 : int65,
                    value < 0, this.intChain);
            }
            else {
                this.valueFloat64(value);
            }
            return;
        case "string":
            this.valueString(value);
            return;
        case "object":
            if (value instanceof Uint8Array) {
                this.writeBytes(value);
                return;
            }
            break;
        default:
            break;
        }
        throw new TypeError("NibblePack: unsupported value");
    }

    private valueIntTop(value: bigint): void {
        this.checkIntRange(value);
        const negative = value < 0n;
        const magnitude = negative ? -value : value;
        if (magnitude === 0n) {
            this.nibble(c_tag.IntZero);
            this.intChain.p2 = this.intChain.p1;
            this.intChain.p1 = new Int65();
            return;
        }
        this.nibble(c_tag.ResetToValue);
        this.writeInt(matchInt(magnitude, negative), negative, magnitude);
        const int65 = new Int65(magnitude, negative);
        this.intChain.p2 = int65;
        this.intChain.p1 = int65;
    }

    private valueFloatTop(value: number): void {
        const quantized = this.quantizeFloat(value, this.gridShift);
        if (quantized === 0.0 && !Object.is(quantized, -0.0)) {
            this.nibble(c_tag.FloatZero);
            this.prev2Float = this.prevFloat;
            this.prevFloat = 0.0;
            return;
        }
        this.nibble(c_tag.ResetToValue);
        this.prevFloat = 0.0;
        this.prev2Float = 0.0;
        this.writeFloat(quantized);
    }

    private valueStringTop(value: string): void {
        this.nibble(c_tag.String);
        this.align();
        this.writeStringBytes(value);
    }

    private valueBytesTop(data: Uint8Array): void {
        this.nibble(c_tag.Bytes);
        this.valueInt(BigInt(data.length), false, this.sizeChain);
        this.align();
        this.writeRaw(data);
    }

    private valueNull(): void {
        this.nibble(c_tagV.Tag);
        this.nibble(c_tag.Null);
    }

    private valueBool(value: boolean): void {
        this.nibble(c_tagV.Tag);
        this.nibble(value ? c_tag.True : c_tag.False);
    }

    private valueSpecial(tag: number): void {
        this.nibble(c_tagV.Tag);
        this.nibble(tag);
    }

    private valueString(value: string): void {
        this.nibble(c_tagV.Tag);
        this.nibble(c_tag.String);
        this.align();
        this.writeStringBytes(value);
    }

    private writeStringBytes(value: string): void {
        const bytes = c_textEncoder.encode(value);
        const cut = bytes.indexOf(0);
        this.writeRaw(cut < 0 ? bytes : bytes.subarray(0, cut));
        this.writeRaw(c_nul);
    }

    private valueInt(magnitude: bigint, negative: boolean,
            chain: IntChain): void {
        const p1 = chain.p1;
        const p2 = chain.p2;
        let deltaPossible = p1.mag <= c_uint64Max / 2n;
        let base: Int65 | null = null;
        if (deltaPossible) {
            base = new Int65(p1.mag * 2n, p1.neg).sub(p2);
            deltaPossible = base !== null;
        }
        let delta: Int65 | null = null;
        if (base !== null) {
            delta = new Int65(magnitude, negative).sub(base);
            deltaPossible = delta !== null;
        }

        const numberVariant = matchInt(magnitude, negative);
        const numberNibbles = nibblesCount(numberVariant) + 2;
        let variant: VarInt = c_varInt.pInt64;
        let deltaNibbles = 0xFFFFFFFF;
        if (delta !== null) {
            variant = matchInt(delta.mag, delta.neg);
            deltaNibbles = nibblesCount(variant);
        }
        const absolute = !deltaPossible || numberNibbles < deltaNibbles;
        const chosenNibbles = absolute ? numberNibbles : deltaNibbles;
        if (magnitude === 0n) {
            if (2 < chosenNibbles) {
                this.nibble(c_tagV.Tag);
                this.nibble(c_tag.IntZero);
                chain.p2 = p1;
                chain.p1 = new Int65();
                return;
            }
        }
        else {
            let tagr = -1;
            if (negative) {
                if (magnitude === 1n << 31n) {
                    tagr = c_tagR.Int32Min;
                }
                else if (magnitude === 1n << 63n) {
                    tagr = c_tagR.Int64Min;
                }
            }
            else {
                if (magnitude === (1n << 31n) - 1n) {
                    tagr = c_tagR.Int32Max;
                }
                else if (magnitude === (1n << 32n) - 1n) {
                    tagr = c_tagR.UInt32Max;
                }
                else if (magnitude === (1n << 63n) - 1n) {
                    tagr = c_tagR.Int64Max;
                }
                else if (magnitude === c_uint64Max) {
                    tagr = c_tagR.UInt64Max;
                }
            }
            if (0 <= tagr && 3 < chosenNibbles) {
                this.nibble(c_tagV.Tag);
                this.nibble(c_tag.ResetTo);
                this.nibble(tagr);
                const int65 = new Int65(magnitude, negative);
                chain.p2 = int65;
                chain.p1 = int65;
                return;
            }
        }
        if (absolute) {
            variant = numberVariant;
            this.nibble(c_tagV.Tag);
            this.nibble(c_tag.ResetToValue);
        }
        const int65 = new Int65(magnitude, negative);
        chain.p2 = absolute ? int65 : p1;
        chain.p1 = int65;
        const payload = absolute ? int65 : (delta as Int65);
        this.writeInt(variant, payload.neg, payload.mag);
    }

    private writeInt(variant: VarInt, negative: boolean, bits: bigint): void {
        if (variant <= c_varInt.m1) {
            this.nibble(variant);
            return;
        }
        if (variant === c_varInt.p4_19) {
            const code = bits - c_int5Fop;
            this.nibble(c_tagV.VarIntP0 | (Number(code >> 3n) & 0x3));
            this.nibble(Number(code & 0x7n));
            return;
        }
        if (variant === c_varInt.m19_4) {
            const code = c_int5Nop + c_int5Fom + bits;
            this.nibble(c_tagV.VarIntP0 | (Number(code >> 3n) & 0x3));
            this.nibble(Number(code & 0x7n));
            return;
        }
        let count3b = 0;
        let count4b = 0;
        switch (variant) {
        case c_varInt.pInt7:
        case c_varInt.mInt7:
            count3b = 2;
            break;
        case c_varInt.pInt10:
        case c_varInt.mInt10:
            count3b = 3;
            break;
        case c_varInt.pInt17:
        case c_varInt.mInt17:
            count3b = 4;
            count4b = 1;
            break;
        case c_varInt.pInt27:
        case c_varInt.mInt27:
            count3b = 6;
            count4b = 2;
            break;
        case c_varInt.pInt38:
        case c_varInt.mInt38:
            count3b = 7;
            count4b = 4;
            break;
        case c_varInt.pInt49:
        case c_varInt.mInt49:
            count3b = 8;
            count4b = 6;
            break;
        case c_varInt.pInt64:
        case c_varInt.mInt64:
            count3b = 5;
            count4b = 12;
            break;
        default:
            throw new Error("NibblePack: invalid varint variant");
        }
        const highest = Number(
            (bits >> BigInt(count3b * 3 + count4b * 4)) & 1n);
        this.nibble((negative ? c_tagV.VarIntM0 : c_tagV.VarIntP0) | highest);
        for (let i = 0; i < count3b; i++) {
            const shift = (count3b - i - 1) * 3 + count4b * 4;
            const variable = i < count3b - 1 ? 0x8 : 0x0;
            this.nibble(variable | Number((bits >> BigInt(shift)) & 0x7n));
        }
        for (let i = 0; i < count4b; i++) {
            const shift = (count4b - i - 1) * 4;
            this.nibble(Number((bits >> BigInt(shift)) & 0xFn));
        }
    }

    private writeFloatPayload(value: bigint, count3b: number,
            count4b: number): void {
        for (let i = 0; i < count3b; i++) {
            const shift = (count3b - i - 1) * 3 + count4b * 4;
            const variable = i < count3b - 1 ? 0x8 : 0x0;
            this.nibble(variable
                | Number((value >> BigInt(shift)) & 0x7n));
        }
        for (let i = 0; i < count4b; i++) {
            const shift = (count4b - i - 1) * 4;
            this.nibble(Number((value >> BigInt(shift)) & 0xFn));
        }
    }

    private writeFloat(quantized: number): void {
        const qb = bitsOf(quantized);
        const prediction = 2.0 * this.prevFloat - this.prev2Float;
        const x = qb ^ bitsOf(prediction);
        if (x === 0n) {
            this.nibble(c_tagV.FloatXOR0);
            this.prev2Float = this.prevFloat;
            this.prevFloat = prediction;
            return;
        }
        if (qb === 0n) {
            this.nibble(c_tagV.Tag);
            this.nibble(c_tag.FloatZero);
            this.prev2Float = this.prevFloat;
            this.prevFloat = 0.0;
            return;
        }
        const trail = countrZero(x);
        const mlen = 64 - countlZero(x) - trail;
        const delta = trail - this.prevTrailZeros;
        const xorClass = floatClass(mlen);
        const xorCost = xorClass === null ? null
            : 1 + xorClass[0] + xorClass[1]
                + (-7 <= delta && delta <= 7 ? 1 : 3);
        const steps = floatSteps(quantized, prediction,
            bitsOf(this.prevFloat));
        let stepsClass: readonly [number, number] | null = null;
        let stepsCost: number | null = null;
        if (steps !== null) {
            const magnitude = steps < 0n ? -steps : steps;
            const bits = magnitude === 0n ? 1
                : 1 + magnitude.toString(2).length;
            stepsClass = floatClass(bits);
            if (stepsClass !== null) {
                stepsCost = 1 + stepsClass[0] + stepsClass[1];
            }
        }
        const absCost = 19;
        if (xorClass !== null && xorCost !== null && xorCost <= absCost
                && (stepsCost === null || xorCost <= stepsCost)) {
            this.nibble(c_tagV.FloatXOR);
            this.writeFloatPayload(x >> BigInt(trail),
                xorClass[0], xorClass[1]);
            if (-7 <= delta && delta <= 7) {
                this.nibble(delta + 7);
            }
            else {
                this.nibble(0xF);
                this.nibble((trail >> 4) & 0xF);
                this.nibble(trail & 0xF);
            }
            this.prev2Float = this.prevFloat;
            this.prevFloat = quantized;
            this.prevTrailZeros = trail;
            return;
        }
        if (steps !== null && stepsClass !== null
                && stepsCost !== null && stepsCost <= absCost) {
            const count3b = stepsClass[0];
            const count4b = stepsClass[1];
            const capacity = 3 * count3b + 4 * count4b;
            const magnitude = steps < 0n ? -steps : steps;
            const payload = (magnitude
                    & ((1n << BigInt(capacity - 1)) - 1n))
                | ((steps < 0n ? 1n : 0n) << BigInt(capacity - 1));
            this.nibble(c_tagV.FloatSteps);
            this.writeFloatPayload(payload, count3b, count4b);
            this.prev2Float = this.prevFloat;
            this.prevFloat = quantized;
            return;
        }
        this.nibble(c_tagV.FloatSteps);
        this.writeFloatPayload(1n << 6n, 1, 1);
        for (let i = 0; i < 16; i++) {
            this.nibble(Number((qb >> BigInt(60 - i * 4)) & 0xFn));
        }
        this.prev2Float = this.prevFloat;
        this.prevFloat = quantized;
    }

    private quantizeFloat(value: number, shift: number): number {
        if (shift <= 0) {
            return value;
        }
        const half = 1n << BigInt(shift - 1);
        return floatOfBits(
            ((bitsOf(value) + half) >> BigInt(shift)) << BigInt(shift));
    }

    private checkIntRange(value: bigint): void {
        if (value < c_int64Min || c_uint64Max < value) {
            throw new RangeError("NibblePack: int64/uint64 range expected");
        }
    }

    private align(): void {
        if (!this.isHighNibbleEmpty) {
            this.nibble(0);
        }
    }

    private nibble(value: number): void {
        if (this.isHighNibbleEmpty) {
            this.reserve(this.size_B + 1);
            this.data[this.size_B] = (value << 4) & 0xFF;
            this.size_B++;
            this.isHighNibbleEmpty = false;
        }
        else {
            this.data[this.size_B - 1] |= value & 0x0F;
            this.isHighNibbleEmpty = true;
        }
    }

    private writeRaw(data: Uint8Array): void {
        this.reserve(this.size_B + data.length);
        this.data.set(data, this.size_B);
        this.size_B += data.length;
    }

    private reserve(size_B: number): void {
        if (size_B <= this.data.length) {
            return;
        }
        let capacity = this.data.length;
        while (capacity < size_B) {
            capacity *= 2;
        }
        const data = new Uint8Array(capacity);
        data.set(this.data.subarray(0, this.size_B));
        this.data = data;
    }
}


class ArrayWriter {
    private readonly writer: Writer;

    /** @internal */
    constructor(writer: Writer) {
        this.writer = writer;
    }

    value(value: unknown, f32: boolean = false): this {
        this.writer.writeValueElement(value, f32);
        return this;
    }

    valueFloat32(value: number): this {
        this.writer.valueFloat32(value);
        return this;
    }

    valueFloat64(value: number): this {
        this.writer.valueFloat64(value);
        return this;
    }

    bytes(data: Uint8Array, size_B: number = data.length): this {
        checkBytesSize(data, size_B);
        this.writer.writeBytes(data.subarray(0, size_B));
        return this;
    }

    array(handler?: (array: ArrayWriter) => void): this {
        this.writer.writeArrayContainer(handler);
        return this;
    }

    map(handler?: (map: MapWriter) => void): this {
        this.writer.writeMapContainer(handler);
        return this;
    }
}


class MapValueWriter {
    private readonly writer: Writer;
    private readonly mapWriter: MapWriter;

    /** @internal */
    constructor(writer: Writer, map: MapWriter) {
        this.writer = writer;
        this.mapWriter = map;
    }

    value(value: unknown, f32: boolean = false): MapWriter {
        this.writer.writeValueElement(value, f32);
        return this.mapWriter;
    }

    valueFloat32(value: number): MapWriter {
        this.writer.valueFloat32(value);
        return this.mapWriter;
    }

    valueFloat64(value: number): MapWriter {
        this.writer.valueFloat64(value);
        return this.mapWriter;
    }

    bytes(data: Uint8Array, size_B: number = data.length): MapWriter {
        checkBytesSize(data, size_B);
        this.writer.writeBytes(data.subarray(0, size_B));
        return this.mapWriter;
    }

    array(handler?: (array: ArrayWriter) => void): MapWriter {
        this.writer.writeArrayContainer(handler);
        return this.mapWriter;
    }

    map(handler?: (map: MapWriter) => void): MapWriter {
        this.writer.writeMapContainer(handler);
        return this.mapWriter;
    }
}


class MapWriter {
    private readonly writer: Writer;
    private readonly mapValue: MapValueWriter;

    /** @internal */
    constructor(writer: Writer) {
        this.writer = writer;
        this.mapValue = new MapValueWriter(writer, this);
    }

    key(key: unknown): MapValueWriter {
        this.writer.writeValueElement(key);
        return this.mapValue;
    }
}


class Value {
    /** @internal */
    readonly state: {
        variant: Variant;
        integer: bigint;
        floating: number;
        boolean: boolean;
        bytes: Uint8Array;
    } = {
        variant: c_variant.Undefined,
        integer: 0n,
        floating: 0.0,
        boolean: false,
        bytes: c_emptyBytes,
    };

    private readonly reader: Reader;

    /** @internal */
    constructor(reader: Reader) {
        this.reader = reader;
    }

    isArray(): boolean {
        return this.state.variant === c_variant.Array;
    }

    array(handler?: (idx: number, value: Value) => void): void {
        const reader = this.reader;
        let idx = 0;
        const element = new Value(reader);
        while (reader.nextTagV(element)) {
            if (handler) {
                const prevNibbleIdx = reader.nibbleIdx;
                handler(idx, element);
                if (reader.nibbleIdx === prevNibbleIdx) {
                    if (element.isArray()) {
                        element.array();
                    }
                    else if (element.isMap()) {
                        element.map();
                    }
                }
            }
            else if (element.isArray()) {
                element.array();
            }
            else if (element.isMap()) {
                element.map();
            }
            idx++;
        }
    }

    isMap(): boolean {
        return this.state.variant === c_variant.Map;
    }

    map(handler?: (key: Value, value: Value) => void): void {
        const reader = this.reader;
        const key = new Value(reader);
        const item = new Value(reader);
        while (reader.nextTagV(key)) {
            if (!reader.nextTagV(item)) {
                break;
            }
            if (handler) {
                const prevNibbleIdx = reader.nibbleIdx;
                handler(key, item);
                if (reader.nibbleIdx === prevNibbleIdx) {
                    if (item.isArray()) {
                        item.array();
                    }
                    else if (item.isMap()) {
                        item.map();
                    }
                }
            }
            else if (item.isArray()) {
                item.array();
            }
            else if (item.isMap()) {
                item.map();
            }
        }
    }

    toObject(): unknown {
        switch (this.state.variant) {
        case c_variant.Null:
            return null;
        case c_variant.Bool:
            return this.state.boolean;
        case c_variant.Int:
        case c_variant.Uint:
            return intToJs(this.state.integer);
        case c_variant.Float:
            return this.state.floating;
        case c_variant.String:
            return this.asString();
        case c_variant.Bytes:
            return this.asBytes();
        case c_variant.Array: {
            const array: unknown[] = [];
            this.array((_idx, element) => {
                array.push(element.toObject());
            });
            return array;
        }
        case c_variant.Map: {
            const entries: [unknown, unknown][] = [];
            this.map((key, item) => {
                entries.push([key.toObject(), item.toObject()]);
            });
            return mapToJs(entries);
        }
        default:
            return undefined;
        }
    }

    isNumber(): boolean {
        return this.isInt() || this.isFloat();
    }

    isNull(): boolean {
        return this.state.variant === c_variant.Null;
    }

    isInt(): boolean {
        return this.state.variant === c_variant.Int
            || this.state.variant === c_variant.Uint;
    }

    asInt(): bigint {
        if (this.state.variant === c_variant.Uint
                && c_int64Max < this.state.integer) {
            return this.state.integer - c_uint64Range;
        }
        return this.state.integer;
    }

    isUint(): boolean {
        return this.state.variant === c_variant.Uint;
    }

    asUint(): bigint {
        if (this.state.variant === c_variant.Int && this.state.integer < 0n) {
            return this.state.integer + c_uint64Range;
        }
        return this.state.integer;
    }

    isFloat(): boolean {
        return this.state.variant === c_variant.Float;
    }

    asFloat32(): number {
        return Math.fround(this.asFloat64());
    }

    asFloat64(): number {
        switch (this.state.variant) {
        case c_variant.Int:
        case c_variant.Uint:
            return Number(this.state.integer);
        case c_variant.Float:
            return this.state.floating;
        default:
            return Number.NaN;
        }
    }

    isBool(): boolean {
        return this.state.variant === c_variant.Bool;
    }

    asBool(): boolean {
        return this.state.boolean;
    }

    isString(): boolean {
        return this.state.variant === c_variant.String;
    }

    asString(): string {
        return this.state.variant === c_variant.String
            ? c_textDecoder.decode(this.state.bytes)
            : "";
    }

    asStringBytes(): Uint8Array {
        return this.state.variant === c_variant.String
            ? this.state.bytes
            : c_emptyBytes;
    }

    isBytes(): boolean {
        return this.state.variant === c_variant.Bytes;
    }

    asBytes(): Uint8Array {
        return this.state.variant === c_variant.Bytes
            ? this.state.bytes
            : c_emptyBytes;
    }

    sizeBytes_B(): number {
        return this.state.variant === c_variant.String
                || this.state.variant === c_variant.Bytes
            ? this.state.bytes.length
            : 0;
    }
}


class Reader {
    private data: Uint8Array = new Uint8Array(0);
    private size_B = 0;
    private nibbleIdxValue = 0;
    private isReset = false;
    private sizeChain = false;
    private prevFloat = 0.0;
    private prev2Float = 0.0;
    private prevTrailZeros = 0;
    private prevInt = new Int65();
    private prev2Int = new Int65();
    private prevSize = new Int65();
    private prev2Size = new Int65();

    assign(data: Uint8Array): void {
        this.data = data;
        this.size_B = data.length;
        this.reset();
    }

    reset(): void {
        this.nibbleIdxValue = 0;
        this.prevInt = new Int65();
        this.prev2Int = new Int65();
        this.prevSize = new Int65();
        this.prev2Size = new Int65();
        this.prevFloat = 0.0;
        this.prev2Float = 0.0;
        this.prevTrailZeros = 0;
        this.isReset = false;
    }

    parse(): unknown;
    parse(handler: (value: Value) => void): void;
    parse(handler?: (value: Value) => void): unknown {
        if (handler === undefined) {
            const value = new Value(this);
            return this.nextTag(value) ? value.toObject() : undefined;
        }
        const value = new Value(this);
        while (this.nextTag(value)) {
            if (value.isArray()) {
                const prevNibbleIdx = this.nibbleIdx;
                handler(value);
                if (this.nibbleIdx === prevNibbleIdx) {
                    value.array();
                }
            }
            else if (value.isMap()) {
                const prevNibbleIdx = this.nibbleIdx;
                handler(value);
                if (this.nibbleIdx === prevNibbleIdx) {
                    value.map();
                }
            }
            else {
                handler(value);
            }
        }
        return undefined;
    }

    private nextTag(value: Value): boolean {
        value.state.variant = c_variant.Undefined;
        if (this.size_B <= (this.nibbleIdxValue >> 1)) {
            return false;
        }
        const tag = this.nibble();
        if (tag === c_tag.Null) {
            value.state.variant = c_variant.Null;
            return true;
        }
        if (tag === c_tag.Array) {
            value.state.variant = c_variant.Array;
            return true;
        }
        if (tag === c_tag.Map) {
            value.state.variant = c_variant.Map;
            return true;
        }
        if (tag === c_tag.String) {
            if ((this.nibbleIdxValue & 1) !== 0
                    && (this.size_B <= (this.nibbleIdxValue >> 1)
                        || this.nibble() !== 0)) {
                return this.fail();
            }
            const offset_B = this.nibbleIdxValue >> 1;
            if (this.size_B <= offset_B) {
                return this.fail();
            }
            const end = this.data.indexOf(0, offset_B);
            if (end < 0) {
                return this.fail();
            }
            this.nibbleIdxValue = (end + 1) * 2;
            value.state.variant = c_variant.String;
            value.state.bytes = this.data.subarray(offset_B, end);
            return true;
        }
        if (tag === c_tag.Bytes) {
            const sizeValue = new Value(this);
            this.sizeChain = true;
            const sizeOk = this.nextTagV(sizeValue);
            this.sizeChain = false;
            if (!sizeOk || !sizeValue.isUint()) {
                return this.fail();
            }
            const sizeBig = sizeValue.asUint();
            if (BigInt(this.size_B) < sizeBig) {
                return this.fail();
            }
            if ((this.nibbleIdxValue & 1) !== 0
                    && (this.size_B <= (this.nibbleIdxValue >> 1)
                        || this.nibble() !== 0)) {
                return this.fail();
            }
            const offset_B = this.nibbleIdxValue >> 1;
            const size_B = Number(sizeBig);
            if (this.size_B - offset_B < size_B) {
                return this.fail();
            }
            this.nibbleIdxValue = (offset_B + size_B) * 2;
            value.state.variant = c_variant.Bytes;
            value.state.bytes = this.data.subarray(offset_B, offset_B + size_B);
            return true;
        }
        if (tag === c_tag.False) {
            value.state.variant = c_variant.Bool;
            value.state.boolean = false;
            return true;
        }
        if (tag === c_tag.True) {
            value.state.variant = c_variant.Bool;
            value.state.boolean = true;
            return true;
        }
        if (tag === c_tag.FloatZero) {
            this.prev2Float = this.prevFloat;
            this.prevFloat = 0.0;
            value.state.variant = c_variant.Float;
            value.state.floating = 0.0;
            return true;
        }
        if (tag === c_tag.IntZero) {
            if (this.sizeChain) {
                this.prev2Size = this.prevSize;
                this.prevSize = new Int65();
            }
            else {
                this.prev2Int = this.prevInt;
                this.prevInt = new Int65();
            }
            value.state.variant = c_variant.Uint;
            value.state.integer = 0n;
            return true;
        }
        if (tag === c_tag.ResetTo) {
            if (this.size_B <= (this.nibbleIdxValue >> 1)) {
                return this.fail();
            }
            const tagr = this.nibble();
            if (c_tagRValues.length <= tagr) {
                return this.fail();
            }
            const tagRValue = c_tagRValues[tagr];
            const int65 = new Int65(
                tagRValue < 0n ? -tagRValue : tagRValue, tagRValue < 0n);
            if (this.sizeChain) {
                this.prev2Size = int65;
                this.prevSize = int65;
            }
            else {
                this.prev2Int = int65;
                this.prevInt = int65;
            }
            value.state.variant = tagRValue < 0n
                ? c_variant.Int : c_variant.Uint;
            value.state.integer = tagRValue;
            return true;
        }
        if (tag === c_tag.NaN) {
            value.state.variant = c_variant.Float;
            value.state.floating = Number.NaN;
            return true;
        }
        if (tag === c_tag.pInf) {
            value.state.variant = c_variant.Float;
            value.state.floating = Number.POSITIVE_INFINITY;
            return true;
        }
        if (tag === c_tag.mInf) {
            value.state.variant = c_variant.Float;
            value.state.floating = Number.NEGATIVE_INFINITY;
            return true;
        }
        if (tag === c_tag.ResetToValue) {
            this.isReset = true;
            return this.nextTagV(value);
        }
        if (tag === c_tag.Version) {
            if (this.size_B <= (this.nibbleIdxValue >> 1)) {
                this.nibbleIdxValue = this.size_B * 2;
                return false;
            }
            this.nibble();
            return this.nextTag(value);
        }
        return this.fail();
    }

    /** @internal */
    nextTagV(value: Value): boolean {
        value.state.variant = c_variant.Undefined;
        const sizeChain = this.sizeChain;
        let chainCold = false;

        const mutate = (p1: Int65, p2: Int65): void => {
            if (sizeChain) {
                this.prevSize = p1;
                this.prev2Size = p2;
            }
            else {
                this.prevInt = p1;
                this.prev2Int = p2;
            }
        };

        const add = (delta: bigint): boolean => {
            const p1 = sizeChain ? this.prevSize : this.prevInt;
            const p2 = sizeChain ? this.prev2Size : this.prev2Int;
            const base = new Int65(p1.mag * 2n, p1.neg).sub(p2);
            if (base === null) {
                return this.fail();
            }
            const result = base.add(new Int65(delta, false));
            if (result === null) {
                return this.fail();
            }
            mutate(result, chainCold ? result : p1);
            chainCold = false;
            return true;
        };

        const sub = (delta: bigint): boolean => {
            const p1 = sizeChain ? this.prevSize : this.prevInt;
            const p2 = sizeChain ? this.prev2Size : this.prev2Int;
            const base = new Int65(p1.mag * 2n, p1.neg).sub(p2);
            if (base === null) {
                return this.fail();
            }
            const result = base.sub(new Int65(delta, false));
            if (result === null) {
                return this.fail();
            }
            mutate(result, chainCold ? result : p1);
            chainCold = false;
            return true;
        };

        const setValue = (): void => {
            const p1 = sizeChain ? this.prevSize : this.prevInt;
            value.state.variant = p1.neg ? c_variant.Int : c_variant.Uint;
            value.state.integer = p1.neg ? -p1.mag : p1.mag;
        };

        while ((this.nibbleIdxValue >> 1) < this.size_B) {
            const tagv = this.nibble();
            if (this.isReset) {
                this.isReset = false;
                if (tagv <= c_tagV.Int_m1
                        || (c_tagV.VarIntP0 <= tagv
                            && tagv <= c_tagV.VarIntM1)) {
                    mutate(new Int65(), new Int65());
                    chainCold = true;
                }
                else if (tagv === c_tagV.FloatSteps
                        || tagv === c_tagV.FloatXOR) {
                    this.prevFloat = 0.0;
                    this.prev2Float = 0.0;
                    chainCold = true;
                }
                else {
                    return this.fail();
                }
            }
            if (tagv <= c_tagV.Int_m1) {
                const delta = tagv <= c_tagV.Int_p3
                    ? BigInt(tagv) : BigInt(tagv - 7);
                const ok = 0n <= delta ? add(delta) : sub(-delta);
                if (!ok) {
                    return false;
                }
                setValue();
                return true;
            }
            if (tagv === c_tagV.VarIntP0 || tagv === c_tagV.VarIntP1
                    || tagv === c_tagV.VarIntM0
                    || tagv === c_tagV.VarIntM1) {
                const negative = c_tagV.VarIntM0 <= tagv;
                let bits = BigInt(tagv & 0x1);
                let count3b = 0;
                while ((this.nibbleIdxValue >> 1) < this.size_B) {
                    const nbl = this.nibble();
                    count3b++;
                    bits = (bits << 3n) | BigInt(nbl & 0x7);
                    if ((nbl & 0x8) !== 0) {
                        continue;
                    }
                    if (count3b === 1) {
                        bits |= BigInt((tagv & 0x2) << 3);
                        const ok = bits < c_int5Nop
                            ? add(bits + c_int5Fop)
                            : sub(bits - c_int5Nop - c_int5Fom);
                        if (!ok) {
                            return false;
                        }
                        setValue();
                        return true;
                    }
                    const count4b = c_varIntCount4[count3b];
                    if (count4b === undefined) {
                        return this.fail();
                    }
                    for (let i = 0; i < count4b; i++) {
                        if (this.size_B <= (this.nibbleIdxValue >> 1)) {
                            return this.fail();
                        }
                        bits = (bits << 4n) | BigInt(this.nibble());
                    }
                    const ok = negative ? sub(bits) : add(bits);
                    if (!ok) {
                        return false;
                    }
                    setValue();
                    return true;
                }
                break;
            }
            if (tagv === c_tagV.FloatXOR0) {
                const prediction = 2.0 * this.prevFloat - this.prev2Float;
                this.prev2Float = this.prevFloat;
                this.prevFloat = prediction;
                value.state.variant = c_variant.Float;
                value.state.floating = prediction;
                return true;
            }
            if (tagv === c_tagV.FloatSteps || tagv === c_tagV.FloatXOR) {
                const steps = tagv === c_tagV.FloatSteps;
                let bits = 0n;
                let count3b = 0;
                while ((this.nibbleIdxValue >> 1) < this.size_B) {
                    const nbl = this.nibble();
                    count3b++;
                    bits = (bits << 3n) | BigInt(nbl & 0x7);
                    if ((nbl & 0x8) !== 0) {
                        continue;
                    }
                    const count4b = c_varFloatCount4[count3b - 1];
                    if (count4b === undefined) {
                        return this.fail();
                    }
                    for (let i = 0; i < count4b; i++) {
                        if (this.size_B <= (this.nibbleIdxValue >> 1)) {
                            return this.fail();
                        }
                        bits = (bits << 4n) | BigInt(this.nibble());
                    }
                    let decoded: number;
                    if (steps) {
                        const capacity = 3 * count3b + 4 * count4b;
                        if (count3b === 1 && count4b === 1
                                && bits === (1n << 6n)) {
                            let raw = 0n;
                            for (let i = 0; i < 16; i++) {
                                if (this.size_B
                                        <= (this.nibbleIdxValue >> 1)) {
                                    return this.fail();
                                }
                                raw = (raw << 4n) | BigInt(this.nibble());
                            }
                            decoded = floatOfBits(raw);
                        }
                        else {
                            const exponent = unitExp2(
                                bitsOf(this.prevFloat));
                            if (exponent === null) {
                                return this.fail();
                            }
                            const prediction = 2.0 * this.prevFloat
                                - this.prev2Float;
                            const snapped = snapPrediction(
                                prediction, exponent);
                            if (snapped === null) {
                                return this.fail();
                            }
                            const sign = (bits
                                >> BigInt(capacity - 1)) & 1n;
                            const magnitude = bits
                                & ((1n << BigInt(capacity - 1)) - 1n);
                            const n = sign === 1n ? -magnitude : magnitude;
                            decoded = snapped
                                + ldexp(Number(n), exponent);
                        }
                    }
                    else {
                        if (this.size_B <= (this.nibbleIdxValue >> 1)) {
                            return this.fail();
                        }
                        const t = this.nibble();
                        let trail: number;
                        if (t === 0xF) {
                            if (this.size_B
                                    <= (this.nibbleIdxValue >> 1)) {
                                return this.fail();
                            }
                            const hi = this.nibble();
                            if (this.size_B
                                    <= (this.nibbleIdxValue >> 1)) {
                                return this.fail();
                            }
                            const lo = this.nibble();
                            trail = hi * 16 + lo;
                        }
                        else {
                            trail = this.prevTrailZeros + t - 7;
                        }
                        if (trail < 0 || 63 < trail) {
                            return this.fail();
                        }
                        bits = (bits << BigInt(trail)) & c_uint64Max;
                        const prediction = 2.0 * this.prevFloat
                            - this.prev2Float;
                        decoded = floatOfBits(
                            bitsOf(prediction) ^ bits);
                        this.prevTrailZeros = trail;
                    }
                    this.prev2Float = this.prevFloat;
                    this.prevFloat = decoded;
                    value.state.variant = c_variant.Float;
                    value.state.floating = decoded;
                    return true;
                }
                break;
            }
            if (tagv === c_tagV.Tag) {
                return this.nextTag(value);
            }
            if (tagv === c_tagV.End) {
                return false;
            }
            return this.fail();
        }
        return false;
    }

    /** @internal */
    get nibbleIdx(): number {
        return this.nibbleIdxValue;
    }

    private nibble(): number {
        const byte = this.data[this.nibbleIdxValue >> 1];
        if ((this.nibbleIdxValue & 1) !== 0) {
            this.nibbleIdxValue++;
            return byte & 0x0F;
        }
        this.nibbleIdxValue++;
        return byte >> 4;
    }

    private fail(): false {
        this.nibbleIdxValue = this.size_B * 2;
        return false;
    }
}


type WriterType = Writer;
type ArrayWriterType = ArrayWriter;
type MapValueWriterType = MapValueWriter;
type MapWriterType = MapWriter;
type ValueType = Value;
type ReaderType = Reader;

export const Niblp = {
    Writer,
    ArrayWriter,
    MapValueWriter,
    MapWriter,
    Value,
    Reader,
} as const;

export namespace Niblp {
    export type Writer = WriterType;
    export type ArrayWriter = ArrayWriterType;
    export type MapValueWriter = MapValueWriterType;
    export type MapWriter = MapWriterType;
    export type Value = ValueType;
    export type Reader = ReaderType;
}
