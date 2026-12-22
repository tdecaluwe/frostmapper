// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SETTINGS_H
#define TINY_SETTINGS_H

// Only stats and dev builds can change knobs outside the Core scope: elsewhere they are constants, not members.
#define TINY_MEMBER_Core(type, key, initial, op) type key; TINY_FRACTION_##op(key)
#if defined(TINY_STATS) || defined(TINY_DEV)
#define TINY_TUNABLE   // every knob is a member
#endif
#ifdef TINY_TUNABLE
#define TINY_MEMBER_Fixed TINY_MEMBER_Core
#else
#define TINY_MEMBER_Fixed(type, key, initial, op) static constexpr type key = initial; TINY_CONSTANT_##op(key)
#endif
#define TINY_MEMBER_Stats TINY_MEMBER_Fixed
#define TINY_MEMBER_Debug TINY_MEMBER_Fixed
#define TINY_MEMBER_Legacy TINY_MEMBER_Fixed

typedef struct tiny_settings {
#define TINY_FRACTION_Add(key)
#define TINY_FRACTION_LogDelta(key)
#define TINY_FRACTION_Select(key)
#define TINY_FRACTION_BlockAdd(key) float key##_fraction;
#define TINY_CONSTANT_Add(key)
#define TINY_CONSTANT_LogDelta(key)
#define TINY_CONSTANT_Select(key)
#define TINY_CONSTANT_BlockAdd(key) static constexpr float key##_fraction = 0;
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) TINY_MEMBER_##scope(type, key, initial, op)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_CONSTANT_BlockAdd
#undef TINY_CONSTANT_Select
#undef TINY_CONSTANT_LogDelta
#undef TINY_CONSTANT_Add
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
