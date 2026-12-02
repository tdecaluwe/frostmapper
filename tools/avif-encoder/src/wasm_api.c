// WebAssembly entry points. Options are passed as an int32 array in the
// order of OPTION_NAMES in fmavif.js (keep both in sync).
// SPDX-License-Identifier: BSD-2-Clause
#include <stdlib.h>
#include "fmavif.h"

#define EXPORT __attribute__((used, visibility("default")))

static uint8_t *last_out;

EXPORT void *fm_alloc(size_t n) { return malloc(n); }
EXPORT void fm_dealloc(void *p) { free(p); }

EXPORT long fm_encode(const uint8_t *rgba, int w, int h, const int *o, int n, long original) {
  fmavif_params p; fmavif_default_params(&p);
  int *f[] = {&p.quality, &p.alpha_quality, &p.speed, &p.matrix, &p.subsample, &p.tune_screen,
              &p.intrabc, &p.palette, &p.sharpness, &p.deltaq_mode, &p.chroma_deltaq, &p.aq_mode,
              &p.tune, &p.cdef, &p.qm, &p.keep_ratio};
  for (int i = 0; i < n && i < (int)(sizeof f / sizeof *f); i++) *f[i] = o[i];
  last_out = NULL;
  return fmavif_encode(rgba, w, h, &p, original, &last_out);
}
EXPORT uint8_t *fm_result(void) { return last_out; }
EXPORT void fm_release(void) { fmavif_free(); last_out = NULL; }
