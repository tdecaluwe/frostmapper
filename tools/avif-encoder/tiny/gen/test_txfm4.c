// Bit-exactness test: 4-lane v_* inverse transforms (src/txfm4.inc) against the scalar libaom ones (src/txfm1d.inc).
// cc -O2 -I src -o /tmp/test_txfm4 gen/test_txfm4.c && /tmp/test_txfm4
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include "txfm_shim.h"
#include "txfm1d.inc"
#include "txfm4.inc"
static const int8_t range[20] = {30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30};
typedef void (*F)(const int32_t *, int32_t *, int8_t, const int8_t *);
typedef void (*VF)(const v4i *, v4i *);
int main(void) {
  struct { const char *n; F ref; VF v; int sz; int k; } t[] = {
    {"idct4", av1_idct4, v_idct4, 4, 4}, {"idct8", av1_idct8, v_idct8, 8, 8}, {"idct16", av1_idct16, v_idct16, 16, 16},
    {"idct32", av1_idct32, v_idct32, 32, 32}, {"iadst8", av1_iadst8, v_iadst8, 8, 8}, {"iadst16", av1_iadst16, v_iadst16, 16, 16}};
  srand(7);
  int total = 0;
  for (int k = 0; k < 6; k++) {
    int bad = 0;
    for (int it = 0; it < 200000; it++) {
      int mode = it % 4;      // small / 16-bit / extreme / sparse
      v4i in[32], out[32];
      int32_t a[4][32], b[4][32];
      for (int l = 0; l < 4; l++)
        for (int i = 0; i < t[k].sz; i++) {
          int v;
          if (mode == 0) v = rand() % 2001 - 1000;
          else if (mode == 1) v = rand() % 65536 - 32768;
          else if (mode == 2) v = (rand() & 1) ? 32767 : -32768;
          else v = (rand() % 5 == 0) ? rand() % 65536 - 32768 : 0;
          if (i >= t[k].k) v = 0;
          a[l][i] = v; in[i][l] = v;
        }
      t[k].v(in, out);
      for (int l = 0; l < 4; l++) {
        t[k].ref(a[l], b[l], 12, range);
        for (int i = 0; i < t[k].sz; i++) if (b[l][i] != out[i][l]) { bad++; break; }
      }
    }
    printf("%s: %d mismatches\n", t[k].n, bad);
    total += bad;
  }
  return total != 0;
}
