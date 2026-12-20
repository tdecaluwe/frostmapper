// Three-price work weights per kernel counter (see WK_ALL_FIELDS in av1_head.inc), Q12 (4096 = 1 work unit).
// Placeholder: the hand mix of speed_costs.inc (sample visit 1/9, coding operation 8/9, leaf 768/9).
// Regenerate with bench/three_price/fit_work.py.
#define WKW(f, w) static constexpr uint32_t wkw_##f = w;
WKW(frames, 0) WKW(leaf, 349525) WKW(leaf_px, 0) WKW(ll_px, 0) WKW(pred, 0) WKW(pred_px, 455)
WKW(pred_dir_px, 0) WKW(edge_px, 455) WKW(cp, 0) WKW(cp_px, 0) WKW(tx_px, 455) WKW(fdct_lee, 455)
WKW(fmm_ops, 455) WKW(rdoq_coef, 3641) WKW(itx_px, 455) WKW(cfl_px, 455) WKW(sad_px, 455)
WKW(pal_prep_px, 455) WKW(pal_build_ops, 455) WKW(pal_fill_px, 455) WKW(pal_map_px, 3641)
WKW(txb_cost, 0) WKW(txb_coef, 3641) WKW(rc_sym, 3641) WKW(br, 3641) WKW(cp4, 0)
#undef WKW
