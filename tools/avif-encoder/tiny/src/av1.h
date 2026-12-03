#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stdint.h>
long tiny_encode_flat(int w, int h, int qidx, uint8_t **out);
#endif
