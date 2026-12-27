import { BLOCK, makeTile } from "./kernel.mjs";

const shaderUrl = new URL("./eliminate.wgsl", import.meta.url);

export async function openGpu() {
  if (!navigator.gpu) throw new Error("This browser does not expose WebGPU");
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("No WebGPU adapter was available");
  const details = adapter.info;
  const timestamps = adapter.features.has("timestamp-query");
  const device = await adapter.requestDevice({
    requiredFeatures: timestamps ? ["timestamp-query"] : [],
  });
  const compilationStart = performance.now();
  try {
    const response = await fetch(shaderUrl);
    if (!response.ok) throw new Error("Could not load the benchmark shader");
    const shader = device.createShaderModule({ code: await response.text(), label: "Blocked min-plus elimination" });
    const diagnostics = await shader.getCompilationInfo();
    const errors = diagnostics.messages.filter(m => m.type === "error");
    if (errors.length) throw new Error(errors.map(m => m.message).join("; "));
    const layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 16 } },
    ] });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: shader, entryPoint: "eliminate" },
    });
    const setupMs = performance.now() - compilationStart;
    const gpu = {
      adapter: { vendor: details?.vendor ?? "", architecture: details?.architecture ?? "",
        device: details?.device ?? "", description: details?.description ?? "",
        isFallbackAdapter: details?.isFallbackAdapter ?? null },
      setupMs,
      timestampQuery: timestamps,
      blockSize: BLOCK,
      close: () => device.destroy(),
      run: (data, n, pivots) => runTile(device, layout, pipeline, timestamps, data, n, pivots),
    };
    const warm = makeTile(16, 1);
    await gpu.run(warm.data, warm.n, warm.pivots);
    return gpu;
  } catch (error) {
    device.destroy();
    throw error;
  }
}

export function stagePlan(n, pivots, stride) {
  const rounds = pivots / BLOCK;
  const blocks = n / BLOCK;
  const uniforms = new Uint32Array(rounds * 3 * stride / 4);
  const stages = [];
  for (let k = 0; k < rounds; k++) {
    for (let phase = 0; phase < 3; phase++) {
      const offset = (k * 3 + phase) * stride;
      uniforms.set([n, k, phase, 0], offset / 4);
      stages.push({ offset, x: phase === 0 ? 1 : blocks - 1, y: phase === 0 ? 1 : phase === 1 ? 2 : blocks - 1 });
    }
  }
  return { uniforms, stages };
}

async function runTile(device, layout, pipeline, timestamps, data, n, pivots) {
  const started = performance.now();
  const resources = [];
  const buffer = options => {
    const result = device.createBuffer(options);
    resources.push(result);
    return result;
  };
  const alignment = device.limits.minUniformBufferOffsetAlignment;
  const stride = Math.ceil(16 / alignment) * alignment;
  const { uniforms, stages } = stagePlan(n, pivots, stride);
  const matrix = buffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const params = buffer({ size: uniforms.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const readback = buffer({ size: data.byteLength, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const query = timestamps ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
  if (query) resources.push(query);
  try {
    const bind = device.createBindGroup({ layout, entries: [
      { binding: 0, resource: { buffer: matrix } },
      { binding: 1, resource: { buffer: params, size: 16 } },
    ] });
    const setupMs = performance.now() - started;

    const uploadStart = performance.now();
    device.queue.writeBuffer(matrix, 0, data);
    device.queue.writeBuffer(params, 0, uniforms);
    await device.queue.onSubmittedWorkDone();
    const uploadMs = performance.now() - uploadStart;

    const encodeStart = performance.now();
    const commands = device.createCommandEncoder();
    const pass = commands.beginComputePass(query ? { timestampWrites: {
      querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1,
    } } : {});
    pass.setPipeline(pipeline);
    for (const { offset, x, y } of stages) {
      pass.setBindGroup(0, bind, [offset]);
      pass.dispatchWorkgroups(x, y);
    }
    pass.end();
    const encoded = commands.finish();
    const encodeMs = performance.now() - encodeStart;

    const computeStart = performance.now();
    device.queue.submit([encoded]);
    await device.queue.onSubmittedWorkDone();
    const computeWallMs = performance.now() - computeStart;

    const readStart = performance.now();
    const output = device.createCommandEncoder();
    output.copyBufferToBuffer(matrix, 0, readback, 0, data.byteLength);
    let timerBuffer;
    if (query) {
      const resolve = buffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      timerBuffer = buffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      output.resolveQuerySet(query, 0, 2, resolve, 0);
      output.copyBufferToBuffer(resolve, 0, timerBuffer, 0, 16);
    }
    device.queue.submit([output.finish()]);
    await Promise.all([readback.mapAsync(GPUMapMode.READ), ...(timerBuffer ? [timerBuffer.mapAsync(GPUMapMode.READ)] : [])]);
    const dataOut = new Uint32Array(readback.getMappedRange()).slice();
    let deviceMs = null;
    if (timerBuffer) {
      const [start, end] = new BigUint64Array(timerBuffer.getMappedRange());
      if (end > start) deviceMs = Number(end - start) / 1e6;
      timerBuffer.unmap();
    }
    readback.unmap();
    return { data: dataOut, setupMs, uploadMs, encodeMs, computeWallMs, deviceMs,
      readbackMs: performance.now() - readStart, totalMs: performance.now() - started,
      dispatches: stages.length, matrixBytes: data.byteLength };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
