import assert from 'node:assert/strict'
import {SLOPE_BANDS,slopeBand,slopeDegrees,groundSpacing,shadeSlope,padHeights,SLOPE_HALO,terrariumElevation} from '../src/map/terrain/slope.js'
assert.equal(terrariumElevation(128,0,0),0)
assert.equal(terrariumElevation(128,1,128),1.5)
assert.deepEqual([14.99,15,19.99,20,39.99,40,44.99,45,90].map(slopeBand),[-1,0,0,1,4,5,5,6,6])
assert.equal(SLOPE_BANDS.length,7)
for(const band of SLOPE_BANDS){
 const max=Math.max(...band.color),min=Math.min(...band.color)
 assert.ok(Math.abs(max/255-.9)<.003)
 assert.ok(Math.abs((max-min)/max-.9)<.005)
}
assert.ok(Math.abs(slopeDegrees(0,2,0,0,1)-45)<1e-10)
const z=10,y=296,spacing=groundSpacing(z,y*256+128),grade=Math.tan(32*Math.PI/180)
// A tilted plane across the 3×3 tile neighbourhood: every pixel, including
// the edges and corners that read the halo, gets the same slope band.
const plane=(tx,ty)=>Float32Array.from({length:65536},(_,i)=>((tx*256+i%256)*.6+(ty*256+(i>>8))*.8)*spacing*grade)
const neighbours=[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>plane(559+dx,y+dy)))
const image=shadeSlope(padHeights(neighbours),z,y)
for(const py of [0,1,128,255])for(const px of [0,1,128,254,255])assert.deepEqual(Array.from(image.slice((py*256+px)*4,(py*256+px)*4+4)),[...SLOPE_BANDS[3].color,255])
// The halo holds the neighbours' edge pixels in place.
const tag=t=>Float32Array.from({length:65536},(_,i)=>t*1e6+i)
const padded=padHeights(Array.from({length:9},(_,t)=>tag(t)),2),size=260
assert.equal(padded[0],0*1e6+254*256+254)
assert.equal(padded[size-1],2*1e6+254*256+1)
assert.equal(padded[2*size+2],4*1e6)
assert.equal(padded[(size-1)*size+size-1],8*1e6+1*256+1)
assert.equal(padded[3*size+1],3*1e6+256+255)
// A missing neighbour repeats the centre tile's edge pixels.
const missing=padHeights([null,null,null,null,tag(4),null,null,null,null],2)
assert.equal(missing[0],4*1e6)
assert.equal(missing[2*size+1],4*1e6)
assert.equal(missing[(size-1)*size+size-1],4*1e6+255*256+255)
assert.equal(SLOPE_HALO,8)
const flat=new Float32Array(65536)
assert.ok(shadeSlope(padHeights(Array(9).fill(flat)),z,y).every(v=>v===0))
console.log('Slope thresholds, HSV palette, Terrarium decoding, latitude correction, flat terrain and eight-neighbour halo passed')
