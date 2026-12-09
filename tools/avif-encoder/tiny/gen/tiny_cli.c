// Dev CLI: tiny_cli in.rgba quality out.obu [recon.yuv]   (256x256 RGBA; opaque, BT.601 full-range 4:4:4)
//   build: cc -O2 -DTINY_DEV -I tiny/src tiny/gen/tiny_cli.c tiny/src/av1.c tiny/src/tavif.c -lm -o tiny_cli
//   env TINY_SPEED=0..1 (C++ AVIF build): use the continuous speed policy
//   env TINY="effort=N,key=val,..."  tiny_param overrides (fresh process per encode: nothing leaks between configs)
//   env TINY_AVIF=1 (or =alpha quality 2..100): write a complete AVIF file (tavif_encode, alpha item if any) instead of OBUs
//   env TINY_STATS=1: one JSON line on stderr: {"ms": encode ms, "names": [...], "colour": [...], "alpha": [...],
//                     "cpu_ms": encode CPU ms, "work_names": [...], "work": [...]}   (work counters: av1_head.inc)
//   env TINY_CG=1: callgrind measurement (bench/logcost.py; run under valgrind --tool=callgrind --collect-atstart=no):
//                  one untimed warm-up encode of a flat tile first (one-time table set-up), then collects only the real encode
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "../src/av1.h"
void tiny_print_gains(void);
long tavif_encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality, uint8_t **out);
int *tiny_stats(void); int tiny_stats_count(void); const char *tiny_stats_names(void); void tiny_stats_reset(void);
uint64_t *tiny_work(void); int tiny_work_count(void); const char *tiny_work_names(void);
#ifdef TINY_CG
#include <valgrind/callgrind.h>
#define CG_TOGGLE() CALLGRIND_TOGGLE_COLLECT
#else
#define CG_TOGGLE() ((void)0)
#endif
static void json_names(const char *c) { for (; *c; c++) { if (*c == ',') fputs(c[1] ? "\", \"" : "", stderr); else fputc(*c, stderr); } }
int main(int argc, char **argv) {
  if (argc < 4) return 1;
  uint8_t *rgba = malloc(256 * 256 * 4);
  FILE *f = fopen(argv[1], "rb"); if (!f || fread(rgba, 1, 256 * 256 * 4, f) != 256 * 256 * 4) return 2; fclose(f);
#ifdef TINY_CPP_TUNING
  const char *speed_text = getenv("TINY_SPEED");
  double speed = 0;
  if (speed_text) {
    char *end;
    speed = strtod(speed_text, &end);
    if (end == speed_text || *end || !(speed >= 0 && speed <= 1) || !getenv("TINY_AVIF")) return 1;
    tiny_reset_search();
  }
#endif
  { const char *e = getenv("TINY"); if (e) { char b[1024]; strncpy(b, e, 1023); b[1023] = 0; for (char *t = strtok(b, ","); t; t = strtok(0, ",")) { char *eq = strchr(t, '='); if (eq) { *eq = 0; tiny_param(t, atof(eq + 1)); } } } }
  uint8_t *out; long n;
  const char *avif = getenv("TINY_AVIF");
  struct timespec t0, t1, c0, c1;
  int cg = getenv("TINY_CG") != 0;
  if (cg) { uint8_t *w = malloc(256 * 256 * 4), *o; memset(w, 128, 256 * 256 * 4); for (int i = 3; i < 256 * 256 * 4; i += 4) w[i] = 255; tavif_encode(w, 256, 256, 50, 100, &o); free(w); }
  tiny_stats_reset();
  if (cg) CG_TOGGLE();
  clock_gettime(CLOCK_MONOTONIC, &t0); clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c0);
#ifdef TINY_CPP_TUNING
  if (speed_text) { int aq = atoi(avif); n = tavif_encode_tuned(rgba, 256, 256, atoi(argv[2]), aq > 1 ? aq : 100, &out, speed); }
  else
#endif
  if (avif) { int aq = atoi(avif); n = tavif_encode(rgba, 256, 256, atoi(argv[2]), aq > 1 ? aq : 100, &out); }
  else if (getenv("TINY_ALPHA")) { uint8_t *pl = tiny_plane(0); for (int i = 0; i < 256 * 256; i++) pl[i] = rgba[4 * i + 3]; int aq = atoi(getenv("TINY_ALPHA")); n = tiny_encode(1, aq > 1 ? aq : 100, &out); }   // TINY_ALPHA=1: lossless, 2..100: alpha quality
  else n = tiny_encode_rgba(rgba, atoi(argv[2]), &out);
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
