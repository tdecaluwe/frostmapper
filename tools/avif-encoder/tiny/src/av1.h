#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>

#ifndef TINY_NO_WIDE_LOSSLESS
#define TINY_WIDE_LOSSLESS 1
#endif

#ifdef __cplusplus
extern "C" {
#endif
uint8_t *tiny_plane(int p);
int tiny_share_alpha_budget(double speed);
long tiny_encode_search(int alpha, int quality, uint8_t **out, const double *speed,
                        double *frame_work);
long tiny_encode_rgba_search(const uint8_t *rgba, int quality, uint8_t **out,
                             const double *speed, int color_filter_adjustment, double alpha_work,
                             const uint8_t *rgba_alpha);
int tiny_ident(void);                      // last colour encode used the identity matrix (lossless colour, quality 100)
int tiny_mono(void);                       // last encode was monochrome (alpha frame, or grey colour frame with gmono=1)
void tiny_dump_recon(const char *path);
void tiny_param(const char *name, double v);
void tiny_reset_search(void);
void tiny_grey_mono(int on);

int *tiny_stats(void);
int tiny_stats_count(void);
const char *tiny_stats_names(void);
void tiny_stats_reset(void);
uint64_t *tiny_work(void);
int tiny_work_count(void);
const char *tiny_work_names(void);
void tiny_print_gains(void);

long tavif_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                       uint8_t **out, double speed);
#ifdef TINY_WIDE_LOSSLESS
enum tiny_lossless_color {
  TINY_LOSSLESS_AUTO,
  TINY_LOSSLESS_GBR8,
  TINY_LOSSLESS_YCGCO_RE10,
  TINY_LOSSLESS_GBR10,
};
int tiny_choose_lossless_color(const uint8_t *rgba);
void tiny_enable_lossless_search(int enabled);
long tiny_encode_wide_lossless(const uint8_t *rgba, int alpha, int color, uint8_t **out, const double *speed);
long tavif_encode_lossless(const uint8_t *rgba, int w, int h, uint8_t **out, double speed, int color);
#endif
void tavif_free(void);
#ifdef __cplusplus
}
#endif
#endif
