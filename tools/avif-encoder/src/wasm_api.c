// WebAssembly entry points of the lean module: the encoder configuration is fixed (see
// fmavif_default_params); only quality and alpha quality are runtime inputs.
// SPDX-License-Identifier: BSD-2-Clause
#include <stdlib.h>
#include "fmavif.h"

#define EXPORT __attribute__((used, visibility("default")))

static uint8_t *last_out;

EXPORT void *fm_alloc(size_t n) { return malloc(n); }
EXPORT void fm_dealloc(void *p) { free(p); }

// Returns the AVIF size (bytes at fm_result()), < 0 on error. The keep-original decision is made in JS.
EXPORT long fm_encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality) {
  fmavif_params p;
  fmavif_default_params(&p);
  p.quality = quality;
  p.alpha_quality = alpha_quality;
  last_out = NULL;
  return fmavif_encode(rgba, w, h, &p, 0, &last_out);
}
EXPORT uint8_t *fm_result(void) { return last_out; }
EXPORT void fm_release(void) { fmavif_free(); last_out = NULL; }
