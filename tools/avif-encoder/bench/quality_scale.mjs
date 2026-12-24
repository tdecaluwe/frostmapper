// The 0 to 100 scale of older versions and of libaom, for comparisons (quality_scale.h).
const table = new URL('quality_scale.inc', import.meta.url)
const db = (table.protocol === 'file:' ? (await import('node:fs')).readFileSync(table, 'utf8') : await (await fetch(table)).text()).split(',').map(Number)
// Encodes with either interface of a module `x`; alpha 100: exact.
export function encode(x, input, width, height, q, alpha, speed) {
  if (!x.fm_encode_db) return x.fm_encode_tuned(input, width, height, q, alpha, speed)
  return x.fm_encode_db(input, width, height, db[q] ?? 0, db[alpha] ?? 0, (q === 100 ? 1 : 0) + (alpha === 100 ? 2 : 0), speed)
}
// Options of encodeTile for either kind of module.
export const options = q => ({quality: q, db: db[q] ?? 0, lossless: q === 100})
