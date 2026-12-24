// Standalone WASM benchmark driver for Tiny decision and work counters.
// SPDX-License-Identifier: BSD-2-Clause
#include "wasm_runtime.inc"

// Stats / settings build only (bench/LOGGING.md): never in the shipped modules.
//   fm_config_buf(): 1 KB buffer for "key=value,key=value" tiny_param overrides; fm_config() parses it. The overrides are
//                    re-applied before every encode.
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
__attribute__((export_name("fm_config_buf"))) char *fm_config_buf(void) { return cfg_buf; }
__attribute__((export_name("fm_config"))) int fm_config(void) {          // parses cfg_buf (NUL-terminated); returns the number of settings, -1 on error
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
  for (int i = 0; i < ncfg; i++) tiny_param(cfg[i].k, cfg[i].v);
  tiny_stats_reset();
}
__attribute__((export_name("fm_stats"))) int *fm_stats(void) { return tiny_stats(); }
__attribute__((export_name("fm_stats_count"))) int fm_stats_count(void) { return tiny_stats_count(); }
__attribute__((export_name("fm_stats_names"))) const char *fm_stats_names(void) { return tiny_stats_names(); }
__attribute__((export_name("fm_work"))) uint64_t *fm_work(void) { return tiny_work(); }
__attribute__((export_name("fm_work_count"))) int fm_work_count(void) { return tiny_work_count(); }
__attribute__((export_name("fm_work_names"))) const char *fm_work_names(void) { return tiny_work_names(); }

#ifdef TINY_THREE_PRICE
EXPORT long fm_encode_db(const uint8_t *rgba, int w, int h, double db, double alpha_db, int lossless, double speed) {
  return wasm_encode_db(rgba, w, h, db, alpha_db, lossless, speed, stats_apply);
}
#else
EXPORT long fm_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                            double speed) {
  return wasm_encode_tuned(rgba, w, h, quality, alpha_quality, speed, stats_apply);
}
#endif
#ifdef TINY_WIDE_LOSSLESS
EXPORT long fm_encode_lossless(const uint8_t *rgba, int w, int h, double speed, int color) {
  return wasm_encode_lossless(rgba, w, h, speed, color, stats_apply);
}
#endif

// fm_grey_mono(1): code grey tiles (R = G = B everywhere) as monochrome AV1 (smaller; the decoder must support 4:0:0 AVIF)
EXPORT void fm_grey_mono(int on) { tiny_grey_mono(on); }
EXPORT uint8_t *fm_result(void) { return last_out; }
EXPORT void fm_release(void) { last_out = 0; top = 0; }
