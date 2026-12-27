import {TILE} from "./route-engine.mjs";

const INPUT_TARGET_BYTES=32*1024*1024;
const rasterShader = /* wgsl */ `
const TILE: u32 = ${TILE}u;
struct Layout { width: u32, rows: u32, across: u32, firstTileRow: u32 }
@group(0) @binding(0) var<storage,read> heights: array<f32>;
@group(0) @binding(1) var<storage,read_write> result: array<f32>;
@group(0) @binding(2) var<uniform> dims: Layout;
var<workgroup> low: array<f32, 128>;
var<workgroup> high: array<f32, 128>;
@compute @workgroup_size(128)
fn main(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) tile: vec3<u32>) {
  var lo = 3.402823e38;
  var hi = -3.402823e38;
  let firstX = tile.x*TILE;
  let firstY = tile.y*TILE;
  let endX = min(TILE, dims.width-firstX);
  let endY = min(TILE, dims.rows-firstY);
  // Interior and edge tiles use the same reduction. The last row and
  // column load only the samples that exist in the raster.
  for(var y=0u; y<endY; y++) {
    let row = (firstY+y)*dims.width+firstX;
    for(var x=lane; x<endX; x+=128u) {
      let z = heights[row+x];
      lo = min(lo,z);
      hi = max(hi,z);
    }
  }
  low[lane] = lo;
  high[lane] = hi;
  workgroupBarrier();
  for(var w=64u; w>0u; w/=2u) {
    if(lane<w) {
      low[lane] = min(low[lane],low[lane+w]);
      high[lane] = max(high[lane],high[lane+w]);
    }
    workgroupBarrier();
  }
  if(lane==0u) {
    let i = 2u*((dims.firstTileRow+tile.y)*dims.across+tile.x);
    result[i] = low[0];
    result[i+1u] = high[0];
  }
}
`;

const packedShader=/* wgsl */ `
const TILE_VECTORS: u32 = ${TILE*TILE/4}u;
const LANES: u32 = 32u;
struct Layout { across: u32, firstTileRow: u32, unused0: u32, unused1: u32 }
@group(0) @binding(0) var<storage,read> heights: array<vec4<f32>>;
@group(0) @binding(1) var<storage,read_write> result: array<f32>;
@group(0) @binding(2) var<uniform> dims: Layout;
var<workgroup> low: array<f32, 32>;
var<workgroup> high: array<f32, 32>;
@compute @workgroup_size(32)
fn main(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) tile: vec3<u32>) {
  var lo=vec4<f32>(3.402823e38);
  var hi=vec4<f32>(-3.402823e38);
  let start=(tile.y*dims.across+tile.x)*TILE_VECTORS;
  for(var i=lane; i<TILE_VECTORS; i+=LANES) {
    let z=heights[start+i];
    lo=min(lo,z);
    hi=max(hi,z);
  }
  low[lane]=min(min(lo.x,lo.y),min(lo.z,lo.w));
  high[lane]=max(max(hi.x,hi.y),max(hi.z,hi.w));
  workgroupBarrier();
  for(var w=LANES/2u; w>0u; w/=2u) {
    if(lane<w) {
      low[lane]=min(low[lane],low[lane+w]);
      high[lane]=max(high[lane],high[lane+w]);
    }
    workgroupBarrier();
  }
  if(lane==0u) {
    let i=2u*((dims.firstTileRow+tile.y)*dims.across+tile.x);
    result[i]=low[0];
    result[i+1u]=high[0];
  }
}
`;

export function planTileBatches(n, limits, packed=false) {
  const across=Math.ceil(n/TILE);
  const hardLimit=Math.min(limits.maxBufferSize,limits.maxStorageBufferBindingSize);
  const rowBytes=packed?across*TILE*TILE*4:n*Math.min(n,TILE)*4;
  if(hardLimit<rowBytes || across>limits.maxComputeWorkgroupsPerDimension) {
    throw new Error("This WebGPU device cannot fit one row of terrain tiles.");
  }
  const rowsPerBatch=Math.min(across,limits.maxComputeWorkgroupsPerDimension,
    Math.max(1,Math.floor(Math.min(INPUT_TARGET_BYTES,hardLimit)/rowBytes)));
  const batches=[];
  for(let tileRow=0;tileRow<across;tileRow+=rowsPerBatch) {
    const row=tileRow*TILE;
    const tileRows=Math.min(rowsPerBatch,across-tileRow);
    batches.push({tileRow,tileRows,row,rows:Math.min(n-row,tileRows*TILE)});
  }
  return {across,batches,inputBytes:packed?rowBytes*rowsPerBatch:n*Math.min(n,rowsPerBatch*TILE)*4};
}

