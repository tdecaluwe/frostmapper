"""Image-quality metrics for map tiles (NumPy only). All inputs are RGBA uint8
arrays (H,W,4); tiles are composited over white before comparison.

  psnr                global, on RGB (mean squared error over the three channels)
  ssim                global, on luma (BT.601) only: blind to colour errors
  ssim_rgb            mean of the SSIMs of R, G and B (sees colour shifts)
  de_mean, de_p99     CIEDE2000 over all pixels
  line_de             mean dE00 on edge pixels (luminance gradient > 40)
  edge_ret            mean 3x3-range of output / original on edge pixels (blur and overshoot cancel: weak)
  edge_loss           % contrast lost on edges (luma or colour: largest R/G/B 3x3 range >= 48), losses only (blur)
  edge_loss_luma      the same on luma 3x3 range >= 48
  edge_loss_faint     the same on faint luma edges (3x3 range 12..47)
  ringing             mean increase of 3x3 std in flat original pixels within
                      3 px of an edge (output minus original)
  stray               % of flat original pixels (3x3 std < 1.5) whose output
                      3x3 std exceeds 4
  blocking            block corners ("contrast crosses" / right angles) above the local noise/texture floor: the error
                      (output - original) averaged per 4x4 block; at each grid point where 4 blocks meet, the smaller of the
                      horizontal and vertical jumps (a cross needs both), minus the RMS fine detail (pixel - 3x3 mean) of the
                      OUTPUT around it (texture and codec noise both mask corners) and 0.5 level slack; mean over R/G/B x 100.
                      Checked against blind ratings: agrees with eyes 7:1 on blocking, 12:3 on banding, within-tile pairs
  grid_steps          straight steps on the 4-px block grid that the source does not have, in smooth source areas (5x5 range
                      <= 6 per R/G/B channel): the added |step| signed and averaged along 8-px edge runs, beyond 1 level (noise cancels
                      and stays stray's; a straight patch edge does not), on-grid minus off-grid, mean over smooth grid runs x 100 (levels / 100)
  banding             false contours, the inverse of edge loss: 3x3 contrast the output adds over the source, minus the
                      output's local texture/noise floor (median 3x3 range over 11x11, every 2nd px) and 1 level, counted only where that
                      floor is <= 2 (bands show between textureless regions; texture and codec noise mask them); max over R/G/B,
                      mean x 100. Blind ratings: agrees with eyes 16:2 within-tile (old measure 10:8), runs opposite to stray
  plateaus            the previous banding measure: in gentle ramps (smooth, varying over 15 px), output pixels on flat 3x3 plateaus that sit off the
                      output's own 9x9 trend by more than the source does (+0.5 level slack), mean x 100 per ramp pixel
"""
import numpy as np, os, subprocess, tempfile

JXL_TOOLS = os.environ.get('FM_JXL_TOOLS', '')   # dir holding libjxl's ssimulacra2 and butteraugli_main (optional)


def perceptual(orig_rgba, out_rgba):
  """SSIMULACRA2 score and Butteraugli max / 3-norm from the libjxl reference tools, on tiles composited over white.
  Empty dict when FM_JXL_TOOLS is unset."""
  if not JXL_TOOLS: return {}
  from PIL import Image
  td = tempfile.mkdtemp(dir='/dev/shm' if os.path.isdir('/dev/shm') else None); a, b = td + '/a.png', td + '/b.png'
  try:
    Image.fromarray(np.rint(over_white(orig_rgba)).astype(np.uint8)).save(a)
    Image.fromarray(np.rint(over_white(out_rgba)).astype(np.uint8)).save(b)
    s2 = float(subprocess.run([JXL_TOOLS + '/ssimulacra2', a, b], capture_output=True, text=True, check=True).stdout.split()[0])
    bo = subprocess.run([JXL_TOOLS + '/butteraugli_main', a, b, '--pnorm', '3'], capture_output=True, text=True, check=True).stdout.split()
    return dict(ssimulacra2=s2, ba_max=float(bo[0]), ba_p3=float(bo[2]))
  finally:
    for f in (a, b):
      if os.path.exists(f): os.remove(f)
    os.rmdir(td)


