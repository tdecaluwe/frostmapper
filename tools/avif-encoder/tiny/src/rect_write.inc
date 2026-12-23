// Writes one half of a 16x8 / 8x16 node: write_block() for a block with sides of different length.
static void write_rect(rc_t *rc, int nx, int ny, bool tall, int part) {
  const RectBlock b(nx, ny, tall, part);
  blk_t &t = rect_blocks[rect_node(nx, ny)][part];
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
    const int depth = p ? 0 : t.txsp, cuts = depth ? 128 >> (8 - 2 * depth) : 1, w = depth ? 4 >> depth : b.w >> 2, h = depth ? w : b.h >> 2, across = (b.w >> 2) / w;
    for (int i = 0; i < cuts; ++i) {
      uint8_t *a = &w_aec[p][x4 + i % across * w], *l = &w_lec[p][y4 + i / across * h];
      int sign = 0, top = 0, left = 0;
      const auto count = [&](const uint8_t *c, int n, int &any) { for (int j = 0; j < n; ++j) { const int s = c[j] >> 3; sign += s == 1 ? -1 : s == 2; any |= p ? c[j] != 0 : c[j] & 7; } };
      count(a, w, top); count(l, h, left);
      const int dctx = sign < 0 ? 1 : sign ? 2 : 0;
      const int16_t *lev = qcoef(p, nx, ny) + 128 * part + (depth ? i * (256 >> 2 * depth) : 0);
      const int state = depth ? code_txb(&k, 0, 4 - depth, lev, t.eob4[i], t.tt4[i], t.ymode, txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left], dctx)
                                  : code_coefficients(&k, p, ilog2(b.w), ilog2(b.h), lev, t.eob[p], p ? uv_txtype(t.uvmode, 3) : t.txtype, t.ymode, p ? 7 + top + left : 0, dctx);
      memset(a, state, w); memset(l, state, h);
    }
  }
  rect_fill(w_lvl, b, tall ? LVL_TALL : LVL_WIDE); rect_fill(w_skip, b, t.skip); rect_fill(w_ymode, b, t.ymode);
  rect_fill(w_tx, b, t.txsp ? 16 >> t.txsp : tall ? TX_TALL : TX_WIDE);
}
