// Three-price work weights per kernel counter (see WK_ALL_FIELDS in av1_head.inc).
// Placeholder: the hand mix of speed_costs.inc (sample visit 1, coding operation 8, per 9). Regenerate with
// bench/three_price/fit_work.py.
#define WKW(f, w) static constexpr double wkw_##f = w;
WKW(frames, 0) WKW(leaf, 768.0 / 9) WKW(leaf_px, 0) WKW(ll_px, 0) WKW(pred, 0) WKW(pred_px, 1.0 / 9)
WKW(pred_dir_px, 0) WKW(edge_px, 1.0 / 9) WKW(cp, 0) WKW(cp_px, 0) WKW(tx_px, 1.0 / 9) WKW(fdct_lee, 1.0 / 9)
WKW(fmm_ops, 1.0 / 9) WKW(rdoq_coef, 8.0 / 9) WKW(itx_px, 1.0 / 9) WKW(cfl_px, 1.0 / 9) WKW(sad_px, 1.0 / 9)
WKW(pal_prep_px, 1.0 / 9) WKW(pal_build_ops, 1.0 / 9) WKW(pal_fill_px, 1.0 / 9) WKW(pal_map_px, 8.0 / 9)
WKW(txb_cost, 0) WKW(txb_coef, 8.0 / 9) WKW(rc_sym, 8.0 / 9) WKW(br, 8.0 / 9) WKW(cp4, 0)
#undef WKW