def over_white(rgba):
  a = rgba[..., 3:4].astype(np.float64) / 255
  return rgba[..., :3] * a + 255 * (1 - a)


def luma(rgb):
  return rgb @ np.array([0.299, 0.587, 0.114])


def srgb_to_lab(rgb):
  c = rgb / 255
  lin = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
  m = np.array([[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750],
                [0.0193339, 0.1191920, 0.9503041]])
  xyz = lin @ m.T / np.array([0.95047, 1.0, 1.08883])
  f = np.where(xyz > 216 / 24389, np.cbrt(xyz), (24389 / 27 * xyz + 16) / 116)
  return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def ciede2000(l1, l2):
  L1, a1, b1 = l1[..., 0], l1[..., 1], l1[..., 2]
  L2, a2, b2 = l2[..., 0], l2[..., 1], l2[..., 2]
  C1, C2 = np.hypot(a1, b1), np.hypot(a2, b2)
  Cb = (C1 + C2) / 2
  G = 0.5 * (1 - np.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)))
  a1p, a2p = (1 + G) * a1, (1 + G) * a2
  C1p, C2p = np.hypot(a1p, b1), np.hypot(a2p, b2)
  h1p = np.degrees(np.arctan2(b1, a1p)) % 360
  h2p = np.degrees(np.arctan2(b2, a2p)) % 360
  dLp, dCp = L2 - L1, C2p - C1p
  dh = h2p - h1p
  dh = np.where(dh > 180, dh - 360, np.where(dh < -180, dh + 360, dh))
  dh = np.where(C1p * C2p == 0, 0, dh)
  dHp = 2 * np.sqrt(C1p * C2p) * np.sin(np.radians(dh) / 2)
  Lbp, Cbp = (L1 + L2) / 2, (C1p + C2p) / 2
  hs = h1p + h2p
  hb = np.where(np.abs(h1p - h2p) <= 180, hs / 2, np.where(hs < 360, (hs + 360) / 2, (hs - 360) / 2))
  hb = np.where(C1p * C2p == 0, hs, hb)
  T = (1 - 0.17 * np.cos(np.radians(hb - 30)) + 0.24 * np.cos(np.radians(2 * hb))
       + 0.32 * np.cos(np.radians(3 * hb + 6)) - 0.20 * np.cos(np.radians(4 * hb - 63)))
  dth = 30 * np.exp(-(((hb - 275) / 25) ** 2))
  Rc = 2 * np.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7))
  Sl = 1 + 0.015 * (Lbp - 50) ** 2 / np.sqrt(20 + (Lbp - 50) ** 2)
  Sc, Sh = 1 + 0.045 * Cbp, 1 + 0.015 * Cbp * T
  Rt = -np.sin(np.radians(2 * dth)) * Rc
  return np.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh))


def _win(x, f, k=3):
  """Apply f to stacked k*k shifted views (edge-replicated)."""
  p = k // 2
  xp = np.pad(x, p, mode='edge')
  h, w = x.shape
  return f(np.stack([xp[i:i + h, j:j + w] for i in range(k) for j in range(k)]))


def box(x, k):
  p = k // 2
  xp = np.pad(x, p, mode='edge')
  c = np.cumsum(np.cumsum(np.pad(xp, ((1, 0), (1, 0))), 0), 1)
  h, w = x.shape
  return (c[k:k + h, k:k + w] - c[:h, k:k + w] - c[k:k + h, :w] + c[:h, :w]) / (k * k)


def ssim(a, b, k=7):
  c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
  ma, mb = box(a, k), box(b, k)
  va, vb, cov = box(a * a, k) - ma ** 2, box(b * b, k) - mb ** 2, box(a * b, k) - ma * mb
  return float(np.mean(((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma ** 2 + mb ** 2 + c1) * (va + vb + c2))))


def dilate(mask, r):
  m = mask
  for _ in range(r):
    p = np.pad(m, 1)
    m = m | p[:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, :-2] | p[1:-1, 2:] | p[:-2, :-2] | p[2:, 2:] | p[:-2, 2:] | p[2:, :-2]
  return m


