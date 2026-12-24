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
  const int side = t.skip ? 0 : b.cut(t.txsp);
  if (side) for (int i = 0; i < b.w * b.h / (side * side); ++i)
    write_plane(&k, 0, b.x + i * side % b.w, b.y + i * side / b.w * side, side, side, b.levels(0) + i * side * side, t.eob4[i], t.tt4[i], t.ymode, false, -1);
  for (int p = side != 0; p < (b.coloured() ? 3 : 1); ++p) {
    const RectBlock area = p ? b.chroma() : b;
    write_plane(&k, p, area.x, area.y, area.w, area.h, area.levels(p), t.eob[p], p ? uv_txtype(t.uvmode, area.longest()) : t.txtype, t.ymode, t.skip, 7);
  }
  rect_fill(w_lvl, b, b.cell()); rect_fill(w_skip, b, t.skip); rect_fill(w_ymode, b, t.ymode);
  rect_fill(w_tx, b, t.txsp ? b.cut(t.txsp) : b.cell());
}
