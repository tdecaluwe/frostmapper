import ImageLayer from 'ol/layer/Image.js'
import ImageCanvasSource from 'ol/source/ImageCanvas.js'
import {get as getProjection,getPointResolution,getTransform} from 'ol/proj.js'
import {getDistance} from 'ol/sphere.js'
import {DistortionField} from '../../../geo/distortion_field.js'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {debugActive} from '../debug/debug-flags.js?v=debug-menu-v6'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'

// Distortion of the current view against a source coordinate system, drawn
// locally (no tiles): log2 of the linear scale, so one unit is one source
// zoom level — what the contour bands are planned from. Hue per whole zoom,
// thin lines every quarter zoom (the band steps), thick lines at whole zooms.
// "Ground" is the view projection's own scale against the globe (metres).
// Values are normalised by metres per unit, so every source reads in zooms.
export const DISTORTION_SOURCES=[
 ['ground','Ground (true scale)'],
 ['EPSG:3857','Web Mercator'],
 ['EPSG:4326','Geographic (lon/lat)'],
 ['EPSG:3031','Antarctic polar stereographic'],
 ['EPSG:3035','LAEA Europe']
]
const GRID=10,STEPS=4,HUES=[205,150,45,0,285,95]

function sampler(view,sourceCode){
 if(sourceCode==='ground')return point=>{const r=getPointResolution(view,1,point,'m');return Number.isFinite(r)&&r>0?Math.log2(r):null}
 const source=getProjection(sourceCode)
 if(!source)return ()=>null
 let field
 try{field=new DistortionField(view,source,{transforms:getTransform})}catch{return ()=>null}
 const offset=Math.log2((view.getMetersPerUnit()||1)/(source.getMetersPerUnit()||1))
 return point=>{const v=field.at(point);return v==null||!Number.isFinite(v)?null:v+offset}
}

// Values on the render grid (in quarter zooms): each grid point is
// transformed once and the local scale taken from its neighbours (the same
// log2 sqrt|det J| as DistortionField, unwrapped across the source's
// antimeridian). Ground scale uses OpenLayers' point resolution.
function sampleGrid(view,sourceCode,extent,gw,gh,dx,dy,pointSample){
 const grid=new Float64Array(gw*gh)
 const ground=sourceCode==='ground',source=getProjection(ground?'EPSG:4326':sourceCode);if(!source){grid.fill(NaN);return grid}
 const transform=getTransform(view,source),back=getTransform(source,view),xs=new Float64Array(gw*gh),ys=new Float64Array(gw*gh),point=[0,0]
 const tolerance=Math.max(dx,dy)*.01
 const worldWidth=source.canWrapX()?source.getExtent()[2]-source.getExtent()[0]:0,offset=Math.log2((view.getMetersPerUnit()||1)/(source.getMetersPerUnit()||1))
 for(let j=0;j<gh;j++)for(let i=0;i<gw;i++){
  point[0]=extent[0]+i*dx;point[1]=extent[3]-j*dy;let p
  try{p=transform(point,undefined,2)}catch{p=null}
  // Points outside the source's domain (e.g. clamped beyond 85° in Web
  // Mercator) do not map back: no value there.
  let valid=p&&Number.isFinite(p[0])&&Number.isFinite(p[1])
  if(valid&&!ground){let q;try{q=back(p.slice(),undefined,2)}catch{q=null}valid=q&&Math.abs(q[0]-point[0])+Math.abs(q[1]-point[1])<tolerance+Math.abs(view.canWrapX()?Math.round((q[0]-point[0])/(view.getExtent()[2]-view.getExtent()[0]))*(view.getExtent()[2]-view.getExtent()[0]):0)}
  const o=j*gw+i;if(valid){xs[o]=p[0];ys[o]=p[1]}else{xs[o]=NaN;ys[o]=NaN}
 }
 if(ground){
  // Metres per view unit: ground distance to the neighbouring grid points.
  const at=o=>[xs[o],ys[o]],distance=(a,b,span)=>xs[a]===xs[a]&&xs[b]===xs[b]?getDistance(at(a),at(b))/span:NaN
  for(let j=0;j<gh;j++)for(let i=0;i<gw;i++){
   const o=j*gw+i,hx=i<gw-1?distance(o,o+1,dx):distance(o-1,o,dx),hy=j<gh-1?distance(o,o+gw,dy):distance(o-gw,o,dy),r=(hx+hy)/2
   grid[o]=r>0?Math.log2(r)*STEPS:NaN
  }
  return grid
 }
 const unwrap=(x,reference)=>worldWidth?x-worldWidth*Math.round((x-reference)/worldWidth):x
 const diff=(o,a,b,span)=>{ // derivative between grid points a and b (span grid steps)
  if(xs[a]!==xs[a]||xs[b]!==xs[b])return null
  return [(unwrap(xs[b],xs[o])-unwrap(xs[a],xs[o]))/span,(ys[b]-ys[a])/span]
 }
 for(let j=0;j<gh;j++)for(let i=0;i<gw;i++){
  const o=j*gw+i;if(xs[o]!==xs[o]){grid[o]=NaN;continue}
  const ex=i>0&&i<gw-1?diff(o,o-1,o+1,2*dx):i<gw-1?diff(o,o,o+1,dx):diff(o,o-1,o,dx)
  const ey=j>0&&j<gh-1?diff(o,o-gw,o+gw,2*dy):j<gh-1?diff(o,o,o+gw,dy):diff(o,o-gw,o,dy)
  const det=ex&&ey?Math.abs(ex[0]*ey[1]-ex[1]*ey[0]):NaN
  grid[o]=det>1e-16?(Math.log2(det)/2+offset)*STEPS:NaN
 }
 return grid
}

