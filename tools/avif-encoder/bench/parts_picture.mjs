// SPDX-License-Identifier: BSD-2-Clause
// A made-up map for test_parts: shaded relief, flat areas with thin lines, and noise.
export function picture(width, height, alpha) {
  const rgba = new Uint8Array(4 * width * height)
  for (let y = 0; y < height; ++y) for (let x = 0; x < width; ++x) {
    const relief = 40 * Math.sin(x / 19 + y / 31) + 25 * Math.sin(y / 9 - x / 47), noise = Math.imul(x * 73 + y * 1009, 0x9E3779B1) >>> 28
    const flat = (x >> 6) + (y >> 6) & 1, line = Math.abs((x * 3 + y * 2) % 97 - 48) < 2 || y % 41 === 0
    const color = flat ? line ? [120, 60, 30] : (x >> 4) + (y >> 5) & 1 ? [236, 240, 216] : [200, 225, 190] : [150 + relief, 160 + relief * .8 + noise, 130 + relief / 2]
    rgba.set([...color.map(Math.round), alpha ? Math.min(255, x * 3 + (y >> 3)) : 255], 4 * (y * width + x))
  }
  return {width, height, alpha, rgba}
}
