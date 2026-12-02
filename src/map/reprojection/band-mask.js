// Produce per-row spans from the shared vector contours. Every span refers to
// a distortion band; clipping and reprojection are the renderer's job.
//
// The planner runs on the main thread for every tile mask, so the hot path
// allocates almost nothing per row: flattened segments, row crossings and the
// output spans live in flat typed arrays reused across masks.
export class BandMaskPlanner {
 constructor({maxDepth=16,curveError=.2}={}){
  this.maxDepth=maxDepth;this.curveError=curveError
  this.segments=new Float64Array(5*256);this.output=new Int32Array(4*512)
  this.rowCounts=new Int32Array(256);this.rowStarts=new Int32Array(257)
  this.crossX=new Float64Array(256);this.crossStep=new Float64Array(256);this.crossDelta=new Int8Array(256)
 }
 /** Spans as objects {x,y,width,band}, or null when the mask cannot be resolved. */
 plan(atlas,extent,width,height,anchorValue,options={}){
  const packed=this.planPacked(atlas,extent,width,height,anchorValue,options)
  if(!packed)return null
  const spans=new Array(packed.length/4)
  for(let i=0,j=0;i<packed.length;i+=4,j++)spans[j]={x:packed[i],y:packed[i+1],width:packed[i+2],band:packed[i+3]}
  return spans
 }
 /** Spans packed as [x,y,width,band,...] in an Int32Array, or null. */
 planPacked(atlas,extent,width,height,anchorValue,{minimumStep=-Infinity}={}){
  const anchor=typeof anchorValue==='number'?{value:anchorValue,x:width/2,y:height/2}:anchorValue
  if(!anchor||!Number.isFinite(anchor.value))return null
  const [x0,y0,x1,y1]=atlas.data.extent,[left,bottom,right,top]=extent
  const norm=[(left-x0)/(x1-x0),(bottom-y0)/(y1-y0),(right-x0)/(x1-x0),(top-y0)/(y1-y0)]
  const steps=atlas.steps,uniformBand=Math.floor(anchor.value*steps)
  const candidates=atlas.query(norm).filter(item=>item.step>=minimumStep)
  if(!candidates.length){
   const packed=new Int32Array(height*4)
   for(let row=0;row<height;row++){packed[row*4+1]=row;packed[row*4+2]=width;packed[row*4+3]=uniformBand}
   return packed
  }
  if(anchor.value<atlas.data.minStep/steps||anchor.value>atlas.data.maxStep/steps)return null

  // 1. Flatten candidate curves to screen-space segments [ax,ay,dx,dy,step].
  // Only crossings inside the tile matter (rows in [0,height), x in [0,width)
  // and the anchor column). A Bezier lies inside its control polygon, so any
  // piece whose control points are all outside one side is skipped. Without
  // this, a long contour is flattened to sub-pixel accuracy far off-tile.
  const sx=width/(right-left)*(x1-x0),ox=(x0-left)/(right-left)*width,sy=-height/(top-bottom)*(y1-y0),oy=(top-y0)/(top-bottom)*height
  let segmentCount=0
  const maxDepth=this.maxDepth,curveError=this.curveError
  const push=(ax,ay,dx,dy,step)=>{
   if(this.segments.length<(segmentCount+1)*5){const grown=new Float64Array(this.segments.length*2);grown.set(this.segments);this.segments=grown}
   const s=this.segments,o=segmentCount++*5;s[o]=ax;s[o+1]=ay;s[o+2]=dx;s[o+3]=dy;s[o+4]=step
  }
  const flatten=(ax,ay,bx,by,cx,cy,dx,dy,step,depth)=>{
   if(Math.max(ax,bx,cx,dx)<-1||Math.min(ax,bx,cx,dx)>width+1||Math.max(ay,by,cy,dy)<-1||Math.min(ay,by,cy,dy)>height+1)return
   const vx=dx-ax,vy=dy-ay,length=Math.hypot(vx,vy),constant=dx*ay-dy*ax
   const distB=length?Math.abs(vy*bx-vx*by+constant)/length:Math.hypot(bx-ax,by-ay),distC=length?Math.abs(vy*cx-vx*cy+constant)/length:Math.hypot(cx-ax,cy-ay)
   if(depth>=maxDepth||Math.max(distB,distC)<=curveError){push(ax,ay,dx,dy,step);return}
   const abx=(ax+bx)/2,aby=(ay+by)/2,bcx=(bx+cx)/2,bcy=(by+cy)/2,cdx=(cx+dx)/2,cdy=(cy+dy)/2
   const abcx=(abx+bcx)/2,abcy=(aby+bcy)/2,bcdx=(bcx+cdx)/2,bcdy=(bcy+cdy)/2,mx=(abcx+bcdx)/2,my=(abcy+bcdy)/2
   flatten(ax,ay,abx,aby,abcx,abcy,mx,my,step,depth+1);flatten(mx,my,bcdx,bcdy,cdx,cdy,dx,dy,step,depth+1)
  }
  for(const {curve:c,step} of candidates)flatten(c[0]*sx+ox,c[1]*sy+oy,c[2]*sx+ox,c[3]*sy+oy,c[4]*sx+ox,c[5]*sy+oy,c[6]*sx+ox,c[7]*sy+oy,step,0)
  const segments=this.segments

  // 2. Crossings of the anchor column (few; plain objects) and of every row's
  // centre line, bucketed by row in flat arrays (count, prefix sum, fill).
  const anchorX=anchor.x,anchorY=anchor.y,vertical=[]
  if(this.rowCounts.length<height){this.rowCounts=new Int32Array(height);this.rowStarts=new Int32Array(height+1)}
  const rowCounts=this.rowCounts,rowStarts=this.rowStarts
  rowCounts.fill(0,0,height)
  const rowRange=(ay,dy)=>[Math.max(0,Math.ceil(Math.min(ay,dy)-.5)),Math.min(height,Math.ceil(Math.max(ay,dy)-.5))]
  for(let o=0;o<segmentCount*5;o+=5){
   const ax=segments[o],ay=segments[o+1],dx=segments[o+2],dy=segments[o+3]
   if((ax<=anchorX&&anchorX<dx)||(dx<=anchorX&&anchorX<ax))vertical.push({coordinate:ay+(anchorX-ax)/(dx-ax)*(dy-ay),step:segments[o+4],delta:-Math.sign(dx-ax)})
   const [first,end]=rowRange(ay,dy)
   for(let row=first;row<end;row++){
    const y=row+.5
    if(!((ay<=y&&y<dy)||(dy<=y&&y<ay)))continue
    const x=ax+(y-ay)/(dy-ay)*(dx-ax)
    if(x>=0&&x<width)rowCounts[row]++
   }
  }
  rowStarts[0]=0
  for(let row=0;row<height;row++)rowStarts[row+1]=rowStarts[row]+rowCounts[row]
  const total=rowStarts[height]
  if(this.crossX.length<total){const size=Math.max(total,this.crossX.length*2);this.crossX=new Float64Array(size);this.crossStep=new Float64Array(size);this.crossDelta=new Int8Array(size)}
  const crossX=this.crossX,crossStep=this.crossStep,crossDelta=this.crossDelta
  rowCounts.fill(0,0,height)
  for(let o=0;o<segmentCount*5;o+=5){
   const ax=segments[o],ay=segments[o+1],dx=segments[o+2],dy=segments[o+3]
   const [first,end]=rowRange(ay,dy)
   for(let row=first;row<end;row++){
    const y=row+.5
    if(!((ay<=y&&y<dy)||(dy<=y&&y<ay)))continue
    const x=ax+(y-ay)/(dy-ay)*(dx-ax)
    if(!(x>=0&&x<width))continue
    // Insertion into the row's sorted run (rows hold very few crossings);
    // equal coordinates keep segment order.
    let i=rowStarts[row]+rowCounts[row]++
    while(i>rowStarts[row]&&crossX[i-1]>x){crossX[i]=crossX[i-1];crossStep[i]=crossStep[i-1];crossDelta[i]=crossDelta[i-1];i--}
    crossX[i]=x;crossStep[i]=segments[o+4];crossDelta[i]=Math.sign(dy-ay)
   }
  }
  vertical.sort((a,b)=>a.coordinate-b.coordinate)

  // 3. Bands. Every curve runs with the higher values on its left, so a
  // crossing in direction `delta` (+1: value increases) enters band `step`
  // or leaves it for `step - 1`.
  const cross=(step,delta)=>delta>0?step:step-1
  // `direction`: +1 travelling along +axis, -1 against it.
  const crossVertical=(c,direction)=>cross(c.step,direction*c.delta)
  const crossRow=(i,direction)=>cross(crossStep[i],direction*crossDelta[i])
  // Band at the anchor column for every row, carried from the single anchor
  // sample through the column's crossings (no per-row field evaluation).
  let anchorVerticalStart=0
  while(anchorVerticalStart<vertical.length&&vertical[anchorVerticalStart].coordinate<anchorY)anchorVerticalStart++
  const rowBands=new Array(height)
  {
   let band=uniformBand,next=anchorVerticalStart
   for(let row=Math.max(0,Math.ceil(anchorY-.5));row<height;row++){
    const y=row+.5
    while(next<vertical.length&&vertical[next].coordinate<y){band=crossVertical(vertical[next],1);next++}
    rowBands[row]=band
   }
   band=uniformBand;next=anchorVerticalStart-1
   for(let row=Math.min(height,Math.ceil(anchorY-.5))-1;row>=0;row--){
    const y=row+.5
    while(next>=0&&vertical[next].coordinate>=y){band=crossVertical(vertical[next],-1);next--}
    rowBands[row]=band
   }
  }

  // 4. Spans, written straight into the packed output.
  let output=this.output,length=0
  const emit=(row,x,w,band)=>{
   if(output.length<length+4){const grown=new Int32Array(output.length*2);grown.set(output);output=this.output=grown}
   output[length]=x;output[length+1]=row;output[length+2]=w;output[length+3]=band;length+=4
  }
  for(let row=0;row<height;row++){
   const first=rowStarts[row],end=first+rowCounts[row]
   let band=rowBands[row]
   let leftEnd=first
   while(leftEnd<end&&crossX[leftEnd]<anchorX)leftEnd++
   for(let i=leftEnd-1;i>=first;i--)band=crossRow(i,-1)
   let start=0
   for(let i=first;i<end;i++){
    const stop=Math.max(0,Math.min(width,Math.ceil(crossX[i]-.5)))
    if(stop>start)emit(row,start,stop-start,band)
    band=crossRow(i,1)
    start=Math.max(start,stop)
   }
   if(start<width)emit(row,start,width-start,band)
  }
  return output.slice(0,length)
 }
}
