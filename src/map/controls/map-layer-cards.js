import {persist} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from './layer-menus.js?v=layer-menus-v1'

function layerCard({name,preview,type}){
 const label=document.createElement('label')
 label.className='map-layer-card'
 const thumbnail=document.createElement('span')
 thumbnail.className='map-layer-preview'
 const image=document.createElement('img')
 image.alt=''
 image.loading='lazy'
 image.decoding='async'
 image.addEventListener('error',()=>image.remove())
 const thumbnailUrl=new URL(preview)
 thumbnailUrl.searchParams.set('frostmapper-preview','1')
 image.src=thumbnailUrl.href
 thumbnail.append(image)
 const caption=document.createElement('span')
 caption.className='map-layer-caption'
 const input=document.createElement('input')
 input.type=type
 caption.append(input,name)
 label.append(thumbnail,caption)
 return {label,input}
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
 return {
  addNational({name,preview,onVisibility,action}){
   const {label,input}=layerCard({name,preview,type:'checkbox'})
   const row=document.createElement('div')
   row.className='national-layer-card'
   row.append(label)
   if(action)row.append(action)
   layerMenu('map').append(row)
   input.checked=true
   let ready=false
   let error=''
   function update(){
    const available=mode==='topo'
    input.disabled=!available||!ready
    if(action)action.disabled=input.disabled
    label.title=available?error:'Unavailable in Aerial'
    onVisibility(available,input.checked,ready)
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
 }
}
