// Freestanding WebAssembly entry points for the tiny encoder (no libc: arena allocator + mem helpers).
// SPDX-License-Identifier: BSD-2-Clause
#include <stddef.h>
#include <stdint.h>

#define EXPORT __attribute__((used, visibility("default")))

long tavif_encode(const uint8_t *rgba, int w, int h, int quality, uint8_t **out);
void tavif_free(void);
void tiny_effort(int e);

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
void *realloc(void *p, size_t n) {
  if (!p) return malloc(n);
  hdr_t *h = (hdr_t *)p - 1;
  if (n <= h->size) return p;
  void *q = malloc(n);
  if (q) { uint8_t *d = q; const uint8_t *s = p; for (size_t i = 0; i < h->size; i++) d[i] = s[i]; }
  return q;
}
__attribute__((no_builtin("memcpy"))) void *memcpy(void *d, const void *s, size_t n) {
  uint8_t *a = d; const uint8_t *b = s;
  while (n >= 4 && !(((uintptr_t)a | (uintptr_t)b) & 3)) { *(uint32_t *)a = *(const uint32_t *)b; a += 4; b += 4; n -= 4; }
  while (n--) *a++ = *b++;
  return d;
}
__attribute__((no_builtin("memmove"))) void *memmove(void *d, const void *s, size_t n) {
  uint8_t *a = d; const uint8_t *b = s;
  if (a < b) { while (n--) *a++ = *b++; } else { a += n; b += n; while (n--) *--a = *--b; }
  return d;
}
__attribute__((no_builtin("memset"))) void *memset(void *d, int c, size_t n) {
  uint8_t *a = d; uint32_t w = (uint8_t)c * 0x01010101u;
  while (n >= 4 && !((uintptr_t)a & 3)) { *(uint32_t *)a = w; a += 4; n -= 4; }
  while (n--) *a++ = (uint8_t)c;
  return d;
}
int strcmp(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return (unsigned char)*a - (unsigned char)*b; }

static uint8_t input_buf[256 * 256 * 4];
static uint8_t *last_out;

EXPORT void *fm_alloc(size_t n) { return n <= sizeof input_buf ? input_buf : 0; }
EXPORT void fm_dealloc(void *p) { (void)p; }
EXPORT long fm_encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality) {
  (void)alpha_quality;                         // alpha is always lossless
  top = 0; last_out = 0;
#ifdef TINY_FAST
  tiny_effort(1);
#endif
  return tavif_encode(rgba, w, h, quality, &last_out);
}
EXPORT uint8_t *fm_result(void) { return last_out; }
EXPORT void fm_release(void) { last_out = 0; top = 0; }
