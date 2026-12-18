// Shared freestanding WASM runtime for the public and benchmark entry points.
// SPDX-License-Identifier: BSD-2-Clause
#include <stddef.h>
#include <stdint.h>

#define EXPORT __attribute__((used, visibility("default")))

#include "av1.h"

// ---- arena allocator: reset at the start of every encode (nothing outlives a call except the result)
#define ARENA (3u << 20)
static uint8_t arena[ARENA] __attribute__((aligned(16)));
static size_t top;
typedef struct { size_t size; size_t pad; } hdr_t;
void *malloc(size_t n) {
  size_t at = (top + 15) & ~(size_t)15;
  if (at + sizeof(hdr_t) + n > ARENA) return 0;
  hdr_t *h = (hdr_t *)(arena + at); h->size = n;
  top = at + sizeof(hdr_t) + n;
  return h + 1;
}
void free(void *p) { (void)p; }
void *calloc(size_t a, size_t b) { void *p = malloc(a * b); if (p) { uint8_t *q = p; for (size_t i = 0; i < a * b; i++) q[i] = 0; } return p; }
// Share one allocation and copy path across the byte writers.
__attribute__((noinline)) void *realloc(void *p, size_t n) {
  if (!p) return malloc(n);
  hdr_t *h = (hdr_t *)p - 1;
  if (n <= h->size) return p;
  // An arena allocation at the end can grow without leaving the old
  // capacity behind. Other live allocations keep their addresses.
  const size_t offset = (uint8_t *)p - arena;
  if (offset + h->size == top && n <= ARENA - offset) {
    h->size = n;
    top = offset + n;
    return p;
  }
  void *q = malloc(n);
  if (q) { uint8_t *d = q; const uint8_t *s = p; for (size_t i = 0; i < h->size; i++) d[i] = s[i]; }
  return q;
}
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
__attribute__((no_builtin("memmove"))) void *memmove(void *d, const void *s, size_t n) {
  if (n >= 256) { __asm__ volatile("local.get %0\n\tlocal.get %1\n\tlocal.get %2\n\tmemory.copy 0, 0" :: "r"(d), "r"(s), "r"(n) : "memory"); return d; }
  uint8_t *a = d; const uint8_t *b = s;
  if (a < b) { while (n--) *a++ = *b++; } else { a += n; b += n; while (n--) *--a = *--b; }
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


static uint8_t input_buf[256 * 256 * 4];
static uint8_t *last_out;

EXPORT void *fm_alloc(size_t n) { return n <= sizeof input_buf ? input_buf : 0; }
EXPORT void fm_dealloc(void *p) { (void)p; }
static void encode_begin_tuned(void (*prepare)(void)) {
  top = 0;
  last_out = 0;
  tiny_reset_search();
  if (prepare) prepare();
}

static long wasm_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                              double speed, void (*prepare)(void)) {
  if (!(speed >= 0 && speed <= 1) || quality < 0 || quality > 100) return -1;
  encode_begin_tuned(prepare);
  return tavif_encode_tuned(rgba, w, h, quality, alpha_quality, &last_out, speed);
}
#ifdef TINY_WIDE_LOSSLESS
static long wasm_encode_lossless(const uint8_t *rgba, int w, int h, double speed, int color, void (*prepare)(void)) {
  encode_begin_tuned(prepare);
  return tavif_encode_lossless(rgba, w, h, &last_out, speed, color);
}
#endif
