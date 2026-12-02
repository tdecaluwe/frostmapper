// Same-picture check: compares two directories of PNGs written by
// `SHOTS=<dir> node tests/grieger-responsiveness-browser.cjs` pixel by pixel.
// A pixel differs when a channel differs by more than TOLERANCE (default 8,
// anti-aliasing and resampling noise). Writes <after>/diff-<name>.png
// (differing pixels in red) when DIFF=1.
// Usage: node tests/compare-shots.cjs <before-dir> <after-dir>
const fs=require('node:fs'),path=require('node:path')
const NODE=process.env.OL_NODE_MODULES||path.join(__dirname,'node-deps/node_modules')
const {loadImage,createCanvas}=require(path.join(NODE,'@napi-rs/canvas'))
const [before,after]=process.argv.slice(2),TOLERANCE=Number(process.env.TOLERANCE||8)
;(async()=>{
 let worst=0
 for(const name of fs.readdirSync(before).filter(f=>f.endsWith('.png')&&!f.startsWith('diff-')).sort()){
  if(!fs.existsSync(path.join(after,name))){console.log(`${name}: missing in ${after}`);continue}
  const [a,b]=await Promise.all([before,after].map(d=>loadImage(fs.readFileSync(path.join(d,name)))))
  if(a.width!==b.width||a.height!==b.height){console.log(`${name}: size differs`);continue}
  const read=img=>{const c=createCanvas(img.width,img.height),x=c.getContext('2d');x.drawImage(img,0,0);return x.getImageData(0,0,img.width,img.height)}
  const da=read(a),db=read(b),out=createCanvas(a.width,a.height),ox=out.getContext('2d'),od=ox.createImageData(a.width,a.height)
  let differing=0,max=0
  for(let i=0;i<da.data.length;i+=4){
   const d=Math.max(Math.abs(da.data[i]-db.data[i]),Math.abs(da.data[i+1]-db.data[i+1]),Math.abs(da.data[i+2]-db.data[i+2]))
   max=Math.max(max,d)
   if(d>TOLERANCE){differing++;od.data[i]=255;od.data[i+3]=255}else{od.data[i]=od.data[i+1]=od.data[i+2]=da.data[i+1]>>2;od.data[i+3]=255}
  }
  const share=differing/(da.data.length/4);worst=Math.max(worst,share)
  console.log(`${name.padEnd(28)} ${(share*100).toFixed(3).padStart(8)} % pixels differ (max channel diff ${max})`)
  if(process.env.DIFF==='1'){ox.putImageData(od,0,0);fs.writeFileSync(path.join(after,`diff-${name}`),out.toBuffer('image/png'))}
 }
 console.log(`worst: ${(worst*100).toFixed(3)} %`)
})()