def _steps(o, d, L=8):
  """Blocking and banding (see the module doc) on one channel pair: (on-grid, off-grid, gradient off-grid) sums and counts."""
  rng5 = _win(o, lambda s: s.max(0) - s.min(0), 5)
  sm = rng5 <= 6; grad = sm & (box(o * o, 15) - box(o, 15) ** 2 > 0.1)   # gentle ramp: 8-bit steps of 1 every few px still vary over 15 px
  out = []
  for ax in (1, 0):   # steps between columns (vertical edges), then between rows
    do, dd = np.diff(o, axis=ax), np.diff(d, axis=ax)
    m = (sm[:, 1:] & sm[:, :-1]) if ax == 1 else (sm[1:] & sm[:-1])
    g = (grad[:, 1:] | grad[:, :-1]) if ax == 1 else (grad[1:] | grad[:-1])
    if ax == 0: do, dd, m, g = do.T, dd.T, m.T, g.T
    h, w = do.shape; hh = h // L * L
    R = lambda x: x[:hh].reshape(hh // L, L, w)
    # signed step averaged along the edge run: noise cancels, a straight patch edge does not; beyond 1 level
    e = np.maximum(np.abs(R(dd).mean(1)) - np.abs(R(do).mean(1)) - 1, 0)
    rm = R(m).all(1); rg = R(g).any(1)
    on = (np.arange(w) % 4) == 3                     # the step between pixel 4k+3 and 4k+4 straddles the grid
    out.append((e[:, on][rm[:, on]].sum(), rm[:, on].sum(), e[:, ~on][rm[:, ~on]].sum(), rm[:, ~on].sum(),
                e[:, ~on][(rm & rg)[:, ~on]].sum(), (rm & rg)[:, ~on].sum()))
  return np.sum(out, 0)


def _bmean(x, b):
  h, w = x.shape
  return x[:h // b * b, :w // b * b].reshape(h // b, b, w // b, b).mean((1, 3))


def _crosses_map(o, d, b=4):
  """Blocking per block corner (see the module doc), summed over R/G/B: shape (H/b - 1, W/b - 1), in levels above the floor."""
  tot = 0
  for c in range(3):
    oc, dc = o[..., c], d[..., c]
    e = _bmean(dc - oc, b)
    A, B, C, D = e[:-1, :-1], e[:-1, 1:], e[1:, :-1], e[1:, 1:]
    x = np.minimum((np.abs(A - B) + np.abs(C - D)) / 2, (np.abs(A - C) + np.abs(B - D)) / 2)
    f = np.sqrt(np.maximum(box(_bmean((dc - box(dc, 3)) ** 2, b), 3), 0))
    F = np.maximum(np.maximum(f[:-1, :-1], f[1:, 1:]), np.maximum(f[:-1, 1:], f[1:, :-1]))
    tot = tot + np.maximum(x - F - 0.5, 0)
  return tot


def _crosses(o, d, b=4):
  """Blocking (see the module doc): block-corner error contrast above the output's local fine-detail floor."""
  return float(100 * _crosses_map(o, d, b).mean())


def _false_contours_map(o, d, fw=11, tl=2.0):
  """Banding per pixel (see the module doc): added 3x3 contrast above the output's local floor, textureless output only, max over R/G/B."""
  m = 0
  for c in range(3):
    rd = _win(d[..., c], lambda t: t.max(0) - t.min(0))
    g = np.maximum(rd - _win(o[..., c], lambda t: t.max(0) - t.min(0)), 0)
    p, (h, w) = fw // 2, rd.shape   # median over the 11x11 window sampled every 2nd pixel (6x6 taps): same agreement, 3x faster
    rp = np.pad(rd, p, mode='edge')
    fl = np.median(np.stack([rp[i:i + h, j:j + w] for i in range(0, fw, 2) for j in range(0, fw, 2)]), 0)
    m = np.maximum(m, np.maximum(g - fl - 1, 0) * (fl <= tl))
  return m


def _false_contours(o, d, fw=11, tl=2.0):
  """Banding (see the module doc): mean of the per-pixel map x 100."""
  return float(100 * np.mean(_false_contours_map(o, d, fw, tl)))


def artifact_maps(orig_rgba, out_rgba):
  """Per-pixel artifact maps (H x W, 0 = none) behind the tile scores, for overlays:
  banding  added contrast above the local floor in textureless output (levels; tile score = mean x 100)
  blocking block-corner cross contrast above the floor (levels), painted on the 4x4 area centred on each corner
  stray    output 3x3 std on flat source pixels where it exceeds 4 (tile score = % of flat pixels that are non-zero here)"""
  o, d = over_white(orig_rgba), over_white(out_rgba); h, w = o.shape[:2]
  bl = np.zeros((h, w)); xm = _crosses_map(o, d)
  for i in range(xm.shape[0]):
    for j in range(xm.shape[1]):
      if xm[i, j] > 0: y, x = (i + 1) * 4, (j + 1) * 4; bl[y - 2:y + 2, x - 2:x + 2] = np.maximum(bl[y - 2:y + 2, x - 2:x + 2], xm[i, j])
  lo, ld = luma(o), luma(d); std = lambda v: _win(v, lambda t: t.std(0)); so, sd = std(lo), std(ld)
  return dict(banding=_false_contours_map(o, d), blocking=bl, stray=np.where((so < 1.5) & (sd > 4), sd, 0.0))


def evaluate(orig_rgba, out_rgba):
  o, d = over_white(orig_rgba), over_white(out_rgba)
  lo, ld = luma(o), luma(d)
  mse = np.mean((o - d) ** 2)
  res = dict(psnr=99.0 if mse == 0 else 10 * np.log10(255 ** 2 / mse), ssim=ssim(lo, ld),
             ssim_rgb=float(np.mean([ssim(o[..., c], d[..., c]) for c in range(3)])))
  de = ciede2000(srgb_to_lab(o), srgb_to_lab(d))
  res['de_mean'], res['de_p99'] = float(de.mean()), float(np.percentile(de, 99))
  gy, gx = np.gradient(lo)
  edge = np.hypot(gx, gy) > 40
  res['line_de'] = float(de[edge].mean()) if edge.any() else 0.0
  rng = lambda x: _win(x, lambda s: s.max(0) - s.min(0))
  std = lambda x: _win(x, lambda s: s.std(0))
  ro, rd = rng(lo), rng(ld)
  res['edge_ret'] = float(rd[edge].mean() / max(ro[edge].mean(), 1e-9)) if edge.any() else 1.0
  # edge loss: contrast an edge loses (blur only; overshoot is ringing's job), on colour edges too: per pixel, the largest
  # 3x3 range over R, G, B in the original vs the output's range in that channel; pixels whose original range is >= 48
  co = np.stack([rng(o[..., c]) for c in range(3)]); cd = np.stack([rng(d[..., c]) for c in range(3)])
  ch = co.argmax(0)[None]; r0 = np.take_along_axis(co, ch, 0)[0]; r1 = np.take_along_axis(cd, ch, 0)[0]; ce = r0 >= 48
  res['edge_loss'] = float((np.maximum(0, r0 - r1)[ce] / r0[ce]).mean() * 100) if ce.any() else 0.0
  # the same on luma alone (WebP's 4:2:0 loses colour edges, not luma ones: keep the two apart), and on faint luma edges
  # (contrast 12..47: pale contours, light fills, hillshade steps, the first detail a codec smooths away)
  rl = ro - rd; ly, lf = ro >= 48, (ro >= 12) & (ro < 48)
  res['edge_loss_luma'] = float((np.maximum(0, rl)[ly] / ro[ly]).mean() * 100) if ly.any() else 0.0
  res['edge_loss_faint'] = float((np.maximum(0, rl)[lf] / ro[lf]).mean() * 100) if lf.any() else 0.0
  so, sd = std(lo), std(ld)
  flat = so < 1.5
  near = dilate(edge, 3) & flat
  res['ringing'] = float((sd - so)[near].mean()) if near.any() else 0.0
  res['stray'] = float(100 * np.mean(sd[flat] > 4)) if flat.any() else 0.0
  st = np.sum([_steps(o[..., c], d[..., c]) for c in range(3)], 0)
  on, onn, off, offn, _, _ = st
  res['grid_steps'] = float(100 * max(0.0, on / max(onn, 1) - off / max(offn, 1)))
  res['blocking'] = _crosses(o, d)
  bs, bn = 0.0, 0
  for c in range(3):   # banding: in gentle ramps the output sits on flat plateaus off its own smooth trend (noise is not flat)
    oc, dc = o[..., c], d[..., c]
    rng5 = _win(oc, lambda t: t.max(0) - t.min(0), 5)
    g = (rng5 <= 6) & (box(oc * oc, 15) - box(oc, 15) ** 2 > 0.1)
    flat = _win(dc, lambda t: t.max(0) - t.min(0)) <= 1
    dev = np.maximum(np.abs(dc - box(dc, 9)) - np.abs(oc - box(oc, 9)) - 0.5, 0)
    bs += (dev * flat)[g].sum(); bn += g.sum()
  res['plateaus'] = float(100 * bs / max(bn, 1))
  res['banding'] = _false_contours(o, d)
  # text readability: regions with dense small high-contrast strokes (labels, contour numbers, road names)
  edge_d = box(edge.astype(float), 9)
  txt = dilate(edge, 2) & (edge_d > 0.12)
  if txt.sum() > 50:
    ssim_map = lambda a, b, k=5: (lambda ma, mb, va, vb, cov: ((2 * ma * mb + 6.5) * (2 * cov + 58.5)) / ((ma ** 2 + mb ** 2 + 6.5) * (va + vb + 58.5)))(box(a, k), box(b, k), box(a * a, k) - box(a, k) ** 2, box(b * b, k) - box(b, k) ** 2, box(a * b, k) - box(a, k) * box(b, k))
    res['text_ssim'] = float(ssim_map(lo, ld)[txt].mean())
    bo, bd = lo < box(lo, 9) - 12, ld < box(lo, 9) - 12     # dark strokes, same threshold surface for both
    bo2, bd2 = lo > box(lo, 9) + 12, ld > box(lo, 9) + 12
    res['glyph_flip'] = float(100 * np.mean(((bo != bd) | (bo2 != bd2))[txt]))
    res['text_frac'] = float(100 * txt.mean())
  else:
    res['text_ssim'], res['glyph_flip'], res['text_frac'] = 1.0, 0.0, 0.0
  return res


def crop_sheet_region(lo_rgb, size=72):
  """Top-left corner of the size x size window with the highest edge density."""
  gy, gx = np.gradient(lo_rgb)
  e = (np.hypot(gx, gy) > 40).astype(np.float64)
  s = box(e, size) * size * size
  h, w = e.shape
  best, at = -1, (0, 0)
  for y in range(0, h - size + 1, 4):
    for x in range(0, w - size + 1, 4):
      v = s[y + size // 2, x + size // 2]
      if v > best: best, at = v, (y, x)
  return at


def noref(rgba):
  """No-reference measures of one image (composited over white, luma unless noted):
  sharpness  variance of the 4-neighbour Laplacian (interior pixels)
  acutance   mean gradient magnitude on the image's own edge pixels (gradient > 40)
  blockiness mean |step| across 4-px grid lines / mean |step| between other neighbours (1 = no grid)
  colours    number of distinct RGB colours"""
  rgb = over_white(rgba); l = luma(rgb)
  lap = 4 * l[1:-1, 1:-1] - l[:-2, 1:-1] - l[2:, 1:-1] - l[1:-1, :-2] - l[1:-1, 2:]
  gy, gx = np.gradient(l); g = np.hypot(gx, gy); e = g > 40
  dx, dy = np.abs(np.diff(l, axis=1)), np.abs(np.diff(l, axis=0))
  onx, ony = (np.arange(l.shape[1] - 1) % 4) == 3, (np.arange(l.shape[0] - 1) % 4) == 3
  grid = np.concatenate([dx[:, onx].ravel(), dy[ony, :].ravel()]); inner = np.concatenate([dx[:, ~onx].ravel(), dy[~ony, :].ravel()])
  q = np.rint(rgb).astype(np.int64)
  return dict(sharpness=float(lap.var()), acutance=float(g[e].mean()) if e.any() else 0.0,
              blockiness=float(grid.mean() / max(inner.mean(), 1e-9)), colours=int(len(np.unique(q[..., 0] << 16 | q[..., 1] << 8 | q[..., 2]))))
