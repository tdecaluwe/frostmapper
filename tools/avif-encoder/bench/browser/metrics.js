// JS port of ../metrics.py (same definitions; parity-checked with parity_metrics.mjs).
// Inputs are RGBA Uint8 arrays of size w*h*4; tiles are composited over white before comparison.
//   psnr, ssim          global, on luma (BT.601)
//   de_mean, de_p99     CIEDE2000 over all pixels
//   line_de             mean dE00 on edge pixels (luma gradient > 40)
//   edge_ret            mean 3x3 range of output / original on edge pixels
//   ringing             mean increase of 3x3 std in flat original pixels within 3 px of an edge
//   stray               % of flat original pixels (3x3 std < 1.5) whose output 3x3 std exceeds 4
//   text_ssim, glyph_flip   local SSIM and % of stroke pixels that flip, on stroke-dense (text) regions
// SPDX-License-Identifier: BSD-2-Clause

function overWhite(rgba, n) {
  const o = new Float64Array(n * 3)
  for (let i = 0; i < n; i++) {
    const a = rgba[4 * i + 3] / 255
    for (let c = 0; c < 3; c++) o[3 * i + c] = rgba[4 * i + c] * a + 255 * (1 - a)
  }
  return o
}
const lumaOf = (rgb, n) => { const l = new Float64Array(n); for (let i = 0; i < n; i++) l[i] = rgb[3 * i] * 0.299 + rgb[3 * i + 1] * 0.587 + rgb[3 * i + 2] * 0.114; return l }

function toLab(rgb, n) {
  const lab = new Float64Array(n * 3), lin = c => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  const f = t => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116
  for (let i = 0; i < n; i++) {
    const r = lin(rgb[3 * i]), g = lin(rgb[3 * i + 1]), b = lin(rgb[3 * i + 2])
    const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047, Y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b,
      Z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883
    const fx = f(X), fy = f(Y), fz = f(Z)
    lab[3 * i] = 116 * fy - 16; lab[3 * i + 1] = 500 * (fx - fy); lab[3 * i + 2] = 200 * (fy - fz)
  }
  return lab
}

const D = Math.PI / 180, deg = r => r / D, mod360 = x => ((x % 360) + 360) % 360
function ciede2000(L1, a1, b1, L2, a2, b2) {
  const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cb = (C1 + C2) / 2
  const G = 0.5 * (1 - Math.sqrt(Cb ** 7 / (Cb ** 7 + 25 ** 7)))
  const a1p = (1 + G) * a1, a2p = (1 + G) * a2, C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2)
  const h1p = mod360(deg(Math.atan2(b1, a1p))), h2p = mod360(deg(Math.atan2(b2, a2p)))
  const dLp = L2 - L1, dCp = C2p - C1p
  let dh = h2p - h1p; dh = dh > 180 ? dh - 360 : dh < -180 ? dh + 360 : dh
  if (C1p * C2p === 0) dh = 0
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dh * D / 2)
  const Lbp = (L1 + L2) / 2, Cbp = (C1p + C2p) / 2, hs = h1p + h2p
  let hb = Math.abs(h1p - h2p) <= 180 ? hs / 2 : hs < 360 ? (hs + 360) / 2 : (hs - 360) / 2
  if (C1p * C2p === 0) hb = hs
  const T = 1 - 0.17 * Math.cos((hb - 30) * D) + 0.24 * Math.cos(2 * hb * D) + 0.32 * Math.cos((3 * hb + 6) * D) - 0.20 * Math.cos((4 * hb - 63) * D)
  const dth = 30 * Math.exp(-(((hb - 275) / 25) ** 2)), Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7))
  const Sl = 1 + 0.015 * (Lbp - 50) ** 2 / Math.sqrt(20 + (Lbp - 50) ** 2), Sc = 1 + 0.045 * Cbp, Sh = 1 + 0.015 * Cbp * T
  const Rt = -Math.sin(2 * dth * D) * Rc
  return Math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh))
}

