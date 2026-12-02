/** A 32-bit hash of a pair of numbers (integers up to 2^53), for open-addressing tables. */
export class PairHash {
  static of(a, b) {
    let h = Math.imul(a | 0, 73856093) ^ Math.imul((a / 4294967296) | 0, 83492791) ^ Math.imul(b | 0, 19349663) ^ Math.imul((b / 4294967296) | 0, 2654435761)
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b)
    return (h ^ (h >>> 16)) >>> 0
  }
}
