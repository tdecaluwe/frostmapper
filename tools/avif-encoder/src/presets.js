// Per-layer encoder presets (filled in from bench results; see docs).
// SPDX-License-Identifier: BSD-2-Clause
const base = {quality: 75, speed: 7, tuneScreen: 1, intrabc: 0, matrix: 6, subsample: 0}
export const PRESETS = {
  default: {...base},
  kartverket: {...base},
  otm: {...base},
  ign: {...base},
  swisstopo: {...base},
}
