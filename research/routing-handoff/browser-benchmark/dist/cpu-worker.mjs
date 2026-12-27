import { checksum, eliminate, makeTile } from "./kernel.mjs";

self.onmessage = ({ data: { id, side, seed, keepInput } }) => {
  try {
    const start = performance.now();
    const { n, pivots, data } = makeTile(side, seed);
    if (id === 0) {
      eliminate(data, n, pivots);
      self.postMessage({ id });
      return;
    }
    const expected = keepInput ? data.slice() : data;
    const setupMs = performance.now() - start;
    const cpuStart = performance.now();
    eliminate(expected, n, pivots);
    const computeMs = performance.now() - cpuStart;
    const result = { id, n, pivots, setupMs, computeMs, checksum: checksum(expected) };
    if (keepInput) {
      result.input = data.buffer;
      result.expected = expected.buffer;
      self.postMessage(result, [result.input, result.expected]);
    } else self.postMessage(result);
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