// k x k box mean with edge replication (as np.pad mode='edge' + cumsum in metrics.py)
function box(x, w, h, k) {
  const p = k >> 1, o = new Float64Array(w * h), cl = (v, m) => v < 0 ? 0 : v >= m ? m - 1 : v
  const tmp = new Float64Array(w * h)
  for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) { let s = 0; for (let d = -p; d <= p; d++) s += x[y * w + cl(i + d, w)]; tmp[y * w + i] = s }
  for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) { let s = 0; for (let d = -p; d <= p; d++) s += tmp[cl(y + d, h) * w + i]; o[y * w + i] = s / (k * k) }
  return o
}
// 3x3 window range and (population) std with edge replication
function win3(x, w, h) {
  const rng = new Float64Array(w * h), std = new Float64Array(w * h), cl = (v, m) => v < 0 ? 0 : v >= m ? m - 1 : v
  for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) {
    let mn = Infinity, mx = -Infinity, s = 0, s2 = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const v = x[cl(y + dy, h) * w + cl(i + dx, w)]; mn = Math.min(mn, v); mx = Math.max(mx, v); s += v; s2 += v * v
    }
    rng[y * w + i] = mx - mn; const m = s / 9; std[y * w + i] = Math.sqrt(Math.max(0, s2 / 9 - m * m))
  }
  return {rng, std}
}
function dilate(m, w, h, r) {
  let a = m
  for (let k = 0; k < r; k++) {
    const b = new Uint8Array(w * h)
    for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) {
      let v = 0
      for (let dy = -1; dy <= 1 && !v; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = y + dy, xx = i + dx
        if (yy >= 0 && yy < h && xx >= 0 && xx < w && a[yy * w + xx]) { v = 1; break }
      }
      b[y * w + i] = v
    }
    a = b
  }
  return a
}
function ssimMap(a, b, w, h, k, c1, c2) {
  const ma = box(a, w, h, k), mb = box(b, w, h, k), n = w * h
  const aa = new Float64Array(n), bb = new Float64Array(n), ab = new Float64Array(n)
  for (let i = 0; i < n; i++) { aa[i] = a[i] * a[i]; bb[i] = b[i] * b[i]; ab[i] = a[i] * b[i] }
  const saa = box(aa, w, h, k), sbb = box(bb, w, h, k), sab = box(ab, w, h, k), out = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const va = saa[i] - ma[i] ** 2, vb = sbb[i] - mb[i] ** 2, cov = sab[i] - ma[i] * mb[i]
    out[i] = ((2 * ma[i] * mb[i] + c1) * (2 * cov + c2)) / ((ma[i] ** 2 + mb[i] ** 2 + c1) * (va + vb + c2))
  }
  return out
}
function percentile(arr, q) {   // numpy default (linear)
  const s = Float64Array.from(arr).sort(), pos = (s.length - 1) * q / 100, lo = Math.floor(pos), hi = Math.ceil(pos)
  return s[lo] + (s[hi] - s[lo]) * (pos - lo)
}

