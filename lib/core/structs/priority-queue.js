/**
 * A binary-heap priority queue ordered by `comesFirst(a, b)`: true when `a`
 * should be popped before `b`.
 */
export class PriorityQueue {
  items = []

  /** A queue that pops the item with the lowest `priority(item)` (a number) first. */
  static numeric(priority) {
    return new PriorityQueue((a, b) => priority(a) < priority(b))
  }

  constructor(comesFirst) {
    if (typeof comesFirst !== 'function') throw Error('PriorityQueue requires a comesFirst(a, b) function')
    this.comesFirst = comesFirst
  }

  get size() {
    return this.items.length
  }

  push(item) {
    const items = this.items, comesFirst = this.comesFirst
    let i = items.length
    items.push(item)
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!comesFirst(item, items[parent])) break
      items[i] = items[parent]
      i = parent
    }
    items[i] = item
  }

  /** Removes and returns the first item, or undefined when empty. */
  pop() {
    const items = this.items, comesFirst = this.comesFirst, first = items[0], last = items.pop()
    if (!items.length) return first
    let i = 0
    while (2 * i + 1 < items.length) {
      let child = 2 * i + 1
      if (child + 1 < items.length && comesFirst(items[child + 1], items[child])) child++
      if (!comesFirst(items[child], last)) break
      items[i] = items[child]
      i = child
    }
    items[i] = last
    return first
  }
}
