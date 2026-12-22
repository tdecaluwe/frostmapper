#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif
typedef struct tiny_settings tiny_settings;

long tiny_encode(int alpha, int quality, uint8_t **out);
uint8_t *tiny_plane(int p);
long tiny_encode_rgba(const uint8_t *rgba, int quality, uint8_t **out);
long tiny_encode_rgba_settings(const uint8_t *rgba, int quality, uint8_t **out,
                               const tiny_settings *settings);
long tiny_encode_settings(int alpha, int quality, uint8_t **out, const tiny_settings *settings);
#ifdef TINY_CPP_TUNING
int tiny_share_alpha_budget(double speed);
long tiny_encode_search(int alpha, int quality, uint8_t **out, const double *speed,
                        double *frame_work);
long tiny_encode_rgba_search(const uint8_t *rgba, int quality, uint8_t **out,
                             const double *speed, int color_filter_adjustment, double alpha_work,
                             const uint8_t *rgba_alpha, unsigned hidden_tail);
#endif
int tiny_ident(void);                      // last colour encode used the identity matrix (lossless colour, quality 100)
int tiny_mono(void);                       // last encode was monochrome (alpha frame, or grey colour frame with gmono=1)
void tiny_dump_recon(const char *path);
void tiny_param(const char *name, double v);
#ifdef TINY_CPP_TUNING
void tiny_reset_search(void);
#else
void tiny_effort(int e);
#endif
void tiny_grey_mono(int on);
long tiny_encode_planes(int quality, uint8_t **out);

int *tiny_stats(void);
int tiny_stats_count(void);
const char *tiny_stats_names(void);
void tiny_stats_reset(void);
uint64_t *tiny_work(void);
int tiny_work_count(void);
const char *tiny_work_names(void);
void tiny_print_gains(void);

long tavif_encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality, uint8_t **out);
#ifdef TINY_CPP_TUNING
long tavif_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                       uint8_t **out, double speed);
#endif
void tavif_free(void);
#ifdef __cplusplus
}
#endif
#endif