// Colour per quarter zoom: hue per whole zoom, lighter per quarter.
const colours=new Map()
function colourOf(q){
 let c=colours.get(q);if(c)return c
 const zoom=Math.floor(q/STEPS),hue=HUES[((zoom%HUES.length)+HUES.length)%HUES.length],[r,g,b]=hsl(hue,.55,(62+((q%STEPS+STEPS)%STEPS)*5)/100)
 c=`rgb(${r},${g},${b})`;colours.set(q,c);return c
}

// Clip a polygon (points with values) to value >= level (keepAbove) or < level.
function clip(points,level,keepAbove){
 const out=[]
 for(let i=0;i<points.length;i++){
  const a=points[i],b=points[(i+1)%points.length],ina=keepAbove?a[2]>=level:a[2]<level,inb=keepAbove?b[2]>=level:b[2]<level
  if(ina)out.push(a)
  if(ina!==inb){const t=(level-a[2])/(b[2]-a[2]);out.push([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,level])}
 }
 return out
}

// Vector bands: the value is sampled on a grid and taken as linear on each
// half cell, where every quarter-zoom band is a convex polygon. Polygons of
// one colour are filled as one path; contour lines are stroked as two paths
// (quarter and whole zooms). The canvas anti-aliases the edges.
function render(extent,resolution,pixelRatio,size,projection,sourceCode,readout){
 const [width,height]=size.map(Math.round),canvas=document.createElement('canvas');canvas.width=width;canvas.height=height
 const sample=sampler(projection,sourceCode),step=GRID*pixelRatio,gw=Math.ceil(width/step)+1,gh=Math.ceil(height/step)+1
 const px=(extent[2]-extent[0])/width,py=(extent[3]-extent[1])/height
 const grid=sampleGrid(projection,sourceCode,extent,gw,gh,step*px,step*py,sample)
 const fills=new Map(),quarterLines=new Path2D(),wholeLines=new Path2D()
 const triangle=(a,b,c)=>{
  if(!(a[2]===a[2]&&b[2]===b[2]&&c[2]===c[2]))return
  const low=Math.floor(Math.min(a[2],b[2],c[2])),high=Math.floor(Math.max(a[2],b[2],c[2]))
  for(let q=low;q<=high;q++){
   let polygon=[a,b,c]
   if(q>low)polygon=clip(polygon,q,true)
   if(q<high)polygon=clip(polygon,q+1,false)
   if(polygon.length<3)continue
   let path=fills.get(q);if(!path){path=new Path2D();fills.set(q,path)}
   path.moveTo(polygon[0][0],polygon[0][1]);for(let i=1;i<polygon.length;i++)path.lineTo(polygon[i][0],polygon[i][1]);path.closePath()
  }
  // Contour segments at each quarter level crossing the triangle.
  for(let q=low+1;q<=high;q++){
   const points=[]
   for(const [p0,p1] of [[a,b],[b,c],[c,a]])if((p0[2]<q)!==(p1[2]<q)){const t=(q-p0[2])/(p1[2]-p0[2]);points.push([p0[0]+(p1[0]-p0[0])*t,p0[1]+(p1[1]-p0[1])*t])}
   if(points.length===2){const path=q%STEPS===0?wholeLines:quarterLines;path.moveTo(points[0][0],points[0][1]);path.lineTo(points[1][0],points[1][1])}
  }
 }
 // Cells whose corners share a band are merged into one rectangle per run;
 // triangles only where a band edge crosses.
 for(let j=0;j<gh-1;j++){
  let runStart=-1,runBand=0
  const flush=end=>{if(runStart<0)return;let path=fills.get(runBand);if(!path){path=new Path2D();fills.set(runBand,path)}path.rect(runStart*step,j*step,(end-runStart)*step,step);runStart=-1}
  for(let i=0;i<gw-1;i++){
   const a=grid[j*gw+i],b=grid[j*gw+i+1],c=grid[(j+1)*gw+i],d=grid[(j+1)*gw+i+1],band=Math.floor(a)
   if(a===a&&b===b&&c===c&&d===d&&Math.floor(b)===band&&Math.floor(c)===band&&Math.floor(d)===band){
    if(runStart>=0&&band!==runBand)flush(i)
    if(runStart<0){runStart=i;runBand=band}
    continue
   }
   flush(i)
   const x0=i*step,y0=j*step,x1=x0+step,y1=y0+step
   const tl=[x0,y0,a],tr=[x1,y0,b],bl=[x0,y1,c],br=[x1,y1,d]
   triangle(tl,tr,br);triangle(tl,br,bl)
  }
  flush(gw-1)
 }
 const ctx=canvas.getContext('2d')
 // Seams between colours fall on band boundaries, which the lines cover.
 for(const [q,path] of fills){ctx.fillStyle=colourOf(q);ctx.fill(path)}
 ctx.lineCap='round';ctx.strokeStyle='rgba(30,40,45,.35)';ctx.lineWidth=pixelRatio;ctx.stroke(quarterLines)
 ctx.strokeStyle='rgba(30,40,45,.7)';ctx.lineWidth=1.6*pixelRatio;ctx.stroke(wholeLines)
 readout(sample,extent)
 return canvas
}

