import {PAIRS} from "./route-engine.mjs";
import {gpuTileRanges} from "./route-gpu.mjs";

const $=id=>document.getElementById(id);
const ui=Object.fromEntries(["form","run","stop","status","progress","backend","map","reset",
  "legend","summary","copy","download","geo","stats","rows","notice","map-status"].map(id=>[id,$(`route-${id}`)||$(id)]));
const palette=["#91ead5","#ffb56b","#a6beff","#f9da75","#ff9fa7","#dcb5ff",
  "#a8ed78","#70d9ff","#ffbbd9","#fb8b72","#c6e597","#92b0ff"];
const number=new Intl.NumberFormat();
const fmt=value=>number.format(value);
const time=ms=>ms==null?"—":ms<1000?`${Math.round(ms)} ms`:`${(ms/1000).toFixed(2)} s`;
const routeTime=r=>r.searchMs+r.verificationMs+(r.shorterWitness?.elapsedMs??0);
const mib=bytes=>`${(bytes/1048576).toFixed(1)} MiB`;
let worker=null, report=null, grid=null, baseMap=null, selected=null;
const paths=new Map();
const ctx=ui.map.getContext("2d");
const overview=new Image();
overview.addEventListener("load",()=>draw());
overview.src="./relief.png";

function el(tag,text,className) {
  const node=document.createElement(tag);
  if(text!=null)node.textContent=text;
  if(className)node.className=className;
  return node;
}
const rows=PAIRS.map((_,id)=>{
  const label=el("button"); label.type="button"; label.disabled=true;
  label.style.setProperty("--line",palette[id]); label.setAttribute("aria-pressed","false");
  label.append(el("span",null,"swatch"),el("span",`Route ${id+1}`),el("span","Waiting","state"));
  ui.legend.append(label);
  label.addEventListener("click",()=>{selected=selected===id?null:id; draw();});
  const tr=el("tr");
  for(const text of [`Route ${id+1}`,"—","—","—","—","Waiting"])tr.append(el("td",text));
  ui.rows.append(tr);
  return {label,cells:Array.from(tr.cells)};
});

function draw() {
  const size=ui.map.width, n=grid?.count??6251;
  ctx.fillStyle="#10262d"; ctx.fillRect(0,0,size,size);
  let left=0,top=0,span=n-1;
  const active=paths.get(selected);
  if(active) {
    let x0=n,y0=n,x1=0,y1=0;
    for(const v of active) {
      const x=v%n,y=Math.floor(v/n);
      x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);
    }
    span=Math.min(n-1,Math.max(x1-x0,y1-y0,220)*1.22);
    left=Math.max(0,Math.min(n-1-span,(x0+x1-span)/2));
    top=Math.max(0,Math.min(n-1-span,(y0+y1-span)/2));
  }
  const background=baseMap??(overview.complete&&overview.naturalWidth?overview:null);
  if(background) {
    const scale=background.width/(n-1);
    ctx.drawImage(background,left*scale,top*scale,span*scale,span*scale,0,0,size,size);
  }
  const at=v=>[(v%n-left)*size/span,(Math.floor(v/n)-top)*size/span];
  // Draw the selected route last so overlapping geometry stays readable.
  const order=[...paths.keys()].filter(id=>id!==selected);
  if(active)order.push(selected);
  for(const id of order) {
    const path=paths.get(id);
    ctx.globalAlpha=selected==null||selected===id?1:.25;
    ctx.beginPath();
    path.forEach((v,i)=>{const [x,y]=at(v); if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);});
    ctx.lineJoin="round";ctx.lineCap="round";
    ctx.lineWidth=id===selected?7:5;ctx.strokeStyle="#061119b8";ctx.stroke();
    ctx.lineWidth=id===selected?3.8:2.65;ctx.strokeStyle=palette[id];ctx.stroke();
    for(const [index,isEnd] of [[0,false],[path.length-1,true]]) {
      const [x,y]=at(path[index]);
      ctx.beginPath();ctx.arc(x,y,isEnd?4.6:3.8,0,Math.PI*2);
      ctx.fillStyle=isEnd?palette[id]:"#102630";ctx.fill();
      ctx.lineWidth=1.8;ctx.strokeStyle=palette[id];ctx.stroke();
    }
  }
  ctx.globalAlpha=1;
  const km=(grid?.spacing_m??8)*span/1000;
  const scaleKm=km>=20?5:km>=8?2:km>=4?1:.5;
  const w=size*scaleKm/km;
  ctx.fillStyle="#071318dc";ctx.fillRect(16,size-50,w+22,35);
  ctx.strokeStyle="#eff7f6";ctx.lineWidth=2;
  ctx.beginPath();ctx.moveTo(27,size-25);ctx.lineTo(27+w,size-25);ctx.stroke();
  ctx.fillStyle="#eff7f6";ctx.font="14px system-ui";ctx.fillText(`${scaleKm} km`,27,size-32);
  rows.forEach(({label},i)=>label.setAttribute("aria-pressed",String(i===selected)));
  ui.reset.disabled=selected==null;
  ui["map-status"].textContent=selected==null?`50 × 50 km terrain · ${paths.size} of 12 routes`:`Route ${selected+1} · ${km.toFixed(1)} km map view`;
}

