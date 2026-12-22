#include "../tiny/src/av1.c"

extern "C" int tiny_check_cfl() {
  // Two equal halves make the exact fitted slope ±8 × chroma range / luma range.
  // A full-size block can overflow even though its unscaled moments fit.
  const int luma_ranges[] = {64, 128, 255};
  const int chroma_ranges[] = {-255, -128, 128, 255};
  for (int luma_range : luma_ranges) {
    const long variance = 1024L * 16 * luma_range * luma_range;
    for (int chroma_range : chroma_ranges) {
      const long cross = 2048L * luma_range * chroma_range;
      const int magnitude = clampi((8 * abs(chroma_range) + luma_range / 2) / luma_range, 0, 16);
      if (cfl_slope(cross, variance) != (chroma_range < 0 ? -magnitude : magnitude)) return 1;
    }
  }
  if (cfl_slope(0, 0) != 0 || !cfl_over_limit(60'000'000, 65'000'000, 90) ||
      cfl_over_limit(58'500'000, 65'000'000, 90) || cfl_over_limit(58'499'999, 65'000'000, 90)) return 2;

#ifdef __wasm_simd128__
  uint32_t random = 0x74696e79;
  for (int n = 4; n <= 32; n *= 2) for (int test = 0; test < 32; ++test) {
    const int x = test & 1 ? FW - n : 0, y = test & 2 ? FH - n : 0;
    const int count = n * n;
    const int dc[2] = {test & 4 ? 23 : 0, test & 4 ? 197 : 255};
    for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
      random = random * 1664525u + 1013904223u;
      const int luma = test < 4 ? 255 : test < 8 ? 255 * ((r + c) & 1) : random >> 24;
      E.rec[0][y + r][x + c] = luma;
      E.src[1][y + r][x + c] = (luma + 13 * r) & 255;
      E.src[2][y + r][x + c] = (255 - luma + 7 * c) & 255;
    }
    uint8_t packed[32 * 32];
    int16_t ordinary_ac[32 * 32], shared_ac[32 * 32];
    cfl_ac(x, y, n, ordinary_ac);
    const CflFit fit = n == 4 ? fit_both_chroma<true>(x, y, n, dc[0], dc[1], packed)
                              : fit_both_chroma<false>(x, y, n, dc[0], dc[1], packed);
    materialize_centered_luma(packed, n, fit.mean, shared_ac);
    for (int i = 0; i < count; ++i) if (ordinary_ac[i] != shared_ac[i]) return 3;
    for (int p = 1; p < 3; ++p) {
      uint8_t base[32 * 32], ordinary[32 * 32], shared[32 * 32];
      memset(base, dc[p - 1], count);
      long cross, variance = fit.variance, error;
      cfl_moments(p, x, y, n, base, ordinary_ac, &cross, &variance, &error);
      if (fit.cross[p - 1] != cross || fit.variance != variance || fit.error[p - 1] != error) return 4;
      for (int alpha = -16; alpha <= 16; ++alpha) {
        const uint64_t start = tp_work;
        const int expected = cfl_predict_sse(p, x, y, n, base, ordinary_ac, alpha, ordinary);
        const uint64_t reference_work = tp_work - start;
        const int actual = cfl_sse_with_luma_bytes(p, x, y, n, dc[p - 1], packed, fit.mean, alpha, shared);
        if (actual != expected || tp_work - start != 2 * reference_work) return 5;
        for (int i = 0; i < count; ++i) if (ordinary[i] != shared[i]) return 6;
      }
    }
  }
#endif
  return 0;
}

#ifndef __wasm__
int main() { return tiny_check_cfl(); }
#endif
