// SPDX-License-Identifier: BSD-2-Clause
// Compare the shared SIMD calculations with the ordinary per-mode search.
#include "av1.c"

extern "C" int check_simd() {
  unsigned seed = 42;
  auto sample = [&]() {
    seed = 1664525u * seed + 1013904223u;
    return int(seed >> 24);
  };
  int checks = 0;
  for (int n = 8; n <= 64; n *= 2) {
    const int x = FW - n, y = FH - n;
    for (int test = 0; test < 256; ++test) {
      edges_t edges{};
      for (int i = 0; i <= n; ++i) {
        edges.above[i] = test < 3 ? 255 * (test & 1) : sample();
        edges.left[i] = test < 3 ? 255 * (test >> 1) : sample();
      }
      int xx = 0, yy = 0, xy = 0, sum = 0;
      for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
        const int v = test == 0 ? ((r + c) & 1) * 255 : sample() >> (test % 5);
        E.src[0][y+r][x+c] = v;
        if (r && c) {
          const int a = E.src[0][y+r-1][x+c-1];
          const int dx = E.src[0][y+r-1][x+c] - a;
          const int dy = E.src[0][y+r][x+c-1] - a;
          xx += dx * dx; yy += dy * dy; xy += dx * dy;
          sum += abs(dx) + abs(dy);
        }
      }
      const auto tensor = gradient_sums<true>(x, y, n);
      if (tensor.xx != xx || tensor.yy != yy || tensor.xy != xy ||
          gradient_sums<false>(x, y, n) != sum) return -1;
      if (!test && tensor.exact() != (n <= 16)) return -2;
      uint8_t dst[4][64*64], expected[64*64];
      int sad[4] = {};
      score_smooth_paeth(&edges, x, y, n, dst, sad);
      for (int m = 0; m < 4; ++m) {
        predict_e(&edges, n, SMOOTH_PRED + m, 0, expected);
        for (int i = 0; i < n*n; ++i)
          if (dst[m][i] != expected[i]) return -3;
        if (sad[m] != sad_pred(x, y, n, expected)) return -4;
        ++checks;
      }
    }
  }
  // A zero CfL slope and DC predict the same constant, even at
  // frame edges. Check both the pixels and the reused error sum.
  for (int n = 4; n <= 32; n *= 2) for (int test = 0; test < 256; ++test) {
    const int x = test & 1 ? FW - n : 0, y = test & 2 ? FH - n : 0;
    const int p = 1 + ((test >> 2) & 1);
    for (int i = 0; i < n; ++i) {
      if (x) E.rec[p][y+i][x-1] = test < 8 ? 255 : sample();
      if (y) E.rec[p][y-1][x+i] = test < 8 ? 0 : sample();
      for (int j = 0; j < n; ++j) {
        E.src[p][y+i][x+j] = sample();
        E.rec[0][y+i][x+j] = sample();
      }
    }
    uint8_t dc[32*32], reference[32*32], zero[32*32];
    int16_t ac[32*32];
    predict(p, x, y, n, DC_PRED, 0, reference);
    chroma_dc(p, x, y, n, dc);
    cfl_ac(x, y, n, ac);
    long cross, variance, error;
    cfl_moments(p, x, y, n, dc, ac, &cross, &variance, &error);
    if (error != cfl_predict_sse(p, x, y, n, reference, ac, 0, zero)) return -9;
    if (error != prediction_sse(p, x, y, n, reference)) return -10;
    for (int i = 0; i < n*n; ++i)
      if (dc[i] != reference[i] || dc[i] != zero[i]) return -11;
    ++checks;
  }
  // A 32x32 block with two equal halves gives an exact regression
  // slope of 8 * chroma range / luma range. Exercise both signs and
  // clipping, including products larger than signed 32-bit arithmetic.
  for (int sign = -1; sign <= 1; sign += 2) {
    for (int range = 0; range <= 255; ++range) {
      int16_t ac[32 * 32];
      uint8_t dc[32 * 32];
      for (int y = 0; y < 32; ++y) for (int x = 0; x < 32; ++x) {
        E.rec[0][y][x] = x < 16 ? 0 : range;
        E.src[1][y][x] = (x < 16) == (sign < 0) ? 255 : 0;
        dc[y * 32 + x] = 128;
      }
      cfl_ac(0, 0, 32, ac);
      long cross, variance, error;
      cfl_moments(1, 0, 0, 32, dc, ac, &cross, &variance, &error);
      const int expected = range ? clampi((8 * 255 + range / 2) / range, 0, 16) : 0;
      if (cfl_slope(cross, variance) != sign * expected) return -22;
      ++checks;
    }
  }
  // One percent of this DC error is exactly 100,000. Check equality
  // and the adjacent integers even when both products exceed 32 bits.
  for (int percent = 0; percent <= 1000; ++percent) {
    const long limit = 100000L * percent;
    for (int delta = -1; delta <= 1; ++delta) {
      if (limit + delta < 0) continue;
      if (cfl_over_limit(limit + delta, 10000000L, percent) != (delta > 0)) return -23;
      ++checks;
    }
  }
  if (cfl_over_limit(0, 0, 1000) || !cfl_over_limit(1, 0, 1000)) return -24;
  ++checks;
  // Reconstruct the four DC transforms in decoder order. Compare
  // the compact representation on both frame edges and in the interior.
  for (int test = 0; test < 256; ++test) {
    const int x = test & 1 ? FW - 64 : 0, y = test & 2 ? FH - 64 : 0;
    const int p = 1 + ((test >> 2) & 1);
    for (int i = 0; i < 64; ++i) {
      if (x) E.rec[p][y+i][x-1] = test < 8 ? 255 : sample();
      if (y) E.rec[p][y-1][x+i] = test < 8 ? 0 : sample();
      for (int j = 0; j < 64; ++j) E.src[p][y+i][x+j] = sample();
    }
    uint8_t dc[4], expected[32*32];
    for (int sub = 0; sub < 4; ++sub) {
      const int sx = x + (sub & 1)*32, sy = y + (sub >> 1)*32;
      const int error = chroma_dc32(p, sx, sy, sub, dc);
      predict(p, sx, sy, 32, DC_PRED, 0, expected);
      put_pred(p, sx, sy, 32, expected);
      if (dc[sub] != expected[0] || error != sse_block(p, sx, sy, 32)) return -5;
      ++checks;
    }
  }

  // A neutral edge beats biased DC for an opaque gray fill. The same
  // comparison has no visible benefit at zero opacity.
  static uint8_t rgba[4*FW*FH];
  unpack_cdfs();
  init_costs();
  E.mc = def_mc;
  E.lambda = 1;
  for (int mode = V_PRED; mode <= H_PRED; ++mode) {
    const int x = mode == H_PRED ? 64 : 0, y = mode == V_PRED ? 64 : 0;
    for (int p = 0; p < 3; ++p) for (int i = 0; i < 64; ++i) {
      if (x) E.rec[p][y+i][x-1] = 128;
      if (y) E.rec[p][y-1][x+i] = 128;
      memset(&E.src[p][y+i][x], 128, 64);
      memset(&E.rec[p][y+i][x], p ? 130 : 128, 64);
    }
    blk_t b{};
    b.skip = 1;
    memset(rgba, 0, sizeof rgba);
    refine_chroma_skip(x, y, &b, rgba);
    if (b.uvmode != DC_PRED || E.rec[1][y][x] != 130) return -6;
    memset(rgba, 128, sizeof rgba);
    for (int i = 3; i < sizeof rgba; i += 4) rgba[i] = 255;
    refine_chroma_skip(x, y, &b, rgba);
    if (b.uvmode != mode || b.uad) return -7;
    for (int p = 1; p <= 2; ++p) for (int r = y; r < y+64; ++r)
      for (int c = x; c < x+64; ++c) if (E.rec[p][r][c] != 128) return -8;
  }
  // Test the fractional target at a corner with arbitrary reconstructed Y.
  // Compare each lane with the scalar BT.601 normal equations.
  E.source_rgba = rgba;
  const int sx = FW - 64, sy = FH - 64;
  for (int r = sy; r < FH; ++r) for (int c = sx; c < FW; ++c) {
    for (int p = 0; p < 3; ++p) {
      rgba[4*(r*FW+c)+p] = sample();
      E.src[p][r][c] = sample();
    }
    E.rec[0][r][c] = sample();
  }
  for (int step = 1; step <= 3; ++step) {
    const float w = step == 3 ? 1.f : step * .25f;
    target.prepare(sx, sy, w);
    if (target.weight != w) return -12;
    for (int n = 4; n <= 32; n *= 2) for (int p = 0; p < 3; ++p) {
      uint8_t pred[32*32];
      float res[32*32];
      for (int i = 0; i < n*n; ++i) pred[i] = sample();
      const int x = FW - n, y = FH - n;
      int peak = 0;
      const float sum = target.error(p, x, y, n, pred, res, &peak);
      if (sum != target.error(p, x, y, n, pred, nullptr, nullptr)) return -13;
      double expected = 0;
      for (int r = y, i = 0; r < FH; ++r) for (int c = x; c < FW; ++c, ++i) {
        const auto *s = rgba + 4*(r*FW+c);
        const double luma = E.rec[0][r][c];
        const double u = 1.772*(s[2]-luma) - .344136*(s[1]-luma);
        const double v = 1.402*(s[0]-luma) - .714136*(s[1]-luma);
        const double a = 1.772*1.772 + .344136*.344136;
        const double b = 1.402*1.402 + .714136*.714136;
        const double ab = .344136*.714136;
        const double value = p == 0 ? .299*s[0]+.587*s[1]+.114*s[2] :
            128 + (p == 1 ? b*u - ab*v : a*v - ab*u) / (a*b - ab*ab);
        const double d = (1-w)*E.src[p][r][c] + w*value - pred[i];
        if (__builtin_fabs(res[i]-d) > .0001 || (!p && __builtin_fabs(res[i]) > peak)) return -14;
        expected += d*d;
      }
      if (__builtin_fabs(expected-sum) > expected*.000005) return -15;
      ++checks;
    }
  }
  // The same ramp has zero mixed difference at a two-pixel spacing,
  // including the third channel that changes every other pixel.
  for (int r = sy; r < FH; ++r) for (int c = sx; c < FW; ++c) {
    auto *s = rgba + 4*(r*FW+c);
    s[0] = r; s[1] = c; s[2] = (r+c)/2;
  }
  if (TransformTarget::fine_chroma(sx, sy) != 0) return -16;
  // A one-unit red difference survives even when it rounds away in
  // chroma. A neutral increase and a large colour edge add no support.
  for (int i = 0; i < 64; ++i) {
    auto *s = rgba + 4*((sy+3+(i/8)*8)*FW+sx+3+(i%8)*8);
    if (i < 16) ++s[0];
    else if (i < 32) { ++s[0]; ++s[1]; ++s[2]; }
    else s[2] -= 32;
  }
  if (TransformTarget::fine_chroma(sx, sy) != 16) return -17;
  target.prepare(sx, sy, 0);
  if (target.weight != 0) return -18;
  // Test the AV1 edge kernels against their scalar taps, including
  // replicated ends and the separately filtered top-left sample.
  constexpr int kernel[3][5] = {{0,4,8,4,0}, {0,5,6,5,0}, {2,4,4,4,2}};
  for (int n = 4; n <= 64; n *= 2) for (int trial = 0; trial < 32; ++trial) {
    int source[129], filtered[129];
    for (int i = 0; i <= 2*n; ++i) source[i] = trial ? sample() : (i & 1) * 255;
    const int corner = sample();
    for (int width = n; width <= 2*n; width *= 2) for (int strength = 1; strength <= 3; ++strength) {
      filtered[0] = corner;
      edge_filter(filtered, source, width + 1, strength);
      if (filtered[0] != corner) return -19;
      for (int i = 1; i <= width; ++i) {
        int sum = 8;
        for (int j = -2; j <= 2; ++j) {
          const int index = clampi(i + j, 0, width);
          sum += kernel[strength - 1][j + 2] * (index ? source[index] : corner);
        }
        if (filtered[i] != (sum >> 4)) return -20;
      }
      ++checks;
    }
    uint8_t pixels[64 * 64];
    const int *above = source + 1, *left = filtered + 1;
    for (int angle = 45; angle <= 135; angle += 90) {
      dr_zones(above, left, n, angle, 64, angle == 135 ? 64 : 0, 0, 0, pixels);
      for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
        int expected = angle == 45 ? above[c + r + 1] :
                       c < r ? left[r - c - 1] : above[c - r - 1];
        if (pixels[r * n + c] != expected) return -21;
      }
      ++checks;
    }
  }
  // Compare SIMD levels and EOB with a scalar scan of the same coefficients.
  // Isolate each scan position with an identity transform, then exercise the
  // DCT on full-range residuals at every quantizer index.
  init_transforms();
  init_iscan();
  // Price the zeros preceding a lone final level without walking the
  // scan. Verify every possible ending in both large transform sizes,
  // both planes, and all four coefficient CDF sets.
  for (int t = 2; t <= 3; ++t) {
    const int n = 4 << t;
    for (int group = 0; group < 4; ++group) {
      E.cc = def_cc[group];
      rdoq_tables_ready = 0;
      for (int pt = 0; pt < 2; ++pt) {
        const rdoq_costs *cost = rdoq_cost_table(t, pt);
        for (int end = 6; end < n * n; ++end) {
          const int keep = sample() * (end - 5) / 256;
          const int pos = scan_tab[t][end];
          const int terminal_row = pos % n, terminal_col = pos / n;
          int reference = 0;
          for (int c = keep; c < end; ++c) {
            const int earlier = scan_tab[t][c];
            const int dr = terminal_row - earlier % n;
            const int dc = terminal_col - earlier / n;
            const bool adjacent = (dr >= 0 && dc >= 0) &&
                (dr + dc == 1 || dr + dc == 2);
            const int base = coeff_base_offset(coeff_scan[t][c]);
            reference += sym_cost(E.cc.base[t][pt][base + (adjacent && c)], 0);
          }
          if (zero_run_price(t, keep, end, cost) != reference) return -34;
          ++checks;
        }
      }
    }
  }

  E.settings = &base_settings;
  float residual[32*32]{};
  int16_t levels[32*32];
  auto check_quant = [&](int type, int q) {
    memset(levels, 0x55, sizeof levels);
    const int end = quantise(residual, 5, type, levels, dc_q[q], ac_q[q]);
    int expected = 0;
    for (int i = 0; i < 32*32; ++i) {
      const int pos = scan_tab[3][i];
      const float c = q_cf[pos];
      const float step = (pos ? ac_q[q] : dc_q[q]) * E.settings->f5;
      const int mag = int(__builtin_fabsf(c) * (1.f / step) + E.settings->qr);
      if (levels[pos] != (c < 0 ? -mag : mag)) return false;
      if (mag) expected = i + 1;
    }
    return end == expected;
  };
  for (int i = 0; i < 32*32; ++i) {
    const int pos = scan_tab[3][i];
    const int index = (pos % 32) * 32 + pos / 32;
    for (int sign = -1; sign <= 1; sign += 2) {
      residual[index] = sign * 255.f;
      if (!check_quant(TX_IDTX, 64) || !levels[pos]) return -25;
      residual[index] = 0;
      ++checks;
    }
  }
  for (int q = 0; q <= 255; ++q) for (int pattern = 0; pattern < 4; ++pattern) {
    for (float &v : residual)
      v = pattern == 0 ? 0 : pattern == 1 ? 255 : pattern == 2 ? -255 :
          int(sample()) - int(sample());
    if (!check_quant(TX_DCT, q)) return -26;
    ++checks;
  }
  // Constant references make all prediction modes agree. Check each
  // legal angle and confirm that sharing their scores keeps the same
  // cache entries and logical filter work.
  constexpr int constant_values[] = {0, 127, 255};
  for (int n = 4; n <= 64; n *= 2) for (int value : constant_values) {
    for (int available = 1; available <= 3; ++available) for (int filter = 0; filter <= 2; ++filter) {
      edges_t edges{};
      edges.ha = available & 1; edges.hl = (available >> 1) & 1;
      edges.ft = filter == 2;
      for (int i = 0; i <= 2 * n; ++i) edges.above[i] = edges.left[i] = value;
      if (!constant_edges(&edges, n)) return -28;
      for (int i = 1; i <= 2 * n; ++i) {
        edges.above[i] ^= 1;
        if (constant_edges(&edges, n)) return -29;
        edges.above[i] ^= 1;
        edges.left[i] ^= 1;
        if (constant_edges(&edges, n)) return -30;
        edges.left[i] ^= 1;
      }
      const int saved_filter = g_ief_on;
      g_ief_on = filter != 0;
      uint64_t work[2]{};
      unsigned cache[2][2]{};
      uint8_t prediction[64*64];
      for (int pass = 0; pass < 2; ++pass) {
        edges.gen = ++g_egen;
        const uint64_t start = sample_work;
        for (int mode = DC_PRED; mode <= PAETH_PRED; ++mode) {
          const int radius = is_directional(mode) ? 3 : 0;
          for (int delta = -radius; delta <= radius; ++delta) {
            if (!pass) {
              predict_e(&edges, n, mode, delta, prediction);
              for (int i = 0; i < n * n; ++i) if (prediction[i] != value) return -31;
              ++checks;
            } else {
              count_constant_prediction(&edges, n, mode, delta);
            }
          }
        }
        work[pass] = sample_work - start;
        if (g_ec_gen == edges.gen) {
          cache[pass][0] = g_ec_valid[0];
          cache[pass][1] = g_ec_valid[1];
        }
      }
      g_ief_on = saved_filter;
      if (work[0] != work[1] || cache[0][0] != cache[1][0] || cache[0][1] != cache[1][1]) return -32;
    }
  }
  // Compare the short inverse paths with the full inverse transform.
  // The padded stride also catches writes outside the block.
  memset(levels, 0, sizeof levels);
  constexpr int stride = 37;
  uint8_t fast[stride * 32], full[stride * 32];
  const auto full_inverse = [&](int lg, int q) {
    const int n = 1 << lg;
    int32_t dequantized[32 * 32];
    for (int i = 0; i < n * n; ++i) {
      const int level = levels[i];
      const int step = i ? ac_q[q] : dc_q[q];
      const int magnitude = ((abs(level) * step) & 0xffffff) >> (lg == 5);
      dequantized[i] = level < 0 ? -magnitude : magnitude;
    }
    inv_txfm_add(dequantized, TX_DCT, lg, n, full, stride);
  };
  for (int lg = 2; lg <= 5; ++lg) for (int q = 0; q <= 255; ++q) {
    const int n = 1 << lg;
    const int step = dc_q[q];
    const int near_clip = (255 * 8 * n) / step;
    const int trials[] = {1, -1, near_clip, -near_clip, 32767, -32768,
                          1 + sample(), -1 - sample()};
    for (int level : trials) {
      levels[0] = level;
      for (auto &v : fast) v = sample();
      memcpy(full, fast, sizeof fast);
      dequant_recon(levels, 1, lg, TX_DCT, step, ac_q[q], fast, stride);
      full_inverse(lg, q);
      for (int i = 0; i < stride * 32; ++i)
        if (fast[i] != full[i]) return -27;
      ++checks;
    }
  }
  for (int lg = 3; lg <= 5; ++lg) for (int q = 0; q <= 255; ++q) {
    const int n = 1 << lg;
    const int positions[] = {0, n, 1, n + 1};
    for (int test = 0; test < 24; ++test) {
      memset(levels, 0, sizeof levels);
      const int pattern = test % 4;
      const int eob = pattern == 0 ? 2 : pattern == 1 ? 3 : 5;
      const int count = pattern < 2 ? pattern + 2 : 4;
      for (int i = 0; i < count; ++i) {
        const int high = sample();
        int level = (high << 8) + sample() - 32768;
        if (test < 4) level = (i & 1) ? 32767 : -32768;
        if (test >= 8) level >>= 10;
        levels[positions[i]] = level ? level : 1;
      }
      if (pattern == 3) levels[2] = 3;  // A nonzero outside the corner.
      for (auto &v : fast) v = test < 4 ? 0 : test < 8 ? 255 : sample();
      memcpy(full, fast, sizeof fast);
      dequant_recon(levels, eob, lg, TX_DCT, dc_q[q], ac_q[q], fast, stride);
      full_inverse(lg, q);
      for (int i = 0; i < stride * 32; ++i)
        if (fast[i] != full[i]) return -33;
      ++checks;
    }
  }
  return checks;
}
