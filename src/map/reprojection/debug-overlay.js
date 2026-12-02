import {transform} from 'ol/proj.js'
import {BezierPath} from '../../../core/bezier_path.js'

// Optional developer overlay, activated with ?debugBands=1.
export class ContourDebugOverlay{
 constructor(map,reprojection){
  this.map=map;this.reprojection=reprojection;this.canvas=document.createElement('canvas')
  Object.assign(this.canvas.style,{position:'absolute',left:'0',top:'0',width:'100%',height:'100%',pointerEvents:'none',zIndex:'2'})
  map.getViewport().append(this.canvas);this.listener=map.on('postrender',()=>this.render())
 }
 render(){
  const {map,reprojection,canvas}=this,size=map.getSize();if(!size)return
  const ratio=window.devicePixelRatio||1,width=Math.round(size[0]*ratio),height=Math.round(size[1]*ratio)
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
  const ctx=canvas.getContext('2d');ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,...size)
  const atlas=reprojection.zoomSupervisor.getAtlas(reprojection.signature,'EPSG:3857')
  if(!atlas?.paths)return
  // The atlas is of a DistortionField: its plane is the coordinate projection.
  const projection=map.getView().getProjection(),domain=atlas.extent,field=atlas.field,coordinates=field.coordinate==='source'?field.source:field.target
  ctx.lineWidth=2
  for(const {points,step} of atlas.paths){
   ctx.strokeStyle=step%atlas.steps===0?'#ff1758':'#00b6ff'
   const path=new BezierPath(points)
   for(let i=0;i<path.count;i++){
    ctx.beginPath();let started=false
    for(let j=0;j<=24;j++){
     const [x,y]=path.point(i,j/24)
     let pixel
     try{pixel=map.getPixelFromCoordinate(transform([domain[0]+x*(domain[2]-domain[0]),domain[1]+y*(domain[3]-domain[1])],coordinates,projection))}catch{pixel=null}
     if(!pixel||!pixel.every(Number.isFinite)){started=false;continue}
     if(!started){ctx.moveTo(...pixel);started=true}else ctx.lineTo(...pixel)
    }
    ctx.stroke()
   }
  }
 }
}
