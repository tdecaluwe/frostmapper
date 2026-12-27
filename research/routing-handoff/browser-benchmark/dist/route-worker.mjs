import {TILE,cpuTileRanges,cpuPackedTileRanges,endpoints,createRouteRunner} from "./route-engine.mjs";

const reference=[3.46306010022e283,53989518.8744,13106807.1391,250741789.205,53976793.3097,
  5.66744724234e52,1017019794.13,105953.520206,92861532.2515,29114.9951035,53719054.0934,76192.1047021];
const send=(type,fields={},transfer=[])=>postMessage({type,...fields},transfer);

function readDelta(bytes,i,count) {
  return bytes[i]|bytes[i+count]<<8|bytes[i+2*count]<<16|bytes[i+3*count]<<24;
}

function decodeRasterRows(bits,bytes,chunk,n) {
  const count=chunk.rows*n;
  let target=chunk.row*n;
  for(let i=0;i<count;) {
    let previous=0;
    const rowEnd=i+n;
    for(;i<rowEnd;i++) {
      previous=(previous+readDelta(bytes,i,count))>>>0;
      bits[target++]=previous;
    }
  }
}

function decodePackedTiles(bits,bytes,chunk,n,across) {
  const tileSamples=TILE*TILE;
  let i=0;
  for(let y=chunk.tileRow;y<chunk.tileRow+chunk.tileRows;y++) {
    const height=Math.min(TILE,n-y*TILE);
    for(let x=0;x<across;x++) {
      const width=Math.min(TILE,n-x*TILE);
      const target=(y*across+x)*tileSamples;
      const end=i+width*height;
      let previous=0;
      let j=target;
      for(;i<end;i++) {
        previous=(previous+readDelta(bytes,i,chunk.samples))>>>0;
        bits[j++]=previous;
      }
      // Each edge tile's padding repeats a real value of that tile.
      bits.fill(previous,j,target+tileSamples);
    }
  }
}

async function terrain(packed) {
  const base=new URL(packed?"./terrain-tiles-v1/":"./terrain/",import.meta.url);
  const req=await fetch(new URL("manifest.json",base));
  if(!req.ok) throw new Error("Could not load the terrain manifest.");
  const meta=await req.json();
  if(packed&&meta.encoding!=="sorted-tile-delta-v1")throw new Error("Unsupported tile terrain format.");
  const n=meta.count, across=Math.ceil(n/TILE);
  const bits=new Uint32Array(packed?across*across*TILE*TILE:n*n);
  let downloaded=0, decodeMs=0, cacheBytes=0;
  const totalBytes=meta.chunks.reduce((sum,chunk)=>sum+chunk.bytes,0);
  const cache=packed?await globalThis.caches?.open("frostmapper-terrain-tiles-v1").catch(()=>null):null;
  send("load",{downloaded,totalBytes});
  const prefetch=4;
  const pending=new Map();
  const fetchChunk=(index)=>{
    if(index>=meta.chunks.length)return;
    const chunk=meta.chunks[index], url=new URL(chunk.file,base);
    const load=async()=>{
      const cached=await cache?.match(url).catch(()=>null);
      if(cached)return {compressed:await cached.blob(),cached:true};
      const response=await fetch(url);
      if(!response.ok)throw new Error(`Missing terrain chunk ${chunk.file}.`);
      const retained=cache?.put(url,response.clone()).catch(()=>{});
      const compressed=await response.blob();
      await retained;
      return {compressed,cached:false};
    };
    pending.set(index,load().catch(error=>({error})));
  };
  for(let index=0;index<prefetch;index++)fetchChunk(index);
  for(const [index,chunk] of meta.chunks.entries()) {
    const {compressed,cached,error}=await pending.get(index);
    if(error)throw error;
    pending.delete(index);
    fetchChunk(index+prefetch);
    const began=performance.now();
    const stream=compressed.stream().pipeThrough(new DecompressionStream("gzip"));
    const data=new Uint8Array(await new Response(stream).arrayBuffer());
    const count=packed?chunk.samples:chunk.rows*n;
    if(data.length!==count*4)throw new Error("Incomplete terrain chunk.");
    if(packed)decodePackedTiles(bits,data,chunk,n,across);
    else decodeRasterRows(bits,data,chunk,n);
    decodeMs+=performance.now()-began;
    downloaded+=chunk.bytes;
    if(cached)cacheBytes+=chunk.bytes;
    send("load",{downloaded,totalBytes});
  }
  return {z:new Float32Array(bits.buffer),meta,bytes:totalBytes,cacheBytes,decodeMs};
}

