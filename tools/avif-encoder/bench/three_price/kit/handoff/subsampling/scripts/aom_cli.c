// Native benchmark CLI: fmavif-cli [key=value ...] in.rgba WxH out.avif [in WxH out ...]
// Prints "<out> <bytes> <ms>" per file (ms = encode time only).
// SPDX-License-Identifier: BSD-2-Clause
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "fmavif.h"

static double now_ms(void) {
  struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
  fmavif_params p; fmavif_default_params(&p);
  int i = 1;
  for (; i < argc && strchr(argv[i], '='); i++) {
    char k[64]; int v;
    if (!strncmp(argv[i], "ctl=", 4)) { int id; if (sscanf(argv[i] + 4, "%d:%d", &id, &v) != 2 || p.nctl >= 32) return 2; p.ctl[p.nctl++] = id; p.ctl[p.nctl++] = v; continue; }
    if (sscanf(argv[i], "%63[^=]=%d", k, &v) != 2) return 2;
#define F(name) if (!strcmp(k, #name)) { p.name = v; continue; }
    F(quality) F(alpha_quality) F(speed) F(matrix) F(subsample) F(tune_screen) F(intrabc)
    F(palette) F(sharpness) F(deltaq_mode) F(chroma_deltaq) F(aq_mode) F(tune) F(cdef)
    F(keep_ratio)
    fprintf(stderr, "unknown option %s\n", k); return 2;
  }
  for (; i + 2 < argc; i += 3) {
    int w, h; if (sscanf(argv[i + 1], "%dx%d", &w, &h) != 2) return 2;
    FILE *f = fopen(argv[i], "rb"); if (!f) { perror(argv[i]); return 1; }
    uint8_t *rgba = malloc((size_t)w * h * 4);
    if (fread(rgba, 4, (size_t)w * h, f) != (size_t)w * h) return 1;
    fclose(f);
    uint8_t *out; double t0 = now_ms();
    long n = fmavif_encode(rgba, w, h, &p, 0, &out);
    double t1 = now_ms();
    if (n < 0) { fprintf(stderr, "encode failed: %s\n", argv[i]); return 1; }
    FILE *o = fopen(argv[i + 2], "wb"); fwrite(out, 1, n, o); fclose(o);
    printf("%s %ld %.2f\n", argv[i + 2], n, t1 - t0);
    free(rgba);
  }
  return 0;
}
