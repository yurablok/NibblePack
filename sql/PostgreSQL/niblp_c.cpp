#include "niblp_c.h"

#include <cstdint>
#include <new>
#include <vector>

#include "NibblePack.hpp"

namespace {

struct Ctx {
    niblp_row_fn row;
    void* user;
    int32_t err;
    niblp_id id;
    bool hasId; // false for a top-level array blob
    std::vector<niblp_value> group;
    int32_t slot;  // the filled count in group
};

int64_t as_int64(const Niblp::Value& item, int32_t* err) {
    if (item.is_int()) {
        return item.as_int();
    }
    if (item.is_uint()) {
        const uint64_t u = item.as_uint();
        if (u > (uint64_t) INT64_MAX) {
            *err = NiblpErrValueTypes;
            return 0;
        }
        return (int64_t) u;
    }
    *err = NiblpErrValueTypes;
    return 0;
}

void decode_leaf(const Niblp::Value& item, Ctx* ctx) {
    niblp_value v{};
    if (item.is_float()) {
        v.kind = NiblpKindFloat;
        v.u.floating = item.as_float64();
    }
    else if (item.is_int() or item.is_uint()) {
        int32_t err = NiblpErrOk;
        const int64_t value = as_int64(item, &err);
        if (err != NiblpErrOk) {
            ctx->err = err;
            return;
        }
        v.kind = NiblpKindInt;
        v.u.integer = value;
    }
    else if (item.is_string()) {
        const std::string_view s = item.as_string();
        v.kind = NiblpKindText;
        v.u.text.data = s.data();
        v.u.text.size_B = (uint32_t) s.size();
    }
    else if (item.is_bool()) {
        v.kind = NiblpKindBool;
        v.u.boolean = item.as_bool();
    }
    else if (item.is_null()) {
        v.kind = NiblpKindNull;
    }
    else {
        ctx->err = NiblpErrValueTypes;
        return;
    }
    ctx->group[ctx->slot++] = v;
    if (ctx->slot == (int32_t) ctx->group.size()) {
        ctx->slot = 0;
        if (ctx->row(ctx->user, ctx->hasId ? &ctx->id : nullptr,
                     ctx->group.data(), (int32_t) ctx->group.size()) != 0) {
            ctx->err = NiblpErrStopped;
        }
    }
}

// A series element: containers unwind depth-first into their simple values
// (array elements and map values in wire order; an empty container
// contributes nothing and so is naturally ignored), a leaf goes to the
// group as is.
void walk_value(const Niblp::Value& item, Ctx* ctx) {
    if (ctx->err != NiblpErrOk) {
        return;
    }
    if (item.is_array()) {
        item.array([&ctx](uint32_t, const Niblp::Value& e) {
            walk_value(e, ctx);
        });
        return;
    }
    if (item.is_map()) {
        item.map([&ctx](const Niblp::Value&, const Niblp::Value& v) {
            walk_value(v, ctx);
        });
        return;
    }
    decode_leaf(item, ctx);
}

// The tail of a series: an incomplete final group pads with NULL slots and
// still produces its row.
void flush_group(Ctx* ctx) {
    if (ctx->err != NiblpErrOk or ctx->slot == 0) {
        ctx->slot = 0;
        return;
    }
    while (ctx->slot < int32_t(ctx->group.size())) {
        niblp_value v;
        v.kind = NiblpKindNull;
        ctx->group[ctx->slot++] = v;
    }
    if (ctx->row(ctx->user, ctx->hasId ? &ctx->id : nullptr,
                 ctx->group.data(), (int32_t) ctx->group.size()) != 0) {
        ctx->err = NiblpErrStopped;
    }
}

} // namespace

extern "C" int32_t niblp_decode(const void* data, size_t size_B,
        int32_t width, niblp_row_fn row, void* user) {
    if (width < 1) {
        return NiblpErrFormat;
    }
    Ctx ctx{row, user, NiblpErrOk, niblp_id{}, true,
            std::vector<niblp_value>(size_t(width)), 0};
    try {
        Niblp::Reader reader;
        reader.assign(data, size_B);
        reader.parse([&ctx](const Niblp::Value& top) {
            if (ctx.err != NiblpErrOk) {
                return;
            }
            if (top.is_map()) {
                top.map([&ctx](const Niblp::Value& key, const Niblp::Value& value) {
                    if (ctx.err != NiblpErrOk) {
                        return;
                    }
                    ctx.id = niblp_id{};
                    ctx.hasId = true;
                    if (key.is_int() or key.is_uint()) {
                        int32_t err = NiblpErrOk;
                        const int64_t value = as_int64(key, &err);
                        if (err != NiblpErrOk) {
                            ctx.err = NiblpErrKeyType;
                            return;
                        }
                        ctx.id.isText = false;
                        ctx.id.u.integer = value;
                    }
                    else if (key.is_string()) {
                        const std::string_view s = key.as_string();
                        ctx.id.isText = true;
                        ctx.id.u.text.data = s.data();
                        ctx.id.u.text.size_B = (uint32_t) s.size();
                    }
                    else {
                        ctx.err = NiblpErrKeyType;
                        return;
                    }
                    if (not value.is_array()) {
                        return; // a series that is not an array => ignored
                    }
                    ctx.slot = 0;
                    walk_value(value, &ctx);
                    flush_group(&ctx);
                });
            }
            else if (top.is_array()) {
                // a top-level array => rows without data_id
                ctx.hasId = false;
                ctx.slot = 0;
                walk_value(top, &ctx);
                flush_group(&ctx);
            }
            else {
                ctx.err = NiblpErrFormat;
            }
        });
    }
    catch (...) {
        return NiblpErrMemory;
    }
    return ctx.err;
}
