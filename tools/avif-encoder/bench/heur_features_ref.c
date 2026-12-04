// Dev-only C reference of bench/heur_features.py (HEURISTICS.md): the per-tile features of the learned photo-mode rules,
// computed on the planes tiny_encode codes (E.src[0..2], 256x256 4:4:4) and the source alpha. This is the code an encoder
// change would paste into tiny_encode (the colour hash pass is the one it already makes). Not part of any build.
// Test: bench/test_heur_features.py (bit-exact against the Python on the benchmark set).
//   cc -O2 -o hf heur_features_ref.c && ./hf tile1.rgba tile2.rgba ...   -> one line of integers per tile (HF_NAMES order)
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef FW
#define FW 256
#define FH 256
#endif
// heur_features begin  (heur_codegen.py copies this part into tiny/src/heur_rule.inc)
enum { HF_ncol, HF_nluma, HF_st0, HF_st1, HF_st4, HF_st16, HF_st48, HF_cdev, HF_ngrey, HF_edge, HF_transp, HF_partial,
       HF_top1, HF_top8, HF_ytop1, HF_bflat, HF_bsmooth, HF_bhard, HF_N };

// f[HF_N]: features of planes y/cb/cr and alpha (alpha may be NULL = opaque).
static void heur_features(const uint8_t y[FH][FW], const uint8_t cb[FH][FW], const uint8_t cr[FH][FW], const uint8_t *alpha, long f[HF_N]) {
  static uint16_t cnt[1 << 17];   // pixel count per colour-hash bucket; saturates at 65535, which only a one-colour tile reaches
  static uint32_t yh[256];
  memset(cnt, 0, sizeof cnt); memset(yh, 0, sizeof yh); memset(f, 0, HF_N * sizeof *f);
  long top1 = 0;
  for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
    int Y = y[r][c], U = cb[r][c], V = cr[r][c];
    unsigned h = ((unsigned)Y * 0x9E3779B1u ^ (unsigned)U * 0x85EBCA6Bu ^ (unsigned)V * 0xC2B2AE35u) >> 15;
    if (!cnt[h]) f[HF_ncol]++;
    if (cnt[h] < 65535) cnt[h]++;
    if (cnt[h] > top1) top1 = cnt[h];
    yh[Y]++;
    f[HF_cdev] += abs(U - 128) + abs(V - 128);
    f[HF_ngrey] += U == 128 && V == 128;
    int dh = c + 1 < FW ? abs(y[r][c + 1] - Y) : -1, dv = r + 1 < FH ? abs(y[r + 1][c] - Y) : -1;
    for (int k = 0; k < 2; k++) {
      int d = k ? dv : dh;
      if (d < 0) continue;
      f[d == 0 ? HF_st0 : d <= 3 ? HF_st1 : d <= 15 ? HF_st4 : d <= 47 ? HF_st16 : HF_st48]++;
    }
    f[HF_edge] += (dh < 0 ? 0 : dh) + (dv < 0 ? 0 : dv) >= 48;
    if (alpha) { int a = alpha[r * FW + c]; f[HF_transp] += a == 0; f[HF_partial] += a > 0 && a < 255; }
  }
  f[HF_top1] = top1;
  // 8 largest buckets (insertion into a sorted 8-array; only non-empty buckets)
  long best[8] = {0};
  for (int i = 0; i < 1 << 17; i++) {
    long v = cnt[i]; if (v <= best[7]) continue;
    int j = 7; while (j > 0 && best[j - 1] < v) { best[j] = best[j - 1]; j--; } best[j] = v;
  }
  for (int i = 0; i < 8; i++) f[HF_top8] += best[i];
  if (f[HF_ncol] == 1) f[HF_top1] = f[HF_top8] = FW * FH;   // the one saturated bucket
  for (int i = 0; i < 256; i++) { f[HF_nluma] += yh[i] > 0; if (yh[i] > f[HF_ytop1]) f[HF_ytop1] = yh[i]; }
  for (int by = 0; by < FH; by += 16) for (int bx = 0; bx < FW; bx += 16) {
    int mn = 255, mx = 0, same = 1, u0 = cb[by][bx], v0 = cr[by][bx];
    for (int r = by; r < by + 16; r++) for (int c = bx; c < bx + 16; c++) {
      int Y = y[r][c]; mn = Y < mn ? Y : mn; mx = Y > mx ? Y : mx; same &= cb[r][c] == u0 && cr[r][c] == v0;
    }
    int rg = mx - mn;
    f[HF_bflat] += rg == 0 && same; f[HF_bsmooth] += rg >= 1 && rg <= 4; f[HF_bhard] += rg >= 96;
  }
}

