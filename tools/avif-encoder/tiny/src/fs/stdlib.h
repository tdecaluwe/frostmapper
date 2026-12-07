#pragma once
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif
void *malloc(size_t); void free(void *); void *calloc(size_t, size_t); void *realloc(void *, size_t);
#ifdef __cplusplus
}
#endif
static inline int abs(int v) { return v < 0 ? -v : v; }
