// Range-coder self test against libaom's decoder.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../src/av1.c"
#undef assert
#include "aom_dsp/entdec.h"
int main(void) {
  srand(7);
  for (int trial = 0; trial < 200; trial++) {
    int N = 1 + rand() % 3000;
    int nsyms[3000], val[3000]; cdf_t cdfs[3000][18];
    if (!tiny_output_begin(1 << 16)) return 1;
    rc_t rc; rc_init(&rc);
    for (int i = 0; i < N; i++) {
      int n = 2 + rand() % 15; nsyms[i] = n;
      // random monotone icdf
      int pts[17]; for (int j = 0; j < n - 1; j++) pts[j] = 1 + rand() % 32766;
      for (int a = 0; a < n - 1; a++) for (int b = a + 1; b < n - 1; b++) if (pts[b] > pts[a]) { int t = pts[a]; pts[a] = pts[b]; pts[b] = t; }
      for (int j = 0; j < n - 1; j++) cdfs[i][j] = pts[j] == (j ? pts[j - 1] : 32768) ? pts[j] - 1 : pts[j];
      for (int j = 1; j < n - 1; j++) if (cdfs[i][j] >= cdfs[i][j - 1]) cdfs[i][j] = cdfs[i][j - 1] - 1;
      cdfs[i][n - 1] = 0; cdfs[i][n] = 0;
      int ok = 1; for (int j = 0; j < n - 1; j++) if (cdfs[i][j] <= 0 || (j && cdfs[i][j] >= cdfs[i][j - 1])) ok = 0;
      if (!ok) { nsyms[i] = 2; cdfs[i][0] = 16384; cdfs[i][1] = 0; }
      val[i] = rand() % nsyms[i];
      rc_sym(&rc, val[i], cdfs[i], nsyms[i]);
    }
    rc_finish(&rc);
    tiny_frame frame = {};
    frame.data = rc;
    const tiny_frame *const frames[1] = {&frame};
    size_t n;
    uint8_t *out = tiny_output_finish(NULL, 0, frames, 1, &n);
    od_ec_dec dec; od_ec_dec_init(&dec, out, (uint32_t)n);
    for (int i = 0; i < N; i++) {
      int s = od_ec_decode_cdf_q15(&dec, cdfs[i], nsyms[i]);
      if (s != val[i]) { printf("trial %d mismatch at symbol %d of %d (bytes %zu)\n", trial, i, N, n); return 1; }
    }
    free(out);
  }
  puts("range coder OK");
  return 0;
}
