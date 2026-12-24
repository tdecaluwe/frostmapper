// Shared freestanding WASM runtime for the public and benchmark entry points.
// SPDX-License-Identifier: BSD-2-Clause
#include <stddef.h>
#include <stdint.h>

#define EXPORT __attribute__((used, visibility("default")))

#include "av1.h"

// The module's largest memory (wasm_build.sh) is the limit of the largest image, 4096x2304 without loss.
#ifdef TINY_WIDE_LOSSLESS
_Static_assert(TINY_MAX_MEMORY >= TINY_FIXED_MEMORY + 589824ull * (TINY_INPUT_RATE + TINY_LOSSLESS_GBR10_RATE + TINY_LOSSLESS_ALPHA_RATE), "wasm_build.sh: max_memory");
#else
_Static_assert(TINY_MAX_MEMORY >= TINY_FIXED_MEMORY + 589824ull * (TINY_INPUT_RATE + TINY_LOSSLESS_RATE + TINY_LOSSLESS_ALPHA_RATE), "wasm_build.sh: max_memory");
#endif

// ---- arena allocator: the memory after the caller's pixels, reset at the start of every encode (nothing outlives a call
// except the result). An encode allocates once, the block for its compressed output (output.hpp), so the memory after the
// input grows once per encode and stays within the limit in av1.h; the encoder's own state is static.
extern uint8_t __heap_base[];
static uint8_t *arena = __heap_base;
static size_t top;
static int reserve(size_t end) {   // bytes from `arena`
  const size_t size = __builtin_wasm_memory_size(0) << 16, need = (size_t)(arena - (uint8_t *)0) + end;
  if (need < end) return 0;
  return need <= size || __builtin_wasm_memory_grow(0, (need - size + 65535) >> 16) != (size_t)-1;
}
void *malloc(size_t n) {
  const size_t at = (top + 15) & ~(size_t)15;
  if (at + n < n || !reserve(at + n)) return 0;
  top = at + n;
  return arena + at;
}
void free(void *p) { (void)p; }
// Small copies with 8-byte moves (unaligned access is fine in wasm); bulk-memory instructions only for large ones.
typedef uint64_t __attribute__((aligned(1))) u64u;
typedef uint32_t __attribute__((aligned(1))) u32u;
typedef uint8_t v16u __attribute__((vector_size(16), aligned(1)));
// Overlapping head/tail moves: every size 1..255 takes at most a few branches and no byte loop.
__attribute__((no_builtin("memcpy"))) void *memcpy(void *d, const void *s, size_t n) {
  uint8_t *a = d; const uint8_t *b = s;
  if (n >= 256) { __asm__ volatile("local.get %0\n\tlocal.get %1\n\tlocal.get %2\n\tmemory.copy 0, 0" :: "r"(d), "r"(s), "r"(n) : "memory"); return d; }
  if (n >= 16) {
    v16u last = *(const v16u *)(b + n - 16);
    size_t i = 0;
    for (; i + 16 < n; i += 16) *(v16u *)(a + i) = *(const v16u *)(b + i);
    *(v16u *)(a + n - 16) = last;
  } else if (n >= 8) {
    uint64_t h = *(const u64u *)b, t = *(const u64u *)(b + n - 8);
    *(u64u *)a = h; *(u64u *)(a + n - 8) = t;
  } else if (n >= 4) {
    uint32_t h = *(const u32u *)b, t = *(const u32u *)(b + n - 4);
    *(u32u *)a = h; *(u32u *)(a + n - 4) = t;
  } else if (n) {
    uint8_t h = b[0], m = b[n >> 1], t = b[n - 1];
    a[0] = h; a[n >> 1] = m; a[n - 1] = t;
  }
  return d;
}
// Rare: only for whole frames (output_space.hpp).
__attribute__((no_builtin("memmove"))) void *memmove(void *d, const void *s, size_t n) {
  __asm__ volatile("local.get %0\n\tlocal.get %1\n\tlocal.get %2\n\tmemory.copy 0, 0" :: "r"(d), "r"(s), "r"(n) : "memory");
  return d;
}
__attribute__((no_builtin("memset"))) void *memset(void *d, int c, size_t n) {
  uint8_t *a = d;
  if (n >= 256) { __asm__ volatile("local.get %0\n\tlocal.get %1\n\tlocal.get %2\n\tmemory.fill 0" :: "r"(d), "r"(c), "r"(n) : "memory"); return d; }
  uint64_t w = (uint8_t)c * 0x0101010101010101ull;
  if (n >= 16) {
    v16u v = (v16u){(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c,(uint8_t)c};
    size_t i = 0;
    for (; i + 16 < n; i += 16) *(v16u *)(a + i) = v;
    *(v16u *)(a + n - 16) = v;
  } else if (n >= 8) { *(u64u *)a = w; *(u64u *)(a + n - 8) = w; }
  else if (n >= 4) { *(u32u *)a = (uint32_t)w; *(u32u *)(a + n - 4) = (uint32_t)w; }
  else if (n) { a[0] = (uint8_t)c; a[n >> 1] = (uint8_t)c; a[n - 1] = (uint8_t)c; }
  return d;
}
int strcmp(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return (unsigned char)*a - (unsigned char)*b; }


static uint8_t *last_out;

// The one input buffer; a new call replaces it and the last result. Takes the memory for a lossy encode of n / 4 opaque
// pixels at once; other modes grow it a second time.
EXPORT void *fm_alloc(size_t n) {
  uint8_t *const input = (uint8_t *)(((size_t)__heap_base + 15) & ~(size_t)15);
  arena = input;
  top = 0;
  last_out = 0;
  if (n > (size_t)-65536 || !reserve(n)) return 0;
  arena = input + ((n + 15) & ~(size_t)15);
  reserve(TINY_OUTPUT_FIXED + n / 64 * TINY_LOSSY_RATE);
  return input;
}
EXPORT void fm_dealloc(void *p) { (void)p; }
static void encode_begin_tuned(void (*prepare)(void)) {
  top = 0;
  last_out = 0;
  tiny_reset_search();
  if (prepare) prepare();
}

#ifdef TINY_THREE_PRICE
// lossless: 1 the image, 2 its alpha alone. db and alpha_db price the parts that are not.
static long wasm_encode_db(const uint8_t *rgba, int w, int h, double db, double alpha_db, int lossless,
                           double speed, void (*prepare)(void)) {
  if (!(speed >= 0 && speed <= 1) || db != db || alpha_db != alpha_db || (unsigned)lossless > 3) return -1;
  encode_begin_tuned(prepare);
  const tiny_quality quality = {db, lossless & 1}, alpha = {alpha_db, lossless >> 1};
  return tavif_encode_tuned(rgba, w, h, quality, alpha, &last_out, speed);
}
#else
static long wasm_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                              double speed, void (*prepare)(void)) {
  if (!(speed >= 0 && speed <= 1) || quality < 0 || quality > 100) return -1;
  encode_begin_tuned(prepare);
  return tavif_encode_tuned(rgba, w, h, quality, alpha_quality, &last_out, speed);
}
#endif
#ifdef TINY_WIDE_LOSSLESS
static long wasm_encode_lossless(const uint8_t *rgba, int w, int h, double speed, int color, void (*prepare)(void)) {
  encode_begin_tuned(prepare);
  return tavif_encode_lossless(rgba, w, h, &last_out, speed, color);
}
#endif