export async function gpuTileRanges(z,n,progress=()=>{},packed=false) {
  const began=performance.now();
  const adapter=await globalThis.navigator?.gpu?.requestAdapter();
  if(!adapter) throw new Error("WebGPU adapter unavailable in this browser.");
  const timestamps=adapter.features.has("timestamp-query");
  const device=await adapter.requestDevice({requiredFeatures:timestamps?["timestamp-query"]:[]});
  const U=GPUBufferUsage;
  device.pushErrorScope("validation");
  let scoped=true;
  try {
    const {across,batches,inputBytes}=planTileBatches(n,device.limits,packed);
    const byteSize=across*across*8;
    const timestampBytes=timestamps?batches.length*16:0;
    const pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:packed?packedShader:rasterShader}),entryPoint:"main"}});
    const input=device.createBuffer({size:inputBytes,usage:U.STORAGE|U.COPY_DST});
    const output=device.createBuffer({size:byteSize,usage:U.STORAGE|U.COPY_SRC});
    const layout=device.createBuffer({size:16,usage:U.UNIFORM|U.COPY_DST});
    const query=timestamps?device.createQuerySet({type:"timestamp",count:batches.length*2}):null;
    const resolve=query?device.createBuffer({size:timestampBytes,usage:U.QUERY_RESOLVE|U.COPY_SRC}):null;
    const read=device.createBuffer({size:byteSize+timestampBytes,usage:U.COPY_DST|U.MAP_READ});
    const bind=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[input,output,layout].map((buffer,binding)=>({binding,resource:{buffer}}))});
    const metrics={setupMs:performance.now()-began,uploadEnqueueMs:0,encodeMs:0,deviceComputeMs:null,
      gpuWorkWallMs:0,finalReadbackWaitMs:0,dispatches:batches.length,queueWaits:batches.length-1,
      readbacks:1,tiles:across*across,uploadedBytes:z.byteLength,peakInputBufferBytes:inputBytes,
      sampleLayout:packed?"tile-major":"row-major",
      adapter:{vendor:adapter.info?.vendor??"",architecture:adapter.info?.architecture??"",device:adapter.info?.device??"",description:adapter.info?.description??""}};
    const workBegan=performance.now();
    for(const [i,batch] of batches.entries()) {
      const uploadBegan=performance.now();
      const samplesPerTileRow=across*TILE*TILE;
      const samples=packed?z.subarray(batch.tileRow*samplesPerTileRow,(batch.tileRow+batch.tileRows)*samplesPerTileRow)
        :z.subarray(batch.row*n,(batch.row+batch.rows)*n);
      device.queue.writeBuffer(input,0,samples);
      device.queue.writeBuffer(layout,0,packed?new Uint32Array([across,batch.tileRow,0,0])
        :new Uint32Array([n,batch.rows,across,batch.tileRow]));
      metrics.uploadEnqueueMs+=performance.now()-uploadBegan;

      const encodeBegan=performance.now();
      const last=i===batches.length-1;
      const commands=device.createCommandEncoder();
      const pass=commands.beginComputePass(query?{timestampWrites:{querySet:query,beginningOfPassWriteIndex:i*2,endOfPassWriteIndex:i*2+1}}:{});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,bind);
      pass.dispatchWorkgroups(across,batch.tileRows);
      pass.end();
      if(last) {
        commands.copyBufferToBuffer(output,0,read,0,byteSize);
        if(query) {
          commands.resolveQuerySet(query,0,batches.length*2,resolve,0);
          commands.copyBufferToBuffer(resolve,0,read,byteSize,timestampBytes);
        }
      }
      device.queue.submit([commands.finish()]);
      metrics.encodeMs+=performance.now()-encodeBegan;
      if(!last) {
        // Reuse the same input allocation without queuing staging uploads
        // for the entire raster on devices with limited memory.
        await device.queue.onSubmittedWorkDone();
        progress((batch.tileRow+batch.tileRows)*across);
      }
    }
    const readBegan=performance.now();
    await read.mapAsync(GPUMapMode.READ);
    const mapped=read.getMappedRange();
    const ranges=new Float32Array(mapped,0,across*across*2).slice();
    if(query) {
      const stamps=new BigUint64Array(mapped,byteSize,timestampBytes/8);
      let elapsed=0n;
      for(let i=0;i<stamps.length;i+=2) {
        if(stamps[i+1]>stamps[i])elapsed+=stamps[i+1]-stamps[i];
      }
      if(elapsed>0n)metrics.deviceComputeMs=Number(elapsed)/1e6;
    }
    read.unmap();
    metrics.finalReadbackWaitMs=performance.now()-readBegan;
    metrics.gpuWorkWallMs=performance.now()-workBegan;
    const error=await device.popErrorScope();
    scoped=false;
    if(error)throw error;
    metrics.totalMs=performance.now()-began;
    progress(across*across);
    return {ranges,metrics};
  } finally {
    if(scoped) await device.popErrorScope().catch(()=>{});
    device.destroy();
  }
}