// heur_features end
static const char *HF_NAMES = "ncol,nluma,st0,st1,st4,st16,st48,cdev,ngrey,edge,transp,partial,top1,top8,ytop1,bflat,bsmooth,bhard";

// ---------------------------------------------------------------- test driver: tavif.c's transparent fill + tiny_encode_rgba's conversion
static void fill_transparent(uint8_t *rgb, const uint8_t *rgba, int w, int h) {   // copy of tavif.c
  int *row_ok = calloc(h, sizeof *row_ok);
  for (int y = 0; y < h; y++) {
    const uint8_t *s = rgba + 4 * w * y; uint8_t *d = rgb + 3 * w * y; int first = -1;
    for (int x = 0; x < w; x++) if (s[4 * x + 3]) { first = x; break; }
    if (first < 0) continue;
    row_ok[y] = 1; const uint8_t *last = s + 4 * first;
    for (int x = 0; x < w; x++) { if (s[4 * x + 3]) last = s + 4 * x; d[3 * x] = last[0]; d[3 * x + 1] = last[1]; d[3 * x + 2] = last[2]; }
  }
  int any = 0; for (int y = 0; y < h; y++) any |= row_ok[y];
  for (int y = 0; y < h; y++) {
    if (row_ok[y]) continue;
    int src = -1;
    for (int k = 1; k < h && src < 0; k++) { if (y - k >= 0 && row_ok[y - k]) src = y - k; else if (y + k < h && row_ok[y + k]) src = y + k; }
    if (src >= 0 && any) memcpy(rgb + 3 * w * y, rgb + 3 * w * src, 3 * w); else memset(rgb + 3 * w * y, 255, 3 * w);
  }
  free(row_ok);
}
static uint8_t clamp8(int v) { return v < 0 ? 0 : v > 255 ? 255 : v; }

int main(int argc, char **argv) {
  static uint8_t rgba[FW * FH * 4], rgb[FW * FH * 3], P[3][FH][FW], al[FW * FH];
  if (argc > 1 && !strcmp(argv[1], "--names")) { puts(HF_NAMES); return 0; }
  for (int i = 1; i < argc; i++) {
    FILE *fp = fopen(argv[i], "rb");
    if (!fp || fread(rgba, 1, sizeof rgba, fp) != sizeof rgba) { fprintf(stderr, "read %s\n", argv[i]); return 1; }
    fclose(fp);
    int opaque = 1; for (int p = 0; p < FW * FH; p++) { al[p] = rgba[4 * p + 3]; opaque &= al[p] == 255; }
    if (!opaque) fill_transparent(rgb, rgba, FW, FH);
    for (int p = 0; p < FW * FH; p++) {
      const uint8_t *s = opaque || rgba[4 * p + 3] ? rgba + 4 * p : rgb + 3 * p;
      int r = s[0], g = s[1], b = s[2], yy = p / FW, xx = p % FW;
      P[0][yy][xx] = clamp8((19595 * r + 38470 * g + 7471 * b + 32768) >> 16);
      P[1][yy][xx] = clamp8(((-11059 * r - 21709 * g + 32768 * b + 32768) >> 16) + 128);
      P[2][yy][xx] = clamp8(((32768 * r - 27439 * g - 5329 * b + 32768) >> 16) + 128);
    }
    long f[HF_N]; heur_features((const uint8_t (*)[FW])P[0], (const uint8_t (*)[FW])P[1], (const uint8_t (*)[FW])P[2], al, f);
    printf("%s", argv[i]); for (int k = 0; k < HF_N; k++) printf(" %ld", f[k]); printf("\n");
  }
  return 0;
}
