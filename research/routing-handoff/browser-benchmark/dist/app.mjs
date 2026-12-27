import { BENCHMARK, checksum, compare } from "./kernel.mjs";
import { openGpu } from "./gpu.mjs";

const el = id => document.getElementById(id);
const state = { report: null, running: false, stop: false };
const rows = el("rows");
const fmt = value => value == null ? "—" : value >= 100 ? String(Math.round(value)) + " ms" : value.toFixed(1) + " ms";
const tileName = ({ side, sample }) => side + " × " + side + " · " + sample;

function makeCpu() {
  const worker = new Worker(new URL("./cpu-worker.mjs", import.meta.url), { type: "module" });
  let pending;
  worker.onmessage = ({ data }) => {
    if (data.error) pending.reject(new Error(data.error));
    else pending.resolve(data);
  };
  worker.onerror = event => pending?.reject(new Error(event.message || "The CPU worker could not start"));
  return {
    run: message => new Promise((resolve, reject) => {
      pending = { resolve, reject };
      worker.postMessage(message);
    }),
    close: () => worker.terminate(),
  };
}

function refresh() {
  const report = state.report;
  const ready = report?.tiles.length > 0;
  el("copy").disabled = !ready;
  el("download").disabled = !ready;
  el("inspect").hidden = !ready;
  if (ready) el("json").value = JSON.stringify(report, null, 2);
  el("progress").value = report.tiles.filter(tile => tile.status !== "running").length;
}

function showTile(row, tile) {
  const verify = tile.verification;
  const label = tile.status === "running" ? (tile.cpu ? "GPU running" : "CPU running") :
    verify?.equal ? "Exact match" : verify ? "Mismatch" : tile.gpuError ? "GPU failed" : "CPU only";
  const values = [tileName(tile), fmt(tile.cpu?.computeMs), fmt(tile.gpu?.computeWallMs),
    fmt(tile.gpu?.totalMs), label];
  for (let i = 0; i < values.length; i++) row.cells[i].textContent = values[i];
  row.cells[4].className = verify?.equal ? "good" : verify || tile.gpuError ? "bad" : "pending";
  if (tile.gpuError) row.cells[4].title = tile.gpuError;
  refresh();
}

async function run(event) {
  event.preventDefault();
  if (state.running) return;
  state.running = true;
  state.stop = false;
  const sides = el("size").value.split(",").map(Number);
  const repeats = Number(el("tiles").value);
  const total = sides.length * repeats;
  const report = state.report = {
    benchmark: BENCHMARK, schemaVersion: 1, startedAt: new Date().toISOString(),
    status: "running", fixture: "deterministic integer min-plus square separator",
    settings: { sides, tilesPerSide: repeats, cpuWorkers: 1 },
    device: { platform: navigator.userAgentData?.platform || navigator.platform || "unknown",
      logicalCores: navigator.hardwareConcurrency || null,
      adapter: null, webgpuApiPresent: Boolean(navigator.gpu) },
    tiles: [],
  };
  let cpu, gpu;
  el("export-status").textContent = "";
  for (const id of ["run", "size", "tiles"]) el(id).disabled = true;
  el("stop").hidden = false;
  el("stop").disabled = false;
  el("progress").max = total;
  el("progress").hidden = false;
  el("results-panel").hidden = true;
  el("empty").hidden = false;
  rows.replaceChildren();
  refresh();
  try {
    el("progress-text").textContent = "Preparing the benchmark…";
    cpu = makeCpu();
    await cpu.run({ id: 0, side: 16, seed: 1, keepInput: false });
    if (navigator.gpu) {
      try {
        gpu = await openGpu();
        report.device.adapter = gpu.adapter;
        report.gpuSetup = { compileAndSetupMs: gpu.setupMs, timestampQuery: gpu.timestampQuery, blockSize: gpu.blockSize };
        el("device").textContent = "WebGPU ready" + (gpu.adapter.description ? " · " + gpu.adapter.description : "");
      } catch (error) {
        report.device.gpuUnavailableReason = error.message;
        el("device").textContent = "WebGPU unavailable · CPU results only";
      }
    } else report.device.gpuUnavailableReason = "This browser does not expose WebGPU";

    for (const side of sides) {
      for (let sample = 1; sample <= repeats && !state.stop; sample++) {
        const id = report.tiles.length + 1;
        const seed = 1729 + side * 101 + sample;
        const tile = { id, side, sample, seed, status: "running" };
        report.tiles.push(tile);
        const row = rows.insertRow();
        for (let i = 0; i < 5; i++) row.insertCell();
        el("empty").hidden = true;
        el("results-panel").hidden = false;
        el("progress-text").textContent = "Tile " + id + " of " + total + " · CPU";
        showTile(row, tile);
        const ref = await cpu.run({ id, side, seed, keepInput: Boolean(gpu) });
        tile.matrixWidth = ref.n;
        tile.separatorPivots = ref.pivots - 1;
        tile.cpu = { fixtureAndSetupMs: ref.setupMs, computeMs: ref.computeMs, checksum: ref.checksum };
        if (gpu) {
          el("progress-text").textContent = "Tile " + id + " of " + total + " · WebGPU";
          showTile(row, tile);
          try {
            const { data, ...timings } = await gpu.run(new Uint32Array(ref.input), ref.n, ref.pivots);
            tile.gpu = { ...timings, checksum: checksum(data) };
            tile.verification = compare(new Uint32Array(ref.expected), data);
          } catch (error) {
            tile.gpuError = error.message;
            gpu.close();
            gpu = null;
            el("device").textContent = "WebGPU stopped · continuing on CPU";
          }
        }
        tile.status = "complete";
        showTile(row, tile);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    report.status = el("progress").value === total ? "complete" : "stopped";
    const finished = el("progress").value;
    el("progress-text").textContent = finished + " of " + total + " tiles finished" +
      (report.status === "stopped" ? " · stopped" : "");
  } catch (error) {
    report.status = "error";
    report.error = error.message;
    const tile = report.tiles.at(-1);
    if (tile?.status === "running") {
      tile.status = "error";
      rows.lastElementChild.cells[4].className = "bad";
      rows.lastElementChild.cells[4].textContent = "Run failed";
    }
    el("progress-text").textContent = error.message;
  } finally {
    report.finishedAt = new Date().toISOString();
    cpu?.close();
    gpu?.close();
    refresh();
    state.running = false;
    el("stop").hidden = true;
    for (const id of ["run", "size", "tiles"]) el(id).disabled = false;
  }
}

el("settings").addEventListener("submit", run);
el("stop").addEventListener("click", () => { state.stop = true; el("stop").disabled = true; });
el("device").textContent = navigator.gpu ? "WebGPU detected · adapter checked when the run starts" :
  "WebGPU unavailable · CPU results only";
el("copy").addEventListener("click", async () => {
  const text = JSON.stringify(state.report, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    el("export-status").textContent = "JSON copied.";
  } catch {
    el("inspect").open = true;
    el("json").focus();
    el("json").select();
    el("export-status").textContent = "JSON selected. Use your device’s Copy command.";
  }
});
el("download").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(state.report, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "frostmapper-gpu-benchmark.json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  el("export-status").textContent = "JSON download started.";
});
