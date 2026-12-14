// nibblepack.c - PostgreSQL glue for the NibblePack time-series decoder.
//
// nibble_unpack(data bytea, width int4 DEFAULT 2)   - one blob;
// nibble_unpack(data bytea[], width int4 DEFAULT 2) - many blobs into one
//                                                     result set.
//
// Both return SETOF record, shaped by the caller's column list:
//   AS u(data_id ..., v1 ..., ..., vWidth ...) - top-level map blobs;
//   AS u(v1 ..., ..., vWidth ...)              - top-level array blobs.
//
// data_id: int2 | int4 | int8 | text; text keys require a text column, while
//          integer keys fit any of the four types.
// v_j:     int2 | int4 | int8 | float4 | float8 | bool | text.
//
// Nested containers unwind depth-first into simple values (array elements and
// map values, not keys); a map value that is not an array is ignored. Each
// `width` consecutive values form a row, and an incomplete final group is
// NULL-padded. Int elements go into int columns (range-checked), float
// columns, or text; float elements into float columns or text; bool only into
// bool; text only into text. Null elements and padded slots become SQL NULLs.
//
// A blob is a NibblePack map or array (see specification.md). A blob that
// fails to decode contributes one all-NULL row; blobs are decoded lazily, one
// at a time, so the result set is not materialized in memory.
#include "postgres.h"

#include <stdio.h>

#include "access/htup_details.h"
#include "access/tupdesc.h"
#include "catalog/pg_type.h"
#include "fmgr.h"
#include "funcapi.h"
#include "utils/array.h"
#include "utils/builtins.h"
#if PG_VERSION_NUM >= 90500
#include "utils/float.h"
#else
// 9.4: float8out_internal is a backend symbol without a public header
extern char* float8out_internal(double num);
#endif
#if PG_VERSION_NUM >= 90500
#include "varatt.h" // 9.4 keeps the varlena macros in postgres.h itself
#endif

#include "niblp_c.h"

PG_MODULE_MAGIC;

static Datum nibbleDatum(const niblp_value* v, const Oid t) {
    switch (t) {
    case INT2OID:
        return Int16GetDatum((int16) v->u.integer);
    case INT4OID:
        return Int32GetDatum((int32) v->u.integer);
    case INT8OID:
        return Int64GetDatum(v->u.integer);
    case FLOAT4OID:
        return Float4GetDatum(v->kind == NiblpKindFloat
            ? (float) v->u.floating : (float) v->u.integer);
    case FLOAT8OID:
        return Float8GetDatum(v->kind == NiblpKindFloat
            ? v->u.floating : (double) v->u.integer);
    case BOOLOID:
        return BoolGetDatum(v->u.boolean);
    default: { // TEXTOID
        switch (v->kind) {
        case NiblpKindText:
            return PointerGetDatum(cstring_to_text_with_len(
                v->u.text.data, (int) v->u.text.size_B));
        case NiblpKindFloat: {
            // the shortest representation that round-trips
            char* s = float8out_internal(v->u.floating);
            Datum d = PointerGetDatum(cstring_to_text(s));
            pfree(s);
            return d;
        }
        case NiblpKindInt: {
            char buf[32];
            snprintf(buf, sizeof(buf), "%lld", (long long) v->u.integer);
            return PointerGetDatum(cstring_to_text(buf));
        }
        case NiblpKindBool:
            return PointerGetDatum(cstring_to_text(v->u.boolean
                ? "true" : "false"));
        default: // NiblpKindNull never reaches nibbleDatum
            return PointerGetDatum(cstring_to_text(""));
        }
    }
    }
}

typedef struct NibbleRow {
    // a map key; text bytes point into the detoasted blob and are valid until
    // the next blob is decoded
    niblp_id id;
} NibbleRow;

