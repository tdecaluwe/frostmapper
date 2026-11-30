import ImageLayer from 'ol/layer/Image.js'
import ImageCanvasSource from 'ol/source/ImageCanvas.js'
import {get as getProjection,getPointResolution} from 'ol/proj.js'
import {DistortionField} from '../reprojection/distortion.js?v=atlas-fast-v2'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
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
 const field=new DistortionField(view,source),offset=Math.log2((view.getMetersPerUnit()||1)/(source.getMetersPerUnit()||1))
 return point=>{const v=field.at(point);return v==null||!Number.isFinite(v)?null:v+offset}
}

// Colour per quarter zoom (hue per whole zoom, lighter per quarter), packed
// as little-endian RGBA words; built on demand.
const colours=new Map()
function colourOf(q){
 let c=colours.get(q);if(c!==undefined)return c
 const zoom=Math.floor(q/STEPS),hue=HUES[((zoom%HUES.length)+HUES.length)%HUES.length],[r,g,b]=hsl(hue,.55,(62+((q%STEPS+STEPS)%STEPS)*5)/100)
 c=(255<<24|b<<16|g<<8|r)>>>0;colours.set(q,c);return c
}
const NONE=-2147483648

// Coloured at CSS-pixel resolution, then scaled to the canvas (smooth field;
// lines one CSS pixel wide): a ninth of the pixels on 3x screens.
function render(extent,resolution,pixelRatio,size,projection,sourceCode,readout){
 const [width,height]=size.map(Math.round),canvas=document.createElement('canvas');canvas.width=width;canvas.height=height
 const w=Math.max(1,Math.round(width/pixelRatio)),h=Math.max(1,Math.round(height/pixelRatio))
 const sample=sampler(projection,sourceCode),gw=Math.ceil(w/GRID)+1,gh=Math.ceil(h/GRID)+1
 const grid=new Float64Array(gw*gh),px=(extent[2]-extent[0])/w,py=(extent[3]-extent[1])/h
 for(let j=0;j<gh;j++)for(let i=0;i<gw;i++){const v=sample([extent[0]+i*GRID*px,extent[3]-j*GRID*py]);grid[j*gw+i]=v??NaN}
 const small=document.createElement('canvas');small.width=w;small.height=h
 const sctx=small.getContext('2d'),image=sctx.createImageData(w,h),pixels=new Uint32Array(image.data.buffer),quarter=new Int32Array(w*h)
 for(let y=0;y<h;y++){
  const gy=y/GRID,j=Math.min(gh-2,Math.floor(gy)),fy=gy-j,row=j*gw,next=row+gw
  for(let x=0;x<w;x++){
   const gx=x/GRID,i=Math.min(gw-2,Math.floor(gx)),fx=gx-i
   const top=grid[row+i]+(grid[row+i+1]-grid[row+i])*fx,bottom=grid[next+i]+(grid[next+i+1]-grid[next+i])*fx,v=top+(bottom-top)*fy,o=y*w+x
   if(v!==v){quarter[o]=NONE;continue}
   const q=Math.floor(v*STEPS);quarter[o]=q;pixels[o]=colourOf(q)
  }
 }
 // Lines where the quarter changes: thin per quarter, darker per whole zoom.
 const data=image.data
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const o=y*w+x,q=quarter[o];if(q===NONE)continue
  const right=x+1<w?quarter[o+1]:q,below=y+1<h?quarter[o+w]:q
  const edge=(right!==q&&right!==NONE)||(below!==q&&below!==NONE);if(!edge)continue
  const whole=(right!==NONE&&Math.floor(right/STEPS)!==Math.floor(q/STEPS))||(below!==NONE&&Math.floor(below/STEPS)!==Math.floor(q/STEPS)),k=whole?.25:.6,p=o*4
  data[p]*=k;data[p+1]*=k;data[p+2]*=k
 }
 sctx.putImageData(image,0,0)
 const ctx=canvas.getContext('2d');ctx.imageSmoothingEnabled=true;ctx.drawImage(small,0,0,width,height)
 small.width=0;small.height=0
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
 panel.append(select,value,note);container.append(panel);layerMenu('data').append(container)
 let sample=null,pointer=null
 const show=()=>{
  if(!sample)return
  const coordinate=pointer??map.getView().getCenter(),v=coordinate&&sample(coordinate)
  value.value=v==null?'No value here':`${v>=0?'+':''}${v.toFixed(2)} zoom ${pointer?'at pointer':'at centre'}`
 }
 const source=new ImageCanvasSource({ratio:1.25,canvasFunction:(extent,resolution,pixelRatio,size,projection)=>render(extent,resolution,pixelRatio,size,projection,select.value,s=>{sample=s;show()})})
 const layer=new ImageLayer({source,visible:false,opacity:.65,zIndex:12})
 map.addLayer(layer)
 toggle.addEventListener('change',()=>{layer.setVisible(toggle.checked);panel.hidden=!toggle.checked})
 select.addEventListener('change',()=>{source.changed();save()})
 map.on('pointermove',event=>{if(!layer.getVisible()||event.dragging)return;pointer=event.coordinate;show()})
 map.getViewport().addEventListener('pointerleave',()=>{pointer=null;show()})
 const save=persistToggle('layer:distortion',toggle,{layer,extra:{read:()=>({source:select.value}),apply:state=>{if(DISTORTION_SOURCES.some(([code])=>code===state.source))select.value=state.source}}})
 return layer
}
