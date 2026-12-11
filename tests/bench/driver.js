// In-page responsiveness benchmark (loaded by src/app.js under ?bench when
// served by tests/bench/server.cjs). Runs the same gestures at the same places
// in Web Mercator and Grieger Triptychial, on the device's own browser and
// GPU, and reports per phase:
// - frames: requestAnimationFrame intervals during the gesture and while
//   tiles arrive afterwards (p50/p95/max, frames dropped at 60 Hz);
// - main-thread stalls: a 20 ms heartbeat's lateness above 50 ms (works in
//   Safari, which has no long-task API), and long tasks where supported;
// - time from the end of the gesture until the view is covered (no blank
//   area, sampled from the layer canvases) and complete (OpenLayers'
//   rendercomplete with the tile and refresh queues idle);
// - per-tile work (band tiles and layers, reprojections, triangulation,
//   stitch+warp, compositing, refreshes, source images) and memory.
//
// ?bench           panel with Run buttons
// ?bench=auto      start at once (headless harness); options as below
// Options (URL): projs=grieger,mercator places=atlantic,norway,singular,cut
//   runs=2 switch=1 coverage=1
// A run reloads the page once per projection; progress is kept in
// sessionStorage. Results are posted to the server (tests/bench/results/).

const STATE='frostmapper:bench'
const CODES={grieger:'FROST:TRIPTYCHIAL',mercator:'EPSG:3857'}
// Open ocean; Norway (base + national overlay); next to a Peirce singular
// point (oblique equator corner at 90°W 0°); next to the fold along
// Grieger's top edge (a cut).
export const PLACES={atlantic:[35,-40,7],norway:[61.5,9,10],singular:[0.6,-89.2,8],cut:[45.6,-156.7,7]}
const HOME=[-30,80,8]
const PHASES=[
 ['jump',(P,place)=>P.jump(place)],
 ['pan',P=>P.pan(.6,.15,600)],
 ['fling',P=>P.fling(-1.2,-.3)],
 ['zoom-in',P=>P.zoomBy(1,250)],
 ['pinch-out',P=>P.pinch(-1.5,700)]
]
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const hook=async(...args)=>{try{await globalThis.__benchHook?.(...args)}catch{}}

function readState(){try{return JSON.parse(sessionStorage.getItem(STATE))}catch{return null}}
function writeState(state){sessionStorage.setItem(STATE,JSON.stringify(state))}
function config(params){
 const list=(k,d)=>(params.get(k)||d).split(',').map(s=>s.trim()).filter(Boolean)
 return {projs:list('projs','grieger,mercator'),places:list('places','norway,singular'),runs:Number(params.get('runs')||1),switch:params.get('switch')!=='0',coverage:params.get('coverage')!=='0',layers:list('layers',''),progressive:params.get('progressive')!=='0',warpQueue:params.get('queue')!=='0',gpu:params.get('warp')==='gpu',pace:params.get('pace')!=='0',diag:params.get('diag')||'',dpr:Number(params.get('dpr'))||0,record:params.get('record')==='1',tileWorker:params.get('tileworker')!=='0',shots:params.get('shots')==='1'}
}
function plan(cfg){
 const steps=[]
 for(let run=0;run<cfg.runs;run++){
  // Alternate the order so neither projection always runs first.
  const order=run%2?[...cfg.projs].reverse():cfg.projs
  for(const proj of order)steps.push({run,proj})
 }
 return steps
}
function navigate(state){
 writeState(state)
 const step=state.steps[state.index]
 localStorage.setItem('frostmapper.projection',CODES[step.proj]);localStorage.setItem('frostmapper.rotation','0')
 const url=new URL(location.href);url.searchParams.set('bench','continue');url.searchParams.set('loc',`@${HOME[0]},${HOME[1]},${HOME[2]}z`)
 addEventListener('pagehide',()=>localStorage.setItem('frostmapper.projection',CODES[step.proj]))
 location.replace(url)
}

// Hosted mode (tests/bench/build-page.cjs): no server, no reloads; the
// projection is switched in the page and results go to the page's database.
// Framed (tests/bench/build-variants.cjs): a variant page in the runner's
// iframe; it runs its URL's options at once and posts the results to the
// runner, which saves them.
const HOSTED=!!globalThis.__benchEnv?.hosted
// Set by the variants runner only: claude.ai also frames a hosted page.
const FRAMED=HOSTED&&!!globalThis.__benchEnv?.framed&&globalThis.parent!==globalThis
const post=message=>{try{parent.postMessage({source:'frost-bench',...message},'*')}catch{}}

export async function start(frost){
 const params=new URL(location.href).searchParams,mode=params.get('bench'),panel=createPanel()
 if(HOSTED&&!FRAMED)import('./log.js').then(m=>m.startLog(frost,panel)).catch(error=>console.error('log',error))
 if(FRAMED)return runHosted(frost,config(params),panel)
 if(HOSTED)return panel.idle(config(params),cfg=>runHosted(frost,cfg,panel),null)
 let state=readState()
 if(mode==='continue'&&state?.active){
  // The app stores the view's projection as it unloads, which can undo the
  // one set for this step: set it again and reload (a few times at most).
  const code=CODES[state.steps[state.index].proj]
  if(frost.map.getView().getProjection().getCode()!==code&&(state.retries=(state.retries||0)+1)<5)return navigate(state)
  state.retries=0
  return runStep(frost,state,panel)
 }
 const begin=cfg=>navigate({active:true,cfg,steps:plan(cfg),index:0,results:[],meta:null})
 if(mode==='auto')return begin(config(params))
 panel.idle(config(params),begin,state?.done?state:null)
}

