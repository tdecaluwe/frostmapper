// write_block() for a block with sides of different length.
static void write_rect(rc_t *rc, const RectBlock &b) {
  blk_t &t = b.record();
  sink_t k = {rc, 0};
  const int x4 = b.x >> 2, y4 = b.y >> 2;
  S(&k, E.mc.skip[(has_above(b.y) ? w_skip[y4 - 1][x4] : 0) + (has_left(b.x) ? w_skip[y4][x4 - 1] : 0)], t.skip, 2);
  if (!t.skip && cdef_index >= 0) { BIT(&k, cdef_index); cdef_index = -1; }
  if (g_dq_pending) {
    g_dq_pending = 0;
    const int d = g_dq_sb - g_dq_cur, a = abs(d); g_dq_cur = g_dq_sb;
    S(&k, g_dq_cdf, a < 3 ? a : 3, 4);
    if (a >= 3) { const int v = a - 1, rb = 31 - __builtin_clz(v); for (int i = 2; i >= 0; i--) BIT(&k, (rb - 1) >> i & 1); for (int i = rb - 1; i >= 0; i--) BIT(&k, v >> i & 1); }
    if (a) BIT(&k, d < 0);
  }
  rect_mode_info(&k, w_lvl, w_ymode, w_tx, b, t);
  for (int p = 0; p < 3; ++p) {
    if (t.skip) { memset(&w_aec[p][x4], 0, b.w >> 2); memset(&w_lec[p][y4], 0, b.h >> 2); continue; }
    if (p && E.mono) break;
    if (p && b.longest() > 5) {   // chroma transforms end at 32
      for (int i = 0; i < 2; ++i) {
        uint8_t *a = &w_aec[p][x4 + (b.w > 32 ? 8 * i : 0)], *l = &w_lec[p][y4 + (b.w > 32 ? 0 : 8 * i)];
        int sign = 0, top = 0, left = 0;
        for (int j = 0; j < 8; ++j) { sign += (a[j] >> 3 == 2) - (a[j] >> 3 == 1) + (l[j] >> 3 == 2) - (l[j] >> 3 == 1); top |= a[j] != 0; left |= l[j] != 0; }
        const int16_t *lev = b.levels(p) + i * 1024;
        int eob = 1024;
        while (eob && !lev[scan_tab[3][eob - 1]]) --eob;
        const int state = code_coefficients(&k, p, 5, 5, lev, eob, TX_DCT, t.ymode, 10 + top + left, sign < 0 ? 1 : sign ? 2 : 0);
        memset(a, state, 8); memset(l, state, 8);
      }
      continue;
    }
    const int n = p ? 0 : b.cut(t.txsp), cuts = n ? b.w * b.h / (n * n) : 1, w = (n ? n : b.w) >> 2, h = (n ? n : b.h) >> 2, across = (b.w >> 2) / w;
    for (int i = 0; i < cuts; ++i) {
      uint8_t *a = &w_aec[p][x4 + i % across * w], *l = &w_lec[p][y4 + i / across * h];
      int sign = 0, top = 0, left = 0;
      const auto count = [&](const uint8_t *c, int n, int &any) { for (int j = 0; j < n; ++j) { const int s = c[j] >> 3; sign += s == 1 ? -1 : s == 2; any |= p ? c[j] != 0 : c[j] & 7; } };
      count(a, w, top); count(l, h, left);
      const int dctx = sign < 0 ? 1 : sign ? 2 : 0;
      const int16_t *lev = b.levels(p) + i * n * n;
      const int state = n ? code_txb(&k, 0, ilog2(n), lev, t.eob4[i], t.tt4[i], t.ymode, txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left], dctx)
                          : code_coefficients(&k, p, b.lw, b.lh, lev, t.eob[p], p ? uv_txtype(t.uvmode, b.longest()) : t.txtype, t.ymode, p ? 7 + top + left : 0, dctx);
      memset(a, state, w); memset(l, state, h);
    }
  }
  rect_fill(w_lvl, b, b.cell()); rect_fill(w_skip, b, t.skip); rect_fill(w_ymode, b, t.ymode);
  rect_fill(w_tx, b, t.txsp ? b.cut(t.txsp) : b.cell());
}
