#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "av1/common/av1_inv_txfm1d.h"
void t_idct4(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_idct8(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_idct16(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_idct32(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iadst4(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iadst8(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iadst16(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iidentity4(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iidentity8(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iidentity16(const int32_t*,int32_t*,int8_t,const int8_t*);
void t_iidentity32(const int32_t*,int32_t*,int8_t,const int8_t*);
typedef void (*F)(const int32_t *, int32_t *, int8_t, const int8_t *);
int main(void) {
  struct { const char *n; F mine, ref; int sz; } t[] = {
    {"idct4", t_idct4, av1_idct4, 4}, {"idct8", t_idct8, av1_idct8, 8}, {"idct16", t_idct16, av1_idct16, 16},
    {"idct32", t_idct32, av1_idct32, 32}, {"iadst4", t_iadst4, av1_iadst4, 4}, {"iadst8", t_iadst8, av1_iadst8, 8},
    {"iadst16", t_iadst16, av1_iadst16, 16}, {"iid4", t_iidentity4, av1_iidentity4_c, 4},
    {"iid8", t_iidentity8, av1_iidentity8_c, 8}, {"iid16", t_iidentity16, av1_iidentity16_c, 16},
    {"iid32", t_iidentity32, av1_iidentity32_c, 32}};
  int8_t range[20]; memset(range, 30, sizeof range);
  srand(1);
  for (int k = 0; k < 11; k++) {
    int bad = 0;
    for (int it = 0; it < 20000; it++) {
      int32_t in[32], a[32], b[32];
      for (int i = 0; i < t[k].sz; i++) in[i] = (rand() % 8001) - 4000 + (it % 3 ? 0 : (rand() % 60001) - 30000);
      t[k].mine(in, a, 12, range); t[k].ref(in, b, 12, range);
      if (memcmp(a, b, 4 * t[k].sz)) bad++;
    }
    printf("%s: %d mismatches\n", t[k].n, bad);
  }
  return 0;
}