function updateStats() {
  if(!report)return;
  const pre=report.preprocessing, gpu=pre?.gpu;
  const sum=(key)=>report.routes.reduce((total,r)=>total+r[key],0);
  const peak=Math.max(0,...report.routes.map(r=>r.searchBufferBytes));
  const stats=[
    ["Terrain loaded",time(report.terrainLoadMs)],
    ["Terrain downloaded",report.terrainWireBytes==null?"—":mib(report.terrainWireBytes)],
    ["Tiles precomputed",pre?fmt(pre.tiles):"—"],
    ["CPU tile bounds",time(pre?.cpuMs)],
    ["GPU tile bounds",gpu?time(gpu.totalMs):report.settings.gpu?"—":"Off"],
    ["GPU kernel",time(gpu?.deviceComputeMs)],
    ["CPU routes",report.routes.length?time(report.routes.reduce((total,route)=>total+routeTime(route),0)):"—"],
    ["Nodes visited",fmt(sum("nodesVisited"))],
    ["Peak search buffers",peak?mib(peak):"—"],
  ];
  ui.stats.replaceChildren(...stats.map(([name,value])=>{
    const card=el("div",null,"panel stat");card.append(el("small",name),el("strong",value));return card;
  }));
  const passed=report.routes.filter(r=>r.referenceMatch).length;
  if(report.settings.precomputeOnly) {
    ui.summary.textContent=gpu?`${pre.tiles} tiles · ${gpu.dispatches} GPU batches · ${gpu.readbacks} readback`
      :pre?`${pre.tiles} tiles precomputed on CPU`:"Waiting for tile results.";
  } else {
    ui.summary.textContent=`${report.routes.length} of 12 complete · ${passed} reference matches`;
  }
}

