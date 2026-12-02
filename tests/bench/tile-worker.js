// Draws the benchmark's synthetic tiles off the main thread (hosted page):
// the same pattern as tests/bench/server.cjs, encoded as PNG.
function draw(layer,z,x,y){
 const canvas=new OffscreenCanvas(256,256),ctx=canvas.getContext('2d')
 let s=(((z*73856093)^(x*19349663)^(y*83492791)^(layer.length*2654435761))>>>0)%2147483646+1;const rnd=()=>(s=(s*16807)%2147483647)/2147483647
 const hue=(z*67+(layer==='otm'?0:180))%360
 ctx.fillStyle=`hsl(${hue},45%,${layer==='otm'?72:60}%)`;ctx.fillRect(0,0,256,256)
 for(let i=0;i<90;i++){ctx.fillStyle=`hsl(${(hue+rnd()*40)%360|0},${50+rnd()*30|0}%,${35+rnd()*35|0}%)`;ctx.fillRect(rnd()*256,rnd()*256,3+rnd()*36,3+rnd()*36)}
 ctx.strokeStyle='rgba(0,0,0,.35)';ctx.lineWidth=1;for(let i=0;i<=256;i+=64){ctx.beginPath();ctx.moveTo(i+.5,0);ctx.lineTo(i+.5,256);ctx.moveTo(0,i+.5);ctx.lineTo(256,i+.5);ctx.stroke()}
 ctx.fillStyle='#000';ctx.font='bold 22px sans-serif';ctx.fillText(`${z}/${x}/${y}`,8,30)
 return canvas.convertToBlob({type:'image/png'})
}
self.onmessage=async({data:{id,layer,z,x,y}})=>{try{self.postMessage({id,blob:await draw(layer,z,x,y)})}catch(error){self.postMessage({id,error:String(error)})}}
