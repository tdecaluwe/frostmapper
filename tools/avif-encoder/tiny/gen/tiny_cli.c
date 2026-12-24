// Dev CLI: tiny_cli in.rgba quality out.obu [recon.yuv]   (RGBA; opaque, BT.601 full-range 4:4:4)
//   build: c++ -O2 -DTINY_DEV -I tiny/src tiny/gen/tiny_cli.c tiny/src/av1.c tiny/src/tavif.c -lm -o tiny_cli
//   env TINY_SIZE=WIDTHxHEIGHT (default 256x256)
//   env TINY_SPEED=0..1: use the continuous speed policy
//   env TINY="key=val,..."  tiny_param overrides (fresh process per encode: nothing leaks between configs)
//   env TINY_AVIF=1 (or =alpha quality 2..100): write a complete AVIF file (alpha item if any) instead of OBUs
//   env TINY_STATS=1: one JSON line on stderr: {"ms": encode ms, "names": [...], "colour": [...], "alpha": [...],
//                     "cpu_ms": encode CPU ms, "work_names": [...], "work": [...]}   (work counters: av1_head.inc)
//   env TINY_CG=1: callgrind measurement (bench/logcost.py; run under valgrind --tool=callgrind --collect-atstart=no):
//                  one untimed warm-up encode of a flat tile first (one-time table set-up), then collects only the real encode
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "../src/output.hpp"
#include "../../bench/quality_scale.h"
void tiny_print_gains(void);
int *tiny_stats(void); int tiny_stats_count(void); const char *tiny_stats_names(void); void tiny_stats_reset(void);
uint64_t *tiny_work(void); int tiny_work_count(void); const char *tiny_work_names(void);
#ifdef TINY_CG
#include <valgrind/callgrind.h>
#define CG_TOGGLE() CALLGRIND_TOGGLE_COLLECT
#else
#define CG_TOGGLE() ((void)0)
#endif
static void json_names(const char *c) { for (; *c; c++) { if (*c == ',') fputs(c[1] ? "\", \"" : "", stderr); else fputc(*c, stderr); } }
typedef struct { const uint8_t *rgba; int width; } Pixels;
static void read_pixels(void *context, int x, int y, int w, int h, uint8_t *rgba, int stride) {
  const Pixels *p = (const Pixels *)context;
  for (int r = 0; r < h; ++r) memcpy(rgba + (size_t)r * stride, p->rgba + ((size_t)(y + r) * p->width + x) * 4, (size_t)w * 4);
}
int main(int argc, char **argv) {
  if (argc < 4) return 1;
  int width = 256, height = 256;
  const char *size = getenv("TINY_SIZE");
  if (size && (sscanf(size, "%dx%d", &width, &height) != 2 || !tavif_size_supported(width, height))) { fprintf(stderr, "unsupported size %s\n", size); return 1; }
  const size_t input_bytes = (size_t)width * height * 4;
  uint8_t *rgba = (uint8_t *)malloc(input_bytes);
  FILE *f = fopen(argv[1], "rb"); if (!f || fread(rgba, 1, input_bytes, f) != input_bytes) return 2; fclose(f);
  const char *speed_text = getenv("TINY_SPEED");
  double speed = 49.0 / 99;
  if (speed_text) {
    char *end;
    speed = strtod(speed_text, &end);
    if (end == speed_text || *end || !(speed >= 0 && speed <= 1)) return 1;
  }
  tiny_reset_search();
  { const char *e = getenv("TINY"); if (e) { char b[1024]; strncpy(b, e, 1023); b[1023] = 0; for (char *t = strtok(b, ","); t; t = strtok(0, ",")) { char *eq = strchr(t, '='); if (eq) { *eq = 0; tiny_param(t, atof(eq + 1)); } } } }
  const Pixels pixels = {rgba, width};
  const tiny_source source = {width, height, read_pixels, (void *)&pixels};
  uint8_t *out = nullptr; long n;
  tiny_frame frame = {};
  const char *avif = getenv("TINY_AVIF");
  struct timespec t0, t1, c0, c1;
  int cg = getenv("TINY_CG") != 0;
  if (cg) { uint8_t *w = (uint8_t *)malloc(256 * 256 * 4), *o; memset(w, 128, 256 * 256 * 4); for (int i = 3; i < 256 * 256 * 4; i += 4) w[i] = 255; tavif_encode_tuned(w, 256, 256, quality_of(50), quality_of(100), &o, speed); free(w); }
  tiny_stats_reset();
  if (cg) CG_TOGGLE();
  clock_gettime(CLOCK_MONOTONIC, &t0); clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c0);
  const int quality = atoi(argv[2]);
  if (avif) {
    const int aq = atoi(avif);
    n = tavif_encode_tuned(rgba, width, height, quality_of(quality), quality_of(aq > 1 ? aq : 100), &out, speed);
  } else if (!tiny_output_begin(tiny_output_limit(width, height, quality >= 100 ? TINY_OUTPUT_LOSSLESS : TINY_OUTPUT_LOSSY, 0))) {
    return 3;
  } else if (getenv("TINY_ALPHA")) {
    const int aq = atoi(getenv("TINY_ALPHA"));
    n = tiny_encode_alpha(&source, quality_of(aq > 1 ? aq : 100), &frame, &speed, NULL);
  } else {
    n = tiny_encode_rgba_search(&source, 0, 0, quality_of(quality), &frame, &speed, 0, 0);
  }
  if (!avif && n > 0) { const tiny_frame *const frames[1] = {&frame}; size_t size; out = tiny_output_finish(NULL, 0, frames, 1, &size); n = (long)size; }
  clock_gettime(CLOCK_MONOTONIC, &t1); clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c1);
  if (cg) CG_TOGGLE();
  if (n <= 0) return 3;
  f = fopen(argv[3], "wb"); if (!avif) fwrite("\x12\x00", 1, 2, f); fwrite(out, 1, n, f); fclose(f);
  if (argc > 4) tiny_dump_recon(argv[4]);
  if (getenv("TINY_GAINS")) tiny_print_gains();
  if (getenv("TINY_STATS")) {
    int k = tiny_stats_count(), *s = tiny_stats();
    fprintf(stderr, "{\"ms\": %.4f, \"names\": [\"", (t1.tv_sec - t0.tv_sec) * 1e3 + (t1.tv_nsec - t0.tv_nsec) * 1e-6);
    for (const char *c = tiny_stats_names(); *c; c++) { if (*c == ',') fputs(c[1] ? "\", \"" : "", stderr); else fputc(*c, stderr); }
    fputs("\"]", stderr);
    for (int fr = 0; fr < 2; fr++) { fprintf(stderr, ", \"%s\": [", fr ? "alpha" : "colour"); for (int i = 0; i < k; i++) fprintf(stderr, "%s%d", i ? ", " : "", s[fr * k + i]); fputc(']', stderr); }
    fprintf(stderr, ", \"cpu_ms\": %.4f", (c1.tv_sec - c0.tv_sec) * 1e3 + (c1.tv_nsec - c0.tv_nsec) * 1e-6);
    fputs(", \"work_names\": [\"", stderr); json_names(tiny_work_names()); fputs("\"], \"work\": [", stderr);
    { const uint64_t *w = tiny_work(); for (int i = 0; i < tiny_work_count(); i++) fprintf(stderr, "%s%llu", i ? ", " : "", (unsigned long long)w[i]); }
    fputc(']', stderr);
    fputs("}\n", stderr);
  }
  printf("%ld bytes\n", n);
  return 0;
}