function enableExports() { ui.copy.disabled=false;ui.download.disabled=false;ui.geo.disabled=!paths.size; }
function showStatus(message,value,max) {
  ui.status.textContent=message;
  ui.progress.hidden=max==null;
  if(max!=null) {ui.progress.max=max;ui.progress.value=value;}
}
function finish(status,message) {
  worker?.terminate();worker=null;
  report.status=status;report.finishedAt=new Date().toISOString();
  ui.run.disabled=false;ui.backend.disabled=false;ui.stop.hidden=true;
  showStatus(message);
  updateStats();enableExports();
}
async function preprocessOnPage(m) {
  const target=worker;
  let gpu=null,error=null;
  try {
    gpu=await gpuTileRanges(m.z,m.n,done=>{
      if(worker===target)showStatus(`GPU tile preprocessing · ${done} of ${m.tiles}`,done,m.tiles);
    },m.packed);
  } catch(failure) { error=failure.message; }
  if(worker!==target)return;
  const transfer=[m.z.buffer];
  if(gpu)transfer.push(gpu.ranges.buffer);
  target.postMessage({type:"gpuResponse",z:m.z,gpu,error},transfer);
}
function onMessage({data:m}) {
  switch(m.type) {
    case "load":
      showStatus(`Loading terrain · ${mib(m.downloaded)} of ${mib(m.totalBytes)}`,m.downloaded,m.totalBytes);
      break;
    case "terrain": {
      grid=m.grid;
      Object.assign(report,{terrain:grid,terrainLoadMs:m.terrainLoadMs,terrainDecodeMs:m.terrainDecodeMs,
        terrainWireBytes:m.terrainWireBytes,terrainCacheBytes:m.terrainCacheBytes,terrainPayloadBytes:m.terrainPayloadBytes});
      if(m.pixels){
        baseMap=document.createElement("canvas");baseMap.width=baseMap.height=m.size;
        baseMap.getContext("2d").putImageData(new ImageData(m.pixels,m.size,m.size),0,0);
      }
      draw();updateStats();break;
    }
    case "tile":
      showStatus(`${m.backend} tile preprocessing · ${m.done} of ${m.tiles}`,m.done,m.tiles);
      break;
    case "gpuRequest":
      showStatus("Starting WebGPU tile preprocessing…",0,m.tiles);
      void preprocessOnPage(m);
      break;
    case "precompute": {
      const {type,...preprocessing}=m;report.preprocessing=preprocessing;
      if(m.gpuError) ui.notice.textContent=m.gpuError+` Search is available on CPU.`;
      updateStats();break;
    }
    case "routeStart":
      report.activeRoute={route:m.id+1};
      rows[m.id].label.lastChild.textContent="Running";
      rows[m.id].cells[5].textContent="Running";
      showStatus(`Searching route ${m.id+1} · ${report.routes.length} of 12 complete`,report.routes.length,12);
      break;
    case "routeProgress":
      report.activeRoute={route:m.id+1,...m.stats};
      rows[m.id].cells[1].textContent=time(m.stats.elapsedMs);
      rows[m.id].cells[2].textContent=fmt(m.stats.nodesVisited);
      rows[m.id].cells[3].textContent=fmt(m.stats.terrainPagesLoaded);
      const phase=m.stats.phase==="shorter-witness"?" · checking a shorter equal-cost path":"";
      showStatus(`Route ${m.id+1} · ${fmt(m.stats.nodesVisited)} nodes visited${phase}`,report.routes.length,12);
      break;
    case "route": {
      const stats={route:m.id+1,startGridNode:m.start,goalGridNode:m.goal,...m.stats};
      report.routes.push(stats);delete report.activeRoute;paths.set(m.id,m.geometry);
      const {label,cells}=rows[m.id];
      label.disabled=false; label.lastChild.textContent=stats.referenceMatch?"Match":"Differs";
      cells[1].textContent=time(routeTime(stats));
      cells[2].textContent=fmt(stats.nodesVisited);
      cells[3].textContent=fmt(stats.terrainPagesLoaded);
      cells[4].textContent=`${stats.routeKm.toFixed(2)} km`;
      if(stats.shorterWitness?.accepted) {
        cells[4].title="Verified shorter path at the same benchmark cost";
      } else if(stats.shorterWitness) {
        cells[4].textContent+=" · cost tie";
      }
      cells[5].textContent=stats.referenceMatch?"Matches":"Differs";
      cells[5].className=stats.referenceMatch?"good":"bad";
      draw();updateStats();enableExports();break;
    }
    case "precomputeComplete":
      report.wallMs=m.wallMs;
      finish(m.gpuVerified?"complete":"cpu-only",m.gpuVerified
        ?`Finished · CPU and GPU matched on all ${report.preprocessing.tiles} tiles`
        :"Finished · CPU tile bounds available");
      break;
    case "complete":
      report.routes.sort((a,b)=>a.route-b.route);
      report.wallMs=m.wallMs;
      finish(m.passed===12?"complete":"reference-mismatch",`Finished · ${m.passed} of 12 reference costs matched · ${time(m.wallMs)} elapsed`);
      break;
    case "error":
      report.error=m.message;
      finish("error",m.message);
      break;
  }
}

