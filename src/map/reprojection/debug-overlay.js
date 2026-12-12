// Optional developer overlay, activated with ?debugBands=1: the distortion
// spline's triangles (measured, uncertified patches in orange). The spline
// lives in its worker (remote-spline.js): the overlay asks it for a copy.
export class SplineDebugOverlay{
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
  // Splines are in target coordinates: the view's.
  const remote=reprojection.zoomSupervisor.getSpline(reprojection.signature,'EPSG:3857')
  if(!remote)return
  this.copies??=new WeakMap()
  if(!this.copies.has(remote)){this.copies.set(remote,null);remote.copy().then(spline=>{this.copies.set(remote,spline);map.render()},error=>console.error('Spline copy failed:',error))}
  const spline=this.copies.get(remote);if(!spline)return
  const [x0,y0,x1,y1]=map.getView().calculateExtent(size),Q=new Float64Array(6)
  ctx.lineWidth=1
  for(const measured of [false,true]){
   ctx.strokeStyle=measured?'#ff8c00':'#00b6ff';ctx.beginPath()
   for(let i=0;i<spline.leafCount;i++){
    // a leaf with a patch, by its (first) entry's kind
    const {first}=spline.leafEntries(i);if(first<0||spline.entryMeasured(first)!==measured)continue
    spline.leafCorners(i,Q)
    if(Math.max(Q[0],Q[2],Q[4])<x0||Math.min(Q[0],Q[2],Q[4])>x1||Math.max(Q[1],Q[3],Q[5])<y0||Math.min(Q[1],Q[3],Q[5])>y1)continue
    for(let k=0;k<3;k++){const p=map.getPixelFromCoordinate([Q[2*k],Q[2*k+1]]);if(k)ctx.lineTo(...p);else ctx.moveTo(...p)}
    ctx.closePath()
   }
   ctx.stroke()
  }
 }
}
