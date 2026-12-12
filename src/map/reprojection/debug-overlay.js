import {unByKey} from 'ol/Observable.js'
// Optional developer overlay (the bug menu): two parts, switched separately with `set`: the distortion spline's
// triangles (measured, uncertified patches in orange) and the target tiles' outlines with their source passes. The spline
// lives in its worker (remote-spline.js): the overlay asks it for a copy.
const KEEP_MS=20000
export class SplineDebugOverlay{
 constructor(map,reprojection){
  this.map=map;this.reprojection=reprojection;this.show={triangles:false,tiles:false};this.canvas=document.createElement('canvas')
  Object.assign(this.canvas.style,{position:'absolute',left:'0',top:'0',width:'100%',height:'100%',pointerEvents:'none',zIndex:'2'})
  map.getViewport().append(this.canvas);this.listener=map.on('postrender',()=>this.render())
  map.render() // draws at once, without waiting for the next move
 }
 /** Switches the part 'triangles' or 'tiles' on or off. */
 set(part,on){
  this.show[part]=on
  if(part==='tiles'){
   this.reprojection.debugTiles=on?new Set():undefined;this.labels=undefined
   // the counts change as source tiles arrive, without the map moving: draw again twice a second
   clearInterval(this.timer);this.timer=on?setInterval(()=>this.map.render(),500):0
  }
  this.map.render()
 }
 dispose(){this.disposed=true;clearInterval(this.timer);clearTimeout(this.retry);unByKey(this.listener);this.canvas.remove();this.reprojection.debugTiles=undefined;this.map.render()}
 render(){
  const {map,reprojection,canvas}=this,size=map.getSize();if(!size)return
  const ratio=window.devicePixelRatio||1,width=Math.round(size[0]*ratio),height=Math.round(size[1]*ratio)
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
  const ctx=canvas.getContext('2d');ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,...size)
  if(this.show.tiles)this.drawTiles(ctx,size)
  if(!this.show.triangles)return
  // Splines are in target coordinates: the view's.
  const remote=reprojection.zoomSupervisor.getSpline(reprojection.signature,'EPSG:3857')
  if(!remote){if(!this.disposed){clearTimeout(this.retry);this.retry=setTimeout(()=>this.map.render(),500)};return} // not planned yet: look again
  this.copies??=new WeakMap()
  if(!this.copies.has(remote)){this.copies.set(remote,null);remote.copy().then(spline=>{this.copies.set(remote,spline);map.render()},error=>{console.error('Spline copy failed:',error);this.copies.delete(remote);if(!this.disposed)setTimeout(()=>this.map.render(),1000)})}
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
 // Each tile's last label is kept for KEEP_MS after the tile is gone (released with its band tile, collected),
 // so a label can be read before the next frame drops it; a stale one is marked with its age.
 drawTiles(ctx,size){
  const tiles=this.reprojection.debugTiles;if(!tiles)return
  const names={0:'idle',1:'loading',2:'loaded',3:'error',4:'empty'},now=performance.now()
  this.labels??=new Map()
  for(const ref of [...tiles]){
   const tile=ref.deref();if(!tile){tiles.delete(ref);continue}
   if(tile.released_||!tile.passes)continue
   const passes=tile.passes.map(pass=>`${pass.sourceZ}:${pass.sources.filter(s=>s.tile.getState()===2).length}/${pass.sources.length}${pass.mask?'m':''}`).join(' ')
   const coord=tile.getTileCoord().join('/')
   this.labels.set(coord,{extent:tile.targetExtent,text:`${coord} ${names[tile.getState()]??tile.getState()} ${passes||(tile.planning?'planning':'-')}`,at:now,coord})
  }
  ctx.lineWidth=1;ctx.font='10px sans-serif';ctx.textBaseline='top'
  const stacked=new Map() // labels that start at the same place are set one under the other
  for(const [coord,label] of this.labels){
   const age=now-label.at
   if(age>KEEP_MS){this.labels.delete(coord);continue}
   // the extent's four corners: a rotated view turns the rectangle
   const [x0,y0,x1,y1]=label.extent,corners=[[x0,y1],[x1,y1],[x1,y0],[x0,y0]].map(c=>this.map.getPixelFromCoordinate(c))
   if(corners.some(c=>!c))continue
   const xs=corners.map(c=>c[0]),ys=corners.map(c=>c[1]),left=Math.min(...xs),top=Math.min(...ys)
   if(Math.max(...xs)<0||left>size[0]||Math.max(...ys)<0||top>size[1])continue
   ctx.strokeStyle=age>500?'#999':'#c0c';ctx.beginPath();corners.forEach((c,i)=>i?ctx.lineTo(...c):ctx.moveTo(...c));ctx.closePath();ctx.stroke()
   // The label is set in the tile's own frame (along its top edge, so it turns with a rotated view), as near to
   // the screen's top-left corner as the tile allows.
   const [c0,c1,,c3]=corners,w=Math.hypot(c1[0]-c0[0],c1[1]-c0[1]),h=Math.hypot(c3[0]-c0[0],c3[1]-c0[1])
   if(!(w>0&&h>0))continue
   const e1=[(c1[0]-c0[0])/w,(c1[1]-c0[1])/w],e2=[(c3[0]-c0[0])/h,(c3[1]-c0[1])/h]
   const text=age>500?`${label.text} (${Math.round(age/1000)}s ago)`:label.text,tw=ctx.measureText(text).width
   const u=Math.min(Math.max((2-c0[0])*e1[0]+(2-c0[1])*e1[1],3),Math.max(3,w-tw-3)),v=Math.min(Math.max((2-c0[0])*e2[0]+(2-c0[1])*e2[1],3),Math.max(3,h-14))
   const key=`${Math.round(c0[0]+u*e1[0]+v*e2[0])},${Math.round(c0[1]+u*e1[1]+v*e2[1])}`,n=stacked.get(key)??0;stacked.set(key,n+1)
   ctx.save();ctx.translate(c0[0]+u*e1[0]+v*e2[0],c0[1]+u*e1[1]+v*e2[1]);ctx.rotate(Math.atan2(e1[1],e1[0]))
   ctx.fillStyle='rgba(255,255,255,.75)';ctx.fillRect(-1,n*13-1,tw+2,12)
   ctx.fillStyle=age>500?'#666':'#000';ctx.fillText(text,0,n*13);ctx.restore()
  }
 }
}
