import {registerMapInspection} from '../controls/map-inspection.js?v=seasonal-inspect-v1'
import {persistToggle,changed} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import TileLayer from 'ol/layer/Tile.js'
import proj4 from 'proj4'
import {register} from 'ol/proj/proj4.js'
import {get as getProjection,transform,transformExtent} from 'ol/proj.js'
import {createMapView} from '../projections/view.js?v=viewport-model'
import {SnowSeasonRasterSource} from '../snow-season/raster-source.js?v=band-atlas-v1'
import {SNOW_EXTENT,cellKey} from '../snow-season/grid.js?v=snow-serial-v6'
import {SnowSeasonEstimator} from '../snow-season/season-estimator.js?v=snow-serial-v6'
import {SNOW_DEPTHS_CM} from '../snow-season/depths.js?v=snow-serial-v6'
import {chunksForExtent,displayTileExtent,SNOW_RESOLUTIONS} from '../snow-season/chunk-grid.js?v=snow-serial-v6'
import {SnowTabRecovery} from '../snow-season/tab-recovery.js?v=snow-serial-v6'

export class SnowSeasonLayer{
 constructor(map){
  this.map=map;this.generation=0;this.metric='length';this.grid=null;this.worker=null;this.requests=new Map();this.requestId=0;this.inspectionId=0
  this.minimumDepth=0
  try{const saved=Number(localStorage.getItem('frostmapper.snowMinimumDepthCm'));if(SNOW_DEPTHS_CM.includes(saved))this.minimumDepth=saved}catch{}
  proj4.defs('EPSG:32633','+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs');register(proj4);getProjection('EPSG:32633').setExtent(SNOW_EXTENT)
  this.source=new SnowSeasonRasterSource(tile=>this.request('render',tile));this.layer=new TileLayer({properties:{storageLabel:'Snow season · 95%',storageId:'snow-season',storageStores:[{database:'frostmapper-snow-network',store:'state'},{database:'frostmapper-snow-seasons',store:'chunks'},{database:'frostmapper-snow-seasons',store:'summaries'}]},source:this.source,visible:false,opacity:.6,zIndex:9,preload:1});this.layer.set('name','snow-season');map.addLayer(this.layer)
  this.source.setActive(false)
  // Users of the data without showing the layer (property filters): the
  // layer then renders transparently, so its tiles load and can be sampled.
  this.dataUsers=new Set();this.opacity=this.layer.getOpacity()
  this.chunkCenters=chunksForExtent(SNOW_EXTENT).map(({cx,cy,key})=>{
   const [west,south,east,north]=displayTileExtent(SNOW_RESOLUTIONS.length-1,cx,cy)
   return {key,coordinate:[(west+Math.min(east,SNOW_EXTENT[2]))/2,(Math.max(south,SNOW_EXTENT[1])+north)/2]}
  })
  this.centerProjection=null
  this.source.on(['season-pixels','reprojection-pixels'],()=>{if(this.layer.getVisible())map.render()})
  map.on('movestart',()=>this.source.setMoving(true))
  this.createControls();map.on('moveend',()=>{this.updateView();this.source.setMoving(false);if(this.layer.getVisible())map.render()});map.on('change:view',()=>this.updateView())
  registerMapInspection(map,{root:this.readout,close:()=>{this.cancelInspection();this.readout.hidden=true},inspect:event=>{
   if(!this.toggle.checked)return false
   this.inspect(event.coordinate)
   return true
  }})
  persistToggle('layer:snow-season',this.toggle,{extra:{read:()=>({metric:this.metric,depth:this.minimumDepth}),apply:state=>{
   if(['length','start','end'].includes(state.metric)&&state.metric!==this.metric){this.metric=state.metric;this.selector.value=state.metric;this.updateLegend()}
   if(SNOW_DEPTHS_CM.includes(state.depth)&&state.depth!==this.minimumDepth)this.setMinimumDepth(state.depth)
  }}})
  // A ?snow= link wins over the saved state.
  const selected=new URL(location.href).searchParams.get('snow')
  if(['1','length','start','end'].includes(selected)){this.toggle.checked=true;if(selected!=='1'){this.metric=selected;this.selector.value=selected}this.enable()}
  this.recovery=new SnowTabRecovery({resume:(force,options)=>this.resumeWorker(force,options),restart:()=>this.restartWorker(),flush:()=>this.worker?.postMessage({type:'flush'})})
  this.updateView()
 }
 createControls(){
  const root=document.createElement('div');root.id='snow-season-controls'
  const row=document.createElement('div');row.className='trek-row'
  const label=document.createElement('label'),toggle=document.createElement('input');toggle.id='snow-season-toggle';toggle.type='checkbox';label.append(toggle,' Snow season · 95%');row.append(label)
  const show=document.createElement('button');show.type='button';show.textContent='↗';show.title='Zoom to snow-season data';show.setAttribute('aria-label',show.title);row.append(show);root.append(row)
  const panel=document.createElement('div');panel.className='snow-season-panel';panel.hidden=true
  const selector=document.createElement('select');selector.id='snow-season-metric';selector.setAttribute('aria-label','Snow-season metric')
  for(const [value,text] of [['length','Season length'],['start','Start date (95%)'],['end','End date (95%)']]){const option=document.createElement('option');option.value=value;option.textContent=text;selector.append(option)}
  panel.append(selector)
  const depthLabel=document.createElement('label');depthLabel.className='snow-season-depth-label';depthLabel.htmlFor='snow-season-depth';depthLabel.append('Minimum snow depth')
  const depthOutput=document.createElement('output');depthOutput.htmlFor='snow-season-depth';depthLabel.append(depthOutput)
  const depth=document.createElement('input');depth.type='range';depth.id='snow-season-depth';depth.min='0';depth.max='20';depth.step='5';depth.value=String(this.minimumDepth);depth.setAttribute('aria-label','Minimum snow depth in centimetres');depth.setAttribute('list','snow-depth-stops')
  const stops=document.createElement('datalist');stops.id='snow-depth-stops'
  for(const cm of SNOW_DEPTHS_CM){const option=document.createElement('option');option.value=String(cm);option.label=`${cm} cm`;stops.append(option)}
  panel.append(depthLabel,depth,stops)
  const gradient=document.createElement('div');gradient.className='snow-season-gradient';gradient.setAttribute('aria-hidden','true');panel.append(gradient)
  const legend=document.createElement('div');legend.className='snow-season-legend';panel.append(legend)
  const status=document.createElement('small');status.id='snow-season-status';status.className='snow-season-status';status.setAttribute('role','status');status.textContent='Starting background snow collection…'
  const readout=document.createElement('section'),readoutTitle=document.createElement('h3'),readoutText=document.createElement('p')
  readout.id='snow-season-readout';readout.className='snow-season-map-readout';readout.hidden=true
  readoutTitle.textContent='Snow season';readoutText.setAttribute('role','status')
  readout.append(readoutTitle,readoutText);document.body.append(readout)
  const retry=document.createElement('button');retry.type='button';retry.textContent='Retry';retry.className='snow-season-retry';retry.hidden=true
  const cohort=new SnowSeasonEstimator().cohort,note=document.createElement('small');note.className='snow-season-note';note.textContent=`NVE · 1 km · ${cohort.firstEndYear}–${cohort.lastEndYear} winters. 95% per endpoint. Bands mark provisional estimates.`;panel.append(note)
  root.append(status,retry,panel);layerMenu('data').append(root)
  Object.assign(this,{toggle,panel,selector,gradient,legend,status,readout,readoutText,retry,depth,depthOutput})
  depth.addEventListener('input',()=>this.setMinimumDepth(Number(depth.value)))
  toggle.addEventListener('change',()=>this.enable());selector.addEventListener('change',()=>{this.metric=selector.value;changed();const url=new URL(location.href);url.searchParams.set('snow',this.metric);history.replaceState(null,'',url);this.updateLegend();this.redraw()});show.addEventListener('click',()=>{toggle.checked=true;this.enable();this.showData()});retry.addEventListener('click',()=>this.updateView(true))
  this.updateLegend();this.updateDepthLabel()
 }
 setMinimumDepth(cm){
  if(!SNOW_DEPTHS_CM.includes(cm))throw new RangeError('Invalid snow depth')
  this.minimumDepth=cm;this.depth.value=String(cm);this.cancelInspection();this.readout.hidden=true
  try{localStorage.setItem('frostmapper.snowMinimumDepthCm',String(cm))}catch{}
  changed()
  this.updateDepthLabel();this.redraw()
 }
 sampleSeasonLength(lonlat){
  try{return this.source.sampleSeasonLength(transform(lonlat,'EPSG:4326','EPSG:32633'))}catch{return null}
 }
 updateDepthLabel(){const text=this.minimumDepth?`≥ ${this.minimumDepth} cm`:'> 0 cm';this.depthOutput.value=text;this.depth.setAttribute('aria-valuetext',text)}
 updateLegend(){
  this.gradient.style.transform=this.metric==='start'?'scaleX(-1)':''
  const labels=this.metric==='length'?['0','90','180','270','365 days']:['Sep','Dec','Mar','Jun','Aug']
  this.legend.replaceChildren(...labels.map(text=>{const span=document.createElement('span');span.textContent=text;return span}))
 }
 enable(){
  const shown=this.toggle.checked,needed=shown||this.dataUsers.size>0
  this.panel.hidden=!shown;this.layer.setOpacity(shown?this.opacity:0);this.layer.setVisible(needed);this.source.setActive(needed)
  const url=new URL(location.href);if(shown)url.searchParams.set('snow',this.metric);else url.searchParams.delete('snow');history.replaceState(null,'',url)
  this.redraw();if(needed)this.updateView();if(!shown){this.cancelInspection();this.readout.hidden=true}
 }
 /** Loads snow data for `user` (e.g. a property filter) whether or not the
  * layer is shown; showing stays the user's choice. */
 useData(user,on){
  if(on===this.dataUsers.has(user))return
  if(on)this.dataUsers.add(user);else this.dataUsers.delete(user)
  this.enable()
 }
 showData(){
  let native
  try{native=transform(this.map.getView().getCenter(),this.map.getView().getProjection(),'EPSG:32633')}catch{}
  const valid=native&&native.every(Number.isFinite)&&native[0]>=SNOW_EXTENT[0]&&native[0]<=SNOW_EXTENT[2]&&native[1]>=SNOW_EXTENT[1]&&native[1]<=SNOW_EXTENT[3]
  const center=valid?transform(native,'EPSG:32633','EPSG:4326'):[7.715058,62.114905]
  if(this.map.getView().getProjection().getCode()==='EPSG:3031'){
   this.map.setView(createMapView('EPSG:3857',center,12));document.querySelector('#projection').value='EPSG:3857'
  }else{
   const p=this.map.getView().getProjection(),c=transform(center,'EPSG:4326',p),nativeCenter=transform(center,'EPSG:4326','EPSG:32633')
   const extent=transformExtent([nativeCenter[0]-4000,nativeCenter[1]-4000,nativeCenter[0]+4000,nativeCenter[1]+4000],'EPSG:32633',p,8)
   if(extent.every(Number.isFinite)){this.map.getView().fit(extent,{size:this.map.getSize(),padding:[15,55,15,15]});this.map.getView().setCenter(c)}
  }
  this.updateView()
 }
 ensureWorker(){
  if(this.worker)return true
  try{this.worker=new Worker(new URL('../snow-season/season-worker.js?v=snow-zoom-v1',import.meta.url),{type:'module'})}catch{this.status.dataset.state='error';this.status.textContent='Snow worker unavailable';this.retry.hidden=false;return false}
  const worker=this.worker
  worker.onmessage=({data})=>{
   if(this.worker!==worker)return
   if(data.id&&this.requests.has(data.id)){
    const pending=this.requests.get(data.id);this.requests.delete(data.id)
    if(data.type==='request-error')pending.reject(new Error(data.message))
    else if(data.type==='tile'){
     if(data.seasonLengths)data.pixels.seasonLengths=data.seasonLengths
     pending.resolve(data.pixels)
    }else pending.resolve(data.value)
    return
   }
   if(data.type==='chunks')this.source.chunksChanged(data.keys)
   else if(data.type==='progress'&&!data.paused){
    this.retry.hidden=true;this.status.dataset.state=data.collecting?'collecting':'idle'
    this.status.textContent=data.total?`Snow data: ${data.completed.toLocaleString()} / ${data.total.toLocaleString()} cell-winters${data.active?` · fetching ${data.active}`:data.processing?' · calculating…':data.collecting?' · saving…':' · cached'}`:(data.preparing?'Snow data: reading cached chunks…':'Snow data: move to Norway or Sweden to collect')
   }
   else if(data.type==='error'){this.status.dataset.state='error';this.status.textContent=data.retrying?'Snow connection interrupted · retrying automatically…':`Snow data unavailable: ${data.message}`;this.retry.hidden=false}
  }
  worker.onerror=()=>{
   if(this.worker!==worker)return
   this.status.dataset.state='error';this.status.textContent='Snow worker unavailable';this.retry.hidden=false
   for(const pending of this.requests.values())pending.reject(new Error('Snow worker unavailable'))
   this.requests.clear();worker.terminate();this.worker=null
  }
  return true
 }
 resumeWorker(force,options){
  if(!this.worker){this.source.invalidate();this.updateView(true)}
  return this.request('resume',{force},options)
 }
 restartWorker(){
  this.cancelInspection();this.readout.hidden=true
  this.worker?.terminate();this.worker=null
  for(const pending of this.requests.values())pending.reject(new DOMException('Snow worker restarted','AbortError'))
  this.requests.clear();this.source.invalidate();this.updateView(true)
 }
 request(type,payload,{signal}={}){
  if(signal?.aborted)return Promise.reject(signal.reason??new DOMException('Snow request cancelled','AbortError'))
  if(!this.ensureWorker())return Promise.reject(new Error('Snow worker unavailable'))
  const id=++this.requestId
  return new Promise((resolve,reject)=>{
   const cleanup=()=>signal?.removeEventListener('abort',abort)
   const abort=()=>{this.requests.delete(id);cleanup();reject(signal.reason??new DOMException('Snow request cancelled','AbortError'))}
   this.requests.set(id,{resolve:value=>{cleanup();resolve(value)},reject:error=>{cleanup();reject(error)}})
   signal?.addEventListener('abort',abort,{once:true})
   try{this.worker.postMessage({...payload,type,id})}catch(error){this.requests.delete(id);cleanup();reject(error)}
  })
 }
 updateView(retry=false){
  if(retry)this.retry.hidden=true;this.cancelInspection();this.readout.hidden=true;const view=this.map.getView();let extent=null
  try{extent=transformExtent(view.calculateExtent(this.map.getSize()),view.getProjection(),'EPSG:32633',16);if(!extent.every(Number.isFinite))extent=null}catch{}
  const size=this.map.getSize(),nativeResolution=extent&&size?.[0]&&size?.[1]?Math.max((extent[2]-extent[0])/size[0],(extent[3]-extent[1])/size[1]):null
  this.grid={extent};this.source.setViewport(extent,nativeResolution);if(!this.ensureWorker())return
  // Collection is independent of layer visibility. The worker retains previous jobs.
  this.worker.postMessage({type:'view',generation:++this.generation,extent,nativeResolution,distances:this.chunkDistances(view,size),retry})
 }
 chunkDistances(view,size){
  const center=view.getCenter(),projection=view.getProjection()
  const sigma=size&&view.getResolution()*Math.min(...size)/2
  if(!center||!sigma)return null
  if(this.centerProjection!==projection){
   this.centerProjection=projection
   this.projectedChunkCenters=this.chunkCenters.map(({key,coordinate})=>{
    try{return [key,transform(coordinate,'EPSG:32633',projection)]}catch{return [key,[NaN,NaN]]}
   })
  }
  const bounds=projection.getExtent(),worldWidth=projection.canWrapX()&&bounds?bounds[2]-bounds[0]:0
  const distances={}
  for(const [key,[x,y]] of this.projectedChunkCenters){
   let dx=x-center[0]
   if(worldWidth)dx-=worldWidth*Math.round(dx/worldWidth)
   distances[key]=(dx/sigma)**2+((y-center[1])/sigma)**2
  }
  return distances
 }
 redraw(){this.source.setDepth(this.minimumDepth);this.source.setMetric(this.metric)}
 cancelInspection(){this.inspectionId++}
 async inspect(coordinate){
  if(!this.toggle.checked)return
  let native;try{native=transform(coordinate,this.map.getView().getProjection(),'EPSG:32633')}catch{return}
  this.cancelInspection();const inspection=this.inspectionId
  this.readout.hidden=false;this.readoutText.textContent='Reading snow-season data…'
  let record;try{record=await this.request('inspect',{key:cellKey(...native),minimumDepth:this.minimumDepth})}catch{if(inspection===this.inspectionId){this.readout.hidden=false;this.readoutText.textContent='Snow data unavailable'}return}
  if(inspection!==this.inspectionId||!this.toggle.checked)return
  this.readout.hidden=false
  if(!record){this.readoutText.textContent='Cell not calculated yet';return}
  if(record.status==='outside-model'){this.readoutText.textContent='Outside seNorge model coverage';return}
  const provisional=record.status==='provisional'?`Provisional · ${record.loadedYears}/${record.totalYears} winters loaded. `:''
  if(record.days===null){this.readoutText.textContent=provisional+'Historical data incomplete in this cell';return}
  if(record.days===0){this.readoutText.textContent=provisional+'No common snow-season period';return}
  const date=md=>new Intl.DateTimeFormat(undefined,{day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(`2000-${md}T00:00:00Z`))
  const whole=record.wholeYears,coverage=whole&&!provisional?` Whole period: ${whole.minimum===whole.maximum?whole.minimum:`${whole.minimum}–${whole.maximum}`}/${record.totalYears} winters.`:''
  this.readoutText.textContent=`${provisional}${this.minimumDepth?`≥ ${this.minimumDepth}`:'> 0'} cm · ${record.days} days · ${date(record.start)}–${date(record.end)}.${coverage}${record.unknownYears?' Some winters have incomplete depth data.':''}`
 }
}
export function addSnowSeasonLayer(map){return new SnowSeasonLayer(map)}