function hsl(h,s,l){const a=s*Math.min(l,1-l),f=n=>{const k=(n+h/30)%12;return Math.round(255*(l-a*Math.max(-1,Math.min(k-3,9-k,1))))};return [f(0),f(8),f(4)]}

export function addDistortionLayer(map){
 const container=document.createElement('div'),label=document.createElement('label'),toggle=document.createElement('input')
 toggle.type='checkbox';toggle.id='distortion-toggle';label.append(toggle,' Distortion');container.append(label)
 const panel=document.createElement('div');panel.className='distortion-panel';panel.hidden=true
 const select=document.createElement('select');select.id='distortion-source';select.setAttribute('aria-label','Distortion relative to')
 for(const [value,text] of DISTORTION_SOURCES){const option=document.createElement('option');option.value=value;option.textContent=text;select.append(option)}
 const note=document.createElement('small');note.textContent='Relative scale in zoom levels · lines every ¼ zoom'
 const value=document.createElement('output');value.className='distortion-value'
 panel.append(select,value,note);container.append(panel);layerMenu('debug').append(container)
 let sample=null,pointer=null
 const show=()=>{
  if(!sample)return
  const coordinate=pointer??map.getView().getCenter(),v=coordinate&&sample(coordinate)
  value.value=v==null?'No value here':`${v>=0?'+':''}${v.toFixed(2)} zoom ${pointer?'at pointer':'at centre'}`
 }
 const source=new ImageCanvasSource({ratio:1.25,canvasFunction:(extent,resolution,pixelRatio,size,projection)=>render(extent,resolution,pixelRatio,size,projection,select.value,s=>{sample=s;show()})})
 const layer=new ImageLayer({source,visible:false,opacity:.65,zIndex:12})
 map.addLayer(layer)
 // Its saved on/off state is kept, but it only shows while debug mode is on.
 const apply=()=>{layer.setVisible(toggle.checked&&debugActive());panel.hidden=!toggle.checked}
 toggle.addEventListener('change',apply);globalThis.addEventListener('frostmapper:debug',apply)
 select.addEventListener('change',()=>{source.changed();save()})
 map.on('pointermove',event=>{if(!layer.getVisible()||event.dragging)return;pointer=event.coordinate;show()})
 map.getViewport().addEventListener('pointerleave',()=>{pointer=null;show()})
 const save=persistToggle('layer:distortion',toggle,{layer,extra:{read:()=>({source:select.value}),apply:state=>{if(DISTORTION_SOURCES.some(([code])=>code===state.source))select.value=state.source}}})
 const updateReferences=()=>{
  const current=map.getView().getProjection().getCode()
  for(const option of select.options)option.disabled=option.value===current
  if(select.value===current){
   select.value='ground'
   sample=null
   pointer=null
   source.changed()
   save()
  }
 }
 map.on('change:view',updateReferences)
 updateReferences()
 return layer
}
