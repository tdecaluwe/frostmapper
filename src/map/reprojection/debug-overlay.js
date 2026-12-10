// Optional developer overlay, activated with ?debugBands=1: the distortion
// spline's triangles (measured, uncertified patches in orange).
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
  const spline=reprojection.zoomSupervisor.getSpline(reprojection.signature,'EPSG:3857')
  if(!spline)return
  const {vxy:V,lv,lf,ek}=spline,[x0,y0,x1,y1]=map.getView().calculateExtent(size)
  ctx.lineWidth=1
  for(const measured of [false,true]){
   ctx.strokeStyle=measured?'#ff8c00':'#00b6ff';ctx.beginPath()
   for(let i=0;i<lf.length;i++){
    // ek bit 1: a measured, uncertified patch
    const e=lf[i];if(e<0||!!(ek[e]&2)!==measured)continue
    const a=2*lv[3*i],b=2*lv[3*i+1],c=2*lv[3*i+2]
    if(Math.max(V[a],V[b],V[c])<x0||Math.min(V[a],V[b],V[c])>x1||Math.max(V[a+1],V[b+1],V[c+1])<y0||Math.min(V[a+1],V[b+1],V[c+1])>y1)continue
    for(const [k,v] of [a,b,c].entries()){const p=map.getPixelFromCoordinate([V[v],V[v+1]]);if(k)ctx.lineTo(...p);else ctx.moveTo(...p)}
    ctx.closePath()
   }
   ctx.stroke()
  }
 }
}
