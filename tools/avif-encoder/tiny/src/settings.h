// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SETTINGS_H
#define TINY_SETTINGS_H

typedef struct tiny_settings {
#define TINY_FRACTION_Add(key)
#define TINY_FRACTION_LogDelta(key)
#define TINY_FRACTION_Select(key)
#define TINY_FRACTION_BlockAdd(key) float key##_fraction;
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) type key; TINY_FRACTION_##op(key)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_FRACTION_BlockAdd
#undef TINY_FRACTION_Select
#undef TINY_FRACTION_LogDelta
#undef TINY_FRACTION_Add
#ifdef TINY_THREE_PRICE
  unsigned char tp_palettes;   // palettes of every size, ranked by error and map bits (lossy colour frames)
  unsigned char tp_cheap;   // the cheap-floor search policy (three-price path vertex)
#endif
} tiny_settings;

#endif
