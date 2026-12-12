// SPDX-License-Identifier: BSD-2-Clause
#define TINY_INIT_Add(key)
#define TINY_INIT_LogDelta(key)
#define TINY_INIT_Select(key)
#define TINY_INIT_BlockAdd(key) .key##_fraction = 0,
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) .key = initial, TINY_INIT_##op(key)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_INIT_BlockAdd
#undef TINY_INIT_Select
#undef TINY_INIT_LogDelta
#undef TINY_INIT_Add