ui.backend.addEventListener("change",()=>{
  const only=ui.backend.value==="precompute";
  ui.run.textContent=only?"Run tile preprocessing":"Run all 12 routes";
  showStatus(only?"Downloads about 36 MiB the first time. Repeat runs can reuse the local terrain copy."
    :"Loads about 80 MiB of terrain. Keep this tab open during the run.");
});
ui.form.addEventListener("submit",event=>{
  event.preventDefault();
  if(worker)return;
  const precomputeOnly=ui.backend.value==="precompute";
  report={benchmark:precomputeOnly?"frostmapper-tafjordfjella-precompute-v1":"frostmapper-tafjordfjella-12-route-v1",
    schemaVersion:1,status:"running",startedAt:new Date().toISOString(),
    settings:{gpu:ui.backend.value!=="cpu",precomputeOnly,searchBackend:precomputeOnly?null:"CPU",workers:1},
    device:{platform:navigator.userAgentData?.platform??navigator.platform,logicalCores:navigator.hardwareConcurrency??null,
      webgpuApiPresent:!!navigator.gpu},routes:[]};
  grid=null;baseMap=null;selected=null;paths.clear();
  for(const {label,cells} of rows) {
    label.disabled=true;label.lastChild.textContent="Waiting";
    cells.slice(1).forEach((cell,index)=>{cell.textContent=index===4?"Waiting":"—";cell.className="";});
  }
  ui.run.disabled=true;ui.backend.disabled=true;ui.stop.hidden=false;ui.notice.textContent="";
  ui.geo.disabled=true;ui.copy.disabled=false;ui.download.disabled=false;
  draw();updateStats();showStatus("Preparing terrain…",0,1);
  worker=new Worker(new URL("./route-worker.mjs",import.meta.url),{type:"module"});
  worker.onmessage=onMessage;
  worker.onerror=event=>{report.error=event.message||"The browser closed the routing worker.";finish("error",report.error);};
  worker.postMessage({gpu:report.settings.gpu,precomputeOnly});
});
ui.stop.addEventListener("click",()=>finish("stopped",report.settings.precomputeOnly?"Tile preprocessing stopped":`Stopped · ${report.routes.length} of 12 routes saved in this run`));
ui.reset.addEventListener("click",()=>{selected=null;draw();});

function download(content,name,type) {
  const url=URL.createObjectURL(new Blob([content],{type}));
  const link=el("a");link.href=url;link.download=name;
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
ui.download.addEventListener("click",()=>download(JSON.stringify(report,null,2),report.settings.precomputeOnly?"frostmapper-tile-precompute.json":"frostmapper-12-routes.json","application/json"));
ui.copy.addEventListener("click",async()=>{
  try{await navigator.clipboard.writeText(JSON.stringify(report,null,2));ui.notice.textContent="JSON copied.";}
  catch{ui.notice.textContent="Clipboard unavailable. Use Download JSON.";}
});
ui.geo.addEventListener("click",()=>{
  const R=6378137, rad=Math.PI/180;
  const cx=R*grid.center_lon*rad, cy=R*Math.asinh(Math.tan(grid.center_lat*rad));
  const center=(grid.count-1)/2;
  const points=v=>{
    const x=cx+(v%grid.count-center)*grid.mercator_spacing_m;
    const y=cy-(Math.floor(v/grid.count)-center)*grid.mercator_spacing_m;
    return [+(x/R/rad).toFixed(7),+(Math.atan(Math.sinh(y/R))/rad).toFixed(7)];
  };
  const features=report.routes.map(r=>({type:"Feature",
    geometry:{type:"LineString",coordinates:Array.from(paths.get(r.route-1),points)},
    properties:{route:r.route,routeKm:r.routeKm,cost:r.cost,nodesVisited:r.nodesVisited,displayStride:r.displayStride,referenceMatch:r.referenceMatch}}));
  download(JSON.stringify({type:"FeatureCollection",features}),"frostmapper-12-routes.geojson","application/geo+json");
});
draw();
