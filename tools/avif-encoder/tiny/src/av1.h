#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>
long tiny_encode_rgba(const uint8_t *rgba, int quality, uint8_t **out);
void tiny_dump_recon(const char *path);
void tiny_param(const char *name, double v);
#endif