function relief(z,n,size=500) {
  const pixels=new Uint8ClampedArray(size*size*4);
  const scale=(n-1)/(size-1);
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const xx=Math.round(x*scale), yy=Math.round(y*scale);
    const h=z[yy*n+xx], x0=Math.max(0,xx-8),x1=Math.min(n-1,xx+8);
    const y0=Math.max(0,yy-8),y1=Math.min(n-1,yy+8);
    const dx=(z[yy*n+x1]-z[yy*n+x0])/((x1-x0)*8);
    const dy=(z[y1*n+xx]-z[y0*n+xx])/((y1-y0)*8);
    const shade=Math.max(-19,Math.min(25,24*(dx+dy)/Math.hypot(1,dx,dy)));
    const altitude=Math.max(0,Math.min(1,h/1850));
    const contour=h>40&&h%100<4?5:0;
    const i=(y*size+x)*4;
    pixels[i]=21+60*altitude+shade-contour;
    pixels[i+1]=49+57*altitude+shade-contour;
    pixels[i+2]=49+60*altitude+shade-contour;
    pixels[i+3]=255;
  }
  return {pixels,size};
}
let running=false;
let receiveGPU=null;
self.onmessage=async ({data})=>{
  if(data.type==="gpuResponse"){
    receiveGPU?.(data);
    return;
  }
  if(running) return;
  running=true;
  try {
    const began=performance.now();
    const packed=!!data.precomputeOnly;
    let {z,meta,bytes,cacheBytes,decodeMs}=await terrain(packed);
    const terrainLoadMs=performance.now()-began;
    const map=packed?{}:relief(z,meta.count);
    const {chunks,...grid}=meta;
    send("terrain",{...map,grid,terrainLoadMs,terrainDecodeMs:decodeMs,terrainWireBytes:bytes-cacheBytes,
      terrainPayloadBytes:bytes,terrainCacheBytes:cacheBytes},map.pixels?[map.pixels.buffer]:[]);
    const tiles=Math.ceil(meta.count/TILE)**2;
    const cpuStart=performance.now();
    const cpu=(packed?cpuPackedTileRanges:cpuTileRanges)(z,meta.count,done=>send("tile",{backend:"CPU",done,tiles}));
    const cpuMs=performance.now()-cpuStart;
    let gpu=null, gpuError=null, ranges=cpu;
    if(data.gpu) {
      // WebGPU is requested on the page for browsers that expose it only
      // on Window. Ownership of the raster is transferred in both directions.
      const response=await new Promise(resolve=>{
        receiveGPU=resolve;
        send("gpuRequest",{z,n:meta.count,tiles,packed},[z.buffer]);
      });
      receiveGPU=null;
      z=response.z;
      gpu=response.gpu;
      gpuError=response.error;
      if(gpu) {
        const mismatches=gpu.ranges.reduce((sum,value,i)=>sum+(value===cpu[i]?0:1),0);
        gpu.metrics.rangeMismatches=mismatches;
        if(mismatches===0) ranges=gpu.ranges;
        else gpuError="GPU tile ranges differed from CPU ranges. The route search used CPU ranges.";
      }
    }
    send("precompute",{tiles,tileSize:TILE,cpuMs,gpu:gpu?.metrics??null,gpuError,
      backend:ranges===cpu?"CPU":"WebGPU",summaryBytes:ranges.byteLength});
    if(data.precomputeOnly){
      send("precomputeComplete",{wallMs:performance.now()-began,gpuVerified:!!gpu&&gpu.metrics.rangeMismatches===0});
      return;
    }
    let passed=0;
    const route=createRouteRunner(z,meta.count,ranges);
    // The shorter checks put verified results on the map while the longer
    // stress cases are still queued. Route IDs preserve the fixture order.
    const order=[9,8,6,0,5,7,1,2,3,4,10,11];
    for(const id of order) {
      send("routeStart",{id});
      await new Promise(resolve=>setTimeout(resolve,0));
      const [start,goal]=endpoints(meta.count,id);
      const {geometry,stats}=route(start,goal,stats=>send("routeProgress",{id,stats}));
      const relativeError=Math.abs(stats.cost/reference[id]-1);
      const witnessRelativeError=Math.abs(stats.witnessCost/reference[id]-1);
      const referenceMatch=relativeError<=1e-10&&witnessRelativeError<=1e-10;
      passed+=Number(referenceMatch);
      send("route",{id,start,goal,geometry,stats:{...stats,referenceCost:reference[id],relativeError,witnessRelativeError,referenceMatch}},[geometry.buffer]);
    }
    send("complete",{wallMs:performance.now()-began,passed});
  } catch(error) { send("error",{message:error.message}); }
};