export function evaluate(orig, out, w = 256, h = 256) {
  const n = w * h, o = overWhite(orig, n), d = overWhite(out, n), lo = lumaOf(o, n), ld = lumaOf(d, n)
  let se = 0; for (let i = 0; i < 3 * n; i++) se += (o[i] - d[i]) ** 2
  const mse = se / (3 * n), res = {psnr: mse === 0 ? 99 : 10 * Math.log10(255 ** 2 / mse)}
  const sm = ssimMap(lo, ld, w, h, 7, (0.01 * 255) ** 2, (0.03 * 255) ** 2); res.ssim = sm.reduce((a, b) => a + b, 0) / n
  const la = toLab(o, n), lb = toLab(d, n), de = new Float64Array(n)
  for (let i = 0; i < n; i++) de[i] = ciede2000(la[3 * i], la[3 * i + 1], la[3 * i + 2], lb[3 * i], lb[3 * i + 1], lb[3 * i + 2])
  res.de_mean = de.reduce((a, b) => a + b, 0) / n; res.de_p99 = percentile(de, 99)
  const edge = new Uint8Array(n)   // np.gradient: central differences, one-sided at the borders
  for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) {
    const gx = i === 0 ? lo[y * w + 1] - lo[y * w] : i === w - 1 ? lo[y * w + i] - lo[y * w + i - 1] : (lo[y * w + i + 1] - lo[y * w + i - 1]) / 2
    const gy = y === 0 ? lo[w + i] - lo[i] : y === h - 1 ? lo[y * w + i] - lo[(y - 1) * w + i] : (lo[(y + 1) * w + i] - lo[(y - 1) * w + i]) / 2
    edge[y * w + i] = Math.hypot(gx, gy) > 40 ? 1 : 0
  }
  const mean = (v, m) => { let s = 0, c = 0; for (let i = 0; i < n; i++) if (m[i]) { s += v(i); c++ } return c ? s / c : null }
  const ne = edge.reduce((a, b) => a + b, 0)
  res.line_de = ne ? mean(i => de[i], edge) : 0
  const wo = win3(lo, w, h), wd = win3(ld, w, h)
  res.edge_ret = ne ? mean(i => wd.rng[i], edge) / Math.max(mean(i => wo.rng[i], edge), 1e-9) : 1
  const flat = new Uint8Array(n); for (let i = 0; i < n; i++) flat[i] = wo.std[i] < 1.5 ? 1 : 0
  const de3 = dilate(edge, w, h, 3), near = new Uint8Array(n); for (let i = 0; i < n; i++) near[i] = de3[i] & flat[i]
  res.ringing = mean(i => wd.std[i] - wo.std[i], near) ?? 0
  res.stray = flat.some(v => v) ? 100 * mean(i => (wd.std[i] > 4 ? 1 : 0), flat) : 0
  const ed = box(Float64Array.from(edge), w, h, 9), de2 = dilate(edge, w, h, 2), txt = new Uint8Array(n)
  let nt = 0; for (let i = 0; i < n; i++) { txt[i] = de2[i] && ed[i] > 0.12 ? 1 : 0; nt += txt[i] }
  if (nt > 50) {
    const ts = ssimMap(lo, ld, w, h, 5, 6.5, 58.5); res.text_ssim = mean(i => ts[i], txt)
    const b9 = box(lo, w, h, 9)
    res.glyph_flip = 100 * mean(i => ((lo[i] < b9[i] - 12) !== (ld[i] < b9[i] - 12) || (lo[i] > b9[i] + 12) !== (ld[i] > b9[i] + 12)) ? 1 : 0, txt)
  } else { res.text_ssim = 1; res.glyph_flip = 0 }
  return res
}

// No-reference measures of one image (port of metrics.noref): sharpness (variance of the 4-neighbour Laplacian),
// acutance (mean gradient magnitude on the image's own edges), blockiness (mean |step| across 4-px grid lines /
// other neighbours; 1 = no grid), colours (distinct RGB colours after compositing over white).
export function noref(rgba, w = 256, h = 256) {
  const n = w * h, rgb = overWhite(rgba, n), l = lumaOf(rgb, n)
  let s = 0, s2 = 0, m = 0
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const v = 4 * l[y * w + x] - l[(y - 1) * w + x] - l[(y + 1) * w + x] - l[y * w + x - 1] - l[y * w + x + 1]; s += v; s2 += v * v; m++
  }
  const sharpness = s2 / m - (s / m) ** 2
  let ge = 0, ne = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gx = x === 0 ? l[y * w + 1] - l[y * w] : x === w - 1 ? l[y * w + x] - l[y * w + x - 1] : (l[y * w + x + 1] - l[y * w + x - 1]) / 2
    const gy = y === 0 ? l[w + x] - l[x] : y === h - 1 ? l[y * w + x] - l[(y - 1) * w + x] : (l[(y + 1) * w + x] - l[(y - 1) * w + x]) / 2
    const g = Math.hypot(gx, gy); if (g > 40) { ge += g; ne++ }
  }
  let gs = 0, gn = 0, is = 0, inn = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w - 1; x++) { const d = Math.abs(l[y * w + x + 1] - l[y * w + x]); if (x % 4 === 3) { gs += d; gn++ } else { is += d; inn++ } }
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w; x++) { const d = Math.abs(l[(y + 1) * w + x] - l[y * w + x]); if (y % 4 === 3) { gs += d; gn++ } else { is += d; inn++ } }
  const rint = v => { const f = Math.floor(v), r = v - f; return r > 0.5 || (r === 0.5 && f % 2) ? f + 1 : f }   // numpy rint (half to even)
  const seen = new Set(); for (let i = 0; i < n; i++) seen.add(rint(rgb[3 * i]) << 16 | rint(rgb[3 * i + 1]) << 8 | rint(rgb[3 * i + 2]))
  return {sharpness, acutance: ne ? ge / ne : 0, blockiness: gs / gn / Math.max(is / inn, 1e-9), colours: seen.size}
}
