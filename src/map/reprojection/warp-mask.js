// A band layer's mask, as the warp worker draws it (gl-core.js): where in its
// box the layer shows, softly. Built from the plan's spans (triples x,y,width
// of one row, in tile pixels), in the worker, so the page composites nothing.
//
//   cover: the spans of this layer and the higher ones (everything that wants
//          this layer's source zoom or a finer one);
//   own:   this layer's spans, or null for the top layer: the mask then also
//          stays within `extend` pixels of them (the layer is drawn only close
//          to its own pixels; the finer ones draw over the rest);
//   box:   {x,y,width,height}, the part of the tile the mask is for.
//
// The result is the mask at half size (each value the mean of 2×2 pixels), to
// be sampled with bilinear filtering: smoothed over about two pixels, as the
// canvas compositing it replaces did (down to half size and back up).
export function rasterMask({box,cover,own=null,extend=0}){
 const {x:bx,y:by,width:bw,height:bh}=box
 // Rows of runs, `pad` rows above and below the box too (a span just outside still dilates into it).
 const runs=(spans,pad,grow)=>{
  const rows=bh+2*pad,array=new Uint8Array(bw*rows)
  for(let i=0;i<spans.length;i+=3){
   const y=spans[i+1]-by+pad;if(y<0||y>=rows)continue
   const x0=Math.max(0,spans[i]-bx-grow),x1=Math.min(bw,spans[i]-bx+spans[i+2]+grow)
   if(x1>x0)array.fill(1,y*bw+x0,y*bw+x1)
  }
  return array
 }
 const full=runs(cover,0,0)
 if(own){
  // Dilated by `extend` in both directions: the runs widened, then each
  // column's rows within `extend` of a set one (two sweeps).
  const wide=runs(own,extend,extend),rows=bh+2*extend,near=new Uint8Array(bw*bh)
  const last=new Int32Array(bw).fill(-1e9)
  for(let y=0;y<rows;y++)for(let x=0;x<bw;x++){if(wide[y*bw+x])last[x]=y;const row=y-extend;if(row>=0&&row<bh&&y-last[x]<=extend)near[row*bw+x]=1}
  last.fill(1e9)
  for(let y=rows-1;y>=0;y--)for(let x=0;x<bw;x++){if(wide[y*bw+x])last[x]=y;const row=y-extend;if(row>=0&&row<bh&&last[x]-y<=extend)near[row*bw+x]=1}
  for(let i=0;i<full.length;i++)if(!near[i])full[i]=0
 }
 const width=Math.ceil(bw/2),height=Math.ceil(bh/2),data=new Uint8Array(width*height)
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  let sum=0,count=0
  for(let dy=0;dy<2;dy++)for(let dx=0;dx<2;dx++){const px=2*x+dx,py=2*y+dy;if(px<bw&&py<bh){sum+=full[py*bw+px];count++}}
  data[y*width+x]=Math.round(255*sum/count)
 }
 return {width,height,data}
}
