#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>
long tiny_encode(int alpha, int quality, uint8_t **out);
uint8_t *tiny_plane(int p);
long tiny_encode_rgba(const uint8_t *rgba, int quality, uint8_t **out);
int tiny_ident(void);                      // last colour encode used the identity matrix (lossless colour, quality 100)
int tiny_mono(void);                       // last encode was monochrome (alpha frame, or grey colour frame with gmono=1)
void tiny_dump_recon(const char *path);
void tiny_param(const char *name, double v);
#endif
