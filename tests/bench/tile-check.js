// Benchmark only: for every source tile a band tile's layers used, whether it
// was needed. Counted when the band tile is composited (its layers are still
// there). A source tile is
//   off screen: its footprint misses the viewport,
//   off tile:   it misses the band tile (it was loaded for another reason),
//   off band:   it overlaps the tile but none of the layer's own pixels (the
//               band's mask), so the layer draws nothing from it;
// the flags are independent; `needed` is none of them. A layer is off screen
// when none of its sampled pixels (the ends of its spans) is in the viewport.
export function checkBandTile(tile,map,transform,c){
 const [left,bottom,right,top]=tile.extent,res=tile.resolution,W=tile.width,H=tile.height,size=map.getSize(),view=map.getView().getProjection()
 const onScreen=p=>p&&p[0]>=0&&p[0]<=size[0]&&p[1]>=0&&p[1]<=size[1]
 for(const layer of tile.layers){
  const source=layer.tile;if(!source)continue
  let seen=0;const spans=layer.spans||[]
  for(let i=0;i<spans.length&&!seen;i+=3)for(const x of [spans[i],spans[i]+spans[i+2]-1])if(onScreen(map.getPixelFromCoordinate([left+(x+.5)*res,top-(spans[i+1]+.5)*res]))){seen=1;break}
  c.layersChecked++;if(!seen&&spans.length)c.layersOffScreen++
  for(const {tile:src,offset} of source.dependencies||[]){
   const e=source.sourceTileGrid_.getTileCoordExtent(src.tileCoord);e[0]+=offset;e[2]+=offset
   const corners=[[e[0],e[3]],[e[2],e[3]],[e[2],e[1]],[e[0],e[1]]],pts=[]
   for(let k=0;k<4;k++){const p=corners[k],q=corners[(k+1)%4];for(let i=0;i<8;i++){const f=i/8;pts.push([p[0]+(q[0]-p[0])*f,p[1]+(q[1]-p[1])*f])}}
   let v;try{v=pts.map(p=>transform(p,'EPSG:3857',view))}catch{continue}
   if(v.some(p=>!Number.isFinite(p[0])||!Number.isFinite(p[1])))continue
   const s=v.map(p=>map.getPixelFromCoordinate(p)),X=s.map(p=>p[0]),Y=s.map(p=>p[1])
   const offScreen=!(Math.max(...X)>=0&&Math.min(...X)<=size[0]&&Math.max(...Y)>=0&&Math.min(...Y)<=size[1])
   const px=v.map(p=>[(p[0]-left)/res,(top-p[1])/res]),x0=Math.min(...px.map(p=>p[0])),x1=Math.max(...px.map(p=>p[0])),yMin=Math.min(...px.map(p=>p[1])),yMax=Math.max(...px.map(p=>p[1]))
   const offTile=x1<0||x0>W||yMax<0||yMin>H
   let offBand=false
   if(!offTile&&!layer.whole){offBand=true;for(let y=Math.max(0,Math.floor(yMin));y<=Math.min(H-1,Math.ceil(yMax))&&offBand;y++){const row=layer.rows.get(y);if(row)for(let i=0;i<row.length;i+=2)if(row[i]<x1&&row[i+1]>x0){offBand=false;break}}}
   c.sourceUses++;if(offScreen)c.offScreen++;if(offTile)c.offTile++;if(offBand)c.offBand++;if(!offScreen&&!offTile&&!offBand)c.needed++
  }
 }
}
