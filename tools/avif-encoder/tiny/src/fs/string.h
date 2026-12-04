#pragma once
#include <stddef.h>
void *memcpy(void *, const void *, size_t); void *memmove(void *, const void *, size_t); void *memset(void *, int, size_t);
int strcmp(const char *, const char *);
static inline char *strchr(const char *s, int c) { for (; *s; s++) if (*s == c) return (char *)s; return 0; }
