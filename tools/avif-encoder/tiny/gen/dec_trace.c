// Decodes a Section-5 OBU file with libaom (built with CONFIG_ACCOUNTING) and prints the symbol trace.
// Usage: dec_trace in.obu [out.yuv]
#include <stdio.h>
#include <stdlib.h>
#include "aom/aom_decoder.h"
#include "aom/aomdx.h"
#include "av1/decoder/accounting.h"
int main(int argc, char **argv) {
  FILE *f = fopen(argv[1], "rb"); fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
  uint8_t *buf = malloc(n); if (fread(buf, 1, n, f) != (size_t)n) return 2; fclose(f);
  aom_codec_ctx_t dec; aom_codec_dec_cfg_t cfg = {0}; cfg.allow_lowbitdepth = 1;
  if (aom_codec_dec_init(&dec, aom_codec_av1_dx(), &cfg, 0)) { puts("init failed"); return 1; }
  int r = aom_codec_decode(&dec, buf, n, NULL);
  printf("decode: %d %s\n", r, r ? aom_codec_error_detail(&dec) ? aom_codec_error_detail(&dec) : aom_codec_error(&dec) : "ok");
  Accounting *acc = NULL;
  aom_codec_control(&dec, AV1_GET_ACCOUNTING, &acc);
  if (acc) {
    AccountingSymbols *s = &acc->syms;
    printf("symbols: %d\n", s->num_syms);
    for (int i = 0; i < s->num_syms; i++)
      printf("%d %s ctx=(%d,%d) bits=%.2f\n", i, s->dictionary.strs[s->syms[i].id], s->syms[i].context.x, s->syms[i].context.y, s->syms[i].bits / 8.0);
  }
  if (argc > 2 && !r) {
    aom_codec_iter_t it = NULL; aom_image_t *img = aom_codec_get_frame(&dec, &it);
    if (img) { FILE *o = fopen(argv[2], "wb"); for (int p = 0; p < 3; p++) for (int y = 0; y < (int)img->d_h; y++) fwrite(img->planes[p] + y * img->stride[p], 1, img->d_w, o); fclose(o); }
  }
  return 0;
}