typedef struct NibbleState {
    ArrayType*  array;     // detoasted bytea[], or NULL for a single blob
    bytea**     blobs;
    int32_t     blobCount;
    int32_t     blobIdx;

    NibbleRow*  rows;
    niblp_value* values;   // rowCount * width value groups
    int32_t     rowCount;
    int32_t     rowIdx;
    int32_t     rowCap;
    bool        nullRow;   // the current blob is broken: emit one NULL row

    int32_t     width;
    bool        mapShape;  // true: data_id + width values; false: width values
    TupleDesc   tupDesc;
    Oid         idType;
    Oid*        valueTypes;
    Datum*      emitValues;
    bool*       emitNulls;
} NibbleState;

static int32_t nibbleRow(void* ctx,
        const niblp_id* id, const niblp_value* values, const int32_t width) {
    NibbleState* state = (NibbleState*) ctx;
    if (id == NULL) {
        // a top-level array blob has no data_id
        if (state->mapShape) {
            return 1; // array blob with map-shaped columns
        }
    }
    else {
        if (!state->mapShape) {
            return 1; // map blob with array-shaped columns
        }
        if (id->isText && state->idType != TEXTOID) {
            return 1;
        }
        if (state->idType == INT4OID && (id->u.integer < INT32_MIN
                                         || id->u.integer > INT32_MAX)) {
            return 1;
        }
        if (state->idType == INT2OID && (id->u.integer < INT16_MIN
                                         || id->u.integer > INT16_MAX)) {
            return 1;
        }
    }
    const int32_t w = state->width;
    for (int32_t j = 0; j < w; ++j) {
        const niblp_value* v = &values[j];
        const Oid t = state->valueTypes[j];
        switch (v->kind) {
        case NiblpKindNull:
            continue;
        case NiblpKindBool:
            if (t != BOOLOID) {
                return 1;
            }
            break;
        case NiblpKindText:
            if (t != TEXTOID) {
                return 1;
            }
            break;
        case NiblpKindFloat:
            if (t != FLOAT4OID && t != FLOAT8OID && t != TEXTOID) {
                return 1;
            }
            break;
        case NiblpKindInt:
            if (t == FLOAT4OID || t == FLOAT8OID || t == TEXTOID) {
                break;
            }
            if (t == INT4OID && (v->u.integer < INT32_MIN
                                 || v->u.integer > INT32_MAX)) {
                return 1;
            }
            if (t == INT2OID && (v->u.integer < INT16_MIN
                                 || v->u.integer > INT16_MAX)) {
                return 1;
            }
            if (t != INT8OID && t != INT4OID && t != INT2OID) {
                return 1;
            }
            break;
        }
    }
    if (state->rowCount == state->rowCap) {
        const int32_t newCap = state->rowCap != 0 ? state->rowCap * 2 : 64;
        if (state->rows != NULL) {
            state->rows = (NibbleRow*) repalloc(state->rows,
                                                newCap * sizeof(NibbleRow));
            state->values = (niblp_value*) repalloc(
                state->values, newCap * w * sizeof(niblp_value));
        }
        else {
            state->rows = (NibbleRow*) palloc(newCap * sizeof(NibbleRow));
            state->values = (niblp_value*) palloc(
                newCap * w * sizeof(niblp_value));
        }
        state->rowCap = newCap;
    }
    if (id != NULL) {
        state->rows[state->rowCount].id = *id;
    }
    memcpy(&state->values[state->rowCount * w], values,
           (size_t) w * sizeof(niblp_value));
    state->rowCount++;
    return 0;
}

