import test from 'node:test'
import assert from 'node:assert/strict'
import {encodePeriod,decodePeriod,NO_SEASON,UNKNOWN_PERIOD,ESCAPE_PERIOD,emptyChunk,setChunkCell,chunkRecord,encodeChunk,decodeChunk,compressChunk,decompressChunk,hasCell,dayIndex,CHUNK_SIZE,CHUNK_CELLS} from '../src/map/snow-season/chunk-codec.js'
import {chunkCell,nativeCell,chunksForExtent,SNOW_RESOLUTIONS,displayTileExtent,CHUNK_METRES} from '../src/map/snow-season/chunk-grid.js'
import {renderSnowTile} from './helpers/snow-tile-renderer-original.mjs'
const record={status:'complete',start:'11-01',end:'05-31',days:212.25,lengthBounds:{minimum:212,maximum:212},wholeYears:{minimum:18,maximum:19},unknownDays:1,recoveredDays:2,altitude:1234}
test('all intervals decode exactly, with 64,131 direct states and all <=37 days covered',()=>{
 const seen=new Set();let direct=0,escapes=0
 for(let s=0;s<365;s++)for(let e=s;e<365;e++){
  const word=encodePeriod(s,e)
  if(word===ESCAPE_PERIOD){escapes++;assert.ok(e-s+1>=38);assert.deepEqual(decodePeriod(word,[s,e]),[s,e])}
  else{direct++;assert.ok(!seen.has(word));seen.add(word);assert.ok(![NO_SEASON,UNKNOWN_PERIOD,ESCAPE_PERIOD].includes(word));assert.deepEqual(decodePeriod(word),[s,e])}
 }
 assert.equal(direct,64131);assert.equal(escapes,2664)
})
test('codec rejects invalid dates, reserved words and malformed exceptions',()=>{
 for(const pair of [[-1,0],[3,2],[0,365],[1.5,2]])assert.throws(()=>encodePeriod(...pair))
 assert.throws(()=>dayIndex('02-29'));assert.throws(()=>dayIndex('09-31'));assert.equal(dayIndex('08-31'),364)
 assert.throws(()=>decodePeriod(0xfcfc));assert.throws(()=>decodePeriod(ESCAPE_PERIOD));assert.throws(()=>decodePeriod(ESCAPE_PERIOD,[365,365]))
})
test('chunk persists pending, known unknown, no-season, exceptions and exact estimator metadata',async()=>{
 const c=emptyChunk(1,10);setChunkCell(c,0,record);setChunkCell(c,99,{...record,start:'09-01',end:'11-30',days:91});setChunkCell(c,100,{status:'bounded',start:null,end:null,days:0,unknownDays:2});setChunkCell(c,CHUNK_CELLS-1,{status:'insufficient-data',start:null,end:null,days:null,unknownDays:99})
 assert.equal(c.words[99],ESCAPE_PERIOD)
 for(const restored of [decodeChunk(encodeChunk(c)),await decompressChunk(await compressChunk(c))]){
  assert.deepEqual(chunkRecord(restored,0),record);assert.deepEqual(chunkRecord(restored,99),chunkRecord(c,99));assert.equal(chunkRecord(restored,100).days,0);assert.equal(chunkRecord(restored,CHUNK_CELLS-1).days,null);assert.equal(chunkRecord(restored,1),null);assert.equal(hasCell(restored,1),false);assert.equal(hasCell(restored,CHUNK_CELLS-1),true);assert.equal(restored.cx,1);assert.equal(restored.cy,10)
 }
 const bytes=encodeChunk(c);assert.throws(()=>decodeChunk(bytes.subarray(0,bytes.length-1)));const bad=bytes.slice();new DataView(bad.buffer).setUint32(12,CHUNK_CELLS+1,true);assert.throws(()=>decodeChunk(bad))
})
test('chunk identity aligns negative eastings, top-down rows, edges and the complete domain',()=>{
 for(const [cx,cy,index] of [[0,0,0],[0,0,CHUNK_CELLS-1],[1,10,4312],[11,15,4994]]){
  const cell=nativeCell(cx,cy,index),a=chunkCell(cell.key);assert.deepEqual([a.cx,a.cy,a.index],[cx,cy,index])
 }
 assert.equal(chunksForExtent([-75000,6450000,1120000,8000000]).length,154);assert.equal(chunksForExtent([0,0,1000,1000]).length,0)
 assert.deepEqual(SNOW_RESOLUTIONS,[16000,8000,4000,2000,1000]);assert.deepEqual(displayTileExtent(4,0,0),[-75000,7889000,36000,8000000])
})
