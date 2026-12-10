import {persist} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from './layer-menus.js?v=layer-menus-v1'

function thumbnailUrl(preview){
 const url=new URL(preview)
 url.searchParams.set('frostmapper-preview','1')
 return url.href
}

function layerCard({name,preview,type}){
 const label=document.createElement('label')
 label.className='map-layer-card'
 const thumbnail=document.createElement('span')
 thumbnail.className='map-layer-preview'
 const image=document.createElement('img')
 image.alt=''
 image.loading='lazy'
 image.decoding='async'
 image.addEventListener('error',()=>{image.hidden=true})
 image.addEventListener('load',()=>{image.hidden=false})
 image.src=thumbnailUrl(preview)
 thumbnail.append(image)
 const caption=document.createElement('span')
 caption.className='map-layer-caption'
 const input=document.createElement('input')
 input.type=type
 caption.append(input,name)
 label.append(thumbnail,caption)
 return {label,input,image}
}

export function attachMapLayerCards({topoPreview,aerialPreview,onModeChange}){
 const choices=document.querySelector('#base-map-cards')
 const listeners=new Set()
 let mode='topo'
 const inputs={}
 for(const [value,name,preview] of [['topo','Topo',topoPreview],['aerial','Aerial',aerialPreview]]){
  const {label,input}=layerCard({name,preview,type:'radio'})
  input.name='base-map'
  input.value=value
  input.checked=value===mode
  input.addEventListener('change',()=>{if(input.checked){setMode(value);save()}})
  inputs[value]=input
  choices.append(label)
 }
 function setMode(value){
  mode=value
  inputs[mode].checked=true
  onModeChange(mode)
  for(const listener of listeners)listener(mode)
 }
 const save=persist('base-map',{
  read:()=>mode,
  apply:value=>setMode(value==='aerial'?'aerial':'topo')
 })
 function addOverlay(container,{name,preview,aerialPreview,onVisibility,initiallySelected=true,modes=['topo']}){
   const thumbnails={topo:preview,aerial:aerialPreview}
   const {label,input,image}=layerCard({name,preview,type:'checkbox'})
   container.append(label)
   input.checked=initiallySelected
   let ready=false
   let error=''
   function update(){
    const available=modes.includes(mode)
    const thumb=thumbnailUrl(thumbnails[mode]??preview)
    if(image.src!==thumb)image.src=thumb
    input.disabled=!available||!ready
    label.title=available?error:`Unavailable in ${mode==='topo'?'Topo':'Aerial'}`
    onVisibility(available,input.checked,ready,mode)
   }
   input.addEventListener('change',update)
   listeners.add(update)
   update()
   return {
    input,
    setReady(){ready=true;update()},
    setError(message){error=message;update()}
   }
 }
 return {
  addNational(options){return addOverlay(layerMenu('map'),options)},
  addPolar(options){return addOverlay(document.querySelector('#layers-polar'),options)}
 }
}
