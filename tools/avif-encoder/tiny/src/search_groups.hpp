// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SEARCH_GROUPS_HPP
#define TINY_SEARCH_GROUPS_HPP

#include "tune.hpp"

namespace tuning {

// Keep related settings on a common local ladder. Separate ladders
// compete for work independently in the marginal allocator.
#define PARTITION_LEVELS(F) \
  F(rpk, 102, 0, 0, 0) \
  F(sm, 1, 1, 1, 0) \
  F(smt, 0, -1.55f, -3.1f, 0) \
  F(sml, 0, -2.3f, -3.1f, 0) \
  F(smp, 0, -1.1f, -1.5f, -99) \
  F(sp, 40, 40, 20, 0) \
  F(sp8, 100, 100, 100, 40) \
  F(spr, 0, 0, 0.75f, 0) \
  F(et, 2, 2, 2, 1) \
  F(rng, 24, 24, 24, 8)

#define CHROMA_PALETTE_LEVELS(F) \
  F(uvp, 1, 0, 0, 0) \
  F(uvd, 0, 1, 1, 1) \
  F(pscr, 1, 0, 0, 0) \
  F(ucs, 90, 0, 0, 0) \
  F(cfr, 0, 1, 1, 1) \
  F(pit, 2, 5, 5, 5) \
  F(uvr, 0.2f, 0.2f, 0.5f, 0.5f) \
  F(uve, 4, 4, 0, 0) \
  F(cs, 0, 0, 0, 1) \
  F(pld, 1, 1, 1, 0)

#define LUMA_TRANSFORM_LEVELS(F) \
  F(dr, 2, 2, 2, 3) \
  F(k, 1, 1, 1, 2) \
  F(ts, 0, 0, 0, 1) \
  F(txk, 2, 2, 2, 3) \
  F(px, 0, 0, 0, 1) \
  F(adst, 0, 0, 0, 1) \
  F(txs, 0, 3, 2, 2)

#define LOSSLESS_LEVELS(F) \
  F(llt, 2, 3, 4) \
  F(fik, 1, 2, 3) \
  F(gdr, 12, 15, 20)

#define APPLY_LEVEL(key, ...) \
  { constexpr decltype(settings.key) values[] = {__VA_ARGS__}; settings.key = values[level]; }

TINY_WASM_OUTLINE inline void set_partition(tiny_settings &settings, unsigned level) {
  PARTITION_LEVELS(APPLY_LEVEL)
}

TINY_WASM_OUTLINE inline void set_chroma_palette(tiny_settings &settings, unsigned level) {
  CHROMA_PALETTE_LEVELS(APPLY_LEVEL)
}

TINY_WASM_OUTLINE inline void set_luma_transform(tiny_settings &settings, unsigned level) {
  LUMA_TRANSFORM_LEVELS(APPLY_LEVEL)
}

TINY_WASM_OUTLINE inline void set_lossless(tiny_settings &settings, unsigned level) {
  LOSSLESS_LEVELS(APPLY_LEVEL)
}

#undef APPLY_LEVEL

TINY_WASM_OUTLINE inline void set_search_defaults(tiny_settings &settings) {
  settings.rq = 0.8f;
  settings.qr = 0.55f;
  settings.rqe = 8;
#ifdef TINY_TUNABLE   // elsewhere they are constants with these values
  settings.rqz = 2;
  settings.pf = 0;
  settings.pnu = 16;
  settings.pnl = 0;
  settings.a32 = 0;
  settings.rpq = 2.0f;
  settings.fi = 1;
  settings.linear_work = 0;
#endif
}

constexpr bool owns_search_knob(Knob knob) {
  switch (knob) {
#define OWNED_KNOB(key, ...) case Knob::key:
    PARTITION_LEVELS(OWNED_KNOB)
    CHROMA_PALETTE_LEVELS(OWNED_KNOB)
    LUMA_TRANSFORM_LEVELS(OWNED_KNOB)
    LOSSLESS_LEVELS(OWNED_KNOB)
#undef OWNED_KNOB
      return true;
    default: return false;
  }
}

#undef PARTITION_LEVELS
#undef CHROMA_PALETTE_LEVELS
#undef LUMA_TRANSFORM_LEVELS
#undef LOSSLESS_LEVELS

} // namespace tuning
#endif