static void nibbleSetup(FunctionCallInfo fcinfo, FuncCallContext* funcCtx, const bool isArray) {
    MemoryContext oldCtx = MemoryContextSwitchTo(funcCtx->multi_call_memory_ctx);
    NibbleState* state = (NibbleState*) palloc0(sizeof(NibbleState));
    funcCtx->user_fctx = state;

    state->width = PG_GETARG_INT32(1);
    if (state->width < 1) {
        ereport(ERROR, (
            errcode(ERRCODE_INVALID_PARAMETER_VALUE),
            errmsg("nibble_unpack: width must be at least 1, got %d", state->width)
        ));
    }

    if (isArray) {
        Datum* elems;
        bool* nulls;
        int32_t n;
        state->array = (ArrayType*) PG_DETOAST_DATUM_COPY(PG_GETARG_DATUM(0));
        // 'i' == TYPALIGN_INT; the macro is not available before PG 11
        deconstruct_array(state->array, BYTEAOID, -1, false, 'i',
                          &elems, &nulls, &n);
        state->blobs = (bytea**) palloc(n * sizeof(bytea*));
        state->blobCount = 0;
        for (int32_t i = 0; i < n; ++i) {
            if (nulls[i]) {
                ereport(ERROR, (
                    errcode(ERRCODE_NULL_VALUE_NOT_ALLOWED),
                    errmsg("nibble_unpack: null blob in the array")
                ));
            }
            state->blobs[state->blobCount++] = DatumGetByteaPP(elems[i]);
        }
    }
    else {
        bytea* b = (bytea*) PG_DETOAST_DATUM_COPY(PG_GETARG_DATUM(0));
        state->blobs = (bytea**) palloc(sizeof(bytea*));
        state->blobs[0] = b;
        state->blobCount = 1;
    }
    state->blobIdx = 0;

    if (get_call_result_type(fcinfo, NULL, &state->tupDesc) != TYPEFUNC_COMPOSITE) {
        ereport(ERROR, (
            errcode(ERRCODE_DATATYPE_MISMATCH),
            errmsg("nibble_unpack: use as AS u(data_id ..., v1 ..., ...)"
                   " with %d value columns", state->width)
        ));
    }
    if (state->tupDesc->natts != state->width + 1
            && state->tupDesc->natts != state->width) {
        ereport(ERROR, (
            errcode(ERRCODE_DATATYPE_MISMATCH),
            errmsg("nibble_unpack: expected %d columns for map blobs"
                   " (data_id + %d values) or %d for top-level array"
                   " blobs, got %d",
                   state->width + 1, state->width, state->width,
                   state->tupDesc->natts)
        ));
    }
    state->mapShape = state->tupDesc->natts == state->width + 1;
    if (state->mapShape) {
        state->idType = TupleDescAttr(state->tupDesc, 0)->atttypid;
        switch (state->idType) {
        case INT2OID:
        case INT4OID:
        case INT8OID:
        case TEXTOID:
            break;
        default:
            ereport(ERROR, (
                errcode(ERRCODE_DATATYPE_MISMATCH),
                errmsg("nibble_unpack: unsupported data_id type (OID %u), "
                       "use int2, int4, int8 or text",
                       (unsigned) state->idType)
            ));
        }
    }
    state->valueTypes = (Oid*) palloc(state->width * sizeof(Oid));
    for (int32_t j = 0; j < state->width; ++j) {
        state->valueTypes[j] = TupleDescAttr(
            state->tupDesc, state->mapShape ? j + 1 : j
        )->atttypid;
        switch (state->valueTypes[j]) {
        case INT2OID:
        case INT4OID:
        case INT8OID:
        case FLOAT4OID:
        case FLOAT8OID:
        case BOOLOID:
        case TEXTOID:
            break;
        default:
            ereport(ERROR, (
                errcode(ERRCODE_DATATYPE_MISMATCH),
                errmsg("nibble_unpack: unsupported value column type (OID %u),"
                       " use int2, int4, int8, float4, float8,"
                       " bool or text",
                       (unsigned) state->valueTypes[j])
            ));
        }
    }
    state->emitValues = (Datum*) palloc0((state->width + 1) * sizeof(Datum));
    state->emitNulls = (bool*) palloc((state->width + 1) * sizeof(bool));

    MemoryContextSwitchTo(oldCtx);
}

