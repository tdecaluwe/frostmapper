// svtdrv ASM LP LIST PRESETS CRFS REPS OUTDIR [key=value ...]   LIST: "id path.yuv WxH" (4:2:0, 8 bit). Encodes as avifenc does: one handle per picture, still-picture mode.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "EbSvtAv1Enc.h"
static double cpu(void) { struct timespec t; clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &t); return t.tv_sec * 1e3 + t.tv_nsec * 1e-6; }
#define CHECK(x) do { if ((x) != EB_ErrorNone) { fprintf(stderr, "failed: %s\n", #x); exit(3); } } while (0)
int main(int argc, char **argv) {
  FILE *list = fopen(argv[3], "r"); char id[256], path[1024]; int w, h; const int reps = atoi(argv[6]);
  while (fscanf(list, "%255s %1023s %dx%d", id, path, &w, &h) == 4) {
    const size_t n = (size_t)w * h * 3 / 2; unsigned char *yuv = malloc(n); FILE *f = fopen(path, "rb"); if (!f || fread(yuv, 1, n, f) != n) return 2; fclose(f);
    for (char *p = argv[4]; *p;) { const int preset = strtol(p, &p, 10); if (*p) ++p;
      for (char *q = argv[5]; *q;) { char crf[16]; int k = 0; while (*q && *q != ',') crf[k++] = *q++; crf[k] = 0; if (*q) ++q;
        double best = 1e30; size_t bytes = 0;
        for (int r = 0; r < reps; ++r) {
          const double t0 = cpu();
          EbComponentType *e = NULL; EbSvtAv1EncConfiguration c; memset(&c, 0, sizeof c);
          CHECK(svt_av1_enc_init_handle(&e, &c));
          c.source_width = w; c.source_height = h; c.enc_mode = preset; c.encoder_color_format = EB_YUV420; c.encoder_bit_depth = 8; c.force_key_frames = 1; c.color_range = EB_CR_FULL_RANGE; c.matrix_coefficients = 6;
          c.tune = 1; c.film_grain_denoise_strength = 0; c.avif = 1; c.level_of_parallelism = atoi(argv[2]);
          CHECK(svt_av1_enc_parse_parameter(&c, "crf", crf)); CHECK(svt_av1_enc_parse_parameter(&c, "asm", argv[1]));
          for (int i = 8; i < argc; ++i) { char s[128]; strcpy(s, argv[i]); char *v = strchr(s, '='); *v++ = 0; CHECK(svt_av1_enc_parse_parameter(&c, s, v)); }
          CHECK(svt_av1_enc_set_parameter(e, &c)); CHECK(svt_av1_enc_init(e));
          EbSvtIOFormat io; memset(&io, 0, sizeof io); io.luma = yuv; io.cb = yuv + (size_t)w * h; io.cr = io.cb + (size_t)w * h / 4; io.y_stride = w; io.cb_stride = io.cr_stride = w / 2;
          EbBufferHeaderType in; memset(&in, 0, sizeof in); in.size = sizeof in; in.p_buffer = (uint8_t *)&io; in.n_filled_len = n; in.pic_type = EB_AV1_KEY_PICTURE;
          CHECK(svt_av1_enc_send_picture(e, &in));
          EbBufferHeaderType eos; memset(&eos, 0, sizeof eos); eos.flags = EB_BUFFERFLAG_EOS; CHECK(svt_av1_enc_send_picture(e, &eos));
          char name[1400]; snprintf(name, sizeof name, "%s/%s_%s_%d.obu", argv[7], id, crf, preset); FILE *o = r ? NULL : fopen(name, "wb");
          for (int end = 0; !end;) {
            EbBufferHeaderType *out = NULL; const EbErrorType x = svt_av1_enc_get_packet(e, &out, 1); if (x != EB_ErrorNone && x != EB_NoErrorEmptyQueue) return 4;
            if (!out) break;
            if (o && out->n_filled_len) { fwrite(out->p_buffer, 1, out->n_filled_len, o); bytes += out->n_filled_len; }
            end = out->flags & EB_BUFFERFLAG_EOS; svt_av1_enc_release_out_buffer(&out);
          }
          if (o) fclose(o);
          svt_av1_enc_deinit(e); svt_av1_enc_deinit_handle(e);
          const double t = cpu() - t0; if (t < best) best = t;
        }
        printf("{\"id\":\"%s\",\"s\":%d,\"q\":%s,\"ms\":%.3f,\"bytes\":%zu}\n", id, preset, crf, best, bytes); fflush(stdout);
      }
    }
    free(yuv);
  }
  return 0;
}
