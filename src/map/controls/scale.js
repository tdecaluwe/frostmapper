import {transform} from 'ol/proj.js'
import {getDistance} from 'ol/sphere.js'

// Scale bar measured at the pointer (or the map centre): a bar of about 120 px
// rounded to 1, 2 or 5 × 10ⁿ metres, divided into alternating black and white
// steps two steps down that sequence (1 km → 200 m, 500 m → 100 m,
// 200 m → 50 m), labelled at 0 and at its length.
const TARGET_PX=120,HEIGHT=6,TOP=16,PAD_LEFT=6,PAD_RIGHT=26
const SVG='http://www.w3.org/2000/svg'
const format=m=>m>=1000?`${m/1000} km`:`${m} m`

/** {length, step} in metres for a bar of about `targetMetres`. */
export function scaleSteps(targetMetres){
 const power=10**Math.floor(Math.log10(targetMetres))
 const length=[1,2,5,10].map(n=>n*power).reduce((a,b)=>Math.abs(a-targetMetres)<Math.abs(b-targetMetres)?a:b)
 const mantissa=Math.round(length/10**Math.floor(Math.log10(length)))
 return {length,step:length/(mantissa===2?4:5)}
}

export function attachScale(map){
 const label=document.querySelector('#scale-label'),bar=document.querySelector('#scale-bar');let pixel,drawn=''
 const svg=document.createElementNS(SVG,'svg');svg.setAttribute('aria-hidden','true');bar.replaceChildren(svg)
 const el=(name,attributes,text)=>{const e=document.createElementNS(SVG,name);for(const [k,v] of Object.entries(attributes))e.setAttribute(k,v);if(text!=null)e.textContent=text;return e}
 function draw(length,step,width){
  const key=`${length}/${width.toFixed(1)}`;if(key===drawn)return;drawn=key
  const n=Math.round(length/step),segment=width/n
  svg.setAttribute('width',String(Math.ceil(width+PAD_LEFT+PAD_RIGHT)));svg.setAttribute('height',String(TOP+HEIGHT+1))
  const g=el('g',{transform:`translate(${PAD_LEFT} 0.5)`})
  // a white halo under the bar and its ticks, like the labels', so the dark steps read on dark water
  g.append(el('rect',{x:-1.5,y:TOP-1.5,width:width+3,height:HEIGHT+3,class:'scale-halo'}))
  for(let i=0;i<n;i++)g.append(el('rect',{x:i*segment,y:TOP,width:segment,height:HEIGHT,class:i%2?'scale-light':'scale-dark'}))
  g.append(el('rect',{x:0,y:TOP,width,height:HEIGHT,class:'scale-outline'}))
  for(const [x,text] of [[0,'0'],[width,format(length)]])g.append(el('line',{x1:x,x2:x,y1:TOP-4,y2:TOP,class:'scale-halo'}),el('line',{x1:x,x2:x,y1:TOP-3,y2:TOP,class:'scale-tick'}),el('text',{x,y:TOP-5,'text-anchor':'middle'},text))
  svg.replaceChildren(g);label.textContent=format(length)
 }
 function update(){
  const size=map.getSize();if(!size)return
  const p=pixel||[size[0]/2,size[1]/2],a=map.getCoordinateFromPixel(p),b=map.getCoordinateFromPixel([p[0]+50,p[1]]),projection=map.getView().getProjection()
  const metresPerPixel=getDistance(transform(a,projection,'EPSG:4326'),transform(b,projection,'EPSG:4326'))/50
  if(!Number.isFinite(metresPerPixel)||metresPerPixel<=0)return
  const {length,step}=scaleSteps(metresPerPixel*TARGET_PX)
  draw(length,step,length/metresPerPixel)
 }
 map.on(['pointermove','pointerdown'],e=>{pixel=e.pixel;update()});map.on('postrender',update)
}
