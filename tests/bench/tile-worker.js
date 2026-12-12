// Draws the benchmark's synthetic tiles off the main thread (hosted page):
// the same pattern as tests/bench/server.cjs, encoded as PNG.
function draw(layer,z,x,y){
 const canvas=new OffscreenCanvas(256,256),ctx=canvas.getContext('2d')
 let s=(((z*73856093)^(x*19349663)^(y*83492791)^(layer.length*2654435761))>>>0)%2147483646+1;const rnd=()=>(s=(s*16807)%2147483647)/2147483647
 const hue=(z*67+(layer==='otm'?0:180))%360
 ctx.fillStyle=`hsl(${hue},45%,${layer==='otm'?72:60}%)`;ctx.fillRect(0,0,256,256)
 for(let i=0;i<90;i++){ctx.fillStyle=`hsl(${(hue+rnd()*40)%360|0},${50+rnd()*30|0}%,${35+rnd()*35|0}%)`;ctx.fillRect(rnd()*256,rnd()*256,3+rnd()*36,3+rnd()*36)}
 ctx.strokeStyle='rgba(0,0,0,.35)';ctx.lineWidth=1;for(let i=0;i<=256;i+=64){ctx.beginPath();ctx.moveTo(i+.5,0);ctx.lineTo(i+.5,256);ctx.moveTo(0,i+.5);ctx.lineTo(256,i+.5);ctx.stroke()}
 // The tile's border, coloured by zoom: warped onto the map, it shows which source tiles are on screen.
 ctx.strokeStyle=`hsl(${(z*47)%360},90%,35%)`;ctx.lineWidth=6;ctx.strokeRect(3,3,250,250)
 ctx.fillStyle='#000';ctx.font='bold 22px sans-serif';ctx.fillText(`${z}/${x}/${y}`,12,38)
 return canvas.convertToBlob({type:'image/png'})
}
// Synthetic elevation in place of Mapterhorn's 512 px Terrarium tiles
// (steepness and sun layers): rolling hills and valleys of a few
// wavelengths, slopes from flat to about 45°, a function of Web Mercator
// metres so neighbouring tiles join.
function terrain(z,x,y){
 const S=512,canvas=new OffscreenCanvas(S,S),ctx=canvas.getContext('2d'),image=ctx.createImageData(S,S),d=image.data
 const world=40075016.686,size=world/2**z/S,left=-world/2+x*S*size,top=world/2-y*S*size
 for(let j=0;j<S;j++)for(let i=0;i<S;i++){
  const X=left+(i+.5)*size,Y=top-(j+.5)*size
  const h=1200+700*Math.sin(X/7000)*Math.cos(Y/9000)+260*Math.sin(X/2300+1)*Math.sin(Y/1900)+70*Math.sin(X/600)*Math.cos(Y/700)
  const v=h+32768,k=(j*S+i)*4
  d[k]=Math.floor(v/256);d[k+1]=Math.floor(v)%256;d[k+2]=Math.floor((v%1)*256);d[k+3]=255
 }
 ctx.putImageData(image,0,0)
 return canvas.convertToBlob({type:'image/png'})
}
self.onmessage=async({data:{id,layer,z,x,y}})=>{try{self.postMessage({id,blob:await (layer==='terrain'?terrain(z,x,y):draw(layer,z,x,y))})}catch(error){self.postMessage({id,error:String(error)})}}
