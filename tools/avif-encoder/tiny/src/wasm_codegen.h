// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_WASM_CODEGEN_H
#define TINY_WASM_CODEGEN_H

// Keep the tuned WASM frame driver, writers and selected dispatchers compact.
// Isolate hot coefficient costing so it keeps the normal optimization level.
// Benchmark builds (bench/build_bench_wasm.sh) leave both marks out: they compare code, not build choices.
#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#define TINY_WASM_SIZE __attribute__((minsize))
#define TINY_WASM_NOINLINE __attribute__((noinline))
#else
#define TINY_WASM_SIZE
#define TINY_WASM_NOINLINE
#endif

// The same for the three-price build alone.
#ifdef TINY_THREE_PRICE
#define TINY_TP_SIZE TINY_WASM_SIZE
#define TINY_TP_APART TINY_WASM_NOINLINE
#else
#define TINY_TP_SIZE
#define TINY_TP_APART
#endif

// The wide build keeps ordinary optimization on the remaining header and
// container helpers, where the compact variant cost lossy encode time.
#ifdef TINY_WIDE_LOSSLESS
#define TINY_WASM_NARROW_SIZE
#else
#define TINY_WASM_NARROW_SIZE TINY_WASM_SIZE
#endif

#endif
