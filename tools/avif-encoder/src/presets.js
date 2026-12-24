// Per-layer encoder presets, chosen from the native sweeps in results/ (see README).
// The encoder configuration is fixed (speed 7, screen tuning, PSNR tuning, CDEF; chosen from the
// native sweeps, see README); only the quality and keepRatio vary: `quality` for libaom
// and the older tiny build, `db` for the three-price build. keepRatio = keep the
// original file unless the AVIF is at most that many percent of its size.
// SPDX-License-Identifier: BSD-2-Clause
export const PRESETS = {
  default: {quality: 75, db: 38.5, keepRatio: 90},
  // ~21% of the original PNG; transparent borders are kept exact (lossless alpha).
  kartverket: {quality: 75, db: 38.5, keepRatio: 90},
  // 256-colour palette PNGs are already small: ~66% at q65, keep if less than 15% smaller.
  otm: {quality: 65, db: 36.5, keepRatio: 85},
  ign: {quality: 75, db: 38.5, keepRatio: 90},
  // Already-lossy JPEG: only store the AVIF if it is at least 25% smaller.
  swisstopo: {quality: 65, db: 36.5, keepRatio: 75},
}