// ------------------------------------------------------------------ probe
async function installProbe({map,contourReprojection:manager,load},cfg){
 if(cfg.dpr){map.pixelRatio_=cfg.dpr;map.updateSize()} // diagnostic: render at a lower pixel ratio
 const names=performance.getEntriesByType('resource').map(e=>e.name),find=re=>names.find(n=>re.test(n))
 const [{default:ReprojTile},{default:Triangulation},{default:ImageTile},{default:TileState},{unByKey}]=await Promise.all(['ol/reproj/Tile.js','ol/reproj/Triangulation.js','ol/ImageTile.js','ol/TileState.js','ol/Observable.js'].map(load))
 const {transform}=await load('ol/proj.js'),{checkBandTile}=await import('./tile-check.js')
 const bandURL=find(/reprojection\/band-tile\.js/),refreshURL=find(/reprojection\/refreshable-reproj-tile\.js/),zoomURL=find(/projections\/canonical-zoom\.js/)
 const [bandModule,refreshModule,{CanonicalZoom}]=await Promise.all([bandURL?load(bandURL):{},refreshURL?load(refreshURL):{},load(zoomURL||'/src/map/projections/canonical-zoom.js')])
 // Progressive tiles on or off for this run (refreshable-reproj-tile.js).
 if(refreshModule.progressiveTiles)refreshModule.progressiveTiles.enabled=cfg.progressive!==false
 const progress=refreshModule.progressStats??{early:0}
 const zero=()=>({reprojZ:{},imagesByZ:{},bandTilesInGesture:0,imagesInGesture:0,bandByZ:{},bandTiles:0,layers:{},bandLoadMs:[],composite:0,compositeMs:0,bandRefresh:0,reprojBuilt:0,reprojBuildMs:0,triangulations:0,triangulationMs:0,reproject:0,reprojectMs:0,refresh:0,refreshMs:0,imagesRequested:0,imagesLoaded:0,plans:0,planMs:0,getTile:0,getTileMs:0,frames:0,frameMs:0,maxFrameMs:0,sourceUses:0,offScreen:0,offTile:0,offBand:0,needed:0,layersChecked:0,layersOffScreen:0})
 // Diagnostics of the final frame: which cells of a 32-wide grid are not
 // covered ('#' covered, '.' empty; rows joined by '/'), and (shots=1) a small
 // JPEG of the map.
 const diagnostics=()=>{
  if(!cfg.coverage)return {}
  P.measureCoverage();const data=sctx.getImageData(0,0,sampler.width,sampler.height).data,rows=[]
  for(let y=0;y<sampler.height;y++){let row='';for(let x=0;x<sampler.width;x++)row+=data[(y*sampler.width+x)*4+3]>16?'#':'.';rows.push(row)}
  const out={holes:rows.join('/')}
  if(cfg.shots)try{
   const size=map.getSize(),shot=document.createElement('canvas');shot.width=Math.round(size[0]/2);shot.height=Math.round(size[1]/2)
   const c=shot.getContext('2d');c.fillStyle='#f0f';c.fillRect(0,0,shot.width,shot.height)
   drawLayers(c,shot.width/size[0])
   out.shot=shot.toDataURL('image/jpeg',.6)
  }catch{}
  return out
 }
 const P={map,c:zero(),stalls:[],longTasks:[],raf:[],coverage:[],renderComplete:[],loaded:[],phase:null}
 const time=(obj,name,count,ms)=>{const fn=obj[name];if(!fn)return;obj[name]=function(...a){const t=performance.now();try{return fn.apply(this,a)}finally{P.c[count]++;P.c[ms]+=performance.now()-t}}}
 const BandTile=bandModule.BandTile
 if(BandTile){
  const load=BandTile.prototype.load
  BandTile.prototype.load=function(){if(this.state===TileState.IDLE){P.c.bandTiles++;if(P.phase&&!P.phase.end)P.c.bandTilesInGesture++;const z=this.tileCoord?.[0];if(z!=null)P.c.bandByZ[z]=(P.c.bandByZ[z]||0)+1;this.__t0=performance.now()}return load.apply(this,arguments)}
  const update=BandTile.prototype.update
  BandTile.prototype.update=function(){const before=this.state,r=update.apply(this,arguments);if(before===TileState.LOADING&&this.state!==TileState.LOADING){const n=this.layers.length;P.c.layers[n]=(P.c.layers[n]||0)+1}if(before===TileState.LOADING&&this.state===TileState.LOADED)P.loaded.push([performance.now(),this]);if(before===TileState.LOADING&&this.state!==TileState.LOADING&&this.__t0)P.c.bandLoadMs.push(performance.now()-this.__t0);else if(before===TileState.LOADED)P.c.bandRefresh++;return r}
  {const composite=BandTile.prototype.composite;BandTile.prototype.composite=function(...a){if(this.canvas)tileOfCanvas.set(this.canvas,this);if(P.record)try{this.srcRings=ringsOf(this)}catch(error){console.error('rings',error)}try{checkBandTile(this,map,transform,P.c)}catch(error){console.error('tile check',error)}return composite.apply(this,a)}}
  time(BandTile.prototype,'composite','composite','compositeMs')
 }
 for(const proto of [ReprojTile.prototype,refreshModule.RefreshableReprojTile?.prototype,BandTile?.prototype]){if(!proto)continue;const getImage=proto.getImage;proto.getImage=function(){const image=getImage.call(this);if(image&&(typeof image==='object'))tileOfCanvas.set(image,this);return image}}
 let depth=0;const addQuad=Triangulation.prototype.addQuad_
 Triangulation.prototype.addQuad_=function(...a){if(depth++)try{return addQuad.apply(this,a)}finally{depth--};const t=performance.now();try{return addQuad.apply(this,a)}finally{depth--;P.c.triangulations++;P.c.triangulationMs+=performance.now()-t}}
 time(ReprojTile.prototype,'reproject_','reproject','reprojectMs')
 if(refreshModule.RefreshableReprojTile){time(refreshModule.RefreshableReprojTile.prototype,'warp_','reproject','reprojectMs');time(refreshModule.RefreshableReprojTile.prototype,'prepareRefresh','refresh','refreshMs')}
 const warpURL=find(/reprojection\/warp\.js/),warpModule=warpURL?await load(warpURL):{};globalThis.__warpModule=warpModule
 // What the warp is asked for: per tile warped (at the request, and when it is answered), how much of the screen it covers.
 // size: the tile's width in CSS pixels at the current view (256 is a tile at its own zoom); visible: its part inside the view.
 // The extent is the tile's in the view's own projection (a copy of a wrapped world counts as outside).
 const newProbe=()=>({request:{},answer:{}})
 globalThis.__probe=newProbe()
 globalThis.__warpProbe=(kind,args)=>{
  try{
   const view=map.getView(),res=view.getResolution(),size=map.getSize(),v=view.calculateExtent(size),t=args[6]
   const width=(t[2]-t[0])/res,ix=Math.max(0,Math.min(t[2],v[2])-Math.max(t[0],v[0])),iy=Math.max(0,Math.min(t[3],v[3])-Math.max(t[1],v[1]))
   const visible=ix*iy/res/res,screen=size[0]*size[1],dpr=devicePixelRatio
   const bucket=width<128?'<128':width<256?'128-256':width<512?'256-512':width<1024?'512-1024':'>1024'
   const c=globalThis.__probe[kind];c.n=(c.n||0)+1
   if(visible>0)c.visible=(c.visible||0)+1
   if(visible>=0.5*width*width)c.mostlyVisible=(c.mostlyVisible||0)+1
   c.outputMPx=+(((c.outputMPx||0)+args[0]*args[1]*args[2]*args[2]/1e6).toFixed(2))
   c.visibleMPx=+(((c.visibleMPx||0)+visible*dpr*dpr/1e6).toFixed(2))
   c.screens=+(((c.screens||0)+visible/screen).toFixed(2))
   c.size??={};c.size[bucket]=(c.size[bucket]||0)+1
  }catch(error){globalThis.__probe.error=String(error?.message??error)}
 }
 if(warpModule.warpQueue){warpModule.warpQueue.enabled=cfg.warpQueue!==false;warpModule.warpQueue.gpu=cfg.gpu===true}
 globalThis.__workerTilesOff=cfg.tileWorker===false;globalThis.__warpPaceOff=cfg.pace===false;globalThis.__warpDiag=cfg.diag||undefined
 const live=new Set(),imageLoad=ImageTile.prototype.load
 ImageTile.prototype.load=function(){
  if(this.state===TileState.IDLE||this.state===TileState.ERROR){P.c.imagesRequested++;{const src=String(this.src_??''),name=src.match(/^([a-z-]+:(?:\/\/)?[a-z]*)/i)?.[1]??'?',k=name.replace(/[:/]+$/,'')+' z'+this.tileCoord?.[0];P.c.imagesByZ[k]=(P.c.imagesByZ[k]||0)+1}if(P.phase&&!P.phase.end)P.c.imagesInGesture++;const done=()=>{if(this.state===TileState.LOADED){P.c.imagesLoaded++;live.add(new WeakRef(this))}if(this.state!==TileState.LOADING)this.removeEventListener('change',done)};this.addEventListener('change',done)}
  return imageLoad.apply(this,arguments)
 }
 const liveImages=()=>{let n=0;for(const ref of live){const t=ref.deref();if(!t||t.disposed||!t.getImage?.()||t.getState()!==TileState.LOADED){live.delete(ref);continue}n++}return n}
 const wrapSource=(source,label)=>{if(!source||source.__probed)return;source.__probed=true;time(source,'getTile','getTile','getTileMs');time(source,'reprojectedTile','reprojBuilt','reprojBuildMs')
  // Which source zoom each reprojection uses, by target level (band zoom asked, zoom used).
  const built=source.reprojectedTile;if(built)source.reprojectedTile=function(z,x,y,r,proj,opts={}){const tile=built.apply(this,arguments);const k=`${label} L${z} ${opts.zoom??'-'}→${tile?.sourceZ_??'?'}${P.phase&&!P.phase.end?' gesture':''}`;P.c.reprojZ[k]=(P.c.reprojZ[k]||0)+1;return tile}}
 // Each layer's render() inside a frame, and its renderer's prepareFrame (tiles chosen, requested) and renderFrame (drawn).
 const layerMs={};const addLayer=(k,d)=>{layerMs[k]=(layerMs[k]||0)+d}
 const timeLayer=(layer,index)=>{
  if(layer.__timed)return;layer.__timed=true
  const label=(layer.get('storageLabel')??layer.constructor.name)+'#'+index,render=layer.render
  layer.render=function(...a){const t=performance.now();try{return render.apply(this,a)}finally{addLayer(label,performance.now()-t);const r=this.getRenderer?.();if(r&&!r.__timed){r.__timed=true;for(const m of['prepareFrame','renderFrame']){const f=r[m];if(f)r[m]=function(...b){const s=performance.now();try{return f.apply(this,b)}finally{addLayer(label+'.'+m.replace('Frame',''),performance.now()-s)}}}}}}
 }
 const wrapAll=()=>{map.getAllLayers().forEach((layer,i)=>{timeLayer(layer,i);wrapSource(layer.getSource?.(),layer.get('storageLabel')??'?')})}
 wrapAll();setInterval(wrapAll,500)
 time(manager.planner,'plan','plans','planMs')
 const renderFrame=map.renderFrame_
 // drawImage by source kind (an ImageBitmap's first draw may upload it), and each frame's share of
 // the counters above: the slowest frames of a phase are kept with their breakdown (work.worstFrames).
 // What each frame drew onto the screen-sized canvases (one per layer), tested on the tile's own pixel mask (the spans
 // the band plan gives its layers: the pixels that hold data), at the centres of a 24x48 grid over the canvas. A draw is
 //   off screen:    it misses the canvas,
 //   empty:         no grid point lies in its mask (a sliver, or a tile with no data there),
 //   replaced:      every such point is drawn over by a later tile of the same layer (a finer tile replaced it),
 //   covered:       replaced or hidden by a layer above (counted only when that layer is opaque: opacity 1; its tiles are
 //                  taken as opaque where they have data), not replaced alone,
 //   needed:        otherwise (it shows at some point).
 // drawn is the area the draws fill (clipped), owned the area that shows at the end of the frame.
 const drawLists=new Map(),tileOfCanvas=new WeakMap()
 // The source tiles a tile is built from, as rings of 8 points (corners and edge midpoints) through the view's
 // projection, in map coordinates; read when the band tile composites (its layers are released afterwards).
 const ringsOf=tile=>{
  const view=map.getView().getProjection(),out=[]
  for(const owner of tile.layers?tile.layers.map(l=>l.tile).filter(Boolean):[tile])for(const {tile:src,offset} of owner.dependencies||[]){
   const e=owner.sourceTileGrid_.getTileCoordExtent(src.tileCoord);e[0]+=offset;e[2]+=offset
   const mx=(e[0]+e[2])/2,my=(e[1]+e[3])/2,ring=[[e[0],e[3]],[mx,e[3]],[e[2],e[3]],[e[2],my],[e[2],e[1]],[mx,e[1]],[e[0],e[1]],[e[0],my]]
   let v;try{v=ring.map(q=>transform(q,'EPSG:3857',view))}catch{continue}
   if(v.some(q=>!Number.isFinite(q[0])||!Number.isFinite(q[1])))continue
   out.push({coord:src.tileCoord,state:src.getState(),offset,ring:v})
  }
  return out}
 const maskHas=(tile,ix,iy,image)=>{ // is the tile's image pixel (ix,iy) a pixel with data
  if(!tile||!tile.layers)return true
  const ratio=image.width/tile.width,x=ix/ratio,y=Math.floor(iy/ratio)
  for(const layer of tile.layers){if(layer.whole)return true;const row=layer.rows.get(y);if(row)for(let i=0;i<row.length;i+=2)if(x>=row[i]&&x<row[i+1])return true}
  return false}
 const analyseDraws=()=>{
  if(!drawLists.size)return
  const c=P.c,cols=24,rows=48,canvases=[...drawLists.keys()].sort((p,q)=>p.compareDocumentPosition(q)&Node.DOCUMENT_POSITION_FOLLOWING?-1:1)
  const own=new Map()
  for(const cv of canvases){
   const W=cv.width,H=cv.height,list=drawLists.get(cv),owner=new Int32Array(cols*rows).fill(-1),cells=list.map(()=>[])
   const opaque=(()=>{let e=cv,o=1;while(e&&e!==document.body){o*=Number(getComputedStyle(e).opacity);e=e.parentElement}return o>=.999})()
   list.forEach((d,i)=>{
    const [x0,y0,x1,y1]=d.box,a=Math.max(0,x0),b=Math.max(0,y0),e=Math.min(W,x1),f=Math.min(H,y1)
    if(e<=a||f<=b){c.dsOff=(c.dsOff||0)+1;d.off=true;return}
    d.area=(e-a)*(f-b)/1e6;c.dsDrawn=(c.dsDrawn||0)+d.area
    const inv=new DOMMatrix(d.m).inverse(),tile=tileOfCanvas.get(d.image),mark=(r,q)=>{owner[r*cols+q]=i;cells[i].push(r*cols+q)}
    const triangles=tile?.triangulation_?.getTriangles?.()
    { // the size of what the tile holds (its mask's bounding box), in CSS px: a tile can be large and its data small
     const ratio=map.pixelRatio_;let w=d.w,h=d.h
     if(triangles?.length){let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;for(const {target} of triangles)for(const t of target){const q=map.getPixelFromCoordinate(t).map(v=>v*ratio);x0=Math.min(x0,q[0]);x1=Math.max(x1,q[0]);y0=Math.min(y0,q[1]);y1=Math.max(y1,q[1])};w=x1-x0;h=y1-y0}
     else if(tile?.layers&&!tile.layers.some(l=>l.whole)){let x0=1e9,y0=1e9,x1=-1e9,y1=-1e9;for(const l of tile.layers)for(const [y,row] of l.rows){y0=Math.min(y0,y);y1=Math.max(y1,y+1);for(let k=0;k<row.length;k+=2){x0=Math.min(x0,row[k]);x1=Math.max(x1,row[k+1])}};const k=d.w/tile.width;w=Math.max(0,x1-x0)*k;h=Math.max(0,y1-y0)*(d.h/tile.height)}
     d.content=Math.max(w,h)/ratio}
    if(triangles?.length){ // a reprojected tile: its triangulation, in canvas pixels
     const ratio=map.pixelRatio_,px=t=>map.getPixelFromCoordinate(t).map(v=>v*ratio),seen=new Set()
     for(const {target} of triangles){
      const [A,B,C]=target.map(px),ymin=Math.max(0,Math.min(A[1],B[1],C[1])),ymax=Math.min(H,Math.max(A[1],B[1],C[1])),xmin=Math.max(0,Math.min(A[0],B[0],C[0])),xmax=Math.min(W,Math.max(A[0],B[0],C[0]))
      const side=(P,Q,x,y)=>(Q[0]-P[0])*(y-P[1])-(Q[1]-P[1])*(x-P[0])
      for(let r=Math.max(0,Math.ceil(ymin/H*rows-.5));r<rows&&(r+.5)/rows*H<ymax;r++)for(let q=Math.max(0,Math.ceil(xmin/W*cols-.5));q<cols&&(q+.5)/cols*W<xmax;q++){
       const x=(q+.5)/cols*W,y=(r+.5)/rows*H,s1=side(A,B,x,y),s2=side(B,C,x,y),s3=side(C,A,x,y)
       if((s1>=0&&s2>=0&&s3>=0)||(s1<=0&&s2<=0&&s3<=0))if(!seen.has(r*cols+q)){seen.add(r*cols+q);mark(r,q)}
      }
     }
    }else for(let r=Math.max(0,Math.ceil(b/H*rows-.5));r<rows&&(r+.5)/rows*H<f;r++)for(let q=Math.max(0,Math.ceil(a/W*cols-.5));q<cols&&(q+.5)/cols*W<e;q++){
     const pt=inv.transformPoint({x:(q+.5)/cols*W,y:(r+.5)/rows*H}),ix=(pt.x-d.dx)/d.w*d.image.width,iy=(pt.y-d.dy)/d.h*d.image.height
     if(ix<0||iy<0||ix>=d.image.width||iy>=d.image.height)continue
     if(tile?.layers&&!maskHas(tile,ix,iy,d.image))continue
     mark(r,q)
    }
   })
   own.set(cv,{list,owner,cells,opaque})
  }
  // from the top layer down: what an opaque layer above hides
  const hidden=new Int32Array(cols*rows)
  for(let k=canvases.length-1;k>=0;k--){
   const {list,owner,cells,opaque}=own.get(canvases[k]),W=canvases[k].width,H=canvases[k].height
   list.forEach((d,i)=>{
    if(d.off)return
    const tally=cls=>{ // the class, its area (MPx) and its on-screen size (CSS px, longer side of the image's box)
     const by=(c.dsBy??={})[cls]??={n:0,mpx:0,size:{}},css=Math.max(d.box[2]-d.box[0],d.box[3]-d.box[1])/map.pixelRatio_,k=css<64?'<64':css<128?'64-128':css<256?'128-256':css<512?'256-512':css<1024?'512-1024':'>1024'
     const cc=d.content,ck=cc<16?'<16':cc<32?'16-32':cc<64?'32-64':cc<128?'64-128':cc<256?'128-256':'>256';(by.content??={})[ck]=(by.content[ck]||0)+1;by.n++;by.mpx+=d.area;by.shown=(by.shown||0)+(cls==='needed'?cells[i].filter(cell=>owner[cell]===i&&!hidden[cell]).length*W*H/(cols*rows)/1e6:0);by.size[k]=(by.size[k]||0)+1}
    if(!cells[i].length){c.dsEmpty=(c.dsEmpty||0)+1;tally('empty');d.cls='empty';return}
    const shows=cells[i].some(cell=>owner[cell]===i&&!hidden[cell])
    if(shows){c.dsNeeded=(c.dsNeeded||0)+1;tally('needed');d.cls='needed'}
    else if(cells[i].every(cell=>owner[cell]!==i)){c.dsReplaced=(c.dsReplaced||0)+1;tally('replaced');d.cls='replaced'}
    else{c.dsCovered=(c.dsCovered||0)+1;tally('covered');d.cls='covered'}
   })
   for(let cell=0;cell<cols*rows;cell++)if(owner[cell]>=0){if(!hidden[cell])c.dsOwned=(c.dsOwned||0)+W*H/(cols*rows)/1e6;if(opaque)hidden[cell]=1}
  }
  if(P.record&&P.phase&&P.frames&&P.frames.length<240){ // the source tiles behind this frame's draws, as outlines on screen
   const view=map.getView().getProjection(),tiles=new Map(),layerOf=new Map(canvases.map((cv,i)=>[cv,i]))
   for(const cv of canvases)for(const d of drawLists.get(cv)){
    const tile=tileOfCanvas.get(d.image);if(!tile)continue
    for(const r of tile.srcRings??(tile.layers?[]:ringsOf(tile))){
     const key=layerOf.get(cv)+'/'+r.coord.join('/')+'/'+r.offset;if(tiles.has(key))continue
     const px=r.ring.flatMap(q=>map.getPixelFromCoordinate(q).map(a=>Math.round(a*10)/10))
     tiles.set(key,[layerOf.get(cv),...r.coord,r.state,...px])
    }
   }
   // the target tiles: what was drawn, as boxes on screen (CSS px) with the class the draw got
   const ratio=map.pixelRatio_,targets=[],CLS={needed:0,replaced:1,covered:2,empty:3}
   for(const cv of canvases)for(const d of drawLists.get(cv)){const tile=tileOfCanvas.get(d.image);if(!tile||d.off)continue
    targets.push([layerOf.get(cv),...(tile.tileCoord||[0,0,0]),CLS[d.cls]??4,...d.box.map(a=>Math.round(a/ratio*10)/10),Math.round((d.content||0)*10)/10])}
   P.frames.push({t:Math.round(performance.now()-P.phase.start),tiles:[...tiles.values()],targets})
  }
  drawLists.clear()
 }
 {const draw=CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage=function(image,...a){const t=performance.now();try{return draw.call(this,image,...a)}finally{const d=performance.now()-t,k=image instanceof ImageBitmap?'Bitmap':image instanceof HTMLCanvasElement||image instanceof OffscreenCanvas?'Canvas':'Img';P.c['draw'+k+'Ms']=(P.c['draw'+k+'Ms']||0)+d;P.c['draw'+k]=(P.c['draw'+k]||0)+1;{const cv=this.canvas;if(cv&&cv.width*cv.height>=1e6){ // onto a screen-sized canvas: the area filled (device pixels)
 const n=a.length,dw=n>=8?a[6]:n>=4?a[2]:image.width,dh=n>=8?a[7]:n>=4?a[3]:image.height,m=this.getTransform();P.c.bigDraws=(P.c.bigDraws||0)+1;P.c.bigMPx=(P.c.bigMPx||0)+Math.abs(dw*dh*(m.a*m.d-m.b*m.c))/1e6;P.c.bigCanvasMPx=Math.max(P.c.bigCanvasMPx||0,cv.width*cv.height/1e6)
  const dx=n>=8?a[4]:n>=2?a[0]:0,dy=n>=8?a[5]:n>=2?a[1]:0,p=[m.transformPoint({x:dx,y:dy}),m.transformPoint({x:dx+dw,y:dy+dh}),m.transformPoint({x:dx+dw,y:dy}),m.transformPoint({x:dx,y:dy+dh})],xs=p.map(q=>q.x),ys=p.map(q=>q.y);(drawLists.get(cv)||drawLists.set(cv,[]).get(cv)).push({image,m:[m.a,m.b,m.c,m.d,m.e,m.f],dx,dy,w:dw,h:dh,box:[Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]})}}}}}
 const FRAME_KEYS=['compositeMs','reprojBuildMs','triangulationMs','getTileMs','reprojectMs','refreshMs','planMs','drawBitmapMs','drawCanvasMs','drawImgMs','drawBitmap','drawCanvas','drawImg','bigDraws','bigMPx']
 map.renderFrame_=function(...a){
  for(const k in layerMs)delete layerMs[k]
  const t=performance.now(),c=P.c,before=FRAME_KEYS.map(k=>c[k]||0),w=warpModule.warpStats?.ms,w0=w?w.prepare+w.upload+w.post:0
  try{return renderFrame.apply(this,a)}finally{
   const d=performance.now()-t;c.frames++;c.frameMs+=d;c.maxFrameMs=Math.max(c.maxFrameMs,d)
   if(d>=20){
    const row={ms:Math.round(d),warp:Math.round((w?w.prepare+w.upload+w.post:0)-w0)}
    FRAME_KEYS.forEach((k,i)=>{const v=(c[k]||0)-before[i];if(v)row[k.endsWith('Ms')?k:'n'+k.slice(4)||k]=k.endsWith('Ms')?Math.round(v):v})
    for(const k in layerMs)if(layerMs[k]>=3)row[k]=Math.round(layerMs[k])
    c.worstFrames??=[];c.worstFrames.push(row);c.worstFrames.sort((x,y)=>y.ms-x.ms);if(c.worstFrames.length>8)c.worstFrames.length=8
   }
  }
 }
 try{new PerformanceObserver(list=>{for(const e of list.getEntries())P.longTasks.push([e.startTime,e.duration])}).observe({type:'longtask',buffered:false});P.longTaskApi=true}catch{P.longTaskApi=false}
 // Heartbeat: lateness of a 20 ms timer beyond 50 ms is a main-thread stall.
 let expected=performance.now()+20
 setInterval(()=>{const now=performance.now(),late=now-expected;if(late>50)P.stalls.push([expected,late]);expected=now+20},20)
 // A frame interval over 30 ms is kept with what ran in it: the map's render, the warp's work (its
 // counters), and the rest (tasks that are neither: tile loading, decoding, OL's other work, the browser).
 let prevNow=0,prevFrame=0,prevWarp=0
 const warpTotal=()=>{const w=warpModule.warpStats?.ms;return w?w.prepare+w.upload+w.post:0}
 const loop=now=>{
  try{analyseDraws()}catch(error){globalThis.__probe&&(globalThis.__probe.error=String(error))}
  const frame=P.c.frameMs,warp=warpTotal()
  // What one frame interval held (warpStats.frame, reset here every frame): the maxima over the phase, and the slow intervals.
  const fw=warpModule.warpStats?.frame||{ms:0,n:0,max:0};if(warpModule.warpStats)warpModule.warpStats.frame={ms:0,n:0,max:0}
  if(prevNow&&P.phase){
   const gap=now-prevNow,row={gap:Math.round(gap),render:Math.max(0,Math.round(frame-prevFrame)),warp:Math.max(0,Math.round(warp-prevWarp)),tiles:fw.n,tileMs:Math.round(fw.ms),maxTile:Math.round(fw.max)}
   const m=P.c.frameMax??={gap:0,render:0,warp:0,tiles:0,tileMs:0,maxTile:0,frames:0};m.frames++
   for(const k of['gap','render','warp','tiles','tileMs','maxTile'])m[k]=Math.max(m[k],row[k])
   if(gap>30){P.c.slowIntervals??=[];P.c.slowIntervals.push(row);if(P.c.slowIntervals.length>40)P.c.slowIntervals.shift()}
  }
  prevNow=now;prevFrame=frame;prevWarp=warp
  P.raf.push(now);if(P.raf.length>20000)P.raf.splice(0,10000);requestAnimationFrame(loop)};requestAnimationFrame(loop)
 map.on('rendercomplete',()=>P.renderComplete.push(performance.now()))
 // Coverage from the layer canvases scaled down to 32 px wide.
 // The layer canvases as shown: OpenLayers places each with a CSS transform
 // (pixel ratio, and the rotation of a rotated view, drawn into a larger
 // canvas), from its top left corner.
 const drawLayers=(ctx,scale)=>{
  for(const canvas of map.getViewport().querySelectorAll('.ol-layers canvas')){
   if(!canvas.width||!canvas.height)continue
   const m=canvas.style.transform.match(/matrix\(([^)]+)\)/),[a,b,c,d,e,f]=m?m[1].split(',').map(Number):[canvas.offsetWidth/canvas.width,0,0,canvas.offsetHeight/canvas.height,0,0]
   ctx.setTransform(a*scale,b*scale,c*scale,d*scale,e*scale,f*scale);ctx.drawImage(canvas,0,0);ctx.setTransform(1,0,0,1,0,0)
  }
 }
 const sampler=document.createElement('canvas'),size=map.getSize();sampler.width=32;sampler.height=Math.max(1,Math.round(32*size[1]/size[0]))
 const sctx=sampler.getContext('2d',{willReadFrequently:true})
 P.measureCoverage=()=>{
  if(!cfg.coverage)return 1
  sctx.clearRect(0,0,sampler.width,sampler.height)
  drawLayers(sctx,sampler.width/size[0])
  const data=sctx.getImageData(0,0,sampler.width,sampler.height).data;let covered=0
  // Anything drawn counts (tiles fade in with partial alpha).
  for(let i=3;i<data.length;i+=4)if(data[i]>16)covered++
  return covered/(data.length/4)
 }
 let lastSample=0
 map.on('postrender',()=>{const now=performance.now();if(P.phase&&now-lastSample>(P.phase.end?100:250)){lastSample=now;P.coverage.push([now,P.measureCoverage()])}})
 const idle=()=>{const q=map.tileQueue_;return q.getTilesLoading()===0&&q.getCount()===0&&!manager.refreshQueue.jobs.size&&!manager.refreshQueue.prepared.size}
 P.settle=async(limit=60000,quiet=1500)=>{
  const start=performance.now();let lastRender=performance.now()
  const key=map.on('postrender',()=>{lastRender=performance.now()})
  try{while(performance.now()-start<limit){await sleep(100);if(idle()&&performance.now()-lastRender>=quiet)return true}return false}finally{unByKey(key)}
 }
 P.record=cfg.record===true
 P.begin=name=>{P.frames=[];globalThis.__probe=newProbe();P.c=zero();P.loaded.length=0;P.early0=progress.early;P.warp0={...warpModule.warpStats,reasons:{...warpModule.warpStats?.reasons},ms:{...warpModule.warpStats?.ms}};P.stalls.length=0;P.longTasks.length=0;P.raf.length=0;P.coverage.length=0;P.renderComplete.length=0;P.phase={name,start:performance.now(),end:null}}
 P.endAction=()=>{P.phase.end=performance.now();P.coverage.push([P.phase.end,P.measureCoverage()])}
 const stats=values=>{if(!values.length)return {n:0};const v=values.slice().sort((a,b)=>a-b),q=p=>v[Math.min(v.length-1,Math.floor(v.length*p))];return {n:v.length,p50:+q(.5).toFixed(1),p95:+q(.95).toFixed(1),max:+v.at(-1).toFixed(1)}}
 P.report=settled=>{
  const {start,end,name}=P.phase,now=performance.now()
  P.coverage.push([now,P.measureCoverage()])
  const finalCoverage=P.coverage.at(-1)[1]
  // Covered: the first sample after the gesture from which coverage stays at
  // its final level (the view may legitimately not be full, e.g. past an edge).
  const target=Math.min(finalCoverage,.995)-.002,samples=P.coverage.filter(([t])=>t>=end)
  let coveredAt=end
  for(let i=samples.length-1;i>=0;i--)if(samples[i][1]<target){coveredAt=samples[i+1]?.[0]??now;break}
  const complete=P.renderComplete.filter(t=>t>=end),completeAt=complete.length?complete.at(-1):end
  const during=P.coverage.filter(([t])=>t>=start&&t<=end).map(([,c])=>c)
  const gaps=(from,to)=>{const r=P.raf.filter(t=>t>=from&&t<=to),g=[];for(let i=1;i<r.length;i++)g.push(r[i]-r[i-1]);return g}
  const gesture=gaps(start,end),after=gaps(end,completeAt),dropped=g=>Math.round(g.reduce((a,d)=>a+Math.max(0,Math.round(d/16.67)-1),0))
  const stalls=P.stalls.filter(([t])=>t>=start),long=P.longTasks.filter(([t])=>t>=start-1),c=P.c,r1=v=>+v.toFixed(1)
  const sum=list=>({n:list.length,totalMs:Math.round(list.reduce((a,[,d])=>a+d,0)),maxMs:Math.round(Math.max(0,...list.map(([,d])=>d))),over100:list.filter(([,d])=>d>100).length})
  // Sharp: when the band tiles in view at the view's level (drawn about
  // 256 pixels wide) had drawn their visible part. Progressive tiles finish
  // their off-screen part later; that counts for complete only.
  const viewExtent=map.getView().calculateExtent(map.getSize()),resolution=map.getView().getResolution()
  const sharp=P.loaded.filter(([t,tile])=>{const e=tile.extent;if(t<end||!e||e[0]>viewExtent[2]||e[2]<viewExtent[0]||e[1]>viewExtent[3]||e[3]<viewExtent[1])return false;const ratio=(e[2]-e[0])/256/resolution;return ratio>0.6&&ratio<1.7}).map(([t])=>t)
  return {...diagnostics(),phase:name,settled,gestureMs:Math.round(end-start),coveredMs:Math.round(coveredAt-end),completeMs:Math.round(completeAt-end),sharpMs:P.loaded.length?(sharp.length?Math.round(Math.max(...sharp)-end):0):null,finalCoverage:+finalCoverage.toFixed(3),minCoverageDuringGesture:during.length?+Math.min(...during).toFixed(3):null,
   framesGesture:{...stats(gesture),dropped:dropped(gesture)},framesAfter:{...stats(after),dropped:dropped(after)},stalls:sum(stalls),longTasks:P.longTaskApi?sum(long):null,
   work:{tileCheck:{sourceUses:c.sourceUses,offScreen:c.offScreen,offTile:c.offTile,offBand:c.offBand,needed:c.needed,layers:c.layersChecked,layersOffScreen:c.layersOffScreen},reprojZ:c.reprojZ,imagesByZ:c.imagesByZ,bandTilesInGesture:c.bandTilesInGesture,imagesInGesture:c.imagesInGesture,bandByZ:c.bandByZ,bandTiles:c.bandTiles,layersPerTile:c.layers,bandLoad:stats(c.bandLoadMs),composite:c.composite,compositeMs:r1(c.compositeMs),bandRefresh:c.bandRefresh,
    reprojBuilt:c.reprojBuilt,reprojBuildMs:r1(c.reprojBuildMs),triangulations:c.triangulations,triangulationMs:r1(c.triangulationMs),reproject:c.reproject,reprojectMs:r1(c.reprojectMs),refresh:c.refresh,refreshMs:r1(c.refreshMs),
    imagesRequested:c.imagesRequested,imagesLoaded:c.imagesLoaded,plans:c.plans,planMs:r1(c.planMs),getTile:c.getTile,getTileMs:r1(c.getTileMs),mapFrames:c.frames,mapFrameMs:r1(c.frameMs),maxMapFrameMs:r1(c.maxFrameMs),worstFrames:c.worstFrames,slowIntervals:c.slowIntervals,frameMax:c.frameMax,drawStat:{off:c.dsOff||0,empty:c.dsEmpty||0,replaced:c.dsReplaced||0,covered:c.dsCovered||0,needed:c.dsNeeded||0,drawnMPx:r1(c.dsDrawn||0),ownedMPx:r1(c.dsOwned||0),by:Object.fromEntries(Object.entries(c.dsBy||{}).map(([k,v])=>[k,{n:v.n,mpx:r1(v.mpx),shownMPx:r1(v.shown||0),size:v.size,content:v.content}]))},bigDraw:{n:c.bigDraws||0,mpx:r1(c.bigMPx||0),canvasMPx:r1(c.bigCanvasMPx||0)},drawMs:{bitmap:r1(c.drawBitmapMs||0),canvas:r1(c.drawCanvasMs||0),img:r1(c.drawImgMs||0),nBitmap:c.drawBitmap||0,nCanvas:c.drawCanvas||0,nImg:c.drawImg||0},
    warpProbe:globalThis.__probe,warpWebGL:(warpModule.warpStats?.warped??0)-(P.warp0?.warped??0),warpCanvas:(warpModule.warpStats?.canvas??0)-(P.warp0?.canvas??0),warpFallbacks:Object.fromEntries(Object.entries(warpModule.warpStats?.reasons??{}).map(([k,v])=>[k,v-(P.warp0?.reasons?.[k]??0)]).filter(([,v])=>v)),earlyDraws:progress.early-(P.early0??0),warpUploads:(warpModule.warpStats?.uploads??0)-(P.warp0?.uploads??0),warpReused:(warpModule.warpStats?.reused??0)-(P.warp0?.reused??0),warpMs:Object.fromEntries(Object.entries(warpModule.warpStats?.ms??{}).map(([k,v])=>[k,+(v-(P.warp0?.ms?.[k]??0)).toFixed(1)]))},
   memory:{...canvasCensus(),decodedImages:liveImages(),heapMB:performance.memory?+(performance.memory.usedJSHeapSize/1048576).toFixed(1):null}}
 }
 // Gestures: pan and pinch as interactions (rAF-driven, like DragPan and
 // PinchZoom), a fling as a short drag and the kinetic animation, zoom-in as
 // an animated double-tap zoom, jump as a new place with no cached tiles.
 const view=()=>map.getView()
 const frames=(ms,step)=>new Promise(resolve=>{const t0=performance.now();const tick=now=>{const f=Math.min(1,Math.max(0,(now-t0)/ms));step(f);if(f<1)requestAnimationFrame(tick);else resolve()};requestAnimationFrame(tick)})
 P.pan=async(dx,dy,ms)=>{const v=view(),c0=v.getCenter().slice(),res=v.getResolution(),size=map.getSize();v.beginInteraction();await frames(ms,f=>v.setCenter([c0[0]+dx*size[0]*res*f,c0[1]+dy*size[1]*res*f]));v.endInteraction()}
 P.fling=async(dx,dy)=>{await P.pan(dx*.25,dy*.25,150);const v=view(),c=v.getCenter(),res=v.getResolution(),size=map.getSize();await new Promise(r=>v.animate({center:[c[0]+dx*.75*size[0]*res,c[1]+dy*.75*size[1]*res],duration:900,easing:t=>1-(1-t)**3},r))}
 P.zoomBy=(delta,ms)=>new Promise(r=>view().animate({zoom:view().getZoom()+delta,duration:ms},r))
 P.pinch=async(delta,ms)=>{const v=view(),r0=v.getResolution();v.beginInteraction();await frames(ms,f=>v.setResolution(r0/2**(delta*f)));await new Promise(r=>{v.endInteraction(250);setTimeout(r,300)})}
 P.jump=([lat,lon,zoom])=>{const target=CanonicalZoom.createView(view().getProjection().getCode(),[lon,lat],zoom,0,map.getSize());view().setCenter(target.getCenter());view().setResolution(target.getResolution())}
 return P
}
// Canvas census: canvases the page holds (document.createElement wrapped as
// early as this module can; canvases created before it loaded are missed).
const canvases=[]
{const create=Document.prototype.createElement;Document.prototype.createElement=function(tag,...rest){const element=create.call(this,tag,...rest);if(String(tag).toLowerCase()==='canvas')canvases.push(new WeakRef(element));return element}}
function canvasCensus(){let live=0,pixels=0;for(let i=canvases.length-1;i>=0;i--){const c=canvases[i].deref();if(!c){canvases.splice(i,1);continue}const a=c.width*c.height;if(a>1){live++;pixels+=a}}return {canvases:live,canvasMB:+(pixels*4/1048576).toFixed(1)}}

