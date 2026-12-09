// Freestanding WebAssembly entry points for the tiny encoder (no libc: arena allocator + mem helpers).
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
void *realloc(void *p, size_t n) {
  if (!p) return malloc(n);
  hdr_t *h = (hdr_t *)p - 1;
  if (n <= h->size) return p;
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

#ifdef TINY_STATS
// Stats / settings build only (bench/LOGGING.md): never in the shipped modules.
//   fm_config_buf(): 1 KB buffer for "key=value,key=value" tiny_param overrides; fm_config() parses it. The overrides are
//                    re-applied before every encode, after the tier's tiny_effort (an "effort" key is applied first).
//                    Settings persist in an instance, so the log runner uses one instance per (build, settings).
//   fm_stats(): int[2][fm_stats_count()] decision counters of the last encode (colour frame, alpha frame);
//   fm_stats_names(): their comma-separated names.
//   fm_work(): uint64[fm_work_count()] work counters of the last encode (colour + alpha frames; names: fm_work_names()).
void tiny_param(const char *name, double v);
int *tiny_stats(void); int tiny_stats_count(void); const char *tiny_stats_names(void); void tiny_stats_reset(void);
uint64_t *tiny_work(void); int tiny_work_count(void); const char *tiny_work_names(void);
static char cfg_buf[1024];
static struct { const char *k; double v; } cfg[48];
static int ncfg;
static double parse_num(const char *s) {
  double sign = 1, v = 0, f = 0.1; int e = 0, es = 1;
  if (*s == '-') sign = -1, s++; else if (*s == '+') s++;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  if (*s == '.') for (s++; *s >= '0' && *s <= '9'; s++, f *= 0.1) v += (*s - '0') * f;
  if (*s == 'e' || *s == 'E') { s++; if (*s == '-') es = -1, s++; else if (*s == '+') s++; while (*s >= '0' && *s <= '9') e = e * 10 + (*s++ - '0'); }
  while (e-- > 0) v = es > 0 ? v * 10 : v / 10;
  return sign * v;
}
EXPORT char *fm_config_buf(void) { return cfg_buf; }
EXPORT int fm_config(void) {          // parses cfg_buf (NUL-terminated); returns the number of settings, -1 on error
  ncfg = 0;
  for (char *t = cfg_buf; *t;) {
    char *end = t; while (*end && *end != ',') end++;
    int last = !*end; *end = 0;
    char *eq = t; while (*eq && *eq != '=') eq++;
    if (eq == t || !*eq || ncfg == 48) { ncfg = 0; return -1; }
    *eq = 0; cfg[ncfg].k = t; cfg[ncfg].v = parse_num(eq + 1); ncfg++;
    if (last) break;
    t = end + 1;
  }
  return ncfg;
}
static void stats_apply(void) {
  for (int i = 0; i < ncfg; i++) if (!strcmp(cfg[i].k, "effort")) tiny_param(cfg[i].k, cfg[i].v);
  for (int i = 0; i < ncfg; i++) if (strcmp(cfg[i].k, "effort")) tiny_param(cfg[i].k, cfg[i].v);
  tiny_stats_reset();
}
EXPORT int *fm_stats(void) { return tiny_stats(); }
EXPORT int fm_stats_count(void) { return tiny_stats_count(); }
EXPORT const char *fm_stats_names(void) { return tiny_stats_names(); }
EXPORT uint64_t *fm_work(void) { return tiny_work(); }
EXPORT int fm_work_count(void) { return tiny_work_count(); }
EXPORT const char *fm_work_names(void) { return tiny_work_names(); }
#endif

static uint8_t input_buf[256 * 256 * 4];
static uint8_t *last_out;

EXPORT void *fm_alloc(size_t n) { return n <= sizeof input_buf ? input_buf : 0; }
EXPORT void fm_dealloc(void *p) { (void)p; }
// effort: 0 = best, 1 = balanced, 2 = fast, 3 = ultra (speed settings; same quality scale). < 0 or omitted by the caller = the
// build's default (TINY_EFFORT / TINY_FAST, else 0), so modules built per tier keep working with old callers.
#ifdef TINY_FAST
#define TINY_EFFORT 2
#endif
#ifndef TINY_EFFORT
#define TINY_EFFORT 0
#endif
static void encode_begin(int effort) {
  top = 0; last_out = 0;
  tiny_effort(effort < 0 || effort > 3 ? TINY_EFFORT : effort);
#ifdef TINY_STATS
  stats_apply();
#endif
}

EXPORT long fm_encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality, int effort) {
  encode_begin(effort);
  return tavif_encode(rgba, w, h, quality, alpha_quality, &last_out);   // alpha_quality 100 = lossless alpha
}
#ifdef TINY_CPP_TUNING
EXPORT long fm_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                            int effort, double speed) {
  (void)effort;
  encode_begin(3);
  if (!(speed >= 0 && speed <= 1) || quality < 0 || quality > 100) return -1;
  return tavif_encode_tuned(rgba, w, h, quality, alpha_quality, &last_out, speed);
}
#endif

#if defined(TINY_CPP_TUNING) && defined(TINY_STATS)
EXPORT unsigned fm_speed_stage_count(void) { return tiny_speed_stage_count(); }
EXPORT const char *fm_speed_stage_name(unsigned stage) { return tiny_speed_stage_name(stage); }

EXPORT long fm_encode_transition(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                                 int stage, int share) {
  encode_begin(3);
  if ((unsigned)stage >= tiny_speed_stage_count() || share < 0 || share > 256 || quality < 0 || quality > 100) return -1;
  return tavif_encode_transition(rgba, w, h, quality, alpha_quality, &last_out, stage, share);
}
#endif

// fm_grey_mono(1): code grey tiles (R = G = B everywhere) as monochrome AV1 (smaller; the decoder must support 4:0:0 AVIF)
EXPORT void fm_grey_mono(int on) { tiny_grey_mono(on); }
EXPORT uint8_t *fm_result(void) { return last_out; }
EXPORT void fm_release(void) { last_out = 0; top = 0; }
