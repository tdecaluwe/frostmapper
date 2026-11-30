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

function render(extent,resolution,pixelRatio,size,projection,sourceCode,readout){
 const [width,height]=size.map(Math.round),canvas=document.createElement('canvas');canvas.width=width;canvas.height=height
 const sample=sampler(projection,sourceCode),step=GRID*pixelRatio,gw=Math.ceil(width/step)+1,gh=Math.ceil(height/step)+1
 const grid=new Float64Array(gw*gh),px=(extent[2]-extent[0])/width,py=(extent[3]-extent[1])/height
 for(let j=0;j<gh;j++)for(let i=0;i<gw;i++){const v=sample([extent[0]+i*step*px,extent[3]-j*step*py]);grid[j*gw+i]=v??NaN}
 // Per pixel: bilinear value, quarter index, colour; then lines where the index changes.
 const ctx=canvas.getContext('2d'),image=ctx.createImageData(width,height),data=image.data,quarter=new Int32Array(width*height)
 for(let y=0;y<height;y++){
  const gy=y/step,j=Math.min(gh-2,Math.floor(gy)),fy=gy-j
  for(let x=0;x<width;x++){
   const gx=x/step,i=Math.min(gw-2,Math.floor(gx)),fx=gx-i,a=grid[j*gw+i],b=grid[j*gw+i+1],c=grid[(j+1)*gw+i],d=grid[(j+1)*gw+i+1],o=(y*width+x)
   const v=(a*(1-fx)+b*fx)*(1-fy)+(c*(1-fx)+d*fx)*fy
   if(!Number.isFinite(v)){quarter[o]=-2147483648;continue}
   const q=Math.floor(v*STEPS),zoom=Math.floor(v),hue=HUES[((zoom%HUES.length)+HUES.length)%HUES.length],light=62+((q%STEPS+STEPS)%STEPS)*5
   quarter[o]=q;const [r,g,bl]=hsl(hue,.55,light/100);data[o*4]=r;data[o*4+1]=g;data[o*4+2]=bl;data[o*4+3]=255
  }
 }
 const line=Math.max(1,Math.round(pixelRatio))
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const o=y*width+x,q=quarter[o];if(q===-2147483648)continue
  let edge=0
  for(const [dx,dy] of [[line,0],[0,line]]){if(x+dx>=width||y+dy>=height)continue;const n=quarter[o+dy*width+dx];if(n!==q&&n!==-2147483648)edge=Math.max(edge,Math.floor(n/STEPS)!==Math.floor(q/STEPS)?2:1)}
  if(edge){const k=edge===2?.25:.6;data[o*4]*=k;data[o*4+1]*=k;data[o*4+2]*=k}
 }
 ctx.putImageData(image,0,0)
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
