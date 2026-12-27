export const BLOCK = 16;
export const INF = 0x3fffffff;
export const BENCHMARK = "frostmapper-shortcut-min-plus-v1";

export function makeTile(side, seed) {
  // The top-level square merge has 4*side boundary entries and side-1
  // separator entries. Place the separator first and pad it by one isolated
  // vertex so every GPU workgroup owns a complete block.
  const n = 5 * side;
  const pivots = side;
  const padding = pivots - 1;
  const data = new Uint32Array(n * n);
  data.fill(INF);
  let state = seed >>> 0;
  for (let i = 0; i < n; i++) {
    data[i * n + i] = 0;
    if (i === padding) continue;
    for (let j = i + 1; j < n; j++) {
      if (j === padding) continue;
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      // Two child regions share separator vertices. Their outer boundaries
      // have no direct links to one another before eliminating the separator.
      const crossChild = i >= pivots && i < 3 * side && j >= 3 * side;
      if (crossChild || (state & 7) === 0) continue;
      const along = Math.abs(i - j);
      const weight = 12 + 8 * along + ((state >>> 17) & 16383);
      data[i * n + j] = weight;
      data[j * n + i] = weight;
    }
  }
  return { n, pivots, data };
}

export function eliminate(data, n, pivots) {
  for (let k = 0; k < pivots; k++) {
    const pivot = k * n;
    for (let i = 0; i < n; i++) {
      const row = i * n;
      const first = data[row + k];
      if (i === k || first === INF) continue;
      for (let j = 0; j < n; j++) {
        const next = first + data[pivot + j];
        if (next < data[row + j]) data[row + j] = next;
      }
    }
  }
}

export function checksum(data) {
  let hash = 0x811c9dc5;
  for (const value of data) hash = Math.imul(hash ^ value, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function compare(expected, actual) {
  if (actual.length !== expected.length) throw new Error("Matrix sizes differ");
  let mismatches = 0;
  let firstMismatch = null;
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] === actual[i]) continue;
    mismatches++;
    if (firstMismatch === null) firstMismatch = { index: i, cpu: expected[i], gpu: actual[i] };
  }
  return { checkedEntries: expected.length, equal: mismatches === 0, mismatches, firstMismatch };
}