static Datum nibbleUnpackBody(FunctionCallInfo fcinfo, const bool isArray) {
    if (SRF_IS_FIRSTCALL()) {
        nibbleSetup(fcinfo, SRF_FIRSTCALL_INIT(), isArray);
    }
    FuncCallContext* funcCtx = SRF_PERCALL_SETUP();
    NibbleState* state = (NibbleState*) funcCtx->user_fctx;

    // decode lazily; a broken blob yields one all-NULL row, then the next
    // blob is decoded
    while (state->rowIdx >= state->rowCount) {
        if (state->blobIdx >= state->blobCount) {
            SRF_RETURN_DONE(funcCtx);
        }
        bytea* b = state->blobs[state->blobIdx++];
        state->rowCount = 0;
        state->rowIdx = 0;
        if (state->rows != NULL) {
            pfree(state->rows);
            pfree(state->values);
            state->rows = NULL;
            state->values = NULL;
            state->rowCap = 0;
        }
        // the row buffer must survive until the next SRF call
        MemoryContext oldCtx = MemoryContextSwitchTo(funcCtx->multi_call_memory_ctx);
        const int32_t err = niblp_decode(VARDATA_ANY(b), VARSIZE_ANY_EXHDR(b),
            state->width, nibbleRow, state);
        MemoryContextSwitchTo(oldCtx);
        state->nullRow = err != NiblpErrOk;
        if (state->nullRow) {
            state->rowCount = 1;   // one all-NULL row to emit
            state->rowIdx = 0;
        }
    }

    {
        Datum*      values = state->emitValues;
        bool*       nulls = state->emitNulls;
        const int32_t natts = state->width + 1;

        if (state->nullRow) {
            for (int32_t j = 0; j < natts; ++j) {
                values[j] = (Datum) 0;
                nulls[j] = true;
            }
            state->nullRow = false;
            state->rowCount = 0;
            state->rowIdx = 0;
            SRF_RETURN_NEXT(funcCtx, HeapTupleGetDatum(
                heap_form_tuple(state->tupDesc, values, nulls)));
        }
        for (int32_t j = 0; j < natts; ++j) {
            nulls[j] = false;
        }
        const int32_t rowIdx = state->rowIdx++;
        const niblp_value* vals = &state->values[rowIdx * state->width];
        if (state->mapShape) {
            const NibbleRow* row = &state->rows[rowIdx];
            switch (state->idType) {
            case INT8OID:
                values[0] = Int64GetDatum(row->id.u.integer);
                break;
            case INT4OID:
                values[0] = Int32GetDatum((int32) row->id.u.integer);
                break;
            case INT2OID:
                values[0] = Int16GetDatum((int16) row->id.u.integer);
                break;
            default: { // TEXTOID
                if (row->id.isText) {
                    values[0] = PointerGetDatum(
                        cstring_to_text_with_len(row->id.u.text.data,
                                                 (int) row->id.u.text.size_B));
                }
                else {
                    char buf[32];
                    snprintf(buf, sizeof(buf), "%lld",
                             (long long) row->id.u.integer);
                    values[0] = PointerGetDatum(cstring_to_text(buf));
                }
                break;
            }
            }
            for (int32_t j = 0; j < state->width; ++j) {
                nulls[j + 1] = vals[j].kind == NiblpKindNull;
                if (vals[j].kind != NiblpKindNull) {
                    values[j + 1] = nibbleDatum(&vals[j], state->valueTypes[j]);
                }
            }
        }
        else {
            for (int32_t j = 0; j < state->width; ++j) {
                nulls[j] = vals[j].kind == NiblpKindNull;
                if (vals[j].kind != NiblpKindNull) {
                    values[j] = nibbleDatum(&vals[j], state->valueTypes[j]);
                }
            }
        }
        SRF_RETURN_NEXT(funcCtx, HeapTupleGetDatum(
            heap_form_tuple(state->tupDesc, values, nulls)));
    }
}

PG_FUNCTION_INFO_V1(nibble_unpack_one);
Datum nibble_unpack_one(PG_FUNCTION_ARGS) {
    return nibbleUnpackBody(fcinfo, false);
}

PG_FUNCTION_INFO_V1(nibble_unpack_many);
Datum nibble_unpack_many(PG_FUNCTION_ARGS) {
    return nibbleUnpackBody(fcinfo, true);
}
