// Shared smoothed terrain (src/map/terrain/terrain-field.js): compact
// encoding, memory → store → compute, stored tiles valid per version, the
// page context, and missing neighbours.
import assert from 'node:assert/strict'
import test from 'node:test'
import {MemoryStore} from '../src/tiles/stores.js'
import {TERRAIN_VERSION,decodeField,encodeField,smoothedField} from '../src/map/terrain/terrain-field.js'
import {SLOPE_HALO,padHeights,slopeField} from '../src/map/terrain/slope.js'

// A tilted plane with a cliff, in metres, at zoom 14 near 62°N.
const Z=14,Y=4552
const tile=(tx,ty)=>Float32Array.from({length:65536},(_,i)=>{const X=tx*256+i%256,Yp=ty*256+(i>>8);return 900+.3*X+.2*Yp+(X%300>150?40:0)})
const loader=()=>{const calls=[];return {calls,elevation:async(z,x,y)=>{calls.push(`${z}/${x}/${y}`);return tile(x,y)}}}

test('encoding keeps heights within 2.5 cm and slopes within 0.001°', () => {
 const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(100+dx,Y+dy))),SLOPE_HALO)
 const field=slopeField(padded,Z,Y),back=decodeField(encodeField(field))
 let dh=0,da=0
 for(let i=0;i<65536;i++){dh=Math.max(dh,Math.abs(back.heights[i]-field.heights[i]));da=Math.max(da,Math.abs(Math.atan(back.grades[i])-Math.atan(field.grades[i]))*180/Math.PI)}
 assert.ok(dh<=0.025+1e-6,`heights ${dh}`)
 assert.ok(da<0.001,`slopes ${da}`)
 const missing=decodeField(encodeField({heights:new Float32Array(65536).fill(NaN),grades:new Float32Array(65536).fill(NaN)}))
 assert.ok(missing.heights.every(Number.isNaN)&&missing.grades.every(Number.isNaN))
})

test('a tile is computed once, then served from memory', async () => {
 const store=new MemoryStore(),{calls,elevation}=loader()
 const first=await smoothedField(Z,200,Y,{device:'cpu',elevation,store,owner:'Steepness'})
 assert.equal(calls.length,9,'the tile and its eight neighbours')
 const record=await store.get(`${Z}/200/${Y}`)
 assert.equal(record.version,TERRAIN_VERSION)
 assert.deepEqual(Object.keys(record.owners),['Steepness'])
 const again=await smoothedField(Z,200,Y,{device:'cpu',elevation,store,owner:'routing'})
 assert.equal(calls.length,9,'no elevation loaded again')
 assert.equal(again,first)
 // The values are the stored ones, however obtained.
 assert.deepEqual(decodeField(record.value),first)
})

test('a stored tile is read without loading elevation; another version is recomputed', async () => {
 const store=new MemoryStore(),{calls,elevation}=loader()
 const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(300+dx,Y+dy))),SLOPE_HALO)
 const value=encodeField(slopeField(padded,Z,Y))
 await store.put(`${Z}/300/${Y}`,{version:TERRAIN_VERSION,value,bytes:1})
 const field=await smoothedField(Z,300,Y,{device:'cpu',elevation,store})
 assert.equal(calls.length,0)
 assert.deepEqual(field,decodeField(value))
 await store.put(`${Z}/301/${Y}`,{version:'older smoothing',value,bytes:1})
 await smoothedField(Z,301,Y,{device:'cpu',elevation,store})
 assert.equal(calls.length,9,'recomputed')
 assert.equal((await store.get(`${Z}/301/${Y}`)).version,TERRAIN_VERSION)
})

test('the page context asks the page; a worker context computes itself', async () => {
 const requests=[]
 const ctx={wait:p=>p,request:async(topic,data)=>{requests.push([topic,data]);return 'from the page'}}
 assert.equal(await smoothedField(Z,400+2**Z,Y,{ctx,context:'page',device:'gpu',owner:'routing'}),'from the page')
 assert.deepEqual(requests,[['terrain-field',{z:Z,x:400,y:Y,owner:'routing',device:'gpu',allowSoftware:false}]])
})

test('a neighbour that cannot be loaded repeats the tile\'s edge', async () => {
 const store=new MemoryStore()
 const elevation=async(z,x,y)=>{if(x===501)throw Error('offline');return tile(x,y)}
 const field=await smoothedField(Z,500,Y,{device:'cpu',elevation,store})
 assert.ok(field.grades.every(Number.isFinite))
})

test('a CPU coarse field warms exact raw halo keys only after its cache miss',async()=>{
 const calls=[],store=new MemoryStore()
 const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(600+dx,Y+dy))),SLOPE_HALO)
 await store.put(`${Z}/600/${Y}`,{version:TERRAIN_VERSION,value:encodeField(slopeField(padded,Z,Y)),bytes:1})
 const opts={device:'cpu',store,elevation:async(z,x,y)=>{calls.push(['elevation',z,x,y]);return tile(x,y)},
  warmRaw:(z,coordinates)=>calls.push(['raw',z,coordinates])}
 await smoothedField(Z,600,Y,opts)
 assert.deepEqual(calls,[])
 await smoothedField(Z,601,Y,opts)
 assert.deepEqual(calls[0],['raw',Z,[[601,Y],...[-1,0,1].flatMap(dy=>[-1,0,1].filter(dx=>dx||dy).map(dx=>[601+dx,Y+dy]))]])
 assert.equal(calls.length,10)
 assert.deepEqual(calls[1],['elevation',Z,601,Y])
})
