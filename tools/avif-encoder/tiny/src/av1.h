#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif
long tiny_encode(int alpha, int quality, uint8_t **out);
uint8_t *tiny_plane(int p);
long tiny_encode_rgba(const uint8_t *rgba, int quality, uint8_t **out);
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
void tavif_free(void);
#ifdef __cplusplus
}
#endif
#endif
