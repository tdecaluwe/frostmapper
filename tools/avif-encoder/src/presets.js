// Per-layer encoder presets, chosen from the native sweeps in results/ (see README).
// tune 0 = PSNR tuning and cdef 1 gave lower line error and less ringing than the
// SSIM default at equal bytes on all four providers; speed 7 is the last speed
// before libaom's quality cliff (speed 8: ~3x ringing). keepRatio = keep the
// original file unless the AVIF is at most that many percent of its size.
// SPDX-License-Identifier: BSD-2-Clause
const base = {speed: 7, tuneScreen: 1, intrabc: 0, matrix: 6, subsample: 0, tune: 0, cdef: 1}
export const PRESETS = {
  default: {...base, quality: 75, keepRatio: 90},
  // ~21% of the original PNG; transparent borders are kept exact (lossless alpha).
  kartverket: {...base, quality: 75, keepRatio: 90},
  // 256-colour palette PNGs are already small: ~66% at q65, keep if less than 15% smaller.
  otm: {...base, quality: 65, keepRatio: 85},
  ign: {...base, quality: 75, keepRatio: 90},
  // Already-lossy JPEG: only store the AVIF if it is at least 25% smaller.
  swisstopo: {...base, quality: 65, keepRatio: 75},
  // Slower and cleaner (about 2x the encode time): speed 6.
  clean: {...base, quality: 75, speed: 6, keepRatio: 90},
}
