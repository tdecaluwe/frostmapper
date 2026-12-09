#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif
typedef struct tiny_settings tiny_settings;
typedef struct { double speed; int stage, share; } tiny_search;

long tiny_encode(int alpha, int quality, uint8_t **out);
uint8_t *tiny_plane(int p);
long tiny_encode_rgba(const uint8_t *rgba, int quality, uint8_t **out);
long tiny_encode_rgba_settings(const uint8_t *rgba, int quality, uint8_t **out,
                               const tiny_settings *settings);
long tiny_encode_settings(int alpha, int quality, uint8_t **out, const tiny_settings *settings);
#ifdef TINY_CPP_TUNING
long tiny_encode_search(int alpha, int quality, uint8_t **out, const tiny_search *search);
long tiny_encode_rgba_search(const uint8_t *rgba, int quality, uint8_t **out,
                             const tiny_search *search);
#endif
int tiny_ident(void);                      // last colour encode used the identity matrix (lossless colour, quality 100)
int tiny_mono(void);                       // last encode was monochrome (alpha frame, or grey colour frame with gmono=1)
void tiny_dump_recon(const char *path);
void tiny_param(const char *name, double v);
void tiny_effort(int e);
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
#if defined(TINY_CPP_TUNING) && defined(TINY_STATS)
unsigned tiny_speed_stage_count(void);
const char *tiny_speed_stage_name(unsigned stage);
long tavif_encode_transition(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                            uint8_t **out, int stage, int share);
#endif
void tavif_free(void);
#ifdef __cplusplus
}
#endif
#endif
