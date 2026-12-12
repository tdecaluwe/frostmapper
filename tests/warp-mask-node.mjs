// The worker's layer mask (warp-mask.js) against a direct computation: the
// covered pixels, kept within `extend` pixels of the layer's own, averaged
// over 2x2 pixels.
import assert from 'node:assert/strict'
import {rasterMask} from '../src/map/reprojection/warp-mask.js?v=warp-mask-v1'

let seed=12345;const random=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff
const spans=(box,n)=>{const list=[];for(let i=0;i<n;i++){const y=box.y-3+Math.floor(random()*(box.height+6)),x=box.x-5+Math.floor(random()*(box.width+6)),w=1+Math.floor(random()*20);list.push(x,y,w)}return list}
const grid=(list,box,grow=0)=>{
 const a=new Uint8Array(box.width*box.height)
 for(let i=0;i<list.length;i+=3)for(let y=list[i+1]-grow;y<=list[i+1]+grow;y++)for(let x=list[i]-grow;x<list[i]+list[i+2]+grow;x++){
  const px=x-box.x,py=y-box.y;if(px>=0&&px<box.width&&py>=0&&py<box.height)a[py*box.width+px]=1
 }
 return a
}
let checked=0
for(const [box,extend] of [[{x:10,y:20,width:64,height:48},0],[{x:0,y:0,width:63,height:47},3],[{x:5,y:7,width:100,height:31},3],[{x:0,y:0,width:17,height:9},2]]){
 const cover=spans(box,60),own=extend?spans(box,15):null
 const mask=rasterMask({box,cover,own,extend})
 const covered=grid(cover,box),near=own?grid(own,box,extend):null
 assert.equal(mask.width,Math.ceil(box.width/2));assert.equal(mask.height,Math.ceil(box.height/2))
 for(let y=0;y<mask.height;y++)for(let x=0;x<mask.width;x++){
  let sum=0,count=0
  for(let dy=0;dy<2;dy++)for(let dx=0;dx<2;dx++){const px=2*x+dx,py=2*y+dy;if(px<box.width&&py<box.height){sum+=covered[py*box.width+px]&&(!near||near[py*box.width+px]);count++}}
  assert.equal(mask.data[y*mask.width+x],Math.round(255*sum/count),`${JSON.stringify(box)} at ${x},${y}`);checked++
 }
}
console.log(`warp mask: ${checked} mask values equal the direct computation (covered pixels, kept within extend of the layer's own, 2×2 means)`)
