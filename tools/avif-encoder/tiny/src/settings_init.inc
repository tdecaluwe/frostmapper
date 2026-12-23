// SPDX-License-Identifier: BSD-2-Clause
#define TINY_INIT_Add(key)
#define TINY_INIT_LogDelta(key)
#define TINY_INIT_Select(key)
#define TINY_INIT_BlockAdd(key) .key##_fraction = 0,
#define TINY_START_Core(key, initial, op) .key = initial, TINY_INIT_##op(key)
#ifdef TINY_TUNABLE
#define TINY_START_Fixed TINY_START_Core
#else
#define TINY_START_Fixed(key, initial, op)
#endif
#define TINY_START_Stats TINY_START_Fixed
#define TINY_START_Debug TINY_START_Fixed
#define TINY_START_Legacy TINY_START_Fixed
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) TINY_START_##scope(key, initial, op)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_START_Legacy
#undef TINY_START_Debug
#undef TINY_START_Stats
#undef TINY_START_Fixed
#undef TINY_START_Core
#undef TINY_INIT_BlockAdd
#undef TINY_INIT_Select
#undef TINY_INIT_LogDelta
#undef TINY_INIT_Add
