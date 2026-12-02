/** A binary min-heap ordered by `comesFirst(a, b)` (true when a pops before b). */
export class MinHeap {
  items = []

  /** Orders [priority, tiebreak, …] tuples: by priority, then tiebreak. */
  static byPriority(a, b) {
    return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
  }

  constructor(comesFirst = MinHeap.byPriority) {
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