// ------------------------------------------------------------------- steps
async function waitSpline(manager,code,limit=600000,panel=null){
 if(code==='EPSG:3857')return true
 const t=performance.now()
 while(performance.now()-t<limit){
  const entries=[...manager.zoomSupervisor.entries.values()].filter(e=>e.targetCode===code&&e.anticipated)
  if(manager.signature===code&&entries.every(e=>e.status==='ready'))return true
  // Say what it is doing (the build can take minutes on a phone) and stop on an error.
  const failed=entries.find(e=>e.status==='failed'||e.error)
  if(failed){console.error('spline',failed.error);waitSpline.reason=`failed: ${failed.error?.message??failed.error??failed.status}`;return false}
  panel?.progress(`waiting for the distortion spline… ${Math.round((performance.now()-t)/1000)} s (${entries.length?entries.map(e=>`${e.sourceCode??'?'}→${e.targetCode}: ${e.status}`).join('; '):'not started: no entry for '+code})`)
  await sleep(250)
 }
 return false
}
async function runPhase(P,name,action,limit){
 P.begin(name);await action();P.endAction()
 const settled=await P.settle(limit)
 const report=P.report(settled)
 await saveFrames(P,name)
 return report
}
// The recorded frames (cfg.record) go to the collection benchFrames, a few frames to a document (documents are
// limited to 256 KiB), and stay in globalThis.__benchFrames.
async function saveFrames(P,name){
 const frames=P.frames;if(!P.record||!frames?.length)return
 P.session??=new Date().toISOString().replace(/[^0-9]/g,'').slice(0,14)
 const size=P.map.getSize(),head={session:P.session,where:P.where,phase:name,w:size[0],h:size[1],ratio:P.map.pixelRatio_}
 ;(globalThis.__benchFrames??={})[`${P.where}-${name}`]={...head,frames}
 try{
  const db=await globalThis.claude?.use?.('db');if(!db)return
  let k=0
  for(let i=0;i<frames.length;){let n=0,bytes=0;while(i+n<frames.length&&(n===0||bytes+JSON.stringify(frames[i+n]).length<150000)){bytes+=JSON.stringify(frames[i+n]).length;n++}
   await db.collection('benchFrames').doc(`${P.session}-${P.where}-${name}-${String(k++).padStart(2,'0')}`).set({...head,k,frames:frames.slice(i,i+n)});i+=n}
 }catch(error){console.error('saving frames',error)}
}
async function meta(P,cfg){
 let server={};if(!HOSTED)try{server=await (await fetch('/bench-stats')).json()}catch{}
 return {device:navigator.userAgent,dpr:devicePixelRatio,viewport:[innerWidth,innerHeight],cores:navigator.hardwareConcurrency,app:server.rev??globalThis.__benchEnv?.app,latency:server.latency??globalThis.__benchEnv?.latency,longTaskApi:P.longTaskApi,hosted:HOSTED,date:new Date().toISOString(),cfg}
}
// Data layers, switched on through the app's layer menu (as a person would):
// steepness, sun (winter solstice sunshine), seasonal (dark-season sun loss,
// WebGPU), snow (snow season; its archive is not reachable here).
const DATA_LAYERS={steepness:'Steepness',sun:'Winter solstice sunshine',seasonal:'Dark-season sun loss',snow:'Snow season'}
function enableLayers(cfg){
 const enabled=[]
 for(const key of cfg.layers){
  const label=[...document.querySelectorAll('#layers-data label')].find(l=>l.textContent.includes(DATA_LAYERS[key]??key)),input=label?.querySelector('input')
  if(!input||input.disabled)continue
  if(!input.checked)input.click()
  enabled.push(key)
 }
 return enabled
}
async function runHosted(frost,cfg,panel){
 const {map,contourReprojection:manager}=frost,select=document.querySelector('#projection')
 let wakeLock=null;try{wakeLock=await navigator.wakeLock?.request('screen')}catch{}
 const P=await installProbe(frost,cfg),state={cfg,results:[],meta:await meta(P,cfg)}
 state.meta.layers=enableLayers(cfg)
 for(const step of plan(cfg)){
  const code=CODES[step.proj]
  if(map.getView().getProjection().getCode()!==code){select.value=code;select.dispatchEvent(new Event('change'))}
  panel.progress(`Run ${step.run+1}/${cfg.runs} · ${step.proj}: waiting for the distortion spline…`)
  if(!await waitSpline(manager,code,600000,panel)){panel.progress('The distortion spline did not finish; stopped. '+(waitSpline.reason??''));return}
  P.jump(HOME)
  await runPlaces(P,frost,state,step,panel)
 }
 wakeLock?.release?.().catch(()=>{})
 await finish(state,panel)
}
async function runStep(frost,state,panel){
 const step=state.steps[state.index],code=CODES[step.proj],cfg=state.cfg
 let wakeLock=null;try{wakeLock=await navigator.wakeLock?.request('screen')}catch{}
 panel.progress(`Run ${step.run+1}/${cfg.runs} · ${step.proj}: waiting for the distortion spline…`)
 const {contourReprojection:manager}=frost
 await sleep(300)
 if(!await waitSpline(manager,code,600000,panel)){panel.progress('Spline not ready, giving up. '+(waitSpline.reason??''));return}
 const P=await installProbe(frost,cfg)
 state.meta??=await meta(P,cfg)
 P.session=state.meta.date.replace(/[^0-9]/g,'').slice(0,14);P.map=frost.map
 state.meta.layers=enableLayers(cfg)
 await runPlaces(P,frost,state,step,panel)
 wakeLock?.release?.().catch(()=>{})
 state.index++
 if(state.index<state.steps.length)return navigate(state)
 state.active=false;state.done=true;writeState(state)
 await finish(state,panel)
}
async function runPlaces(P,frost,state,step,panel){
 const {contourReprojection:manager}=frost,cfg=state.cfg
 {const t=performance.now(),tick=setInterval(()=>panel.progress(`Run ${step.run+1}/${cfg.runs} · ${step.proj}: loading the start position… ${Math.round((performance.now()-t)/1000)} s`),500)
  try{await P.settle(60000)}finally{clearInterval(tick)}}
 await hook('step-start',{proj:step.proj,run:step.run})
 for(const place of cfg.places){
  panel.progress(`Run ${step.run+1}/${cfg.runs} · ${step.proj} · ${place}`)
  await hook('place-start',{proj:step.proj,place})
  const phases=[];P.where=`${step.proj}-${place}`
  for(const [name,action] of PHASES)phases.push(await runPhase(P,name,()=>action(P,PLACES[place]),60000))
  await hook('place-end',{proj:step.proj,place})
  state.results.push({run:step.run,projection:step.proj,place,phases})
 }
 // Switching to Grieger after the spline is cached: the first frames after it.
 if(step.proj==='mercator'&&cfg.switch&&cfg.projs.includes('grieger')){
  panel.progress(`Run ${step.run+1}/${cfg.runs} · switch Mercator → Grieger`)
  P.jump(PLACES.norway);await P.settle(60000);P.where=`${step.proj}-switch`
  const report=await runPhase(P,'switch-to-grieger',async()=>{
   const select=document.querySelector('#projection');select.value=CODES.grieger;select.dispatchEvent(new Event('change'))
   await waitSpline(manager,CODES.grieger,120000)
  },60000)
  state.results.push({run:step.run,projection:'grieger',place:'norway',phases:[report]})
 }
}
async function finish(state,panel){
 const data={meta:state.meta,results:state.results}
 let saved=null
 if(FRAMED){post({type:'done',data:JSON.parse(JSON.stringify(data))});panel.progress('Done');return}
 if(HOSTED){
  // One document per place and run (documents are limited to 256 KiB).
  try{
   const db=await globalThis.claude?.use?.('db')
   if(db){const session=state.meta.date.replace(/[^0-9]/g,'').slice(0,14);let n=0
    for(const result of state.results)await db.collection('benchRuns').doc(`${session}-${String(n++).padStart(3,'0')}`).set({session,meta:state.meta,result:JSON.parse(JSON.stringify(result))})
    saved='this page (Claude can read them)'}
  }catch(error){console.error('saving results',error)}
 }else try{saved=(await (await fetch('/bench-results',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json()).saved}catch{}
 globalThis.__benchResults=data
 await hook('done',data)
 panel.done(data,saved)
}

// ------------------------------------------------------------------ panel
function summarise(results){
 // Median over runs per projection/place/phase.
 const groups=new Map()
 for(const r of results)for(const p of r.phases){const k=`${r.place}|${p.phase}`;if(!groups.has(k))groups.set(k,{});const g=groups.get(k);(g[r.projection]??=[]).push(p)}
 const median=v=>{const s=v.filter(Number.isFinite).sort((a,b)=>a-b);return s.length?s[s.length>>1]:NaN}
 const rows=[]
 for(const [k,g] of groups){const [place,phase]=k.split('|');const row={place,phase};for(const [proj,list] of Object.entries(g))row[proj]={complete:median(list.map(p=>p.completeMs)),covered:median(list.map(p=>p.coveredMs)),gestureP95:median(list.map(p=>p.framesGesture.p95)),dropped:median(list.map(p=>p.framesGesture.dropped+p.framesAfter.dropped)),stalls:median(list.map(p=>p.stalls.totalMs)),maxStall:median(list.map(p=>p.stalls.maxMs))};rows.push(row)}
 return rows
}
function createPanel(){
 const el=document.createElement('div')
 el.style.cssText='position:fixed;left:8px;right:8px;bottom:8px;z-index:1000;max-height:45vh;overflow:auto;background:#fffe;color:#111;font:12px/1.35 system-ui,sans-serif;border-radius:8px;box-shadow:0 2px 12px #0005;padding:8px'
 document.body.append(el)
 const button=(label,fn)=>{const b=document.createElement('button');b.textContent=label;b.style.cssText='margin:4px 6px 0 0;padding:8px 10px;font:inherit';b.onclick=fn;return b}
 return {
  idle(cfg,begin,last){
   el.innerHTML=`<b>Frostmapper benchmark</b><br>Places: ${cfg.places.join(', ')} · ${cfg.runs} runs · ${cfg.projs.join(' vs ')}.<br>Keep the screen on and the page in front; it reloads once per projection. The first Grieger run builds the distortion spline (not measured).`
   const choice=document.createElement('div');choice.style.margin='6px 0 0'
   choice.append('Data layers: ')
   for(const [key,name] of Object.entries(DATA_LAYERS)){
    if(key==='snow')continue
    const label=document.createElement('label'),box=document.createElement('input');box.type='checkbox';box.id=`bench-layer-${key}`;box.checked=cfg.layers.includes(key)
    box.onchange=()=>{cfg.layers=box.checked?[...new Set([...cfg.layers,key])]:cfg.layers.filter(k=>k!==key)}
    label.style.marginRight='10px';label.append(box,' '+name);choice.append(label)
   }
   el.append(choice)
   const prog=document.createElement('label'),progBox=document.createElement('input');progBox.type='checkbox';progBox.id='bench-progressive';progBox.checked=cfg.progressive!==false
   progBox.onchange=()=>{cfg.progressive=progBox.checked};prog.append(progBox,' Progressive tiles');const progRow=document.createElement('div');progRow.style.margin='4px 0 0';progRow.append(prog);el.append(progRow)
   const queue=document.createElement('label'),queueBox=document.createElement('input');queueBox.type='checkbox';queueBox.id='bench-warp-queue';queueBox.checked=cfg.warpQueue!==false;queueBox.onchange=()=>{cfg.warpQueue=queueBox.checked};queue.append(queueBox,' Warp in the worker (off: OpenLayers\' canvas warp on the main thread)');const queueRow=document.createElement('div');queueRow.style.margin='4px 0 0';queueRow.append(queue);el.append(queueRow)
   const gpuLabel=document.createElement('label'),gpuBox=document.createElement('input');gpuBox.type='checkbox';gpuBox.id='bench-gpu';gpuBox.checked=cfg.gpu===true;gpuBox.onchange=()=>{cfg.gpu=gpuBox.checked};gpuLabel.append(gpuBox,' WebGPU warp manager (off: WebGL)');const gpuRow=document.createElement('div');gpuRow.style.margin='4px 0 0';gpuRow.append(gpuLabel);el.append(gpuRow)
   {const l=document.createElement('label'),sel=document.createElement('select');for(const o of [0,2,1]){const op=document.createElement('option');op.value=o;op.textContent=o?'pixel ratio '+o:'device pixel ratio';sel.append(op)}sel.value=cfg.dpr||0;sel.onchange=()=>{cfg.dpr=Number(sel.value)};l.append('Render at: ',sel);const r=document.createElement('div');r.style.margin='4px 0 0';r.append(l);el.append(r)}
   {const l=document.createElement('label'),b=document.createElement('input');b.type='checkbox';b.id='bench-record';b.checked=cfg.record===true;b.onchange=()=>{cfg.record=b.checked};l.append(b,' Record the source tiles on screen, frame by frame (for the tile viewer)');const r=document.createElement('div');r.style.margin='4px 0 0';r.append(l);el.append(r)}
   {const l=document.createElement('label'),sel=document.createElement('select');for(const o of ['','skip','discard','quarter','nodraw']){const op=document.createElement('option');op.value=o;op.textContent=o||'(none)';sel.append(op)}sel.value=cfg.diag||'';sel.onchange=()=>{cfg.diag=sel.value};l.append('Diagnostic: ',sel,' (skip: no GL at all · discard: page gets a 1x1 bitmap · quarter: half-size output · nodraw: upload only)');const r=document.createElement('div');r.style.margin='4px 0 0';r.append(l);el.append(r)}
   {const l=document.createElement('label'),b=document.createElement('input');b.type='checkbox';b.id='bench-pace';b.checked=cfg.pace!==false;b.onchange=()=>{cfg.pace=b.checked};l.append(b,' Lock the worker out while the page renders a frame (off: it draws flat out)');const r=document.createElement('div');r.style.margin='4px 0 0';r.append(l);el.append(r)}
   {const l=document.createElement('label'),b=document.createElement('input');b.type='checkbox';b.id='bench-tileworker';b.checked=cfg.tileWorker!==false;b.onchange=()=>{cfg.tileWorker=b.checked};l.append(b,' Tiles decoded in the worker (off: the browser)');const r=document.createElement('div');r.style.margin='4px 0 0';r.append(l);el.append(r)}
   el.append(button('Run',()=>begin(cfg)),button('Quick (Norway, 1 run)',()=>begin({...cfg,places:['norway'],runs:1})),button('Quick (singularity, 1 run)',()=>begin({...cfg,places:['singular'],runs:1})))
   if(last)el.append(button('Show last results',()=>this.done({meta:last.meta,results:last.results},null)))
  },
  progress(text){el.innerHTML=`<b>Benchmark running</b> — ${text}`;el.style.maxHeight='3em';if(FRAMED)post({type:'progress',text})},
  done(data,saved){
   el.style.maxHeight='60vh'
   const rows=summarise(data.results),projs=[...new Set(data.results.map(r=>r.projection))]
   const cell=v=>v?`${v.complete} / ${v.covered} / ${v.gestureP95} / ${v.dropped} / ${v.stalls} (${v.maxStall})`:'–'
   el.innerHTML=`<b>Results</b> ${saved?`saved to ${saved}`:'(not saved on the server: use Copy)'}<br><small>${data.meta?.device??''} · DPR ${data.meta?.dpr} · ${data.meta?.viewport?.join('×')} · app ${data.meta?.app}</small><br>
    <small>complete ms / covered ms / gesture frame p95 ms / frames dropped / stalls ms (longest)</small>
    <table style="border-collapse:collapse;margin-top:4px">${'<tr><th>place</th><th>phase</th>'+projs.map(p=>`<th>${p}</th>`).join('')+'</tr>'}${rows.map(r=>`<tr><td>${r.place}</td><td>${r.phase}</td>${projs.map(p=>`<td style="padding:0 6px;white-space:nowrap">${cell(r[p])}</td>`).join('')}</tr>`).join('')}</table>`
   el.append(button('Copy JSON',()=>navigator.clipboard?.writeText(JSON.stringify(data)).then(()=>alert('Copied'),()=>prompt('Copy',JSON.stringify(data)))),button('Close',()=>el.remove()))
  }
 }
}
