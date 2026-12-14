// niblp_c.h - C ABI over the C++ NibblePack Reader.
//
// Decodes one blob whose top level is a map or an array. A map value is a
// series only if it is an array; other values are ignored. Series elements
// and nested containers are traversed depth-first into groups of `width`
// values. An empty series contributes no rows.
#ifndef NIBLP_C_H
#define NIBLP_C_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum niblp_kind {
    NiblpKindNull = 0,
    NiblpKindInt,
    NiblpKindFloat,
    NiblpKindBool,
    NiblpKindText
} niblp_kind;

// Text bytes; point into the blob and are valid for the decode call.
typedef struct niblp_text {
    const char* data;
    uint32_t    size_B;
} niblp_text;

typedef struct niblp_id {
    bool isText;
    union {
        int64_t    integer;
        niblp_text text;
    } u;
} niblp_id;

typedef struct niblp_value {
    niblp_kind kind;
    union {
        int64_t    integer;
        double     floating;
        bool       boolean;
        niblp_text text;
    } u;
} niblp_value;

// One call per group of `width` values. Containers are flattened depth-first
// (array elements and map values in wire order; empty containers contribute
// nothing), and the final incomplete group is NULL-padded. For a top-level
// array blob, `id` is NULL. Return non-zero to stop the walk.
typedef int32_t (*niblp_row_fn)(void* ctx,
    const niblp_id* id, const niblp_value* values, int32_t width);

enum {
    NiblpErrOk          = 0,
    NiblpErrMemory      = 1,
    NiblpErrFormat      = 2, // width < 1 or the top level is not a map/array
    NiblpErrKeyType     = 3, // unsupported map key (not int/text, or uint > INT64_MAX)
    NiblpErrValueTypes  = 4, // unsupported leaf value (or uint > INT64_MAX)
    NiblpErrStopped     = 5
};

// Decode one blob into groups of `width` values (width >= 1). Rows are
// reported in wire order; the final incomplete group is NULL-padded. Returns
// one of NiblpErr*; on error, the callback may already have seen a prefix.
int32_t niblp_decode(const void* data, size_t size_B, int32_t width,
                     niblp_row_fn row, void* ctx);

#ifdef __cplusplus
}
#endif

#endif // NIBLP_C_H
